// Every generated RBI must be valid Ruby according to CRuby. Usage: rbi.ts <out-dir>...
import fs from "node:fs";
import path from "node:path";
import { wasm, DefaultRubyVM } from "./cruby.ts";
const { vm } = await DefaultRubyVM(wasm);
vm.eval("require 'js'");
let n = 0, bad = 0;
for (const out of process.argv.slice(2)) {
  const d = path.join(out, "sorbet/rbi/dsl");
  for (const f of fs.readdirSync(d)) {
    (globalThis as any).__src = fs.readFileSync(path.join(d, f), "utf8");
    const e = vm.eval("begin; RubyVM::InstructionSequence.compile(JS.global[:__src].to_s); ''; rescue SyntaxError => e; e.message; end").toString();
    n++; if (e) { bad++; console.log(`FAIL ${f}: ${e}`); }
  }
}
console.log(`${n - bad}/${n} generated RBI files are valid Ruby`);
process.exit(bad || !n ? 1 : 0);
