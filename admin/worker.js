// Publishes changes from SQLite to the static site.
//
// Scheduling (debounce with a ceiling, as in an audio compressor's attack/release):
//   an update job collects changes while "waiting"; it runs when no change
//   arrived for QUIET ms, or when it has been open for MAX_WAIT ms, or when
//   forced from the panel. Full builds run as soon as they reach the queue head.
//
// An update job:
//   1. coalesces its outbox (only fields whose final value differs from the
//      value before the job started count — 10 → 20 → 10 is a no-op)
//   2. renders photos for new cars, or for cars whose colour/body changed
//   3. asks the dependency index which pages read a changed field, re-renders
//      them, and writes only those whose bytes changed (hash early cutoff)
//   4. rewrites the affected cards/docs chunks so listings show new values
//   5. removed cars: publishes a tombstone bitmap the site subtracts from every
//      result (so they vanish at once), deletes photo, sitemap entry, card/doc
//      rows and dependency edges — no rebuild needed
//   6. records the bitmap index parts that are now stale (patched by a full build)
//
// A "compact" job later removes tombstoned positions from every bitmap file
// (andNot) without re-rendering pages; positions stay as holes until a full build.

import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { createRenderer } from "../src/render.js";
import { DepsIndex, hashOf } from "../src/deps.js";
import { RoaringBitmap } from "../src/roaring.js";
import { BlobWriter } from "../src/indexer.js";
import { partsFor } from "../src/impact.js";
import { loadThumbs, siteData } from "../scripts/data.js";
import { getMeta, row, setMeta } from "./db.js";

const PHOTO_FIELDS = new Set(["color", "body_type"]); // the synthetic photo is drawn from these

export class Publisher {
  constructor({ db, schema, out = "dist", stateDir = "state", siteUrl = "http://localhost:4173", quietMs = 3000, maxWaitMs = 20000 }) {
    Object.assign(this, { db, schema, out, stateDir, siteUrl, quietMs, maxWaitMs });
    this.busy = false;
    this.reload();
  }

  /** (Re)loads what the last full build produced. */
  reload() {
    this.manifest = JSON.parse(readFileSync(join(this.out, "data/manifest.json"), "utf8"));
    this.deps = DepsIndex.load(join(this.stateDir, "deps"));
    const orderFile = join(this.stateDir, "doc-order.json");
    this.docOrder = existsSync(orderFile)
      ? JSON.parse(readFileSync(orderFile, "utf8"))
      : this.db.prepare("SELECT id FROM cars ORDER BY listed_at DESC, id DESC").all().map((r) => r.id);
    this.position = new Map(this.docOrder.map((id, i) => [id, i]));
    this.thumbs = loadThumbs(this.schema);
  }

  car(id) {
    const r = this.db.prepare("SELECT data FROM cars WHERE id = ?").get(id);
    if (!r) return null;
    const car = JSON.parse(r.data);
    car.thumb = this.thumbs.get(id) ?? null;
    return car;
  }

  // ------------------------------------------------------------ queue

  start() {
    this.timer = setInterval(() => this.tick(), 500);
    return this;
  }

  /** Seconds until a waiting update job runs (for the panel). */
  eta(job, now = Date.now()) {
    if (job.status !== "waiting") return null;
    if (job.kind !== "update" || job.force) return 0;
    const quiet = job.last_event_at + this.quietMs - now;
    const ceiling = job.created_at + this.maxWaitMs - now;
    return Math.max(0, Math.min(quiet, ceiling));
  }

  async tick() {
    if (this.busy) return;
    const now = Date.now();
    const job = this.db.prepare("SELECT * FROM jobs WHERE status = 'waiting' ORDER BY id").all().find((j) => this.eta(j, now) === 0);
    if (!job) return;
    this.busy = true;
    const started = Date.now();
    this.db.prepare("UPDATE jobs SET status = 'running', started_at = ? WHERE id = ?").run(started, job.id);
    try {
      const summary = job.kind === "full_build" ? await this.fullBuild(job)
        : job.kind === "compact" ? this.compact(job)
        : this.update(job);
      summary.ms = Date.now() - started;
      this.db.prepare("UPDATE jobs SET status = 'finished', finished_at = ?, summary = ? WHERE id = ?").run(Date.now(), JSON.stringify(summary), job.id);
    } catch (err) {
      console.error(`job #${job.id} failed`, err);
      this.db.prepare("UPDATE jobs SET status = 'failed', finished_at = ?, error = ? WHERE id = ?").run(Date.now(), String(err.stack ?? err), job.id);
    } finally {
      this.busy = false;
    }
  }

  // ------------------------------------------------------- update job

