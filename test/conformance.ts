// Replays requests recorded from the real Rails app and compares every byte of
// structure: key order, values, types, status and content type.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { loadFixtures } from "./fixtures.ts";

const [app, src, only] = process.argv.slice(2);
const { rb, load_schema } = await import(pathToFileURL(path.resolve(app, "index.ts")).href);
const t0 = Date.now(), db = rb.establish_connection({ adapter: "pglite" });
await load_schema();
loadFixtures(rb, path.join(src, "test/fixtures"), ["unified_restrictions", "unified_cards", "unified_printings"]);

const files = fs.readdirSync(path.join(src, "doc/api"), { recursive: true }).map(String).filter((f) => /[\\/].*\.json$/.test(f)).sort();
let pass = 0, fail = 0, order = 0, times = 0, n = 0;
const stamp = /^\d{4}-\d\d-\d\dT/;
function diff(a: any, b: any, at = ""): string | null {
  if (a === b) return null;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return `${at}: ${a.length} items expected, got ${b.length}`;
    for (let i = 0; i < a.length; i++) { const d = diff(a[i], b[i], `${at}[${i}]`); if (d) return d; }
    return null;
  }
  if (a && b && typeof a === "object" && typeof b === "object" && !Array.isArray(a) && !Array.isArray(b)) {
    const ka = Object.keys(a), kb = Object.keys(b);
    if (ka.join() !== kb.join()) return `${at}: keys [${ka}] expected, got [${kb}]`;
    for (const k of ka) {
      // Fixtures without timestamps got the wall clock of the recording machine.
      if (/^(created|updated)_at$/.test(k) && a[k] !== b[k] && stamp.test(a[k]) && stamp.test(b[k]) && b[k].startsWith("2026-03-26T00:00:00")) continue;
      const d = diff(a[k], b[k], `${at}.${k}`); if (d) return d;
    }
    return null;
  }
  return `${at}: expected ${JSON.stringify(a)?.slice(0, 200)}, got ${JSON.stringify(b)?.slice(0, 200)}`;
}
// SQL without ORDER BY promises no row order, so those responses are compared as sets.
const deepSort = (x: any): any => (Array.isArray(x) ? x.map(deepSort).sort((p, q) => (JSON.stringify(p) < JSON.stringify(q) ? -1 : 1)) : x && typeof x === "object" ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, /^(created|updated)_at$/.test(k) && !/T12:00:00/.test(x[k]) ? "t" : deepSort(x[k])])) : x);
const unordered = (qs: string[]) => qs.some((q) => /^SELECT/.test(q) && !/ORDER BY/.test(q) && !/LIMIT 1$/.test(q) && !/^SELECT (DISTINCT )?(COUNT|1)/.test(q));
for (const f of files) {
  if (only && !f.includes(only)) continue;
  for (const r of JSON.parse(fs.readFileSync(path.join(src, "doc/api", f), "utf8")).requests) {
    n++;
    const log: string[] = []; db.log = log;
    const res = rb.dispatch(r.request_method, r.request_path, r.request_headers, r.request_body ?? "");
    const want = JSON.parse(r.response_body);
    let got: any; try { got = JSON.parse(res.body()); } catch { got = res.body(); }
    let d = res.status() !== r.response_status ? `status ${r.response_status} expected, got ${res.status()} ${rb.lastException?.full_message?.() ?? ""}\n${(rb.lastException?.stack ?? "").split("\n").slice(1, 6).join("\n")}` : diff(want, got, "");
    if (!d && res.content_type() !== r.response_content_type) d = `content type ${r.response_content_type} expected, got ${res.content_type()}`;
    if (d && res.status() === r.response_status && unordered(log) && !diff(deepSort(want), deepSort(got))) { order++; if (process.env.VERBOSE) console.log(`order ${f}: ${d}`); d = null; }
    if (!d) times += (res.body().match(/"(created|updated)_at":"2026-03-26T00:00:00/g) ?? []).length;
    if (d) { fail++; console.log(`FAIL ${f}\n     ${r.request_method} ${r.request_path.slice(0, 150)}\n     ${d}`); } else pass++;
  }
}
console.log(`${pass}/${n} recorded Rails responses reproduced, ${fail} differ; ${order} of those contain rows from SQL without ORDER BY and were compared as sets; ${times} timestamps depend on the recording clock and were skipped (${Date.now() - t0} ms, ${db.queries} queries)`);
db.close();
process.exit(fail ? 1 : 0);
