// Differential test: CatalogEngine (JavaScript) against the executable
// specification in proofs/lean/Spec.lean, on random catalogs and queries.
//
//   npm run proofs      (builds the Lean project, then runs this)
//
// Each scenario builds a base index, then edits, deletes and adds cars, so the
// engine answers from base + delta − tombstones with bitmaps and insertion
// ranks. The specification gets only the list of live cars and answers by
// plain filtering and sorting. Totals, result pages and facet counts must match.

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createGenerator, mulberry32 } from "../scripts/generate.js";
import { buildIndex, facetKeys, readValue } from "../src/indexer.js";
import { baseSortState, buildDelta } from "../src/segments.js";
import { CatalogEngine } from "../src/engine.js";
import { RoaringBitmap } from "../src/roaring.js";

const SPEC = new URL("./lean/.lake/build/bin/spec", import.meta.url).pathname;
if (!existsSync(SPEC)) {
  console.error("Build the specification first: cd proofs/lean && lake build");
  process.exit(2);
}
const schema = JSON.parse(readFileSync(new URL("../schema/cars.json", import.meta.url)));
const newestFirst = (a, b) => (a.listed_at !== b.listed_at ? (a.listed_at < b.listed_at ? 1 : -1) : b.id - a.id);
const cmp = (x, y) => (x === y ? 0 : x === null ? 1 : y === null ? -1 : x < y ? -1 : 1);

function scenario(seed, { baseCars, edits, deletes, adds, queries }) {
  const rand = mulberry32(seed);
  const generate = createGenerator(seed);
  const all = Array.from({ length: baseCars + adds }, (_, i) => generate(i));
  const base = all.slice(0, baseCars).sort(newestFirst);
  const { manifest, files } = buildIndex(base, schema);
  const order = base.map((_, i) => i).sort(() => rand() - 0.5);
  const edited = order.slice(0, edits).map((pos) => {
    const car = structuredClone(base[pos]);
    car.price_eur = 500 + Math.floor(rand() * 90000);
    car.color = ["red", "blue", "white", "green"][Math.floor(rand() * 4)];
    car.mileage_km = rand() < 0.1 ? null : Math.floor(rand() * 250000);
    if (rand() < 0.15) car.listed_at = "2026-11-30";
    return { pos, car };
  });
  const tombstones = RoaringBitmap.from([...edited.map((e) => e.pos), ...order.slice(edits, edits + deletes)]);
  const deltaCars = [...edited.map((e) => e.car), ...all.slice(baseCars)];
  const { segment } = buildDelta(deltaCars, schema, manifest, baseSortState(base, schema));
  segment.version = String(seed);

  const engine = new CatalogEngine(manifest, files["index/core.bin"].buffer, tombstones.serialize().buffer, segment);
  for (const r of manifest.ranges) engine.attachRange(r.field, files[r.file].buffer);
  for (const s of manifest.sorts) if (s.field && !engine.sortData.has(s.field)) engine.attachSort(s.field, files[s.file].buffer);

  // ---- what the specification gets: the live cars, nothing else
  const byId = new Map(deltaCars.map((c) => [c.id, c]));
  const live = [];
  base.forEach((car, pos) => !tombstones.has(pos) && live.push({ pos, car, delta: false }));
  segment.ids.forEach((id, i) => live.push({ pos: manifest.count + i, car: byId.get(id), delta: true }));

  const facets = engine.facets.filter((f) => !f.parent && !f.child); // make → model is a hierarchy; not in the spec
  const tokenOf = new Map();
  const specFacets = facets.map((f) => ({
    op: f.op === "and" ? "and" : "or",
    values: f.values.map((v) => {
      const key = `${f.field}\0${v.key}`;
      if (!tokenOf.has(key)) tokenOf.set(key, tokenOf.size);
      return tokenOf.get(key);
    }),
  }));
  const rangeSpecs = manifest.ranges.map((r) => schema.ranges.find((x) => x.field === r.field));
  const sortFields = [...new Set(manifest.sorts.filter((s) => s.field).map((s) => s.field))];
  const ranks = new Map(sortFields.map((f) => {
    const values = [...new Set(live.map((e) => e.car[f] ?? null).filter((v) => v !== null))].sort(cmp);
    return [f, new Map(values.map((v, i) => [v, i]))];
  }));
  const newestRank = new Map([...live].sort((a, b) => newestFirst(a.car, b.car)).map((e, i) => [e.pos, i]));
  const entries = live.map(({ pos, car, delta }) => ({
    pos, delta, newest: newestRank.get(pos),
    tokens: facets.flatMap((f) => facetKeys(car, f).map((k) => tokenOf.get(`${f.field}\0${k}`)).filter((t) => t !== undefined)),
    nums: rangeSpecs.map((r) => {
      const v = readValue(car, r);
      if (v !== null && !Number.isInteger(v)) throw new Error(`non-integer range value ${r.field}=${v}`);
      return v;
    }),
    sorts: sortFields.map((f) => (car[f] ?? null) === null ? null : ranks.get(f).get(car[f])),
  }));

  // ---- random queries, in the engine's terms and in the spec's
  const pick = (arr) => arr[Math.floor(rand() * arr.length)];
  const states = [];
  const specQueries = [];
  for (let q = 0; q < queries; q++) {
    const terms = {};
    const groups = [];
    facets.forEach((f, fi) => {
      if (rand() < 0.7) return;
      const sel = [...new Set(Array.from({ length: 1 + Math.floor(rand() * 2) }, () => pick(f.values).key))];
      terms[f.field] = sel;
      groups.push([fi, sel.map((k) => tokenOf.get(`${f.field}\0${k}`))]);
    });
    const ranges = {};
    const specRanges = [];
    manifest.ranges.forEach((r, ri) => {
      if (rand() > 0.3) return;
      const lo = rand() < 0.5 ? null : pick(r.options);
      const hi = rand() < 0.5 ? null : pick(r.options);
      ranges[r.field] = [lo, hi];
      specRanges.push({ range: ri, lo, hi });
    });
    const sort = pick(manifest.sorts);
    const page = Math.floor(rand() * 3);
    states.push({ terms, ranges, sort: sort.key, page });
    specQueries.push({ groups, ranges: specRanges, sort: sort.field ? sortFields.indexOf(sort.field) : null, desc: sort.dir === "desc", page });
  }

  const input = JSON.stringify({ pageSize: manifest.pageSize, entries, facets: specFacets, queries: specQueries });
  const run = spawnSync(SPEC, { input, maxBuffer: 1 << 30 });
  if (run.status !== 0) throw new Error(`spec failed: ${run.stderr}`);
  const expected = JSON.parse(run.stdout.toString());

  const mismatches = [];
  let checks = 0;
  states.forEach((state, i) => {
    const res = engine.query(state);
    const want = expected[i];
    const fail = (what, got, exp) => mismatches.push({ seed, state, what, got, exp });
    checks++;
    if (res.total !== want.total) fail("total", res.total, want.total);
    checks++;
    if (JSON.stringify(res.ids) !== JSON.stringify(want.ids)) fail("page", res.ids, want.ids);
    facets.forEach((f, fi) => {
      checks++;
      const got = [...res.counts[f.field]];
      if (JSON.stringify(got) !== JSON.stringify(want.counts[fi])) fail(`counts ${f.field}`, got, want.counts[fi]);
    });
  });
  return { live: live.length, delta: segment.count, tombstones: tombstones.size, queries, checks, mismatches };
}

