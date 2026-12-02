// Control panel UI: vanilla JS over the admin API.

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const num = new Intl.NumberFormat("en");
const eur = new Intl.NumberFormat("en", { style: "currency", currency: "EUR", maximumFractionDigits: 0 });
// the public site (SITE_URL on the server); the local preview until the panel says otherwise
let SITE = "http://localhost:4173/";
let PAGES = true; // a build with --pages none has no car/<id>.html
api("config").then((c) => {
  SITE = c.siteUrl.replace(/\/?$/, "/");
  PAGES = c.pages;
  $("site-link").href = SITE;
  if (current === "vehicles") loadCars();
}).catch(() => {});

async function api(path, options = {}) {
  const res = await fetch(`/api/${path}`, {
    ...options,
    headers: { "content-type": "application/json" },
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const body = await res.json();
  if (!res.ok) throw Object.assign(new Error(body.error ?? res.statusText), { body });
  return body;
}

function ago(ms) {
  const s = Math.round((Date.now() - ms) / 1000);
  if (s < 5) return "just now";
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return new Date(ms).toLocaleDateString("en");
}
const dur = (ms) => (ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`);
const kb = (b) => `${(b / 1024).toFixed(1)} KB`;

let toastTimer;
function toast(text) {
  const t = $("toast");
  t.textContent = text;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), 4000);
}

// ------------------------------------------------------------------ tabs

// Each view has its own address (#vehicles, #jobs, #deps, #deps/<car id>), so
// the browser's back and forward buttons and links work.
let current = "vehicles";
function show(tab, { car = null, push = true } = {}) {
  if (!document.getElementById(`tab-${tab}`)) tab = "vehicles";
  current = tab;
  for (const b of document.querySelectorAll("[data-tab]")) b.setAttribute("aria-selected", String(b.dataset.tab === tab));
  for (const s of document.querySelectorAll(".tab")) s.hidden = s.id !== `tab-${tab}`;
  const hash = tab === "deps" && car ? `#deps/${car}` : `#${tab}`;
  if (push && location.hash !== hash) history.pushState(null, "", hash);
  if (tab === "vehicles") loadCars();
  if (tab === "jobs") loadJobs();
  if (tab === "deps") {
    loadOverview();
    if (car) {
      $("deps-id").value = car;
      loadTree(car);
    }
  }
}
function route() {
  const [tab, car] = location.hash.slice(1).split("/");
  show(tab || "vehicles", { car: Number(car) || null, push: false });
}
window.addEventListener("popstate", route);
document.querySelector(".tabs").addEventListener("click", (e) => {
  const b = e.target.closest("[data-tab]");
  if (b) show(b.dataset.tab);
});

// -------------------------------------------------------------- vehicles

let carPage = 0;
let carTimer;
async function loadCars() {
  const q = $("car-q").value.trim();
  const status = $("car-status").value;
  const { total, rows, limit } = await api(`cars?q=${encodeURIComponent(q)}&status=${status}&page=${carPage}`);
  $("cars").innerHTML = rows.map((r) => `<tr>
    <td class="mono">${r.id}</td>
    <td>${esc(r.title)}</td>
    <td class="num">${eur.format(r.price_eur)}</td>
    <td class="num">${r.mileage_km == null ? "—" : num.format(r.mileage_km)}</td>
    <td>${esc(r.first_registration ?? "")}</td>
    <td>${r.status === "sold" ? '<span class="badge sold">sold</span>' : "available"}</td>
    <td class="muted">${ago(r.updated_at)}</td>
    <td class="actions">
      <button class="small" data-edit="${r.id}">Edit</button>
      <button class="small" data-deps="${r.id}">Deps</button>
      ${PAGES ? `<a href="${SITE}car/${r.id}.html" target="_blank" rel="noopener">Page ↗</a>` : ""}
    </td></tr>`).join("") || `<tr><td colspan="8" class="muted">No vehicles found.</td></tr>`;
  const from = total ? carPage * limit + 1 : 0;
  $("range").textContent = `${num.format(from)}–${num.format(Math.min(total, (carPage + 1) * limit))} of ${num.format(total)}`;
  $("prev").disabled = carPage === 0;
  $("next").disabled = (carPage + 1) * limit >= total;
}
$("car-q").addEventListener("input", () => {
  clearTimeout(carTimer);
  carTimer = setTimeout(() => {
    carPage = 0;
    loadCars();
  }, 200);
});
$("car-status").addEventListener("change", () => {
  carPage = 0;
  loadCars();
});
$("prev").addEventListener("click", () => {
  carPage--;
  loadCars();
});
$("next").addEventListener("click", () => {
  carPage++;
  loadCars();
});
$("cars").addEventListener("click", (e) => {
  const edit = e.target.closest("[data-edit]");
  if (edit) openEditor(Number(edit.dataset.edit));
  const deps = e.target.closest("[data-deps]");
  if (deps) show("deps", { car: Number(deps.dataset.deps) });
});

// ---------------------------------------------------------------- editor

let formSpec;
let editingId = null;

function fieldHtml({ field, type, label, options }, value) {
  const name = `name="${field}"`;
  if (type === "bool") return `<label class="check"><input type="checkbox" ${name} ${value ? "checked" : ""}> ${esc(label)}</label>`;
  if (type === "multi") {
    const set = new Set(value ?? []);
    return `<div class="multi">${options.map((o) => `<label class="check"><input type="checkbox" data-multi="${field}" value="${esc(o.value)}" ${set.has(o.value) ? "checked" : ""}> ${esc(o.label)}</label>`).join("")}</div>`;
  }
  if (type === "select" || type === "status") {
    const v = value ?? "";
    return `<label>${esc(label)}<select ${name}>${options.map((o) => `<option value="${esc(o.value)}" ${String(o.value) === String(v) ? "selected" : ""}>${esc(o.label)}</option>`).join("")}</select></label>`;
  }
  if (type === "list") {
    return `<label>${esc(label)}<input ${name} list="dl-${field}" value="${esc(value)}"><datalist id="dl-${field}">${options.map((o) => `<option value="${esc(o.value)}">`).join("")}</datalist></label>`;
  }
  const inputType = { number: "number", date: "date", month: "month" }[type] ?? "text";
  const wide = field === "title" ? " wide" : "";
  return `<label class="${wide}">${esc(label)}<input type="${inputType}" ${name} value="${esc(value)}" ${type === "number" ? 'step="any"' : ""}></label>`;
}

async function openEditor(id) {
  formSpec ??= (await api("form")).groups;
  editingId = id;
  let car = { features: [], condition: "used", seller_type: "dealer", country: "DE", fuel: "petrol", transmission: "manual",
    drivetrain: "fwd", body_type: "hatchback", color: "black", interior: "cloth", price_rating: "fair", doors: 5, seats: 5,
    gears: 6, previous_owners: 1, accident_free: true, metallic: false, first_registration: new Date().toISOString().slice(0, 7) };
  let pending = [];
  if (id !== null) ({ car, pending } = await api(`cars/${id}`));
  $("editor-title").textContent = id === null ? "New vehicle" : `Edit vehicle ${id}`;
  $("delete-car").hidden = id === null;
  $("editor-errors").hidden = true;
  $("editor-pending").hidden = !pending.length;
  $("editor-pending").innerHTML = pending.map((p) =>
    `Pending in job #${p.id} (${p.status}): ${p.op} · ${p.fields.map((f) => `<span class="chip">${esc(f)}</span>`).join(" ")} · ${p.events} event(s)`).join("<br>");
  $("editor-fields").innerHTML = formSpec.map(({ group, fields }) =>
    `<fieldset><legend>${esc(group)}</legend>${fields.map((f) => fieldHtml(f, car[f.field])).join("")}</fieldset>`).join("");
  $("editor").showModal();
}

function readForm() {
  const out = {};
  for (const { fields } of formSpec) {
    for (const { field, type } of fields) {
      if (type === "multi") {
        out[field] = [...document.querySelectorAll(`[data-multi="${field}"]:checked`)].map((i) => i.value);
        continue;
      }
      const el = $("car-form").elements[field];
      if (!el) continue;
      out[field] = type === "bool" ? el.checked : el.value;
    }
  }
  return out;
}

$("car-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  try {
    const body = readForm();
    if (editingId === null) {
      const { id, jobId } = await api("cars", { method: "POST", body });
      toast(`Vehicle ${id} created · queued in job #${jobId}`);
    } else {
      const { changed, jobId } = await api(`cars/${editingId}`, { method: "PUT", body });
      toast(changed.length ? `Saved ${changed.join(", ")} · queued in job #${jobId}` : "No changes");
    }
    $("editor").close();
    loadCars();
    refreshBadge();
  } catch (err) {
    $("editor-errors").hidden = false;
    $("editor-errors").textContent = (err.body?.errors ?? [err.message]).join(" · ");
  }
});
$("delete-car").addEventListener("click", async () => {
  if (!confirm(`Delete vehicle ${editingId}? Its page will be removed from the site.`)) return;
  const { jobId } = await api(`cars/${editingId}`, { method: "DELETE" });
  toast(`Vehicle ${editingId} deleted · queued in job #${jobId}`);
  $("editor").close();
  loadCars();
});
for (const b of document.querySelectorAll("[data-close]")) b.addEventListener("click", () => $("editor").close());
$("new-car").addEventListener("click", () => openEditor(null));

