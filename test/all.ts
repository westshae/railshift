// Runs every check. Independent ones run side by side, a few at a time and at low priority.
//   NRDB=<checkout of netrunnerdb-api-server>            its RSpec suite and type check
//   NRDB_RECORDED=<the same repository at 3897df93>      its recorded Rails responses
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
const root = path.join(import.meta.dirname, ".."), at = (p: string) => path.join(root, p);
const app = process.env.NRDB ?? at("../vendor/nrdb"), rec = process.env.NRDB_RECORDED ?? at("../vendor/nrdb-recorded");
type Step = [name: string, args: string[]];
const cli = (src: string, out: string, ...x: string[]): Step => [`build ${path.basename(out)}`, ["src/cli.ts", "build", src, "--out", out, ...x]];
const check = (out: string): Step => [`bun check ${path.basename(out)}`, ["check", "--no-script", "-p", out]];
// Each chain is sequential; chains are independent and use their own output folders.
const chains: Step[][][] = [
  [[["ruby", ["test/ruby.ts"]]], [check("out/ruby")]],
  [[cli("test/apps/blog", "out/blog")], [["blog over HTTP", ["test/blog.ts", "out/blog"]]], [["types", ["test/types.ts", "out/blog"]]], [["rbi", ["test/rbi.ts", "out/blog"]]]],
];
if (fs.existsSync(rec)) chains.push([[cli(rec, "out/nrdb-recorded")], [["recorded responses", ["test/conformance.ts", "out/nrdb-recorded", rec]]]]); else console.log(`skipped: recorded responses (${rec} not found)`);
if (fs.existsSync(app)) {
  chains.push([[cli(app, "out/nrdb")], [check("out/nrdb"), ["rbi nrdb", ["test/rbi.ts", "out/nrdb"]]]]);
  chains.push([[cli(app, "out/nrdb-spec", "--spec")], ["libraries", "resources", "requests"].map((d): Step => [`rspec ${d}`, ["test/spec.ts", "out/nrdb-spec", app, `spec/${d}/`]])]);
} else console.log(`skipped: nrdb specs (${app} not found)`);

const max = Math.max(2, Math.min(6, os.availableParallelism() >> 1));
let live = 0, failed = 0;
const queue: (() => void)[] = [];
const run = async ([name, args]: Step): Promise<boolean> => {
  if (live >= max) await new Promise<void>((ok) => queue.push(ok)); else live++;
  const t = Date.now(), p = spawn(process.execPath, args, { cwd: root });
  try { os.setPriority(p.pid!, os.constants.priority.PRIORITY_LOW); } catch { /* already gone */ }
  let o = "";
  p.stdout.on("data", (d) => (o += d)); p.stderr.on("data", (d) => (o += d));
  const code = await new Promise((ok) => p.on("close", ok));
  const next = queue.shift(); if (next) next(); else live--;
  const L = o.trimEnd().split("\n"), sum = name.startsWith("build") ? L.find((l) => / files, /.test(l)) : L.at(-1);
  if (code) failed++;
  console.log(`${code ? "FAIL" : "ok  "} ${name} (${((Date.now() - t) / 1000).toFixed(1)}s): ${sum || "no errors"}${code ? "\n" + L.slice(0, 40).join("\n") : ""}`);
  return !code;
};
await Promise.all(chains.map(async (c) => { for (const stage of c) if ((await Promise.all(stage.map(run))).includes(false)) return; }));
console.log(failed ? `${failed} step(s) failed` : "all checks passed");
process.exit(failed ? 1 : 0);
