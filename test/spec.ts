// Runs the application's own RSpec suite, transpiled. Usage: spec.ts <out-dir> <rails-app> [file filter] [i/n]
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { loadFixtures } from "./fixtures.ts";
const [app, src, only, shard] = process.argv.slice(2);
const url = (f: string) => pathToFileURL(path.resolve(app, f)).href;
const { rb, load_schema } = await import(url("index.ts"));
const t0 = Date.now(), db = rb.establish_connection({ adapter: "pglite" });
await load_schema();
const fixture = loadFixtures(rb, path.join(src, "test/fixtures"), ["unified_restrictions", "unified_cards", "unified_printings"]);
const all = fs.readdirSync(path.resolve(app, "spec"), { recursive: true }).map((f) => "spec/" + String(f).replaceAll("\\", "/")).filter((f) => f.endsWith(".ts")).sort();
for (const f of all.filter((f) => f.includes("/support/"))) await import(url(f));
const [i, n] = (shard ?? "0/1").split("/").map(Number);
const files = all.filter((f) => f.endsWith("_spec.ts") && f.includes(only ?? "")).filter((_, k) => k % n === i);
for (const f of files) { rb.RSpec.at(f); await import(url(f)); }
const helpers = rb.safe_constantize("ApiHelpers");
const r = rb.RSpec.run({ includeByType: helpers ? { request: [helpers] } : {}, fixture, verbose: !!process.env.VERBOSE });
for (const x of r.failures) console.log(`FAIL ${x.file}\n     ${x.name}\n     ${x.error.replace(/\n/g, "\n     ")}`);
console.log(`${r.ran - r.failures.length}/${r.ran} examples from ${files.length} spec files pass${r.pending ? `, ${r.pending} pending` : ""} (${Date.now() - t0} ms)`);
db.close();
process.exit(r.failures.length || !r.ran ? 1 : 0);
