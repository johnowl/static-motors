// Sending the published site elsewhere (the VPS) after each job.
//
//   PUBLISH_TARGET=publish@10.8.0.1:   (rsync destination; the server limits it to the site's folder)
//
// Two ways:
//   incremental  only the files the jobs wrote since the last send (the
//                publisher records them), with no deletions: one round trip
//                for a typical change instead of comparing 200,000 files;
//   full         everything compared (by size and time, or by content the
//                first time), and files gone here are deleted there.
// Either way data/manifest.json goes last: a visitor never gets a manifest
// pointing at files that are not there yet. Runs inside the worker's busy
// section, so no job writes files while they are being sent. Symlinks (the
// photos folder, in a build without --copy-images) are sent as the files they
// point to. Without PUBLISH_TARGET nothing is sent.

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";

const MANIFEST = "data/manifest.json";

const run = (args, input) => new Promise((resolve, reject) => {
  const p = spawn("rsync", args, { stdio: [input === undefined ? "ignore" : "pipe", "ignore", "pipe"] });
  let err = "";
  p.stderr.on("data", (d) => { err += d; });
  p.on("error", reject);
  p.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`rsync exited ${code}: ${err.trim().slice(0, 500)}`))));
  if (input !== undefined) p.stdin.end(input);
});

export function siteSync(out, target = process.env.PUBLISH_TARGET) {
  if (!target) return null;
  const src = out.replace(/\/?$/, "/");
  const ssh = ["-e", process.env.PUBLISH_SSH ?? "ssh -o BatchMode=yes -o ConnectTimeout=10"];
  /** { full, checksum, files } → { ms, mode, files } (files: paths inside the site, for an incremental send) */
  return async ({ full = true, checksum = false, files = null } = {}) => {
    const started = Date.now();
    const common = ["-a", "--copy-links", "--delay-updates", ...(checksum ? ["--checksum"] : []), ...ssh];
    if (full || !files) {
      await run([...common, "--delete-after", "--exclude", `/${MANIFEST}`, src, target]);
    } else {
      // a file written and then removed by a later job is simply skipped
      const present = [...new Set(files)].filter((f) => existsSync(src + f));
      if (present.length) await run([...common, "--files-from=-", src, target], present.join("\n") + "\n");
    }
    await run([...common, `${src}${MANIFEST}`, `${target}${MANIFEST}`]);
    return { ms: Date.now() - started, mode: full || !files ? "full" : "incremental", files: full || !files ? null : files.length };
  };
}
