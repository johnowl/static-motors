// Simulates surgical updates: a stream of change events is coalesced, the
// dependency index picks the outputs to re-render, hashes skip outputs whose
// bytes did not change, and a static map from the schema lists the index
// files that would have to be republished.
//
//   node scripts/update.js --events 5000 --cars 1000 [--seed 7] [--apply]
//
// --apply writes the changed pages to dist/, refreshes their dependencies and
// hashes in state/deps and saves the new data to data/cars.jsonl. Index files
// (bitmaps) are not patched yet: that needs stable doc positions (next step).

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { createRenderer } from "../src/render.js";
import { DepsIndex, hashOf } from "../src/deps.js";
import { RoaringBitmap } from "../src/roaring.js";
import { mulberry32 } from "./generate.js";
import { loadRecords, siteData } from "./data.js";

const args = {};
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  const key = argv[i].replace(/^--/, "");
  if (argv[i + 1] === undefined || argv[i + 1].startsWith("--")) args[key] = true;
  else args[key] = argv[++i];
}
const EVENTS = Number(args.events ?? 5000);
const CARS = Number(args.cars ?? 1000);
const input = args.in ?? "data/cars.jsonl";
const out = args.out ?? "dist";
const stateDir = args.state ?? "state";
const siteUrl = (args["site-url"] ?? "http://localhost:4173").replace(/\/$/, "");
const schema = JSON.parse(readFileSync(args.schema ?? "schema/cars.json", "utf8"));
const manifest = JSON.parse(readFileSync(join(out, "data/manifest.json"), "utf8"));

const t0 = performance.now();
const { records } = loadRecords(input, schema);
const original = new Map(records.map((r) => [r.id, r]));
const current = new Map(records.map((r) => [r.id, structuredClone(r)]));
const position = new Map(records.map((r, i) => [r.id, i])); // doc position used by cards/docs chunks
const deps = DepsIndex.load(join(stateDir, "channels/production/deps"));
const t1 = performance.now();

// ------------------------------------------------------------ 1. events
// Skewed: a few cars get many updates (a dealer repricing), most get one.

const rand = mulberry32(Number(args.seed ?? 7));
const ids = [...original.keys()];
const targets = Array.from({ length: CARS }, () => ids[Math.floor(rand() * ids.length)]);
const COLORS = ["black", "white", "grey", "silver", "blue", "red", "green"];
const KINDS = [
  ["price", 0.45], ["mileage", 0.15], ["touch", 0.15], ["seller_name", 0.1], ["color", 0.05], ["sold", 0.05], ["price_back", 0.05],
];
const pickKind = () => {
  let r = rand();
  for (const [k, w] of KINDS) if ((r -= w) <= 0) return k;
  return "price";
};

const outbox = new Map(); // car id → { fields: Set, events: n }   (state-based: values are read at apply time)
const tally = Object.fromEntries(KINDS.map(([k]) => [k, 0]));
for (let e = 0; e < EVENTS; e++) {
  const id = targets[Math.floor(rand() ** 2.5 * targets.length)];
  const car = current.get(id);
  const kind = pickKind();
  tally[kind]++;
  let field;
  switch (kind) {
    case "price": field = "price_eur"; car.price_eur = Math.max(500, Math.round((car.price_eur * (0.94 + rand() * 0.1)) / 10) * 10); break;
    case "price_back": field = "price_eur"; car.price_eur = original.get(id).price_eur; break; // flapped back
    case "touch": field = "price_eur"; break; // rewrite with the same value
    case "mileage": field = "mileage_km"; car.mileage_km += Math.floor(rand() * 800); break;
    case "seller_name": field = "seller_name"; car.seller_name = `${car.city} Motors`; break;
    case "color": field = "color"; car.color = COLORS[Math.floor(rand() * COLORS.length)]; break;
    case "sold": field = "status"; car.status = "sold"; break;
  }
  const entry = outbox.get(id) ?? { fields: new Set(), events: 0 };
  entry.fields.add(field);
  entry.events++;
  outbox.set(id, entry);
}

// ------------------------------------------------------- 2. coalesce
// Only the final state matters; fields that ended where they started vanish.

