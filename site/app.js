// Static Motors — UI. Plain ES modules, no framework, no build step.
//
// Loading strategy:
//   1. Initial listings arrive as HTML. The manifest supplies filter controls.
//   2. index/core.bin (facet bitmaps) downloads in the background.
//   3. range/sort files are fetched only when a range filter or sort needs them.

// Bundled into a single app.<hash>.js by scripts/release.js (one request that can be
// retried as a whole; see the loader in templates/index.liquid).
import { CatalogEngine, mergeDeltaIntoManifest } from "../src/engine.js";
import { PAINT } from "../src/car-art.js";
import { thumbHashToDataURL } from "thumbhash";
import { cardHtml } from "../src/card.js";
import { FORMAT } from "../src/format.js";

// The channel's pages and code live next to app.js; the data and the photos
// are shared by every channel at the site root (<meta name="data-root">).
const siteRoot = new URL("./", import.meta.url);
const dataRoot = new URL(document.querySelector('meta[name="data-root"]')?.content || "./", location.href);
const DATA = new URL("data/", dataRoot).href;
const $ = (id) => document.getElementById(id);
const num = new Intl.NumberFormat("en");
const eur = new Intl.NumberFormat("en", { style: "currency", currency: "EUR", maximumFractionDigits: 0 });
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const grid = $("grid");
const initialListing = {
  cards: [...grid.children],
  title: document.title,
  heading: $("result-title").textContent,
  total: Number(grid.dataset.total),
};
let displayedListing = initialListing;

let manifest;
let engine = null;
let corePromise = null;
/** The core bitmaps (+ tombstones): loaded once, retried after a failure. */
function loadCore() {
  corePromise ??= Promise.all([
    fetchBuffer(manifest.core.file),
    manifest.deleted?.count ? fetchBuffer(manifest.deleted.file) : null, // cars removed since the base was built
  ]).then(([buf, removed]) => {
    engine = new CatalogEngine(manifest, buf, removed, delta);
  }).catch((err) => {
    corePromise = null;
    throw err;
  });
  return corePromise;
}
let state;
let renderToken = 0;
const facetByField = new Map();
const rangeByField = new Map();
const labels = new Map(); // field -> Map(rawValue -> label)
const childrenOf = new Map(); // parent key -> [child value index]
const expanded = new Set();
const optionEls = new Map(); // `${field}\0${key}` -> { row, input, count }
const flagEls = new Map();
const docChunks = new Map();
const resourceLoads = new Map();

// ------------------------------------------------------------------ data

// Every file the manifest points to is immutable, and the publisher keeps the
// last few versions on disk (proofs/tla/Publish.tla). A missing one means this
// page holds a manifest that is no longer current: start over with the new one.
// Transient failures (network errors, 429, 5xx — a CDN or host under load) are
// retried with exponential backoff and jitter.
const ATTEMPTS = 5;
const transient = (status) => status === 429 || status >= 500;
const backoff = (attempt, retryAfter) => new Promise((resolve) =>
  setTimeout(resolve, Math.min(10000, Number(retryAfter) * 1000 || 300 * 3 ** attempt * (0.5 + Math.random()))));

async function fetchOk(path, init, { quiet = false } = {}) {
  for (let attempt = 1; ; attempt++) {
    let res;
    try {
      res = await fetch(DATA + path, init);
    } catch (err) {
      if (attempt >= ATTEMPTS) throw err; // offline, DNS, connection reset…
      await backoff(attempt);
      continue;
    }
    if (res.ok) return res;
    if (res.status === 404 && path !== "manifest.json" && !quiet) startOver(); // a prefetch never reloads the page
    if (!transient(res.status) || attempt >= ATTEMPTS) throw new Error(`${path}: HTTP ${res.status}`);
    await backoff(attempt, res.headers.get("retry-after"));
  }
}

/** Shares one load per key, but forgets failures so the next caller tries again. */
function once(cache, key, load) {
  if (!cache.has(key)) {
    cache.set(key, load().catch((err) => {
      cache.delete(key);
      throw err;
    }));
  }
  return cache.get(key);
}

function startOver() {
  try {
    if (Date.now() - Number(sessionStorage.getItem("startedOver") ?? 0) < 30000) return; // never loop
    sessionStorage.setItem("startedOver", String(Date.now()));
  } catch {
    return;
  }
  location.reload();
}
const fetchJson = async (path, init, opts) => (await fetchOk(path, init, opts)).json();
const fetchBuffer = async (path, init, opts) => (await fetchOk(path, init, opts)).arrayBuffer();

// Fetches records by doc id from fixed-size chunk files, one request per chunk.
function loadChunked({ path, chunkSize }, ids, decode = (row) => row, fetchOpts = {}) {
  const chunks = [...new Set(ids.map((id) => Math.floor(id / chunkSize)))];
  const { priority, quiet } = fetchOpts;
  const load = (c) => fetchJson(`${path}${c}.json`, priority ? { priority } : undefined, { quiet });
  return Promise.all(chunks.map((c) => once(docChunks, `${path}${c}`, () => load(c)))).then((loaded) => {
    const byChunk = new Map(chunks.map((c, i) => [c, loaded[i]]));
    return ids.map((id) => decode(byChunk.get(Math.floor(id / chunkSize))[id % chunkSize]));
  });
}

// Result cards: compact positional rows (only what a card shows). Positions
// past the base index belong to the delta segment, which has its own chunks.
async function loadCards(ids, fetchOpts = {}) {
  if (!manifest.cards) return loadDocs(ids);
  const { fields } = manifest.cards;
  const decode = (row) => Object.fromEntries(fields.map((f, i) => [f, row[i]]));
  const n = manifest.count;
  const baseIds = ids.filter((id) => id < n);
  const deltaIds = ids.filter((id) => id >= n).map((id) => id - n);
  const [fromBase, fromDelta] = await Promise.all([
    loadChunked(manifest.cards, baseIds, decode, fetchOpts),
    deltaIds.length ? loadChunked(manifest.delta.cards, deltaIds, decode, fetchOpts) : [],
  ]);
  const found = new Map([...baseIds.map((id, i) => [id, fromBase[i]]), ...deltaIds.map((d, i) => [d + n, fromDelta[i]])]);
  return ids.map((id) => found.get(id));
}

