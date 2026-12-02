// Sending the published site elsewhere (the VPS) after each job.
//
//   PUBLISH_TARGET=publish@10.8.0.1:   (rsync destination; the server limits it to the site's folder)
//
// Everything but data/manifest.json goes first, the manifest last: a visitor
// never gets a manifest pointing at files that are not there yet. Runs inside
// the worker's busy section, so no job writes files while they are being sent.
// Symlinks (the photos folder, in a build without --copy-images) are sent as
// the files they point to. Without PUBLISH_TARGET nothing is sent.

import { spawn } from "node:child_process";

const run = (args) => new Promise((resolve, reject) => {
  const p = spawn("rsync", args, { stdio: ["ignore", "ignore", "pipe"] });
  let err = "";
  p.stderr.on("data", (d) => { err += d; });
  p.on("error", reject);
  p.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`rsync exited ${code}: ${err.trim().slice(0, 500)}`))));
});

export function siteSync(out, target = process.env.PUBLISH_TARGET) {
  if (!target) return null;
  const src = out.replace(/\/?$/, "/");
  const ssh = ["-e", process.env.PUBLISH_SSH ?? "ssh -o BatchMode=yes -o ConnectTimeout=10"];
  return async ({ checksum = false } = {}) => {
    const started = Date.now();
    const common = ["-a", "--copy-links", "--delay-updates", ...(checksum ? ["--checksum"] : []), ...ssh];
    await run([...common, "--delete-after", "--exclude", "/data/manifest.json", src, target]);
    await run([...common, `${src}data/manifest.json`, `${target}data/manifest.json`]);
    return Date.now() - started;
  };
}
