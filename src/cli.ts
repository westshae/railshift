#!/usr/bin/env bun
import fs from "node:fs";
import path from "node:path";
import { build, write, generateRbi, specFiles, type BuildResult } from "./build.ts";

const [cmd, root, ...rest] = process.argv.slice(2);
const flag = (n: string) => { const i = rest.indexOf("--" + n); return i < 0 ? undefined : rest[i + 1]; };
if (!["build", "check", "rbi"].includes(cmd ?? "") || !root) {
  console.error(`usage: railshift build <rails-app> --out <dir> [--no-rbi] [--spec]   transpile (--spec: RSpec files too)
       railshift check <rails-app>                          report what cannot be transpiled
       railshift rbi   <rails-app> --out <dir>              Tapioca-style DSL RBIs from the schema`);
  process.exit(2);
}
if (!fs.existsSync(path.join(root, "app"))) { console.error(`${root} does not look like a Rails app (no app/ directory)`); process.exit(2); }
const out = path.resolve(flag("out") ?? path.join("out", path.basename(path.resolve(root))));
function report(r: BuildResult): number {
  const ds = r.project.diagnostics, n = (s: string) => ds.filter((d) => d.severity === s).length;
  for (const d of ds.filter((d) => d.severity !== "note" || rest.includes("--verbose"))) console.log(`${d.severity}[${d.code}] ${d.file}${d.line ? ":" + d.line : ""}: ${d.message}`);
  const t = r.stats.direct + r.stats.dynamic;
  console.log(`${r.files.size} files, ${n("error")} errors, ${n("warning")} warnings, ${n("note")} notes; ${r.project.stats.sigs} sigs and ${r.project.stats.rbiMethods} RBI methods read; ${t ? Math.round((100 * r.stats.direct) / t) : 100}% of method calls emitted as direct calls`);
  return n("error");
}
const specs = rest.includes("--spec") ? specFiles(root) : [];
let r = build(root, { extra: specs });
if (cmd === "check") process.exit(report(r) ? 1 : 0);
write(r, out);
if (cmd === "rbi" || (!rest.includes("--no-rbi") && r.files.has("db/schema.ts"))) {
  const made = await generateRbi(r, out);
  if (cmd === "rbi") { console.log(`${made.length} RBI files in ${path.join(out, "sorbet/rbi/dsl")}`); process.exit(0); }
  r = build(root, { extra: specs, rbiDirs: [path.join(out, "sorbet/rbi/dsl")] });
  write(r, out);
}
const errors = report(r);
console.log(`wrote ${out}`);
process.exit(errors ? 1 : 0);