// Full records: only fetched when a car is opened.
const loadDocs = (ids) => loadChunked(manifest.docs, ids);

function ensureResources(st = state, fetchOpts = {}) {
  const { priority, quiet } = fetchOpts;
  return Promise.all(
    engine.missing(st).map((r) => once(resourceLoads, r.file, () =>
      fetchBuffer(r.file, priority ? { priority } : undefined, { quiet }).then((buf) => engine.attach(r, buf)))),
  );
}

// ------------------------------------------------------------------ prefetch
// A query runs in memory in well under a millisecond; what the visitor waits
// for is the download of the result cards (and, the first time, an index
// part). On intent — pointer down, keyboard focus or a short hover on a filter,
// and the next page once a page is shown — those downloads start early. They
// share the caches of real loads (once), and are skipped on Save-Data or 2G.

const frugal = () => navigator.connection?.saveData || /2g/.test(navigator.connection?.effectiveType ?? "");

async function prefetch(next, { priority = "auto", cards = true } = {}) {
  if (!engine || frugal() || next.q) return;
  try {
    await ensureResources(next, { priority, quiet: true });
    if (!cards) return;
    const { ids } = engine.query(next);
    await loadCards(ids, { priority, quiet: true });
  } catch {
    // not an error: the real load, if it happens, tries again
  }
}

/** The state a click on this filter control would produce (or null). */
function intentOf(target) {
  const input = target.closest?.("input[data-field], input[data-flag]") ?? target.closest?.("label")?.querySelector("input[data-field], input[data-flag]");
  if (input) {
    const next = structuredClone(state);
    applyToggle(next, input, !input.checked);
    next.page = 0;
    return { next, cards: true };
  }
  const select = target.closest?.("select[data-range]");
  if (select && !state.ranges[select.dataset.range]) {
    // the value is not known yet: fetch the range's index part only
    return { next: { ...structuredClone(state), ranges: { ...state.ranges, [select.dataset.range]: [0, null] } }, cards: false };
  }
  return null;
}

function setupPrefetch() {
  const root = $("filter-sections");
  let hover = 0;
  const now = (e) => {
    const intent = intentOf(e.target);
    if (intent) prefetch(intent.next, { cards: intent.cards });
  };
  root.addEventListener("pointerdown", now);
  root.addEventListener("focusin", now);
  root.addEventListener("pointerover", (e) => {
    clearTimeout(hover);
    const intent = intentOf(e.target);
    if (intent) hover = setTimeout(() => prefetch(intent.next, { cards: intent.cards }), 80); // hover intent, not a fly-over
  });
  root.addEventListener("pointerout", () => clearTimeout(hover));
  $("q").addEventListener("focus", () => ensureSearch().catch(() => {}), { once: true });
}

/** After a page is shown: the next one, when the browser is idle, at low priority. */
function prefetchNextPage(total) {
  if ((state.page + 1) * manifest.pageSize >= total) return;
  const next = { ...structuredClone(state), page: state.page + 1 };
  const idle = window.requestIdleCallback ?? ((fn) => setTimeout(fn, 200));
  idle(() => prefetch(next, { priority: "low" }));
}

