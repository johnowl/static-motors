// Renders one synthetic listing photo per car (WebP, 640×360) and its
// ThumbHash preview (~25 bytes, base64) used as a placeholder while loading.
//
//   node scripts/photos.js --in data/cars.jsonl --out data/img
//   node scripts/photos.js --sample 12 --out /tmp/sample      (contact sheet)
//   node scripts/photos.js --width 320 --quality 60 --grain 12  (card-sized photos)
//
// Resumable: cars whose photo and preview already exist are skipped.
// The photos are drawings plus film grain, so they weigh about as much as a
// real compressed photo of the same size — that is the point of generating them.

import sharp from "sharp";
import { rgbaToThumbHash } from "thumbhash";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cpus } from "node:os";
import { photoSvg } from "../src/car-art.js";

const args = {};
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i += 2) args[argv[i].replace(/^--/, "")] = argv[i + 1];
const input = args.in ?? "data/cars.jsonl";
const out = args.out ?? "data/img";
const sample = args.sample ? Number(args.sample) : 0;
const quality = Number(args.quality ?? 72);
const grain = Number(args.grain ?? 30);
// The scene is drawn at 640×360; --width renders it smaller (e.g. 320 for card-sized photos).
const W = Number(args.width ?? 640);
const H = Math.round((W * 360) / 640);

mkdirSync(out, { recursive: true });
sharp.concurrency(1); // parallelism comes from the worker pool below
const workers = Number(args.workers ?? cpus().length);

const hash32 = (x) => {
  x = Math.imul(x ^ (x >>> 16), 0x45d9f3b);
  x = Math.imul(x ^ (x >>> 16), 0x45d9f3b);
  return (x ^ (x >>> 16)) >>> 0;
};

// A few pre-computed grain layers, picked per photo.
const grains = await Promise.all(Array.from({ length: 6 }, () =>
  sharp({ create: { width: W, height: H, channels: 3, noise: { type: "gaussian", mean: 128, sigma: grain } } }).raw().toBuffer()));

async function render(car) {
  const seed = hash32(car.id);
  const webp = await sharp(Buffer.from(photoSvg(car, seed)), { density: (72 * W) / 640 })
    .composite([{ input: grains[seed % grains.length], raw: { width: W, height: H, channels: 3 }, blend: "soft-light" }])
    .webp({ quality, effort: 4 })
    .toBuffer();
  const small = await sharp(webp).resize(100, 100, { fit: "inside" }).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const thumb = Buffer.from(rgbaToThumbHash(small.info.width, small.info.height, small.data)).toString("base64");
  return { webp, thumb };
}

const cars = readFileSync(input, "utf8").trim().split("\n").slice(0, sample || undefined).map((l) => JSON.parse(l));

if (sample) {
  let total = 0;
  const tiles = [];
  for (const [i, car] of cars.entries()) {
    const { webp, thumb } = await render(car);
    total += webp.length;
    writeFileSync(join(out, `${car.id}.webp`), webp);
    tiles.push({ input: await sharp(webp).resize(320, 180).toBuffer(), left: (i % 4) * 320, top: Math.floor(i / 4) * 180 });
    console.log(`${car.id}  ${(webp.length / 1024).toFixed(1)} KB  thumbhash ${thumb.length} chars  ${car.title}`);
  }
  console.log(`average ${(total / cars.length / 1024).toFixed(1)} KB`);
  await sharp({ create: { width: 1280, height: Math.ceil(cars.length / 4) * 180, channels: 3, background: "#fff" } })
    .composite(tiles).png().toFile(join(out, "contact-sheet.png"));
  process.exit(0);
}

// ---- full run (resumable)
const thumbsFile = join(out, "thumbs.tsv");
const done = new Set();
if (existsSync(thumbsFile)) {
  for (const line of readFileSync(thumbsFile, "utf8").split("\n")) {
    const id = line.split("\t")[0];
    if (id) done.add(Number(id));
  }
}
const todo = cars.filter((c) => !(done.has(c.id) && existsSync(join(out, `${c.id}.webp`))));
console.log(`${cars.length.toLocaleString("en")} cars, ${todo.length.toLocaleString("en")} photos to render with ${workers} workers…`);

const t0 = performance.now();
let next = 0;
let finished = 0;
let bytes = 0;
let pending = [];
const flush = () => {
  if (pending.length) appendFileSync(thumbsFile, pending.join(""));
  pending = [];
};
async function worker() {
  while (next < todo.length) {
    const car = todo[next++];
    const { webp, thumb } = await render(car);
    writeFileSync(join(out, `${car.id}.webp`), webp);
    pending.push(`${car.id}\t${thumb}\n`);
    bytes += webp.length;
    finished++;
    if (finished % 2000 === 0) {
      flush();
      const s = (performance.now() - t0) / 1000;
      console.log(`  ${finished.toLocaleString("en")} / ${todo.length.toLocaleString("en")} · ${(finished / s).toFixed(0)} photos/s · avg ${(bytes / finished / 1024).toFixed(1)} KB`);
    }
  }
}
await Promise.all(Array.from({ length: workers }, worker));
flush();
const s = (performance.now() - t0) / 1000;
console.log(`Done: ${finished.toLocaleString("en")} photos in ${s.toFixed(0)} s · ${(bytes / 1024 / 1024).toFixed(0)} MB · avg ${(bytes / Math.max(1, finished) / 1024).toFixed(1)} KB`);
