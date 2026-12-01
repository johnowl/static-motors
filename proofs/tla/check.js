// Model-checks proofs/tla/Publish.tla in three configurations and asserts the
// expected outcome of each: the original protocol is inconsistent, immutable
// files alone can strand a slow visitor, immutable files + start-over is correct.
//
//   npm run proofs:tla       (needs Java; TLA2TOOLS=/path/to/tla2tools.jar)

import { spawnSync } from "node:child_process";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const dir = new URL(".", import.meta.url).pathname;
const jar = process.env.TLA2TOOLS ?? join(homedir(), ".local/share/tla/tla2tools.jar");
if (!existsSync(jar)) {
  console.error(`tla2tools.jar not found at ${jar}: download it from https://github.com/tlaplus/tlaplus/releases`);
  process.exit(2);
}

const configs = [
  { name: "original", versioned: false, retry: false, expect: "Invariant Consistent is violated", meaning: "a visitor can mix files of two versions" },
  { name: "immutable files, no retry", versioned: true, retry: false, expect: "Temporal properties were violated", meaning: "a slow visitor can be left with a missing file" },
  { name: "immutable files + start over", versioned: true, retry: true, expect: "No error has been found", meaning: "consistent, and every visitor finishes loading" },
];

let ok = true;
for (const c of configs) {
  const cfg = join(dir, `${c.name.replace(/\W+/g, "-")}.cfg`);
  writeFileSync(cfg, `SPECIFICATION Spec
CONSTANTS
  MaxVersion = 6
  Keep = 2
  VersionedFiles = ${c.versioned ? "TRUE" : "FALSE"}
  Retry = ${c.retry ? "TRUE" : "FALSE"}
INVARIANT Consistent
PROPERTY EventuallyReady
`);
  const run = spawnSync("java", ["-XX:+UseParallelGC", "-cp", jar, "tlc2.TLC", "-config", cfg, "-workers", "auto", "-metadir", join(dir, "states"), "Publish.tla"], { cwd: dir });
  const out = run.stdout.toString();
  const states = out.match(/([\d,.]+) distinct states found/)?.[1] ?? "?";
  const pass = out.includes(c.expect);
  ok &&= pass;
  console.log(`${pass ? "✓" : "✗"} ${c.name.padEnd(30)} ${c.expect.padEnd(34)} (${states} states) — ${c.meaning}`);
  if (!pass) console.log(out.slice(-2000));
  rmSync(cfg, { force: true });
}
rmSync(join(dir, "states"), { recursive: true, force: true });
process.exit(ok ? 0 : 1);
