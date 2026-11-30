import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createGenerator, mulberry32 } from "../scripts/generate.js";
import { buildIndex, facetKeys, readValue } from "../src/indexer.js";
import { baseSortState, buildDelta } from "../src/segments.js";
import { CatalogEngine } from "../src/engine.js";
import { RoaringBitmap } from "../src/roaring.js";

const schema = JSON.parse(readFileSync(new URL("../schema/cars.json", import.meta.url)));
const newestFirst = (a, b) => (a.listed_at !== b.listed_at ? (a.listed_at < b.listed_at ? 1 : -1) : b.id - a.id);
const rand = mulberry32(31);
const generate = createGenerator(11);
const all = Array.from({ length: 3000 }, (_, i) => generate(i));

// ---- base: 2,600 cars, positions in newest-first order (as the build does)
const base = all.slice(0, 2600).sort(newestFirst);
const { manifest, files } = buildIndex(base, schema);
const baseSort = baseSortState(base, schema);
const buf = (p) => files[p].buffer;

// ---- changes since the base: 120 edited, 80 deleted, 400 new
const order = base.map((_, i) => i).sort(() => rand() - 0.5);
const edited = order.slice(0, 120).map((pos) => {
  const car = structuredClone(base[pos]);
  car.price_eur = 500 + Math.floor(rand() * 90000);
  car.color = ["red", "blue", "white"][Math.floor(rand() * 3)];
  car.mileage_km = Math.floor(rand() * 250000);
  if (pos % 7 === 0) car.listed_at = "2026-11-30"; // re-listed: moves to the top of "newest"
  return { pos, car };
});
edited[0].car.make = "Lotus"; // a make the base has never seen
edited[0].car.model = "Emira";
edited[1].car.variant = "3.0 Zebra Edition"; // a word the base vocabulary does not have
const deletedPos = order.slice(120, 200);
const added = all.slice(2600);

const tombstones = RoaringBitmap.from([...edited.map((e) => e.pos), ...deletedPos]);
const deltaCars = [...edited.map((e) => e.car), ...added];
const { segment } = buildDelta(deltaCars, schema, manifest, baseSort);
segment.version = "test";

const engine = new CatalogEngine(manifest, buf("index/core.bin"), tombstones.serialize().buffer, segment);
for (const r of manifest.ranges) engine.attachRange(r.field, buf(r.file));
for (const s of manifest.sorts) if (s.field && !engine.sortData.has(s.field)) engine.attachSort(s.field, buf(s.file));
engine.attachSearch(buf(manifest.search.file));

// ---- the truth: every live car with its position
const byId = new Map(deltaCars.map((c) => [c.id, c]));
const live = [];
base.forEach((car, pos) => !tombstones.has(pos) && live.push({ pos, car, delta: false }));
segment.ids.forEach((id, i) => live.push({ pos: manifest.count + i, car: byId.get(id), delta: true }));

function matches(car, state, skip) {
  const terms = state.terms ?? {};
  for (const facet of schema.facets) {
    if (facet.parent || facet.field === skip) continue;
    const sel = terms[facet.field] ?? [];
    if (facet.child) {
      const childSel = terms[facet.child] ?? [];
      const parents = new Set([...sel, ...childSel.map((k) => k.split("|")[0])]);
      if (!parents.size) continue;
      if (!parents.has(car.make)) return false;
      const own = childSel.filter((k) => k.startsWith(`${car.make}|`));
      if (own.length && !own.includes(`${car.make}|${car.model}`)) return false;
      continue;
    }
    if (!sel.length) continue;
    const keys = facetKeys(car, facet);
    if (facet.op === "and" ? !sel.every((k) => keys.includes(k)) : !sel.some((k) => keys.includes(k))) return false;
  }
  for (const [field, [lo, hi]] of Object.entries(state.ranges ?? {})) {
    if (`range:${field}` === skip || (lo === null && hi === null)) continue;
    const v = readValue(car, schema.ranges.find((r) => r.field === field));
    if (v === null || (lo !== null && v < lo) || (hi !== null && v > hi)) return false;
  }
  return true;
}