// ------------------------------------------------------------------ jobs

const open = new Set();
let jobsData;

// ------------------------------------------------------------- channels

const short = (sha) => (sha ? sha.slice(0, 7) : "no commit");
async function loadChannels() {
  const { channels, promotion, pending } = await api("channels");
  const busy = pending.length > 0;
  const card = (ch) => `<div class="channel">
      <div class="channel-head"><strong>${esc(ch.name)}</strong> <span class="muted mono">/${esc(ch.prefix)}</span>
        ${ch.noindex ? '<span class="chip">noindex</span>' : ""}
        ${ch.url ? `<a href="${esc(ch.url)}" target="_blank" rel="noopener">open ↗</a>` : ""}</div>
      <div class="mono">release ${esc(ch.release.id)}</div>
      <div class="muted">${esc(short(ch.release.sha))}${ch.release.dirty ? " + uncommitted changes" : ""} · data format ${ch.release.format} · ${esc(new Date(ch.release.created).toLocaleString("en"))}</div>
    </div>`;
  const changes = promotion.ok
    ? `<span>Approving changes ${promotion.templates.length ? promotion.templates.map((t) => `<span class="chip mono">${esc(t)}</span>`).join(" ") : "code and styles"} in production.</span>`
    : `<span class="muted">${esc(promotion.reason)}</span>`;
  const hasBeta = channels.some((ch) => ch.name === "beta");
  $("channels").innerHTML = `<div class="channel-cards">${channels.map(card).join('<span class="arrow" aria-hidden="true">←</span>')}</div>
    ${!hasBeta ? '<div class="channel-actions"><span class="muted">Production follows the working tree. Add a beta channel to channels.json to validate template changes before they reach production.</span></div>' : `<div class="channel-actions">${changes}<span class="spacer"></span>
      ${busy ? `<span class="muted">${pending.map((p) => `${p.kind} #${p.id} ${p.status}`).join(", ")}…</span>` : ""}
      <button data-channel="beta" ${busy ? "disabled" : ""}>Publish working tree to beta</button>
      <button class="primary" data-channel="promote" ${busy || !promotion.ok ? "disabled" : ""}>Approve beta → production</button></div>`}`;
}
$("channels").addEventListener("click", async (e) => {
  const b = e.target.closest("[data-channel]");
  if (!b) return;
  try {
    const { id } = await api(`channels/${b.dataset.channel}`, { method: "POST" });
    toast(`${b.dataset.channel === "beta" ? "Publish to beta" : "Promotion"} queued as job #${id}`);
  } catch (err) {
    toast(err.message);
  }
  loadJobs();
});

function jobResult(j) {
  const s = j.summary;
  if (j.status === "failed") return `<span class="muted">${esc((j.error ?? "").split("\n")[0])}</span>`;
  if (!s) return "";
  if (j.kind === "beta" || j.kind === "promote") return `${esc(s.channel)} → release ${esc(s.to)} · ${num.format(s.written)} page(s) written, ${num.format(s.unchanged)} identical`;
  if (j.kind === "full_build") return `${num.format(s.cars)} cars rebuilt`;
  if (j.kind === "merge" || j.kind === "compact") return `${num.format(s.foldedDelta)} delta car(s) + ${num.format(s.purgedTombstones)} tombstone(s) folded · ${kb(s.indexBytesGzip)} index`;
  const pages = s.written.length;
  return `${pages} file${pages === 1 ? "" : "s"} written · ${s.unchanged ?? 0} identical · ${kb(s.bytesGzip)}`;
}

function jobChanges(j) {
  if (j.kind === "full_build") return "everything";
  if (j.kind === "merge" || j.kind === "compact") return "index segments";
  if (j.kind === "beta" || j.kind === "promote") {
    const s = j.summary;
    if (!s) return j.kind === "beta" ? "working tree" : "beta's release";
    return s.assetsChanged ? "code / styles (every page)" : `${s.templates.length} template(s): ${esc(s.templates.join(", ") || "none")}`;
  }
  const s = j.summary;
  const base = `${num.format(j.events)} event${j.events === 1 ? "" : "s"} · ${num.format(j.cars)} car${j.cars === 1 ? "" : "s"}`;
  if (!s) return base;
  return `${base} → ${num.format(s.effectiveChanges)} effective`;
}

function jobTime(j) {
  if (j.status === "waiting") {
    if (j.force) return "next";
    return `publishes in ${Math.ceil(j.eta / 1000)}s`;
  }
  if (j.status === "running") return `running ${dur(Date.now() - j.started_at)}`;
  return j.started_at ? dur(j.finished_at - j.started_at) : "";
}

function jobDetail(j, items) {
  const s = j.summary ?? {};
  const t = s.timings ?? {};
  const list = (xs) => (xs?.length ? xs.map((x) => `<span class="chip">${esc(x)}</span>`).join(" ") : '<span class="muted">none</span>');
  const left = `<h4>Outbox (${items.length} car${items.length === 1 ? "" : "s"}, coalesced)</h4>
    <div class="items"><table class="grid"><thead><tr><th>Car</th><th>Op</th><th>Fields touched</th><th class="num">Events</th></tr></thead><tbody>
    ${items.map((i) => `<tr><td class="mono">${i.car_id}</td><td>${i.op}</td><td>${list(i.fields)}</td><td class="num">${i.events}</td></tr>`).join("") || '<tr><td colspan="4" class="muted">—</td></tr>'}
    </tbody></table></div>`;
  let right;
  if (j.kind === "full_build") right = `<h4>Build log</h4><pre class="mono">${esc((s.log ?? []).join("\n"))}</pre>`;
  else if ((j.kind === "merge" || j.kind === "compact") && j.status === "finished") right = `<h4>Merge</h4><dl class="kv">
      <dt>Cars in the new base</dt><dd>${num.format(s.cars)}</dd><dt>Delta cars folded</dt><dd>${s.foldedDelta}</dd>
      <dt>Tombstones purged</dt><dd>${s.purgedTombstones}</dd><dt>Files rewritten</dt><dd>${num.format(s.files)}</dd>
      <dt>Index published</dt><dd>${kb(s.indexBytesGzip)} gzip</dd></dl>`;
  else if ((j.kind === "beta" || j.kind === "promote") && j.status === "finished") right = `<h4>${j.kind === "beta" ? "Published to beta" : "Approved for production"}</h4><dl class="kv">
      <dt>Release</dt><dd class="mono">${esc(s.from)} → ${esc(s.to)} (${esc(short(s.sha))}${s.dirty ? " + uncommitted changes" : ""})</dd>
      <dt>Changed</dt><dd>${s.assetsChanged ? "code / styles: every page" : (s.templates.map((t) => `<span class="chip">${esc(t)}</span>`).join(" ") || "nothing")}</dd>
      <dt>Pages re-rendered</dt><dd>${num.format(s.rendered)} → ${num.format(s.written)} written, ${num.format(s.unchanged)} identical</dd>
      <dt>Time</dt><dd>${dur(s.ms)}</dd></dl>`;
  else if (j.status === "finished") {
    right = `<h4>What happened</h4><dl class="kv">
      <dt>Touched → effective</dt><dd>${s.touchedPairs} (car, field) pairs → ${s.effectiveChanges} effective · ${s.vanishedPairs} vanished</dd>
      <dt>New / removed</dt><dd>${s.created.length} / ${s.deleted.length}</dd>
      <dt>Photos rendered</dt><dd>${s.photos}</dd>
      <dt>Pages that read a change</dt><dd>${s.candidates}</dd>
      <dt>Written</dt><dd>${list(s.written.slice(0, 30))}${s.written.length > 30 ? ` +${s.written.length - 30}` : ""}</dd>
      <dt>Identical (skipped)</dt><dd>${s.unchanged}</dd>
      <dt>Delta segment</dt><dd>${s.delta ? `${num.format(s.delta.cars)} car(s) · ${num.format(s.delta.tombstones)} tombstone(s) · ${kb(s.delta.bytesGzip)}` : "unchanged"}</dd>
      <dt>Published</dt><dd>${kb(s.bytesGzip)} gzip</dd>

      <dt>Timings</dt><dd>coalesce ${dur(t.coalesce)} · photos ${dur(t.photos)} · pages ${dur(t.pages)} · index ${dur(t.index ?? t.listings ?? 0)}</dd>
    </dl>`;
  } else if (j.status === "failed") right = `<h4>Error</h4><pre class="mono">${esc(j.error)}</pre>`;
  else right = `<h4>Waiting</h4><p class="muted">Collecting changes. It runs ${QUIET / 1000}s after the last change, or at most ${MAXWAIT / 1000}s after the first one.</p>
    <button class="small primary" data-run="${j.id}">Run now</button>`;
  return `<div class="detail-grid"><div>${left}</div><div>${right}</div></div>`;
}

let QUIET = 3000;
let MAXWAIT = 20000;
async function loadJobs() {
  jobsData = await api("jobs");
  if (current === "jobs") loadChannels().catch(() => {});
  QUIET = jobsData.quietMs;
  MAXWAIT = jobsData.maxWaitMs;
  updateChrome(jobsData);
  if (current !== "jobs") return;
  const { counts } = jobsData;
  $("job-counts").innerHTML = ["waiting", "running", "finished", "failed"]
    .map((st) => `<span class="badge ${st}">${st} ${counts[st] ?? 0}</span>`).join("");
  const c = jobsData.control;
  $("debounce").textContent = `debounce: ${(QUIET / 1000).toFixed(1)}s quiet · ${(MAXWAIT / 1000).toFixed(0)}s max wait`
    + (c ? ` · traffic ${c.rate} events/s (${c.busy ? "busy" : "calm"}) · gain ×${c.gain}` : "");
  const details = new Map();
  await Promise.all([...open].map(async (id) => {
    if (jobsData.jobs.some((j) => j.id === id)) details.set(id, await api(`jobs/${id}`));
  }));
  $("jobs").innerHTML = jobsData.jobs.map((j) => {
    const main = `<tr class="job" data-job="${j.id}">
      <td class="mono">#${j.id}</td>
      <td>${{ full_build: "full build", compact: "merge", merge: "merge", beta: "publish beta", promote: "approve" }[j.kind] ?? "update"}${j.note ? ` <span class="muted">(${esc(j.note)})</span>` : ""}</td>
      <td><span class="badge ${j.status}">${j.status}</span></td>
      <td class="muted">${ago(j.created_at)}</td>
      <td>${jobChanges(j)}</td>
      <td>${jobResult(j)}</td>
      <td class="muted">${jobTime(j)}</td>
      <td class="actions">${j.status === "waiting" && !j.force ? `<button class="small" data-run="${j.id}">Run now</button>` : ""}</td>
    </tr>`;
    const d = details.get(j.id);
    return d ? main + `<tr class="detail"><td colspan="8">${jobDetail(d.job, d.items)}</td></tr>` : main;
  }).join("") || `<tr><td colspan="8" class="muted">No jobs yet. Edit a vehicle to queue one.</td></tr>`;
}
$("jobs").addEventListener("click", async (e) => {
  const run = e.target.closest("[data-run]");
  if (run) {
    e.stopPropagation();
    await api(`jobs/${run.dataset.run}/run`, { method: "POST" });
    return loadJobs();
  }
  const row = e.target.closest("[data-job]");
  if (!row) return;
  const id = Number(row.dataset.job);
  open.has(id) ? open.delete(id) : open.add(id);
  loadJobs();
});
for (const b of document.querySelectorAll("[data-action]")) {
  b.addEventListener("click", async () => {
    const kind = b.dataset.action;
    const { id } = await api(`jobs/${kind}`, { method: "POST" });
    toast(`${kind === "merge" ? "Merge" : "Full rebuild"} queued as job #${id}`);
    show("jobs");
  });
}

function updateChrome({ counts, staleSince, segments }) {
  $("holes").hidden = !(segments?.deltaCars || segments?.tombstones);
  $("seg-base").textContent = num.format(segments?.base ?? 0);
  $("seg-delta").textContent = num.format(segments?.deltaCars ?? 0);
  $("seg-tomb").textContent = num.format(segments?.tombstones ?? 0);
  // the automatic merge counts distinct cars in the delta (editing one car ten times counts once)
  if (segments?.mergeAt) {
    $("seg-auto").textContent = `Merged automatically when the delta reaches ${num.format(segments.mergeAt)} cars (${num.format(segments.deltaCars ?? 0)} / ${num.format(segments.mergeAt)} now), at the next calm moment; at ${num.format(segments.mergeCeiling)} cars it merges right away, even during a burst.`;
  }
  const pending = (counts.waiting ?? 0) + (counts.running ?? 0);
  $("pending-count").hidden = pending === 0;
  $("pending-count").textContent = pending;
  $("stale").hidden = !staleSince;
  $("stale-job").textContent = staleSince ? `#${staleSince}` : "";
}
const refreshBadge = () => api("jobs").then(updateChrome);
setInterval(() => (current === "jobs" ? loadJobs() : refreshBadge()), 1000);

// ---------------------------------------------------------- dependencies

async function loadOverview() {
  const o = await api("deps/overview");
  const max = o.fields[0]?.outputs ?? 1;
  $("deps-overview").innerHTML = `
    <p class="muted">${num.format(o.outputs)} outputs · ${num.format(o.entities)} entities recorded while rendering</p>
    <h3 class="kind">Templates → outputs that used them</h3>
    <ul class="tree">${o.templates.map((t) => `<li><details open><summary><span class="root">${esc(t.root)}</span><span class="count">${num.format(t.outputs)} outputs</span></summary>
      <ul>${t.files.filter((f) => f.file !== t.root).map((f) => `<li><span class="leaf">${esc(f.file)}<span class="count">${num.format(f.outputs)}</span></span></li>`).join("")}</ul></details></li>`).join("")}</ul>
    <h3 class="kind" style="margin-top:16px">Fields → outputs that read them</h3>
    ${o.fields.map((f) => `<div class="field-row"><span class="mono">${esc(f.key)}</span><div class="bar" style="width:${Math.max(2, (f.outputs / max) * 100)}%"></div><span class="muted">${num.format(f.outputs)}</span></div>`).join("")}`;
}

let treeData;
async function loadTree(id) {
  const t = await api(`deps/car/${id}`);
  treeData = t;
  const chips = (xs, hot) => xs.map((x) => `<span class="chip${hot?.has(x) ? " hot" : ""}">${esc(x)}</span>`).join(" ");
  const cardFields = new Set(t.listing?.cardFields ?? []);
  $("deps-tree").innerHTML = `
    <ul class="tree"><li><details open><summary><span class="kind">entity</span><span class="root mono">car:${t.id}</span> ${esc(t.title ?? "(deleted)")}</summary>
      <ul>
        <li><details open><summary><span class="kind">pages</span>that read this car<span class="count">${t.outputs.length}</span></summary><ul>
          ${t.outputs.map((o) => `<li><details ${o.path.startsWith("car/") ? "open" : ""}><summary><a href="${SITE}${o.path}" target="_blank" rel="noopener" class="mono">${esc(o.path)}</a><span class="count">hash ${esc(o.hash)}</span></summary><ul>
            <li><details><summary>fields read from this car<span class="count">${o.fields.length}</span></summary><div class="leaf chips">${chips(o.fields)}</div></details></li>
            <li><details><summary>other data read<span class="count">${o.otherEntityCount}</span></summary><div class="leaf chips">${chips(o.otherEntities)}${o.otherEntityCount > o.otherEntities.length ? ` <span class="muted">+${o.otherEntityCount - o.otherEntities.length}</span>` : ""}</div></details></li>
            <li><details><summary>templates<span class="count">${o.templates.length}</span></summary><div class="leaf chips">${chips(o.templates)}</div></details></li>
          </ul></details></li>`).join("") || '<li class="leaf muted">no page yet (created after the last build)</li>'}
        </ul></details></li>
        <li><details open><summary><span class="kind">listing</span>files addressed by position</summary><ul>
          ${t.inDelta ? '<li class="leaf">in the <b>delta segment</b> (its base position, if any, is a tombstone)</li>' : ""}
          ${t.listing && !t.inDelta ? `<li class="leaf">position <b>${num.format(t.listing.position)}</b>${t.listing.onHomePage ? " · on the home page" : ""}</li>
          <li class="leaf"><span class="mono">${esc(t.listing.cards)}</span> <span class="muted">← card fields:</span> ${chips(t.listing.cardFields)}</li>
          <li class="leaf"><span class="mono">${esc(t.listing.docs)}</span> <span class="muted">← full record</span></li>` : ""}
        </ul></details></li>
        <li><details open><summary><span class="kind">index</span>bitmap parts fed by its fields<span class="count">${t.indexParts.length}</span></summary><ul>
          ${t.indexParts.map((p) => `<li class="leaf"><span class="mono">${esc(p.part)}</span> <span class="muted">←</span> ${chips(p.fields, cardFields)}</li>`).join("")}
        </ul></details></li>
        ${t.pending.length ? `<li><details open><summary><span class="kind">queue</span>pending changes</summary><ul>${t.pending.map((p) => `<li class="leaf">job #${p.id} (${p.status}) · ${p.op} · ${chips(p.fields)}</li>`).join("")}</ul></details></li>` : ""}
      </ul></details></li></ul>
    <div class="simulate">
      <h3 class="kind">What if these fields change?</h3>
      <div class="chips">${(t.outputs.find((o) => o.path.startsWith("car/"))?.fields ?? []).concat(["seller_name"]).filter((v, i, a) => a.indexOf(v) === i)
        .map((f) => `<label><input type="checkbox" value="${esc(f)}"> ${esc(f)}</label>`).join("")}</div>
      <button class="small" id="simulate">Simulate</button>
      <div class="sim-result" id="sim-result"></div>
    </div>`;
}
$("deps-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const id = Number($("deps-id").value);
  if (id) show("deps", { car: id });
});
$("deps-tree").addEventListener("click", async (e) => {
  if (e.target.id !== "simulate") return;
  const fields = [...$("deps-tree").querySelectorAll(".simulate input:checked")].map((i) => i.value);
  const r = await api("deps/simulate", { method: "POST", body: { id: treeData.id, fields } });
  $("sim-result").innerHTML = `<b>${r.pageCount}</b> page${r.pageCount === 1 ? "" : "s"} to re-render ${r.pages.map((p) => `<span class="chip">${esc(p)}</span>`).join(" ")}
    <br><span class="muted">index parts:</span> ${r.indexParts.map((p) => `<span class="chip">${esc(p)}</span>`).join(" ") || '<span class="muted">none</span>'}`;
});

// ------------------------------------------------------------------ boot

route();
