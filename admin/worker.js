// Publishes changes from SQLite to the static site.
//
// Scheduling (debounce with a ceiling, as in an audio compressor's attack/release):
//   an update job collects changes while "waiting"; it runs when no change
//   arrived for QUIET ms, or when it has been open for MAX_WAIT ms, or when
//   forced from the panel. Merges and full builds run when they reach the head.
//
// The search index is a log-structured pair (like Lucene's segments):
//   base index   immutable files from the last full build or merge
//   delta        a small segment with every car added or changed since then
//   tombstones   base positions that are gone (deleted, or superseded by the delta)
// The browser combines them at query time, so every change is visible in
// filters, counts, sorting and search as soon as its job finishes.
//
// An update job:
//   1. coalesces its outbox (only fields whose final value differs from the
//      value before the job started count — 10 → 20 → 10 is a no-op)
//   2. renders photos for new cars, or for cars whose colour/body changed
//   3. asks the dependency index which pages read a changed field, re-renders
//      them, and writes only those whose bytes changed (hash early cutoff);
//      the home page (a query, "newest listings") is always re-evaluated
//   4. removed cars lose page, photo, preview, sitemap entry and dependency edges
//   5. rebuilds the delta segment and the tombstones (a few KB) and points the
//      manifest at them
//
// A merge job folds delta and tombstones back into a fresh base index (index
// files only — pages are untouched) when the delta grows.

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { gzipSync } from "node:zlib";
import { createRenderer } from "../src/render.js";
import { DepsIndex, hashOf } from "../src/deps.js";
import { RoaringBitmap } from "../src/roaring.js";
import { buildIndex } from "../src/indexer.js";
import { baseSortState, buildDelta } from "../src/segments.js";
import { loadThumbs, siteData } from "../scripts/data.js";
import { row, setMeta } from "./db.js";

const PHOTO_FIELDS = new Set(["color", "body_type"]); // the synthetic photo is drawn from these
const newestFirst = (a, b) => (a.listed_at !== b.listed_at ? (a.listed_at < b.listed_at ? 1 : -1) : b.id - a.id);

export class Publisher {
  constructor({ db, schema, out = "dist", stateDir = "state", siteUrl = "http://localhost:4173", quietMs = 3000, maxWaitMs = 20000 }) {
    Object.assign(this, { db, schema, out, stateDir, siteUrl, quietMs, maxWaitMs });
    this.busy = false;
    this.reload();
  }

  /** (Re)loads what the last full build or merge produced. */
  reload() {
    this.manifest = JSON.parse(readFileSync(join(this.out, "data/manifest.json"), "utf8"));
    this.deps = DepsIndex.load(join(this.stateDir, "deps"));
    const orderFile = join(this.stateDir, "doc-order.json");
    this.docOrder = existsSync(orderFile)
      ? JSON.parse(readFileSync(orderFile, "utf8"))
      : this.db.prepare("SELECT id FROM cars ORDER BY listed_at DESC, id DESC").all().map((r) => r.id);
    this.position = new Map(this.docOrder.map((id, i) => [id, i]));
    this.thumbs = loadThumbs(this.schema);
    this.baseSort = this.loadBaseSort();
  }

