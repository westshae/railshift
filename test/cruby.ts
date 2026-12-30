// Real CRuby 3.4 (WebAssembly) and the real sorbet-runtime gem, as oracles.
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
// The "browser" build brings its own WASI; the "node" one needs parts of node:wasi that Bun lacks.
export { DefaultRubyVM } from "@ruby/wasm-wasi/dist/browser";
const here = import.meta.dirname;
export const wasm = await WebAssembly.compile(fs.readFileSync(path.join(here, "../node_modules/@ruby/3.4-wasm-wasi/dist/ruby+stdlib.wasm")));

const V = "0.6.13820", SHA = "baff6b72f12a6eb2b751c8dacc88b2d84ffad51d5eceaec0eb49b85409d0a4e5";
/** Downloads the gem once and returns its lib directory. */
export async function sorbetRuntime(): Promise<string> {
  const dir = path.join(here, ".cache", `sorbet-runtime-${V}`), lib = path.join(dir, "lib");
  if (fs.existsSync(lib)) return lib;
  const b = Buffer.from(await (await fetch(`https://rubygems.org/downloads/sorbet-runtime-${V}.gem`)).arrayBuffer());
  if (createHash("sha256").update(b).digest("hex") !== SHA) throw new Error("sorbet-runtime: checksum mismatch");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "g.gem"), b);
  for (const a of [["xf", "g.gem"], ["xzf", "data.tar.gz"]]) { const r = spawnSync("tar", a, { cwd: dir, encoding: "utf8" }); if (r.status) throw new Error(r.stderr); }
  return lib;
}
