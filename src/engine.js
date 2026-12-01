// Query engine: filters, facet counts and sorted pagination over static
// Roaring bitmap indexes. No DOM, no network — the caller hands it buffers,
// so the exact same code runs in the browser and in Node tests/benchmarks.
//
// Query state:
//   {
//     terms:  { make: ["BMW"], model: ["BMW|3 Series"], features: ["navigation"] },
//     flags:  ["accident_free"],
//     ranges: { price_eur: [5000, 20000], year: [2018, null] },   // inclusive, null = open
//     q:      "vw golf tdi",                                      // free text
//     sort:   "price_asc",
//     page:   0,
//   }

import { RoaringBitmap } from "./roaring.js";
import { editDistance, indexTokens, keyTokens, maxEdits, queryTokens } from "./text.js";

const NULL = 0xffffffff;
const now = () => globalThis.performance.now();

/**
 * Folds a delta segment's new facet values and counts into a manifest (in
 * place, once), so the UI can list values that only exist in the delta (a
 * make that appeared after the last build) before the index is loaded.
 */
export function mergeDeltaIntoManifest(manifest, delta) {
  if (!delta || manifest.mergedDelta === delta.version) return manifest;
  for (const f of manifest.facets) {
    for (const v of delta.newValues?.[f.field] ?? []) {
      if (!f.values.some((x) => x.key === v.key)) f.values.push({ ...v, count: 0 });
    }
    const positions = delta.facets?.[f.field] ?? {};
    for (const v of f.values) v.count += positions[v.key]?.length ?? 0;
  }
  for (const f of manifest.flags) f.count += delta.flags?.[f.field]?.length ?? 0;
  manifest.mergedDelta = delta.version;
  return manifest;
}

export class CatalogEngine {
  /**
   * deletedBuffer (optional): serialized bitmap of doc positions removed since
   * the last full build ("tombstones"). Removed cars may still have bits in the
   * index files until they are compacted, so every result subtracts this set.
   */
  /**
   * delta (optional): a delta segment (see src/segments.js) — cars added or
   * changed since the base index was built, at positions base…base+count-1.
   */
  constructor(manifest, coreBuffer, deletedBuffer = null, delta = null) {
    mergeDeltaIntoManifest(manifest, delta);
    this.manifest = manifest;
    this.base = manifest.count; // positions in the base index files
    this.delta = delta?.count ? delta : null;
    this.count = this.base + (this.delta?.count ?? 0);
    this.pageSize = manifest.pageSize;
    this.deltaKeyCache = new Map();
    this.deleted = deletedBuffer ? RoaringBitmap.deserialize(deletedBuffer, 0) : null;
    if (this.deleted?.isEmpty()) this.deleted = null;
    this.all = RoaringBitmap.range(this.count);
    if (this.deleted) this.all = this.all.andNot(this.deleted);

    // base bitmap ∪ delta positions (values new in the delta have no base bitmap)
    const withDelta = (bitmap, positions) => (positions?.length ? bitmap.or(RoaringBitmap.fromSorted(positions)) : bitmap);
    this.facets = manifest.facets.map((f) => {
      const delta = this.delta?.facets?.[f.field] ?? {};
      const values = f.values.map((v) => {
        const base = v.off === undefined ? new RoaringBitmap() : RoaringBitmap.deserialize(coreBuffer, v.off);
        const bitmap = withDelta(base, delta[v.key]);
        return { ...v, bitmap, count: this.delta ? bitmap.size : v.count };
      });
      return { ...f, values, byKey: new Map(values.map((v) => [v.key, v])) };
    });
    this.facetByField = new Map(this.facets.map((f) => [f.field, f]));
    this.flags = manifest.flags.map((f) => {
      const bitmap = withDelta(RoaringBitmap.deserialize(coreBuffer, f.off), this.delta?.flags?.[f.field]);
      return { ...f, bitmap, count: this.delta ? bitmap.size : f.count };
    });
    // Unfiltered counts come precomputed from the manifest; discount removed cars once.
    const live = (item) => (item.liveCount = this.deleted ? item.count - this.deleted.andCardinality(item.bitmap) : item.count);
    for (const f of this.facets) f.values.forEach(live);
    this.flags.forEach(live);
    this.ranges = new Map(manifest.ranges.map((r) => [r.field, { ...r, loaded: false }]));
    this.sorts = new Map(manifest.sorts.map((s) => [s.key, s]));
    this.sortData = new Map(); // field -> { perm, rank }
  }

