// Runs the async Postgres driver; the main thread blocks on Atomics.wait.
import { parentPort, workerData } from "node:worker_threads";

const { signal, port, config } = workerData as { signal: Int32Array; port: import("node:worker_threads").MessagePort; config: any };
type Result = { fields: { name: string; oid: number }[]; rows: (string | null)[][]; affected: number };
let run: (sql: string, multi: boolean) => Promise<Result>;

const ready = (async () => {
  if (config.adapter === "pglite") {
    const { PGlite } = await import("@electric-sql/pglite");
    const { pgcrypto } = await import("@electric-sql/pglite/contrib/pgcrypto");
    const db = await PGlite.create({ dataDir: config.dataDir, extensions: { pgcrypto } });
    const raw = new Proxy({}, { get: () => (v: string) => v, has: () => true }) as any;
    run = async (sql, multi) => {
      if (multi) { await db.exec(sql); return { fields: [], rows: [], affected: 0 }; }
      const r = await db.query(sql, [], { rowMode: "array", parsers: raw });
      return { fields: r.fields.map((f) => ({ name: f.name, oid: f.dataTypeID })), rows: r.rows as any, affected: r.affectedRows ?? 0 };
    };
  } else {
    // Any Postgres server, through the optional `pg` package.
    const pg: any = (await import("pg" as string)).default;
    const client = new pg.Client({ connectionString: config.url, types: { getTypeParser: () => (v: string) => v } });
    await client.connect();
    run = async (sql) => {
      const r = await client.query({ text: sql, rowMode: "array" });
      const one = Array.isArray(r) ? r.at(-1) : r;
      return { fields: one.fields.map((f: any) => ({ name: f.name, oid: f.dataTypeID })), rows: one.rows, affected: one.rowCount ?? 0 };
    };
  }
})();

port.on("message", async ({ sql, multi }) => {
  let reply: any;
  try { await ready; reply = { ok: await run(sql, multi) }; }
  catch (e: any) { reply = { error: { message: e.message, code: e.code } }; }
  port.postMessage(reply);
  Atomics.store(signal, 0, 1);
  Atomics.notify(signal, 0);
});
parentPort!.unref?.();