const cmp = (x, y) => (x === y ? 0 : x === null || x === undefined ? 1 : y === null || y === undefined ? -1 : x < y ? -1 : 1);
function ordered(entries, sortKey) {
  const sort = schema.sorts.find((s) => s.key === sortKey);
  if (!sort?.field) return [...entries].sort((a, b) => newestFirst(a.car, b.car)).map((e) => e.pos);
  // ascending value; ties: base cars (by position) before delta cars (by position)
  const asc = [...entries].sort((a, b) => cmp(a.car[sort.field], b.car[sort.field]) || a.delta - b.delta || a.pos - b.pos).map((e) => e.pos);
  return sort.dir === "desc" ? asc.reverse() : asc;
}

const pick = (arr) => arr[Math.floor(rand() * arr.length)];
function randomState() {
  const terms = {};
  for (const facet of engine.facets) {
    if (rand() < 0.75) continue;
    terms[facet.field] = Array.from({ length: 1 + Math.floor(rand() * 2) }, () => pick(facet.values).key);
  }
  const ranges = {};
  for (const r of manifest.ranges) if (rand() < 0.3) ranges[r.field] = [rand() < 0.5 ? null : pick(r.options), rand() < 0.5 ? null : pick(r.options)];
  return { terms, ranges, sort: pick(manifest.sorts).key, page: Math.floor(rand() * 3) };
}

test("base + delta − tombstones behaves like a single index of the current data", () => {
  const states = [{ sort: "newest" }, ...manifest.sorts.map((s) => ({ sort: s.key })), ...Array.from({ length: 250 }, randomState)];
  for (const state of states) {
    const res = engine.query(state);
    const hits = live.filter((e) => matches(e.car, state));
    assert.equal(res.total, hits.length, `total for ${JSON.stringify(state)}`);
    const start = (state.page ?? 0) * manifest.pageSize;
    assert.deepEqual(res.ids, ordered(hits, state.sort).slice(start, start + manifest.pageSize), `page for ${JSON.stringify(state)}`);
    for (const facet of engine.facets) {
      const group = facet.parent ?? facet.field;
      const scope = live.filter((e) => matches(e.car, state, facet.op === "and" ? null : group));
      const visible = facet.parent ? engine.visibleParents(state, facet) : null;
      facet.values.forEach((v, i) => {
        if (visible && !visible.has(v.parent) && res.counts[facet.field][i] === 0) return;
        const expected = scope.filter((e) => facetKeys(e.car, facet).includes(v.key)).length;
        assert.equal(res.counts[facet.field][i], expected, `count ${facet.field}=${v.key} for ${JSON.stringify(state)}`);
      });
    }
  }
});

test("values and words that only exist in the delta are filterable and searchable", () => {
  assert.ok(manifest.facets.find((f) => f.field === "make").values.some((v) => v.key === "Lotus"), "new make listed in the manifest");
  const lotus = engine.query({ terms: { make: ["Lotus"] }, sort: "newest" });
  assert.deepEqual(lotus.ids.map((p) => live.find((e) => e.pos === p).car.id), [edited[0].car.id]);
  assert.equal(engine.query({ q: "zebra", sort: "newest" }).total, 1);
  assert.equal(engine.query({ q: "lotus emi", sort: "newest" }).total, 1);
  assert.equal(engine.suggest({ terms: {} }, "lotus").values[0].label, "Lotus");
});

test("edited cars are found by their new values only", () => {
  const e = edited[5];
  const old = base[e.pos];
  const res = engine.query({ ranges: { price_eur: [e.car.price_eur, e.car.price_eur] }, sort: "newest" });
  assert.ok(res.ids.some((p) => live.find((x) => x.pos === p)?.car.id === e.car.id));
  if (old.price_eur !== e.car.price_eur) {
    const stale = engine.query({ ranges: { price_eur: [old.price_eur, old.price_eur] }, sort: "newest" });
    assert.ok(!stale.ids.includes(e.pos), "the tombstoned base version never shows up");
  }
});
