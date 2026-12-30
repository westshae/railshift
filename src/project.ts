import fs from "node:fs";
import path from "node:path";
import { loadPrism } from "./prism.ts";
import * as R from "../runtime/index.ts";
import { mangle, classify, camelize, singularize, pluralize, underscore } from "../runtime/names.ts";
import { type ClassInfo, type Diagnostic, type Method, type Severity, type Ty, newClass, ANY, STR, INT, FLOAT, BOOL, DATE, TIME, arr, opt, inst } from "./types.ts";
import { constName, isSig, parseSig, readRbi, parseType, readAliases, typeAliases, type Sig } from "./sorbet.ts";

export const parse = await loadPrism();
export interface SourceFile { path: string; src: Buffer; ast: any; comments: any[]; lineAt: (off: number) => number }
export interface Column { ty: Ty; nullable: boolean }

const COLS: Record<string, Ty> = { string: STR, text: STR, uuid: STR, integer: INT, bigint: INT, float: FLOAT, decimal: FLOAT, boolean: BOOL, date: DATE, datetime: TIME, timestamp: TIME, timestamptz: TIME };
export const kind = (n: any): string => (n ? n.constructor.name.replace(/Node$/, "") : "");
export const args = (n: any): any[] => n.arguments_?.arguments_ ?? [];
export const symOrStr = (n: any): string | null => (kind(n) === "Symbol" || kind(n) === "String" ? n.unescaped.value : null);
export const kwargs = (n: any): Map<string, any> => { const l = args(n).at(-1); return new Map(kind(l) === "KeywordHash" ? l.elements.filter((e: any) => kind(e) === "Assoc" && symOrStr(e.key) !== null).map((e: any) => [symOrStr(e.key), e.value]) : []); };

/** Runtime values reachable from emitted code as `rb.X` / `rb.X.Y`. */
export function runtimeConst(name: string): any {
  let v: any = R;
  for (const p of name.split("::")) { if (v === null || v === undefined || !(p in v)) return undefined; v = v[p]; }
  return v;
}

export class Project {
  root: string;
  classes = new Map<string, ClassInfo>();
  tables = new Map<string, Map<string, Column>>();
  consts = new Map<string, string>();
  rbiDirs: string[] = [];
  diagnostics: Diagnostic[] = [];
  files: SourceFile[] = [];
  stats = { sigs: 0, rbiMethods: 0 };
  constructor(root: string) { this.root = path.resolve(root); }

  diag(file: SourceFile, node: any, severity: Severity, code: string, message: string) { this.diagnostics.push({ file: file.path, line: file.lineAt(node.location?.startOffset ?? 0), severity, code, message }); }

