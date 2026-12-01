// Bundles the site's JavaScript into one file: dist/app.js.
//
//   node scripts/bundle.js [out]       (build.js calls bundle(out))
//
// One file instead of seven modules: fewer requests, and a failed download can
// be retried as a whole (browsers remember a failed module import for the life
// of the page, so a module graph cannot be retried piece by piece).

import { buildSync } from "esbuild";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export function bundle(out) {
  buildSync({
    entryPoints: ["site/app.js"],
    bundle: true,
    format: "esm",
    target: "es2020",
    outfile: join(out, "app.js"),
    legalComments: "inline", // thumbhash: MIT, Evan Wallace
    logLevel: "warning",
  });
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) bundle(process.argv[2] ?? "dist");