// Bytes this page fetched, by kind: data (manifest, index parts, cards) and
// photos over the network, and what the browser cache served instead.
// A PerformanceObserver sees every resource as it completes; the performance
// timeline itself keeps only 250 entries, and photos alone would fill it.
const traffic = { data: 0, photos: 0, cached: 0 };
let perfShown = null; // the result the perf line describes, to refresh it as photos arrive
let perfFrame = 0;
function account(entry) {
  const kind = entry.name.startsWith(DATA) ? "data" : entry.initiatorType === "img" ? "photos" : null;
  if (!kind) return;
  if (entry.transferSize > 0) traffic[kind] += entry.transferSize; // network (headers included; a 304 costs only headers)
  else traffic.cached += entry.encodedBodySize; // 0 bytes over the network: the browser cache
  if (perfShown && !perfFrame) perfFrame = requestAnimationFrame(() => {
    perfFrame = 0;
    renderPerf(perfShown);
  });
}
try {
  new PerformanceObserver((list) => list.getEntries().forEach(account)).observe({ type: "resource", buffered: true });
} catch {
  // no PerformanceObserver: the perf line simply leaves the traffic out
}
const size = (bytes) => (bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(2)} MB`);
function trafficLine() {
  if (!traffic.data && !traffic.photos && !traffic.cached) return "";
  const parts = [`downloaded <b>${size(traffic.data)}</b> of data`];
  if (traffic.photos) parts.push(`<b>${size(traffic.photos)}</b> of photos`);
  if (traffic.cached) parts.push(`<b>${size(traffic.cached)}</b> from the browser cache`);
  return ` · ${parts.join(" · ")}`;
}

// ----------------------------------------------------------------- state

function emptyState() {
  return { terms: {}, flags: [], ranges: {}, q: "", sort: "newest", page: 0 };
}

function readUrl() {
  const p = new URLSearchParams(location.search);
  const s = emptyState();
  for (const f of manifest.facets) {
    const v = p.getAll(f.field);
    if (v.length) s.terms[f.field] = v;
  }
  s.flags = p.getAll("flag").filter((f) => manifest.flags.some((x) => x.field === f));
  for (const r of manifest.ranges) {
    const v = p.get(r.field);
    if (!v) continue;
    const [lo, hi] = v.split("-");
    const parse = (x) => (x === "" || x === undefined || Number.isNaN(Number(x)) ? null : Number(x));
    s.ranges[r.field] = [parse(lo), parse(hi)];
  }
  s.q = (p.get("q") ?? "").trim();
  const sort = p.get("sort");
  if (manifest.sorts.some((x) => x.key === sort)) s.sort = sort;
  s.page = Math.max(0, (Number(p.get("page")) || 1) - 1);
  return s;
}

function writeUrl(push) {
  const p = new URLSearchParams();
  for (const [field, values] of Object.entries(state.terms)) {
    for (const v of values) p.append(field, v);
  }
  for (const f of state.flags) p.append("flag", f);
  for (const [field, [lo, hi]] of Object.entries(state.ranges)) {
    if (lo !== null || hi !== null) p.set(field, `${lo ?? ""}-${hi ?? ""}`);
  }
  if (state.q) p.set("q", state.q);
  if (state.sort !== "newest") p.set("sort", state.sort);
  if (state.page > 0) p.set("page", String(state.page + 1));
  const qs = p.toString();
  const path = location.pathname;
  const url = qs ? `${path}?${qs}` : path;
  if (url === location.pathname + location.search) return;
  history[push ? "pushState" : "replaceState"](null, "", url);
}

function activeFilterCount() {
  let n = state.flags.length + (state.q ? 1 : 0);
  for (const v of Object.values(state.terms)) n += v.length;
  for (const [lo, hi] of Object.values(state.ranges)) if (lo !== null || hi !== null) n++;
  return n;
}

// ---------------------------------------------------------------- format

function formatRange(r, v) {
  if (v === null || v === undefined) return "";
  switch (r.format) {
    case "eur": return eur.format(v);
    case "km": return `${num.format(v)} km`;
    case "hp": return `${num.format(v)} hp`;
    default: return String(v);
  }
}
const label = (field, raw) => labels.get(field)?.get(String(raw)) ?? String(raw);

// --------------------------------------------------------------- sidebar

function buildSidebar() {
  const root = $("filter-sections");
  const open = new Set(manifest.open ?? []);
  const html = [];
  for (const item of manifest.layout) {
    const isOpen = open.has(item) ? " open" : "";
    if (item === "flags") {
      const rows = manifest.flags.map((f) => `
        <label class="option" data-flag-row="${esc(f.field)}">
          <input type="checkbox" data-flag="${esc(f.field)}">
          <span class="label">${esc(f.label)}</span><span class="count"></span>
        </label>`).join("");
      html.push(`<details class="section" data-section="flags"${isOpen}><summary>History &amp; extras <span class="badge" hidden></span></summary><div class="section-body">${rows}</div></details>`);
    } else if (item.startsWith("range:")) {
      const r = rangeByField.get(item.slice(6));
      if (!r) continue;
      const opts = (sel) => `<option value="">Any</option>` + r.options.map((o) => `<option value="${o}">${esc(formatRange(r, o))}</option>`).join("");
      html.push(`<details class="section" data-section="${esc(item)}"${isOpen}><summary>${esc(r.label)} <span class="badge" hidden></span></summary>
        <div class="section-body"><div class="range">
          <label>From<select data-range="${esc(r.field)}" data-end="0">${opts()}</select></label>
          <label>To<select data-range="${esc(r.field)}" data-end="1">${opts()}</select></label>
        </div></div></details>`);
    } else {
      const f = facetByField.get(item);
      if (!f) continue;
      html.push(`<details class="section" data-section="${esc(f.field)}"${isOpen}><summary>${esc(f.label)} <span class="badge" hidden></span></summary>
        <div class="section-body" data-options="${esc(f.field)}"></div></details>`);
    }
  }
  root.innerHTML = html.join("");

  for (const f of manifest.facets) {
    if (f.parent) continue;
    const body = root.querySelector(`[data-options="${CSS.escape(f.field)}"]`);
    if (!body) continue;
    body.innerHTML = f.values.map((v) => optionHtml(f, v)).join("") +
      (f.show && f.values.length > f.show ? `<button type="button" class="link-button more" data-more="${esc(f.field)}"></button>` : "");
    for (const v of f.values) registerOption(f, v, body);
  }
  for (const f of manifest.flags) {
    const row = root.querySelector(`[data-flag-row="${CSS.escape(f.field)}"]`);
    flagEls.set(f.field, { row, input: row.querySelector("input"), count: row.querySelector(".count") });
  }

  root.addEventListener("change", onFilterChange);
  root.addEventListener("click", (e) => {
    const more = e.target.closest("[data-more]");
    if (!more) return;
    const field = more.dataset.more;
    expanded.has(field) ? expanded.delete(field) : expanded.add(field);
    syncSidebar(lastCounts);
  });
}

function optionHtml(f, v) {
  const swatch = f.field === "color" ? `<span class="swatch" style="background:${PAINT[v.key] ?? "#888"}"></span>` : "";
  return `<label class="option" data-row="${esc(f.field)}" data-key="${esc(v.key)}">
    <input type="checkbox" data-field="${esc(f.field)}" data-key="${esc(v.key)}">${swatch}
    <span class="label">${esc(v.label)}</span><span class="count"></span></label>` +
    (f.child ? `<div class="children" data-children="${esc(v.key)}" hidden></div>` : "");
}

function registerOption(f, v, scope) {
  const row = scope.querySelector(`[data-row="${CSS.escape(f.field)}"][data-key="${CSS.escape(v.key)}"]`);
  optionEls.set(`${f.field}\0${v.key}`, { row, input: row.querySelector("input"), count: row.querySelector(".count") });
}

let lastCounts = null;
let lastResult = null;

