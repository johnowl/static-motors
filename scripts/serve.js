// Tiny static file server for local testing (gzip like a real CDN would).
//
//   node scripts/serve.js dist 4173
//
// Also used by the admin panel (admin/server.js) to serve the site it publishes.

import { createServer } from "node:http";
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

export function serveStatic(rootDir, port) {
  const root = resolve(rootDir);
  const cache = new Map();
  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://localhost");
      let path = normalize(decodeURIComponent(url.pathname)).replace(/^(\.\.[/\\])+/, "");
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
        body = { raw, gz: compressible ? gzipSync(raw, { level: 6 }) : null, mtime: info.mtimeMs };
        if (compressible) {
          cache.set(file, body);
          if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
        }
      }
      const gzip = compressible && /\bgzip\b/.test(req.headers["accept-encoding"] ?? "");
      res.writeHead(200, {
        "Content-Type": TYPES[extname(file)] ?? "application/octet-stream",
        "Cache-Control": "no-cache",
        ...(gzip ? { "Content-Encoding": "gzip" } : {}),
      });
      res.end(gzip ? body.gz : body.raw);
    } catch (err) {
      res.writeHead(err.code === "ENOENT" ? 404 : 500, { "Content-Type": "text/plain" });
      res.end(err.code === "ENOENT" ? "Not found" : String(err));
    }
  }).listen(port, () => console.log(`Serving ${root} at http://localhost:${port}`));
}

if (import.meta.url === `file://${process.argv[1]}`) serveStatic(process.argv[2] ?? "dist", Number(process.argv[3] ?? 4173));
