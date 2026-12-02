// Compares the Roaring engine with a naive Array.filter (re-filtering per facet)
// and with a single pass over the same records.
// Both compute the same thing: total, facet counts for every facet, and a
// sorted first page.
//
//   npm run bench   (after npm run generate && npm run build)

import { readFileSync } from "node:fs";
import { CatalogEngine } from "../src/engine.js";

const DIST = "dist/data/";
const manifest = JSON.parse(readFileSync(DIST + "manifest.json", "utf8"));
const buf = (p) => {
  const b = readFileSync(DIST + p);
  return b.buffer.slice(b.byteOffset, b.byteOffset + b.length);
};
const engine = new CatalogEngine(manifest, buf(manifest.core.file));
for (const r of manifest.ranges) engine.attachRange(r.field, buf(r.file));
for (const s of manifest.sorts) if (s.field && !engine.sortData.has(s.field)) engine.attachSort(s.field, buf(s.file));

// Docs in the same id order as the index.
const docs = [];
for (let c = 0; c < manifest.docs.chunks; c++) docs.push(...JSON.parse(readFileSync(`${DIST}docs/${c}.json`, "utf8")));

const QUERIES = {
  "no filters": { sort: "newest" },
  "BMW, diesel": { terms: { make: ["BMW"], fuel: ["diesel"] }, sort: "price_asc" },
  "SUV, €10k–30k, 2018+": { terms: { body_type: ["suv"] }, ranges: { price_eur: [10000, 30000], year: [2018, null] }, sort: "mileage_asc" },
  "VW|Audi|Škoda, auto, nav+carplay, accident-free": {
    terms: { make: ["Volkswagen", "Audi", "Škoda"], transmission: ["automatic"], features: ["navigation", "apple_carplay"] },
    flags: ["accident_free"], sort: "price_desc",
  },
  "Porsche 911, coupe, < 50k km": { terms: { make: ["Porsche"], model: ["Porsche|911"], body_type: ["coupe"] }, ranges: { mileage_km: [null, 50000] }, sort: "price_asc" },
};

// ------------------------------------------------------ naive implementation

const facetKeys = (d, f) => {
  const raw = d[f.field];
  if (raw === null || raw === undefined) return [];
  return (Array.isArray(raw) ? raw : [raw]).map((v) => {
    if (f.cap !== undefined && Number(v) >= f.cap) v = f.cap;
    return f.parent ? `${d[f.parent]}|${v}` : String(v);
  });
};
const rangeVal = (d, r) => (r.transform === "year" ? Number(d[r.source].slice(0, 4)) : d[r.field]);

function matches(d, q, skip) {
  const terms = q.terms ?? {};
  for (const f of manifest.facets) {
    if (f.parent || f.field === skip) continue;
    const sel = terms[f.field] ?? [];
    if (f.child) {
      const childSel = terms[f.child] ?? [];
      const parents = new Set([...sel, ...childSel.map((k) => k.split("|")[0])]);
      if (!parents.size) continue;
      if (!parents.has(d[f.field])) return false;
      const own = childSel.filter((k) => k.startsWith(d[f.field] + "|"));
      if (own.length && !own.includes(`${d[f.field]}|${d[f.child]}`)) return false;
      continue;
    }
    if (!sel.length) continue;
    const keys = facetKeys(d, f);
    if (f.op === "and" ? !sel.every((k) => keys.includes(k)) : !sel.some((k) => keys.includes(k))) return false;
  }
  for (const flag of q.flags ?? []) {
    if (`flag:${flag}` === skip) continue;
    const spec = manifest.flags.find((x) => x.field === flag);
    if (!(spec.min !== undefined ? d[flag] >= spec.min : d[flag] === true)) return false;
  }
  for (const [field, [lo, hi]] of Object.entries(q.ranges ?? {})) {
    if (`range:${field}` === skip) continue;
    const v = rangeVal(d, manifest.ranges.find((r) => r.field === field));
    if (v === null || (lo !== null && v < lo) || (hi !== null && v > hi)) return false;
  }
  return true;
}

function naiveQuery(q) {
  const result = docs.filter((d) => matches(d, q));
  const counts = {};
  for (const f of manifest.facets) {
    const base = f.op === "and" ? result : docs.filter((d) => matches(d, q, f.parent ?? f.field));
    const c = new Map();
    for (const d of base) for (const k of facetKeys(d, f)) c.set(k, (c.get(k) ?? 0) + 1);
    counts[f.field] = c;
  }
  for (const flag of manifest.flags) docs.filter((d) => matches(d, q, `flag:${flag.field}`)).filter((d) => d[flag.field]).length;
  const sort = manifest.sorts.find((s) => s.key === q.sort);
  const page = sort?.field
    ? [...result].sort((a, b) => (a[sort.field] < b[sort.field] ? -1 : 1) * (sort.dir === "desc" ? -1 : 1)).slice(0, 24)
    : result.slice(0, 24);
  return { total: result.length, page };
}