const changes = [];
let dirtyPairs = 0;
for (const [id, { fields }] of outbox) {
  dirtyPairs += fields.size;
  const before = original.get(id);
  const after = current.get(id);
  const effective = [...fields].filter((f) => JSON.stringify(before[f]) !== JSON.stringify(after[f]));
  if (effective.length) changes.push({ id, entity: `car:${id}`, fields: effective });
}
const effectivePairs = changes.reduce((s, c) => s + c.fields.length, 0);
const t2 = performance.now();

// ------------------------------------------------- 3. pages to rebuild

const affected = deps.affected(changes);
const touchedCars = new Set(changes.map((c) => c.id));
const t3 = performance.now();

const renderer = createRenderer({ manifest, site: siteData(schema, records.length), siteUrl, image: schema.image });
const rebuilt = [];
let unchanged = 0;
let publishBytes = 0;
affected.forEach((outputId) => {
  const o = deps.outputs[outputId];
  const id = Number(o.path.match(/car\/(\d+)\.html/)?.[1]);
  if (!id && o.path !== "index.html") return;
  const page = id ? renderer.renderCar(current.get(id)) : renderer.renderHome([...current.values()]);
  if (hashOf(page.html) === o.hash) {
    unchanged++; // early cutoff: same bytes, nothing to publish
    return;
  }
  publishBytes += gzipSync(page.html).length;
  rebuilt.push({ outputId, path: o.path, page });
});
const t4 = performance.now();

// --------------------------------------------- 4. index files touched
// Static, from the schema: which index part each field feeds.

const facetOf = new Map(schema.facets.map((f) => [f.field, f]));
const partsFor = (field) => {
  const parts = [];
  if (field === "status") return ["all facets, flags, ranges, search (remove the car)", "sitemap"];
  if (facetOf.has(field)) parts.push(`facet:${field}`);
  if ((schema.flags ?? []).some((f) => f.field === field)) parts.push(`flag:${field}`);
  for (const r of schema.ranges ?? []) if ((r.source ?? r.field) === field) parts.push(`range:${r.field}`);
  for (const s of schema.sorts ?? []) if (s.field === field) parts.push(`sort:${field}`);
  if (schema.search?.text?.includes(field) || schema.search?.facets?.includes(field)) parts.push("search");
  return parts;
};
const parts = new Map();
const cardChunks = new Set();
const docChunks = new Set();
for (const { id, fields } of changes) {
  for (const f of fields) for (const p of partsFor(f)) parts.set(p, (parts.get(p) ?? 0) + 1);
  if (fields.some((f) => schema.cards.fields.includes(f))) cardChunks.add(Math.floor(position.get(id) / schema.cards.chunkSize));
  docChunks.add(Math.floor(position.get(id) / manifest.docs.chunkSize));
}

// sizes: today's monolithic files vs one file per facet
const gz = (path) => gzipSync(readFileSync(join(out, "data", path))).length;
const core = readFileSync(join(out, "data", manifest.core.file));
const starts = [...manifest.facets.map((f) => ({ key: `facet:${f.parent ?? f.field}`, off: Math.min(...f.values.map((v) => v.off)) })),
  ...manifest.flags.map((f) => ({ key: `flag:${f.field}`, off: f.off }))].sort((a, b) => a.off - b.off);
const partitioned = new Map();
starts.forEach((s, i) => {
  const end = i + 1 < starts.length ? starts[i + 1].off : core.length;
  partitioned.set(s.key, (partitioned.get(s.key) ?? 0) + gzipSync(core.subarray(s.off, end)).length);
});
const coreGz = gzipSync(core).length;

// ----------------------------------------------------------- report