  parseFile(rel: string): SourceFile {
    const src = fs.readFileSync(path.join(this.root, rel));
    const r: any = parse(src);
    const starts = [0];
    src.forEach((b, i) => { if (b === 10) starts.push(i + 1); });
    const lineAt = (o: number) => { let a = 0, z = starts.length - 1; while (a < z) { const m = (a + z + 1) >> 1; if (starts[m] <= o) a = m; else z = m - 1; } return a + 1; };
    const f: SourceFile = { path: rel, src, ast: r.value, comments: r.comments, lineAt };
    for (const e of r.errors) this.diagnostics.push({ file: rel, line: lineAt(e.location.startOffset), severity: "error", code: "syntax", message: e.message });
    return f;
  }
  glob(dir: string, ext = ".rb"): string[] {
    const abs = path.join(this.root, dir);
    if (!fs.existsSync(abs)) return [];
    return fs.readdirSync(abs, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1)).flatMap((e) => (e.isDirectory() ? this.glob(`${dir}/${e.name}`, ext) : e.name.endsWith(ext) ? [`${dir}/${e.name}`] : []));
  }

  load(rels: string[]) {
    if (fs.existsSync(path.join(this.root, "db/schema.rb"))) this.readSchema(this.parseFile("db/schema.rb"));
    typeAliases.clear();
    for (const r of rels) { const f = this.parseFile(r); this.files.push(f); readAliases(f.ast); }
    for (const f of this.files) { this.collect(f, f.ast.statements, [], null); }
    this.addColumns();
    // App-specific RBIs only; sorbet/rbi/gems describes code that is not transpiled.
    const own = ["sorbet/rbi/dsl", "sorbet/rbi/shims"].flatMap((d) => this.glob(d, ".rbi"));
    const extra = this.rbiDirs.flatMap((d) => fs.readdirSync(d).filter((x) => x.endsWith(".rbi")).map((x) => path.relative(this.root, path.join(d, x))));
    for (const r of [...own, ...extra]) {
      readRbi(this.parseFile(r).ast, (cls, st, m) => {
        const ci = this.classes.get(cls);
        if (!ci) return;
        const t = st ? ci.statics : ci.methods, cur = t.get(m.name);
        this.stats.rbiMethods++;
        if (!cur) t.set(m.name, m);
        // The app's own body wins, but an RBI can supply the types it lacks.
        else if (!cur.sigged && r.includes("/shims/")) { cur.ret = m.ret && m.ret.k !== "any" ? m.ret : cur.ret; cur.paramTys = cur.params.map((p, i) => m.paramTys[i] ?? cur.paramTys[i]); }
      }, () => {});
    }
  }

  private readSchema(f: SourceFile) {
    const visit = (n: any) => {
      if (kind(n) === "Call" && n.name === "create_table") {
        const cols = new Map<string, Column>(), kw = kwargs(n), name = symOrStr(args(n)[0])!;
        const id = kw.get("id");
        if (kind(id) !== "False" && kind(kw.get("primary_key")) !== "Array") cols.set(symOrStr(kw.get("primary_key")) ?? "id", { ty: COLS[symOrStr(id) ?? "bigint"] ?? ANY, nullable: false });
        for (const s of n.block?.body?.body ?? []) {
          if (kind(s) !== "Call" || s.name === "index") continue;
          const o = kwargs(s), base = COLS[s.name] ?? ANY;
          for (const a of args(s)) { const c = symOrStr(a); if (c) cols.set(c, { ty: kind(o.get("array")) === "True" ? arr(base) : base, nullable: kind(o.get("null")) !== "False" }); }
        }
        this.tables.set(name, cols);
      }
      for (const c of n.compactChildNodes()) visit(c);
    };
    visit(f.ast);
  }
  private addColumns() {
    for (const c of this.classes.values()) {
      if (!this.isA(c.name, "ActiveRecord::Base")) continue;
      const t = this.tables.get(c.table ?? pluralize(underscore(c.name).replace(/\//g, "_")));
      for (const [n, col] of t ?? []) {
        const ty = col.nullable ? opt(col.ty) : col.ty;
        const add = (name: string, ret: Ty, params: string[] = []) => { if (!this.findMethod(c.name, name)) c.methods.set(name, { name, params, paramTys: params.map(() => null), kw: [], hasKw: false, ret, source: "column" }); };
        add(n, ty); add(n + "=", ANY, ["v"]); add(n + "?", BOOL); add(n + "_in_database", ty);
      }
      for (const a of c.assocs.values()) {
        const many = a.macro === "has_many" || a.macro === "has_and_belongs_to_many", target = this.assocTarget(c.name, a.name);
        const ret: Ty = !target ? ANY : many ? { k: "rel", model: target } : opt(inst(target));
        const put = (name: string, r: Ty, params: string[] = []) => { if (c.methods.get(name)?.source !== "app") c.methods.set(name, { name, params, paramTys: params.map(() => null), kw: [], hasKw: false, ret: r, source: "assoc" }); };
        put(a.name, ret); put(a.name + "=", ANY, ["v"]);
        if (many) put(singularize(a.name) + "_ids", arr(ANY));
      }
    }
  }
  assocTarget(cls: string, name: string, depth = 0): string | null {
    const a = this.lookup(cls, (c) => c.assocs.get(name));
    if (!a || a.polymorphic || depth > 6) return null;
    if (a.through) { const t = this.assocTarget(cls, a.through, depth + 1); if (!t) return null; for (const s of a.source ? [a.source] : [singularize(name), name]) { const r = this.assocTarget(t, s, depth + 1); if (r) return r; } return null; }
    const n = a.className ?? (a.macro.startsWith("has_many") ? classify(name) : camelize(name));
    return this.classes.has(n) ? n : null;
  }

  lookup<T>(cls: string | null, f: (c: ClassInfo) => T | undefined): T | undefined {
    const seen = new Set<string>();
    while (cls && !seen.has(cls)) {
      seen.add(cls);
      const c = this.classes.get(cls);
      if (!c) return undefined;
      const own = f(c);
      if (own !== undefined) return own;
      for (const m of c.includes) { const r = this.lookup(m, f); if (r !== undefined) return r; }
      cls = c.super;
    }
    return undefined;
  }
  findMethod(cls: string, name: string): Method | undefined { return this.lookup(cls, (c) => c.methods.get(name)); }
  findStatic(cls: string, name: string): Method | undefined { return this.lookup(cls, (c) => c.statics.get(name)); }
  /** The first ancestor that lives in the runtime, e.g. ActiveRecord::Base. */
  runtimeBase(cls: string): { name: string; value: any } | null {
    const seen = new Set<string>();
    let c: string | null = cls;
    while (c && !seen.has(c)) { seen.add(c); const i = this.classes.get(c); if (!i) { const v = runtimeConst(c); return v === undefined ? null : { name: c, value: v }; } c = i.super ?? (i.module ? "Module" : "Object"); }
    return null;
  }
  isA(cls: string, base: string): boolean { const v = this.runtimeBase(cls)?.value, b = runtimeConst(base); return !!v && !!b && (v === b || v.prototype instanceof b); }
  /** Lexical-then-ancestor constant lookup. */
  resolveConst(name: string, nesting: string[]): { cls?: ClassInfo; owner?: ClassInfo; runtime?: string } | null {
    const [head, ...rest] = name.split("::");
    for (let i = nesting.length; i >= 0; i--) {
      const scope = nesting.slice(0, i).join("::");
      const full = scope ? `${scope}::${head}` : head;
      if (this.classes.has(full)) { const deep = [full, ...rest].join("::"); if (this.classes.has(deep)) return { cls: this.classes.get(deep) }; if (rest.length === 1) { const o = this.lookup(full, (c) => (c.constants.has(rest[0]) ? c : undefined)); if (o) return { owner: o }; } if (rest.length) return null; }
      if (scope && !rest.length) { const o = this.lookup(scope, (c) => (c.constants.has(head) ? c : undefined)); if (o) { const n = `${o.name}::${head}`; return this.classes.has(n) ? { cls: this.classes.get(n) } : { owner: o }; } }
    }
    return runtimeConst(name) !== undefined ? { runtime: name.replace(/::/g, ".") } : null;
  }

  private method(n: any, sig: Sig | null, ci: ClassInfo, name = n.name): Method {
    const p = n.parameters, pos = [...(p?.requireds ?? []), ...(p?.optionals ?? []), ...(p?.posts ?? [])].map((x: any) => x.name ?? "_"), kw = (p?.keywords ?? []).map((x: any) => x.name);
    if (sig) this.stats.sigs++;
    return { name, params: pos, paramTys: pos.map((x) => sig?.params.get(x) ?? null), kw, hasKw: kw.length > 0 || /^(KeywordRest|Forwarding)Parameter$/.test(kind(p?.keywordRest)), ret: sig?.ret ?? null, source: "app", hasBlock: !!p?.block, sigged: !!sig, rest: !!p?.rest || kind(p?.keywordRest) === "ForwardingParameter" };
  }
  isNamespace(n: any): boolean { return kind(n) === "Module" && (n.body?.body ?? []).length > 0 && n.body.body.every((x: any) => kind(x) === "Class" || this.isNamespace(x) || (kind(x) === "Module" && !x.body)); }

  private collect(f: SourceFile, body: any, nesting: string[], owner: ClassInfo | null) {
    for (const n of body?.body ?? []) {
      const k = kind(n);
      if (k === "Class" || k === "Module") {
        const local = constName(n.constantPath)!, full = [...nesting, local].join("::");
        const ns = this.isNamespace(n);
        let ci = this.classes.get(full);
        if (ci && !ns && ci.file) this.diag(f, n, "error", "reopened-class", `${full} is reopened; it was first defined in ${ci.file}`);
        if (!ci) this.classes.set(full, (ci = newClass(full, ns ? null : f.path)));
        ci.module = k === "Module";
        if (owner && !ns) { ci.topLevel = false; ci.exportName = `${owner.exportName}.${local}`; owner.constants.add(local); }
        if (n.superclass) { const s = constName(n.superclass); ci.super = s; }
        this.classBody(f, n.body, ci, [...nesting, local], ns);
      } else if (k === "ConstantWrite" && !owner && !nesting.length) this.consts.set(n.name, f.path);
    }
  }
  private classBody(f: SourceFile, body: any, ci: ClassInfo, nesting: string[], ns: boolean) {
    this.collect(f, body, nesting, ns ? null : ci);
    let sig: Sig | null = null;
    const stmts = kind(body) === "Begin" ? body.statements : body;
    for (const n of stmts?.body ?? []) {
      const k = kind(n);
      if (isSig(n)) { sig = parseSig(n); continue; }
      let d = n;
      if (k === "Call" && ["private", "protected", "public", "private_class_method", "memoize"].includes(n.name) && kind(args(n)[0]) === "Def") d = args(n)[0];
      if (kind(d) === "Def") (d.receiver ? ci.statics : ci.methods).set(d.name, this.method(d, sig, ci));
      else if (k === "SingletonClass") for (const x of n.body?.body ?? []) {
        if (kind(x) === "Def") ci.statics.set(x.name, this.method(x, null, ci));
        else if (kind(x) === "Call" && /^attr_/.test(x.name)) this.attrs(x, ci.statics, null);
      }
      else if (k === "ConstantWrite") { ci.constants.add(n.name); this.structConst(n, ci, nesting); }
      else if (k === "InstanceVariableWrite" || k === "ClassVariableWrite") { /* class-level state */ }
      else if (k === "Call") this.macro(f, n, ci, sig);
      sig = null;
    }
    // Ivar types declared with T.let inside methods.
    const visit = (n: any) => { if (/^ClassVariable.*Write$/.test(kind(n))) ci.cvars.add(n.name); if (kind(n) === "InstanceVariableWrite" && kind(n.value) === "Call" && n.value.name === "let" && constName(n.value.receiver) === "T") ci.ivarTys.set(n.name, parseType(args(n.value)[1])); for (const c of n.compactChildNodes()) visit(c); };
    if (body) visit(body);
  }
  private attrs(n: any, into: Map<string, Method>, sig: Sig | null) {
    for (const a of args(n)) { const s = symOrStr(a); if (!s) continue; if (n.name !== "attr_writer") into.set(s, { name: s, params: [], paramTys: [], kw: [], hasKw: false, ret: sig?.ret ?? null, source: "attr", sigged: !!sig }); if (n.name !== "attr_reader") into.set(s + "=", { name: s + "=", params: ["v"], paramTys: [sig?.ret ?? null], kw: [], hasKw: false, ret: null, source: "attr" }); }
    if (sig) this.stats.sigs++;
  }
  /** `Name = Struct.new(:a, :b) do ... end` behaves as a class definition. */
  isStructNew(v: any) { return kind(v) === "Call" && v.name === "new" && constName(v.receiver) === "Struct" && args(v).some((a) => kind(a) === "Symbol"); }
  private structConst(n: any, ci: ClassInfo, nesting: string[]) {
    if (!this.isStructNew(n.value)) return;
    const full = [...nesting, n.name].join("::"), s = newClass(full, ci.file);
    s.super = "Struct"; s.topLevel = false; s.exportName = `${ci.exportName}.${n.name}`;
    for (const a of args(n.value)) { const m = symOrStr(a); if (m) for (const [name, params] of [[m, []], [m + "=", ["v"]]] as [string, string[]][]) s.methods.set(name, { name, params, paramTys: params.map(() => null), kw: [], hasKw: false, ret: null, source: "attr" }); }
    this.classes.set(full, s);
    for (const d of n.value.block?.body?.body ?? []) if (kind(d) === "Def") s.methods.set(d.name, this.method(d, null, s));
  }
  private macro(f: SourceFile, n: any, ci: ClassInfo, sig: Sig | null) {
    const a = args(n), kw = kwargs(n), name = symOrStr(a[0]);
    if (n.receiver) { if (kind(n.receiver) === "Self" && n.name === "table_name=") ci.table = symOrStr(a[0]); if (kind(n.receiver) === "Self" && n.name === "model=") ci.model = constName(a[0]) ?? undefined; return; }
    if (/^attr_(reader|writer|accessor)$/.test(n.name)) return this.attrs(n, ci.methods, sig);
    if (n.name === "include") { for (const x of a) { const c = constName(x); if (c && this.classes.has(c) || c) ci.includes.push(c!); } return; }
    if (n.name === "included") { for (const d of n.block?.body?.body ?? []) if (kind(d) === "Def") ci.methods.set(d.name, this.method(d, null, ci)); return; }
    if (["belongs_to", "has_many", "has_one"].includes(n.name) && name && this.isA(ci.name, "ActiveRecord::Base")) {
      ci.assocs.set(name, { macro: n.name, name, className: symOrStr(kw.get("class_name")), through: symOrStr(kw.get("through")), source: symOrStr(kw.get("source")), polymorphic: kind(kw.get("polymorphic")) === "True" });
      return;
    }
    if (n.name === "scope" && name) { ci.scopes.add(name); return; }
    if ((n.name === "const" || n.name === "prop") && name) { const ty = a[1] ? parseType(a[1]) : ANY; ci.props.add(name); ci.methods.set(name, { name, params: [], paramTys: [], kw: [], hasKw: false, ret: ty, source: "attr", sigged: true }); if (n.name === "prop") ci.methods.set(name + "=", { name: name + "=", params: ["v"], paramTys: [ty], kw: [], hasKw: false, ret: null, source: "attr" }); return; }
    if (n.name === "enums") { for (const d of n.block?.body?.body ?? []) if (kind(d) === "ConstantWrite") { ci.constants.add(d.name); ci.enums.add(d.name); } return; }
    if (n.name === "delegate") { const to = symOrStr(kw.get("to")); for (const x of a) { const s = symOrStr(x); if (s && kind(kw.get("prefix")) === "") ci.methods.set(s, { name: s, params: [], paramTys: [], kw: [], hasKw: false, ret: null, source: "assoc" }); } void to; }
  }
}
export { mangle };
