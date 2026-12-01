// The publish protocol, on a real (small) site: proofs/tla/Publish.tla checks the
// protocol in the abstract; this checks that the publisher implements it.
//
//   - every file a published manifest points to is never modified afterwards
//   - the files of the last KEEP (2) manifests are on disk
//   - older deltas, tombstones and generations are removed

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGenerator, mulberry32 } from "../scripts/generate.js";
import { openDb, recordChange, row } from "../admin/db.js";
import { Publisher } from "../admin/worker.js";
import { FORMAT } from "../src/format.js";
import { loadChannels } from "../scripts/release.js";

const dir = mkdtempSync(join(tmpdir(), "publish-test-"));
const out = join(dir, "dist");
const state = join(dir, "state");
const generate = createGenerator(5);
const cars = Array.from({ length: 400 }, (_, i) => generate(i));
writeFileSync(join(dir, "cars.jsonl"), cars.map((c) => JSON.stringify(c)).join("\n") + "\n");
execFileSync(process.execPath, ["scripts/build.js", "--in", join(dir, "cars.jsonl"), "--out", out, "--state", state, "--pages", "none"], { stdio: "ignore" });

const schema = JSON.parse(readFileSync("schema/cars.json", "utf8"));
schema.image.dir = join(dir, "img");
const db = openDb(join(state, "admin.db"), join(dir, "cars.jsonl"));
const publisher = new Publisher({ db, schema, out, stateDir: state });
const rand = mulberry32(9);

/** Every file a manifest points to (relative to dist/data). */
function filesOf(m) {
  const files = [m.core.file, ...m.ranges.map((r) => r.file), ...m.sorts.filter((s) => s.file).map((s) => s.file)];
  if (m.search) files.push(m.search.file);
  if (m.cards) for (let c = 0; c < m.cards.chunks; c++) files.push(`${m.cards.path}${c}.json`);
  if (m.delta) {
    files.push(m.delta.file);
    for (let c = 0; c * m.delta.cards.chunkSize < m.delta.count; c++) files.push(`${m.delta.cards.path}${c}.json`);
  }
  if (m.deleted) files.push(m.deleted.file);
  return [...new Set(files)];
}
const hash = (file) => createHash("sha1").update(readFileSync(join(out, "data", file))).digest("hex");
const manifest = () => JSON.parse(readFileSync(join(out, "data/manifest.json"), "utf8"));

function change(n) {
  const ids = db.prepare("SELECT id FROM cars").all().map((r) => r.id);
  for (let i = 0; i < n; i++) {
    const id = ids[Math.floor(rand() * ids.length)];
    if (rand() < 0.2) {
      db.prepare("DELETE FROM cars WHERE id = ?").run(id);
      recordChange(db, { carId: id, op: "delete", fields: [], before: {} });
      ids.splice(ids.indexOf(id), 1);
      continue;
    }
    const car = JSON.parse(db.prepare("SELECT data FROM cars WHERE id = ?").get(id).data);
    const before = { price_eur: car.price_eur };
    car.price_eur = 1000 + Math.floor(rand() * 90000);
    db.prepare("UPDATE cars SET price_eur = @price_eur, data = @data, updated_at = @updated_at WHERE id = @id").run(row(car));
    recordChange(db, { carId: id, op: "update", fields: ["price_eur"], before });
  }
  const job = db.prepare("SELECT * FROM jobs WHERE status = 'waiting' ORDER BY id LIMIT 1").get();
  publisher.update(job);
  db.prepare("UPDATE jobs SET status = 'finished' WHERE id = ?").run(job.id);
}

test("pages name the code they were built with, and the data says its format", () => {
  assert.equal(manifest().format, FORMAT);
  for (const prefix of Object.values(loadChannels()).map((ch) => ch.prefix ?? "")) {
    const { assets } = JSON.parse(readFileSync(join(out, prefix, "release.json"), "utf8"));
    assert.match(assets.app, /^app\.[0-9a-f]{10}\.js$/);
    assert.match(assets.css, /^styles\.[0-9a-f]{10}\.css$/);
    for (const name of Object.values(assets)) assert.ok(existsSync(join(out, prefix, name)), `/${prefix}${name} is published`);
    const home = readFileSync(join(out, prefix, "index.html"), "utf8");
    assert.ok(home.includes(`href="${assets.app}"`) && home.includes(`new URL("${assets.app}"`), "home loads its own bundle");
    assert.ok(home.includes(`href="${assets.css}"`), "home links its own stylesheet");
  }
  assert.ok(!existsSync(`${out}.next`) && !existsSync(`${out}.old`), "the build was swapped in");
});

test("published files are immutable, the last two manifests stay complete, older files go away", () => {
  const seen = new Map(); // file -> content hash when first published
  const published = []; // manifests in order
  const record = () => {
    const m = manifest();
    published.push(m);
    for (const f of filesOf(m)) {
      assert.ok(existsSync(join(out, "data", f)), `published manifest points to a missing file: ${f}`);
      const h = hash(f);
      if (seen.has(f)) assert.equal(h, seen.get(f), `a published file was modified in place: ${f}`);
      else seen.set(f, h);
    }
    // the home page preloads exactly the current manifest's core, delta and tombstones
    const home = readFileSync(join(out, "index.html"), "utf8");
    const preload = JSON.parse(home.match(/for \(const file of (\[.*?\])\)/)[1]);
    assert.deepEqual(preload, [m.core.file, m.delta?.file, m.deleted?.file].filter(Boolean));
    for (const old of published.slice(-2)) {
      for (const f of filesOf(old)) assert.ok(existsSync(join(out, "data", f)), `file of one of the last 2 manifests is gone: ${f}`);
    }
  };

  record();
  const steps = ["update", "update", "merge", "update", "update", "update", "merge", "merge", "update", "update"];
  for (const step of steps) {
    if (step === "merge") publisher.merge();
    else change(30);
    record();
  }

  // only what the last two manifests use is left of deltas, tombstones and generations
  const live = new Set(published.slice(-2).flatMap(filesOf));
  const onDisk = execFileSync("find", [".", "-type", "f"], { cwd: join(out, "data") }).toString().trim().split("\n").map((f) => f.slice(2));
  const stale = onDisk.filter((f) => /^(delta|tomb|g)\//.test(f) && !live.has(f));
  assert.deepEqual(stale, []);
  assert.ok(!existsSync(join(out, "data/index")), "the full build's generation is gone after two merges");
  assert.ok(published.at(-1).generation >= 3);
});

test.after(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});