  update(job) {
    const t0 = performance.now();
    const items = this.db.prepare("SELECT * FROM job_items WHERE job_id = ? ORDER BY car_id").all(job.id);
    const created = [];
    const deleted = [];
    const changes = [];
    const photos = [];
    let touchedPairs = 0;
    let vanishedPairs = 0;
    const stale = new Set();

    for (const item of items) {
      if (item.op === "noop") continue;
      if (item.op === "delete") {
        deleted.push(item.car_id);
        continue;
      }
      const car = this.car(item.car_id);
      if (!car) continue;
      if (item.op === "create" || !this.deps.byPath.has(`car/${car.id}.html`)) {
        created.push(car);
        if (!existsSync(this.photoPath(car.id))) photos.push(car);
        stale.add("all index parts (add the car)");
        continue;
      }
      const fields = JSON.parse(item.fields);
      const before = JSON.parse(item.before);
      const effective = fields.filter((f) => JSON.stringify(before[f] ?? null) !== JSON.stringify(car[f] ?? null));
      touchedPairs += fields.length;
      vanishedPairs += fields.length - effective.length;
      if (effective.some((f) => PHOTO_FIELDS.has(f))) {
        rmSync(this.photoPath(car.id), { force: true }); // the "photo" changes with the paint
        photos.push(car);
        effective.push("thumb");
      }
      for (const f of effective) for (const p of partsFor(this.schema, f)) stale.add(p);
      if (effective.length) changes.push({ id: car.id, entity: `car:${car.id}`, fields: effective });
    }
    const t1 = performance.now();

    // photos first: pages and cards embed the new preview
    if (photos.length) this.renderPhotos(photos);
    const t2 = performance.now();

    const count = this.db.prepare("SELECT COUNT(*) AS n FROM cars").get().n;
    const renderer = createRenderer({ manifest: this.manifest, site: siteData(this.schema, count), siteUrl: this.siteUrl, image: this.schema.image });
    const rereads = new Map();
    const written = [];
    let unchanged = 0;
    let bytes = 0;
    const publish = (outputId, path, page) => {
      rereads.set(outputId, page);
      if (hashOf(page.html) === this.deps.outputs[outputId].hash) {
        unchanged++;
        return;
      }
      writeFileSync(join(this.out, path), page.html);
      this.deps.outputs[outputId].hash = hashOf(page.html);
      bytes += gzipSync(page.html).length;
      written.push(path);
    };

    // pages that read a changed field
    const affected = this.deps.affected(changes);
    affected.forEach((outputId) => {
      const { path } = this.deps.outputs[outputId];
      const id = Number(path.match(/^car\/(\d+)\.html$/)?.[1]);
      if (!id || deleted.includes(id)) return; // the home page is handled below
      const car = this.car(id);
      if (car) publish(outputId, path, renderer.renderCar(car));
    });
    // new cars get a page and a node in the dependency index
    for (const car of created) {
      const path = `car/${car.id}.html`;
      const page = renderer.renderCar(car);
      const outputId = this.deps.byPath.get(path) ?? this.deps.appendOutput(path, "car", "");
      publish(outputId, path, page);
    }
    // removed cars: page, dependency edges, photo, sitemap entry
    const noReads = { reads: new Set(), templates: [] };
    for (const id of deleted) {
      const path = `car/${id}.html`;
      rmSync(join(this.out, path), { force: true });
      const outputId = this.deps.byPath.get(path);
      if (outputId !== undefined) {
        this.deps.outputs[outputId].hash = "deleted";
        rereads.set(outputId, noReads); // drops it from every dependency bitmap
      }
      written.push(`${path} (removed)`);
    }
    if (deleted.length) {
      this.removePhotos(deleted);
      written.push(...this.removeFromSitemaps(deleted));
    }
    // the home page depends on a *query* (newest listings), not only on fields:
    // it is re-evaluated on every job and published only if its bytes changed
    const homeId = this.deps.byPath.get("index.html");
    if (homeId !== undefined) {
      const top = this.db.prepare("SELECT id FROM cars ORDER BY listed_at DESC, id DESC LIMIT ?").all(this.manifest.pageSize).map((r) => this.car(r.id));
      publish(homeId, "index.html", renderer.renderHome(top));
    }
    this.deps.replaceReads(rereads);
    const t3 = performance.now();

    // cards and docs chunks of cars that already have a position in the listing
    const cardChunks = new Set();
    const docChunks = new Set();
    for (const id of [...changes.map((c) => c.id), ...deleted]) {
      const pos = this.position.get(id);
      if (pos === undefined) continue;
      if (this.manifest.cards) cardChunks.add(Math.floor(pos / this.manifest.cards.chunkSize));
      docChunks.add(Math.floor(pos / this.manifest.docs.chunkSize));
    }
    for (const c of cardChunks) bytes += this.rewriteChunk(this.manifest.cards, c, (car) => this.manifest.cards.fields.map((f) => car[f] ?? null));
    for (const c of docChunks) bytes += this.rewriteChunk(this.manifest.docs, c, (car) => car);
    let tombstones = null;
    if (deleted.some((id) => this.position.has(id))) {
      tombstones = this.publishTombstones();
      bytes += tombstones.bytes;
      written.push(this.manifest.deleted.file, "manifest.json");
    }
    this.deps.save(join(this.stateDir, "deps"));
    const t4 = performance.now();

    if (stale.size && !getMeta(this.db, "index_stale_since")) setMeta(this.db, "index_stale_since", job.id);
    return {
      events: job.events,
      cars: items.length,
      touchedPairs,
      vanishedPairs,
      effectiveChanges: changes.reduce((s, c) => s + c.fields.length, 0),
      changedCars: changes.length,
      created: created.map((c) => c.id),
      deleted,
      photos: photos.length,
      candidates: affected.size,
      written,
      unchanged,
      cardFiles: cardChunks.size,
      docFiles: docChunks.size,
      bytesGzip: bytes,
      staleParts: [...stale],
      tombstones: tombstones?.count ?? null,
      timings: { coalesce: t1 - t0, photos: t2 - t1, pages: t3 - t2, listings: t4 - t3 },
    };
  }

