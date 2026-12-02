// Publishes changes from SQLite to the static site.
//
// Scheduling (debounce with a ceiling, sized by a compressor — see src/control.js):
//   an update job collects changes while "waiting"; it runs when no change
//   arrived for QUIET ms, or when it has been open for MAX_WAIT ms, or when
//   forced from the panel. Both windows grow with the event rate's envelope,
//   so bursts are published in bigger, better-coalesced batches. Merges and
//   full builds run when they reach the head. A merge is queued automatically
//   when the delta is big and a Schmitt trigger says traffic is calm (or when
//   the delta hits its ceiling).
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
//
// Publishing is a snapshot protocol (model-checked in proofs/tla/Publish.tla):
// every file manifest.json points to is immutable — the delta and the
// tombstones are named by their hash, a merge writes a new generation under
// data/g/<n>/ — and manifest.json is replaced atomically, last. The last KEEP
// versions stay on disk for visitors who are still loading an older manifest;
// a visitor who finds a file gone starts over from the manifest (site/app.js).

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { gzipSync } from "node:zlib";
import { createRenderer } from "../src/render.js";
import { DepsIndex, hashOf } from "../src/deps.js";
import { RoaringBitmap } from "../src/roaring.js";
import { buildIndex } from "../src/indexer.js";
import { baseSortState, buildDelta } from "../src/segments.js";
import { loadThumbs, siteData } from "../scripts/data.js";
import { Scheduler } from "../src/control.js";
import { jobTelemetry, newTraceId, send as sendOps } from "./ops.js";
import { FORMAT } from "../src/format.js";
import { changedTemplates, installRelease, loadChannels, materialize, openRelease, saveChannels } from "../scripts/release.js";
import { row, setMeta } from "./db.js";

const KEEP = 2; // versions and generations kept on disk (Keep in proofs/tla/Publish.tla)

/** Files written since the last send (absolute or relative to the cwd): an
 *  incremental send copies exactly these instead of scanning the site. */
const written = new Set();

/** Replaces a file atomically: a reader gets the old bytes or the new ones, never a mix. */
function writeAtomic(file, content) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, content);
  renameSync(tmp, file);
  written.add(file);
}

/** Points every base-index path of a manifest into a generation directory. */
function prefixManifest(m, prefix) {
  m.core.file = prefix + m.core.file;
  for (const r of m.ranges) r.file = prefix + r.file;
  for (const s of m.sorts) if (s.file) s.file = prefix + s.file;
  if (m.search) m.search.file = prefix + m.search.file;
  if (m.cards) m.cards.path = prefix + m.cards.path;
  if (m.docs) m.docs.path = prefix + m.docs.path;
}

const PHOTO_FIELDS = new Set(["color", "body_type"]); // the synthetic photo is drawn from these
const newestFirst = (a, b) => (a.listed_at !== b.listed_at ? (a.listed_at < b.listed_at ? 1 : -1) : b.id - a.id);

export class Publisher {
  constructor({ db, schema, out = "dist", stateDir = "state", siteUrl = "http://localhost:4173", quietMs = 3000, maxWaitMs = 20000, control = {}, autoMerge = true, channelsFile, sync = null }) {
    Object.assign(this, { db, schema, out, stateDir, siteUrl, autoMerge, channelsFile, sync });
    // the first send compares contents (the other side may hold an equivalent build);
    // after that, a job's files go alone, and a full send (with deletions) follows
    // merges, rebuilds, failures and at least every hour
    this.syncState = { pending: Boolean(sync), first: true, full: true, retryAt: 0, sentFrom: 0, fullAt: 0 };
    this.control = new Scheduler({ quietMs, maxWaitMs, ...control });
    this.busy = false;
    this.reload();
    // what the last KEEP published manifests pointed to (in memory: after a restart
    // only the current one is known, and visitors fall back to starting over)
    this.history = { delta: [this.manifest.delta?.version ?? null], tomb: [this.manifest.deleted?.file ?? null], gen: [this.manifest.generation ?? 0] };
  }

