// Draws the talk's charts (SVG) from the same simulation as bench/control.js.
//
//   node talk/charts.js      → talk/img/*.svg

import { mkdirSync, writeFileSync } from "node:fs";
import { simulate, profile } from "../bench/control.js";

const OUT = new URL("./img/", import.meta.url);
mkdirSync(OUT, { recursive: true });

const C = {
  surface: "#ffffff", text: "#0b0b0b", text2: "#52514e", muted: "#8a8983", grid: "#e6e5e0",
  blue: "#2a78d6", orange: "#eb6834", raw: "#c9c8c1", band: "#eb6834",
};
const FONT = `font-family="-apple-system, 'Segoe UI', Helvetica, Arial, sans-serif"`;
const W = 1160;
const MIN = 60_000;

function frame({ height, plot, xMax = 20, xFrom = 0, yMax, yTicks, yUnit, body, xLabel = "minutos" }) {
  const { l, r, t, b } = plot;
  const pw = W - l - r;
  const ph = height - t - b;
  const x = (min) => l + (min / xMax) * pw;
  const y = (v) => t + ph - (v / yMax) * ph;
  let g = "";
  for (const v of yTicks) {
    g += `<line x1="${l}" x2="${W - r}" y1="${y(v)}" y2="${y(v)}" stroke="${C.grid}" stroke-width="1"/>`;
    g += `<text x="${l - 10}" y="${y(v) + 5}" text-anchor="end" font-size="15" fill="${C.text2}">${v}${yUnit}</text>`;
  }
  for (let m = 0; m <= xMax; m += 2) g += `<text x="${x(m)}" y="${height - b + 24}" text-anchor="middle" font-size="15" fill="${C.text2}">${m + xFrom}</text>`;
  g += `<text x="${W - r}" y="${height - b + 46}" text-anchor="end" font-size="14" fill="${C.muted}">${xLabel}</text>`;
  g += `<line x1="${l}" x2="${W - r}" y1="${y(0)}" y2="${y(0)}" stroke="${C.muted}" stroke-width="1"/>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${height}" width="${W}" height="${height}" ${FONT}>
<rect width="${W}" height="${height}" fill="${C.surface}"/>${g}${body({ x, y, l, r, t, b, pw, ph })}</svg>`;
}

const path = (pts) => pts.map(([px, py], i) => `${i ? "L" : "M"}${px.toFixed(1)},${py.toFixed(1)}`).join("");
const label = (px, py, text, color = C.text, anchor = "start", size = 16, weight = 600) =>
  `<text x="${px}" y="${py}" text-anchor="${anchor}" font-size="${size}" font-weight="${weight}" fill="${color}" paint-order="stroke" stroke="${C.surface}" stroke-width="5">${text}</text>`;
function bands(runs, x, top, height, color, opacity) {
  return runs.map(([a, b]) => `<rect x="${x(a)}" y="${top}" width="${x(b) - x(a)}" height="${height}" fill="${color}" opacity="${opacity}"/>`).join("");
}
/** [[fromMin, toMin], …] where pred holds. */
function runsOf(timeline, pred) {
  const runs = [];
  let start = null;
  for (const p of timeline) {
    const on = pred(p);
    if (on && start === null) start = p.t / MIN;
    if (!on && start !== null) runs.push([start, p.t / MIN]), (start = null);
  }
  if (start !== null) runs.push([start, timeline.at(-1).t / MIN]);
  return runs;
}

const adaptive = simulate("schmitt");
const fixed = simulate("fixed");
const comparator = simulate("comparator");
const tl = adaptive.timeline;

// 1. the signal: raw event rate and the two envelopes ------------------------
writeFileSync(new URL("signal.svg", OUT), frame({
  height: 470, plot: { l: 70, r: 30, t: 20, b: 60 }, yMax: 200, yTicks: [0, 50, 100, 150, 200], yUnit: "",
  body: ({ x, y }) => {
    const raw = path(tl.map((p) => [x(p.t / MIN), y(Math.min(200, p.events * 2))]));
    const env = path(tl.map((p) => [x(p.t / MIN), y(p.envelope)]));
    const traf = path(tl.map((p) => [x(p.t / MIN), y(p.traffic)]));
    return `<path d="${raw}" fill="none" stroke="${C.raw}" stroke-width="1"/>
      <path d="${traf}" fill="none" stroke="${C.orange}" stroke-width="2.5"/>
      <path d="${env}" fill="none" stroke="${C.blue}" stroke-width="2.5"/>
      ${[["eventos/s medidos a cada 500 ms", C.raw, 400], ["envelope com release rápido (5 s): compressor", C.blue, 600], ["envelope com release lento (30 s): ocupado/calmo", C.orange, 600]]
        .map(([text, color, weight], i) => `<rect x="${x(10.2)}" y="${y(190 - i * 22) - 7}" width="16" height="4" rx="2" fill="${color}"/>${label(x(10.2) + 24, y(190 - i * 22), text, C.text, "start", 16, weight)}`).join("")}`;
  },
}));

