// Builds the static site from data + Liquid templates: index files, cards,
// one HTML page per car, sitemaps — and the dependency index (state/deps) that
// records which data every output read, for surgical updates later.
//
//   node scripts/build.js --in data/cars.jsonl --out dist [--site-url https://example.com]
//
// Options for hosts with a size limit (GitHub Pages: 1 GB):
//   --pages none          no per-car HTML pages (cards are not links), no docs chunks
//   --image-width 320     photos were rendered at this width (sets <img> size)
//   --copy-images         copy photos into the output instead of symlinking them
//
// Channels (scripts/release.js, channels.json): the data is built once, at the
// site root; every channel's pages are rendered with its own release under its
// prefix (production at /, beta at /beta/), each with its own dependency index
// (state/channels/<name>/deps).
//   --channels file       channels file (default: channels.json, if present)

import { installRelease, loadChannels, materialize } from "./release.js";
import { FORMAT } from "../src/format.js";
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { buildIndex } from "../src/indexer.js";
import { createRenderer } from "../src/render.js";
import { DepsIndex } from "../src/deps.js";
import { loadRecords, siteData } from "./data.js";
import { baseSortState } from "../src/segments.js";

const args = {};
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i += 2) args[argv[i].replace(/^--/, "")] = argv[i + 1];
const input = args.in ?? "data/cars.jsonl";
// The site is built next to the live one and swapped in at the end, so a
// rebuild never takes the served site down (it used to be deleted first).
const target = args.out ?? "dist";
const out = `${target}.next`;
const stateDir = args.state ?? "state";
const schema = JSON.parse(readFileSync(args.schema ?? "schema/cars.json", "utf8"));
if (args["cards-chunk"] && schema.cards) schema.cards.chunkSize = Number(args["cards-chunk"]);
const withPages = args.pages !== "none";
schema.pages = withPages;
if (args["image-width"] && schema.image) {
  schema.image.width = Number(args["image-width"]);
  schema.image.height = Math.round((schema.image.width * 9) / 16);
}

const t0 = performance.now();
// Doc id order = newest listing first, so the default sort costs nothing.
const { records, thumbs } = loadRecords(input, schema);
const imageDir = schema.image?.dir ? resolve(schema.image.dir) : null;
const t1 = performance.now();
const { files, manifest } = buildIndex(records, schema);
const t2 = performance.now();

// Releases first: a channel whose code reads another data format cannot be published.
const channels = Object.entries(loadChannels(args.channels)).map(([name, channel]) => ({ name, ...channel, prefix: channel.prefix ?? "" }));
for (const ch of channels) {
  ch.release = materialize(ch, { cacheDir: join(stateDir, "releases") });
  if (ch.release.format !== FORMAT) {
    throw new Error(`channel ${ch.name}: release ${ch.release.id} reads data format ${ch.release.format}, this build writes ${FORMAT}`);
  }
}

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
// Photos are large and many: link them instead of copying (unless the host needs real files).
if (imageDir && existsSync(imageDir)) {
  const target = join(out, dirname(schema.image.path));
  if (args["copy-images"]) {
    cpSync(imageDir, target, { recursive: true, filter: (src) => !src.endsWith("thumbs.tsv") });
  } else symlinkSync(imageDir, target, "dir");
}
for (const [path, content] of Object.entries(files)) {
  if (!withPages && path.startsWith("docs/")) continue; // full records are only needed by car pages
  const target = join(out, "data", path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content);
}
const t3 = performance.now();

// ---- pages from Liquid templates, per channel, recording what each one reads
const siteUrl = (args["site-url"] ?? "http://localhost:4173").replace(/\/$/, "");
let pageBytes = 0;
let pageGz = 0;
let depsStats;
// Outputs in listing-id order: ids are sequential, so output ids stay stable.
const byListingId = [...records].sort((a, b) => a.id - b.id);
for (const ch of channels) {
  const dir = join(out, ch.prefix);
  installRelease(ch.release, dir, { legacyAliases: ch.prefix === "" });
  const renderer = createRenderer({
    root: ch.release.templatesDir, manifest, site: siteData(schema, records.length), siteUrl, image: schema.image,
    channel: ch, assets: ch.release.assets,
  });
  const deps = new DepsIndex();
  const home = renderer.renderHome(records);
  writeFileSync(join(dir, "index.html"), home.html);
  deps.add("index.html", "index", home, home.html);
  if (withPages) mkdirSync(join(dir, "car"), { recursive: true });
  for (const [i, car] of (withPages ? byListingId : []).entries()) {
    const page = renderer.renderCar(car);
    const path = `car/${car.id}.html`;
    writeFileSync(join(dir, path), page.html);
    deps.add(path, "car", page, page.html);
    if (i % 100 === 0 && ch.prefix === "") {
      pageBytes += Buffer.byteLength(page.html);
      pageGz += gzipSync(page.html).length;
    }
  }
  const stats = deps.save(join(stateDir, "channels", ch.name, "deps"));
  if (ch.prefix === "") depsStats = stats;
  console.log(`  channel ${ch.name}: /${ch.prefix} ← release ${ch.release.id} (${ch.release.sha ? ch.release.sha.slice(0, 7) : "no commit"}${ch.release.dirty ? ", uncommitted changes" : ""})`);
}
// Doc position of each listing (cards/docs chunks are addressed by position).
writeFileSync(join(stateDir, "doc-order.json"), JSON.stringify(records.map((r) => r.id)));
// Base values in each sort order: delta segments compute insertion ranks against them.
writeFileSync(join(stateDir, "base-sort.json"), JSON.stringify(baseSortState(records, schema)));
const sampled = withPages ? Math.ceil(records.length / 100) : 1;
const PER_SITEMAP = 50000; // protocol limit
const sitemaps = [];
const sitemapEntries = [
  `<url><loc>${siteUrl}/</loc></url>`,
  ...(withPages ? records : []).map((c) => `<url><loc>${siteUrl}/car/${c.id}.html</loc><lastmod>${c.listed_at}</lastmod></url>`),
];
for (let i = 0; i < sitemapEntries.length; i += PER_SITEMAP) {
  const name = `sitemap-${sitemaps.length + 1}.xml`;
  const urls = sitemapEntries.slice(i, i + PER_SITEMAP).join("\n");
  writeFileSync(join(out, name), `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`);
  sitemaps.push(name);
}
writeFileSync(join(out, "sitemap.xml"), `<?xml version="1.0" encoding="UTF-8"?>\n<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${
  sitemaps.map((n) => `<sitemap><loc>${siteUrl}/${n}</loc></sitemap>`).join("\n")}\n</sitemapindex>\n`);
