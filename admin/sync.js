// Sending the published site elsewhere (the VPS) after each job.
//
//   PUBLISH_TARGET=publish@10.8.0.1:   (rsync destination; the server limits it to the site's folder)
//
// Two ways:
//   incremental  only the files written since the last send (found by their
//                modification time), with no deletions: one round trip for a
//                typical change instead of comparing 200,000 files;
//   full         everything compared (by size and time, or by content the
//                first time), and files gone here are deleted there.
// Either way data/manifest.json goes last: a visitor never gets a manifest
// pointing at files that are not there yet. Runs inside the worker's busy
// section, so no job writes files while they are being sent. Symlinks (the
// photos folder, in a build without --copy-images) are sent as the files they
// point to. Without PUBLISH_TARGET nothing is sent.

import { spawn } from "node:child_process";
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";

const MANIFEST = "data/manifest.json";

const run = (args, input) => new Promise((resolve, reject) => {
  const p = spawn("rsync", args, { stdio: [input === undefined ? "ignore" : "pipe", "ignore", "pipe"] });
  let err = "";
  p.stderr.on("data", (d) => { err += d; });
  p.on("error", reject);
  p.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`rsync exited ${code}: ${err.trim().slice(0, 500)}`))));
  if (input !== undefined) p.stdin.end(input);
});

/** Paths (relative to root) of files modified at or after `since`, following symlinked folders. */
export async function changedSince(root, since) {
  const found = [];
  async function walk(dir, rel) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      const relPath = rel ? `${rel}/${entry.name}` : entry.name;
      const info = entry.isSymbolicLink() ? await stat(path).catch(() => null) : null;
      if (entry.isDirectory() || info?.isDirectory()) {
        await walk(path, relPath);
      } else if (entry.isFile() || info?.isFile()) {
        const { mtimeMs } = info ?? (await stat(path));
        if (mtimeMs >= since && relPath !== MANIFEST) found.push(relPath);
      }
    }
  }
  await walk(root, "");
  return found;
}

export function siteSync(out, target = process.env.PUBLISH_TARGET) {
  if (!target) return null;
  const src = out.replace(/\/?$/, "/");
  const ssh = ["-e", process.env.PUBLISH_SSH ?? "ssh -o BatchMode=yes -o ConnectTimeout=10"];
  /** { full, checksum, since } → { ms, mode, files } */
  return async ({ full = true, checksum = false, since = 0 } = {}) => {
    const started = Date.now();
    const common = ["-a", "--copy-links", "--delay-updates", ...(checksum ? ["--checksum"] : []), ...ssh];
    let files = null;
    if (full) {
      await run([...common, "--delete-after", "--exclude", `/${MANIFEST}`, src, target]);
    } else {
      files = await changedSince(out, since);
      if (files.length) await run([...common, "--files-from=-", src, target], files.join("\n") + "\n");
    }
    await run([...common, `${src}${MANIFEST}`, `${target}${MANIFEST}`]);
    return { ms: Date.now() - started, mode: full ? "full" : "incremental", files: files?.length ?? null };
  };
}