function syncSidebar(result) {
  lastCounts = result;
  const counts = result?.counts;
  const flagCounts = result?.flagCounts;

  for (const f of manifest.facets) {
    if (f.parent) continue;
    const selected = new Set(state.terms[f.field] ?? []);
    const shown = f.show && !expanded.has(f.field) ? f.show : Infinity;
    f.values.forEach((v, i) => {
      const el = optionEls.get(`${f.field}\0${v.key}`);
      if (!el) return;
      const count = counts ? counts[f.field][i] : v.count;
      const checked = selected.has(v.key);
      el.input.checked = checked;
      el.count.textContent = num.format(count);
      const zero = count === 0 && !checked;
      el.row.classList.toggle("zero", zero);
      el.input.disabled = zero;
      el.row.hidden = i >= shown && !checked;
    });
    const more = document.querySelector(`[data-more="${CSS.escape(f.field)}"]`);
    if (more) more.textContent = expanded.has(f.field) ? "Show fewer" : `Show all ${f.values.length}`;
    if (f.child) syncChildren(f, counts);
    setBadge(f.field, selected.size + (f.child ? (state.terms[f.child] ?? []).length : 0));
  }

  for (const f of manifest.flags) {
    const el = flagEls.get(f.field);
    const count = flagCounts ? flagCounts[f.field] : f.count;
    el.input.checked = state.flags.includes(f.field);
    el.count.textContent = num.format(count);
    const zero = count === 0 && !el.input.checked;
    el.row.classList.toggle("zero", zero);
    el.input.disabled = zero;
  }
  setBadge("flags", state.flags.length);

  for (const r of manifest.ranges) {
    const [lo, hi] = state.ranges[r.field] ?? [null, null];
    for (const [end, value] of [[0, lo], [1, hi]]) {
      const sel = document.querySelector(`select[data-range="${CSS.escape(r.field)}"][data-end="${end}"]`);
      if (!sel) continue;
      if (value !== null && ![...sel.options].some((o) => o.value === String(value))) {
        sel.add(new Option(formatRange(r, value), String(value)));
      }
      sel.value = value === null ? "" : String(value);
    }
    setBadge(`range:${r.field}`, lo !== null || hi !== null ? 1 : 0);
  }

  $("clear-all").hidden = activeFilterCount() === 0;
  $("filters-badge").textContent = activeFilterCount() ? `(${activeFilterCount()})` : "";
}

function syncChildren(parentFacet, counts) {
  const child = facetByField.get(parentFacet.child);
  const selectedChildren = new Set(state.terms[child.field] ?? []);
  const visible = new Set(state.terms[parentFacet.field] ?? []);
  for (const k of selectedChildren) visible.add(k.split("|")[0]);
  for (const container of document.querySelectorAll(`[data-children]`)) {
    const parent = container.dataset.children;
    if (!visible.has(parent)) {
      if (!container.hidden) {
        container.hidden = true;
        container.innerHTML = "";
      }
      continue;
    }
    const idx = childrenOf.get(parent) ?? [];
    if (container.hidden || container.childElementCount !== idx.length) {
      container.hidden = false;
      container.innerHTML = idx.map((i) => optionHtml(child, child.values[i])).join("");
      for (const i of idx) registerOption(child, child.values[i], container);
    }
    for (const i of idx) {
      const v = child.values[i];
      const el = optionEls.get(`${child.field}\0${v.key}`);
      const count = counts ? counts[child.field][i] : v.count;
      const checked = selectedChildren.has(v.key);
      el.input.checked = checked;
      el.count.textContent = num.format(count);
      const zero = count === 0 && !checked;
      el.row.classList.toggle("zero", zero);
      el.input.disabled = zero;
    }
  }
}

function setBadge(section, n) {
  const badge = document.querySelector(`[data-section="${CSS.escape(section)}"] .badge`);
  if (!badge) return;
  badge.hidden = n === 0;
  badge.textContent = String(n);
}

/** Applies a facet or flag checkbox to a state (the real one, or a copy for prefetching). */
function applyToggle(st, t, checked) {
  if (t.dataset.field) {
    const { field, key } = t.dataset;
    const list = new Set(st.terms[field] ?? []);
    checked ? list.add(key) : list.delete(key);
    st.terms[field] = [...list];
    const facet = facetByField.get(field);
    if (facet.child && !checked && st.terms[facet.child]) {
      // un-checking a make also drops its models
      st.terms[facet.child] = st.terms[facet.child].filter((k) => !k.startsWith(`${key}|`));
    }
    if (facet.parent && checked) {
      // checking a model keeps its make selected (and visible)
      const parent = key.split("|")[0];
      const p = new Set(st.terms[facet.parent] ?? []);
      p.add(parent);
      st.terms[facet.parent] = [...p];
    }
    for (const [k, v] of Object.entries(st.terms)) if (!v.length) delete st.terms[k];
  } else {
    const set = new Set(st.flags);
    checked ? set.add(t.dataset.flag) : set.delete(t.dataset.flag);
    st.flags = [...set];
  }
}

function onFilterChange(e) {
  const t = e.target;
  if (t.dataset.field || t.dataset.flag) {
    applyToggle(state, t, t.checked);
    if (t.checked) analytics({ type: "filter", facet: t.dataset.field ?? `flag:${t.dataset.flag}`, value: t.dataset.key ?? "yes" });
  } else if (t.dataset.range) {
    const field = t.dataset.range;
    const r = [...(state.ranges[field] ?? [null, null])];
    r[Number(t.dataset.end)] = t.value === "" ? null : Number(t.value);
    if (r[0] !== null && r[1] !== null && r[0] > r[1]) r[Number(t.dataset.end) === 0 ? 1 : 0] = null;
    if (r[0] === null && r[1] === null) delete state.ranges[field];
    else state.ranges[field] = r;
    analytics({ type: "filter", facet: `range:${field}`, value: `${r[0] ?? ""}-${r[1] ?? ""}` });
  } else return;
  state.page = 0;
  update();
}

// ---------------------------------------------------------------- chips

function renderChips() {
  const chips = [];
  if (state.q) {
    const fixed = lastResult?.corrected;
    chips.push({ text: `“${state.q}”${fixed ? ` → ${fixed}` : ""}`, remove: () => { state.q = ""; $("q").value = ""; } });
  }
  const childFields = new Set(manifest.facets.filter((f) => f.parent).map((f) => f.field));
  for (const [field, values] of Object.entries(state.terms)) {
    const f = facetByField.get(field);
    for (const key of values) {
      // a make whose models are selected is implied by the model chips
      if (f.child && (state.terms[f.child] ?? []).some((k) => k.startsWith(`${key}|`))) continue;
      const text = childFields.has(field) ? key.replace("|", " ") : f.values.find((v) => v.key === key)?.label ?? key;
      chips.push({ text, remove: () => removeTerm(field, key) });
    }
  }
  for (const flag of state.flags) {
    chips.push({ text: manifest.flags.find((f) => f.field === flag).label, remove: () => { state.flags = state.flags.filter((x) => x !== flag); } });
  }
  for (const [field, [lo, hi]] of Object.entries(state.ranges)) {
    const r = rangeByField.get(field);
    const text = lo !== null && hi !== null ? `${formatRange(r, lo)} – ${formatRange(r, hi)}`
      : lo !== null ? `from ${formatRange(r, lo)}` : `up to ${formatRange(r, hi)}`;
    chips.push({ text: `${r.label}: ${text}`, remove: () => { delete state.ranges[field]; } });
  }
  const root = $("chips");
  root.innerHTML = chips.map((c, i) => `<button type="button" class="chip" data-chip="${i}">${esc(c.text)}<span aria-hidden="true">×</span></button>`).join("");
  root.onclick = (e) => {
    const btn = e.target.closest("[data-chip]");
    if (!btn) return;
    chips[Number(btn.dataset.chip)].remove();
    state.page = 0;
    update();
  };
}

