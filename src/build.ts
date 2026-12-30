import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Project, runtimeConst } from "./project.ts";
import { Emitter, tsPath, rel } from "./emit.ts";
import { mangle, pluralize, underscore } from "../runtime/names.ts";
import { type ClassInfo, type Ty, bare } from "./types.ts";

const RUNTIME = path.join(path.dirname(fileURLToPath(import.meta.url)), "../runtime");
export interface BuildResult { project: Project; files: Map<string, string>; skipped: { file: string; why: string }[]; stats: { direct: number; dynamic: number } }

const INFRA = /^config\/(boot|environment|puma|importmap|environments\/.*)\.rb$/;
export function sources(p: Project): { app: string[]; init: string[]; boot: string[] } {
  const app = ["app/models", "app/controllers", "app/resources", "app/serializers", "app/services", "app/lib", "app/validators", "app/policies", "app/queries", "lib"].flatMap((d) => p.glob(d)).filter((f) => !/^lib\/(tasks|generators|assets)\//.test(f));
  const has = (f: string) => fs.existsSync(path.join(p.root, f));
  return { app, init: p.glob("config/initializers"), boot: ["config/application.rb", "config/routes.rb", "db/schema.rb"].filter(has) };
}

/** Emits every file. `extra` are additional Ruby files (specs) that see the same project. */
export function build(root: string, opts: { rbiDirs?: string[]; extra?: string[] } = {}): BuildResult {
  const p = new Project(root);
  p.rbiDirs = opts.rbiDirs ?? [];
  const s = sources(p), all = [...s.boot, ...s.init, ...s.app, ...(opts.extra ?? [])];
  p.load(all);
  const initFiles = new Set(s.init), skipped: BuildResult["skipped"] = [];
  // Initializers configure gems; one that reaches for an unknown gem is reported and left out.
  for (const f of p.files.filter((x) => initFiles.has(x.path))) {
    const n = p.diagnostics.length, em = new Emitter(p, f);
    em.file();
    const errs = p.diagnostics.splice(n).filter((d) => d.severity === "error");
    if (errs.length) { skipped.push({ file: f.path, why: errs[0].message }); p.diagnostics.push({ file: f.path, line: errs[0].line, severity: "warning", code: "initializer-skipped", message: `not transpiled: ${errs[0].message}` }); p.files.splice(p.files.indexOf(f), 1); }
  }
  for (const d of ["config/environments", "app/jobs", "app/mailers", "app/channels", "app/helpers", "app/views", "lib/tasks"]) if (fs.existsSync(path.join(root, d))) { const n = countFiles(path.join(root, d)); if (n) { skipped.push({ file: d + "/", why: "not covered" }); p.diagnostics.push({ file: d + "/", line: 0, severity: "warning", code: "not-covered", message: `${n} file(s) not transpiled` }); } }
  void INFRA;

  // Return types feed other files' call sites, so infer them to a fixpoint first.
  let ems: Emitter[] = [];
  for (let i = 0; i < 3; i++) {
    ems = p.files.map((f) => { const em = new Emitter(p, f); em.final = false; em.file(); return em; });
    let changed = false;
    for (const c of p.classes.values()) for (const [st, ms] of [[false, c.methods], [true, c.statics]] as [boolean, ClassInfo["methods"]][]) for (const m of ms.values()) {
      if (!m.inferred || m.ret) continue;
      const overridden = [...p.classes.values()].some((d) => d !== c && (st ? d.statics : d.methods).has(m.name) && descends(p, d.name, c.name));
      if (!overridden) { m.ret = m.inferred; changed = true; }
    }
    if (!changed) break;
  }
  const lazy = cycles(new Map(ems.map((x) => [x.f.path, x])));
  const files = new Map<string, string>(), stats = { direct: 0, dynamic: 0 };
  for (const f of p.files) {
    const em = new Emitter(p, f);
    em.lazyCycle = lazy;
    files.set(tsPath(f.path), em.file());
    stats.direct += em.stats.direct; stats.dynamic += em.stats.dynamic;
  }
  const inits = p.files.filter((f) => initFiles.has(f.path)).map((f) => f.path);
  const order = [...s.boot.filter((f) => f.endsWith("application.rb")), ...inits, ...s.app, ...s.boot.filter((f) => f.endsWith("routes.rb"))].map(tsPath);
  files.set("index.ts", indexFile(order, s.boot.includes("db/schema.rb")));
  files.set("types/schema.d.ts", schemaTypes(p));
  return { project: p, files, skipped, stats };
}
const countFiles = (d: string): number => fs.readdirSync(d, { withFileTypes: true }).reduce((n, e) => n + (e.isDirectory() ? countFiles(path.join(d, e.name)) : e.name.startsWith(".") ? 0 : 1), 0);
function descends(p: Project, a: string, b: string): boolean { return a !== b && !!p.lookup(a, (c) => (c.name === b ? true : undefined)); }

/** Ruby autoloads lazily; ES modules do not. Files in an import cycle that also need each other at load time look constants up by name instead. */
function cycles(ems: Map<string, Emitter>): (from: string, to: string) => boolean {
  const reach = (a: string) => { const seen = new Set<string>(), go = (x: string) => { for (const y of ems.get(x)?.allDeps ?? []) if (!seen.has(y)) { seen.add(y); go(y); } }; go(a); return seen; };
  const r = new Map([...ems.keys()].map((k) => [k, reach(k)]));
  const comp = (a: string) => [...ems.keys()].filter((b) => b === a || (r.get(a)!.has(b) && r.get(b)!.has(a)));
  const bad = new Set<string>();
  for (const [a, em] of ems) for (const b of em.eagerDeps) if (r.get(b)?.has(a)) for (const x of comp(a)) bad.add(x);
  return (a, b) => bad.has(a) && bad.has(b) && r.get(b)!.has(a);
}

function indexFile(order: string[], schema: boolean): string {
  return `// Loads the application in Rails' order: application, initializers, code, routes.
${order.map((f) => `import "./${f}";`).join("\n")}
import * as rb from "./runtime/index.ts";
export { rb };
${schema ? `
/** \`rails db:schema:load\` */
export const load_schema = async () => { await import("./db/schema.ts"); };
` : ""}
if (import.meta.main) {
  // DATABASE_DIR: a PGlite data directory. In-memory when unset.
  const db = rb.establish_connection({ adapter: "pglite", dataDir: process.env.DATABASE_DIR });
  ${schema ? 'if (!db.query("SELECT 1 FROM pg_tables WHERE schemaname = \'public\'").rows.length) await load_schema();' : "void db;"}
  const port = Number(process.env.PORT ?? 3000);
  await rb.serve(port);
  console.log(\`listening on http://localhost:\${port}\`);
}
`;
}

/** Column readers, associations and RBI-declared methods, merged onto the emitted classes. */
function schemaTypes(p: Project): string {
  const out = ["// Generated from db/schema.rb, associations and RBI files. Do not edit.", 'import type * as rb from "../runtime/index.ts";'], imports = new Set<string>(), body: string[] = [];
  const ts = (t: Ty): string => {
    switch (t.k) {
      case "str": return "string"; case "int": case "float": return "number"; case "bool": return "boolean"; case "sym": return "symbol"; case "date": return "rb.Date"; case "time": return "rb.Time"; case "hash": return "rb.Hash";
      case "arr": { const s = ts(t.of); return s.includes("|") ? `(${s})[]` : `${s}[]`; }
      case "opt": { const s = ts(t.of); return s === "any" ? s : `${s} | null`; }
      case "rel": return `rb.Relation<${ts({ k: "inst", name: t.model })}>`;
      case "inst": { const c = p.classes.get(t.name); if (!c?.topLevel || !c.file) return "any"; imports.add(`import type { ${c.exportName} } from "../${tsPath(c.file)}";`); return c.exportName; }
      default: return "any";
    }
  };
  for (const c of p.classes.values()) {
    if (!c.topLevel || !c.file) continue;
    const mixed = c.includes.flatMap((i) => [...(p.classes.get(i)?.methods.values() ?? [])]).filter((m) => m.source === "app" && !c.methods.has(m.name)).map((m) => ({ ...m, params: ["...args"], paramTys: [{ k: "arr", of: { k: "any" } } as Ty] }));
    const ms = [...mixed, ...c.methods.values()].filter((m) => mixed.includes(m) || ["column", "assoc", "rbi"].includes(m.source));
    if (!ms.length) continue;
    body.push(`declare module "../${tsPath(c.file)}" {`, `  interface ${c.exportName} {`, ...ms.map((m) => `    ${mangle(m.name)}(${m.params.map((x, i) => `${/^(\.\.\.)?\w+$/.test(x) ? x : "v"}: ${ts(m.paramTys[i] ?? { k: "any" })}`).join(", ")}): ${ts(m.ret ?? { k: "any" })};`), "  }", "}");
  }
  return [...out, ...[...imports].sort(), "", ...body].join("\n") + "\n";
}

export function write(r: BuildResult, out: string) {
  for (const [f, code] of r.files) { const t = path.join(out, f); fs.mkdirSync(path.dirname(t), { recursive: true }); if (!fs.existsSync(t) || fs.readFileSync(t, "utf8") !== code) fs.writeFileSync(t, code); }
  fs.cpSync(RUNTIME, path.join(out, "runtime"), { recursive: true });
  const pkg = path.join(out, "package.json");
  if (!fs.existsSync(pkg) || /"node index.ts"/.test(fs.readFileSync(pkg, "utf8"))) fs.writeFileSync(pkg, JSON.stringify({ name: path.basename(out), private: true, type: "module", scripts: { start: "bun index.ts", typecheck: "bun check --no-script -p ." }, dependencies: { "@electric-sql/pglite": "^0.6.4" }, devDependencies: { "@types/bun": "^1.5.0" }, engines: { bun: ">=1.5" } }, null, 2) + "\n");
  fs.writeFileSync(path.join(out, "tsconfig.json"), JSON.stringify({ compilerOptions: { target: "es2024", lib: ["es2025"], module: "nodenext", moduleResolution: "nodenext", allowImportingTsExtensions: true, noEmit: true, skipLibCheck: true, strict: false, noImplicitAny: true, types: ["bun"] }, include: ["index.ts", "app", "lib", "config", "db", "spec", "types"] }, null, 2) + "\n");
}

/** What `tapioca dsl` does for ActiveRecord: RBIs from the live schema, which also covers views. */
export async function generateRbi(r: BuildResult, out: string): Promise<string[]> {
  const rb = await import(pathToFileURL(path.join(out, "runtime/index.ts")).href), dir = path.join(out, "sorbet/rbi/dsl");
  const db = rb.establish_connection({ adapter: "pglite" });
  try { await import(pathToFileURL(path.join(out, "db/schema.ts")).href); return writeRbi(r.project, db, dir); } finally { db.close(); }
}
const RB: Record<string, string> = { string: "::String", uuid: "::String", integer: "::Integer", float: "::Float", decimal: "::BigDecimal", boolean: "T::Boolean", date: "::Date", datetime: "::ActiveSupport::TimeWithZone" };
function writeRbi(p: Project, db: any, dir: string): string[] {
  fs.mkdirSync(dir, { recursive: true });
  const done: string[] = [];
  for (const c of p.classes.values()) {
    if (!c.file || !p.isA(c.name, "ActiveRecord::Base")) continue;
    let cols: any[] = [];
    try { cols = db.columns(c.table ?? pluralize(underscore(c.name).replace(/\//g, "_"))); } catch { /* abstract class */ }
    if (!cols.length) continue;
    const base = (x: any) => { const b = RB[x.type] ?? "T.untyped"; const t = x.array ? `T::Array[${b}]` : b; return x.null && t !== "T.untyped" ? `T.nilable(${t})` : t; };
    const L = ["# typed: true", "", `# DO NOT EDIT MANUALLY`, `# Autogenerated by \`railshift rbi\` in the layout \`tapioca dsl\` uses.`, "", `class ${c.name}`, "  include GeneratedAssociationMethods", "  include GeneratedAttributeMethods", "", "  module GeneratedAssociationMethods"];
    for (const a of c.assocs.values()) {
      const t = p.assocTarget(c.name, a.name), many = a.macro === "has_many";
      L.push(`    sig { returns(${t ? (many ? `::${t}::PrivateCollectionProxy` : `T.nilable(::${t})`) : "T.untyped"}) }`, `    def ${a.name}; end`);
    }
    L.push("  end", "", "  module GeneratedAttributeMethods");
    for (const x of cols) L.push(`    sig { returns(${base(x)}) }`, `    def ${x.name}; end`, "", `    sig { returns(${base(x)}) }`, `    def ${x.name}_in_database; end`, "", "    sig { returns(T::Boolean) }", `    def ${x.name}?; end`, "", `    sig { params(value: ${base(x)}).returns(${base(x)}) }`, `    def ${x.name}=(value); end`, "");
    L.push("  end", "end", "");
    const f = path.join(dir, underscore(c.name) + ".rbi");
    fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, L.join("\n")); done.push(f);
  }
  return done;
}
void runtimeConst; void bare; void rel;

/** Specs that run on runtime/rspec.ts. Files built on rspec_api_documentation's own DSL are left out. */
export function specFiles(root: string): string[] {
  const p = new Project(root);
  return p.glob("spec").filter((f) => !/^spec\/[^/]*helper\.rb$/.test(f)).filter((f) => !/rspec_api_documentation|RspecApiDocumentation/.test(fs.readFileSync(path.join(p.root, f), "utf8")));
}
