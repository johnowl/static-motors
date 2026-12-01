// Builds the site's code assets with content-hashed names:
//
//   app.<hash>.js      site/app.js + src/*.js + thumbhash, bundled (esbuild)
//   styles.<hash>.css  site/styles.css
//
// A hashed name never changes meaning, so a page always runs the code and the
// styles it was built with, whatever a browser or CDN has cached (proofs/tla/
// Deploy.tla: HashedAssets). One bundle instead of seven modules also means a
// failed download can be retried as a whole.
//
// app.js and styles.css are also written, for pages cached from before hashed
// names existed (HTML is cached for up to 10 minutes); nothing new uses them.

import { buildSync } from "esbuild";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const hashOf = (bytes) => createHash("sha256").update(bytes).digest("hex").slice(0, 10);

/** Writes the assets into `out`; returns their published names. */
export function bundle(out) {
  const result = buildSync({
    entryPoints: ["site/app.js"],
    bundle: true,
    format: "esm",
    target: "es2020",
    write: false,
    legalComments: "inline", // thumbhash: MIT, Evan Wallace
    logLevel: "warning",
  });
  const js = result.outputFiles[0].contents;
  const css = readFileSync("site/styles.css");
  const assets = { app: `app.${hashOf(js)}.js`, css: `styles.${hashOf(css)}.css` };
  writeFileSync(join(out, assets.app), js);
  writeFileSync(join(out, assets.css), css);
  writeFileSync(join(out, "app.js"), js); // legacy names (see above)
  writeFileSync(join(out, "styles.css"), css);
  return assets;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) console.log(bundle(process.argv[2] ?? "dist"));