  photoPath(id) {
    return join(this.schema.image.dir, `${id}.webp`);
  }

  renderPhotos(cars) {
    const tmp = join(this.stateDir, "photos-queue.jsonl");
    writeFileSync(tmp, cars.map((c) => JSON.stringify(c)).join("\n") + "\n");
    const r = spawnSync(process.execPath, ["scripts/photos.js", "--in", tmp, "--out", this.schema.image.dir, "--workers", "2"], { encoding: "utf8" });
    if (r.status !== 0) throw new Error(`photo rendering failed: ${r.stderr}`);
    this.thumbs = loadThumbs(this.schema);
  }

  /** Rewrites one chunk file with fresh rows for the cars still in the database. */
  rewriteChunk({ path, chunkSize }, chunk, toRow) {
    const file = join(this.out, "data", `${path}${chunk}.json`);
    const rows = JSON.parse(readFileSync(file, "utf8"));
    const ids = this.docOrder.slice(chunk * chunkSize, (chunk + 1) * chunkSize);
    ids.forEach((id, i) => {
      const car = this.car(id);
      rows[i] = car ? toRow(car) : null; // removed car: the slot stays, empty (its position is a hole)
    });
    const json = JSON.stringify(rows);
    writeFileSync(file, json);
    return gzipSync(json).length;
  }

  // ----------------------------------------------------- removed cars

  /** Positions (in the last full build) whose car is no longer in the database. */
  holes() {
    const alive = new Set(this.db.prepare("SELECT id FROM cars").all().map((r) => r.id));
    const positions = [];
    this.docOrder.forEach((id, pos) => {
      if (!alive.has(id)) positions.push(pos);
    });
    return RoaringBitmap.fromSorted(positions);
  }

  /** Writes the tombstone bitmap and points the manifest at it. */
  publishTombstones() {
    const bitmap = this.holes();
    const bytes = bitmap.serialize();
    const file = "index/deleted.bin";
    writeFileSync(join(this.out, "data", file), bytes);
    this.manifest.deleted = { file, count: bitmap.size, version: hashOf(bytes) };
    this.writeManifest();
    return { count: bitmap.size, bytes: bytes.length };
  }

  writeManifest() {
    writeFileSync(join(this.out, "data/manifest.json"), JSON.stringify(this.manifest));
  }

  removePhotos(ids) {
    for (const id of ids) rmSync(this.photoPath(id), { force: true });
    const file = join(this.schema.image.dir, "thumbs.tsv");
    if (!existsSync(file)) return;
    const gone = new Set(ids.map(String));
    const lines = readFileSync(file, "utf8").split("\n").filter((l) => l && !gone.has(l.split("\t")[0]));
    writeFileSync(file, lines.join("\n") + "\n");
    this.thumbs = loadThumbs(this.schema);
  }

  removeFromSitemaps(ids) {
    const changed = [];
    const files = readdirSync(this.out).filter((f) => /^sitemap-\d+\.xml$/.test(f));
    for (const f of files) {
      const path = join(this.out, f);
      let xml = readFileSync(path, "utf8");
      const before = xml.length;
      for (const id of ids) xml = xml.replace(new RegExp(`<url><loc>[^<]*/car/${id}\\.html</loc>.*?</url>\\n?`), "");
      if (xml.length !== before) {
        writeFileSync(path, xml);
        changed.push(f);
      }
    }
    return changed;
  }

  // -------------------------------------------------------- compact job
  // Removes tombstoned positions from every bitmap file. Pages are untouched;
  // sort permutations stay valid (removed positions are never in a result).