  /** Base values in each sort order (written by the build and by merges). */
  loadBaseSort() {
    const file = join(this.stateDir, "base-sort.json");
    if (existsSync(file)) return JSON.parse(readFileSync(file, "utf8"));
    // Older builds: rebuild it from the docs chunks, which hold the base records.
    const { path, chunkSize, chunks } = this.manifest.docs;
    const records = [];
    for (let c = 0; c < chunks; c++) {
      const rows = JSON.parse(readFileSync(join(this.out, "data", `${path}${c}.json`), "utf8"));
      rows.forEach((r, i) => (records[c * chunkSize + i] = r ?? {}));
    }
    const state = baseSortState(records.slice(0, this.manifest.count), this.schema);
    writeFileSync(file, JSON.stringify(state));
    return state;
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

  /** Milliseconds until a waiting update job runs (for the panel). */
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
        : job.kind === "merge" || job.kind === "compact" ? this.merge(job)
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
    const withPages = this.manifest.pages !== false;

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
    for (const car of withPages ? created : []) {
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
    if (created.length && withPages) written.push(...this.addToSitemap(created));
    // the home page depends on a *query* (newest listings), not only on fields:
    // it is re-evaluated on every job and published only if its bytes changed
    const homeId = this.deps.byPath.get("index.html");
    if (homeId !== undefined) {
      const top = this.db.prepare("SELECT id FROM cars ORDER BY listed_at DESC, id DESC LIMIT ?").all(this.manifest.pageSize).map((r) => this.car(r.id));
      publish(homeId, "index.html", renderer.renderHome(top));
    }
    this.deps.replaceReads(rereads);
    const t3 = performance.now();

    // the index: cars added or changed join the delta segment; their base
    // positions (and those of removed cars) become tombstones
    const enter = this.db.prepare("INSERT OR IGNORE INTO delta (id) VALUES (?)");
    const leave = this.db.prepare("DELETE FROM delta WHERE id = ?");
    this.db.transaction(() => {
      for (const c of changes) enter.run(c.id);
      for (const c of created) enter.run(c.id);
      for (const id of deleted) leave.run(id);
    })();
    let segments = null;
    if (changes.length || created.length || deleted.length) {
      segments = this.publishSegments();
      bytes += segments.bytes;
      written.push(...segments.files);
    }
    this.deps.save(join(this.stateDir, "deps"));
    const t4 = performance.now();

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
      bytesGzip: bytes,
      delta: segments ? { cars: segments.deltaCars, tombstones: segments.tombstones, bytesGzip: segments.bytes } : null,
      timings: { coalesce: t1 - t0, photos: t2 - t1, pages: t3 - t2, index: t4 - t3 },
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

  // --------------------------------------------------------- segments

  /** Base positions whose car is gone or lives in the delta now. */
  tombstones() {
    const alive = new Set(this.db.prepare("SELECT id FROM cars").all().map((r) => r.id));
    const inDelta = new Set(this.db.prepare("SELECT id FROM delta").all().map((r) => r.id));
    const positions = [];
    this.docOrder.forEach((id, pos) => {
      if (!alive.has(id) || inDelta.has(id)) positions.push(pos);
    });
    return RoaringBitmap.fromSorted(positions);
  }

  /** Writes the delta segment, its cards and the tombstones; updates the manifest. */
  publishSegments() {
    const dataDir = join(this.out, "data");
    const files = [];
    let bytes = 0;
    const write = (file, content) => {
      mkdirSync(dirname(join(dataDir, file)), { recursive: true });
      writeFileSync(join(dataDir, file), content);
      files.push(file);
      bytes += gzipSync(content).length;
    };

    const cars = this.db.prepare("SELECT id FROM delta").all().map((r) => this.car(r.id)).filter(Boolean);
    if (cars.length) {
      const { segment, cardChunks } = buildDelta(cars, this.schema, this.manifest, this.baseSort);
      const version = hashOf(JSON.stringify(segment));
      segment.version = version;
      write(`delta/${version}.json`, JSON.stringify(segment));
      cardChunks.forEach((rows, k) => write(`delta/${version}/cards/${k}.json`, JSON.stringify(rows)));
      this.manifest.delta = {
        version, count: segment.count, file: `delta/${version}.json`,
        cards: { path: `delta/${version}/cards/`, chunkSize: this.manifest.cards.chunkSize },
      };
    } else {
      this.manifest.delta = null;
    }
    this.pruneDeltas();

    const holes = this.tombstones();
    if (holes.size) {
      const tomb = holes.serialize();
      write("index/deleted.bin", tomb);
      this.manifest.deleted = { file: "index/deleted.bin", count: holes.size, version: hashOf(tomb) };
    } else {
      delete this.manifest.deleted;
    }
    write("manifest.json", JSON.stringify(this.manifest));
    return { files, bytes, deltaCars: cars.length, tombstones: holes.size };
  }

  /** Keeps the current and the previous delta (visitors mid-session may still use it). */
  pruneDeltas() {
    const dir = join(this.out, "data/delta");
    if (!existsSync(dir)) return;
    const keep = new Set([this.manifest.delta?.version, this.previousDelta].filter(Boolean));
    for (const name of readdirSync(dir)) {
      if (!keep.has(name.replace(/\.json$/, ""))) rmSync(join(dir, name), { recursive: true, force: true });
    }
    this.previousDelta = this.manifest.delta?.version ?? null;
  }

  // ------------------------------------------------------------ merge
  // Folds delta and tombstones into a fresh base index built from SQLite.
  // Index, cards and docs files are rewritten (positions are renumbered);
  // pages, photos and the dependency index stay as they are.

  merge() {
    const t0 = performance.now();
    const records = this.db.prepare("SELECT data FROM cars").all().map((r) => {
      const car = JSON.parse(r.data);
      car.thumb = this.thumbs.get(car.id) ?? null;
      return car;
    }).sort(newestFirst);
    const before = { delta: this.manifest.delta?.count ?? 0, tombstones: this.manifest.deleted?.count ?? 0 };
    const schema = { ...this.schema, pages: this.manifest.pages !== false };
    const { files } = buildIndex(records, schema);
    const dataDir = join(this.out, "data");
    rmSync(join(dataDir, "delta"), { recursive: true, force: true });
    rmSync(join(dataDir, "index/deleted.bin"), { force: true });
    let indexBytes = 0;
    let written = 0;
    for (const [path, content] of Object.entries(files)) {
      if (!schema.pages && path.startsWith("docs/")) continue;
      const target = join(dataDir, path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, content);
      written++;
      if (!path.startsWith("cards/") && !path.startsWith("docs/")) indexBytes += gzipSync(content).length;
    }
    writeFileSync(join(this.stateDir, "doc-order.json"), JSON.stringify(records.map((r) => r.id)));
    writeFileSync(join(this.stateDir, "base-sort.json"), JSON.stringify(baseSortState(records, this.schema)));
    this.db.prepare("DELETE FROM delta").run();
    this.previousDelta = null;
    this.reload();
    return { cars: records.length, foldedDelta: before.delta, purgedTombstones: before.tombstones, files: written, indexBytesGzip: indexBytes, mergeMs: performance.now() - t0 };
  }

  // ---------------------------------------------------- removed cars

  removePhotos(ids) {
    for (const id of ids) rmSync(this.photoPath(id), { force: true });
    const file = join(this.schema.image.dir, "thumbs.tsv");
    if (!existsSync(file)) return;
    const gone = new Set(ids.map(String));
    const lines = readFileSync(file, "utf8").split("\n").filter((l) => l && !gone.has(l.split("\t")[0]));
    writeFileSync(file, lines.join("\n") + "\n");
    this.thumbs = loadThumbs(this.schema);
  }

  sitemaps() {
    return readdirSync(this.out).filter((f) => /^sitemap-\d+\.xml$/.test(f)).sort((a, b) => Number(a.match(/\d+/)[0]) - Number(b.match(/\d+/)[0]));
  }

  removeFromSitemaps(ids) {
    const changed = [];
    for (const f of this.sitemaps()) {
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

  /** Appends new cars to the last sitemap (the 50,000-URL limit is checked by full builds). */
  addToSitemap(cars) {
    const last = this.sitemaps().at(-1);
    if (!last) return [];
    const path = join(this.out, last);
    const urls = cars.map((c) => `<url><loc>${this.siteUrl}/car/${c.id}.html</loc><lastmod>${c.listed_at}</lastmod></url>`).join("\n");
    writeFileSync(path, readFileSync(path, "utf8").replace("</urlset>", `${urls}\n</urlset>`));
    return [last];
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
    this.db.prepare("DELETE FROM delta").run();
    this.previousDelta = null;
    this.reload();
    setMeta(this.db, "index_stale_since", null);
    return { cars: lines.length, exportMs: Date.now() - t0, log: output.trim().split("\n").slice(0, 8) };
  }
}

export { row };
