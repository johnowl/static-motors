// Delta segments (the "LSM" side of the index).
//
// The base index (index files built by a full build or a merge) is immutable.
// Changes since then live in a small delta segment that the browser combines
// with the base at query time:
//
//   new car       → appended to the delta
//   changed car   → its base position is tombstoned, its current version is in the delta
//   deleted car   → its base position is tombstoned
//
// Delta positions follow the base: n, n+1, … (n = base doc count). Facet
// values become base ∪ delta, counts add up, ranges are filtered directly on
// the delta's values, and for every sort the delta stores, per car, its
// *insertion rank* in the base order — so the browser merges two sorted
// streams without knowing the base values.

import { facetKeys, prettify, readValue } from "./indexer.js";
import { indexTokens, keyTokens } from "./text.js";

const isNull = (v) => v === null || v === undefined;

/** Ascending value order used by the base sort permutations (nulls last). */
function compareValues(x, y) {
  if (x === y) return 0;
  if (isNull(x)) return 1;
  if (isNull(y)) return -1;
  return x < y ? -1 : 1;
}

/** Newest-first order of doc positions: listed_at desc, then id desc. */
function compareNewest(a, b) {
  if (a.listed_at !== b.listed_at) return a.listed_at < b.listed_at ? 1 : -1;
  return b.id - a.id;
}

/**
 * Values of the base, in each sort's order, so the delta can compute
 * insertion ranks later (the base records may have changed by then).
 * records: base records in position order.
 */
export function baseSortState(records, schema) {
  const fields = {};
  for (const s of schema.sorts ?? []) {
    if (!s.field || fields[s.field]) continue;
    const order = Array.from(records.keys()).sort((a, b) => compareValues(records[a][s.field], records[b][s.field]) || a - b);
    fields[s.field] = order.map((i) => records[i][s.field] ?? null);
  }
  return { count: records.length, fields, newest: records.map((r) => [r.listed_at, r.id]) };
}

/** Number of base entries placed before `value` in ascending order (ties: base first). */
function rankIn(sortedValues, value) {
  let lo = 0;
  let hi = sortedValues.length;
  while (lo < hi) {
    const m = (lo + hi) >>> 1;
    if (compareValues(sortedValues[m], value) <= 0) lo = m + 1;
    else hi = m;
  }
  return lo;
}

function rankNewest(newest, car) {
  let lo = 0;
  let hi = newest.length;
  while (lo < hi) {
    const m = (lo + hi) >>> 1;
    const [listed_at, id] = newest[m];
    if (compareNewest({ listed_at, id }, car) < 0) lo = m + 1;
    else hi = m;
  }
  return lo;
}

const flagOn = (flag, v) => (flag.min !== undefined ? Number(v) >= flag.min : v === true);

/**
 * records: cars of the delta (current values, with thumb), any order.
 * manifest: the base manifest. baseSort: from baseSortState().
 * Returns { segment (JSON-able), cardChunks: [[rows…], …] }.
 */
export function buildDelta(records, schema, manifest, baseSort) {
  const n = manifest.count;
  const cars = [...records].sort(compareNewest);
  const pos = (i) => n + i;

  const facets = {};
  const newValues = {};
  for (const facet of schema.facets) {
    const known = new Set(manifest.facets.find((f) => f.field === facet.field)?.values.map((v) => v.key) ?? []);
    const map = {};
    cars.forEach((car, i) => {
      for (const key of facetKeys(car, facet)) (map[key] ??= []).push(pos(i));
    });
    facets[facet.field] = map;
    for (const key of Object.keys(map)) {
      if (known.has(key)) continue;
      const raw = facet.parent ? key.slice(key.indexOf("|") + 1) : key;
      const value = { key, label: facet.labels?.[raw] ?? prettify(raw) };
      if (facet.parent) value.parent = key.slice(0, key.indexOf("|"));
      (newValues[facet.field] ??= []).push(value);
    }
  }

  const flags = {};
  for (const flag of schema.flags ?? []) {
    flags[flag.field] = [];
    cars.forEach((car, i) => flagOn(flag, car[flag.field]) && flags[flag.field].push(pos(i)));
  }

  const ranges = {};
  for (const r of schema.ranges ?? []) ranges[r.field] = cars.map((car) => readValue(car, r));

  // insertion ranks: [[position, rank], …] sorted the way the merge consumes them
  const sorts = {};
  const newest = cars.map((car, i) => ({ p: pos(i), rank: rankNewest(baseSort.newest, car) }));
  sorts.newest = newest.map((e) => [e.p, e.rank]); // already newest-first, ranks non-decreasing
  for (const [field, sorted] of Object.entries(baseSort.fields)) {
    const entries = cars.map((car, i) => ({ p: pos(i), v: car[field] ?? null, rank: rankIn(sorted, car[field] ?? null) }));
    entries.sort((a, b) => a.rank - b.rank || compareValues(a.v, b.v) || a.p - b.p);
    sorts[field] = entries.map((e) => [e.p, e.rank]);
  }

  // search terms of the delta's cars (text fields, facet labels and enum keys)
  const search = {};
  const searchFacets = new Set(schema.search?.facets ?? []);
  const labelOf = (facet, key) => {
    const raw = facet.parent ? key.slice(key.indexOf("|") + 1) : key;
    return { raw, label: facet.labels?.[raw] ?? prettify(raw) };
  };
  cars.forEach((car, i) => {
    const words = new Set();
    for (const field of schema.search?.text ?? []) if (!isNull(car[field])) indexTokens(car[field]).forEach((t) => words.add(t));
    for (const facet of schema.facets) {
      if (!searchFacets.has(facet.field)) continue;
      for (const key of facetKeys(car, facet)) {
        const { raw, label } = labelOf(facet, key);
        indexTokens(label).forEach((t) => words.add(t));
        keyTokens(raw).forEach((t) => words.add(t));
      }
    }
    for (const w of words) (search[w] ??= []).push(pos(i));
  });

  const { fields: cardFields, chunkSize } = manifest.cards;
  const rows = cars.map((car) => cardFields.map((f) => car[f] ?? null));
  const cardChunks = [];
  for (let i = 0; i < rows.length; i += chunkSize) cardChunks.push(rows.slice(i, i + chunkSize));

  return {
    segment: { base: n, count: cars.length, ids: cars.map((c) => c.id), facets, newValues, flags, ranges, sorts, search },
    cardChunks,
  };
}
