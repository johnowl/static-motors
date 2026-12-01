// Beta and production channels on a real (small) site: a template change goes
// to beta only; data events reach both channels; approving beta makes
// production run the very same release.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGenerator } from "../scripts/generate.js";
import { openDb, recordChange, row } from "../admin/db.js";
import { Publisher } from "../admin/worker.js";

const dir = mkdtempSync(join(tmpdir(), "channels-test-"));
const out = join(dir, "dist");
const state = join(dir, "state");
// each channel's sources: a copy of the working tree's templates, site and src
const sources = {};
for (const name of ["production", "beta"]) {
  sources[name] = join(dir, `src-${name}`);
  for (const part of ["templates", "site", "src"]) cpSync(part, join(sources[name], part), { recursive: true });
}
const channelsFile = join(dir, "channels.json");
writeFileSync(channelsFile, JSON.stringify({ channels: {
  production: { ref: "worktree", source: sources.production, prefix: "" },
  beta: { ref: "worktree", source: sources.beta, prefix: "beta/", noindex: true },
} }));

const generate = createGenerator(8);
const cars = Array.from({ length: 300 }, (_, i) => generate(i));
writeFileSync(join(dir, "cars.jsonl"), cars.map((c) => JSON.stringify(c)).join("\n") + "\n");
execFileSync(process.execPath, ["scripts/build.js", "--in", join(dir, "cars.jsonl"), "--out", out, "--state", state, "--pages", "none", "--channels", channelsFile], { stdio: "ignore" });

const schema = JSON.parse(readFileSync("schema/cars.json", "utf8"));
schema.image.dir = join(dir, "img");
const db = openDb(join(state, "admin.db"), join(dir, "cars.jsonl"));
const publisher = new Publisher({ db, schema, out, stateDir: state, channelsFile });
const home = (prefix) => readFileSync(join(out, prefix, "index.html"), "utf8");
const running = (prefix) => JSON.parse(readFileSync(join(out, prefix, "release.json"), "utf8"));

test("a template change is published to beta only", () => {
  const index = join(sources.beta, "templates/index.liquid");
  writeFileSync(index, readFileSync(index, "utf8").replace("<header", "<!-- beta-marker --><header"));
  const summary = publisher.publishBeta();
  assert.deepEqual(summary.templates, ["index.liquid"]);
  assert.equal(summary.assetsChanged, false);
  assert.equal(summary.rendered, 1, "only the page that uses index.liquid is re-rendered");
  assert.ok(home("beta/").includes("beta-marker"));
  assert.ok(!home("").includes("beta-marker"));
  assert.ok(home("beta/").includes('content="noindex'), "beta is not indexed");
  assert.notEqual(running("beta/").id, running("").id);
});

test("data events reach both channels", () => {
  const newest = db.prepare("SELECT data FROM cars ORDER BY listed_at DESC, id DESC LIMIT 1").get();
  const car = JSON.parse(newest.data);
  const before = { price_eur: car.price_eur };
  car.price_eur = 12345;
  db.prepare("UPDATE cars SET price_eur = @price_eur, data = @data, updated_at = @updated_at WHERE id = @id").run(row(car));
  recordChange(db, { carId: car.id, op: "update", fields: ["price_eur"], before });
  const job = db.prepare("SELECT * FROM jobs WHERE status = 'waiting' ORDER BY id LIMIT 1").get();
  publisher.update(job);
  for (const prefix of ["", "beta/"]) assert.ok(home(prefix).includes("€12,345"), `/${prefix} shows the new price`);
  const manifest = JSON.parse(readFileSync(join(out, "data/manifest.json"), "utf8"));
  for (const prefix of ["", "beta/"]) assert.ok(home(prefix).includes(JSON.stringify(manifest.delta.file)), `/${prefix} preloads the new delta`);
});

test("approving beta needs a commit, then production runs the same release", () => {
  assert.equal(publisher.promotion().ok, false);
  assert.match(publisher.promotion().reason, /uncommitted/);
  const summary = publisher.promote({ requireCommit: false });
  assert.equal(summary.channel, "production");
  assert.ok(home("").includes("beta-marker"));
  assert.ok(!home("").includes('content="noindex'), "production stays indexable");
  assert.equal(running("").id, running("beta/").id);
  assert.equal(publisher.promotion().reason, "production already runs this release");
});

test("a styles change re-renders every page of the channel", () => {
  const css = join(sources.beta, "site/styles.css");
  writeFileSync(css, readFileSync(css, "utf8") + "\n/* new look */\n");
  const summary = publisher.publishBeta();
  assert.equal(summary.assetsChanged, true);
  assert.equal(summary.rendered, publisher.channel("beta").deps.outputs.filter((o) => o.hash !== "deleted").length);
  assert.ok(home("beta/").includes(running("beta/").assets.css));
  assert.ok(!home("").includes(running("beta/").assets.css));
});

test.after(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});
