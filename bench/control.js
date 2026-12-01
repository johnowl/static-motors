// Scheduling policies under the same traffic, on a simulated clock.
//
//   node bench/control.js
//
// Replays a 20-minute traffic profile (calm → burst on a hot set → calm →
// noisy traffic hovering around the busy level → calm) through three policies:
//
//   fixed        3 s quiet / 20 s max wait; merge as soon as the delta has 2,000 cars
//   comparator   compressor-sized windows; merge when the delta has 2,000 cars and
//                the event-rate envelope is below ONE threshold (24 events/s)
//   schmitt      compressor-sized windows; merge when the delta has 2,000 cars and a
//                Schmitt trigger (on 40 / off 8 events/s) says calm, or at 10,000 cars
//
// It counts decisions only (jobs, merges, latency, delta size); job and merge
// durations are not simulated. Costs measured by bench/updates.js: a merge takes
// ~3.4 s and republishes ~3.5 MB of index parts (a visitor loads the ones it
// uses; the core alone is ~1.2 MB), invalidating every cached copy. A delta of
// 2,000 cars costs each visitor ~285 KB; one of 10,000 cars ~2.1 MB, as much as
// the index itself — hence the merge threshold and the ceiling.

import { Scheduler } from "../src/control.js";
import { pathToFileURL } from "node:url";
import { mulberry32 } from "../scripts/generate.js";

const TICK = 500;
const CARS = 100_000;
const INDEX_KB = 3540; // gzip size of all index parts a merge republishes (bench/updates.js, merge line)
const MIN = 60_000;

// [from minute, to minute, events/s or (t) => events/s, car picker]
const uniform = (r) => Math.floor(r() * CARS);
const hot = (r) => Math.floor(r() ** 2 * 3000); // 3,000 cars, skewed: a price war
export const profile = [
  [0, 3, 0.5, uniform, "calm"],
  [3, 8, 150, hot, "burst"],
  [8, 10, 0.5, uniform, "calm"],
  [10, 16, (t) => (Math.floor(t / 30_000) % 2 ? 3 : 50), uniform, "noisy"],
  [16, 20, 0.5, uniform, "calm"],
];

function poisson(r, lambda) {
  if (lambda > 30) return Math.max(0, Math.round(lambda + Math.sqrt(lambda) * Math.sqrt(-2 * Math.log(r() || 1e-9)) * Math.cos(2 * Math.PI * r())));
  let k = 0;
  for (let p = Math.exp(-lambda), s = r(); s > p; s *= r()) k++;
  return k;
}

export function simulate(policy) {
  const r = mulberry32(7); // same traffic for every policy
  const s = new Scheduler(policy === "fixed" ? { ratio: 1 } : {});
  const end = profile.at(-1)[1] * MIN;
  let total = 0;
  let job = null; // { created, last, cars: Map<car, first event time> }
  let delta = new Set();
  let deltaArea = 0;
  let maxDelta = 0;
  const latencies = [];
  const calmLatencies = [];
  const merges = [];
  let jobs = 0;
  let published = 0;
  let calmFlips = 0;
  let wasCalm = true;
  const timeline = []; // per tick, for charts (talk/charts.js)

  for (let now = 0; now < end; now += TICK) {
    const phase = profile.find(([a, b]) => now >= a * MIN && now < b * MIN);
    const rate = typeof phase[2] === "function" ? phase[2](now) : phase[2];
    const n = poisson(r, (rate * TICK) / 1000);
    for (let i = 0; i < n; i++) {
      const t = now + r() * TICK;
      const car = phase[3](r);
      job ??= { created: t, last: t, maxWait: s.maxWaitMs, cars: new Map() }; // deadline fixed at creation: it may shrink, never grow
      job.last = t;
      if (!job.cars.has(car)) job.cars.set(car, { t, calm: phase[4] === "calm" });
      total++;
    }
    s.observe(total, now + TICK);
    const at = now + TICK;

    if (job && (at - job.last >= s.quietMs || at - job.created >= Math.min(job.maxWait, s.maxWaitMs))) {
      jobs++;
      published += job.cars.size;
      for (const [car, e] of job.cars) {
        latencies.push(at - e.t);
        if (e.calm) calmLatencies.push(at - e.t);
        delta.add(car);
      }
      job = null;
    }

    const calm = policy === "comparator" ? s.traffic.value < 24 : !s.busy.state;
    if (calm !== wasCalm) calmFlips++;
    wasCalm = calm;
    const merge = policy === "fixed" ? delta.size >= s.mergeAt
      : policy === "comparator" ? delta.size >= s.mergeCeiling || (delta.size >= s.mergeAt && calm)
      : s.mergeReason(delta.size) !== null;
    if (merge) {
      merges.push({ at, phase: phase[4], cars: delta.size });
      delta = new Set();
    }
    timeline.push({ t: at, rate, events: n, envelope: s.rate, traffic: s.traffic.value, calm, quietMs: s.quietMs, maxWaitMs: s.maxWaitMs, delta: delta.size });
    deltaArea += delta.size * TICK;
    maxDelta = Math.max(maxDelta, delta.size);
  }
  latencies.sort((a, b) => a - b);
  calmLatencies.sort((a, b) => a - b);
  const q = (x, l = latencies) => (l[Math.floor(l.length * x)] / 1000).toFixed(1);
  return { policy, events: total, jobs, published, merges, calmFlips, p50: q(0.5), p99: q(0.99), calmP99: q(0.99, calmLatencies), max: (latencies.at(-1) / 1000).toFixed(1), meanDelta: deltaArea / end, maxDelta, timeline };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) report();

function report() {
  const n = (x) => Math.round(x).toLocaleString("en");
  const pad = (x, w) => String(x).padStart(w);
  console.log("Traffic: 3 min calm · 5 min burst (150 ev/s on 3,000 hot cars) · 2 min calm · 6 min noisy (50 ↔ 3 ev/s every 30 s) · 4 min calm\n");
  console.log("policy        events    jobs  cars published  latency p50 / p99 / max   merges  (mid-traffic)  calm/busy flips  delta mean / max   index republished");
  for (const policy of ["fixed", "comparator", "schmitt"]) {
    const x = simulate(policy);
    const mid = x.merges.filter((m) => m.phase !== "calm").length;
    console.log(
      `${policy.padEnd(12)} ${pad(n(x.events), 7)} ${pad(n(x.jobs), 7)} ${pad(n(x.published), 15)}   ${pad(`${x.p50} / ${x.p99} / ${x.max} s`, 22)} ${pad(x.merges.length, 8)} ${pad(`(${mid})`, 14)} ${pad(policy === "fixed" ? "—" : x.calmFlips, 16)} ${pad(`${n(x.meanDelta)} / ${n(x.maxDelta)}`, 18)} ${pad(`${n(x.merges.length * INDEX_KB / 1024)} MB`, 17)}`,
    );
    console.log(`${"".padEnd(12)} latency of changes made in calm periods: p99 ${x.calmP99} s`);
    console.log(`${"".padEnd(12)} merges at: ${x.merges.map((m) => `${(m.at / MIN).toFixed(1)} min ${m.phase} (${n(m.cars)} cars)`).join(", ")}`);
  }
  console.log("\nEvery merge invalidates the cached index of every visitor; between merges they only fetch the (small) delta.");
}