  /** (Re)loads what the last full build or merge produced. */
  reload() {
    this.manifest = JSON.parse(readFileSync(join(this.out, "data/manifest.json"), "utf8"));
    this.channels = this.loadChannelState();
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

  get quietMs() {
    return this.control.quietMs;
  }

  get maxWaitMs() {
    return this.control.maxWaitMs;
  }

  /** Feeds the event counter to the scheduler; queues a merge when it says so. */
  observe(now = Date.now()) {
    const { total } = this.db.prepare("SELECT COALESCE(SUM(events), 0) AS total FROM jobs WHERE kind = 'update'").get();
    this.control.observe(total, now);
    // A job's deadline is fixed by the windows in effect when it opened: a burst
    // that starts later may not delay changes that were already waiting.
    this.db.prepare("UPDATE jobs SET max_wait_ms = ? WHERE kind = 'update' AND status = 'waiting' AND max_wait_ms IS NULL").run(this.control.maxWaitMs);
    if (!this.autoMerge) return null;
    const reason = this.control.mergeReason(this.manifest.delta?.count ?? 0);
    if (!reason) return null;
    const pending = this.db.prepare("SELECT 1 FROM jobs WHERE kind IN ('merge', 'compact', 'full_build') AND status IN ('waiting', 'running')").get();
    if (pending) return null;
    const id = this.db.prepare("INSERT INTO jobs (kind, status, created_at, last_event_at, note) VALUES ('merge', 'waiting', ?, ?, ?)")
      .run(now, now, `auto: ${reason}`).lastInsertRowid;
    return Number(id);
  }

  /** Milliseconds until a waiting update job runs (for the panel). */
  eta(job, now = Date.now()) {
    if (job.status !== "waiting") return null;
    if (job.kind !== "update" || job.force) return 0;
    const quiet = job.last_event_at + this.quietMs - now;
    const ceiling = job.created_at + Math.min(job.max_wait_ms ?? Infinity, this.maxWaitMs) - now;
    return Math.max(0, Math.min(quiet, ceiling));
  }

  async tick() {
    const now = Date.now();
    this.observe(now);
    if (this.busy) return;
    const job = this.db.prepare("SELECT * FROM jobs WHERE status = 'waiting' ORDER BY id").all().find((j) => this.eta(j, now) === 0);
    if (!job) {
      if (this.syncState.pending && now >= this.syncState.retryAt) {
        this.busy = true;
        await this.sendSite().finally(() => { this.busy = false; });
      }
      return;
    }
    this.busy = true;
    const started = Date.now();
    const traceId = newTraceId(); // one id per job: its log line and anything correlated with it
    this.db.prepare("UPDATE jobs SET status = 'running', started_at = ? WHERE id = ?").run(started, job.id);
    let summary;
    let error;
    try {
      summary = job.kind === "full_build" ? await this.fullBuild(job)
        : job.kind === "merge" || job.kind === "compact" ? this.merge(job)
        : job.kind === "beta" ? this.publishBeta()
        : job.kind === "promote" ? this.promote()
        : this.update(job);
      summary.ms = Date.now() - started;
      summary.traceId = traceId;
      this.db.prepare("UPDATE jobs SET status = 'finished', finished_at = ?, summary = ? WHERE id = ?").run(Date.now(), JSON.stringify(summary), job.id);
    } catch (err) {
      error = err;
      console.error(`job #${job.id} failed (trace ${traceId})`, err);
      this.db.prepare("UPDATE jobs SET status = 'failed', finished_at = ?, error = ? WHERE id = ?").run(Date.now(), String(err.stack ?? err), job.id);
    }
    try {
      if (!error && this.sync) {
        this.syncState.pending = true;
        if (job.kind !== "update") this.syncState.full = true; // rebuilds, merges, channel changes delete files
        await this.sendSite();
      }
    } finally {
      this.busy = false;
    }
    sendOps(jobTelemetry(job, { summary, error, ms: Date.now() - started, traceId })).catch(() => {});
  }

  /** What jobs wrote since the last send, as paths inside the site (photos live
   *  outside it, in the image folder the site's img/ points to). */
  writtenPaths() {
    const out = resolve(this.out);
    const images = resolve(this.schema.image.dir);
    const imgPrefix = dirname(this.schema.image.path ?? "img/{id}.webp"); // "img"
    const paths = [];
    for (const f of written) {
      const abs = resolve(f);
      if (abs.startsWith(out + sep)) paths.push(relative(out, abs).split(sep).join("/"));
      else if (abs.startsWith(images + sep)) paths.push(`${imgPrefix}/${relative(images, abs).split(sep).join("/")}`);
    }
    return paths.filter((p) => p !== "data/manifest.json");
  }

  /** Sends the site (PUBLISH_TARGET); on failure, tries again in 30 s or after the next job. */
  async sendSite() {
    const st = this.syncState;
    const started = Date.now();
    const full = st.first || st.full || started - st.fullAt > 3_600_000;
    try {
      const files = full ? null : this.writtenPaths();
      written.clear();
      const r = await this.sync({ full, checksum: st.first, files });
      this.syncState = { pending: false, first: false, full: false, retryAt: 0, sentFrom: started, fullAt: full ? started : st.fullAt };
      console.log(`site sent in ${r.ms} ms (${r.mode}${r.files === null ? "" : `, ${r.files} files`})`);
      sendOps({ metrics: [{ name: "publish_sync_ms", labels: { mode: r.mode }, value: r.ms, ts: Date.now() }], logs: [] }).catch(() => {});
    } catch (err) {
      Object.assign(st, { full: true, retryAt: Date.now() + 30_000 });
      console.error(`site not sent, retrying in 30 s: ${err.message}`);
      // an ERROR in ops.logs: the "publisher failed" alert reads it
      const ts = Date.now();
      sendOps({
        metrics: [{ name: "publish_sync_failures", labels: { mode: full ? "full" : "incremental" }, value: 1, ts }],
        logs: [{ level: "ERROR", message: "site not sent", target: "publisher", fields: { error: String(err.message).slice(0, 500), mode: full ? "full" : "incremental" }, trace_id: "", ts }],
      }).catch(() => {});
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
      if (item.op === "create" || !this.published(car.id)) {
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
    const withPages = this.manifest.pages !== false;
    // every channel re-renders, with its own templates, the pages that read a change
    const acc = { written: [], unchanged: 0, bytes: 0, candidates: 0 };
    const renderers = new Map(this.channels.map((ch) => [ch, this.rendererFor(ch, count)]));
    const rereads = new Map(this.channels.map((ch) => [ch, new Map()]));
    for (const ch of this.channels) {
      const renderer = renderers.get(ch);
      const publish = (outputId, path, page) => this.publishPage(ch, acc, rereads.get(ch), outputId, path, page);
      const affected = ch.deps.affected(changes);
      acc.candidates += affected.size;
      affected.forEach((outputId) => {
        const { path } = ch.deps.outputs[outputId];
        const id = Number(path.match(/^car\/(\d+)\.html$/)?.[1]);
        if (!id || deleted.includes(id)) return; // the home page is handled below
        const car = this.car(id);
        if (car) publish(outputId, path, renderer.renderCar(car));
      });
      // new cars get a page and a node in the dependency index
      for (const car of withPages ? created : []) {
        const path = `car/${car.id}.html`;
        const outputId = ch.deps.byPath.get(path) ?? ch.deps.appendOutput(path, "car", "");
        publish(outputId, path, renderer.renderCar(car));
      }
      // removed cars: page and dependency edges
      for (const id of deleted) {
        const path = `car/${id}.html`;
        const outputId = ch.deps.byPath.get(path);
        if (outputId === undefined) continue;
        rmSync(join(this.out, ch.prefix, path), { force: true });
        ch.deps.outputs[outputId].hash = "deleted";
        rereads.get(ch).set(outputId, { reads: new Set(), templates: [] }); // drops it from every dependency bitmap
        acc.written.push(`${ch.prefix}${path} (removed)`);
      }
    }
    // shared by the channels: photos and the sitemaps (production's)
    if (deleted.length) {
      this.removePhotos(deleted);
      acc.written.push(...this.removeFromSitemaps(deleted));
    }
    if (created.length && withPages) acc.written.push(...this.addToSitemap(created));
    const { written } = acc;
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
      acc.bytes += segments.bytes;
      written.push(...segments.files);
    }
    // the home page depends on a *query* (newest listings), not only on fields,
    // and preloads the files of the manifest just published: it is re-evaluated
    // on every job, after the switch, and published only if its bytes changed
    for (const ch of this.channels) {
      const home = this.homePage(ch, renderers.get(ch));
      if (home) this.publishPage(ch, acc, rereads.get(ch), home.outputId, "index.html", home.page);
      ch.deps.replaceReads(rereads.get(ch));
      ch.deps.save(ch.depsDir);
    }
    const { unchanged, bytes } = acc;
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
      candidates: acc.candidates,
      written,
      unchanged,
      bytesGzip: bytes,
      delta: segments ? { cars: segments.deltaCars, tombstones: segments.tombstones, bytesGzip: segments.bytes } : null,
      timings: { coalesce: t1 - t0, photos: t2 - t1, pages: t3 - t2, index: t4 - t3 },
    };
  }

  // ---------------------------------------------------------- channels

  /** What each channel runs, as the last build or promotion published it. */
  loadChannelState() {
    return Object.entries(loadChannels(this.channelsFile)).map(([name, channel]) => {
      const prefix = channel.prefix ?? "";
      const file = join(this.out, prefix, "release.json");
      if (!existsSync(file)) throw new Error(`${file} is missing: ${this.out} was built before channels existed, rebuild it (npm run build)`);
      const running = JSON.parse(readFileSync(file, "utf8"));
      const depsDir = join(this.stateDir, "channels", name, "deps");
      return {
        name, ...channel, prefix, depsDir,
        release: openRelease(join(this.stateDir, "releases", running.id)),
        deps: DepsIndex.load(depsDir),
      };
    });
  }

  channel(name) {
    return this.channels.find((ch) => ch.name === name);
  }

  /** The production channel's dependency index (the panel's Dependencies tab). */
  get deps() {
    return (this.channel("production") ?? this.channels[0]).deps;
  }

  rendererFor(ch, count = this.db.prepare("SELECT COUNT(*) AS n FROM cars").get().n) {
    return createRenderer({
      root: ch.release.templatesDir, manifest: this.manifest, site: siteData(this.schema, count),
      siteUrl: this.siteUrl, image: this.schema.image, channel: ch, assets: ch.release.assets,
    });
  }

  /** Writes a channel's page if its bytes changed (early cutoff) and records what it read. */
  publishPage(ch, acc, rereads, outputId, path, page) {
    rereads.set(outputId, page);
    const hash = hashOf(page.html);
    if (hash === ch.deps.outputs[outputId].hash) {
      acc.unchanged++;
      return;
    }
    writeAtomic(join(this.out, ch.prefix, path), page.html);
    ch.deps.outputs[outputId].hash = hash;
    acc.bytes += gzipSync(page.html).length;
    acc.written.push(ch.prefix + path);
  }

  /** Whether a car is in the published data (the base index or the delta). */
  published(id) {
    return this.position.has(id) || Boolean(this.db.prepare("SELECT 1 FROM delta WHERE id = ?").get(id));
  }

  /**
   * Points a channel at a release and re-renders its pages: all of them when the
   * code or styles changed (every page names them), otherwise only those that
   * used a changed template (the dependency index knows). Early cutoff skips
   * pages whose bytes did not change.
   */
  installChannel(ch, release) {
    const t0 = performance.now();
    const previous = ch.release;
    const templates = changedTemplates(previous, release);
    const everything = JSON.stringify(previous.assets) !== JSON.stringify(release.assets);
    installRelease(release, join(this.out, ch.prefix), { legacyAliases: ch.prefix === "" });
    ch.release = release;
    const renderer = this.rendererFor(ch);
    const targets = new Set();
    ch.deps.outputs.forEach((o, id) => {
      if (o.hash !== "deleted" && (everything || templates.some((t) => ch.deps.usersOfTemplate(t).has(id)))) targets.add(id);
    });
    const acc = { written: [], unchanged: 0, bytes: 0 };
    const rereads = new Map();
    for (const outputId of targets) {
      const { path } = ch.deps.outputs[outputId];
      if (path === "index.html") {
        const home = this.homePage(ch, renderer);
        if (home) this.publishPage(ch, acc, rereads, outputId, path, home.page);
        continue;
      }
      const car = this.car(Number(path.match(/^car\/(\d+)\.html$/)?.[1]));
      if (car) this.publishPage(ch, acc, rereads, outputId, path, renderer.renderCar(car));
    }
    ch.deps.replaceReads(rereads);
    ch.deps.save(ch.depsDir);
    return {
      channel: ch.name, from: previous.id, to: release.id, sha: release.sha, dirty: release.dirty,
      templates, assetsChanged: everything, rendered: targets.size, written: acc.written.length, unchanged: acc.unchanged,
      bytesGzip: acc.bytes, ms: performance.now() - t0,
    };
  }

  /** Publishes the working tree to the beta channel. */
  publishBeta() {
    const beta = this.channel("beta");
    if (!beta) throw new Error("no beta channel in channels.json");
    const release = materialize(beta, { cacheDir: join(this.stateDir, "releases") });
    if (release.format !== FORMAT) throw new Error(`the working tree reads data format ${release.format}; the published data is format ${FORMAT}`);
    return this.installChannel(beta, release);
  }

  /** Whether beta can be approved, and why not. */
  promotion() {
    const beta = this.channel("beta");
    const production = this.channel("production");
    if (!beta || !production) return { ok: false, reason: "channels.json needs a beta and a production channel" };
    if (beta.release.id === production.release.id) return { ok: false, reason: "production already runs this release" };
    if (beta.release.dirty || !beta.release.sha) return { ok: false, reason: "beta has uncommitted changes: commit them and publish to beta again" };
    return { ok: true, templates: changedTemplates(production.release, beta.release) };
  }

  /** Approves beta: production runs the same release, and channels.json records its commit. */
  promote({ requireCommit = true } = {}) {
    const check = this.promotion();
    if (!check.ok && (requireCommit || !/uncommitted/.test(check.reason))) throw new Error(check.reason);
    const beta = this.channel("beta");
    const production = this.channel("production");
    const summary = this.installChannel(production, beta.release);
    if (beta.release.sha && !beta.release.dirty) {
      const channels = loadChannels(this.channelsFile);
      channels.production.ref = beta.release.sha;
      saveChannels(channels, this.channelsFile);
      production.ref = beta.release.sha;
    }
    return summary;
  }

  /** The home page as of now: the newest listings, and preload hints for the current manifest. */
  homePage(ch, renderer) {
    const outputId = ch.deps.byPath.get("index.html");
    if (outputId === undefined) return null;
    const top = this.db.prepare("SELECT id FROM cars ORDER BY listed_at DESC, id DESC LIMIT ?").all(this.manifest.pageSize).map((r) => this.car(r.id));
    return { outputId, page: renderer.renderHome(top) };
  }

  photoPath(id) {
    return join(this.schema.image.dir, `${id}.webp`);
  }

  renderPhotos(cars) {
    const tmp = join(this.stateDir, "photos-queue.jsonl");
    writeFileSync(tmp, cars.map((c) => JSON.stringify(c)).join("\n") + "\n");
    const r = spawnSync(process.execPath, ["scripts/photos.js", "--in", tmp, "--out", this.schema.image.dir, "--workers", "2", ...(process.env.PHOTO_ARGS ?? "").split(/\s+/).filter(Boolean)], { encoding: "utf8" });
    if (r.status !== 0) throw new Error(`photo rendering failed: ${r.stderr}`);
    for (const c of cars) written.add(this.photoPath(c.id));
    written.add(join(this.schema.image.dir, "thumbs.tsv"));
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
      writeAtomic(join(dataDir, file), content);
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

    const holes = this.tombstones();
    if (holes.size) {
      const tomb = holes.serialize();
      const version = hashOf(tomb);
      write(`tomb/${version}.bin`, tomb); // immutable: never overwritten in place
      this.manifest.deleted = { file: `tomb/${version}.bin`, count: holes.size, version };
    } else {
      delete this.manifest.deleted;
    }
    write("manifest.json", JSON.stringify(this.manifest)); // last: the switch to the new snapshot
    this.prune();
    return { files, bytes, deltaCars: cars.length, tombstones: holes.size };
  }

  /** Gzip bytes a visitor downloads for the current delta (segment + tombstones, not cards). */
  deltaBytesGzip() {
    const d = this.manifest.delta;
    const files = [d?.file, this.manifest.deleted?.file].filter(Boolean);
    return files.reduce((sum, f) => sum + gzipSync(readFileSync(join(this.out, "data", f))).length, 0);
  }

  /**
   * Records what the manifest just published points to, and deletes deltas,
   * tombstones and base generations that none of the last KEEP manifests uses.
   */
  prune() {
    const m = this.manifest;
    const now = { delta: m.delta?.version ?? null, tomb: m.deleted?.file ?? null, gen: m.generation ?? 0 };
    for (const [kind, id] of Object.entries(now)) {
      const h = this.history[kind];
      h.push(id);
      while (h.length > KEEP) h.shift();
    }
    const keep = (kind) => new Set(this.history[kind].filter((x) => x !== null));
    const data = join(this.out, "data");
    const sweep = (dir, kept, idOf) => {
      if (!existsSync(join(data, dir))) return;
      for (const name of readdirSync(join(data, dir))) if (!kept.has(idOf(name))) rmSync(join(data, dir, name), { recursive: true, force: true });
    };
    const deltas = keep("delta");
    sweep("delta", deltas, (name) => name.replace(/\.json$/, ""));
    const tombs = keep("tomb");
    sweep("tomb", tombs, (name) => `tomb/${name}`);
    const gens = keep("gen");
    sweep("g", gens, (name) => Number(name));
    if (!gens.has(0)) for (const dir of ["index", "cards", "docs", "search"]) rmSync(join(data, dir), { recursive: true, force: true }); // generation 0: the full build's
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
    const { manifest, files } = buildIndex(records, schema);
    // a new generation in its own directory: visitors on the previous manifest
    // keep reading the previous generation's files, unchanged
    const generation = (this.manifest.generation ?? 0) + 1;
    const prefix = `g/${generation}/`;
    const dataDir = join(this.out, "data");
    let indexBytes = 0;
    let written = 0;
    for (const [path, content] of Object.entries(files)) {
      if (path === "manifest.json" || (!schema.pages && path.startsWith("docs/"))) continue;
      writeAtomic(join(dataDir, prefix + path), content);
      written++;
      if (!path.startsWith("cards/") && !path.startsWith("docs/")) indexBytes += gzipSync(content).length;
    }
    prefixManifest(manifest, prefix);
    manifest.generation = generation;
    writeAtomic(join(dataDir, "manifest.json"), JSON.stringify(manifest)); // last: the switch
    this.manifest = manifest;
    this.prune();
    writeFileSync(join(this.stateDir, "doc-order.json"), JSON.stringify(records.map((r) => r.id)));
    writeFileSync(join(this.stateDir, "base-sort.json"), JSON.stringify(baseSortState(records, this.schema)));
    this.db.prepare("DELETE FROM delta").run();
    this.reload();
    // the home pages preload the base index: point them at the new generation
    for (const ch of this.channels) {
      const home = this.homePage(ch, this.rendererFor(ch, records.length));
      if (!home) continue;
      const rereads = new Map();
      this.publishPage(ch, { written: [], unchanged: 0, bytes: 0 }, rereads, home.outputId, "index.html", home.page);
      ch.deps.replaceReads(rereads);
      ch.deps.save(ch.depsDir);
    }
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
        written.add(path);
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
    written.add(path);
    return [last];
  }

  // --------------------------------------------------- full build job

  async fullBuild() {
    const t0 = Date.now();
    const lines = this.db.prepare("SELECT data FROM cars ORDER BY id").all().map((r) => r.data);
    writeFileSync("data/cars.jsonl", lines.join("\n") + "\n");
    const output = await new Promise((resolve, reject) => {
      const args = ["scripts/build.js", "--in", "data/cars.jsonl", "--out", this.out, "--state", this.stateDir, "--site-url", this.siteUrl];
      // SITE_PAGES=all|none decides; without it, the current build's choice is kept
      const pages = process.env.SITE_PAGES ?? (this.manifest.pages === false ? "none" : "all");
      if (pages === "none") args.push("--pages", "none");
      if (this.schema.image?.width) args.push("--image-width", String(this.schema.image.width));
      if (this.channelsFile) args.push("--channels", this.channelsFile);
      const child = spawn(process.execPath, args);
      let log = "";
      child.stdout.on("data", (d) => (log += d));
      child.stderr.on("data", (d) => (log += d));
      child.on("exit", (code) => (code === 0 ? resolve(log) : reject(new Error(`build exited with ${code}\n${log.slice(-2000)}`))));
    });
    this.db.prepare("DELETE FROM delta").run();
    this.reload();
    this.history = { delta: [null], tomb: [null], gen: [0] }; // the build replaced everything
    setMeta(this.db, "index_stale_since", null);
    return { cars: lines.length, exportMs: Date.now() - t0, log: output.trim().split("\n").slice(0, 8) };
  }
}

export { row };