// 2. Schmitt trigger vs a single threshold (noisy part) ----------------------
{
  const from = 8;
  const to = 18;
  const part = tl.filter((p) => p.t / MIN >= from && p.t / MIN <= to);
  const height = 560;
  const plot = { l: 70, r: 30, t: 20, b: 230 };
  writeFileSync(new URL("schmitt.svg", OUT), frame({
    height, plot, xMax: to - from, xFrom: from, yMax: 80, yTicks: [0, 20, 40, 60, 80], yUnit: "", xLabel: "minutos",
    body: ({ x: x0, y }) => {
      const x = (m) => x0(m - from);
      const traf = path(part.map((p) => [x(p.t / MIN), y(Math.min(80, p.traffic))]));
      const raw = path(part.map((p) => [x(p.t / MIN), y(Math.min(80, p.events * 2))]));
      const line = (v, dash, color, text) => `<line x1="${x(from)}" x2="${x(to)}" y1="${y(v)}" y2="${y(v)}" stroke="${color}" stroke-width="1.5" stroke-dasharray="${dash}"/>${label(x(to) - 4, y(v) - 7, text, C.text2, "end", 14, 500)}`;
      const strip = (yTop, timeline, title) => {
        const busy = runsOf(timeline, (p) => !p.calm).map(([a, b]) => [Math.max(a, from), Math.min(b, to)]);
        const flips = busy.length;
        return `<rect x="${x(from)}" y="${yTop}" width="${x(to) - x(from)}" height="34" rx="4" fill="#f3f2ee"/>
          ${bands(busy, x, yTop, 34, C.band, 0.85)}
          ${label(x(from), yTop - 10, title, C.text, "start", 15, 600)}
          ${label(x(to), yTop - 10, `${flips} período(s) “ocupado”`, C.text2, "end", 14, 400)}`;
      };
      return `<path d="${raw}" fill="none" stroke="${C.raw}" stroke-width="1"/>
        <path d="${traf}" fill="none" stroke="${C.orange}" stroke-width="2.5"/>
        ${line(40, "6 4", C.text2, "liga: 40")}
        ${line(24, "2 3", C.muted, "limiar único: 24")}
        ${line(8, "6 4", C.text2, "desliga: 8")}
        ${strip(height - 150, comparator.timeline.filter((p) => p.t / MIN >= from && p.t / MIN <= to), "Limiar único (comparador)")}
        ${strip(height - 70, part, "Schmitt trigger (40 / 8)")}`;
    },
  }));
}

// 3. how long a job may wait (max wait) --------------------------------------
writeFileSync(new URL("windows.svg", OUT), frame({
  height: 400, plot: { l: 70, r: 30, t: 20, b: 60 }, yMax: 60, yTicks: [0, 20, 40, 60], yUnit: " s",
  body: ({ x, y }) => {
    const ad = path(tl.map((p) => [x(p.t / MIN), y(p.maxWaitMs / 1000)]));
    const fx = path(fixed.timeline.map((p) => [x(p.t / MIN), y(p.maxWaitMs / 1000)]));
    return `<path d="${fx}" fill="none" stroke="${C.muted}" stroke-width="2" stroke-dasharray="6 4"/>
      <path d="${ad}" fill="none" stroke="${C.blue}" stroke-width="2.5"/>
      ${label(x(3.3), y(56), "rajada: buffer maior, mais coalescing", C.text)}
      ${label(x(16.2), y(23.5), "fixo: 20 s", C.text2, "start", 15, 500)}
      ${label(x(0.2), y(27), "com compressor", C.blue)}`;
  },
}));

// 4. when each policy merged ------------------------------------------------
{
  const rows = [["Fixo", fixed], ["Limiar único", comparator], ["Schmitt", adaptive]];
  const height = 330;
  const l = 170;
  const r = 30;
  const top = 60;
  const rowH = 70;
  const x = (m) => l + (m / 20) * (W - l - r);
  let s = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${height}" width="${W}" height="${height}" ${FONT}><rect width="${W}" height="${height}" fill="${C.surface}"/>`;
  for (const [a, b, , , name] of profile) {
    if (name === "calm") continue;
    s += `<rect x="${x(a)}" y="${top - 10}" width="${x(b) - x(a)}" height="${rows.length * rowH}" fill="${C.orange}" opacity="0.10"/>`;
    s += label((x(a) + x(b)) / 2, top - 22, name === "burst" ? "rajada" : "tráfego ruidoso", C.text2, "middle", 15, 500);
  }
  rows.forEach(([name, sim], i) => {
    const cy = top + i * rowH + rowH / 2 - 10;
    s += `<line x1="${x(0)}" x2="${x(20)}" y1="${cy}" y2="${cy}" stroke="${C.grid}" stroke-width="2"/>`;
    s += label(l - 16, cy + 6, name, C.text, "end", 17, 600);
    for (const m of sim.merges) s += `<circle cx="${x(m.at / MIN)}" cy="${cy}" r="9" fill="${C.blue}" stroke="${C.surface}" stroke-width="2"/>`;
    s += label(x(20), cy - 16, `${sim.merges.length} merges`, C.text2, "end", 14, 500);
  });
  for (let m = 0; m <= 20; m += 2) s += `<text x="${x(m)}" y="${height - 12}" text-anchor="middle" font-size="15" fill="${C.text2}">${m}</text>`;
  s += `</svg>`;
  writeFileSync(new URL("merges.svg", OUT), s);
}

console.log("talk/img: signal.svg, schmitt.svg, windows.svg, merges.svg");
