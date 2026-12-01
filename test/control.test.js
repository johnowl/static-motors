import { test } from "node:test";
import assert from "node:assert/strict";
import { EnvelopeFollower, SchmittTrigger, Scheduler, compress } from "../src/control.js";

test("envelope rises fast (attack) and falls slowly (release)", () => {
  const env = new EnvelopeFollower({ attackMs: 1000, releaseMs: 20000 });
  for (let t = 0; t < 3000; t += 500) env.step(100, 500);
  assert.ok(env.value > 90, `after 3 s of 100 ev/s: ${env.value}`);
  for (let t = 0; t < 3000; t += 500) env.step(0, 500);
  assert.ok(env.value > 80, `3 s after the burst it still remembers it: ${env.value}`);
});

test("Schmitt trigger does not chatter on a signal hovering around one threshold", () => {
  const noisy = Array.from({ length: 200 }, (_, i) => 25 + 6 * Math.sin(i) + (i % 3) * 2);
  const comparator = noisy.reduce((acc, x, i) => acc + (i && (x >= 25) !== (noisy[i - 1] >= 25) ? 1 : 0), 0);
  const schmitt = new SchmittTrigger({ on: 40, off: 8 });
  noisy.forEach((x) => schmitt.step(x));
  assert.ok(comparator > 50, `a single threshold flips ${comparator} times`);
  assert.equal(schmitt.flips, 0);
  schmitt.step(45);
  schmitt.step(20);
  assert.equal(schmitt.state, true, "stays busy until the signal drops below the lower threshold");
  schmitt.step(5);
  assert.equal(schmitt.state, false);
  assert.equal(schmitt.flips, 2);
});

test("compressor leaves calm traffic alone and widens windows under load, up to the limiter", () => {
  assert.equal(compress(3, { threshold: 5, ratio: 4 }), 1);
  assert.equal(compress(80, { threshold: 5, ratio: 1 }), 1);
  assert.equal(compress(80, { threshold: 5, ratio: 4 }), 16 ** 0.75);
  const s = new Scheduler();
  assert.equal(s.quietMs, 3000);
  for (let t = 0; t <= 10000; t += 500) s.observe(t * 0.08, t); // 80 events/s
  assert.ok(s.maxWaitMs > 20000 && s.maxWaitMs <= 60000, `max wait ${s.maxWaitMs}`);
  for (let t = 0; t <= 60000; t += 500) s.observe(t * 20, t); // 20,000 events/s
  assert.equal(s.quietMs, 15000);
  assert.equal(s.maxWaitMs, 60000);
});

test("merge waits for calm traffic unless the delta hits its ceiling", () => {
  const s = new Scheduler({ mergeAt: 2000, mergeCeiling: 10000 });
  let total = 0;
  let now = 0;
  const run = (rate, ms) => {
    for (let t = 0; t < ms; t += 500) s.observe((total += rate / 2), (now += 500));
  };
  assert.equal(s.mergeReason(5000), "calm");
  run(100, 5000);
  assert.equal(s.busy.state, true);
  assert.equal(s.mergeReason(5000), null, "no merge mid-burst");
  assert.equal(s.mergeReason(12000), "ceiling");
  run(0, 10000);
  assert.equal(s.busy.state, true, "a short pause is not enough (release + lower threshold)");
  run(0, 90000);
  assert.equal(s.mergeReason(5000), "calm");
  assert.equal(s.mergeReason(1500), null);
});
