// Control panel for the static catalog (no login — local POC).
//
//   npm run admin   →  panel http://localhost:4310   ·   site http://localhost:4173
//
// Vehicles are edited in SQLite; every change lands in a waiting publish job,
// and the worker turns jobs into surgical updates of the static site.

import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { extname, join } from "node:path";
import { openDb, recordChange, row, getMeta } from "./db.js";
import { Publisher } from "./worker.js";
import { siteSync } from "./sync.js";
import { formSpec, coerce } from "./fields.js";
import { partsFor } from "../src/impact.js";
import { templateClosure } from "../src/render.js";
import { serveStatic } from "../scripts/serve.js";

const PORT = Number(process.env.ADMIN_PORT ?? 4310);
const SITE_PORT = Number(process.env.SITE_PORT ?? 4173);
const OUT = process.env.OUT_DIR ?? "dist";
const STATE = process.env.STATE_DIR ?? "state";
const schema = JSON.parse(readFileSync("schema/cars.json", "utf8"));
if (process.env.IMAGE_DIR) schema.image.dir = process.env.IMAGE_DIR;
// the public build renders 320 px photos (IMAGE_WIDTH, and PHOTO_ARGS for new ones: "--width 320 --quality 70 --grain 22")
if (process.env.IMAGE_WIDTH) schema.image.width = Number(process.env.IMAGE_WIDTH);
const db = openDb(join(STATE, "admin.db"), "data/cars.jsonl");
const publisher = new Publisher({
  db, schema, out: OUT, stateDir: STATE, siteUrl: process.env.SITE_URL ?? `http://localhost:${SITE_PORT}`, sync: siteSync(OUT),
  quietMs: Number(process.env.QUIET_MS ?? 3000), maxWaitMs: Number(process.env.MAX_WAIT_MS ?? 20000),
  control: process.env.ADAPTIVE === "0" ? { ratio: 1 } : {}, autoMerge: process.env.AUTO_MERGE !== "0",
}).start();
const form = () => formSpec(publisher.manifest);

// --------------------------------------------------------------- helpers

const json = (res, status, body) => {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
};
const readBody = (req) => new Promise((resolve, reject) => {
  let data = "";
  req.on("data", (c) => (data += c));
  req.on("end", () => {
    try {
      resolve(data ? JSON.parse(data) : {});
    } catch (e) {
      reject(e);
    }
  });
});
const getCar = (id) => {
  const r = db.prepare("SELECT data FROM cars WHERE id = ?").get(id);
  return r ? JSON.parse(r.data) : null;
};
const saveCar = (car) => {
  db.prepare(`INSERT INTO cars (id, title, make, model, price_eur, status, listed_at, data, updated_at)
    VALUES (@id, @title, @make, @model, @price_eur, @status, @listed_at, @data, @updated_at)
    ON CONFLICT(id) DO UPDATE SET title = excluded.title, make = excluded.make, model = excluded.model,
      price_eur = excluded.price_eur, status = excluded.status, listed_at = excluded.listed_at,
      data = excluded.data, updated_at = excluded.updated_at`).run(row(car));
};
const pendingFor = (id) => db.prepare(`SELECT j.id, j.status, i.op, i.fields, i.events FROM job_items i JOIN jobs j ON j.id = i.job_id
  WHERE i.car_id = ? AND j.status IN ('waiting', 'running') ORDER BY j.id`).all(id)
  .map((p) => ({ ...p, fields: JSON.parse(p.fields) }));

// --------------------------------------------------------------- routes

const routes = [];
const route = (method, pattern, handler) => routes.push({ method, pattern, handler });

route("GET", /^\/api\/config$/, () => ({ siteUrl: publisher.siteUrl, pages: publisher.manifest.pages !== false }));
route("GET", /^\/api\/form$/, () => ({ groups: form() }));

route("GET", /^\/api\/cars$/, (req, url) => {
  const q = (url.searchParams.get("q") ?? "").trim();
  const status = url.searchParams.get("status") ?? "";
  const page = Math.max(0, Number(url.searchParams.get("page") ?? 0));
  const limit = 50;
  const where = [];
  const params = {};
  if (q) {
    if (/^\d+$/.test(q)) where.push("id = @id"), (params.id = Number(q));
    else where.push("title LIKE @q"), (params.q = `%${q}%`);
  }
  if (status === "sold") where.push("status = 'sold'");
  if (status === "available") where.push("status IS NULL");
  const w = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const total = db.prepare(`SELECT COUNT(*) AS n FROM cars ${w}`).get(params).n;
  const rows = db.prepare(`SELECT id, title, price_eur, status, listed_at, updated_at,
      json_extract(data, '$.mileage_km') AS mileage_km, json_extract(data, '$.first_registration') AS first_registration
    FROM cars ${w} ORDER BY updated_at DESC, id DESC LIMIT ${limit} OFFSET ${page * limit}`).all(params);
  return { total, page, limit, rows };
});

