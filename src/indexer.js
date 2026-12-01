// Build-time indexer: turns records + schema into static files.
//
//   index/core.bin          one Roaring bitmap per facet value and per flag
//   index/range-<f>.bin     a value column + bucket bitmaps for each numeric range
//   index/sort-<f>.bin      a permutation of doc ids ordered by that field
//   docs/<n>.json           the records themselves, in chunks
//   manifest.json           where everything is (offsets, labels, counts)
//
// Doc ids are positions 0..n-1 in the order records are given (the build sorts
// by listing date, so "newest first" is simply ascending id order).

import { FORMAT } from "./format.js";
import { RoaringBitmap } from "./roaring.js";
import { indexTokens, keyTokens, normalize } from "./text.js";

const NULL = 0xffffffff;
const RANGE_BUCKETS = 32;

/** Concatenates binary sections, keeping each one 4-byte aligned. */
export class BlobWriter {
  constructor() {
    this.parts = [];
    this.length = 0;
  }
  add(bytes) {
    const off = this.length;
    this.parts.push(bytes);
    this.length += bytes.length;
    const pad = (4 - (this.length % 4)) % 4;
    if (pad) {
      this.parts.push(new Uint8Array(pad));
      this.length += pad;
    }
    return off;
  }
  toBytes() {
    const out = new Uint8Array(this.length);
    let pos = 0;
    for (const p of this.parts) {
      out.set(p, pos);
      pos += p.length;
    }
    return out;
  }
}

export function prettify(value) {
  if (!/^[a-z_]+$/.test(value)) return value;
  const s = value.replace(/_/g, " ");
  return s[0].toUpperCase() + s.slice(1);
}

export function readValue(record, spec) {
  let v = record[spec.source ?? spec.field];
  if (v === null || v === undefined) return null;
  if (spec.transform === "year") v = Number(String(v).slice(0, 4));
  return v;
}

export function facetKeys(record, facet) {
  const raw = record[facet.field];
  if (raw === null || raw === undefined) return [];
  const values = Array.isArray(raw) ? raw : [raw];
  return values.map((v) => {
    if (facet.cap !== undefined && Number(v) >= facet.cap) v = facet.cap;
    return facet.parent ? `${record[facet.parent]}|${v}` : String(v);
  });
}

function sortFacetValues(values, facet) {
  const by = facet.sortBy ?? "count";
  if (by === "order" && facet.order) {
    const pos = new Map(facet.order.map((v, i) => [v, i]));
    values.sort((a, b) => (pos.get(a.key) ?? 1e9) - (pos.get(b.key) ?? 1e9));
  } else if (by === "value") {
    values.sort((a, b) => Number(a.key) - Number(b.key));
  } else if (by === "label") {
    values.sort((a, b) => a.label.localeCompare(b.label, "en", { numeric: true }));
  } else {
    values.sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
  }
}

