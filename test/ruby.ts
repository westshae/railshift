// Differential test: each file in test/ruby/lib runs in real CRuby (WebAssembly
// build) and, transpiled, in Bun. Their output must be identical.
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { wasm, DefaultRubyVM, sorbetRuntime } from "./cruby.ts";
import { build, write } from "../src/build.ts";

const here = import.meta.dirname, only = process.argv[2], out = path.join(here, "../out/ruby");
const gem = await sorbetRuntime();
const r = build(path.join(here, "ruby"));
write(r, out);
let bad = 0, n = 0, total = 0;
for (const d of r.project.diagnostics) if (d.severity === "error") console.log(`${d.severity}[${d.code}] ${d.file}:${d.line}: ${d.message}`);
for (const f of r.project.files.map((x) => x.path).filter((x) => x.includes(only ?? ""))) {
  n++;
  const { vm } = await DefaultRubyVM(wasm);
  const src = fs.readFileSync(path.join(here, "ruby", f), "utf8");
  const files: Record<string, string> = {};
  if (/sorbet-runtime/.test(src) && fs.existsSync(gem)) for (const g of fs.readdirSync(gem, { recursive: true }).map(String)) if (g.endsWith(".rb")) files[g.replaceAll("\\", "/")] = fs.readFileSync(path.join(gem, g), "utf8");
  vm.eval("require 'js'; require 'stringio'; $stdout = StringIO.new");
  // The WASI build has no writable disk here, so gem files are served from memory.
  (globalThis as any).__src = src; (globalThis as any).__files = JSON.stringify(files);
  const want = vm.eval(`
    require 'json'
    GEM = JSON.parse(JS.global[:__files].to_s)
    LOADED = {}
    module Kernel
      alias __require require
      def require(n)
        k = GEM.key?(n) ? n : "#{n}.rb"
        return __require(n) unless GEM.key?(k)
        return false if LOADED[k]
        LOADED[k] = true
        TOPLEVEL_BINDING.eval(GEM[k], "/gem/#{k}")
        true
      end
      def require_relative(n)
        dir = File.dirname(caller_locations(1, 1).first.path.delete_prefix('/gem/'))
        require(File.expand_path(n, "/#{dir}").delete_prefix('/'))
      end
    end
    begin
      TOPLEVEL_BINDING.eval(JS.global[:__src].to_s, 'main.rb')
    rescue Exception => e
      puts "CRASH #{e.class}: #{e.message}", e.backtrace.first(5)
    end
    $stdout.string`).toString();
  const js = spawnSync(process.execPath, ["-e", `try { await import(${JSON.stringify(pathToFileURL(path.join(out, f.replace(/\.rb$/, ".ts"))).href)}); } catch (e) { console.log("CRASH " + (e.full_message?.() ?? e.stack), (e.stack ?? "").split("\\n").slice(1, 6).join("\\n")); }`], { encoding: "utf8" });
  const a = want.split("\n"), b = (js.stdout + js.stderr).split("\n");
  let miss = 0;
  a.forEach((l, i) => { if (l !== b[i]) { if (miss++ < 12) console.log(`  ${f} line ${i + 1}\n    ruby: ${l.slice(0, 260)}\n    ts:   ${(b[i] ?? "(missing)").slice(0, 260)}`); } });
  total += a.length - 1;
  if (miss || b.length !== a.length) bad++;
  console.log(`${miss ? "FAIL" : "ok  "} ${f}: ${a.length - 1 - miss}/${a.length - 1} output lines identical to CRuby`);
}
console.log(`${n - bad}/${n} files identical (${total} lines)`);
process.exit(bad ? 1 : 0);