function removeTerm(field, key) {
  state.terms[field] = (state.terms[field] ?? []).filter((k) => k !== key);
  const f = facetByField.get(field);
  if (f.child) state.terms[f.child] = (state.terms[f.child] ?? []).filter((k) => !k.startsWith(`${key}|`));
  for (const [k, v] of Object.entries(state.terms)) if (!v.length) delete state.terms[k];
}

// ---------------------------------------------------------------- results

function renderSkeleton(n) {
  $("grid").innerHTML = Array.from({ length: n }, () => `
    <li class="card skeleton" aria-hidden="true"><div class="stage"></div>
    <div class="card-body"><div class="bar" style="width:80%"></div><div class="bar" style="width:40%;height:18px"></div><div class="bar" style="width:65%"></div></div></li>`).join("");
}

// On a link to results the pre-rendered listing is hidden until JS takes over
// (index.liquid): drop it, or show it again if it is what this page displays.
function takeOverGrid({ keep }) {
  if (!grid.hasAttribute("data-prerendered")) return;
  if (!keep) grid.replaceChildren();
  grid.removeAttribute("data-prerendered");
}

async function renderGrid(ids, token) {
  takeOverGrid({ keep: false });
  displayedListing = null;
  $("empty").hidden = ids.length > 0;
  if (!ids.length) {
    $("grid").innerHTML = "";
    return;
  }
  const slow = setTimeout(() => token === renderToken && renderSkeleton(ids.length), 80);
  const cars = await loadCards(ids);
  clearTimeout(slow);
  if (token !== renderToken) return;
  $("grid").innerHTML = cars.map((c, i) => cardHtml(c, ids[i], { image: manifest.image, label, root: siteRoot.href, dataRoot: dataRoot.href, thumbHashToDataURL, link: manifest.pages !== false })).join("");
  analytics({ type: "list_view", list: "results", ids: cars.map((c) => String(c.id)) });
}

function renderPager(total) {
  const pages = Math.ceil(total / manifest.pageSize);
  const nav = $("pager");
  if (pages <= 1) {
    nav.innerHTML = "";
    return;
  }
  const p = state.page;
  const items = new Set([0, pages - 1, p - 1, p, p + 1].filter((x) => x >= 0 && x < pages));
  if (p <= 2) [1, 2, 3].forEach((x) => x < pages && items.add(x));
  if (p >= pages - 3) [pages - 2, pages - 3, pages - 4].forEach((x) => x >= 0 && items.add(x));
  const sorted = [...items].sort((a, b) => a - b);
  const html = [`<button type="button" data-page="${p - 1}" ${p === 0 ? "disabled" : ""} aria-label="Previous page">‹</button>`];
  sorted.forEach((x, i) => {
    if (i && x - sorted[i - 1] > 1) html.push(`<span class="gap">…</span>`);
    html.push(`<button type="button" data-page="${x}" ${x === p ? 'aria-current="page"' : ""}>${num.format(x + 1)}</button>`);
  });
  html.push(`<button type="button" data-page="${p + 1}" ${p >= pages - 1 ? "disabled" : ""} aria-label="Next page">›</button>`);
  nav.innerHTML = html.join("");
}

function renderPerf(result) {
  perfShown = result;
  const el = $("perf");
  const dl = trafficLine();
  if (!result.stats) {
    el.innerHTML = `The bitmap index is loading in the background${dl}`;
    return;
  }
  const s = result.stats;
  const ms = (x) => `<b>${x < 1 ? x.toFixed(2) : x.toFixed(1)} ms</b>`;
  el.innerHTML = `Filtered ${num.format(liveCount())} → ${num.format(result.total)} in ${ms(s.filterMs)}` +
    ` · facet counts ${ms(s.countMs)} (${num.format(s.countOps)} intersections)` +
    ` · sort &amp; page ${ms(s.sortMs)}${dl}`;
}

function renderTitle(total, listing) {
  const name = manifest.itemName ?? { one: "item", other: "items" };
  $("result-title").textContent = `${num.format(total)} ${total === 1 ? name.one : name.other}`;
  if (listing) {
    $("result-title").textContent = listing.heading;
    document.title = listing.title;
    return;
  }
  document.title = activeFilterCount()
    ? `${num.format(total)} ${name.other} — Static Motors`
    : "Static Motors — used cars, zero servers";
}

// ---------------------------------------------------------------- search

let suggestItems = [];
let activeSuggestion = -1;
let suggestTimer = 0;

async function ensureSearch() {
  if (!manifest.search) return false;
  await loadCore();
  if (!engine.search) {
    const r = engine.searchResource();
    await once(resourceLoads, r.file, () => fetchBuffer(r.file).then((buf) => engine.attach(r, buf)));
  }
  return true;
}

function highlight(label, input) {
  // bold the parts of the label that start with a typed word
  const words = input.toLowerCase().split(/\s+/).filter(Boolean);
  return esc(label).replace(/[\p{L}\p{N}]+/gu, (w) => {
    const plain = w.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
    const hit = words.find((q) => plain.startsWith(q));
    return hit ? `<mark>${w.slice(0, hit.length)}</mark>${w.slice(hit.length)}` : w;
  });
}