const n = (x) => x.toLocaleString("en");
const kb = (x) => `${(x / 1024).toFixed(1)} KB`;
const ms = (a, b) => `${(b - a).toFixed(0)} ms`;
console.log(`\nSurgical update simulation (load ${ms(t0, t1)})\n`);
console.log(`1. events          ${n(EVENTS)} on ${n(outbox.size)} cars   (${Object.entries(tally).map(([k, v]) => `${k} ${n(v)}`).join(", ")})`);
console.log(`2. coalesced       ${n(dirtyPairs)} dirty (car, field) pairs → ${n(effectivePairs)} effective changes on ${n(changes.length)} cars`);
console.log(`                   ${n(EVENTS - effectivePairs)} events vanished (repeats, flapped back, same-value rewrites)   ${ms(t1, t2)}`);
console.log(`3. dependency idx  ${n(affected.size)} of ${n(deps.outputs.length)} outputs read a changed field   ${ms(t2, t3)}`);
const skippedByDeps = [...touchedCars].filter((id) => !affected.has(deps.byPath.get(`car/${id}.html`))).length;
console.log(`                   ${n(skippedByDeps)} changed cars need no page rebuild (their page never read the changed field)`);
console.log(`4. re-rendered     ${n(affected.size)} pages → ${n(rebuilt.length)} changed, ${n(unchanged)} identical (early cutoff)   ${ms(t3, t4)}`);
console.log(`                   publish ${n(rebuilt.length)} pages · ${kb(publishBytes)} gzip`);
console.log(`5. index parts     ${[...parts].map(([p, c]) => `${p} (${n(c)})`).join(", ")}`);
console.log(`                   + ${n(cardChunks.size)} card files, ${n(docChunks.size)} docs chunks, manifest.json`);

const today = new Set();
let todayBytes = gz("manifest.json");
let splitBytes = todayBytes;
for (const p of parts.keys()) {
  if (p.startsWith("facet:") || p.startsWith("flag:")) {
    if (!today.has("core")) {
      today.add("core");
      todayBytes += coreGz;
    }
    splitBytes += partitioned.get(p) ?? 0;
  } else if (p.startsWith("range:") || p.startsWith("sort:")) {
    const r = manifest.ranges.find((x) => `range:${x.field}` === p);
    const s = manifest.sorts.find((x) => `sort:${x.field}` === p);
    const file = r?.file ?? s?.file;
    if (file && !today.has(file)) {
      today.add(file);
      todayBytes += gz(file);
      splitBytes += gz(file);
    }
  } else if (p === "search") {
    todayBytes += gz(manifest.search.file);
    splitBytes += gz(manifest.search.file);
  }
}
const cardBytes = [...cardChunks].reduce((s, c) => s + gz(`${manifest.cards.path}${c}.json`), 0);
const docBytes = [...docChunks].reduce((s, c) => s + gz(`${manifest.docs.path}${c}.json`), 0);
console.log(`\n   index bytes to republish (gzip):  today ${kb(todayBytes)}   ·   with one file per facet ${kb(splitBytes)}`);
console.log(`   cards ${kb(cardBytes)} · docs ${kb(docBytes)} · pages ${kb(publishBytes)}`);
console.log(`   total today ≈ ${kb(todayBytes + cardBytes + docBytes + publishBytes)}  (a full rebuild republishes ~${n(deps.outputs.length)} pages + every index file)`);

// ------------------------------------------------------------ apply

if (args.apply) {
  const field = new Map();
  for (const { outputId, path, page } of rebuilt) {
    writeFileSync(join(out, path), page.html);
    deps.outputs[outputId].hash = hashOf(page.html);
    field.set(outputId, page);
  }
  // refresh the recorded reads of re-rendered outputs (a new branch may read new fields):
  // drop them from every bitmap in one pass, then add their new reads
  const redone = RoaringBitmap.fromSorted([...field.keys()].sort((a, b) => a - b));
  for (const section of ["entities", "fields"]) {
    for (const [key] of deps[section]) {
      const bm = deps.bitmap(deps[section], key);
      if (bm.andCardinality(redone) > 0) deps[section].set(key, bm.andNot(redone));
    }
  }
  for (const [outputId, page] of field) {
    const one = RoaringBitmap.fromSorted([outputId]);
    for (const r of page.reads) {
      const [entity, f] = r.split("\t");
      for (const [section, key] of [["entities", entity], ["fields", `${entity.split(":")[0]}.${f}`]]) {
        deps[section].set(key, deps.bitmap(deps[section], key).or(one));
      }
    }
  }
  deps.save(join(stateDir, "channels/production/deps"));
  const lines = [...current.values()].sort((a, b) => a.id - b.id).map(({ thumb, ...r }) => JSON.stringify(r));
  writeFileSync(input, lines.join("\n") + "\n");
  console.log(`\nApplied: ${n(rebuilt.length)} pages written to ${out}/, dependencies and hashes saved, ${input} updated.`);
  console.log("Index files were not patched (needs stable doc positions) — run `npm run build` to refresh them.");
}
console.log("");
