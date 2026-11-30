import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb, recordChange } from "../admin/db.js";

const items = (db, job) => db.prepare("SELECT * FROM job_items WHERE job_id = ? ORDER BY car_id").all(job)
  .map((i) => ({ ...i, fields: JSON.parse(i.fields), before: JSON.parse(i.before) }));

test("changes coalesce per car inside the open waiting job", () => {
  const db = openDb(":memory:");
  const a = recordChange(db, { carId: 1, op: "update", fields: ["price_eur"], before: { price_eur: 10 } });
  const b = recordChange(db, { carId: 1, op: "update", fields: ["price_eur"], before: { price_eur: 20 } });
  const c = recordChange(db, { carId: 1, op: "update", fields: ["color"], before: { color: "red" } });
  recordChange(db, { carId: 2, op: "update", fields: ["mileage_km"], before: { mileage_km: 5 } });
  assert.equal(a, b);
  assert.equal(b, c);
  const [one, two] = items(db, a);
  assert.deepEqual(one.fields, ["price_eur", "color"]);
  assert.deepEqual(one.before, { price_eur: 10, color: "red" }, "keeps the value from before the first touch");
  assert.equal(one.events, 3);
  assert.equal(two.car_id, 2);
  assert.equal(db.prepare("SELECT events FROM jobs WHERE id = ?").get(a).events, 4);
});

test("a running job no longer collects changes", () => {
  const db = openDb(":memory:");
  const first = recordChange(db, { carId: 1, op: "update", fields: ["price_eur"], before: { price_eur: 1 } });
  db.prepare("UPDATE jobs SET status = 'running' WHERE id = ?").run(first);
  const second = recordChange(db, { carId: 1, op: "update", fields: ["price_eur"], before: { price_eur: 2 } });
  assert.notEqual(first, second);
});

test("create then delete in the same window is a no-op", () => {
  const db = openDb(":memory:");
  const job = recordChange(db, { carId: 9, op: "create", fields: ["title"], before: {} });
  recordChange(db, { carId: 9, op: "delete", fields: [], before: {} });
  assert.equal(items(db, job)[0].op, "noop");
});