async function refreshSuggestions() {
  const input = $("q").value;
  if (!input.trim()) return closeSuggestions();
  if (!(await ensureSearch()) || $("q").value !== input) return;
  const { text, values } = engine.suggest(state, input);
  suggestItems = [];
  const html = [];
  if (text) {
    suggestItems.push({ kind: "text", q: text.corrected ?? text.query });
    const unknown = text.ignored?.length ? `No listing mentions ${quoteList(text.ignored)}` : "";
    const label = text.corrected
      ? `Search “${esc(text.corrected)}”<small>${unknown || `Did you mean this? You typed “${esc(text.query)}”`}</small>`
      : `Search “${esc(text.query)}”${unknown ? `<small>${unknown}</small>` : ""}`;
    html.push(`<li role="option" id="sg-0" class="s-text" data-i="0"><span class="s-icon">⌕</span>
      <span class="s-label">${label}</span><span class="s-count">${num.format(text.count)}</span></li>`);
  }
  if (values.length) html.push(`<li class="s-head" role="presentation">Add a filter</li>`);
  for (const v of values) {
    const i = suggestItems.length;
    suggestItems.push({ kind: "facet", ...v });
    html.push(`<li role="option" id="sg-${i}" data-i="${i}"><span class="s-icon">＋</span>
      <span class="s-label">${highlight(v.label, input)}</span><span class="s-kind">${esc(v.facetLabel)}</span>
      <span class="s-count">${num.format(v.count)}</span></li>`);
  }
  // Prefer a facet suggestion when the text is a typo or an exact name ("vw" → Volkswagen).
  activeSuggestion = values.length && (text?.corrected || values[0].score > 3 * input.trim().split(/\s+/).length - 1) ? 1 : 0;
  const list = $("suggest");
  list.innerHTML = html.join("");
  list.hidden = false;
  $("q").setAttribute("aria-expanded", "true");
  markActive();
}

function markActive() {
  for (const li of $("suggest").querySelectorAll("[data-i]")) {
    li.setAttribute("aria-selected", String(Number(li.dataset.i) === activeSuggestion));
  }
  $("q").setAttribute("aria-activedescendant", activeSuggestion >= 0 ? `sg-${activeSuggestion}` : "");
  $(`sg-${activeSuggestion}`)?.scrollIntoView({ block: "nearest" });
}

function closeSuggestions() {
  $("suggest").hidden = true;
  $("q").setAttribute("aria-expanded", "false");
  suggestItems = [];
  activeSuggestion = -1;
}

function applySuggestion(item) {
  if (!item) return;
  if (item.kind === "text") {
    state.q = item.q.trim();
  } else {
    // a facet suggestion becomes a regular filter and clears the text box
    const set = new Set(state.terms[item.field] ?? []);
    set.add(item.key);
    state.terms[item.field] = [...set];
    const facet = facetByField.get(item.field);
    if (facet.parent) {
      const parents = new Set(state.terms[facet.parent] ?? []);
      parents.add(item.key.split("|")[0]);
      state.terms[facet.parent] = [...parents];
    }
    state.q = "";
  }
  $("q").value = state.q;
  closeSuggestions();
  $("q").blur();
  state.page = 0;
  update();
}

function setupSearch() {
  const q = $("q");
  q.value = state.q;
  q.addEventListener("focus", () => {
    ensureSearch();
    if (q.value.trim()) refreshSuggestions();
  });
  q.addEventListener("input", () => {
    clearTimeout(suggestTimer);
    suggestTimer = setTimeout(refreshSuggestions, 60);
  });
  q.addEventListener("keydown", (e) => {
    const open = !$("suggest").hidden && suggestItems.length;
    if (e.key === "ArrowDown" && open) {
      e.preventDefault();
      activeSuggestion = (activeSuggestion + 1) % suggestItems.length;
      markActive();
    } else if (e.key === "ArrowUp" && open) {
      e.preventDefault();
      activeSuggestion = (activeSuggestion - 1 + suggestItems.length) % suggestItems.length;
      markActive();
    } else if (e.key === "Escape") {
      closeSuggestions();
    }
  });
  $("search").addEventListener("submit", async (e) => {
    e.preventDefault();
    clearTimeout(suggestTimer);
    if (!q.value.trim()) {
      state.q = "";
      closeSuggestions();
      state.page = 0;
      update();
      return;
    }
    if (!suggestItems.length) await refreshSuggestions();
    applySuggestion(suggestItems[Math.max(0, activeSuggestion)]);
  });
  // search inputs fire "search" when cleared with the ✕ button
  q.addEventListener("search", () => {
    if (!q.value && state.q) {
      state.q = "";
      state.page = 0;
      update();
    }
  });
  $("suggest").addEventListener("mousedown", (e) => {
    const li = e.target.closest("[data-i]");
    if (!li) return;
    e.preventDefault(); // keep focus in the input
    applySuggestion(suggestItems[Number(li.dataset.i)]);
  });
  q.addEventListener("blur", () => setTimeout(closeSuggestions, 100));
}

// --------------------------------------------------------------- update

const quoteList = (words) => words.map((w) => `“${esc(w)}”`).join(", ");

// ------------------------------------------------------------- analytics
// The site-analytics SDK (when the page includes it) records what this app
// reports through "sa:track" events; without the SDK they go nowhere.
const sdkTag = document.getElementById("sa-sdk");
const analytics = (detail) => document.dispatchEvent(new CustomEvent("sa:track", { detail }));
let lastSearch = "";

// ---------------------------------------------------------------- for you
// An island over the static page. The analytics server returns a few weighted
// interests — this visitor's, or what everyone looked at today — and the cars
// are chosen and ranked here, with the bitmaps already in the browser.
let forYouAt = 0;
const forYouLabel = ({ facet, value }) => {
  const raw = facet === "model" ? value.split("|")[1] : value;
  const name = labels.get(facet)?.get(raw) ?? raw;
  return facet === "model" ? `${value.split("|")[0]} ${name}` : name;
};

/** The SDK loads asynchronously: wait for it (or give up) before asking for a profile. */
const sdkReady = () => window.sa ? Promise.resolve() : new Promise((resolve) => {
  sdkTag.addEventListener("load", resolve, { once: true });
  sdkTag.addEventListener("error", resolve, { once: true });
  setTimeout(resolve, 3000);
});

