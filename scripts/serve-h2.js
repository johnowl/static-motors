// Static file server over TLS with HTTP/2 (and HTTP/1.1 fallback), sending
// CDN-like response headers so per-request overhead is realistic.
//
//   node scripts/serve-h2.js dist 4443        → https://localhost:4443
//
// A self-signed certificate for localhost is created in .cert/ on first run.

import http2 from "node:http2";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { extname, join, normalize, resolve } from "node:path";
import { gzipSync } from "node:zlib";

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".bin": "application/octet-stream",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
  ".xml": "application/xml",
  ".txt": "text/plain; charset=utf-8",
};
const COMPRESSIBLE = new Set([".html", ".js", ".css", ".json", ".bin", ".svg", ".xml", ".txt"]);
const CACHE_MAX = 3000; // small LRU: index files and hot pages, never photos

export function ensureCert(dir = ".cert") {
  const key = join(dir, "localhost-key.pem");
  const cert = join(dir, "localhost.pem");
  if (!existsSync(key) || !existsSync(cert)) {
    mkdirSync(dir, { recursive: true });
    execFileSync("openssl", [
      "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes",
      "-keyout", key, "-out", cert, "-days", "90", "-subj", "/CN=localhost",
      "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1",
    ], { stdio: "ignore" });
  }
  return { key: readFileSync(key), cert: readFileSync(cert) };
}

/**
 * gzipMin mimics CDN behaviour: CloudFront, for example, does not compress
 * responses smaller than ~1 KB. 0 = always compress.
 */
export function createStaticServer({ root, key, cert, gzipMin = 0 }) {
  root = resolve(root);
  const cache = new Map();
  return http2.createSecureServer({ key, cert, allowHTTP1: true }, async (req, res) => {
    try {
      const url = new URL(req.url, "https://localhost");
      const path = normalize(decodeURIComponent(url.pathname)).replace(/^(\.\.[/\\])+/, "");
      let file = join(root, path);
      if (!file.startsWith(root)) throw Object.assign(new Error("forbidden"), { code: "ENOENT" });
      let info = await stat(file);
      if (info.isDirectory()) {
        file = join(file, "index.html");
        info = await stat(file);
      }
      const compressible = COMPRESSIBLE.has(extname(file));
      let body = cache.get(file);
      if (!body || body.mtime !== info.mtimeMs) {
        const raw = await readFile(file);
        body = {
          raw,
          gz: compressible ? gzipSync(raw, { level: 6 }) : null,
          mtime: info.mtimeMs,
          etag: `"${createHash("sha1").update(raw).digest("hex").slice(0, 20)}"`,
          modified: new Date(info.mtimeMs).toUTCString(),
        };
        if (compressible) {
          cache.set(file, body);
          if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
        }
      }
      const gzip = compressible && /\bgzip\b/.test(req.headers["accept-encoding"] ?? "") && body.raw.length >= gzipMin;
      const payload = gzip ? body.gz : body.raw;
      res.writeHead(200, {
        "content-type": TYPES[extname(file)] ?? "application/octet-stream",
        "content-length": payload.length,
        ...(gzip ? { "content-encoding": "gzip" } : {}),
        // typical CDN response headers
        "cache-control": [".html", ".js", ".css"].includes(extname(file))
          ? "no-cache"
          : "public, max-age=31536000, immutable",
        etag: body.etag,
        "last-modified": body.modified,
        date: new Date().toUTCString(),
        vary: "Accept-Encoding",
        age: String(1000 + Math.floor(Math.random() * 80000)),
        "x-cache": "Hit from cdn",
        "accept-ranges": "bytes",
        server: "cdn",
      });
      res.end(payload);
    } catch (err) {
      res.writeHead(err.code === "ENOENT" ? 404 : 500, { "content-type": "text/plain" });
      res.end(err.code === "ENOENT" ? "Not found" : String(err));
    }
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const root = process.argv[2] ?? "dist";
  const port = Number(process.argv[3] ?? 4443);
  const server = createStaticServer({ root, ...ensureCert() });
  server.listen(port, () => console.log(`Serving ${resolve(root)} at https://localhost:${port} (HTTP/2 + TLS)`));
}