route("GET", /^\/api\/cars\/(\d+)$/, (req, url, [id]) => {
  const car = getCar(Number(id));
  return car ? { car, pending: pendingFor(Number(id)) } : [404, { error: "not found" }];
});

route("POST", /^\/api\/cars$/, async (req) => {
  const input = await readBody(req);
  const id = (db.prepare("SELECT MAX(id) AS m FROM cars").get().m ?? 1000000) + 1;
  const base = { id, features: [], listed_at: new Date().toISOString().slice(0, 10) };
  const { car, errors } = coerce(form(), input, base);
  if (errors.length) return [400, { errors }];
  car.id = id;
  saveCar(car);
  const jobId = recordChange(db, { carId: id, op: "create", fields: Object.keys(car), before: {} });
  return [201, { id, jobId }];
});

route("PUT", /^\/api\/cars\/(\d+)$/, async (req, url, [idText]) => {
  const id = Number(idText);
  const current = getCar(id);
  if (!current) return [404, { error: "not found" }];
  const { car, errors } = coerce(form(), await readBody(req), current);
  if (errors.length) return [400, { errors }];
  car.id = id;
  const keys = new Set([...Object.keys(current), ...Object.keys(car)]);
  const changed = [...keys].filter((k) => JSON.stringify(current[k] ?? null) !== JSON.stringify(car[k] ?? null));
  if (!changed.length) return { changed, jobId: null };
  saveCar(car);
  const before = Object.fromEntries(changed.map((k) => [k, current[k] ?? null]));
  const jobId = recordChange(db, { carId: id, op: "update", fields: changed, before });
  return { changed, jobId };
});

route("DELETE", /^\/api\/cars\/(\d+)$/, (req, url, [idText]) => {
  const id = Number(idText);
  if (!getCar(id)) return [404, { error: "not found" }];
  db.prepare("DELETE FROM cars WHERE id = ?").run(id);
  const jobId = recordChange(db, { carId: id, op: "delete", fields: [], before: {} });
  return { jobId };
});

// ------------------------------------------------------------------ jobs

route("GET", /^\/api\/jobs$/, () => {
  const now = Date.now();
  const jobs = db.prepare(`SELECT j.*, (SELECT COUNT(*) FROM job_items i WHERE i.job_id = j.id) AS cars FROM jobs j
    ORDER BY CASE j.status WHEN 'running' THEN 0 WHEN 'waiting' THEN 1 ELSE 2 END, j.id DESC LIMIT 200`).all()
    .map((j) => ({ ...j, summary: j.summary ? JSON.parse(j.summary) : null, eta: publisher.eta(j, now) }));
  const counts = Object.fromEntries(db.prepare("SELECT status, COUNT(*) AS n FROM jobs GROUP BY status").all().map((r) => [r.status, r.n]));
  return {
    jobs, counts, now, staleSince: getMeta(db, "index_stale_since"), quietMs: publisher.quietMs, maxWaitMs: publisher.maxWaitMs,
    control: publisher.control.state(),
    segments: {
      deltaCars: publisher.manifest.delta?.count ?? 0, tombstones: publisher.manifest.deleted?.count ?? 0, base: publisher.manifest.count,
      mergeAt: publisher.autoMerge ? publisher.control.mergeAt : null, mergeCeiling: publisher.control.mergeCeiling,
    },
  };
});

route("GET", /^\/api\/jobs\/(\d+)$/, (req, url, [id]) => {
  const job = db.prepare("SELECT * FROM jobs WHERE id = ?").get(Number(id));
  if (!job) return [404, { error: "not found" }];
  const items = db.prepare("SELECT * FROM job_items WHERE job_id = ? ORDER BY car_id LIMIT 500").all(job.id)
    .map((i) => ({ ...i, fields: JSON.parse(i.fields), before: JSON.parse(i.before) }));
  return { job: { ...job, summary: job.summary ? JSON.parse(job.summary) : null, eta: publisher.eta(job) }, items };
});

route("POST", /^\/api\/jobs\/(\d+)\/run$/, (req, url, [id]) => {
  db.prepare("UPDATE jobs SET force = 1 WHERE id = ? AND status = 'waiting'").run(Number(id));
  return { ok: true };
});

// ------------------------------------------------------------- channels

route("GET", /^\/api\/channels$/, () => {
  const site = `http://localhost:${SITE_PORT}/`;
  return {
    channels: publisher.channels.map((ch) => ({
      name: ch.name, prefix: ch.prefix, url: SITE_PORT ? site + ch.prefix : null, noindex: Boolean(ch.noindex), ref: ch.ref,
      release: { id: ch.release.id, sha: ch.release.sha, dirty: ch.release.dirty, format: ch.release.format, created: ch.release.created, assets: ch.release.assets },
    })),
    promotion: publisher.promotion(),
    pending: db.prepare("SELECT id, kind, status FROM jobs WHERE kind IN ('beta', 'promote') AND status IN ('waiting', 'running')").all(),
  };
});