async function renderForYou({ force = false } = {}) {
  const box = $("for-you");
  if (!box || !sdkTag) return;
  await sdkReady();
  if (activeFilterCount() > 0 || state.q || state.page > 0) {
    box.hidden = true;
    return;
  }
  if (!force && Date.now() - forYouAt < 30000) return;
  forYouAt = Date.now();
  try {
    const url = new URL("profile", sdkTag.src); // …/v1/profile, next to the SDK
    url.search = new URLSearchParams({ site: sdkTag.dataset.site, key: sdkTag.dataset.key, visitor: window.sa?.visitor ?? "" });
    const res = await fetch(url, { mode: "cors" });
    if (!res.ok) throw new Error(`profile: HTTP ${res.status}`);
    const profile = await res.json();
    if (!profile.interests?.length) throw new Error("no interests yet");
    await loadCore();
    const top = profile.interests[0].score || 1;
    const scores = new Float64Array(engine.count);
    for (const interest of profile.interests) {
      const value = engine.facetByField.get(interest.facet)?.byKey.get(interest.value);
      if (value) engine.live(value.bitmap).forEach((pos) => (scores[pos] += interest.score / top));
    }
    const candidates = [];
    for (let pos = 0; pos < scores.length; pos++) if (scores[pos] > 0) candidates.push(pos);
    candidates.sort((a, b) => scores[b] - scores[a] || a - b); // ties: newest first
    const shortlist = candidates.slice(0, 40);
    const cars = await loadCards(shortlist);
    const seen = new Set(window.sa?.seen ?? []); // what this browser opened (kept by the SDK, not the server)
    const [lo, hi] = profile.price ?? [];
    const inBudget = (price) => lo !== undefined && price >= lo * 0.8 && price <= hi * 1.2;
    const picks = cars
      .map((car, i) => ({ car, pos: shortlist[i], score: scores[shortlist[i]] + (inBudget(car.price_eur) ? 0.5 : 0) }))
      .filter((x) => !seen.has(String(x.car.id)))
      .sort((a, b) => b.score - a.score || a.pos - b.pos)
      .slice(0, 4);
    if (!picks.length) throw new Error("nothing new to show");
    $("for-you-grid").innerHTML = picks.map(({ car, pos }) => cardHtml(car, pos, { image: manifest.image, label, root: siteRoot.href, dataRoot: dataRoot.href, thumbHashToDataURL, link: manifest.pages !== false })).join("");
    $("for-you-why").textContent = profile.kind === "personal"
      ? `Because you looked at ${[...new Set(profile.interests.slice(0, 3).map(forYouLabel))].join(", ")}`
      : "Popular with visitors today";
    box.hidden = false;
    analytics({ type: "list_view", list: "for_you", ids: picks.map((x) => String(x.car.id)) });
  } catch {
    box.hidden = true; // no server, no consent decision yet, or nothing to say: the page works without it
  }
}
document.addEventListener("sa:consent", () => renderForYou({ force: true }));

/** Says which search words matched no listing and were left out (or emptied the search). */
function renderSearchNote(result) {
  if (state.q && state.q !== lastSearch) {
    lastSearch = state.q;
    analytics({ type: "search", query: state.q, results: result.total, ignored: result.ignored ?? [] });
  }
  const note = $("search-note");
  if (!note) return;
  const ignored = state.q ? result.ignored ?? [] : [];
  note.hidden = ignored.length === 0;
  if (!ignored.length) return;
  note.innerHTML = result.corrected
    ? `No listing mentions ${quoteList(ignored)}, so ${ignored.length === 1 ? "it was" : "they were"} left out: showing results for “${esc(result.corrected)}”.`
    : `No listing mentions ${quoteList(ignored)}.`;
}

function renderResultDetails(result, listing) {
  lastResult = result;
  renderChips();
  renderSearchNote(result);
  syncSidebar(result);
  renderTitle(result.total, listing);
  renderPager(result.total);
  renderPerf(result);
}

/** Renders the current state; if a file could not be loaded, says so and offers a retry. */
async function update(options) {
  try {
    await render(options);
  } catch (err) {
    console.error(err);
    perfShown = null; // another message owns the line now
    $("perf").innerHTML = `Could not load part of the catalog (${esc(err.message ?? String(err))}). <button type="button" class="retry" id="retry">Try again</button>`;
    $("retry").addEventListener("click", () => update({ push: false }), { once: true });
  }
}

async function render({ push = true } = {}) {
  const token = ++renderToken;
  writeUrl(push);
  renderChips();

  const unfiltered = activeFilterCount() === 0 && state.sort === "newest";
  const listing = unfiltered && state.page === 0 ? initialListing : null;
  let result;
  if (!engine && listing) {
    result = { total: listing.total, counts: null, flagCounts: null, stats: null };
  } else if (!engine && unfiltered && !manifest.deleted?.count && !manifest.delta?.count) {
    // Doc ids are ordered newest-first, so this page needs no index at all.
    const start = state.page * manifest.pageSize;
    const ids = [];
    for (let i = start; i < Math.min(manifest.count, start + manifest.pageSize); i++) ids.push(i);
    result = { total: liveCount(), ids, counts: null, flagCounts: null, stats: null };
  } else {
    if (!engine) {
      perfShown = null; // another message owns the line now
      $("perf").textContent = "Loading the bitmap index…";
      await loadCore();
    }
    if (engine.missing(state).length) {
      perfShown = null; // another message owns the line now
      $("perf").textContent = "Loading index for this filter…";
      await ensureResources();
    }
    if (token !== renderToken) return;
    result = engine.query(state);
  }
  renderResultDetails(result, listing);
  if (listing) {
    if (displayedListing !== listing) grid.replaceChildren(...listing.cards);
    takeOverGrid({ keep: true });
    displayedListing = listing;
    $("empty").hidden = listing.cards.length > 0;
  } else {
    await renderGrid(result.ids, token);
  }
  if (token !== renderToken) return;
  if (listing && !engine) {
    await loadCore();
    if (token === renderToken) renderResultDetails(engine.query(state), listing);
  } else {
    renderPerf(result);
  }
  if (engine && token === renderToken) prefetchNextPage(result.total);
  if (token === renderToken) renderForYou();
}