  /** Drops removed cars from a bitmap computed from index files. */
  live(bitmap) {
    return this.deleted ? bitmap.andNot(this.deleted) : bitmap;
  }

  // ------------------------------------------------------ lazy resources

  /** Files the given state needs that have not been attached yet. */
  missing(state) {
    const out = [];
    for (const [field, [lo, hi]] of Object.entries(state.ranges ?? {})) {
      const r = this.ranges.get(field);
      if (r && !r.loaded && (lo !== null || hi !== null)) out.push({ kind: "range", field, file: r.file });
    }
    const sort = this.sorts.get(state.sort);
    if (sort?.field && !this.sortData.has(sort.field)) out.push({ kind: "sort", field: sort.field, file: sort.file });
    if (state.q?.trim() && !this.search && this.manifest.search) out.push(this.searchResource());
    return out;
  }

  searchResource() {
    return { kind: "search", field: "search", file: this.manifest.search.file };
  }

  attach(resource, buffer) {
    if (resource.kind === "range") this.attachRange(resource.field, buffer);
    else if (resource.kind === "search") this.attachSearch(buffer);
    else this.attachSort(resource.field, buffer);
  }

  attachSearch(buffer) {
    const len = new DataView(buffer).getUint32(0, true);
    let meta = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, 4, len)));
    if (this.delta?.search) meta = this.mergeDeltaTerms(meta);
    const aliasesOf = new Map(); // target -> [alias]
    for (const [alias, target] of Object.entries(meta.synonyms)) {
      if (!aliasesOf.has(target)) aliasesOf.set(target, []);
      aliasesOf.get(target).push(alias);
    }
    // Facet values offered as suggestions, with the words that match them.
    const suggestables = [];
    for (const field of meta.suggest) {
      const facet = this.facetByField.get(field);
      if (!facet) continue;
      const parent = facet.parent ? this.facetByField.get(facet.parent) : null;
      for (const v of facet.values) {
        const parentLabel = parent ? parent.byKey.get(v.parent)?.label : null;
        const label = parentLabel ? `${parentLabel} ${v.label}` : v.label;
        const raw = facet.parent ? v.key.slice(v.key.indexOf("|") + 1) : v.key;
        const tokens = new Set([...indexTokens(label), ...keyTokens(raw)]);
        for (const t of [...tokens]) for (const a of aliasesOf.get(t) ?? []) tokens.add(a);
        suggestables.push({ field, group: facet.parent ?? facet.field, key: v.key, label, facetLabel: facet.label, tokens, bitmap: v.bitmap });
      }
    }
    this.search = {
      ...meta,
      buffer,
      base: this.manifest.search.postingsOff,
      index: new Map(meta.terms.map((t, i) => [t, i])),
      cache: new Map(),
      suggestables,
    };
  }

  /** Adds the delta's words to the vocabulary (kept sorted for prefix search). */
  mergeDeltaTerms(meta) {
    const extra = new Map(Object.entries(this.delta.search));
    for (const [alias, target] of Object.entries(meta.synonyms)) {
      if (!extra.has(target)) continue;
      const merged = new Set([...(extra.get(alias) ?? []), ...extra.get(target)]);
      extra.set(alias, [...merged].sort((a, b) => a - b));
    }
    const at = new Map(meta.terms.map((t, i) => [t, i]));
    const terms = [...new Set([...meta.terms, ...extra.keys()])].sort();
    const pick = (t, list, none) => (at.has(t) ? list[at.get(t)] : none);
    return {
      ...meta,
      terms,
      refs: terms.map((t) => pick(t, meta.refs, [])),
      posts: terms.map((t) => pick(t, meta.posts, -1)),
      counts: terms.map((t) => pick(t, meta.counts, 0) + (extra.get(t)?.length ?? 0)),
      extras: terms.map((t) => extra.get(t) ?? null),
    };
  }

  // ------------------------------------------------------------- search

  /** Bitmap of one vocabulary term: OR of its facet values and its postings. */
  termBitmap(i) {
    const s = this.search;
    let bm = s.cache.get(i);
    if (!bm) {
      const parts = [];
      const refs = s.refs[i];
      for (let k = 0; k < refs.length; k += 2) parts.push(this.facets[refs[k]].values[refs[k + 1]].bitmap);
      if (s.posts[i] >= 0) parts.push(RoaringBitmap.deserialize(s.buffer, s.base + s.posts[i]));
      if (s.extras?.[i]) parts.push(RoaringBitmap.fromSorted(s.extras[i]));
      bm = RoaringBitmap.orMany(parts);
      s.cache.set(i, bm);
    }
    return bm;
  }

  /**
   * Vocabulary terms a query token can stand for, with a quality:
   * 3 = exact (synonyms are exact terms too), 2 = prefix completion,
   * 1 = typo correction (only tried when nothing exact or prefix exists).
   */
  expandToken(token, prefix) {
    const { terms, index } = this.search;
    const found = new Map();
    const exact = index.get(token);
    if (exact !== undefined) found.set(exact, 3);
    if (prefix) {
      let lo = 0;
      let hi = terms.length;
      while (lo < hi) {
        const m = (lo + hi) >>> 1;
        if (terms[m] < token) lo = m + 1;
        else hi = m;
      }
      for (let j = lo; j < terms.length && terms[j].startsWith(token); j++) if (!found.has(j)) found.set(j, 2);
    }
    if (found.size) return { terms: found, fuzzy: false };

    const max = maxEdits(token.length);
    if (max === 0) return { terms: found, fuzzy: false };
    let best = max + 1;
    const dist = new Map();
    for (let j = 0; j < terms.length; j++) {
      const t = terms[j];
      let d = editDistance(token, t, max);
      // while typing, compare against the start of longer words too
      if (prefix && d > 0 && t.length > token.length) d = Math.min(d, editDistance(token, t.slice(0, token.length), max));
      if (d <= max) {
        dist.set(j, d);
        if (d < best) best = d;
      }
    }
    for (const [j, d] of dist) if (d === best) found.set(j, 1);
    return { terms: found, fuzzy: found.size > 0 };
  }

  /**
   * AND across query words, OR across the terms each word expands to.
   * A word that matches no term at all — not exactly, not as a prefix, not
   * within the typo tolerance — is left out instead of emptying the result
   * ("golf gti" when no listing mentions "gti" searches "golf"), and reported
   * in `ignored` so the page can say so. If every word is unknown, nothing
   * matches.
   */
  searchClause(q) {
    const { tokens, lastIsPrefix } = queryTokens(q ?? "");
    if (!tokens.length || !this.search) return null;
    const words = [];
    const ignored = [];
    let corrected = false;
    const parts = [];
    tokens.forEach((t, k) => {
      const { terms, fuzzy } = this.expandToken(t, lastIsPrefix && k === tokens.length - 1);
      const ids = [...terms.keys()];
      if (!ids.length) {
        ignored.push(t);
        return;
      }
      if (fuzzy) {
        corrected = true;
        ids.sort((a, b) => this.search.counts[b] - this.search.counts[a]);
        words.push(this.search.terms[ids[0]]);
      } else words.push(t);
      parts.push(RoaringBitmap.orMany(ids.map((i) => this.termBitmap(i))));
    });
    return {
      bitmap: parts.length ? RoaringBitmap.andMany(parts) : new RoaringBitmap(),
      corrected: corrected || (ignored.length && parts.length) ? words.join(" ") : null,
      ignored,
    };
  }

  /**
   * Suggestions while typing: the free-text option with its result count, and
   * facet values (make, model, fuel, …) whose words match every query word,
   * counted against the current filters.
   */
  suggest(state, input, limit = 8) {
    const { tokens, lastIsPrefix } = queryTokens(input);
    if (!tokens.length || !this.search) return { text: null, values: [] };
    const t0 = now();
    const expansions = tokens.map((t, k) => {
      const { terms } = this.expandToken(t, lastIsPrefix && k === tokens.length - 1);
      return new Map([...terms].map(([i, q]) => [this.search.terms[i], q]));
    });

    const candidates = [];
    for (const s of this.search.suggestables) {
      const selected = state.terms?.[s.field]?.includes(s.key);
      if (selected) continue;
      let score = 0;
      for (const m of expansions) {
        let best = 0;
        for (const t of s.tokens) {
          const q = m.get(t);
          if (q > best) best = q;
        }
        if (!best) {
          score = -1;
          break;
        }
        score += best;
      }
      if (score > 0) candidates.push({ ...s, score: score - s.tokens.size * 0.01 });
    }

    const clauses = this.clauses({ ...state, q: "" });
    const baseFor = (group) => {
      const others = [...clauses].filter(([g]) => g !== group).map(([, bm]) => bm);
      return others.length ? this.live(RoaringBitmap.andMany(others)) : this.all;
    };
    const bases = new Map();
    const values = candidates
      .sort((a, b) => b.score - a.score || b.bitmap.size - a.bitmap.size)
      .slice(0, limit * 4)
      .map((c) => {
        if (!bases.has(c.group)) bases.set(c.group, baseFor(c.group));
        const base = bases.get(c.group);
        return { field: c.field, key: c.key, label: c.label, facetLabel: c.facetLabel, score: c.score,
          count: base.andCardinality(c.bitmap) };
      })
      .filter((v) => v.count > 0)
      .sort((a, b) => b.score - a.score || b.count - a.count)
      .slice(0, limit);

    const sc = this.searchClause(input);
    const filtered = clauses.size ? this.live(RoaringBitmap.andMany([...clauses.values()])) : this.all;
    const text = { query: input.trim(), corrected: sc.corrected, ignored: sc.ignored, count: filtered.andCardinality(sc.bitmap) };
    return { text, values, ms: now() - t0 };
  }

  attachRange(field, buffer) {
    const r = this.ranges.get(field);
    r.column = new Uint32Array(buffer, r.columnOff, this.base);
    r.buckets = r.buckets.map((b) => ({ ...b, bitmap: RoaringBitmap.deserialize(buffer, b.off) }));
    r.loaded = true;
  }

  attachSort(field, buffer) {
    const perm = new Uint32Array(buffer, 0, this.base);
    const rank = new Uint32Array(this.base);
    for (let i = 0; i < perm.length; i++) rank[perm[i]] = i;
    this.sortData.set(field, { perm, rank });
  }

  // ------------------------------------------------------------ filters

  /** Bitmap for one facet group (a parent facet absorbs its child facet). */
  facetClause(facet, terms) {
    const selected = terms[facet.field] ?? [];
    if (facet.child) {
      const child = this.facetByField.get(facet.child);
      const childSel = (terms[facet.child] ?? []).map((k) => child.byKey.get(k)).filter(Boolean);
      // A make with selected models contributes only those models; a make
      // without selected models contributes all of its cars.
      const parents = new Set(selected.filter((k) => facet.byKey.has(k)));
      for (const c of childSel) parents.add(c.parent);
      if (parents.size === 0) return null;
      const parts = [...parents].map((p) => {
        const models = childSel.filter((c) => c.parent === p);
        return models.length ? RoaringBitmap.orMany(models.map((m) => m.bitmap)) : facet.byKey.get(p)?.bitmap;
      });
      return RoaringBitmap.orMany(parts.filter(Boolean));
    }
    const bitmaps = selected.map((k) => facet.byKey.get(k)?.bitmap).filter(Boolean);
    if (bitmaps.length === 0) return null;
    return facet.op === "and" ? RoaringBitmap.andMany(bitmaps) : RoaringBitmap.orMany(bitmaps);
  }

  /** Inclusive [lo, hi]: whole buckets inside the range are used as-is, the
   *  (at most two) buckets straddling an edge are refined with the column. */
  rangeClause(field, lo, hi) {
    const r = this.ranges.get(field);
    if (!r || !r.loaded) throw new Error(`range "${field}" is not loaded`);
    const min = lo ?? 0;
    const max = hi ?? NULL - 1;
    const parts = [];
    for (const b of r.buckets) {
      if (b.max < min || b.min > max) continue;
      if (b.min >= min && b.max <= max) {
        parts.push(b.bitmap);
        continue;
      }
      const ids = [];
      const col = r.column;
      b.bitmap.forEach((id) => {
        const v = col[id];
        if (v >= min && v <= max) ids.push(id);
      });
      if (ids.length) parts.push(RoaringBitmap.fromSorted(ids));
    }
    const values = this.delta?.ranges?.[field];
    if (values) {
      const ids = [];
      values.forEach((v, i) => v !== null && v >= min && v <= max && ids.push(this.base + i));
      if (ids.length) parts.push(RoaringBitmap.fromSorted(ids));
    }
    return RoaringBitmap.orMany(parts);
  }

  clauses(state) {
    const terms = state.terms ?? {};
    const out = new Map(); // group -> bitmap
    for (const facet of this.facets) {
      if (facet.parent) continue;
      const bm = this.facetClause(facet, terms);
      if (bm) out.set(facet.field, bm);
    }
    for (const field of state.flags ?? []) {
      const flag = this.flags.find((f) => f.field === field);
      if (flag) out.set(`flag:${field}`, flag.bitmap);
    }
    for (const [field, [lo, hi]] of Object.entries(state.ranges ?? {})) {
      if (lo === null && hi === null) continue;
      if (this.ranges.has(field)) out.set(`range:${field}`, this.rangeClause(field, lo, hi));
    }
    if (state.q?.trim()) {
      if (!this.search) throw new Error("search index is not loaded");
      const sc = this.searchClause(state.q);
      if (sc) {
        out.set("search", sc.bitmap);
        out.corrected = sc.corrected;
        out.ignored = sc.ignored;
      }
    }
    return out;
  }

  // -------------------------------------------------------------- query

  query(state) {
    const t0 = now();
    const clauses = this.clauses(state);
    const result = clauses.size ? this.live(RoaringBitmap.andMany([...clauses.values()])) : this.all;
    const t1 = now();

    // Facet counts. For an OR facet the count of each value is computed against
    // the result *without* that facet's own filter, so selecting "BMW" still
    // shows how many Audis you would get by adding Audi.
    const without = new Map();
    const baseWithout = (group) => {
      if (!clauses.has(group)) return result;
      if (!without.has(group)) {
        const others = [...clauses].filter(([g]) => g !== group).map(([, bm]) => bm);
        without.set(group, others.length ? this.live(RoaringBitmap.andMany(others)) : this.all);
      }
      return without.get(group);
    };
    const counts = {};
    let ops = 0;
    for (const facet of this.facets) {
      const base = facet.op === "and" ? result : baseWithout(facet.parent ?? facet.field);
      const out = new Uint32Array(facet.values.length);
      if (base === this.all) {
        for (let i = 0; i < out.length; i++) out[i] = facet.values[i].liveCount;
      } else {
        // Only children of selected parents are visible, skip the rest.
        const parents = facet.parent ? new Set(this.visibleParents(state, facet)) : null;
        for (let i = 0; i < out.length; i++) {
          const v = facet.values[i];
          if (parents && !parents.has(v.parent)) continue;
          out[i] = base.andCardinality(v.bitmap);
          ops++;
        }
      }
      counts[facet.field] = out;
    }
    const flagCounts = {};
    for (const flag of this.flags) {
      const base = baseWithout(`flag:${flag.field}`);
      flagCounts[flag.field] = base === this.all ? flag.liveCount : base.andCardinality(flag.bitmap);
      ops++;
    }
    const t2 = now();

    const total = result.size;
    const page = Math.max(0, state.page ?? 0);
    const ids = this.page(result, state.sort, page * this.pageSize, this.pageSize);
    const t3 = now();

    return {
      total,
      ids,
      counts,
      flagCounts,
      corrected: clauses.corrected ?? null,
      ignored: clauses.ignored ?? [],
      stats: { filterMs: t1 - t0, countMs: t2 - t1, sortMs: t3 - t2, totalMs: t3 - t0, clauses: clauses.size, countOps: ops },
    };
  }

  visibleParents(state, childFacet) {
    const terms = state.terms ?? {};
    const child = this.facetByField.get(childFacet.field);
    const parents = new Set(terms[childFacet.parent] ?? []);
    for (const k of terms[childFacet.field] ?? []) {
      const v = child.byKey.get(k);
      if (v) parents.add(v.parent);
    }
    return parents;
  }

  /** Doc ids at [offset, offset + limit) of `result` in the requested order. */
  page(result, sortKey, offset, limit) {
    const total = result.size;
    if (offset >= total) return [];
    const sort = this.sorts.get(sortKey);
    const field = sort?.field ?? null;
    const deltaOrder = this.delta?.sorts?.[field ?? "newest"] ?? null;
    if (!field && !deltaOrder) return result.slice(offset, limit); // base ids are already newest-first

    let perm = null;
    let rank = null;
    if (field) {
      const data = this.sortData.get(field);
      if (!data) throw new Error(`sort "${sortKey}" is not loaded`);
      ({ perm, rank } = data);
    }
    const baseAt = perm ? (i) => perm[i] : (i) => i; // "newest": base order is position order
    const baseRank = rank ? (id) => rank[id] : (id) => id;
    const desc = sort?.dir === "desc";
    const n = this.base;
    const end = Math.min(total, offset + limit);

    // Small result: sort the matching ids by their place in the merged order.
    // Base id → 2·rank+1; delta id inserted before base rank r → 2·r + (k / (m+1)).
    if (total <= this.count / 16) {
      const keyOf = this.deltaKeys(field ?? "newest");
      const ids = result.toArray();
      const keys = new Float64Array(ids.length);
      for (let i = 0; i < ids.length; i++) keys[i] = ids[i] < n ? baseRank(ids[i]) * 2 + 1 : keyOf.get(ids[i]);
      const order = Uint32Array.from(ids.keys()).sort((a, b) => keys[a] - keys[b]);
      const out = [];
      for (let k = offset; k < end; k++) out.push(ids[order[desc ? total - 1 - k : k]]);
      return out;
    }

    // Large result: walk the base order, interleaving delta cars at their ranks.
    const ds = deltaOrder ?? [];
    const out = [];
    let skip = offset;
    const take = (id) => {
      if (!result.has(id)) return false;
      if (skip > 0) {
        skip--;
        return false;
      }
      out.push(id);
      return out.length >= limit;
    };
    if (!desc) {
      let j = 0;
      for (let i = 0; i < n; i++) {
        while (j < ds.length && ds[j][1] <= i) if (take(ds[j++][0])) return out;
        if (take(baseAt(i))) return out;
      }
      while (j < ds.length) if (take(ds[j++][0])) return out;
    } else {
      let j = ds.length - 1;
      for (let i = n - 1; i >= 0; i--) {
        while (j >= 0 && ds[j][1] > i) if (take(ds[j--][0])) return out;
        if (take(baseAt(i))) return out;
      }
      while (j >= 0) if (take(ds[j--][0])) return out;
    }
    return out;
  }

  /** Merge keys of delta positions for one order (see page()). */
  deltaKeys(order) {
    if (!this.deltaKeyCache.has(order)) {
      const ds = this.delta?.sorts?.[order] ?? [];
      const m = ds.length + 1;
      this.deltaKeyCache.set(order, new Map(ds.map(([p, r], k) => [p, r * 2 + k / m])));
    }
    return this.deltaKeyCache.get(order);
  }
}
