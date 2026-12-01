import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createGenerator, mulberry32 } from "../scripts/generate.js";
import { buildIndex } from "../src/indexer.js";
import { CatalogEngine } from "../src/engine.js";
import { RoaringBitmap } from "../src/roaring.js";
import { editDistance, indexTokens, keyTokens, maxEdits, normalize, queryTokens } from "../src/text.js";

const schema = JSON.parse(readFileSync(new URL("../schema/cars.json", import.meta.url)));
const N = 4000;
const generate = createGenerator(7);
const records = Array.from({ length: N }, (_, i) => generate(i));
const { manifest, files } = buildIndex(records, schema);
const buf = (path) => files[path].buffer;

const engine = new CatalogEngine(manifest, buf("index/core.bin"));
for (const r of manifest.ranges) engine.attachRange(r.field, buf(r.file));
for (const s of manifest.sorts) if (s.field) engine.attachSort(s.field, buf(s.file));
engine.attachSearch(buf(manifest.search.file));

// ------------------------------------------------- naive reference model

function keysOf(record, facet) {
  const raw = record[facet.field];
  if (raw === null || raw === undefined) return [];
  return (Array.isArray(raw) ? raw : [raw]).map((v) => {
    if (facet.cap !== undefined && Number(v) >= facet.cap) v = facet.cap;
    return facet.parent ? `${record[facet.parent]}|${v}` : String(v);
  });
}
const rangeValue = (rec, spec) => {
  const v = rec[spec.source ?? spec.field];
  if (v === null || v === undefined) return null;
  return spec.transform === "year" ? Number(String(v).slice(0, 4)) : v;
};

// Every word a record can be found by: variant text, facet labels/keys, synonyms.
const synonyms = Object.fromEntries(Object.entries(schema.search.synonyms).map(([a, b]) => [normalize(a), normalize(b)]));
const docTerms = records.map((rec) => {
  const set = new Set();
  for (const f of schema.search.text) for (const t of indexTokens(rec[f] ?? "")) set.add(t);
  for (const facet of manifest.facets) {
    if (!schema.search.facets.includes(facet.field)) continue;
    for (const key of keysOf(rec, facet)) {
      const v = facet.values.find((x) => x.key === key);
      const raw = facet.parent ? key.slice(key.indexOf("|") + 1) : key;
      for (const t of [...indexTokens(v.label), ...keyTokens(raw)]) set.add(t);
    }
  }
  for (const [alias, target] of Object.entries(synonyms)) if (set.has(target)) set.add(alias);
  return set;
});

// Each query word stands for the terms it matches: itself, the words it starts
// (the last word, while typing), or else the closest words within the typo
// tolerance. A word that matches no term is left out (all left out: no match).
const vocabulary = [...new Set(docTerms.flatMap((set) => [...set]))];
function expand(t, prefix) {
  const found = vocabulary.filter((d) => d === t || (prefix && d.startsWith(t)));
  if (found.length) return new Set(found);
  const max = maxEdits(t.length);
  if (max === 0) return new Set();
  const dist = vocabulary.map((d) => {
    let e = editDistance(t, d, max);
    if (prefix && e > 0 && d.length > t.length) e = Math.min(e, editDistance(t, d.slice(0, t.length), max));
    return e;
  });
  const best = Math.min(...dist);
  return new Set(best <= max ? vocabulary.filter((_, j) => dist[j] === best) : []);
}
function naiveText(i, q) {
  const { tokens, lastIsPrefix } = queryTokens(q);
  const words = tokens.map((t, k) => expand(t, lastIsPrefix && k === tokens.length - 1)).filter((set) => set.size);
  return words.length > 0 && words.every((set) => [...docTerms[i]].some((d) => set.has(d)));
}

function naiveMatches(rec, state, skipGroup) {
  if (state.q && skipGroup !== "search" && !naiveText(records.indexOf(rec), state.q)) return false;
  const terms = state.terms ?? {};
  for (const facet of schema.facets) {
    if (facet.parent || facet.field === skipGroup) continue;
    const sel = terms[facet.field] ?? [];
    const keys = keysOf(rec, facet);
    if (facet.child) {
      const childSel = terms[facet.child] ?? [];
      const parents = new Set([...sel, ...childSel.map((k) => k.split("|")[0])]);
      if (parents.size === 0) continue;
      const make = rec[facet.field];
      if (!parents.has(make)) return false;
      const modelsOfMake = childSel.filter((k) => k.startsWith(make + "|"));
      if (modelsOfMake.length && !modelsOfMake.includes(`${make}|${rec[facet.child]}`)) return false;
      continue;
    }
    if (!sel.length) continue;
    if (facet.op === "and" ? !sel.every((k) => keys.includes(k)) : !sel.some((k) => keys.includes(k))) return false;
  }
  for (const f of state.flags ?? []) {
    if (`flag:${f}` === skipGroup) continue;
    const spec = schema.flags.find((x) => x.field === f);
    const v = rec[f];
    if (!(spec.min !== undefined ? Number(v) >= spec.min : v === true)) return false;
  }
  for (const [field, [lo, hi]] of Object.entries(state.ranges ?? {})) {
    if (`range:${field}` === skipGroup || (lo === null && hi === null)) continue;
    const v = rangeValue(rec, schema.ranges.find((r) => r.field === field));
    if (v === null) return false;
    if (lo !== null && v < lo) return false;
    if (hi !== null && v > hi) return false;
  }
  return true;
}