// --------------------------------------------- single-pass implementation
// The fair baseline: one pass over the records. Each active filter group is a
// predicate; a record failing no group is in the result and counts for every
// facet, a record failing exactly one group still counts for that group's own
// facet (counts ignore their own facet's filter).

function predicates(q) {
  const out = [];
  for (const f of manifest.facets) {
    if (f.parent) continue;
    const sel = (q.terms ?? {})[f.field] ?? [];
    const childSel = f.child ? (q.terms ?? {})[f.child] ?? [] : [];
    if (!sel.length && !childSel.length) continue;
    out.push({ group: f.field, test: (d) => matches(d, { terms: { [f.field]: sel, ...(f.child ? { [f.child]: childSel } : {}) } }) });
  }
  for (const flag of q.flags ?? []) out.push({ group: `flag:${flag}`, test: (d) => matches(d, { flags: [flag] }) });
  for (const [field, range] of Object.entries(q.ranges ?? {})) out.push({ group: `range:${field}`, test: (d) => matches(d, { ranges: { [field]: range } }) });
  return out;
}

function onePassQuery(q) {
  const preds = predicates(q);
  const result = [];
  const counts = new Map(manifest.facets.map((f) => [f.field, new Map()]));
  const flagCounts = new Map(manifest.flags.map((f) => [f.field, 0]));
  const add = (f, d) => {
    const c = counts.get(f.field);
    for (const k of facetKeys(d, f)) c.set(k, (c.get(k) ?? 0) + 1);
  };
  for (const d of docs) {
    let failed = null;
    let failures = 0;
    for (const p of preds) if (!p.test(d) && ++failures === 1) failed = p.group;
    if (failures > 1) continue;
    if (failures === 0) result.push(d);
    for (const f of manifest.facets) {
      const group = f.parent ?? f.field;
      if (failures === 0 || (f.op !== "and" && group === failed)) add(f, d);
    }
    for (const flag of manifest.flags) {
      if ((failures === 0 || failed === `flag:${flag.field}`) && matches(d, { flags: [flag.field] })) flagCounts.set(flag.field, flagCounts.get(flag.field) + 1);
    }
  }
  const sort = manifest.sorts.find((s) => s.key === q.sort);
  const page = sort?.field
    ? [...result].sort((a, b) => (a[sort.field] < b[sort.field] ? -1 : 1) * (sort.dir === "desc" ? -1 : 1)).slice(0, 24)
    : result.slice(0, 24);
  return { total: result.length, page };
}

// ------------------------------------------------------------------- timing

function time(fn, runs) {
  for (let i = 0; i < 3; i++) fn(); // warm-up
  const samples = [];
  for (let i = 0; i < runs; i++) {
    const t = performance.now();
    fn();
    samples.push(performance.now() - t);
  }
  samples.sort((a, b) => a - b);
  return { median: samples[Math.floor(samples.length / 2)], p95: samples[Math.floor(samples.length * 0.95)] };
}

const fmt = (x) => (x < 10 ? x.toFixed(2) : x.toFixed(0)).padStart(7) + " ms";
console.log(`\n${manifest.count.toLocaleString("en")} cars · ${manifest.facets.length} facets + ${manifest.flags.length} flags · total + all facet counts + sorted page\n`);
console.log("query".padEnd(52) + "results".padStart(8) + "  roaring p50/p95".padStart(22) + "  naive p50".padStart(12) + "  one pass p50".padStart(15) + "  vs one pass".padStart(13));
for (const [name, q] of Object.entries(QUERIES)) {
  const r = engine.query(q);
  const n = naiveQuery(q);
  const o = onePassQuery(q);
  if (r.total !== n.total || r.total !== o.total) throw new Error(`mismatch on ${name}: ${r.total} vs ${n.total} vs ${o.total}`);
  const a = time(() => engine.query(q), 50);
  const b = time(() => naiveQuery(q), 5);
  const c = time(() => onePassQuery(q), 9);
  console.log(
    name.padEnd(52) + r.total.toLocaleString("en").padStart(8) +
    `${fmt(a.median)} /${fmt(a.p95)}` + fmt(b.median).padStart(12) + fmt(c.median).padStart(15) + `${Math.round(c.median / a.median)}×`.padStart(13),
  );
}
console.log("");