route("POST", /^\/api\/channels\/(beta|promote)$/, (req, url, [kind]) => {
  if (kind === "promote" && !publisher.promotion().ok) return [409, { error: publisher.promotion().reason }];
  const now = Date.now();
  const id = db.prepare("INSERT INTO jobs (kind, status, created_at, last_event_at, force) VALUES (?, 'waiting', ?, ?, 1)").run(kind, now, now).lastInsertRowid;
  return [201, { id: Number(id) }];
});

route("POST", /^\/api\/jobs\/(full-build|merge|compact)$/, (req, url, [kind]) => {
  const now = Date.now();
  const id = db.prepare("INSERT INTO jobs (kind, status, created_at, last_event_at) VALUES (?, 'waiting', ?, ?)")
    .run(kind === "full-build" ? "full_build" : "merge", now, now).lastInsertRowid;
  return [201, { id: Number(id) }];
});

// ---------------------------------------------------------- dependencies

route("GET", /^\/api\/deps\/overview$/, () => {
  const { deps } = publisher;
  const count = (map, key) => deps.bitmap(map, key).size;
  const roots = [...new Set(deps.outputs.map((o) => o.template))];
  return {
    outputs: deps.outputs.length,
    entities: deps.entities.size,
    templates: roots.map((root) => ({
      root: `${root}.liquid`,
      outputs: count(deps.templates, `${root}.liquid`),
      files: [...templateClosure(publisher.channel("production")?.release.templatesDir ?? "templates", root)].map((file) => ({ file, outputs: count(deps.templates, file) })),
    })),
    fields: [...deps.fields.keys()].map((key) => ({ key, outputs: count(deps.fields, key) })).sort((a, b) => b.outputs - a.outputs),
  };
});

route("GET", /^\/api\/deps\/car\/(\d+)$/, (req, url, [idText]) => {
  const id = Number(idText);
  const { deps, manifest, position } = publisher;
  const car = getCar(id);
  const readers = deps.bitmap(deps.entities, `car:${id}`).toArray();
  const outputs = [...readers].map((outputId) => {
    const o = deps.outputs[outputId];
    const reads = deps.readsOf(outputId);
    const own = reads.fields.filter((f) => f.startsWith("car."));
    return {
      id: outputId, path: o.path, hash: o.hash, template: `${o.template}.liquid`,
      fields: own.map((f) => f.slice(4)),
      otherEntities: reads.entities.filter((e) => e !== `car:${id}`).slice(0, 40),
      otherEntityCount: reads.entities.length - 1,
      templates: reads.templates,
    };
  });
  const pos = position.get(id);
  const fields = car ? Object.keys(car) : [];
  const parts = new Map();
  for (const f of fields) for (const p of partsFor(schema, f)) parts.set(p, [...(parts.get(p) ?? []), f]);
  return {
    id, exists: !!car, title: car?.title ?? null,
    outputs,
    listing: pos === undefined ? null : {
      position: pos,
      onHomePage: pos < manifest.pageSize,
      cards: manifest.cards ? `data/${manifest.cards.path}${Math.floor(pos / manifest.cards.chunkSize)}.json` : null,
      docs: `data/${manifest.docs.path}${Math.floor(pos / manifest.docs.chunkSize)}.json`,
      cardFields: manifest.cards?.fields ?? [],
    },
    indexParts: [...parts].map(([part, from]) => ({ part, fields: from })),
    inDelta: !!db.prepare("SELECT 1 FROM delta WHERE id = ?").get(id),
    pending: pendingFor(id),
  };
});

route("POST", /^\/api\/deps\/simulate$/, async (req) => {
  const { id, fields } = await readBody(req);
  const { deps } = publisher;
  const affected = deps.affected([{ entity: `car:${id}`, fields }]);
  return {
    pages: Array.from(affected.toArray().slice(0, 50), (o) => deps.outputs[o].path),
    pageCount: affected.size,
    indexParts: [...new Set(fields.flatMap((f) => partsFor(schema, f)))],
  };
});

// ---------------------------------------------------------------- server

const STATIC = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8" };

createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  try {
    if (url.pathname.startsWith("/api/")) {
      for (const r of routes) {
        const m = r.method === req.method && url.pathname.match(r.pattern);
        if (!m) continue;
        const result = await r.handler(req, url, m.slice(1));
        const [status, body] = Array.isArray(result) ? result : [200, result];
        return json(res, status, body);
      }
      return json(res, 404, { error: "no such endpoint" });
    }
    const file = url.pathname === "/" ? "index.html" : url.pathname.slice(1).replace(/\.\./g, "");
    const body = await readFile(join("admin/public", file));
    res.writeHead(200, { "content-type": STATIC[extname(file)] ?? "application/octet-stream", "cache-control": "no-cache" });
    res.end(body);
  } catch (err) {
    if (err.code === "ENOENT") return json(res, 404, { error: "not found" });
    console.error(err);
    json(res, 500, { error: String(err.message ?? err) });
  }
}).listen(PORT, () => console.log(`Control panel at http://localhost:${PORT}`));

if (SITE_PORT) serveStatic(OUT, SITE_PORT);
