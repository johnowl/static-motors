// Releases and channels.
//
// A release is an immutable snapshot of what a channel shows: the Liquid
// templates, the static files of site/, and the code assets built from them
// (app.<hash>.js bundled with src/, styles.<hash>.css). Its id is the hash of
// all of that, so the same templates and code always make the same release.
//
// A channel is a release published under a path prefix of the same site:
//
//   production  /        the release named by its git commit in channels.json
//   beta        /beta/   the working tree (noindex)
//
// Both channels read the same data (manifest, index, cards, photos at the
// site root): data events reach both, each rendered with its own templates.
// A template change is published to beta first; approving it points
// production at the very same release (channels.json gets the commit, so a
// CI build publishes the same thing).

import { buildSync } from "esbuild";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";

export const REPO = resolve(new URL("..", import.meta.url).pathname);
const hashOf = (bytes) => createHash("sha256").update(bytes).digest("hex").slice(0, 10);
const git = (...args) => execFileSync("git", ["-C", REPO, ...args], { encoding: "utf8" }).trim();

export const DEFAULT_CHANNELS = { production: { ref: "worktree", prefix: "" } };

export function loadChannels(file = join(REPO, "channels.json")) {
  if (!existsSync(file)) return structuredClone(DEFAULT_CHANNELS);
  return JSON.parse(readFileSync(file, "utf8")).channels;
}

export function saveChannels(channels, file = join(REPO, "channels.json")) {
  writeFileSync(file, JSON.stringify({ channels }, null, 2) + "\n");
}

/** "../" for every directory level of a channel prefix ("beta/" → "../"). */
export const upFrom = (prefix = "") => "../".repeat(prefix.split("/").filter(Boolean).length);

function files(dir, base = dir) {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path, base) : [relative(base, path)];
  }).sort();
}

/** Where a release's sources come from: the working tree, a directory, or a git commit. */
function checkout(channel) {
  if (channel.source) return { src: resolve(channel.source), sha: null, dirty: true, cleanup: () => {} };
  if (channel.ref === "worktree") {
    let sha = null;
    let dirty = true;
    try {
      sha = git("rev-parse", "HEAD");
      dirty = git("status", "--porcelain", "--", "templates", "site", "src") !== "";
    } catch {
      // not a git checkout
    }
    return { src: REPO, sha, dirty, cleanup: () => {} };
  }
  const sha = git("rev-parse", "--verify", `${channel.ref}^{commit}`);
  const src = mkdtempSync(join(tmpdir(), "release-"));
  const tar = execFileSync("git", ["-C", REPO, "archive", "--format=tar", sha, "templates", "site", "src"], { maxBuffer: 1 << 28 });
  execFileSync("tar", ["-x", "-C", src], { input: tar });
  return { src, sha, dirty: false, cleanup: () => rmSync(src, { recursive: true, force: true }) };
}

/**
 * Builds (or reuses) the release a channel points to, under cacheDir/<id>/:
 *   templates/  static/  app.<hash>.js  styles.<hash>.css  release.json
 */
export function materialize(channel, { cacheDir }) {
  const { src, sha, dirty, cleanup } = checkout(channel);
  try {
    const js = buildSync({
      entryPoints: [join(src, "site/app.js")],
      bundle: true,
      format: "esm",
      target: "es2020",
      write: false,
      absWorkingDir: src, // paths in the bundle are relative to the sources: same release from a commit or a checkout
      nodePaths: [join(REPO, "node_modules")],
      legalComments: "inline", // thumbhash: MIT, Evan Wallace
      logLevel: "warning",
    }).outputFiles[0].contents;
    const css = readFileSync(join(src, "site/styles.css"));
    const assets = { app: `app.${hashOf(js)}.js`, css: `styles.${hashOf(css)}.css` };
    const templates = Object.fromEntries(files(join(src, "templates")).map((f) => [f, hashOf(readFileSync(join(src, "templates", f)))]));
    const statics = files(join(src, "site")).filter((f) => !/\.(js|css)$/.test(f));
    const formatSource = existsSync(join(src, "src/format.js")) ? readFileSync(join(src, "src/format.js"), "utf8") : "";
    const format = Number(formatSource.match(/FORMAT\s*=\s*(\d+)/)?.[1] ?? 1);
    const id = hashOf(JSON.stringify({ templates, assets, statics: statics.map((f) => [f, hashOf(readFileSync(join(src, "site", f)))]) }));

    const dir = join(cacheDir, id);
    const meta = { id, ref: channel.ref, sha, dirty, format, assets, templates, created: new Date().toISOString() };
    if (!existsSync(join(dir, "release.json"))) {
      const tmp = `${dir}.tmp-${process.pid}`;
      rmSync(tmp, { recursive: true, force: true });
      mkdirSync(tmp, { recursive: true });
      cpSync(join(src, "templates"), join(tmp, "templates"), { recursive: true });
      for (const f of statics) cpSync(join(src, "site", f), join(tmp, "static", f));
      writeFileSync(join(tmp, assets.app), js);
      writeFileSync(join(tmp, assets.css), css);
      writeFileSync(join(tmp, "release.json"), JSON.stringify(meta, null, 2));
      rmSync(dir, { recursive: true, force: true });
      cpSync(tmp, dir, { recursive: true });
      rmSync(tmp, { recursive: true, force: true });
    }
    return openRelease(dir);
  } finally {
    cleanup();
  }
}

/** A release already on disk. */
export function openRelease(dir) {
  const meta = JSON.parse(readFileSync(join(dir, "release.json"), "utf8"));
  return { ...meta, dir, templatesDir: join(dir, "templates") };
}

/**
 * Copies a release's public files into a channel's directory: code assets,
 * static files and a public release.json (what the channel is running).
 * Legacy app.js / styles.css aliases are written for the root channel only.
 */
export function installRelease(release, channelDir, { legacyAliases = false } = {}) {
  mkdirSync(channelDir, { recursive: true });
  if (existsSync(join(release.dir, "static"))) cpSync(join(release.dir, "static"), channelDir, { recursive: true });
  for (const name of Object.values(release.assets)) cpSync(join(release.dir, name), join(channelDir, name));
  if (legacyAliases) {
    cpSync(join(release.dir, release.assets.app), join(channelDir, "app.js"));
    cpSync(join(release.dir, release.assets.css), join(channelDir, "styles.css"));
  }
  const { id, sha, format, assets, created } = release;
  writeFileSync(join(channelDir, "release.json"), JSON.stringify({ id, sha, format, assets, created }));
}

/** Template files that differ between two releases. */
export function changedTemplates(a, b) {
  const names = new Set([...Object.keys(a?.templates ?? {}), ...Object.keys(b?.templates ?? {})]);
  return [...names].filter((f) => a?.templates?.[f] !== b?.templates?.[f]).sort();
}
