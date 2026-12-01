// How many change events per second can the publisher keep up with?
//
//   node bench/updates.js            (needs a full build: dist/, state/, data/img, state/admin.db)
//
// Works on throw-away copies (APFS clones on macOS) of the site, the state and
// the photos, so the real site and database are not touched. Measures:
//   1. ingestion  — HTTP PUTs against the real admin server (SQLite + outbox)
//   2. publishing — one update job for batches of 1 … 10,000 changed cars
//   3. a realistic burst: many events repeating on the same cars (coalescing)
//   4. expensive kinds: new cars, new paint (photo rendering), deletes, then a merge
//   5. why merge at all: a small job's cost and the delta's download size as the delta grows

import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import Database from "better-sqlite3";
import { openDb, recordChange, row } from "../admin/db.js";
import { Publisher } from "../admin/worker.js";
import { mulberry32 } from "../scripts/generate.js";

const RUN = resolve("bench-run");
const PORT = 4390;
const n = (x) => Math.round(x).toLocaleString("en");
const kb = (b) => `${(b / 1024).toFixed(0)} KB`;

// ------------------------------------------------------------------ setup

function clone(from, to) {
  try {
    execFileSync("cp", ["-c", "-R", from, to]); // APFS copy-on-write clone
  } catch {
    execFileSync("cp", ["-R", from, to]);
  }
}

console.log("Cloning site, state and photos into bench-run/ …");
let t = performance.now();
rmSync(RUN, { recursive: true, force: true });
mkdirSync(join(RUN, "state"), { recursive: true });
clone("dist", join(RUN, "dist"));
rmSync(join(RUN, "dist/img"), { force: true }); // the clone's symlink would point at the real photos
clone("data/img", join(RUN, "img"));
clone("state/channels", join(RUN, "state/channels"));
clone("state/releases", join(RUN, "state/releases"));
clone("state/doc-order.json", join(RUN, "state/doc-order.json"));
await new Database("state/admin.db", { readonly: true }).backup(join(RUN, "state/admin.db"));
console.log(`  done in ${((performance.now() - t) / 1000).toFixed(0)} s\n`);

const schema = JSON.parse(readFileSync("schema/cars.json", "utf8"));
schema.image.dir = join(RUN, "img");
const rand = mulberry32(2026);

// ------------------------------------------------------- 1. ingestion

async function ingestion(events, concurrency) {
  const server = spawn(process.execPath, ["admin/server.js"], {
    env: { ...process.env, OUT_DIR: join(RUN, "dist"), STATE_DIR: join(RUN, "state"), IMAGE_DIR: schema.image.dir,
      ADMIN_PORT: String(PORT), SITE_PORT: "0", QUIET_MS: "1e12", MAX_WAIT_MS: "1e12" },
    stdio: "ignore",
  });
  const api = `http://localhost:${PORT}/api`;
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(`${api}/jobs`)).ok) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  const ids = new Database(join(RUN, "state/admin.db"), { readonly: true }).prepare("SELECT id FROM cars").all().map((r) => r.id);
  const latencies = [];
  let sent = 0;
  const t0 = performance.now();
  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (sent < events) {
      sent++;
      const id = ids[Math.floor(rand() * ids.length)];
      const s = performance.now();
      const res = await fetch(`${api}/cars/${id}`, {
        method: "PUT", headers: { "content-type": "application/json" },
        body: JSON.stringify({ price_eur: 1000 + Math.floor(rand() * 90000) }),
      });
      await res.json();
      latencies.push(performance.now() - s);
    }
  }));
  const secs = (performance.now() - t0) / 1000;
  server.kill();
  await new Promise((r) => server.once("exit", r));
  latencies.sort((a, b) => a - b);
  const p = (q) => latencies[Math.floor(latencies.length * q)].toFixed(1);
  return { events, concurrency, perSecond: events / secs, p50: p(0.5), p99: p(0.99) };
}

// ------------------------------------------------------- 2–4. publishing

