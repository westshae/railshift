// Loads Rails YAML fixtures the way ActiveRecord::FixtureSet does.
import fs from "node:fs";
import path from "node:path";
import { parse } from "yaml";

const T = new Array(256).fill(0).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc32 = (s: string) => { let c = 0xffffffff; for (const b of Buffer.from(s)) c = T[(c ^ b) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
export const identify = (label: string) => crc32(label) % (2 ** 30 - 1);
/** The only ERB these fixtures use. */
const erb = (s: string) => s.replace(/<%=\s*Time\.utc\(([\d,\s]+)\)\.to_fs\(:db\)\s*%>/g, (_m, a) => { const [y, m, d, h = 0, i = 0, x = 0] = a.split(",").map(Number); return new Date(Date.UTC(y, m - 1, d, h, i, x)).toISOString().slice(0, 19).replace("T", " "); });
const lit = (v: any, json = false): string => {
  if (v === null || v === undefined) return "NULL";
  // A bare YAML date is a Ruby Date, whose string form has no time part.
  if (v instanceof Date) v = v.toISOString().replace("T00:00:00.000Z", "");
  if (json) return `'${JSON.stringify(v).replace(/'/g, "''")}'`;
  if (Array.isArray(v)) return `'{${v.map((x) => (x === null ? "NULL" : `"${String(x).replace(/[\\"]/g, "\\$&")}"`)).join(",").replace(/'/g, "''")}}'`;
  return `'${String(v).replace(/'/g, "''")}'`;
};
export function loadFixtures(rb: any, dir: string, views: string[], now = "2026-03-26 00:00:00") {
  const db = rb.connection();
  const sql: string[] = ["BEGIN", "SET LOCAL session_replication_role = replica"];
  const ids: Record<string, Record<string, any>> = {};
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith(".yml")).sort()) {
    const text = erb(fs.readFileSync(path.join(dir, f), "utf8")), name = f.replace(/\.yml$/, "");
    if (/<%/.test(text)) throw new Error(`${f}: unsupported ERB`);
    const model = rb.safe_constantize(rb.classify(name)), table = model?.table_name() ?? name;
    const cols: any[] = db.columns(table), rows = parse(text, { version: "1.1", uniqueKeys: false }) ?? {};
    if (!cols.length) throw new Error(`${f}: no table ${table}`);
    for (const [label, r0] of Object.entries<any>(rows)) {
      const r: any = {};
      for (const [k, v] of Object.entries<any>(r0 ?? {})) {
        if (cols.some((c) => c.name === k)) { r[k] = typeof v === "string" ? v.replaceAll("$LABEL", label) : v; continue; }
        const fk = k + "_id", c = cols.find((x) => x.name === fk); // association name: resolves to the referenced label's id
        if (!c) throw new Error(`${f}: ${label}.${k} is not a column of ${table}`);
        r[fk] = c.type === "integer" ? identify(String(v)) : v;
      }
      const id = cols.find((c) => c.name === "id");
      if (id && !("id" in r) && id.type === "integer") r.id = identify(label);
      for (const t of ["created_at", "updated_at"]) if (cols.some((c) => c.name === t) && !(t in r)) r[t] = now;
      if (model && "id" in r) (ids[name] ??= {})[label] = [model, r.id];
      sql.push(`INSERT INTO "${table}" (${Object.keys(r).map((k) => `"${k}"`).join(", ")}) VALUES (${Object.entries(r).map(([k, v]) => lit(v, cols.find((c) => c.name === k)!.type === "json")).join(", ")})`);
    }
  }
  db.exec([...sql, "COMMIT", ...views.map((v) => `REFRESH MATERIALIZED VIEW ${v}`)].join(";\n"));
  /** `cards(:hedge_fund)` in a spec. */
  return (table: string, label: string) => { const e = ids[table]?.[label]; return e ? e[0].find(e[1]) : undefined; };
}
