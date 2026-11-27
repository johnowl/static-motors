// Bytes on the wire to fetch one results page of cards, comparing layouts
// (16 cards per file vs 1 file per card) and protocols (HTTP/2 vs HTTP/1.1),
// both over TLS. Counts raw TCP bytes: TLS records, HTTP/2 frames, headers.
//
//   npm run build && node scripts/build.js --out dist-k1 --cards-chunk 1
//   node bench/network.js

import http2 from "node:http2";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import { readFileSync } from "node:fs";
import { CatalogEngine } from "../src/engine.js";
import { createStaticServer, ensureCert } from "../scripts/serve-h2.js";

const LAYOUTS = [
  { name: "16 per file", root: "dist" },
  { name: "1 per file", root: "dist-k1" },
];

// Browser-like request headers (HPACK compresses them after the first request).
const REQUEST_HEADERS = {
  accept: "*/*",
  "accept-encoding": "gzip, deflate, br, zstd",
  "accept-language": "en-US,en;q=0.9,pt-BR;q=0.8",
  "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36",
  referer: "https://localhost/",
  "sec-fetch-dest": "empty",
  "sec-fetch-mode": "cors",
  "sec-fetch-site": "same-origin",
};

// ------------------------------------------------------------ the pages

const buf = (p) => {
  const b = readFileSync("dist/data/" + p);
  return b.buffer.slice(b.byteOffset, b.byteOffset + b.length);
};
const manifest = JSON.parse(readFileSync("dist/data/manifest.json", "utf8"));
const engine = new CatalogEngine(manifest, buf(manifest.core.file));
for (const r of manifest.ranges) engine.attachRange(r.field, buf(r.file));
for (const s of manifest.sorts) if (s.field && !engine.sortData.has(s.field)) engine.attachSort(s.field, buf(s.file));
engine.attachSearch(buf(manifest.search.file));

const SCENARIOS = {
  "no filters, newest (sequential ids)": { sort: "newest" },
  "SUV €10k–30k, price ↑": { terms: { body_type: ["suv"] }, ranges: { price_eur: [10000, 30000] }, sort: "price_asc" },
  "BMW diesel, mileage ↑": { terms: { make: ["BMW"], fuel: ["diesel"] }, sort: "mileage_asc" },
  "search “golf tdi”, price ↓": { q: "golf tdi", sort: "price_desc" },
  "electric, newest, page 5": { terms: { fuel: ["electric"] }, sort: "newest", page: 4 },
};

function pathsFor(root, ids) {
  const m = JSON.parse(readFileSync(`${root}/data/manifest.json`, "utf8"));
  const { chunkSize } = m.cards;
  return [...new Set(ids.map((id) => `/data/cards/${Math.floor(id / chunkSize)}.json`))];
}

// ------------------------------------------------------------ clients

function rawTlsSocket(port, alpn) {
  const raw = net.connect(port, "127.0.0.1");
  const socket = tls.connect({ socket: raw, servername: "localhost", ALPNProtocols: [alpn], rejectUnauthorized: false });
  return { raw, socket };
}

async function measureH2(port, paths) {
  const { raw, socket } = rawTlsSocket(port, "h2");
  const session = http2.connect(`https://localhost:${port}`, { createConnection: () => socket });
  const get = (path) => new Promise((ok, fail) => {
    const req = session.request({ ":path": path, ...REQUEST_HEADERS });
    let body = 0;
    req.on("data", (d) => (body += d.length));
    req.on("end", () => ok(body));
    req.on("error", fail);
  });
  await get("/data/manifest.json"); // connection + HPACK already warm, as in the browser
  const r0 = raw.bytesRead;
  const w0 = raw.bytesWritten;
  const bodies = await Promise.all(paths.map(get));
  const result = { down: raw.bytesRead - r0, up: raw.bytesWritten - w0, body: bodies.reduce((a, b) => a + b, 0), protocol: socket.alpnProtocol };
  session.close();
  return result;
}

async function measureH1(port, paths) {
  const raws = [];
  const agent = new https.Agent({ keepAlive: true, maxSockets: 6 });
  agent.createConnection = (opts) => {
    const { raw, socket } = rawTlsSocket(port, "http/1.1");
    raws.push(raw);
    return socket;
  };
  const get = (path) => new Promise((ok, fail) => {
    https.get({ host: "localhost", port, path, agent, headers: REQUEST_HEADERS }, (res) => {
      let body = 0;
      res.on("data", (d) => (body += d.length));
      res.on("end", () => ok(body));
    }).on("error", fail);
  });
  await Promise.all(Array.from({ length: 6 }, () => get("/data/manifest.json"))); // 6 warm connections
  const sum = (k) => raws.reduce((s, r) => s + r[k], 0);
  const r0 = sum("bytesRead");
  const w0 = sum("bytesWritten");
  const bodies = await Promise.all(paths.map(get));
  const result = { down: sum("bytesRead") - r0, up: sum("bytesWritten") - w0, body: bodies.reduce((a, b) => a + b, 0), protocol: "http/1.1" };
  agent.destroy();
  return result;
}

// ------------------------------------------------------------ run

const cert = ensureCert();
const servers = [];
async function start(root, gzipMin) {
  const server = createStaticServer({ root, ...cert, gzipMin });
  await new Promise((ok) => server.listen(0, ok));
  servers.push(server);
  return server.address().port;
}

const configs = [];
for (const layout of LAYOUTS) {
  configs.push({ ...layout, label: `${layout.name}`, gzipMin: 0, port: await start(layout.root, 0) });
}
// CloudFront-like: no compression below 1 KB (affects the 1-per-file layout)
configs.push({ ...LAYOUTS[1], label: "1 per file, no gzip < 1 KB", gzipMin: 1000, port: await start(LAYOUTS[1].root, 1000) });

const kb = (n) => (n / 1024).toFixed(1).padStart(6) + " KB";
console.log("\nOne results page (24 cards) on an already-open TLS connection. Bytes counted on the TCP socket.\n");
console.log("scenario / layout".padEnd(48) + "reqs".padStart(5) + "  HTTP/2 down".padStart(14) + "   up".padStart(10) + "  HTTP/1.1 down".padStart(16) + "   up".padStart(10) + "   payload".padStart(11));
const totals = new Map();
for (const [name, state] of Object.entries(SCENARIOS)) {
  const ids = engine.query(state).ids;
  console.log(`\n${name}  (${ids.length} cards)`);
  for (const c of configs) {
    const paths = pathsFor(c.root, ids);
    const h2 = await measureH2(c.port, paths);
    const h1 = await measureH1(c.port, paths);
    if (h2.protocol !== "h2") throw new Error(`expected h2, got ${h2.protocol}`);
    const t = totals.get(c.label) ?? { h2: 0, h1: 0, n: 0 };
    t.h2 += h2.down + h2.up;
    t.h1 += h1.down + h1.up;
    t.n++;
    totals.set(c.label, t);
    console.log("  " + c.label.padEnd(46) + String(paths.length).padStart(5) + kb(h2.down).padStart(14) + kb(h2.up).padStart(10) +
      kb(h1.down).padStart(16) + kb(h1.up).padStart(10) + kb(h2.body).padStart(11));
  }
}
console.log("\naverage per page (down + up)");
for (const [label, t] of totals) {
  console.log("  " + label.padEnd(46) + `HTTP/2 ${kb(t.h2 / t.n)}   HTTP/1.1 ${kb(t.h1 / t.n)}`);
}
console.log("");
for (const s of servers) s.close();
process.exit(0);
