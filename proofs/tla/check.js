// Model-checks the TLA+ models and asserts the expected outcome of each variant:
//   Publish.tla  data versions: the original protocol is inconsistent, immutable
//                files alone can strand a slow visitor, immutable files +
//                start-over is correct.
//   Deploy.tla   code versions: a fixed-name app.js mixes versions; hashed
//                assets + a format check + reload is correct, even when the
//                deploy deletes and rebuilds files in place.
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
  { spec: "Publish", name: "original", constants: { VersionedFiles: false, Retry: false }, expect: "Invariant Consistent is violated", meaning: "a visitor can mix files of two versions" },
  { spec: "Publish", name: "immutable files, no retry", constants: { VersionedFiles: true, Retry: false }, expect: "Temporal properties were violated", meaning: "a slow visitor can be left with a missing file" },
  { spec: "Publish", name: "immutable files + start over", constants: { VersionedFiles: true, Retry: true }, expect: "No error has been found", meaning: "consistent, and every visitor finishes loading" },
  { spec: "Deploy", name: "fixed-name app.js (today)", constants: { HashedAssets: false, FormatCheck: false, AtomicDeploy: true, Reload: false }, expect: "Invariant Compatible is violated", meaning: "cached HTML runs with new code" },
  { spec: "Deploy", name: "hashed assets only", constants: { HashedAssets: true, FormatCheck: false, AtomicDeploy: true, Reload: false }, expect: "Invariant Compatible is violated", meaning: "old code reads a new data format" },
  { spec: "Deploy", name: "format check only", constants: { HashedAssets: false, FormatCheck: true, AtomicDeploy: true, Reload: false }, expect: "Invariant Compatible is violated", meaning: "new code runs in cached HTML" },
  { spec: "Deploy", name: "hashed + check, no reload", constants: { HashedAssets: true, FormatCheck: true, AtomicDeploy: true, Reload: false }, expect: "Temporal properties were violated", meaning: "a pruned asset strands the visitor" },
  { spec: "Deploy", name: "hashed + check + reload", constants: { HashedAssets: true, FormatCheck: true, AtomicDeploy: true, Reload: true }, expect: "No error has been found", meaning: "always one version, always loads" },
  { spec: "Deploy", name: "same, rebuilt in place", constants: { HashedAssets: true, FormatCheck: true, AtomicDeploy: false, Reload: true }, expect: "No error has been found", meaning: "also with rm -rf + build" },
];
const bounds = { Publish: "  MaxVersion = 6\n  Keep = 2", Deploy: "  MaxCode = 4" };
const props = { Publish: "INVARIANT Consistent\nPROPERTY EventuallyReady", Deploy: "INVARIANT Compatible\nPROPERTY EventuallyOk" };

let ok = true;
for (const c of configs) {
  const cfg = join(dir, `${c.spec}-${c.name.replace(/\W+/g, "-")}.cfg`);
  const constants = Object.entries(c.constants).map(([k, v]) => `  ${k} = ${v ? "TRUE" : "FALSE"}`).join("\n");
  writeFileSync(cfg, `SPECIFICATION Spec\nCONSTANTS\n${bounds[c.spec]}\n${constants}\n${props[c.spec]}\n`);
  const run = spawnSync("java", ["-XX:+UseParallelGC", "-cp", jar, "tlc2.TLC", "-config", cfg, "-workers", "auto", "-metadir", join(dir, "states", String(configs.indexOf(c))), `${c.spec}.tla`], { cwd: dir }); // one metadir per run: TLC names runs by the second
  const out = run.stdout.toString();
  const states = out.match(/([\d,.]+) distinct states found/)?.[1] ?? "?";
  const pass = out.includes(c.expect);
  ok &&= pass;
  console.log(`${pass ? "✓" : "✗"} ${(c.spec + ": " + c.name).padEnd(40)} ${c.expect.padEnd(34)} (${states} states) — ${c.meaning}`);
  if (!pass) console.log(out.slice(-2000) || run.stderr.toString().slice(-2000));
  rmSync(cfg, { force: true });
}
rmSync(join(dir, "states"), { recursive: true, force: true });
process.exit(ok ? 0 : 1);