const db = openDb(join(RUN, "state/admin.db"));
db.prepare("UPDATE jobs SET status = 'finished' WHERE status IN ('waiting', 'running')").run(); // drop the ingestion job's backlog
const publisher = new Publisher({ db, schema, out: join(RUN, "dist"), stateDir: join(RUN, "state") });
const allIds = db.prepare("SELECT id FROM cars").all().map((r) => r.id);
const getCar = (id) => JSON.parse(db.prepare("SELECT data FROM cars WHERE id = ?").get(id).data);
const save = db.prepare(`UPDATE cars SET title = @title, make = @make, model = @model, price_eur = @price_eur,
  status = @status, listed_at = @listed_at, data = @data, updated_at = @updated_at WHERE id = @id`);

function sample(count) {
  const set = new Set();
  while (set.size < count) set.add(allIds[Math.floor(rand() * allIds.length)]);
  return [...set];
}

/** Applies one event exactly like the API does (row update + outbox) and returns its cost. */
function event(id, field, value) {
  const car = getCar(id);
  const before = { [field]: car[field] ?? null };
  if (value === undefined) delete car[field];
  else car[field] = value;
  save.run(row(car));
  recordChange(db, { carId: id, op: "update", fields: [field], before });
}

function runJob() {
  const job = db.prepare("SELECT * FROM jobs WHERE status = 'waiting' ORDER BY id LIMIT 1").get();
  const t0 = performance.now();
  const s = publisher.update(job);
  const ms = performance.now() - t0;
  db.prepare("UPDATE jobs SET status = 'finished', finished_at = ?, summary = ? WHERE id = ?").run(Date.now(), JSON.stringify(s), job.id);
  return { ms, s };
}

console.log("1. Ingestion — HTTP PUT /api/cars/:id (SQLite row + coalesced outbox)");
for (const c of [1, 16]) {
  const r = await ingestion(c === 1 ? 2000 : 10000, c);
  console.log(`   concurrency ${String(c).padStart(2)}: ${n(r.perSecond)} events/s   latency p50 ${r.p50} ms · p99 ${r.p99} ms`);
}
{
  const ids = sample(20000);
  const t0 = performance.now();
  for (const id of ids) event(id, "price_eur", 1000 + Math.floor(rand() * 90000));
  const secs = (performance.now() - t0) / 1000;
  console.log(`   in-process (no HTTP): ${n(ids.length / secs)} events/s`);
  db.prepare("UPDATE jobs SET status = 'finished' WHERE status = 'waiting'").run();
}

console.log("\n2. Publishing — one job per batch of price changes on distinct cars");
console.log("   cars   job time   per car   changes/s   files written   published");
for (const size of [1, 10, 100, 1000, 10000]) {
  for (const id of sample(size)) event(id, "price_eur", 1000 + Math.floor(rand() * 90000));
  const { ms, s } = runJob();
  const files = s.written.length;
  console.log(`   ${String(size).padStart(6)} ${(ms / 1000).toFixed(2).padStart(8)} s ${(ms / size).toFixed(2).padStart(7)} ms ${n((size / ms) * 1000).padStart(10)} ${n(files).padStart(14)} ${kb(s.bytesGzip).padStart(11)}`);
}

console.log("\n3. Realistic burst — 50,000 events on 5,000 cars (skewed: some cars change many times)");
{
  const cars = sample(5000);
  const kinds = [["price_eur", 0.6], ["mileage_km", 0.2], ["seller_name", 0.1], ["status", 0.05], ["warranty_months", 0.05]];
  const t0 = performance.now();
  for (let e = 0; e < 50000; e++) {
    const id = cars[Math.floor(rand() ** 2 * cars.length)];
    let r = rand();
    const field = kinds.find(([, w]) => (r -= w) <= 0)?.[0] ?? "price_eur";
    const value = field === "price_eur" ? 1000 + Math.floor(rand() * 90000)
      : field === "mileage_km" ? Math.floor(rand() * 200000)
      : field === "seller_name" ? `Seller ${Math.floor(rand() * 50)}`
      : field === "status" ? (rand() < 0.5 ? "sold" : undefined)
      : [0, 12, 24][Math.floor(rand() * 3)];
    event(id, field, value);
  }
  const ingest = (performance.now() - t0) / 1000;
  const { ms, s } = runJob();
  console.log(`   ingestion ${ingest.toFixed(1)} s (${n(50000 / ingest)} events/s)`);
  console.log(`   coalesced: ${n(s.touchedPairs)} (car, field) pairs → ${n(s.effectiveChanges)} effective on ${n(s.changedCars)} cars`);
  console.log(`   job ${(ms / 1000).toFixed(2)} s → ${n((50000 / ms) * 1000)} events/s absorbed · ${n(s.written.length)} files · ${kb(s.bytesGzip)} (delta ${n(s.delta.cars)} cars, ${kb(s.delta.bytesGzip)})`);
}