export function buildIndex(records, schema) {
  const n = records.length;
  const files = {};
  const core = new BlobWriter();

  // ---- categorical facets: value -> sorted list of doc ids -> bitmap
  const valueIds = new Map(); // facet value -> its sorted doc ids (reused by search)
  const facets = schema.facets.map((facet) => {
    const ids = new Map();
    for (let id = 0; id < n; id++) {
      for (const key of facetKeys(records[id], facet)) {
        let list = ids.get(key);
        if (!list) ids.set(key, (list = []));
        if (list[list.length - 1] !== id) list.push(id); // ids arrive in order
      }
    }
    const values = [...ids].map(([key, list]) => {
      const raw = facet.parent ? key.slice(key.indexOf("|") + 1) : key;
      const value = {
        key,
        label: facet.labels?.[raw] ?? prettify(raw),
        count: list.length,
        off: core.add(RoaringBitmap.fromSorted(list).serialize()),
      };
      valueIds.set(value, list);
      if (facet.parent) value.parent = key.slice(0, key.indexOf("|"));
      return value;
    });
    sortFacetValues(values, facet);
    const { labels, order, ...meta } = facet;
    return { ...meta, values };
  });

  // ---- flags: a single bitmap for "true"
  const flags = (schema.flags ?? []).map((flag) => {
    const list = [];
    for (let id = 0; id < n; id++) {
      const v = records[id][flag.field];
      const on = flag.min !== undefined ? Number(v) >= flag.min : v === true;
      if (on) list.push(id);
    }
    return { ...flag, count: list.length, off: core.add(RoaringBitmap.fromSorted(list).serialize()) };
  });

  files["index/core.bin"] = core.toBytes();

  // ---- numeric ranges: equal-frequency buckets + exact column for the edges
  const ranges = (schema.ranges ?? []).map((spec) => {
    const column = new Uint32Array(n).fill(NULL);
    const present = [];
    for (let id = 0; id < n; id++) {
      const v = readValue(records[id], spec);
      if (v === null) continue;
      if (!Number.isInteger(v) || v < 0 || v >= NULL) throw new Error(`${spec.field}: values must be uint32`);
      column[id] = v;
      present.push(id);
    }
    present.sort((a, b) => column[a] - column[b] || a - b);

    const blob = new BlobWriter();
    blob.add(new Uint8Array(column.buffer));
    const target = Math.max(1, Math.ceil(present.length / RANGE_BUCKETS));
    const buckets = [];
    let start = 0;
    for (let i = 1; i <= present.length; i++) {
      const done = i === present.length;
      if (done || (i - start >= target && column[present[i]] !== column[present[i - 1]])) {
        const ids = present.slice(start, i).sort((a, b) => a - b);
        buckets.push({
          min: column[present[start]],
          max: column[present[i - 1]],
          count: ids.length,
          off: blob.add(RoaringBitmap.fromSorted(ids).serialize()),
        });
        start = i;
      }
    }
    const file = `index/range-${spec.field}.bin`;
    files[file] = blob.toBytes();
    return {
      ...spec,
      file,
      bytes: files[file].length,
      count: present.length,
      min: present.length ? column[present[0]] : null,
      max: present.length ? column[present[present.length - 1]] : null,
      columnOff: 0,
      buckets,
    };
  });

  // ---- sorts: one permutation per field (desc reads it backwards)
  const sortFiles = new Map();
  const sorts = (schema.sorts ?? []).map((sort) => {
    if (!sort.field) return sort;
    if (!sortFiles.has(sort.field)) {
      const perm = Uint32Array.from({ length: n }, (_, i) => i);
      const val = (id) => records[id][sort.field];
      perm.sort((a, b) => {
        const x = val(a);
        const y = val(b);
        if (x === y) return a - b;
        if (x === null || x === undefined) return 1;
        if (y === null || y === undefined) return -1;
        return x < y ? -1 : 1;
      });
      const file = `index/sort-${sort.field}.bin`;
      files[file] = new Uint8Array(perm.buffer);
      sortFiles.set(sort.field, file);
    }
    const file = sortFiles.get(sort.field);
    return { ...sort, file, bytes: files[file].length };
  });

  // ---- full documents in fixed-size chunks (fetched only to show details)
  const chunkSize = schema.docsChunkSize ?? 50;
  const chunks = Math.ceil(n / chunkSize);
  for (let c = 0; c < chunks; c++) {
    files[`docs/${c}.json`] = JSON.stringify(records.slice(c * chunkSize, (c + 1) * chunkSize));
  }

  // ---- compact cards: only the fields a result card shows, as positional
  // arrays in small chunks. A sorted/filtered page hits ~24 different chunks,
  // so small chunks keep the bytes per page close to a backend response.
  let cards = null;
  if (schema.cards) {
    const { fields, chunkSize: cardChunk = 16 } = schema.cards;
    const cardChunks = Math.ceil(n / cardChunk);
    for (let c = 0; c < cardChunks; c++) {
      const rows = records.slice(c * cardChunk, (c + 1) * cardChunk).map((r) => fields.map((f) => r[f] ?? null));
      files[`cards/${c}.json`] = JSON.stringify(rows);
    }
    cards = { path: "cards/", chunkSize: cardChunk, chunks: cardChunks, fields };
  }

  // ---- text search: term -> facet values whose label contains it, plus a
  // posting bitmap for free-text fields (e.g. the variant "2.0 TDI Highline").
  let search = null;
  if (schema.search) {
    const cfg = schema.search;
    const terms = new Map(); // term -> { refs: [[facetIdx, valueIdx]], ids: [] }
    const entry = (t) => {
      let e = terms.get(t);
      if (!e) terms.set(t, (e = { refs: [], ids: [] }));
      return e;
    };
    facets.forEach((facet, fi) => {
      if (!cfg.facets.includes(facet.field)) return;
      facet.values.forEach((v, vi) => {
        const raw = facet.parent ? v.key.slice(v.key.indexOf("|") + 1) : v.key;
        // label words, plus enum keys like "plugin_hybrid" or "awd"
        const words = new Set([...indexTokens(v.label), ...keyTokens(raw)]);
        for (const t of words) entry(t).refs.push([fi, vi]);
      });
    });
    for (let id = 0; id < n; id++) {
      for (const field of cfg.text ?? []) {
        const text = records[id][field];
        if (text === null || text === undefined) continue;
        for (const t of indexTokens(text)) {
          const ids = entry(t).ids;
          if (ids[ids.length - 1] !== id) ids.push(id);
        }
      }
    }
    // Synonyms become alias terms with the same sources as their target.
    const synonyms = {};
    for (const [from, to] of Object.entries(cfg.synonyms ?? {})) {
      const a = normalize(from);
      const b = normalize(to);
      if (a === b || !terms.has(b)) continue;
      synonyms[a] = b;
      const src = terms.get(b);
      const dst = entry(a);
      dst.refs.push(...src.refs);
      dst.ids = [...new Set([...dst.ids, ...src.ids])].sort((x, y) => x - y);
    }

    const blob = new BlobWriter();
    const sorted = [...terms.keys()].sort();
    const list = sorted.map((t) => {
      const e = terms.get(t);
      const parts = e.refs.map(([fi, vi]) => RoaringBitmap.fromSorted(valueIds.get(facets[fi].values[vi])));
      let post = -1;
      if (e.ids.length) {
        const bm = RoaringBitmap.fromSorted(e.ids);
        post = blob.add(bm.serialize());
        parts.push(bm);
      }
      return { count: RoaringBitmap.orMany(parts).size, refs: e.refs.flat(), post };
    });
    const header = new TextEncoder().encode(JSON.stringify({
      terms: sorted,
      counts: list.map((x) => x.count),
      refs: list.map((x) => x.refs),
      posts: list.map((x) => x.post),
      synonyms,
      suggest: cfg.suggest ?? [],
    }));
    const postings = blob.toBytes();
    const headerPad = (4 - ((4 + header.length) % 4)) % 4;
    const out = new Uint8Array(4 + header.length + headerPad + postings.length);
    new DataView(out.buffer).setUint32(0, header.length, true);
    out.set(header, 4);
    out.set(postings, 4 + header.length + headerPad);
    files["search/index.bin"] = out;
    search = { file: "search/index.bin", bytes: out.length, terms: sorted.length, postingsOff: 4 + header.length + headerPad };
  }

  const manifest = {
    format: FORMAT, // what app.js checks before reading anything else
    name: schema.name,
    itemName: schema.itemName,
    pageSize: schema.pageSize ?? 24,
    pages: schema.pages !== false, // per-car HTML pages exist (cards link to them)
    layout: schema.layout,
    open: schema.open,
    count: n,
    builtAt: new Date().toISOString(),
    core: { file: "index/core.bin", bytes: files["index/core.bin"].length },
    docs: { path: "docs/", chunkSize, chunks },
    cards,
    search,
    image: schema.image ? { path: schema.image.path, width: schema.image.width, height: schema.image.height } : null,
    facets,
    flags,
    ranges,
    sorts,
  };
  files["manifest.json"] = JSON.stringify(manifest);
  return { manifest, files };
}