function naiveOrder(ids, sortKey) {
  const sort = schema.sorts.find((s) => s.key === sortKey);
  if (!sort?.field) return ids;
  const cmp = (a, b) => {
    const x = records[a][sort.field];
    const y = records[b][sort.field];
    return x === y ? a - b : x < y ? -1 : 1;
  };
  const asc = [...ids].sort(cmp);
  return sort.dir === "desc" ? asc.reverse() : asc;
}

// -------------------------------------------------------- random states

const rand = mulberry32(99);
const pick = (arr) => arr[Math.floor(rand() * arr.length)];
function randomState() {
  const terms = {};
  for (const facet of manifest.facets) {
    if (rand() < 0.75) continue;
    const n = 1 + Math.floor(rand() * (facet.op === "and" ? 2 : 3));
    terms[facet.field] = Array.from({ length: n }, () => pick(facet.values).key);
  }
  const flags = manifest.flags.filter(() => rand() < 0.15).map((f) => f.field);
  const ranges = {};
  for (const r of manifest.ranges) {
    if (rand() < 0.7) continue;
    const lo = rand() < 0.5 ? null : pick(r.options);
    const hi = rand() < 0.5 ? null : pick(r.options);
    ranges[r.field] = [lo, hi];
  }
  let q;
  if (rand() < 0.4) {
    const vocab = engine.search.terms;
    const words = Array.from({ length: 1 + Math.floor(rand() * 2) }, () => pick(vocab));
    const last = words[words.length - 1];
    if (rand() < 0.5 && last.length > 2) words[words.length - 1] = last.slice(0, 2 + Math.floor(rand() * (last.length - 2)));
    q = words.join(" ") + (rand() < 0.2 ? " " : "");
  }
  return { terms, flags, ranges, q, sort: pick(manifest.sorts).key, page: Math.floor(rand() * 3) };
}

test("random queries match a naive Array.filter implementation", () => {
  for (let t = 0; t < 300; t++) {
    const state = t === 0 ? { sort: "newest" } : randomState();
    const res = engine.query(state);
    const matching = records.map((_, i) => i).filter((i) => naiveMatches(records[i], state));
    assert.equal(res.total, matching.length, `total for ${JSON.stringify(state)}`);

    const ordered = naiveOrder(matching, state.sort);
    const start = (state.page ?? 0) * manifest.pageSize;
    assert.deepEqual(res.ids, ordered.slice(start, start + manifest.pageSize), `page for ${JSON.stringify(state)}`);

    for (const facet of manifest.facets) {
      const group = facet.parent ?? facet.field;
      const base = records.filter((rec) => naiveMatches(rec, state, facet.op === "and" ? null : group));
      const visible = facet.parent ? engine.visibleParents(state, facet) : null;
      facet.values.forEach((v, i) => {
        if (visible && !visible.has(v.parent) && res.counts[facet.field][i] === 0) return;
        const expected = base.filter((rec) => keysOf(rec, facet).includes(v.key)).length;
        assert.equal(res.counts[facet.field][i], expected, `count ${facet.field}=${v.key} for ${JSON.stringify(state)}`);
      });
    }
    for (const flag of manifest.flags) {
      const base = records.filter((rec) => naiveMatches(rec, state, `flag:${flag.field}`));
      const expected = base.filter((rec) => (flag.min !== undefined ? Number(rec[flag.field]) >= flag.min : rec[flag.field] === true)).length;
      assert.equal(res.flagCounts[flag.field], expected, `flag ${flag.field}`);
    }
  }
});