const hidden = channels.filter((ch) => ch.noindex && ch.prefix).map((ch) => `Disallow: /${ch.prefix}\n`).join("");
writeFileSync(join(out, "robots.txt"), `User-agent: *\n${hidden}Allow: /\nSitemap: ${siteUrl}/sitemap.xml\n`);
const t4 = performance.now();

// ---- size report (raw vs gzip, what a CDN would actually send)
const kb = (n) => (n / 1024).toFixed(1).padStart(8) + " KB";
const size = (content) => {
  const raw = typeof content === "string" ? Buffer.byteLength(content) : content.length;
  return { raw, gz: gzipSync(content, { level: 9 }).length };
};
const rows = [];
const group = (label, paths) => {
  let raw = 0;
  let gz = 0;
  for (const p of paths) {
    const s = size(files[p]);
    raw += s.raw;
    gz += s.gz;
  }
  rows.push([label, raw, gz]);
};
const paths = Object.keys(files);
group("manifest.json", ["manifest.json"]);
group("index/core.bin (facets + flags)", ["index/core.bin"]);
for (const p of paths.filter((p) => p.startsWith("index/range-"))) group(p, [p]);
for (const p of paths.filter((p) => p.startsWith("index/sort-"))) group(p, [p]);
if (files["search/index.bin"]) group("search/index.bin (terms + postings)", ["search/index.bin"]);
const docs = paths.filter((p) => p.startsWith("docs/"));
group(`docs/*.json (${docs.length} chunks)`, docs);
const cards = paths.filter((p) => p.startsWith("cards/"));
if (cards.length) group(`cards/*.json (${cards.length} chunks)`, cards);
const one = size(files["docs/0.json"]);
const oneCard = cards.length ? size(files["cards/0.json"]) : null;

console.log(`\nIndexed ${records.length.toLocaleString("en")} records`);
console.log(`  parse ${Math.round(t1 - t0)} ms · index ${Math.round(t2 - t1)} ms · write ${Math.round(t3 - t2)} ms · pages ${Math.round(t4 - t3)} ms\n`);
console.log(`  photo previews: ${thumbs.size.toLocaleString("en")} of ${records.length.toLocaleString("en")} cars`);
if (withPages) console.log(`  car pages (Liquid): ${records.length.toLocaleString("en")} × ~${(pageBytes / sampled / 1024).toFixed(1)} KB raw / ~${(pageGz / sampled / 1024).toFixed(1)} KB gzip (${sitemaps.length} sitemaps, base ${siteUrl})`);
console.log(`  dependency index: ${depsStats.outputs.toLocaleString("en")} outputs · ${depsStats.entities.toLocaleString("en")} entities · ${depsStats.fields} fields · ${depsStats.templates} templates · ${(depsStats.bytes / 1024 / 1024).toFixed(1)} MB → ${stateDir}/channels/<name>/deps\n`);
console.log("  file".padEnd(42) + "raw".padStart(11) + "gzip".padStart(11));
for (const [label, raw, gz] of rows) console.log("  " + label.padEnd(40) + kb(raw) + kb(gz));
const initial = ["manifest.json", "index/core.bin"].reduce((s, p) => s + size(files[p]).gz, 0);
console.log(`\n  initial index download (manifest + core): ${kb(initial).trim()} gzip`);
console.log(`  one docs chunk: ${kb(one.raw).trim()} raw / ${kb(one.gz).trim()} gzip (details, on click)`);
if (oneCard) console.log(`  one cards chunk: ${kb(oneCard.raw).trim()} raw / ${kb(oneCard.gz).trim()} gzip (results page)`);
const published = paths.filter((p) => withPages || !p.startsWith("docs/")).length + (withPages ? records.length : 0) + 1 + sitemaps.length + 2;
console.log(`  files to deploy: ${published.toLocaleString("en")} (+ ${thumbs.size.toLocaleString("en")} photos)\n`);
// ---- swap: the previous site's code assets stay for pages still cached by
// browsers (HTML lives up to 10 minutes); everything else is replaced at once
if (existsSync(target)) {
  for (const ch of channels) {
    try {
      const previous = JSON.parse(readFileSync(join(target, ch.prefix, "release.json"), "utf8")).assets ?? {};
      for (const name of Object.values(previous)) {
        const from = join(target, ch.prefix, name);
        if (existsSync(from) && !existsSync(join(out, ch.prefix, name))) cpSync(from, join(out, ch.prefix, name));
      }
    } catch {
      // the channel did not exist before: nothing to keep
    }
  }
  rmSync(`${target}.old`, { recursive: true, force: true });
  renameSync(target, `${target}.old`);
}
renameSync(out, target);
rmSync(`${target}.old`, { recursive: true, force: true });
console.log(`Site written to ${target}/`);
