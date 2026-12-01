// SQLite is the source of truth; the static site is a view of it.
//
//   cars       one row per vehicle (full record as JSON + a few columns for listing/search)
//   jobs       publish jobs: kind update | full_build, status waiting → running → finished | failed
//   job_items  the outbox of a job: one row per car, coalesced (fields touched, values before, events)

import Database from "better-sqlite3";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";

export function openDb(file, seedJsonl) {
  mkdirSync(dirname(file), { recursive: true });
  const db = new Database(file);
  db.pragma("journal_mode = WAL");
  db.exec(`
    CREATE TABLE IF NOT EXISTS cars (
      id INTEGER PRIMARY KEY,
      title TEXT NOT NULL,
      make TEXT, model TEXT, price_eur INTEGER, status TEXT, listed_at TEXT,
      data TEXT NOT NULL,
      updated_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS cars_listed ON cars(listed_at DESC, id DESC);
    CREATE TABLE IF NOT EXISTS jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL,
      status TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      last_event_at INTEGER NOT NULL,
      started_at INTEGER, finished_at INTEGER,
      events INTEGER NOT NULL DEFAULT 0,
      force INTEGER NOT NULL DEFAULT 0,
      summary TEXT, error TEXT,
      note TEXT,                     -- why it was queued (e.g. "auto: calm")
      max_wait_ms INTEGER            -- deadline fixed when the job opened (may shrink, never grow)
    );
    CREATE TABLE IF NOT EXISTS job_items (
      job_id INTEGER NOT NULL,
      car_id INTEGER NOT NULL,
      op TEXT NOT NULL,              -- update | create | delete
      fields TEXT NOT NULL,          -- JSON array of fields touched
      before TEXT NOT NULL,          -- JSON object: value of each field when first touched in this job
      events INTEGER NOT NULL,
      PRIMARY KEY (job_id, car_id)
    );
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
    -- cars that live in the delta segment (added or changed since the base index)
    CREATE TABLE IF NOT EXISTS delta (id INTEGER PRIMARY KEY);
  `);

  for (const [col, type] of [["note", "TEXT"], ["max_wait_ms", "INTEGER"]]) {
    if (!db.prepare("SELECT 1 FROM pragma_table_info('jobs') WHERE name = ?").get(col)) db.exec(`ALTER TABLE jobs ADD COLUMN ${col} ${type}`);
  }

  // A crash mid-job leaves it "running": put it back in the queue.
  db.prepare("UPDATE jobs SET status = 'waiting', started_at = NULL WHERE status = 'running'").run();

  if (db.prepare("SELECT COUNT(*) AS n FROM cars").get().n === 0 && seedJsonl && existsSync(seedJsonl)) {
    const insert = db.prepare(`INSERT INTO cars (id, title, make, model, price_eur, status, listed_at, data, updated_at)
      VALUES (@id, @title, @make, @model, @price_eur, @status, @listed_at, @data, @updated_at)`);
    const lines = readFileSync(seedJsonl, "utf8").trim().split("\n");
    const now = Date.now();
    db.transaction(() => {
      for (const line of lines) {
        const car = JSON.parse(line);
        delete car.thumb;
        insert.run(row(car, now));
      }
    })();
    console.log(`Imported ${lines.length.toLocaleString("en")} cars from ${seedJsonl}`);
  }
  return db;
}

export function row(car, now = Date.now()) {
  return {
    id: car.id, title: car.title, make: car.make, model: car.model, price_eur: car.price_eur,
    status: car.status ?? null, listed_at: car.listed_at, data: JSON.stringify(car), updated_at: now,
  };
}

// --------------------------------------------------------------- outbox

/**
 * Records a change in the open "waiting" update job (creating one if needed).
 * State-based coalescing: only *which* fields changed and their value *before*
 * the first touch are kept; the job reads the current row when it runs, so
 * 10 → 20 → 10 publishes nothing and 10 → 20 → 30 publishes only 30.
 */
export function recordChange(db, { carId, op, fields, before }) {
  const now = Date.now();
  return db.transaction(() => {
    let job = db.prepare("SELECT * FROM jobs WHERE kind = 'update' AND status = 'waiting' ORDER BY id LIMIT 1").get();
    if (!job) {
      const id = db.prepare("INSERT INTO jobs (kind, status, created_at, last_event_at) VALUES ('update', 'waiting', ?, ?)").run(now, now).lastInsertRowid;
      job = { id: Number(id) };
    }
    const item = db.prepare("SELECT * FROM job_items WHERE job_id = ? AND car_id = ?").get(job.id, carId);
    if (!item) {
      db.prepare("INSERT INTO job_items (job_id, car_id, op, fields, before, events) VALUES (?, ?, ?, ?, ?, 1)")
        .run(job.id, carId, op, JSON.stringify(fields), JSON.stringify(before));
    } else {
      const allFields = [...new Set([...JSON.parse(item.fields), ...fields])];
      const prev = JSON.parse(item.before);
      for (const [k, v] of Object.entries(before)) if (!(k in prev)) prev[k] = v; // keep the oldest value
      let nextOp = item.op;
      if (op === "delete") nextOp = item.op === "create" ? "noop" : "delete"; // created and deleted in the same window
      else if (item.op === "delete" && op === "create") nextOp = "update";
      db.prepare("UPDATE job_items SET op = ?, fields = ?, before = ?, events = events + 1 WHERE job_id = ? AND car_id = ?")
        .run(nextOp, JSON.stringify(allFields), JSON.stringify(prev), job.id, carId);
    }
    db.prepare("UPDATE jobs SET last_event_at = ?, events = events + 1 WHERE id = ?").run(now, job.id);
    return job.id;
  })();
}

export const getMeta = (db, key) => db.prepare("SELECT value FROM meta WHERE key = ?").get(key)?.value ?? null;
export const setMeta = (db, key, value) =>
  value === null
    ? db.prepare("DELETE FROM meta WHERE key = ?").run(key)
    : db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, String(value));