  compact() {
    const m = this.manifest;
    const holes = this.holes();
    if (holes.isEmpty()) return { removed: 0, files: [], bytesGzip: 0 };
    const dataDir = join(this.out, "data");
    const read = (file) => {
      const b = readFileSync(join(dataDir, file));
      return b.buffer.slice(b.byteOffset, b.byteOffset + b.length);
    };
    const files = [];
    let bytesGzip = 0;
    const write = (file, bytes) => {
      writeFileSync(join(dataDir, file), bytes);
      files.push(file);
      bytesGzip += gzipSync(bytes).length;
    };

    // facets and flags (core.bin)
    const core = read(m.core.file);
    const blob = new BlobWriter();
    const fresh = []; // [facetIndex][valueIndex] → compacted bitmap, reused by search
    m.facets.forEach((f, fi) => {
      fresh[fi] = f.values.map((v) => {
        const bm = RoaringBitmap.deserialize(core, v.off).andNot(holes);
        v.off = blob.add(bm.serialize());
        v.count = bm.size;
        return bm;
      });
    });
    for (const f of m.flags) {
      const bm = RoaringBitmap.deserialize(core, f.off).andNot(holes);
      f.off = blob.add(bm.serialize());
      f.count = bm.size;
    }
    const coreBytes = blob.toBytes();
    write(m.core.file, coreBytes);
    m.core.bytes = coreBytes.length;

    // ranges: column value becomes NULL, bucket bitmaps lose the positions
    const NULL = 0xffffffff;
    for (const r of m.ranges) {
      const buf = read(r.file);
      const column = new Uint32Array(buf.slice(r.columnOff, r.columnOff + m.count * 4));
      holes.forEach((pos) => (column[pos] = NULL));
      const out = new BlobWriter();
      out.add(new Uint8Array(column.buffer));
      let count = 0;
      for (const b of r.buckets) {
        const bm = RoaringBitmap.deserialize(buf, b.off).andNot(holes);
        b.off = out.add(bm.serialize());
        b.count = bm.size;
        count += bm.size;
      }
      r.count = count;
      const bytes = out.toBytes();
      write(r.file, bytes);
      r.bytes = bytes.length;
    }

    // search: postings lose the positions; term counts are recomputed
    if (m.search) {
      const buf = read(m.search.file);
      const len = new DataView(buf).getUint32(0, true);
      const meta = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 4, len)));
      const out = new BlobWriter();
      meta.posts = meta.posts.map((off, i) => {
        const parts = [];
        const refs = meta.refs[i];
        for (let k = 0; k < refs.length; k += 2) parts.push(fresh[refs[k]][refs[k + 1]]);
        let post = -1;
        if (off >= 0) {
          const bm = RoaringBitmap.deserialize(buf, m.search.postingsOff + off).andNot(holes);
          post = out.add(bm.serialize());
          parts.push(bm);
        }
        meta.counts[i] = RoaringBitmap.orMany(parts).size;
        return post;
      });
      const header = new TextEncoder().encode(JSON.stringify(meta));
      const pad = (4 - ((4 + header.length) % 4)) % 4;
      const postings = out.toBytes();
      const bytes = new Uint8Array(4 + header.length + pad + postings.length);
      new DataView(bytes.buffer).setUint32(0, header.length, true);
      bytes.set(header, 4);
      bytes.set(postings, 4 + header.length + pad);
      write(m.search.file, bytes);
      m.search.bytes = bytes.length;
      m.search.postingsOff = 4 + header.length + pad;
    }

    // tombstones stay: positions are holes until a full build renumbers them
    this.writeManifest();
    files.push("manifest.json");
    setMeta(this.db, "compacted", holes.size);
    return { removed: holes.size, files, bytesGzip };
  }

  // --------------------------------------------------- full build job

  async fullBuild() {
    const t0 = Date.now();
    const lines = this.db.prepare("SELECT data FROM cars ORDER BY id").all().map((r) => r.data);
    writeFileSync("data/cars.jsonl", lines.join("\n") + "\n");
    const output = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ["scripts/build.js", "--in", "data/cars.jsonl", "--out", this.out, "--state", this.stateDir, "--site-url", this.siteUrl]);
      let log = "";
      child.stdout.on("data", (d) => (log += d));
      child.stderr.on("data", (d) => (log += d));
      child.on("exit", (code) => (code === 0 ? resolve(log) : reject(new Error(`build exited with ${code}\n${log.slice(-2000)}`))));
    });
    this.reload();
    setMeta(this.db, "index_stale_since", null);
    setMeta(this.db, "compacted", null);
    return { cars: lines.length, exportMs: Date.now() - t0, log: output.trim().split("\n").slice(0, 8) };
  }
}

export { row };