const plans = [
  { baseCars: 2000, edits: 150, deletes: 100, adds: 300, queries: 300 },
  { baseCars: 5000, edits: 600, deletes: 50, adds: 50, queries: 300 },
  { baseCars: 800, edits: 0, deletes: 400, adds: 0, queries: 200 },
  { baseCars: 1500, edits: 1200, deletes: 0, adds: 1000, queries: 300 },
  { baseCars: 3000, edits: 0, deletes: 0, adds: 0, queries: 200 },
];
let failed = 0;
let totalChecks = 0;
plans.forEach((plan, i) => {
  const t0 = performance.now();
  const r = scenario(100 + i, plan);
  totalChecks += r.checks;
  failed += r.mismatches.length;
  console.log(`scenario ${i + 1}: ${r.live} live cars (${r.delta} in the delta, ${r.tombstones} tombstones) · ${r.queries} queries · ${r.checks.toLocaleString("en")} comparisons · ${r.mismatches.length} mismatches · ${((performance.now() - t0) / 1000).toFixed(1)} s`);
  for (const m of r.mismatches.slice(0, 3)) console.log("  mismatch:", JSON.stringify(m).slice(0, 600));
});
console.log(failed ? `\n${failed} mismatches` : `\nCatalogEngine agrees with the Lean specification on all ${totalChecks.toLocaleString("en")} comparisons.`);
process.exit(failed ? 1 : 0);