console.log("\n4. Expensive kinds");
{
  const base = db.prepare("SELECT MAX(id) AS m FROM cars").get().m;
  const template = getCar(allIds[0]);
  const t0 = performance.now();
  for (let i = 1; i <= 200; i++) {
    const car = { ...template, id: base + i, listed_at: "2026-11-30", price_eur: 5000 + i * 37 };
    db.prepare(`INSERT INTO cars (id, title, make, model, price_eur, status, listed_at, data, updated_at)
      VALUES (@id, @title, @make, @model, @price_eur, @status, @listed_at, @data, @updated_at)`).run(row(car));
    recordChange(db, { carId: car.id, op: "create", fields: Object.keys(car), before: {} });
  }
  const { ms, s } = runJob();
  console.log(`   200 new cars (photo, page, sitemap, delta): ${(ms / 1000).toFixed(2)} s (${s.timings.photos.toFixed(0)} ms photos) → ${n((200 / ms) * 1000)} cars/s`);
}
{
  const ids = sample(100);
  for (const id of ids) event(id, "color", ["red", "blue", "green", "white"][Math.floor(rand() * 4)]);
  const { ms, s } = runJob();
  console.log(`   100 paint changes (photo + preview re-rendered): ${(ms / 1000).toFixed(2)} s (${s.timings.photos.toFixed(0)} ms photos) → ${n((100 / ms) * 1000)} changes/s`);
}
{
  const ids = sample(500);
  for (const id of ids) {
    db.prepare("DELETE FROM cars WHERE id = ?").run(id);
    recordChange(db, { carId: id, op: "delete", fields: [], before: {} });
  }
  const { ms } = runJob();
  console.log(`   500 deletes (page, photo, sitemap, cards, tombstones): ${(ms / 1000).toFixed(2)} s → ${n((500 / ms) * 1000)} deletes/s`);
  const t0 = performance.now();
  const c = publisher.merge();
  console.log(`   merge (${n(c.foldedDelta)} delta cars + ${n(c.purgedTombstones)} tombstones → new base): ${((performance.now() - t0) / 1000).toFixed(2)} s, ${kb(c.indexBytesGzip)} index republished`);
}

console.log("\n5. Why merge — a 100-car job and the delta every visitor downloads, as the delta grows");
console.log("   delta cars   100-car job   delta download (gzip)");
{
  allIds.length = 0; // the deletes above removed some ids
  for (const r of db.prepare("SELECT id FROM cars").all()) allIds.push(r.id);
  const inDelta = () => db.prepare("SELECT COUNT(*) AS n FROM delta").get().n;
  for (const target of [0, 1000, 2000, 5000, 10000, 20000]) {
    const grow = target - inDelta();
    if (grow > 0) {
      for (const id of sample(grow)) event(id, "price_eur", 1000 + Math.floor(rand() * 90000));
      runJob();
    }
    for (const id of sample(100)) event(id, "price_eur", 1000 + Math.floor(rand() * 90000));
    const { ms, s } = runJob();
    console.log(`   ${n(s.delta.cars).padStart(10)} ${(ms / 1000).toFixed(2).padStart(11)} s ${kb(publisher.deltaBytesGzip()).padStart(22)}`);
  }
}

db.close();
if (!process.argv.includes("--keep")) rmSync(RUN, { recursive: true, force: true });
console.log("");