// --------------------------------------------------------------- dialogs

function openHow() {
  const kb = (n) => `${num.format(Math.round(n / 1024))} KB`;
  const rows = [
    ["manifest.json (labels, counts, offsets)", "always", null],
    [`${manifest.core.file} (${num.format(manifest.facets.reduce((s, f) => s + f.values.length, 0) + manifest.flags.length)} bitmaps)`, "in background", manifest.core.bytes],
    ...manifest.ranges.map((r) => [`${r.file} (column + ${r.buckets.length} bucket bitmaps)`, "on first use", r.bytes]),
    ...[...new Map(manifest.sorts.filter((s) => s.file).map((s) => [s.file, s])).values()].map((s) => [`${s.file} (permutation)`, "on first use", s.bytes]),
    ...(manifest.cards ? [[`cards/*.json (${num.format(manifest.cards.chunks)} files of ${manifest.cards.chunkSize})`, "for interactive results", null]] : []),
    ...(manifest.image ? [[`${manifest.image.path} (one photo per car)`, "lazily, when visible", null]] : []),
    ...(manifest.pages !== false ? [[`car/<id>.html (${num.format(manifest.count)} static pages)`, "when a car is opened", null]] : []),
  ];
  $("how-body").innerHTML = `<div class="how">
    <h2 id="how-title">How this works</h2>
    <p>This site has no backend. It is a folder of static files built once from ${num.format(liveCount())} listings.
    Every filter, facet count and sort you see is computed in your browser with <strong>Roaring bitmaps</strong>.</p>
    <ol>
      <li>At build time every car gets an integer id. For each filter value (e.g. <code>fuel = diesel</code>) we store the set of ids as a compressed Roaring bitmap.</li>
      <li>A query is set algebra: <strong>OR</strong> inside a filter (BMW or Audi), <strong>AND</strong> across filters (… and diesel and automatic).</li>
      <li>Facet counts are intersection sizes: “how many results would <code>Audi</code> add?” is <code>|filters-without-make ∩ Audi|</code>.</li>
      <li>Numeric ranges use pre-built buckets; only the two edge buckets are checked value by value.</li>
      <li>Sorting walks a pre-computed permutation of ids and keeps the ones in the result set.</li>
      <li>The home page ships with cards in the HTML. Other result pages load compact JSON cards. Interactive cards use blurred ThumbHash previews while photos load.</li>
      ${manifest.pages !== false ? "<li>Every car also has its own static HTML page with structured data, so search engines can index all listings.</li>" : ""}
    </ol>
    <table><thead><tr><th>File</th><th>Loaded</th><th>Size (raw)</th></tr></thead><tbody>
      ${rows.map(([f, when, b]) => `<tr><td><code>${esc(f)}</code></td><td>${when}</td><td>${b ? kb(b) : "—"}</td></tr>`).join("")}
    </tbody></table>
    <p>Data is synthetic. Built ${esc(new Date(manifest.builtAt).toUTCString())}.</p>
  </div>`;
  $("how").showModal();
}

// ------------------------------------------------------------------ boot

// Positions in the index minus cars removed since the last full build.
const liveCount = () => manifest.count + (manifest.delta?.count ?? 0) - (manifest.deleted?.count ?? 0);
let delta = null; // segment with cars added or changed since the base index

async function boot() {
  manifest = await (await fetchOk("manifest.json", { cache: "no-cache" })).json(); // revalidated: it is the only mutable file
  if ((manifest.format ?? 1) !== FORMAT) {
    // data newer (or older) than this code: never read it; reload for the matching HTML and code
    startOver();
    throw new Error(`data format ${manifest.format}, this page understands ${FORMAT}: reload the page`);
  }
  if (manifest.delta?.count) {
    delta = await fetchJson(manifest.delta.file);
    mergeDeltaIntoManifest(manifest, delta); // new facet values (e.g. a new make) appear in the sidebar
  }
  for (const f of manifest.facets) {
    facetByField.set(f.field, f);
    labels.set(f.field, new Map(f.values.map((v) => [f.parent ? v.key.split("|")[1] : v.key, v.label])));
    if (f.parent) f.values.forEach((v, i) => (childrenOf.get(v.parent) ?? childrenOf.set(v.parent, []).get(v.parent)).push(i));
  }
  for (const r of manifest.ranges) rangeByField.set(r.field, r);
  $("total-count").textContent = num.format(liveCount());

  $("sort").innerHTML = manifest.sorts.map((s) => `<option value="${esc(s.key)}">${esc(s.label)}</option>`).join("");
  $("sort").addEventListener("change", (e) => {
    state.sort = e.target.value;
    state.page = 0;
    update();
  });
  $("pager").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-page]");
    if (!btn || btn.disabled) return;
    state.page = Number(btn.dataset.page);
    update();
    document.querySelector(".results").scrollIntoView({ behavior: "smooth", block: "start" });
  });
  $("clear-all").addEventListener("click", () => {
    state = { ...emptyState(), sort: state.sort };
    $("q").value = "";
    update();
  });
  $("how-open").addEventListener("click", openHow);
  const drawer = $("filters");
  $("filters-open").addEventListener("click", () => drawer.classList.add("open"));
  $("filters-close").addEventListener("click", () => drawer.classList.remove("open"));
  $("filters-done").addEventListener("click", () => drawer.classList.remove("open"));
  for (const d of [$("how")]) {
    d.addEventListener("click", (e) => e.target === d && d.close()); // click on backdrop
  }

  state = readUrl();
  buildSidebar();
  $("sort").value = state.sort;
  setupSearch();
  setupPrefetch();
  loadCore().catch(() => {}); // in the background; a failure surfaces (and is retried) on first use
  window.addEventListener("popstate", () => {
    state = readUrl();
    $("sort").value = state.sort;
    $("q").value = state.q;
    update({ push: false });
  });
  await update({ push: false });
}

boot().catch((err) => {
  console.error(err);
  if (!displayedListing) {
    $("result-title").textContent = "Could not load the catalog";
  }
  perfShown = null; // another message owns the line now
  $("perf").textContent = String(err);
});
