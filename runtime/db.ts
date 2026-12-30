import { MessageChannel, Worker, receiveMessageOnPort } from "node:worker_threads";
import { exc, StandardError, Time, RDate_, register } from "./db_types.ts";

export class ActiveRecordError extends StandardError {}
export class StatementInvalid extends ActiveRecordError {}
export class RecordNotUnique extends StatementInvalid {}
register("ActiveRecord::ActiveRecordError", ActiveRecordError); register("ActiveRecord::StatementInvalid", StatementInvalid); register("ActiveRecord::RecordNotUnique", RecordNotUnique);

export type ColumnType = "string" | "integer" | "float" | "decimal" | "boolean" | "date" | "datetime" | "json" | "uuid" | "binary";
export interface Column { name: string; type: ColumnType; array: boolean; default: string | null; nullable: boolean }
const OIDS: Record<number, ColumnType> = { 16: "boolean", 20: "integer", 21: "integer", 23: "integer", 26: "integer", 700: "float", 701: "float", 1700: "decimal", 1082: "date", 1114: "datetime", 1184: "datetime", 114: "json", 3802: "json", 2950: "uuid", 17: "binary" };
const ARRAY_OIDS: Record<number, number> = { 1000: 16, 1005: 21, 1007: 23, 1016: 20, 1009: 25, 1015: 1043, 1021: 700, 1022: 701, 1231: 1700, 1182: 1082, 1115: 1114, 1185: 1184, 199: 114, 3807: 3802, 2951: 2950 };

function parseArray(s: string): any[] {
  let i = 0;
  const go = (): any[] => {
    const out: any[] = [];
    i++;
    while (s[i] !== "}") {
      if (s[i] === ",") i++;
      if (s[i] === "{") out.push(go());
      else if (s[i] === '"') { let v = ""; i++; while (s[i] !== '"') { if (s[i] === "\\") i++; v += s[i++]; } i++; out.push(v); }
      else { const st = i; while (s[i] !== "," && s[i] !== "}") i++; const v = s.slice(st, i); out.push(v === "NULL" ? null : v); }
    }
    i++;
    return out;
  };
  return go();
}
import { parseJson } from "./core.ts";
export function decode(v: string | null, oid: number): any {
  if (v === null) return null;
  const el = ARRAY_OIDS[oid];
  if (el) { const m = (x: any): any => (Array.isArray(x) ? x.map(m) : decode(x, el)); return m(parseArray(v)); }
  switch (OIDS[oid]) {
    case "boolean": return v === "t" || v === "true";
    case "integer": case "float": return Number(v);
    case "decimal": return Number(v);
    case "date": return RDate_.parse(v);
    case "datetime": return Time.parse(v);
    case "json": return parseJson(v);
    default: return v;
  }
}

export class Connection {
  private signal = new Int32Array(new SharedArrayBuffer(4));
  private port: import("node:worker_threads").MessagePort;
  private worker: Worker;
  queries = 0;
  log: string[] | null = null;
  private cols = new Map<string, Column[]>();
  constructor(config: { adapter: "pglite"; dataDir?: string } | { adapter: "pg"; url: string }) {
    const { port1, port2 } = new MessageChannel();
    this.port = port1;
    this.worker = new Worker(new URL("./db_worker.ts", import.meta.url), { workerData: { signal: this.signal, port: port2, config }, transferList: [port2] });
    this.worker.unref();
    port1.unref();
  }
  private send(sql: string, multi: boolean) {
    this.queries++;
    this.log?.push(sql);
    Atomics.store(this.signal, 0, 0);
    this.port.postMessage({ sql, multi });
    if (Atomics.wait(this.signal, 0, 0, 60_000) === "timed-out") throw exc(StatementInvalid, "database did not reply within 60s");
    const { message } = receiveMessageOnPort(this.port)!;
    if (message.error) throw exc(message.error.code === "23505" ? RecordNotUnique : StatementInvalid, `PG::Error: ${message.error.message}\n${sql.slice(0, 500)}`);
    return message.ok as { fields: { name: string; oid: number }[]; rows: (string | null)[][]; affected: number };
  }
  exec(sql: string) { this.send(sql, true); }
  query(sql: string) {
    const r = this.send(sql, false);
    return { columns: r.fields.map((f) => f.name), rows: r.rows.map((row) => row.map((v, i) => decode(v, r.fields[i].oid))), affected: r.affected };
  }
  /** Column metadata, including materialized views (absent from information_schema). */
  columns(table: string): Column[] {
    let c = this.cols.get(table);
    if (c) return c;
    const r = this.query(`SELECT a.attname, a.atttypid::int, a.attnotnull, pg_get_expr(d.adbin, d.adrelid) FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum WHERE a.attrelid = to_regclass(${quote(`"${table}"`)}) AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`);
    if (!r.rows.length) throw exc(StatementInvalid, `Could not find table '${table}'`);
    c = r.rows.map(([name, oid, nn, d]) => ({ name, type: OIDS[ARRAY_OIDS[oid] ?? oid] ?? "string", array: oid in ARRAY_OIDS, default: d, nullable: !nn }));
    this.cols.set(table, c);
    return c;
  }
  primaryKey(table: string): string[] {
    return this.query(`SELECT a.attname FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey) WHERE i.indrelid = to_regclass(${quote(`"${table}"`)}) AND i.indisprimary`).rows.map((r) => r[0]);
  }
  forgetSchema() { this.cols.clear(); }
  close() { return this.worker.terminate(); }
}
export const quote = (s: string) => `'${s.replace(/'/g, "''")}'`;