test("removed positions (tombstones) vanish from results, counts and suggestions", () => {
  const removed = new Set();
  while (removed.size < 300) removed.add(Math.floor(rand() * N));
  const bytes = RoaringBitmap.from(removed).serialize();
  const eng = new CatalogEngine(manifest, buf("index/core.bin"), bytes.buffer);
  for (const r of manifest.ranges) eng.attachRange(r.field, buf(r.file));
  for (const s of manifest.sorts) if (s.field) eng.attachSort(s.field, buf(s.file));
  eng.attachSearch(buf(manifest.search.file));
  const alive = (i) => !removed.has(i);

  for (let t = 0; t < 150; t++) {
    const state = t === 0 ? { sort: "newest" } : randomState();
    const res = eng.query(state);
    const matching = records.map((_, i) => i).filter((i) => alive(i) && naiveMatches(records[i], state));
    assert.equal(res.total, matching.length, `total for ${JSON.stringify(state)}`);
    const start = (state.page ?? 0) * manifest.pageSize;
    assert.deepEqual(res.ids, naiveOrder(matching, state.sort).slice(start, start + manifest.pageSize));
    for (const facet of manifest.facets) {
      const group = facet.parent ?? facet.field;
      const base = records.filter((rec, i) => alive(i) && naiveMatches(rec, state, facet.op === "and" ? null : group));
      const visible = facet.parent ? eng.visibleParents(state, facet) : null;
      facet.values.forEach((v, i) => {
        if (visible && !visible.has(v.parent) && res.counts[facet.field][i] === 0) return;
        assert.equal(res.counts[facet.field][i], base.filter((rec) => keysOf(rec, facet).includes(v.key)).length, `count ${facet.field}=${v.key}`);
      });
    }
    for (const flag of manifest.flags) {
      const base = records.filter((rec, i) => alive(i) && naiveMatches(rec, state, `flag:${flag.field}`));
      const expected = base.filter((rec) => (flag.min !== undefined ? Number(rec[flag.field]) >= flag.min : rec[flag.field] === true)).length;
      assert.equal(res.flagCounts[flag.field], expected, `flag ${flag.field}`);
    }
  }
  // suggestion counts ignore removed cars too
  const tesla = records.filter((r, i) => alive(i) && r.make === "Tesla").length;
  assert.equal(eng.suggest({ terms: {} }, "tesla").values.find((v) => v.label === "Tesla")?.count ?? 0, tesla);
});

test("suggestions: synonyms, prefixes and typo corrections", () => {
  const top = (q) => engine.suggest({ terms: {} }, q).values[0];
  assert.equal(top("vw").label, "Volkswagen");
  assert.equal(top("vw gol").label, "Volkswagen Golf");
  assert.equal(top("volkswagon").label, "Volkswagen");
  assert.equal(top("merc").label, "Mercedes-Benz");
  assert.equal(engine.suggest({ terms: {} }, "toyta").text.corrected, "toyota");
  assert.equal(top("wagon").label, "Estate");
  // counts respect the current filters
  const s = engine.suggest({ terms: { fuel: ["electric"] } }, "tesla");
  const expected = records.filter((r) => r.make === "Tesla" && r.fuel === "electric").length;
  assert.equal(s.values.find((v) => v.label === "Tesla").count, expected);
});

test("missing() reports lazy resources until attached", () => {
  const fresh = new CatalogEngine(manifest, buf("index/core.bin"));
  const need = fresh.missing({ ranges: { price_eur: [1000, null] }, sort: "mileage_asc" });
  assert.deepEqual(need.map((r) => r.kind + ":" + r.field).sort(), ["range:price_eur", "sort:mileage_km"]);
  for (const r of need) fresh.attach(r, buf(r.file));
  assert.equal(fresh.missing({ ranges: { price_eur: [1000, null] }, sort: "mileage_asc" }).length, 0);
});

test("a search word that matches no listing is left out, and reported", () => {
  const golf = engine.query({ q: "golf", sort: "newest" });
  const both = engine.query({ q: "golf zzqxj", sort: "newest" });
  assert.ok(golf.total > 0);
  assert.equal(both.total, golf.total, "the unknown word does not empty the result");
  assert.deepEqual(both.ids, golf.ids);
  assert.deepEqual(both.ignored, ["zzqxj"]);
  assert.equal(both.corrected, "golf");
  const none = engine.query({ q: "zzqxj", sort: "newest" });
  assert.equal(none.total, 0, "only unknown words: nothing matches");
  assert.deepEqual(none.ignored, ["zzqxj"]);
  assert.equal(none.corrected, null);
  assert.deepEqual(engine.query({ q: "golf", sort: "newest" }).ignored, []);
  const s = engine.suggest({ terms: {} }, "golf zzqxj");
  assert.deepEqual(s.text.ignored, ["zzqxj"]);
  assert.equal(s.text.count, golf.total);
});
