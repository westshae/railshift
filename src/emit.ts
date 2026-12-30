// Ruby AST -> TypeScript source. One emitted module per Ruby file.
//
// Two rules hold throughout:
//  * a type may only select a cheaper spelling of the same Ruby operation;
//  * anything not understood becomes an `error` diagnostic plus code that throws
//    when reached. Nothing is dropped silently.
import path from "node:path";
import { type Ty, type ClassInfo, type Method, type Severity, ANY, NIL, STR, INT, FLOAT, BOOL, SYM, PROC, VOID, DATE, TIME, arr, opt, inst, bare, same, join, newClass } from "./types.ts";
import { Project, type SourceFile, kind, args as argsOf, symOrStr, kwargs, runtimeConst } from "./project.ts";
import { constName, isSig, parseSig, parseType, type Sig } from "./sorbet.ts";
import { mangle, translateRegex, singularize, classify } from "../runtime/names.ts";
import { DSL, blockSelf, relationReturn, builtinReturn, blockParamTypes } from "./rails_types.ts";

export interface E { c: string; p: number; t: Ty }
const NL = "\u0001"; // newline that must not be re-indented (inside template literals)
const PRIM = 20, UN = 15, MUL = 13, ADD = 12, REL = 10, EQ = 9, AND = 5, OR = 4, COND = 3, ASSIGN = 2;
const e = (c: string, t: Ty = ANY, p = PRIM): E => ({ c, p, t });
const RESERVED = new Set("await break case catch class const continue debugger default delete do else enum export extends false finally for function if implements import in instanceof interface let new null package private protected public return static super switch this throw true try typeof var void while with yield rb arguments eval undefined NaN Infinity Symbol".split(" "));
const IDENT = /^[A-Za-z_$][\w$]*$/;
export const indent = (ls: string[], n = 1) => ls.map((l) => (l ? "  ".repeat(n) + l : l)).flatMap((l) => l).map((l) => l.replace(/\n/g, "\n" + "  ".repeat(n)));
const wrap = (x: E, p: number) => (x.p < p ? `(${x.c})` : x.c);
const str = (s: string): string => (/\n[\s\S]*\n/.test(s) ? "`" + tpl(s) + "`" : JSON.stringify(s).replace(/[\u2028\u2029\u0001]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0")));
const tpl = (s: string) => s.replace(/[\\`]|\$\{/g, "\\$&").replace(/\r/g, "\\r").replace(/\n/g, NL);
const prop = (k: string) => (IDENT.test(k) ? k : JSON.stringify(k));
const isNum = (t: Ty) => t.k === "int" || t.k === "float";
const isPrim = (t: Ty) => isNum(t) || t.k === "str" || t.k === "sym" || t.k === "bool" || t.k === "nil";
/** JS truthiness agrees with Ruby's unless the value may be 0, "" or NaN. */
const jsTruthy = (t: Ty): boolean => (t.k === "opt" ? jsTruthy(t.of) : ["bool", "nil", "sym", "date", "time", "arr", "hash", "inst", "rel", "class", "proc", "regex"].includes(t.k));

interface Var { js: string; ty: Ty; key: string; occ: number[]; writes: number; mutated: boolean; declared: boolean; param: boolean; shl: boolean }
interface Fn { kind: "def" | "block" | "lambda" | "iife" | "body"; id: number; vars: Map<string, Var>; void: boolean; rets: Ty[]; tag: boolean; brk: boolean; loops: number; hoist: string[]; block: string | null; def: any; self: Self; scopeUp: Fn | null }
export interface Self { ty: Ty; dsl: boolean; ivars?: Map<string, Ty>; resource?: string; code: string; cls: ClassInfo | null; ts?: string }
type Sink = { k: "void" } | { k: "ret" } | { k: "set"; v: string; tys: Ty[] };
const VOIDS: Sink = { k: "void" }, RET: Sink = { k: "ret" };
const EACH = new Set(["each", "each_key", "each_value", "each_pair", "each_with_index", "find_each", "times", "each_with_object", "reverse_each", "upto", "downto", "each_slice", "each_index"]);
const STR_BANG = new Set(["downcase!", "upcase!", "capitalize!", "swapcase!", "gsub!", "sub!", "strip!", "lstrip!", "rstrip!", "chomp!", "chop!", "squish!", "tr!", "delete_prefix!", "delete_suffix!"]);
const OPS: Record<string, [string, number]> = { "+": ["add", ADD], "-": ["sub", ADD], "*": ["mul", MUL], "/": ["div", MUL], "%": ["mod", MUL], "**": ["pow", MUL + 1], "<": ["lt", REL], ">": ["gt", REL], "<=": ["lte", REL], ">=": ["gte", REL] };
const hashable = new Set(["push", "append", "unshift", "prepend", "include?", "<<", "add", "store", "insert", "delete", "fetch"]);

export class Emitter {
  p: Project; f: SourceFile; out: string;
  imports = new Map<string, { names: Set<string>; types: Set<string> }>();
  fn!: Fn; self!: Self; nesting: string[] = []; lexCls: ClassInfo | null = null;
  memo = new Map<string, Ty>(); rec = new Map<string, Ty>(); depth = 0; ids = 0;
  final = true; block: { start: number; end: number } = { start: 0, end: Infinity };
  module: string[] = []; eager = false; lazyCycle: (from: string, to: string) => boolean = () => false;
  eagerDeps = new Set<string>(); allDeps = new Set<string>();
  stats = { direct: 0, dynamic: 0 };
  constructor(p: Project, f: SourceFile) { this.p = p; this.f = f; this.out = tsPath(f.path); }

  diag(n: any, s: Severity, code: string, msg: string) { if (this.final) this.p.diag(this.f, n, s, code, msg); }
  unsupported(n: any, what: string): E { this.diag(n, "error", "unsupported", what); return e(`rb.raise(rb.NotImplementedError, ${JSON.stringify(`railshift: ${what} (${this.f.path}:${this.f.lineAt(n.location.startOffset)})`)})`); }
  src(n: any): string { return this.f.src.subarray(n.location.startOffset, n.location.startOffset + n.location.length).toString(); }

  // ------------------------------------------------------------ names, scopes
  file(): string {
    const top: Self = { ty: ANY, dsl: true, code: "rb.main", cls: null };
    const body = this.withFn("body", this.f.ast, top, () => this.topLevel(this.f.ast.statements, []));
    const hoist = body.hoist;
    const head = [`import * as rb from "${rel(this.out, "runtime/index.ts")}";`];
    for (const [file, i] of [...this.imports].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
      const from = rel(this.out, file), types = [...i.types].filter((t) => !i.names.has(t));
      if (i.names.size) head.push(`import { ${[...i.names].sort().join(", ")} } from "${from}";`);
      if (types.length) head.push(`import type { ${types.sort().join(", ")} } from "${from}";`);
    }
    const code = [...head, "", ...hoist, ...body.lines].join("\n");
    return code.replaceAll(NL, "\n").replace(/[ \t]+$/gm, (m, o, s) => (inTemplate(s, o) ? m : "")).trimEnd() + "\n";
  }
  private withFn<T extends string[]>(kind_: Fn["kind"], node: any, self: Self, f: () => T, opts: { void?: boolean; def?: any } = {}) {
    const up = this.fn, ps = this.self, pb = this.block;
    const fn: Fn = { kind: kind_, id: ++this.ids, vars: new Map(), void: !!opts.void, rets: [], tag: false, brk: false, loops: 0, hoist: [], block: null, def: opts.def ?? null, self, scopeUp: up ?? null };
    this.fn = fn; this.self = self;
    if (kind_ !== "iife") this.scan(node, fn);
    this.block = { start: node.location.startOffset, end: node.location.startOffset + node.location.length };
    try { return { lines: f(), hoist: fn.hoist, fn }; } finally { this.fn = up; this.self = ps; this.block = pb; }
  }
  private isScope(n: any) { return ["Def", "Class", "Module", "SingletonClass"].includes(kind(n)); }
  /** Collects where each local of this scope is read and written. */
  private scan(node: any, fn: Fn) {
    const key = (n: string) => `${node.location.startOffset}:${n}`;
    const get = (n: string) => { let v = fn.vars.get(n); if (!v) fn.vars.set(n, (v = { js: jsName(n), ty: ANY, key: key(n), occ: [], writes: 0, mutated: false, declared: false, param: false, shl: false })); return v; };
    for (const l of node.locals ?? []) get(l);
    const walk = (n: any, d: number) => {
      const k = kind(n);
      if (/^LocalVariable/.test(k) && n.depth === d) { const v = get(n.name); v.occ.push(n.location.startOffset); if (k !== "LocalVariableRead") v.writes++; }
      if (k === "Call" && /^(<<|push|append|concat|unshift|prepend|insert|\[\]=|replace|.*!)$/.test(n.name) && kind(n.receiver) === "LocalVariableRead" && n.receiver.depth === d) { const v = get(n.receiver.name); v.mutated = true; if (STR_BANG.has(n.name)) v.writes++; if (n.name === "<<") v.shl = true; }
      if (this.isScope(n)) { if (n.receiver) walk(n.receiver, d); if (n.superclass) walk(n.superclass, d); return; }
      const dd = k === "Block" || k === "Lambda" ? d + 1 : d;
      for (const c of n.compactChildNodes()) walk(c, dd);
    };
    for (const c of node.compactChildNodes()) walk(c, 0);
  }
  private fnAt(depth: number): Fn { let f = this.fn; for (;;) { while (f.kind === "iife") f = f.scopeUp!; if (depth-- === 0) return f; f = f.scopeUp!; } }
  private variable(n: any): Var {
    const f = this.fnAt(n.depth ?? 0);
    let v = f.vars.get(n.name);
    if (!v) f.vars.set(n.name, (v = { js: jsName(n.name), ty: ANY, key: `?${n.name}`, occ: [], writes: 1, mutated: false, declared: false, param: false, shl: false }));
    if (!v.declared) { // read or nested write before any dominating assignment: declare at the top, as nil
      v.declared = true; this.note(v, NIL);
      v.ty = f.kind === "body" ? ANY : this.memo.get(v.key) ?? ANY; // body statements are typed one at a time
      const at = f.kind === "body" && f.scopeUp === null ? this.module : f.hoist;
      (at === this.module ? f.hoist : at).push(`let ${v.js}: ${this.ts(v.ty)} = null;`);
    }
    return v;
  }
  private note(v: Var, t: Ty) { if (v.param) { v.ty = same(v.ty, t) ? t : ANY; return; } if (v.mutated && t.k === "arr") t = arr(ANY); const c = this.rec.get(v.key); this.rec.set(v.key, c ? join(c, t) : t); }
  /** Re-emits until local variable types settle; only the last pass reports. */
  private stable<T>(f: () => T): T {
    if (this.depth > 0) return f();
    this.depth++;
    const fin = this.final, ids = this.ids;
    try {
      this.memo = new Map();
      for (let i = 0; i < 3; i++) {
        this.rec = new Map(); this.final = false; this.ids = ids; const imp = this.imports; this.imports = new Map(); f(); this.imports = imp;
        const done = JSON.stringify([...this.rec]) === JSON.stringify([...this.memo]);
        this.memo = this.rec;
        if (done) break;
      }
      this.rec = new Map(); this.final = fin; this.ids = ids;
      return f();
    } finally { this.depth--; this.final = fin; }
  }

  // ------------------------------------------------------------ constants, types
  private importFrom(ci: ClassInfo, typeOnly = false): string {
    const id = ci.exportName.split(".")[0];
    if (ci.file && ci.file !== this.f.path) {
      const file = tsPath(ci.file);
      this.allDeps.add(ci.file);
      if (this.eager && !typeOnly) this.eagerDeps.add(ci.file);
      if (!typeOnly && !this.eager && this.lazyCycle(this.f.path, ci.file)) { this.type(file, id); return `rb.constantize(${JSON.stringify(ci.name)})`; }
      const i = this.imports.get(file) ?? { names: new Set(), types: new Set() };
      this.imports.set(file, i);
      (typeOnly ? i.types : i.names).add(id);
    }
    return ci.exportName;
  }
  private type(file: string, id: string) { const i = this.imports.get(file) ?? { names: new Set<string>(), types: new Set<string>() }; this.imports.set(file, i); i.types.add(id); }
  constant(n: any, name = constName(n)): E {
    if (!name) return this.unsupported(n, "dynamic constant path");
    const r = this.p.resolveConst(name, this.nesting);
    if (r?.cls) return e(this.importFrom(r.cls), { k: "class", name: r.cls.name });
    if (r?.owner) return e(`${this.importFrom(r.owner)}.${name.split("::").at(-1)}`);
    if (r?.runtime) return e(`rb.${r.runtime}`, ["function", "object"].includes(typeof runtimeConst(name)) ? { k: "class", name } : ANY);
    const top = this.p.consts.get(name);
    if (top) { if (top !== this.f.path) this.imports.set(tsPath(top), (() => { const i = this.imports.get(tsPath(top)) ?? { names: new Set<string>(), types: new Set<string>() }; i.names.add(name); return i; })()); return e(name); }
    this.diag(n, "error", "unknown-constant", `${name} is neither defined in the app nor provided by the runtime`);
    return e(`rb.constantize(${JSON.stringify(name)})`);
  }
  ts(t: Ty): string {
    switch (t.k) {
      case "str": return "string"; case "int": case "float": return "number"; case "bool": return "boolean"; case "sym": return "symbol"; case "nil": return "any"; case "void": return "void";
      case "date": return "rb.Date"; case "time": return "rb.Time"; case "regex": return "RegExp"; case "proc": return "rb.Fn"; case "hash": return "rb.Hash";
      case "arr": { const s = this.ts(t.of); return /[|&=]/.test(s) ? `(${s})[]` : `${s}[]`; }
      case "opt": { const s = this.ts(t.of); return s === "any" ? s : `${s} | null`; }
      case "rel": return `rb.Relation<${this.ts(inst(t.model))}>`;
      case "class": { const ci = this.p.classes.get(t.name); return ci?.topLevel && ci.file ? `typeof ${this.importFrom(ci, true)}` : "any"; }
      case "inst": { const ci = this.p.classes.get(t.name); return ci ? (ci.topLevel && ci.file ? this.importFrom(ci, true) : "any") : RT_TYPES.has(t.name) ? `rb.${t.name}` : "any"; }
      default: return "any";
    }
  }

  // ------------------------------------------------------------ statements
  private comments(from: number, to: number): string[] {
    const out: string[] = [];
    for (const c of this.f.comments) {
      const s = c.location.startOffset;
      if (s < from || s >= to) continue;
      const t = this.f.src.subarray(s, s + c.location.length).toString();
      const own = /^\s*$/.test(this.f.src.subarray(this.f.src.lastIndexOf(10, s - 1) + 1, s).toString());
      if (/^#\s*(rubocop:|frozen_string_literal|typed:|encoding|!)/.test(t)) continue;
      if (own) out.push("//" + t.slice(1));
    }
    return out;
  }
  private blankBefore(a: number, b: number) { return /\n[ \t]*\r?\n/.test(this.f.src.subarray(a, b).toString()); }
  /** Leading comments and blank lines for `n`, given the end of the previous sibling. */
  private lead(n: any, prev: number | null, first: boolean): string[] {
    const s = n.location.startOffset;
    if (prev === null) return [];
    const gap = !first && this.blankBefore(prev, s) ? [""] : [];
    return [...gap, ...this.comments(prev, s)];
  }
  list(node: any, sink: Sink, start?: number): string[] {
    const body: any[] = kind(node) === "Statements" ? node.body : node ? [node] : [];
    if (!body.length) return this.deliver(e("null", NIL), sink, true);
    const out: string[] = [], pb = this.block, end = node.location.startOffset + node.location.length;
    this.block = { start: node.location.startOffset, end };
    let prev = start ?? node.location.startOffset;
    let sig: Sig | null = null;
    body.forEach((n, i) => {
      out.push(...this.lead(n, prev, i === 0));
      prev = n.location.startOffset + n.location.length;
      if (isSig(n)) { sig = parseSig(n); return; }
      void sig;
      out.push(...this.stmt(n, i === body.length - 1 ? sink : VOIDS));
    });
    this.block = pb;
    return out;
  }
  private deliver(x: E, sink: Sink, empty = false): string[] {
    if (sink.k === "ret") { this.fn.rets.push(x.t); return [`return ${x.c};`]; }
    if (sink.k === "set") { sink.tys.push(x.t); return [`${sink.v} = ${x.c};`]; }
    return empty || x.c === "null" ? [] : [/^(\{|function\b)/.test(x.c) ? `(${x.c});` : `${x.c};`];
  }
  private nil(sink: Sink): string[] { return this.deliver(e("null", NIL), sink, true); }
  private braces(head: string, body: string[], tail = "}"): string[] { return [`${head} {`, ...indent(body), tail]; }

  stmt(n: any, sink: Sink): string[] {
    const k = kind(n);
    switch (k) {
      case "Statements": return this.list(n, sink);
      case "Parentheses": return this.list(n.body, sink);
      case "If": case "Unless": {
        if (sink.k !== "void" && this.simple(n)) return this.deliver(this.expr(n), sink);
        const els = k === "If" ? n.subsequent : n.elseClause;
        const cond = this.cond(n.predicate, k === "Unless");
        const then = this.list(n.statements, sink, n.predicate.location.startOffset + n.predicate.location.length);
        const out = this.braces(`if (${cond})`, then);
        if (els) {
          const b = kind(els) === "Else" ? this.list(els.statements, sink) : this.stmt(els, sink);
          if (kind(els) === "Else") { if (b.length) { out.pop(); out.push(...this.braces("} else", b)); } }
          else { out.pop(); out.push(`} else ${b[0]}`, ...b.slice(1)); }
        } else if (sink.k === "ret") { this.fn.rets.push(NIL); out.push("return null;"); }
        else if (sink.k === "set") { out.pop(); out.push(...this.braces("} else", this.nil(sink))); }
        return out;
      }
      case "Else": return this.list(n.statements, sink);
      case "While": case "Until": {
        const c = this.cond(n.predicate, k === "Until");
        this.fn.loops++;
        const b = this.list(n.statements, VOIDS);
        this.fn.loops--;
        return [...(n.isBeginModifier?.() ? [...this.braces("do", b, `} while (${c});`)] : this.braces(`while (${c})`, b)), ...(sink.k === "void" ? [] : this.nil(sink))];
      }
      case "Case": return this.caseStmt(n, sink);
      case "Begin": return this.begin(n, sink);
      case "Return": {
        const a = argsOf(n), v = a.length === 0 ? e("null", NIL) : a.length === 1 && kind(a[0]) !== "Splat" ? this.expr(a[0]) : e(`[${a.map((x) => this.elem(x)).join(", ")}]`, arr(ANY));
        let f: Fn = this.fn, direct = true;
        while (f.kind === "iife" || f.kind === "block") { direct = false; f = f.scopeUp!; }
        f.rets.push(v.t);
        if (direct) return [f.void ? (a.length ? `${v.c}; return;` : "return;") : `return ${v.c};`];
        if (f.kind === "body") return [`${this.unsupported(n, "`return` outside a method").c};`];
        f.tag = true;
        return [`rb.throwReturn($r${f.id}, ${v.c});`];
      }
      case "Next": {
        const v = argsOf(n).length ? this.expr(argsOf(n)[0]) : e("null", NIL);
        if (this.fn.loops) return ["continue;"];
        let f = this.fn; let direct = true;
        while (f.kind === "iife") { direct = false; f = f.scopeUp!; }
        f.rets.push(v.t);
        if (direct) return [f.void ? (v.c === "null" ? "return;" : `${v.c}; return;`) : `return ${v.c};`];
        f.tag = true;
        return [`rb.throwReturn($r${f.id}, ${v.c});`];
      }
      case "Break": {
        if (this.fn.loops) return ["break;"];
        let f = this.fn; while (f.kind === "iife") f = f.scopeUp!;
        if (f.kind !== "block") return [`${this.unsupported(n, "`break` here").c};`];
        f.brk = true;
        return [`rb.throwBreak($b${f.id}${argsOf(n).length ? ", " + this.expr(argsOf(n)[0]).c : ""});`];
      }
      case "LocalVariableWrite": {
        const f = this.fnAt(n.depth), v = f.vars.get(n.name)!;
        const complex = !this.simple(n.value) && ["If", "Unless", "Case", "Begin"].includes(kind(n.value));
        const first = !v.declared && f === this.fnAt(0) && this.fn.kind !== "iife" && !this.fn.loops && v.occ.every((o) => o >= n.location.startOffset && o < this.block.end) && !(f.kind === "body");
        if (first && !complex) {
          const x = this.expr(n.value);
          this.note(v, x.t);
          v.declared = true; v.ty = this.memo.get(v.key) ?? ANY;
          if (v.shl && ["str", "any", "opt"].includes(v.ty.k)) v.writes++;
          const ann = v.writes > 1 || ["[]", "null"].includes(x.c) ? `: ${this.ts(v.ty)}` : "";
          return [`${v.writes > 1 ? "let" : "const"} ${v.js}${ann} = ${x.c};`, ...(sink.k === "void" ? [] : this.deliver(e(v.js, v.ty), sink))];
        }
        if (complex) {
          let decl: string[] = [];
          if (first) { v.declared = true; v.ty = this.memo.get(v.key) ?? ANY; decl = [`let ${v.js}: ${this.ts(v.ty)};`]; } else this.variable(n);
          const tys: Ty[] = [];
          const body = this.stmt(n.value, { k: "set", v: v.js, tys });
          for (const t of tys) this.note(v, t);
          return [...decl, ...body, ...(sink.k === "void" ? [] : this.deliver(e(v.js, v.ty), sink))];
        }
        return this.deliver(this.expr(n), sink);
      }
      case "InstanceVariableWrite": if (!this.simple(n.value) && ["If", "Unless", "Case", "Begin"].includes(kind(n.value))) { const v = this.ivar(n.name, n); return [...this.stmt(n.value, { k: "set", v: v.c, tys: [] }), ...(sink.k === "void" ? [] : this.deliver(v, sink))]; } break;
      case "MultiWrite": return [...this.multi(n), ...(sink.k === "void" ? [] : this.deliver(this.expr(n.value), sink))];
      case "And": case "Or": if (sink.k === "void") return this.braces(`if (${this.cond(n.left, k === "Or")})`, this.stmt(n.right, VOIDS)); break;
      case "RescueModifier": return this.tryCatch([...this.stmt(n.expression, sink)], this.braces("if (rb.rescues($e))", this.stmt(n.rescueExpression, sink)), sink);
      case "Call": {
        if (n.name === "raise" && !n.receiver && !this.appMethod("raise")) return [`throw ${this.raise(n)};`];
        if (sink.k === "void" && STR_BANG.has(n.name) && n.receiver) return this.mutate(n);
        if (sink.k === "void" && n.name === "<<" && n.receiver) { const r = this.expr(n.receiver); if (r.t.k === "arr") { this.stats.direct++; return [`${wrap(r, PRIM)}.push(${this.expr(argsOf(n)[0]).c});`]; } if (r.t.k === "str") return [`${this.assign(n.receiver, e(`${r.c} + ${this.expr(argsOf(n)[0]).c}`, STR, ADD))};`]; if (this.shlAssign(n, r)) return [`${this.assign(n.receiver, e(`rb.shl(${r.c}, ${this.expr(argsOf(n)[0]).c})`, r.t))};`]; }
        if (/^(require|require_relative|load|autoload)$/.test(n.name) && !n.receiver) { this.diag(n, "note", "require", `${this.src(n)} dropped: modules are linked by imports`); return this.nil(sink); }
        break;
      }
      case "Def": {
        if (this.fn.kind === "body" && !this.self.cls && !this.self.dsl) break;
        const fn = this.defFn(n, null, this.self.cls);
        return [`rb.defmethod(${this.self.code}, ${str(n.name)}, ${fn.code}${fn.kw ? ", true" : ""});`, ...(sink.k === "void" ? [] : this.deliver(e(`rb.sym${member(n.name)}`, SYM), sink))];
      }
      case "Class": case "Module": return [`${this.unsupported(n, `${k.toLowerCase()} defined inside a block or method`).c};`];
    }
    const x = this.expr(n, sink.k === "void");
    return this.deliver(x, sink);
  }

  private caseStmt(n: any, sink: Sink): string[] {
    const pre: string[] = [];
    let subj: E | null = null;
    if (n.predicate) { subj = this.expr(n.predicate); if (!/^[\w$.]+$/.test(subj.c)) { const v = `$c${++this.ids}`; pre.push(`const ${v} = ${subj.c};`); subj = e(v, subj.t); } }
    const lit = (w: any) => { const k = kind(w); return k === "Symbol" || ((k === "String" || k === "Integer") && subj && same(bare(subj.t), k === "String" ? STR : INT)); };
    if (subj && !this.fn.loops && n.conditions.every((c: any) => c.conditions.every(lit))) {
      const out: string[] = [];
      for (const w of n.conditions) {
        out.push(...this.comments(prevEnd(n, w), w.location.startOffset), ...w.conditions.slice(0, -1).map((c: any) => `case ${this.expr(c).c}:`));
        const body = this.list(w.statements, sink);
        out.push(`case ${this.expr(w.conditions.at(-1)).c}: {`, ...indent([...body, ...(ends(body) ? [] : ["break;"])]), "}");
      }
      const d = n.elseClause ? this.list(n.elseClause.statements, sink) : sink.k === "void" ? [] : this.nil(sink);
      if (d.length) out.push("default: {", ...indent(d), "}");
      return [...pre, `switch (${subj.c}) {`, ...indent(out), "}"];
    }
    const test = (w: any) => (kind(w) === "Splat" ? `${this.toA(w.expression)}.some(($p: any) => ${subj ? `rb.caseEq($p, ${subj.c})` : "rb.truthy($p)"})` : subj ? (lit(w) ? `${subj.c} === ${this.expr(w).c}` : `rb.caseEq(${this.expr(w).c}, ${subj.c})`) : this.cond(w));
    let out: string[] = [];
    n.conditions.forEach((w: any, i: number) => {
      const b = this.braces(`${i ? "} else " : ""}if (${w.conditions.map(test).join(" || ")})`, this.list(w.statements, sink));
      if (i) out.pop();
      out.push(...b);
    });
    const d = n.elseClause ? this.list(n.elseClause.statements, sink) : sink.k === "void" ? [] : this.nil(sink);
    if (d.length) { out.pop(); out.push(...this.braces("} else", d)); }
    out = [...pre, ...out];
    return out;
  }
  private tryCatch(body: string[], handlers: string[], sink: Sink, ens: string[] | null = null, ok: string[] = []): string[] {
    void sink;
    const h = [...handlers]; if (h.length) { h.pop(); h.push("} else throw $e;"); }
    const out = ["try {", ...indent(body)];
    if (h.length) out.push("} catch ($x) {", ...indent(["const $e = rb.caught($x);", ...h]));
    if (ens) out.push("} finally {", ...indent(ens));
    out.push("}");
    return [...out, ...ok];
  }
  private begin(n: any, sink: Sink): string[] {
    const r = n.rescueClause, ens = n.ensureClause ? this.list(n.ensureClause.statements, VOIDS) : null;
    if (!r) { const b = this.list(n.statements, sink); return ens ? this.tryCatch(b, [], sink, ens) : b; }
    const ok = n.elseClause ? `$ok${++this.ids}` : null;
    const body = this.list(n.statements, ok ? VOIDS : sink);
    let hs: string[] = [];
    for (let c = r; c; c = c.subsequent) {
      const cls = c.exceptions.map((x: any) => (kind(x) === "Splat" ? `...${this.toA(x.expression)}` : this.expr(x).c));
      const pre: string[] = [];
      if (c.reference) {
        const v = this.fnAt(c.reference.depth ?? 0).vars.get(c.reference.name), a = c.location.startOffset, z = a + c.location.length;
        if (kind(c.reference) === "LocalVariableTarget" && v && !v.declared && v.occ.every((o) => o >= a && o < z)) { v.declared = true; v.ty = ANY; pre.push(`const ${v.js} = $e;`); v.declared = true; }
        else pre.push(`${this.target(c.reference, "$e")};`);
      }
      const b = this.braces(`${hs.length ? "} else " : ""}if (${["rb.rescues($e", ...cls].join(", ")}))`, [...pre, ...this.list(c.statements, sink)]);
      if (hs.length) hs.pop();
      hs.push(...b);
      if (c.reference && kind(c.reference) === "LocalVariableTarget") { const v = this.fnAt(c.reference.depth ?? 0).vars.get(c.reference.name); if (v && pre[0]?.startsWith("const")) v.declared = false; }
    }
    if (!ok) return this.tryCatch(body, hs, sink, ens);
    const inner = this.tryCatch([...body, `${ok} = true;`], hs, sink);
    const all = [`let ${ok} = false;`, ...inner, ...this.braces(`if (${ok})`, this.list(n.elseClause.statements, sink))];
    return ens ? this.tryCatch(all, [], sink, ens) : all;
  }
  private multi(n: any): string[] {
    const { pat, pre } = this.pattern(n);
    const count = n.lefts.length + n.rights.length;
    const v = kind(n.value) === "Array" && n.value.elements.length === count && !n.value.elements.some((x: any) => kind(x) === "Splat") ? this.expr(n.value).c : n.rest ? this.toA(n.value) : `rb.masgn(${this.expr(n.value).c}, ${count})`;
    const simple = [...n.lefts, ...n.rights, n.rest?.expression].filter(Boolean).every((t: any) => /^(LocalVariableTarget|InstanceVariableTarget)$/.test(kind(t)));
    if (n.rights.length || !simple) {
      const tmp = `$m${++this.ids}`, out = [`const ${tmp} = ${this.toA(n.value)};`];
      n.lefts.forEach((t: any, i: number) => out.push(`${this.target(t, `${tmp}[${i}] ?? null`)};`));
      if (n.rest?.expression) out.push(`${this.target(n.rest.expression, `${tmp}.slice(${n.lefts.length}, ${tmp}.length - ${n.rights.length})`)};`);
      n.rights.forEach((t: any, i: number) => out.push(`${this.target(t, `${tmp}[${tmp}.length - ${n.rights.length - i}] ?? null`)};`));
      return out;
    }
    return [...pre, `[${pat.join(", ")}] = ${v};`];
  }
  private pattern(n: any): { pat: string[]; pre: string[] } {
    const one = (t: any): string => { const k = kind(t); if (k === "InstanceVariableTarget") return this.ivar(t.name, t).c; if (k === "LocalVariableTarget") { const v = this.variable(t); this.note(v, ANY); return v.js; } return ""; };
    return { pat: [...n.lefts.map(one), ...(n.rest?.expression ? [`...${one(n.rest.expression)}`] : [])], pre: [] };
  }
  /** Assignment to an arbitrary target node with an already-emitted value. */
  private target(t: any, v: string): string {
    switch (kind(t)) {
      case "LocalVariableTarget": { const x = this.variable(t); this.note(x, ANY); return `${x.js} = ${v}`; }
      case "InstanceVariableTarget": return `${this.ivar(t.name, t).c} = ${v}`;
      case "CallTarget": return `rb.call(${this.expr(t.receiver).c}, ${str(t.name)}, [${v}])`;
      case "IndexTarget": return `rb.setIdx(${this.expr(t.receiver).c}, ${this.expr(argsOf(t)[0]).c}, ${v})`;
      case "MultiTarget": { // nested destructuring
        const m = `$m${++this.ids}`, L = t.lefts.length, R = t.rights.length, out = t.lefts.map((x: any, i: number) => this.target(x, `${m}[${i}] ?? null`));
        if (t.rest?.expression) out.push(this.target(t.rest.expression, `${m}.slice(${L}, ${m}.length - ${R})`));
        t.rights.forEach((x: any, i: number) => out.push(this.target(x, `${m}[${m}.length - ${R - i}] ?? null`)));
        return `((${m}: any[]) => { ${out.join("; ")}; })(rb.toArray(${v}))`;
      }
      case "ClassVariableTarget": return `${this.cvar(t.name)} = ${v}`;
      default: return this.unsupported(t, `assignment to ${kind(t)}`).c;
    }
  }
  /** `lvalue = value`, where the lvalue is an ordinary read expression. */
  private assign(lv: any, v: E): string {
    switch (kind(lv)) {
      case "LocalVariableRead": { const x = this.variable(lv); this.note(x, v.t); return `${x.js} = ${v.c}`; }
      case "InstanceVariableRead": return `${this.ivar(lv.name, lv).c} = ${v.c}`;
      case "Call":
        if (lv.name === "[]") return `rb.setIdx(${this.expr(lv.receiver).c}, ${this.expr(argsOf(lv)[0]).c}, ${v.c})`;
        if (!argsOf(lv).length) { if (!lv.receiver) return this.selfCallCode(lv.name + "=", [v.c]); return `rb.call(${this.expr(lv.receiver).c}, ${str(lv.name + "=")}, [${v.c}])`; }
    }
    return this.unsupported(lv, "in-place string mutation of a value that cannot be reassigned").c;
  }
  /** `x << y` where x may turn out to be a String: JS strings are immutable, so the result is stored back. */
  private shlAssign(n: any, r: E): boolean { return /^(LocalVariable|InstanceVariable)Read$/.test(kind(n.receiver)) && !(this.self.ty.k === "class" && this.self.cls) && (r.t.k === "any" || r.t.k === "opt" && !["arr", "inst", "hash", "rel"].includes(r.t.of.k)); }
  private mutate(n: any): string[] {
    this.diag(n, "note", "string-mutation", `${n.name} rewritten as reassignment; other references to the same String object will not see the change`);
    const r = this.expr(n.receiver), base = n.name.slice(0, -1), a = this.args(n);
    const v = bare(r.t).k === "str" && r.t.k === "str" ? `rb.Str.${mangle(base)}(${[r.c, ...a.list].join(", ")})` : `rb.call(${r.c}, ${str(base)}, [${a.list.join(", ")}]${a.block ? ", " + a.block : ""})`;
    return [`${this.assign(n.receiver, e(v, r.t.k === "str" ? STR : ANY))};`];
  }

  // ------------------------------------------------------------ expressions
  /** Can the node be written as a JS expression without a wrapper function? */
  private simple(n: any): boolean {
    if (!n) return true;
    const k = kind(n);
    if (k === "If" || k === "Unless") { const el = k === "If" ? n.subsequent : n.elseClause; return this.simple(n.predicate) && one(n.statements) && (!el || (kind(el) === "Else" ? one(el.statements) : this.simple(el))) && this.simple(n.statements?.body[0]) && this.simple(kind(el) === "Else" ? el.statements?.body[0] : null); }
    if (k === "Parentheses") return !n.body || (n.body.body?.length === 1 && this.simple(n.body.body[0]));
    return !["Case", "CaseMatch", "Begin", "While", "Until", "For", "Return", "Next", "Break", "MultiWrite", "RescueModifier", "Def", "Statements"].includes(k) && !(k === "LocalVariableWrite" && !this.simple(n.value));
  }
  private iife(n: any): E {
    const r = this.withFn("iife", n, this.self, () => this.stmt(n, RET));
    let t: Ty = r.fn.rets[0] ?? ANY; for (const x of r.fn.rets) t = join(t, x);
    return e(`(() => {\n${indent([...r.hoist, ...r.lines]).join("\n")}\n})()`, t);
  }
  cond(n: any, neg = false): string {
    const k = kind(n);
    if (k === "Parentheses" && n.body?.body?.length === 1) return this.cond(n.body.body[0], neg);
    if (k === "Call" && n.name === "!" && !argsOf(n).length) return this.cond(n.receiver, !neg);
    if (k === "And" || k === "Or") {
      const and = (k === "And") !== neg;
      const side = (x: any) => { const c = this.cond(x, neg), kk = kind(x) === "Parentheses" ? kind(x.body?.body?.[0]) : kind(x); return kk === "And" || kk === "Or" ? `(${c})` : c; };
      return `${side(n.left)} ${and ? "&&" : "||"} ${side(n.right)}`;
    }
    const x = this.expr(n);
    if (jsTruthy(x.t)) return neg ? (x.p === EQ && /^[\w$.()\[\]"]+ === [\w$."]+$/.test(x.c) ? x.c.replace(" === ", " !== ") : `!${wrap(x, UN)}`) : x.c;
    return `${neg ? "!" : ""}rb.truthy(${x.c})`;
  }
  private elem(n: any): string { return kind(n) === "Splat" ? `...${this.toA(n.expression)}` : this.expr(n).c; }
  private toA(n: any): string { const x = this.expr(n); return x.t.k === "arr" ? wrap(x, PRIM) : `rb.toArray(${x.c})`; }
  private hashLit(n: any): E {
    const es: any[] = n.elements;
    if (!es.length) return e("rb.shash({})", { k: "hash", key: ANY, val: ANY });
    const sym = es.every((x) => kind(x) === "Assoc" && kind(x.key) === "Symbol" && !/^\d+$/.test(x.key.unescaped.value));
    const t: Ty = { k: "hash", key: ANY, val: ANY };
    if (sym) return e(`rb.shash(${this.objLit(es)})`, t);
    if (es.every((x) => kind(x) === "Assoc")) return e(`rb.hash(${lines(es.map((x) => `[${this.expr(x.key).c}, ${this.expr(x.value).c}]`), "", "")})`, t);
    // `{ **a, b: 1 }`: later entries win, order as written.
    return e(`rb.shash({}).merge(${es.map((x) => (kind(x) === "Assoc" ? `rb.hash([${this.expr(x.key).c}, ${this.expr(x.value).c}])` : this.expr(x.value).c)).join(", ")})`, t);
  }
  private objLit(es: any[]): string {
    return lines(es.map((x) => {
      if (kind(x) === "AssocSplat") return `...rb.hashToKw(${this.expr(x.value).c})`;
      const k = x.key.unescaped.value, v = this.expr(kind(x.value) === "Implicit" ? x.value.value : x.value).c;
      return v === k ? k : `${prop(k)}: ${v}`;
    }), "{ ", " }");
  }
  /** Bare keyword arguments: a plain object, unless some key is not a symbol. */
  private kwLit(n: any): { code: string; plain: boolean } {
    const es: any[] = n.elements;
    if (es.every((x) => kind(x) === "AssocSplat" || (kind(x.key) === "Symbol" && !/^\d+$/.test(x.key.unescaped.value)))) return { code: this.objLit(es), plain: true };
    return { code: this.hashLit(n).c, plain: false };
  }
  private ivar(name: string, n: any): E {
    const id = name.slice(1);
    if (this.self.ivars?.has(name)) return e(`${this.self.code}.$${id}`, this.self.ivars.get(name)!);
    if (this.self.ty.k === "class" && this.self.cls) return e(`${this.self.code}.$${id}`);
    void n;
    const t = this.self.cls ? this.p.lookup(this.self.cls.name, (c) => c.ivarTys.get(name)) : undefined;
    return e(`${this.self.code}.$${id}`, t ?? ANY);
  }
  private cvar(name: string): string {
    const owner = this.lexCls ? this.p.lookup(this.lexCls.name, (c) => (c.cvars.has(name) ? c : undefined)) ?? this.lexCls : null;
    return owner ? `${this.importFrom(owner)}.$$${name.slice(2)}` : `rb.main.$$${name.slice(2)}`;
  }
  private interp(parts: any[], esc: (s: string) => string): string {
    return parts.map((x) => {
      if (kind(x) === "String") return esc(x.unescaped.value);
      if (kind(x) === "InterpolatedString") return this.interp(x.parts, esc);
      const b = kind(x) === "EmbeddedStatements" ? x.statements : x.variable;
      if (!b || (b.body && !b.body.length)) return "";
      const v = this.expr(b.body ? (b.body.length === 1 ? b.body[0] : b) : b);
      return "${" + (v.t.k === "str" || v.t.k === "int" ? v.c : `rb.${v.t.k === "float" ? "floStr" : "to_s"}(${v.c})`) + "}";
    }).join("");
  }

  expr(n: any, voided = false): E {
    const k = kind(n);
    switch (k) {
      case "Nil": return e("null", NIL);
      case "True": return e("true", BOOL); case "False": return e("false", BOOL);
      case "Self": return e(this.self.code, this.self.ty);
      case "Integer": { const v = n.value; if (!Number.isSafeInteger(Number(v))) this.diag(n, "warning", "bigint", "integer literal exceeds the range JS numbers represent exactly"); return e(String(v), INT, Number(v) < 0 ? UN : PRIM); }
      case "Float": if (Number.isInteger(n.value)) this.diag(n, "note", "float-identity", `${this.src(n)} is the same JS number as the integer ${n.value}; to_s and Integer#/ will treat it as one`); return e(String(n.value), FLOAT, n.value < 0 ? UN : PRIM);
      case "String": return e(str(n.unescaped.value), STR);
      case "XString": case "InterpolatedXString": return this.unsupported(n, "shell command literal");
      case "Symbol": return e(`rb.sym${member(n.unescaped.value)}`, SYM);
      case "InterpolatedString": { if (n.parts.every((x: any) => kind(x) === "String")) return e(str(n.parts.map((x: any) => x.unescaped.value).join("")), STR); return e("`" + this.interp(n.parts, tpl) + "`", STR); }
      case "InterpolatedSymbol": return e("Symbol.for(`" + this.interp(n.parts, tpl) + "`)", SYM);
      case "RegularExpression": case "InterpolatedRegularExpression": {
        const fl = (n.isIgnoreCase() ? "i" : "") + (n.isMultiLine() ? "m" : "") + (n.isExtended() ? "x" : "");
        if (k === "InterpolatedRegularExpression") return e("rb.regex(`" + this.interp(n.parts, tpl) + "`" + (fl ? `, "${fl}"` : "") + ")", { k: "regex" });
        try { const r = translateRegex(n.unescaped.value, fl); new RegExp(r.source, r.flags); return e(`/${r.source.replace(/\\?\//g, "\\/").replace(/\n/g, "\\n") || "(?:)"}/${r.flags}`, { k: "regex" }); } catch (x: any) { return this.unsupported(n, `regex ${this.src(n)}: ${x.message}`); }
      }
      case "Array": { const ts = n.elements.map((x: any) => (kind(x) === "Splat" ? ANY : this.expr(x).t)); const t = ts.length ? ts.reduce(join) : ANY; return e(lines(n.elements.map((x: any) => this.elem(x)), "[", "]"), arr(t)); }
      case "Hash": return this.hashLit(n);
      case "KeywordHash": return this.hashLit(n);
      case "Range": return e(`new rb.Range(${n.left ? this.expr(n.left).c : "null"}, ${n.right ? this.expr(n.right).c : "null"}${n.isExcludeEnd() ? ", true" : ""})`, inst("Range"));
      case "Implicit": return this.expr(n.value);
      case "Parentheses": { if (!n.body) return e("null", NIL); if (this.simple(n)) { const x = this.expr(n.body.body[0]); return x; } return this.iife(n.body); }
      case "Statements": return n.body.length === 1 ? this.expr(n.body[0]) : this.iife(n);
      case "ConstantRead": case "ConstantPath": return this.constant(n);
      case "LocalVariableRead": { const v = this.variable(n); return e(v.js, v.ty); }
      case "ItLocalVariableRead": return e("it");
      case "InstanceVariableRead": { if (this.self.ty.k === "class" && this.self.cls) return e(`rb.civar(${this.self.code}, ${str(n.name.slice(1))})`); return this.ivar(n.name, n); }
      case "ClassVariableRead": return e(this.cvar(n.name));
      case "NumberedReferenceRead": return e(`rb.nth(${n.number})`, opt(STR));
      case "ConstantWrite": return e(`rb.constSet(${this.self.code}, ${str(n.name)}, ${this.expr(n.value).c})`);
      case "GlobalVariableRead": if (n.name === "$~") return e("rb.lastMatch()"); if (n.name === "$!" || n.name === "$ERROR_INFO") return e("rb.errinfo()"); return this.unsupported(n, `global variable ${n.name}`);
      case "SourceFile": return e(str(this.f.path), STR);
      case "LocalVariableWrite": { const x = this.expr(n.value), v = this.variable(n); this.note(v, x.t); return e(`${v.js} = ${x.c}`, x.t, ASSIGN); }
      case "InstanceVariableWrite": { const x = this.expr(n.value); return e(`${this.ivar(n.name, n).c} = ${x.c}`, x.t, ASSIGN); }
      case "ClassVariableWrite": { const x = this.expr(n.value); return e(`${this.cvar(n.name)} = ${x.c}`, x.t, ASSIGN); }
      case "LocalVariableOrWrite": case "InstanceVariableOrWrite": case "ClassVariableOrWrite": case "LocalVariableAndWrite": case "InstanceVariableAndWrite": case "LocalVariableOperatorWrite": case "InstanceVariableOperatorWrite": case "ClassVariableOperatorWrite": {
        const v = k.startsWith("Local") ? this.variable(n) : null;
        const cur = v ? e(v.js, v.ty) : k.startsWith("Inst") ? this.ivar(n.name, n) : e(this.cvar(n.name)), x = this.expr(n.value);
        if (/Operator/.test(k)) { const r = this.binary(n.binaryOperator, cur, x, n); if (v) this.note(v, r.t); return e(isNum(cur.t) && isNum(x.t) && /^[-+*]$/.test(n.binaryOperator) ? `${cur.c} ${n.binaryOperator}= ${x.c}` : `${cur.c} = ${r.c}`, r.t, ASSIGN); }
        const or = /OrWrite/.test(k); if (v) this.note(v, x.t);
        if (voided) return e(`if (${or ? "!" : ""}${jsTruthy(cur.t) ? cur.c : `rb.truthy(${cur.c})`}) ${cur.c} = ${x.c}`, ANY, ASSIGN);
        return e(`rb.${or ? "or" : "and"}(${cur.c}, () => (${cur.c} = ${x.c}))`, or ? bare(x.t) : ANY);
      }
      case "IndexOrWrite": case "IndexAndWrite": case "IndexOperatorWrite": case "CallOrWrite": case "CallAndWrite": case "CallOperatorWrite": {
        const ix = k.startsWith("Index"), r = this.expr(n.receiver ?? { constructor: { name: "SelfNode" } }), ks = ix ? argsOf(n).map((a: any) => this.expr(a)) : [];
        const pure = [r, ...ks].every((x) => /^(this|[\w$.]+|"[^"]*")$/.test(x.c)), o = pure ? r.c : "$o", key = pure ? ks.map((x) => x.c).join(", ") : "$k";
        const get = ix ? `rb.idx(${o}, ${key})` : `rb.call(${o}, ${str(n.readName)})`;
        const set = (v: string) => (ix ? `rb.setIdx(${o}, ${key}, ${v})` : `rb.call(${o}, ${str(n.writeName)}, [${v}])`);
        const x = this.expr(n.value);
        const c = /Operator/.test(k) ? set(this.binary(n.binaryOperator, e(get), x, n).c) : `rb.${/Or/.test(k) ? "or" : "and"}(${get}, () => ${set(x.c)})`;
        return e(pure ? c : `((${["$o: any", ...(ix ? ["$k: any"] : [])].join(", ")}) => ${c})(${[r, ...ks].map((x) => x.c).join(", ")})`);
      }
      case "And": case "Or": {
        const a = this.expr(n.left), b = this.expr(n.right), and = k === "And";
        const t = and ? (a.t.k === "bool" && b.t.k === "bool" ? BOOL : jsTruthy(a.t) && a.t.k !== "opt" && a.t.k !== "bool" ? b.t : ANY) : same(bare(a.t), bare(b.t)) ? b.t : ANY;
        if (jsTruthy(a.t) && this.simple(n.right)) return e(`${wrap(a, and ? AND : OR)} ${and ? "&&" : "||"} ${wrap(b, and ? AND + 1 : OR + 1)}`, t, and ? AND : OR);
        return e(`rb.${and ? "and" : "or"}(${a.c}, () => ${b.c.startsWith("{") ? `(${b.c})` : b.c})`, t);
      }
      case "If": case "Unless": {
        if (!this.simple(n)) return this.iife(n);
        const el = k === "If" ? n.subsequent : n.elseClause;
        const c = this.cond(n.predicate, k === "Unless"), a = n.statements ? this.expr(n.statements.body[0]) : e("null", NIL);
        const b = !el ? e("null", NIL) : kind(el) === "Else" ? (el.statements ? this.expr(el.statements.body[0]) : e("null", NIL)) : this.expr(el);
        return e(`${/[=|&]|\?/.test(c) && !/^[\w.]+\(.*\)$/.test(c) ? c : c} ? ${wrap(a, COND)} : ${wrap(b, COND)}`, join(a.t, b.t), COND);
      }
      case "Case": case "Begin": case "While": case "Until": case "RescueModifier": case "MultiWrite": case "Return": case "Next": case "Break": return this.iife(n);
      case "Lambda": return this.lambda(n, null);
      case "Defined": { const v = n.value, kk = kind(v); if (kk === "InstanceVariableRead") return e(`(Object.hasOwn(${this.self.code}, "$${v.name.slice(1)}") ? "instance-variable" : null)`, opt(STR)); if (/^Constant/.test(kk)) return e(`(rb.safe_constantize(${str(constName(v) ?? "")}) ? "constant" : null)`, opt(STR)); return this.unsupported(n, "defined?"); }
      case "Yield": { const b = this.blockName(); const a = this.args(n); return e(`rb.yld(${[b, ...a.list].join(", ")})`); }
      case "Super": case "ForwardingSuper": return this.superCall(n);
      case "Call": return this.call(n, voided);
      default: return this.unsupported(n, `${k} syntax`);
    }
  }
  private defFnOf(): Fn | null { let f: Fn | null = this.fn; while (f && f.kind !== "def") f = f.scopeUp; return f; }
  private blockName(): string { const f = this.defFnOf(); if (!f) return "$block"; f.block ??= "$block"; return f.block; }
  private superCall(n: any): E {
    const d = this.defFnOf()?.def;
    if (!d) return this.unsupported(n, "super outside a method");
    const cls = this.self.cls;
    if (cls && cls.includes.some((m) => this.p.classes.has(m) && this.p.findMethod(m, d.name))) return this.unsupported(n, `super into included module method ${d.name}`);
    let list: string[];
    if (kind(n) === "Super") { const a = this.args(n); list = [...a.list, ...(a.block ? [a.block] : [])]; }
    else { const p = d.parameters; list = [...(p?.requireds ?? []), ...(p?.optionals ?? [])].map((x: any) => jsName(x.name)); if (p?.rest?.name) list.push(`...${jsName(p.rest.name)}`); if (p?.keywords?.length || p?.keywordRest) list.push(`{ ${[...p.keywords.map((x: any) => jsName(x.name)), ...(p.keywordRest?.name ? [`...${jsName(p.keywordRest.name)}`] : [])].join(", ")} }`); }
    if (this.fn.kind !== "def" && this.fn.kind !== "iife") { /* arrows keep `super` */ }
    return e(`super.${mangle(d.name)}(${list.join(", ")})`);
  }

  // ------------------------------------------------------------ calls
  args(n: any, o: { hashify?: boolean; block?: Ty; name?: string; recv?: E; self?: Self | null } = {}): { list: string[]; kw: boolean; block: string | null; brk: string | null; blkRet: Ty } {
    const list: string[] = []; let kw = false;
    for (const a of argsOf(n)) {
      if (kind(a) === "KeywordHash") { if (o.hashify) list.push(this.hashLit(a).c); else { const k = this.kwLit(a); list.push(k.code); kw = k.plain; } }
      else if (kind(a) === "Lambda" || (kind(a) === "Call" && a.name === "lambda" && !a.receiver && a.block)) list.push(this.lambda(kind(a) === "Lambda" ? a : a.block, !n.receiver && this.self.dsl ? blockSelf(this, n.name, n, true) : null).c);
      else if (kind(a) === "ForwardingArguments") list.push("...rb.fwdArgs($fwd)");
      else list.push(this.elem(a));
    }
    let block: string | null = null, brk: string | null = null, blkRet: Ty = ANY;
    if (kind(n.block) === "BlockArgument") {
      const x = n.block.expression;
      if (!x) block = this.blockName();
      else if (kind(x) === "Symbol") { const pt = blockParamTypes(this, n, o.recv)[0]; if (pt && pt.k !== "any") { const v = "x", r = this.send(e(v, pt), x.unescaped.value, [], null, n); block = `(${v}: ${this.ts(pt)}) => ${r.c}`; blkRet = r.t; } else block = `rb.toProc(${this.expr(x).c})`; }
      else { const v = this.expr(x); block = v.t.k === "proc" || (kind(x) === "LocalVariableRead" && v.c === this.defFnOf()?.block) ? v.c : `rb.toProc(${v.c})`; }
    } else if (argsOf(n).some((a) => kind(a) === "ForwardingArguments")) block = "rb.fwdBlock($fwd)";
    else if (n.block) { const b = this.blockFn(n.block, n, o.recv); block = b.code; brk = b.brk; blkRet = b.ret; }
    return { list, kw, block, brk, blkRet };
  }
  private lambda(n: any, self: Self | null): E { const b = this.fnLit(n, "lambda", self, [], false); return e(b.code, PROC, ASSIGN); }
  private blockFn(n: any, call: any, recv?: E) {
    const self = blockSelf(this, call.name, call, false, recv);
    return this.fnLit(n, "block", self, blockParamTypes(this, call, recv), EACH.has(call.name) && !self);
  }
  /** A function literal; an arrow unless `self` is rebound by the callee. */
  fnLit(n: any, k: "block" | "lambda", self: Self | null, tys: Ty[], isVoid: boolean): { code: string; brk: string | null; ret: Ty } {
    let ps: string[] = [];
    const r = this.stable(() => this.withFn(k, n, self ?? this.self, () => {
      const pr = this.params(kind(n.parameters) === "BlockParameters" ? n.parameters.parameters : null, tys, true);
      ps = pr.list;
      if (kind(n.parameters) === "ItParameters") ps = [`it: ${this.ts(tys[0] ?? ANY)}`];
      if (kind(n.parameters) === "NumberedParameters") ps = Array.from({ length: n.parameters.maximum }, (_, i) => { const v = this.fn.vars.get(`_${i + 1}`) ?? null; if (v) { v.declared = v.param = true; v.ty = tys[i] ?? ANY; } return `_${i + 1}: any`; });
      const b = kind(n.body) === "Begin" ? this.stmt(n.body, isVoid ? VOIDS : RET) : this.list(n.body, isVoid ? VOIDS : RET);
      return [...pr.pre, ...b];
    }, { void: isVoid }));
    const f = r.fn, ret = f.rets.length ? f.rets.reduce(join) : ANY;
    let body = [...r.hoist, ...r.lines];
    if (f.tag) body = [`return rb.catching(($r${f.id}) => {`, ...indent(body), "});"];
    const one1 = body.length === 1 && !f.tag && !body[0].startsWith("//") ? /^(return )?([\s\S]*);$/.exec(body[0]) : null;
    const okOne = one1 && (one1[1] || (isVoid && !/^(if|return|throw|const|let|for|while|continue|break)\b/.test(one1[2])));
    let code: string;
    if (self) { const th = `this: ${self.ts ?? "any"}`; code = body.length === 0 ? `function (${[th, ...ps].join(", ")}) {}` : okOne && !one1![2].includes("\n") ? `function (${[th, ...ps].join(", ")}) { ${body[0]} }` : `function (${[th, ...ps].join(", ")}) {\n${indent(body).join("\n")}\n}`; }
    else if (!body.length) code = `(${ps.join(", ")}) => {}`;
    else if (okOne && one1[1] && one1[2] === "[]") code = `(${ps.join(", ")}): any[] => []`;
    else if (okOne && one1[1]) code = `(${ps.join(", ")}) => ${one1[2].startsWith("{") ? `(${one1[2]})` : one1[2]}`;
    else if (okOne) code = `(${ps.join(", ")}) => { ${body[0]} }`;
    else code = `(${ps.join(", ")}) => {\n${indent(body).join("\n")}\n}`;
    return { code, brk: f.brk ? `$b${f.id}` : null, ret };
  }
  params(p: any, tys: (Ty | null)[], block = false): { list: string[]; pre: string[]; kw: boolean; opt: number | null } {
    const list: string[] = [], pre: string[] = [];
    if (!p) return { list, pre, kw: false, opt: null };
    const decl = (name: string, t: Ty = ANY) => { const v = this.fn.vars.get(name); if (v) { v.declared = v.param = true; v.ty = v.writes > 0 ? ANY : t; return v.js; } return jsName(name); };
    const destr = (t: any): string => `[${[...t.lefts.map((x: any) => (kind(x) === "MultiTarget" ? destr(x) : decl(x.name))), ...(t.rest?.expression ? [`...${decl(t.rest.expression.name)}`] : [])].join(", ")}]`;
    p.requireds.forEach((x: any, i: number) => { if (kind(x) === "MultiTarget") { if (x.rights.length) this.unsupported(x, "destructuring with trailing targets"); list.push(`${destr(x)}: any`); } else { const t = tys[i] ?? ANY; list.push(`${uniq(decl(x.name, t), list)}: ${this.ts(t)}`); } });
    const n0 = p.requireds.length;
    p.optionals.forEach((x: any, i: number) => { const v = this.expr(x.value), t = tys[n0 + i] ?? ANY; list.push(`${decl(x.name, t)}: ${this.ts(t)} = ${v.c}`); });
    if (p.posts.length) this.unsupported(p, "required parameters after optional ones");
    const hasKw = p.keywords.length > 0 || kind(p.keywordRest) === "KeywordRestParameter";
    const kws = () => {
      const ds = p.keywords.map((x: any) => { const js = decl(x.name), key = js === x.name ? js : `${x.name}: ${js}`; return kind(x) === "OptionalKeywordParameter" ? `${key} = ${this.expr(x.value).c}` : `${key} = rb.missing(${str(x.name)})`; });
      if (p.keywordRest?.name) { const js = decl(p.keywordRest.name); ds.push(`...$kw`); pre.push(`const ${js} = rb.kwToHash($kw);`); }
      return `{ ${ds.join(", ")} }`;
    };
    if (kind(p.keywordRest) === "ForwardingParameter") { list.push("...$fwd: any[]"); return { list, pre, kw: true, opt: null }; }
    if (p.rest) {
      const r = p.rest.name ? decl(p.rest.name) : "$rest";
      if (kind(p.rest) === "ImplicitRest") list.push(`..._: any[]`);
      else list.push(`...${r}: any[]`);
      if (p.block?.name) pre.push(`const ${decl(p.block.name)} = rb.takeBlock(${r});`);
      if (hasKw) { const k = kws(); pre.unshift(`const ${k}: any = rb.takeKw(${r});`); if (p.block?.name) pre.unshift(pre.splice(pre.findIndex((l) => l.includes("takeBlock")), 1)[0]); }
      else if (!block) pre.push(`rb.kwLast(${r});`);
    } else {
      if (hasKw) list.push(`${kws()}: any = {}`);
      if (p.block?.name) list.push(`${decl(p.block.name)}: any = null`);
    }
    if (p.block?.name) this.fn.block = jsName(p.block.name);
    return { list, pre, kw: hasKw, opt: p.optionals.length && (hasKw || p.block) && !p.rest ? n0 + p.optionals.length : null };
  }

  appMethod(name: string): Method | undefined { const s = this.self; if (s.ty.k === "class") return this.p.findStatic(s.ty.name, name); return s.ty.k === "inst" ? this.p.findMethod(s.ty.name, name) : undefined; }
  private selfCallCode(name: string, list: string[]): string { return this.appMethod(name) ? `${this.self.code}.${mangle(name)}(${list.join(", ")})` : `rb.call(${this.self.code}, ${str(name)}, [${list.join(", ")}])`; }
  private raise(n: any): string {
    const a = argsOf(n);
    if (!a.length) return "rb.errinfo()";
    const pos = a.filter((x) => kind(x) !== "KeywordHash" || a.length === 1);
    if (pos.length < a.length) this.diag(n, "warning", "raise-options", "raise ... cause:/keyword options are ignored");
    return `rb.exc(${pos.slice(0, 2).map((x) => this.expr(x).c).join(", ")})`;
  }
  private binary(op: string, a: E, b: E, n: any): E {
    const [fn, pr] = OPS[op] ?? [];
    if (fn) {
      if (op === "/" && isNum(a.t) && isNum(b.t) && (a.t.k === "float" || b.t.k === "float")) { this.stats.direct++; return e(`${wrap(a, pr)} / ${wrap(b, pr + 1)}`, FLOAT, pr); }
      if (isNum(a.t) && isNum(b.t) && !["/", "%"].includes(op)) { this.stats.direct++; return e(`${wrap(a, op === "**" ? UN + 1 : pr)} ${op} ${wrap(b, pr + 1)}`, pr === REL ? BOOL : a.t.k === "float" || b.t.k === "float" ? FLOAT : INT, pr); }
      if (op === "+" && a.t.k === "str" && b.t.k === "str") { this.stats.direct++; return e(`${wrap(a, pr)} + ${wrap(b, pr + 1)}`, STR, pr); }
      const t: Ty = pr === REL ? BOOL : a.t.k === "str" && (op === "+" || op === "%") ? STR : a.t.k === "arr" && op === "+" ? (b.t.k === "arr" && same(a.t, b.t) ? a.t : arr(ANY)) : isNum(a.t) && isNum(b.t) ? (a.t.k === "float" || b.t.k === "float" ? FLOAT : INT) : ANY;
      return e(`rb.${fn}(${a.c}, ${b.c})`, t);
    }
    switch (op) {
      case "==": case "!=": {
        const direct = (isPrim(a.t) && isPrim(bare(b.t)) || isPrim(b.t) && isPrim(bare(a.t))) && a.t.k !== "nil" && b.t.k !== "nil";
        if (direct) { this.stats.direct++; return e(`${wrap(a, EQ + 1)} ${op}= ${wrap(b, EQ + 1)}`, BOOL, EQ); }
        return e(`${op === "!=" ? "!" : ""}rb.eq(${a.c}, ${b.c})`, BOOL, op === "!=" ? UN : PRIM);
      }
      case "===": return e(`rb.caseEq(${a.c}, ${b.c})`, BOOL);
      case "<=>": return e(`rb.cmpOrNil(${a.c}, ${b.c})`, opt(INT));
      case "<<": return e(`rb.shl(${a.c}, ${b.c})`, a.t);
    }
    void n;
    return e(`rb.call(${a.c}, ${str(op)}, [${b.c}])`);
  }

  private call(n: any, voided: boolean): E {
    const name: string = n.name, a = argsOf(n);
    if (!n.receiver) return this.selfCall(n, voided);
    const rk = kind(n.receiver);
    if (rk === "ConstantRead" && n.receiver.name === "T") { const t = this.sorbet(n, name, a); if (t) return t; }
    if (name === "!" && !a.length) return e(this.cond(n.receiver, true), BOOL, UN - (/^!/.test(this.cond(n.receiver, true)) ? 0 : UN - AND + 1));
    if (name === "-@" && !a.length) { const x = this.expr(n.receiver); return isNum(x.t) ? e(`-${wrap(x, UN + 1)}`, x.t, UN) : e(`rb.call(${x.c}, "-@")`); }
    if (name === "class" && rk === "Self") return e(`(${this.self.code}.constructor as any)`, this.self.ty.k === "inst" ? { k: "class", name: this.self.ty.name } : ANY);
    const r = this.expr(n.receiver);
    if (n.isSafeNavigation()) {
      if (name.endsWith("=") && !/[=!]=$/.test(name)) return e(`rb.scall(${r.c}, ${str(name)}, [${this.expr(a[0]).c}])`);
      const ar = this.args(n, { recv: r }), t = this.typedSend(e("$", bare(r.t)), name, ar, n);
      if (t && t.c.startsWith("$.")) { this.stats.direct++; return e(`${wrap(r, PRIM)}?.${t.c.slice(2)} ?? null`, opt(t.t), OR - 1); }
      this.stats.dynamic++;
      return e(`rb.scall(${[r.c, str(name), ...(ar.list.length || ar.block ? [`[${ar.list.join(", ")}]`] : []), ...(ar.block ? [ar.block] : [])].join(", ")})`);
    }
    if (a.length === 1 && !n.block && kind(a[0]) !== "Splat" && kind(a[0]) !== "KeywordHash" && (OPS[name] || ["==", "!=", "===", "<=>", "<<"].includes(name))) { if (name === "<<" && (r.t.k === "str" || this.shlAssign(n, r)) && /Read$/.test(kind(n.receiver))) return e(this.assign(n.receiver, e(`rb.shl(${r.c}, ${this.expr(a[0]).c})`, r.t)), r.t, ASSIGN); return this.binary(name, r, this.expr(a[0]), n); }
    if (name === "[]" && !n.block && a.length && a.every((x) => !/Splat|KeywordHash/.test(kind(x)))) {
      if (r.t.k === "class" || (r.t.k === "any" && /^rb\./.test(r.c) && rk.startsWith("Constant"))) return e(`${r.c}.at(${a.map((x) => this.expr(x).c).join(", ")})`);
      const ks = a.map((x) => this.expr(x));
      return e(`rb.idx(${[r.c, ...ks.map((x) => x.c)].join(", ")})`, a.length > 1 ? ANY : r.t.k === "arr" && ks[0].t.k === "int" ? opt(r.t.of) : r.t.k === "str" ? opt(STR) : r.t.k === "hash" ? ANY : ANY);
    }
    if (name === "[]=" && a.length === 2) { const v = this.expr(a[1]); return e(`rb.setIdx(${r.c}, ${this.expr(a[0]).c}, ${v.c})`, v.t); }
    if (name.endsWith("=") && !/^(==|!=|<=|>=|===)$/.test(name) && a.length === 1) {
      const v = this.expr(a[0]);
      const go = (x: string) => { const s = this.typedSend(r, name, { list: [x], kw: false, block: null, brk: null, blkRet: ANY }, n); if (s) this.stats.direct++; else this.stats.dynamic++; return s?.c ?? `rb.call(${r.c}, ${str(name)}, [${x}])`; };
      return voided ? e(go(v.c)) : e(`(($v) => (${go("$v")}, $v))(${v.c})`, v.t);
    }
    if (STR_BANG.has(name) && name !== "sub!" ) this.diag(n, "error", "string-mutation", `the result of ${name} is used; in-place string mutation is only supported as a statement`);
    const ar = this.args(n, { recv: r, hashify: hashable.has(name) || r.t.k === "arr" });
    return this.brkWrap(ar.brk, this.send(r, name, ar.list, ar, n));
  }
  private brkWrap(b: string | null, x: E): E { return b ? e(`rb.catching((${b}) => ${x.c})`) : x; }
  send(r: E, name: string, list: string[], ar: ReturnType<Emitter["args"]> | null, n: any): E {
    const full = ar ?? { list, kw: false, block: null, brk: null, blkRet: ANY };
    const t = full.block === "rb.fwdBlock($fwd)" ? null : this.typedSend(r, name, full, n);
    if (t) { this.stats.direct++; return t; }
    this.stats.dynamic++;
    const tail = full.list.length || full.block ? [`[${full.list.join(", ")}]`] : [];
    return e(`rb.call(${[r.c, str(name), ...tail, ...(full.block ? [full.block] : [])].join(", ")})`, builtinReturn(this, r.t, name, full));
  }
  /** Arguments laid out for a known app method: missing optionals become undefined so kwargs and block land in place. */
  private fit(m: Method, ar: { list: string[]; kw: boolean; block: string | null }, n: any): string[] {
    const a = argsOf(n), list = [...ar.list];
    if (ar.kw && !m.hasKw) { const k = a.at(-1); list[list.length - 1] = this.hashLit(k).c; }
    const splat = list.some((x) => x.startsWith("..."));
    if (splat || m.rest) return [...list, ...(ar.block ? [ar.block] : [])];
    const pos = ar.kw && m.hasKw ? list.length - 1 : list.length;
    if (pos > m.params.length && m.source === "app") this.diag(n, "warning", "arity", `${m.name} takes ${m.params.length} positional argument(s), given ${pos}`);
    if ((ar.kw && m.hasKw) || ar.block) list.splice(pos, 0, ...Array(Math.max(0, m.params.length - pos)).fill("undefined"));
    if (ar.block) { if (m.hasKw && !ar.kw) list.push("undefined"); list.push(ar.block); }
    return list;
  }
  private typedSend(r: E, name: string, ar: { list: string[]; kw: boolean; block: string | null; blkRet?: Ty }, n: any): E | null {
    const js = mangle(name), R = wrap(r, PRIM), t = r.t, all = [...ar.list, ...(ar.block ? [ar.block] : [])];
    const recvless = !n || kind(n) !== "Call" ? {} : n; void recvless;
    switch (name) {
      case "nil?": return e(`rb.isNil(${r.c})`, BOOL);
      case "is_a?": case "kind_of?": return e(`rb.is_a(${r.c}, ${ar.list[0]})`, BOOL);
      case "to_s": if (!ar.list.length) return t.k === "str" ? r : e(`rb.${t.k === "float" ? "floStr" : "to_s"}(${r.c})`, STR); break;
      case "inspect": return e(`rb.${t.k === "float" ? "floStr" : "inspect"}(${r.c})`, STR);
      case "freeze": if (isPrim(t) || t.k === "arr" || t.k === "hash") return r; break;
      case "itself": return r;
      case "call": if (t.k === "proc") return e(`${R}(${all.join(", ")})`); break;
      case "present?": case "blank?": case "presence": if (["str", "int", "float", "bool", "nil", "arr"].includes(bare(t).k)) return e(`rb.Kernel.${js}(${r.c})`, name === "presence" ? opt(bare(t)) : BOOL); break;
      case "respond_to?": return e(`rb.respond_to(${[r.c, ...ar.list].join(", ")})`, BOOL);
    }
    const b = bare(t);
    if (b.k === "inst" || b.k === "class") {
      const st = b.k === "class", ci = this.p.classes.get(b.name);
      const m = ci && (st ? this.p.findStatic(b.name, name) : this.p.findMethod(b.name, name));
      if (m && !(m.source === "rbi" && !this.runtimeHas(b.name, st, js) && !this.isModel(b.name))) return e(`${R}.${js}(${this.fit(m, ar, n).join(", ")})`, m.ret ?? ANY);
      if (st && name === "new") {
        const init = ci && this.p.findMethod(b.name, "initialize"), list = init ? this.fit(init, ar, n) : all;
        return e(`${R}.new(${list.join(", ")})`, inst(b.name));
      }
      if (st && ci && this.p.lookup(b.name, (c) => (c.scopes.has(name) ? c : undefined))) return e(`${R}.${js}(${all.join(", ")})`, { k: "rel", model: b.name });
      if (this.runtimeHas(b.name, st, js)) return e(`${R}.${js}(${all.join(", ")})`, st && this.isModel(b.name) ? relationReturn(b.name, name, ar) : builtinReturn(this, b, name, ar));
      return null;
    }
    if (b.k === "rel") { if (this.runtimeHas("Relation", false, js)) return e(`${R}.${js}(${all.join(", ")})`, relationReturn(b.model, name, ar)); return null; }
    if (t.k === "hash") { if (this.runtimeHas("Hash", false, js)) return e(`${R}.${js}(${all.join(", ")})`, builtinReturn(this, t, name, ar)); return null; }
    if (t.k === "date" || t.k === "time") { if (this.runtimeHas(t.k === "date" ? "Date" : "Time", false, js)) return e(`${R}.${js}(${all.join(", ")})`, builtinReturn(this, t, name, ar)); return null; }
    if (t.k === "str" || t.k === "arr" || isNum(t)) {
      const tb = t.k === "str" ? "Str" : t.k === "arr" ? "Arr" : "Num";
      if (!Object.hasOwn(runtimeConst(tb), js)) return null;
      const ret = builtinReturn(this, t, name, ar), args1 = argsOf(n)[0];
      if (t.k === "str") {
        if (name === "downcase" && !all.length) return e(`${R}.toLowerCase()`, STR);
        if (name === "upcase" && !all.length) return e(`${R}.toUpperCase()`, STR);
        if (["start_with?", "end_with?", "include?"].includes(name) && ar.list.length === 1 && kind(args1) === "String") return e(`${R}.${{ "start_with?": "startsWith", "end_with?": "endsWith", "include?": "includes" }[name]}(${ar.list[0]})`, BOOL);
      }
      if (t.k === "arr") {
        if ((name === "length" || name === "size") && !all.length) return e(`${R}.length`, INT);
        if (name === "empty?") return e(`${R}.length === 0`, BOOL, EQ);
        if (name === "include?" && isPrim(t.of) && ar.list.length === 1) { const at = kind(args1) === "" ? ANY : this.expr(args1).t; if (isPrim(bare(at))) return e(`${R}.includes(${ar.list[0]})`, BOOL); }
      }
      return e(`rb.${tb}.${js}(${[r.c, ...all].join(", ")})`, ret);
    }
    return null;
  }
  isModel(cls: string) { return this.p.isA(cls, "ActiveRecord::Base"); }
  private runtimeHas(cls: string, st: boolean, js: string): boolean {
    const v = this.p.classes.has(cls) ? this.p.runtimeBase(cls)?.value : runtimeConst(cls);
    if (typeof v !== "function" && !(st && v && typeof v === "object")) return false;
    const o = st ? v : v.prototype;
    return !!o && js in o && typeof o[js] === "function" && !(js in Object.prototype) && !(st && typeof v === "function" && js in Function.prototype);
  }
  private sorbet(n: any, name: string, a: any[]): E | null {
    if (["let", "cast", "assert_type!"].includes(name)) { const x = this.expr(a[0]); return e(x.c, parseType(a[1]), x.p); }
    if (name === "unsafe") { const x = this.expr(a[0]); return e(x.c, ANY, x.p); }
    if (name === "must") { const x = this.expr(a[0]); return e(`rb.T.must(${x.c})`, bare(x.t)); }
    if (name === "bind") return e("null", NIL);
    void n;
    return null;
  }
  private selfCall(n: any, voided: boolean): E {
    const name: string = n.name, s = this.self, m = this.appMethod(name);
    if (!m) {
      const a = argsOf(n);
      switch (name) {
        case "raise": return e(`rb.raise(${this.raise(n).replace(/^rb\.exc\(|\)$/g, "").replace(/^rb\.errinfo\($/, "")})`);
        case "format": case "sprintf": if (a.length && s.ty.k !== "rel") return e(`rb.format(${this.args(n).list.join(", ")})`, STR); break;
        case "lambda": case "proc": if (n.block) return this.lambda(n.block, null); break;
        case "block_given?": return e(`${this.blockName()} != null`, BOOL, EQ);
        case "puts": case "p": case "print": return e(`rb.Kernel.${name}(${["null", ...this.args(n, { hashify: true }).list].join(", ")})`, name === "p" ? ANY : NIL);
        case "Integer": case "Float": case "Array": case "String": return e(`rb.${{ Integer: "toInt", Float: "toFloat", Array: "toArray", String: "to_s" }[name]}(${this.args(n).list.join(", ")})`, { Integer: INT, Float: FLOAT, Array: arr(ANY), String: STR }[name]);
        case "binding": case "eval": case "catch": case "throw": case "retry": case "fork": case "system": case "exec": case "method_missing": return this.unsupported(n, name);
      }
      void a;
    }
    if (s.resource) { // self is Graphiti's serializer: the resource's own methods are reached through it
      const rm = this.p.findMethod(s.resource, name);
      if (rm) { this.stats.direct++; const ar = this.args(n); return e(`${s.code}.$resource.${mangle(name)}(${this.fit(rm, ar, n).join(", ")})`, rm.ret ?? ANY); }
    }
    const r = e(s.code, s.ty);
    const ar = this.args(n, { recv: r });
    if (name.endsWith("=") && voided) { /* self.x = handled with an explicit receiver */ }
    if (m && ar.block !== "rb.fwdBlock($fwd)") { this.stats.direct++; return this.brkWrap(ar.brk, e(`${s.code}.${mangle(name)}(${this.fit(m, ar, n).join(", ")})`, m.ret ?? ANY)); }
    return this.brkWrap(ar.brk, this.send(r, name, ar.list, ar, n));
  }

  // ------------------------------------------------------------ definitions
  /** `def` in a class body becomes a method; elsewhere a function for rb.defmethod. */
  private defFn(n: any, sig: Sig | null, cls: ClassInfo | null): { code: string; kw: boolean; opt: number | null } {
    const self: Self = { ty: cls ? inst(cls.name) : ANY, dsl: false, code: "this", cls };
    const d = this.def(n, sig, self);
    return { code: `function (${["this: any", ...d.params].join(", ")})${d.ret} {\n${indent(d.body).join("\n")}\n}`, kw: d.kw, opt: d.opt };
  }
  private def(n: any, sig: Sig | null, self: Self, method?: Method) {
    let pr!: ReturnType<Emitter["params"]>;
    const isVoid = n.name === "initialize" || sig?.ret.k === "void", pe = this.eager; this.eager = false;
    const r = this.stable(() => this.withFn("def", n, self, () => {
      const p = n.parameters, pos = [...(p?.requireds ?? []), ...(p?.optionals ?? [])].map((x: any) => sig?.params.get(x.name) ?? null);
      pr = this.params(p, method?.paramTys.length ? method.paramTys : pos);
      const b = kind(n.body) === "Begin" ? this.stmt(n.body, isVoid ? VOIDS : RET) : this.list(n.body, isVoid ? VOIDS : RET, n.body ? undefined : 0);
      return [...pr.pre, ...b];
    }, { void: isVoid, def: n }));
    this.eager = pe;
    const f = r.fn;
    let body = [...r.hoist, ...r.lines];
    if (f.tag) body = [`return rb.catching(($r${f.id}) => {`, ...indent(body), "});"];
    if (f.block === "$block") { if (pr.list.some((x) => x.startsWith("..."))) body.unshift(`const $block = rb.takeBlock(${pr.list.at(-1)!.slice(3).split(":")[0]});`); else pr.list.push("$block: any = null"); }
    const inferred = f.rets.length && !f.tag ? f.rets.reduce(join) : ANY;
    if (method && !method.ret && !isVoid && inferred.k !== "any" && inferred.k !== "nil") method.inferred = inferred;
    const rt = isVoid ? VOID : sig?.ret && sig.ret.k !== "any" ? sig.ret : method?.ret ?? ANY;
    return { params: pr.list, body, ret: `: ${this.ts(rt)}`, kw: pr.kw, opt: pr.opt };
  }

  topLevel(node: any, nesting: string[]): string[] {
    const out: string[] = [];
    let prev = node.location.startOffset, first = true, docs = this.comments(0, prev);
    this.eager = true;
    for (const n of node.body) {
      const lead = this.lead(n, prev, first); prev = n.location.startOffset + n.location.length;
      const k = kind(n);
      out.push(...docs, ...lead); docs = []; first = false;
      if (k === "Class" || k === "Module") {
        const full = [...nesting, constName(n.constantPath)!].join("::"), pn = this.nesting;
        this.nesting = [...nesting, ...constName(n.constantPath)!.split("::")];
        if (this.p.isNamespace(n)) out.push(...this.topLevel(n.body, this.nesting));
        else { const c = this.class(n, this.p.classes.get(full)!); out.push(...this.module.splice(0), `export ${c[0]}`, ...c.slice(1)); }
        this.nesting = pn;
      } else if (k === "ConstantWrite") { out.push(`export const ${n.name} = ${this.expr(n.value).c};`, `rb.register(${str(n.name)}, ${n.name});`); }
      else if (k === "Def") { const d = this.defFn(n, null, null); out.push(`rb.defmain(${str(n.name)}, ${d.code}, ${d.kw}${d.opt === null ? "" : `, ${d.opt}`});`); }
      else if (k === "Call" && /^Bundler$/.test(constName(n.receiver) ?? "")) this.diag(n, "note", "boot", `${this.src(n)} dropped: packages are linked by imports`);
      else out.push(...this.stable(() => this.stmt(n, VOIDS)));
    }
    return out;
  }
  /** Emits `class X extends Y { ... }`; the caller adds `export` or `static X =`. */
  class(n: any, ci: ClassInfo, struct?: any): string[] {
    const pc = this.lexCls, ps = this.self;
    if (!struct) this.lexCls = ci;
    const local = ci.exportName.split(".").at(-1)!;
    const sup = struct ? "rb.Struct" : ci.module ? "rb.Module" : n.superclass ? (kind(n.superclass).startsWith("Constant") ? this.constant(n.superclass, null as any ?? constName(n.superclass)).c : this.expr(n.superclass).c) : "rb.Object";
    const self: Self = { ty: { k: "class", name: ci.name }, dsl: true, code: "this", cls: ci };
    const ivars = new Set<string>(), kw: string[] = [], opts: string[] = [];
    const visit = (x: any) => { if (/^InstanceVariable/.test(kind(x))) ivars.add(x.name.slice(1)); for (const c of x.compactChildNodes()) if (!["Class", "Module"].includes(kind(c)) && !this.p.isStructNew(c)) visit(c); };
    const body: any[] = struct ? n.block?.body?.body ?? [] : (n.body?.body ?? n.body?.statements?.body ?? []);
    for (const d of body) if (kind(d) === "Def" && !d.receiver) visit(d); else if (kind(d) === "Call" && argsOf(d).some((a) => kind(a) === "Def")) visit(d);
    for (const s of ci.methods.values()) if (s.source === "attr" && !s.name.endsWith("=") && !struct) ivars.add(s.name);
    const members: string[] = [], decls: string[] = [];
    if (struct) members.push(`static { rb.struct_members(this, [${argsOf(struct).filter((a) => symOrStr(a)).map((a) => str(symOrStr(a)!)).join(", ")}]${kwargs(struct).size ? `, ${this.kwLit(argsOf(struct).at(-1)).code}` : ""}); }`);
    let blk: string[] = [], vis = "", visStatic = "", modfn = false; const modfns: string[] = [];
    const named = new Map<string, string>(); // private :a, :b / private_class_method :c
    for (const s of body) if (kind(s) === "Call" && !s.receiver && /^(private|protected|public|private_class_method)$/.test(s.name)) for (const a of argsOf(s)) if (symOrStr(a)) named.set((s.name === "private_class_method" ? "." : "") + symOrStr(a), s.name === "public" ? "" : "protected ");
    const flush = () => { while (blk[0] === "") { blk.shift(); members.push(""); } if (blk.length) members.push(...(blk.length === 1 && !blk[0].includes("\n") && !blk[0].startsWith("//") ? [`static { ${blk[0]} }`] : ["static {", ...indent(blk), "}"])); blk = []; };
    const r = this.withFn("body", struct ? n.block ?? n : n.body ?? n, self, () => {
      let prev = body[0]?.location.startOffset ?? 0, first = true, sig: Sig | null = null, sigNode: any = null;
      if (body.length) prev = (struct ? n.block : n).location.startOffset + (struct ? 0 : n.constantPath.location.startOffset - n.location.startOffset + n.constantPath.location.length);
      for (const s of body) {
        const lead = this.lead(s, prev, first); first = false; prev = s.location.startOffset + s.location.length;
        const k = kind(s);
        if (isSig(s)) { sig = parseSig(s); sigNode = lead; continue; }
        const ld = [...(sigNode ?? []), ...lead]; sigNode = null;
        const method = (d: any, st: boolean, v: string) => {
          flush(); members.push(...ld);
          const mm = (st ? ci.statics : ci.methods).get(d.name);
          const self2: Self = st ? { ty: { k: "class", name: ci.name }, dsl: false, code: "this", cls: ci } : { ty: inst(ci.name), dsl: false, code: "this", cls: ci };
          const x = this.def(d, sig, self2, mm), js = mangle(d.name);
          if (sig?.abstract) x.body = [`throw rb.exc(rb.NotImplementedError, ${str(`The method \`${d.name}\` on ${ci.name} is declared as \`abstract\`. It does not have an implementation.`)});`];
          const vv = named.get((st ? "." : "") + d.name) ?? v;
          members.push(`${vv}${st ? "static " : ""}${js}(${[...(st ? ["this: any"] : []), ...x.params].join(", ")})${x.ret} {${x.body.length ? "" : "}"}`, ...(x.body.length ? [...indent(x.body), "}"] : []));
          if (modfn && !st) modfns.push(js);
          if (x.kw) kw.push(js); if (x.opt !== null) opts.push(`${js}: ${x.opt}`);
        };
        if (k === "Def") method(s, !!s.receiver, s.receiver ? visStatic : vis);
        else if (k === "Class" || (k === "Module" && !this.p.isNamespace(s))) { flush(); const nn = constName(s.constantPath)!; this.nesting.push(nn); const c = this.class(s, this.p.classes.get([...this.nesting].join("::"))!); this.nesting.pop(); members.push(...ld, `static ${nn} = ${c[0]}`, ...c.slice(1, -1), "};"); }
        else if (k === "ConstantWrite") {
          flush(); members.push(...ld);
          if (this.p.isStructNew(s.value)) { const si = this.p.classes.get([...this.nesting, s.name].join("::"))!; const c = this.class(s.value, si, s.value); members.push(`static ${s.name} = ${c[0]}`, ...c.slice(1, -1), "};"); }
          else members.push(`static ${s.name} = ${this.stable(() => this.expr(s.value)).c};`);
        } else if (k === "ClassVariableWrite") { flush(); members.push(...ld, `static $$${s.name.slice(2)}: any = ${this.stable(() => this.expr(s.value)).c};`); }
        else if (k === "InstanceVariableWrite") { flush(); members.push(...ld, `static $${s.name.slice(1)}: any = ${this.stable(() => this.expr(s.value)).c};`); }
        else if (k === "SingletonClass") {
          flush(); members.push(...ld);
          let v = "";
          for (const d of s.body?.body ?? []) {
            if (kind(d) === "Def") { ld.length = 0; method(d, true, v); }
            else if (kind(d) === "Call" && /^(private|protected|public)$/.test(d.name) && !argsOf(d).length) v = d.name === "public" ? "" : "protected ";
            else if (kind(d) === "Call" && /^attr_(reader|writer|accessor)$/.test(d.name)) for (const a of argsOf(d)) { const nm = symOrStr(a)!; if (d.name !== "attr_writer") members.push(`static ${mangle(nm)}(this: any): any { return rb.civar(this, ${str(nm)}); }`); if (d.name !== "attr_reader") members.push(`static set_${nm}(this: any, v: any): any { return (this.$${nm} = v); }`); }
            else this.unsupported(d, `${kind(d)} in class << self`);
          }
        } else if (k === "Call" && !s.receiver && /^(private|protected|public|private_class_method|private_constant|module_function)$/.test(s.name)) {
          if (!argsOf(s).length) { modfn ||= s.name === "module_function"; vis = /^(public|module_function)$/.test(s.name) ? "" : "protected "; members.push(...ld.filter((l) => l)); }
          else if (kind(argsOf(s)[0]) === "Def") method(argsOf(s)[0], s.name === "private_class_method", s.name === "public" ? "" : "protected ");
          else if (kind(argsOf(s)[0]) === "Call" && /^attr_/.test(argsOf(s)[0].name)) { flush(); members.push(...ld, ...this.attrs(argsOf(s)[0], sig, "protected ")); }
        } else if (k === "Call" && !s.receiver && /^attr_(reader|writer|accessor)$/.test(s.name)) { flush(); members.push(...ld, ...this.attrs(s, sig, vis)); }
        else {
          if (k === "Call" && !s.receiver && (s.name === "include" || s.name === "extend" || s.name === "prepend")) {
            const mods = argsOf(s).map((a) => constName(a) ?? "");
            if (s.name === "extend" && mods.every((m) => /^(T::Sig|T::Helpers|T::Generic|ActiveSupport::Concern)$/.test(m))) { blk.push(...ld); continue; }
            if (s.name === "prepend" || mods.includes("")) { blk.push(`${this.unsupported(s, s.name).c};`); continue; }
            blk.push(...ld, `rb.${s.name}(this, ${argsOf(s).map((a) => this.expr(a).c).join(", ")});`); sig = null; continue;
          }
          if (k === "Call" && !s.receiver && /^(interface!|abstract!|final!|sealed!|requires_ancestor)$/.test(s.name)) { blk.push(...ld); sig = null; continue; } // checked statically by Sorbet
          if (k === "Call" && !s.receiver && s.name === "mixes_in_class_methods") { blk.push(...ld, `(this as any).$class_methods = [${argsOf(s).map((a) => this.expr(a).c).join(", ")}];`); continue; }
          if (k === "Call" && !s.receiver && s.name === "included") { blk.push(...ld, `rb.included(this, ${this.stable(() => this.fnLit(s.block, "block", { ty: ANY, dsl: true, code: "this", cls: ci }, [], true)).code});`); continue; }
          if (k === "Call" && !s.receiver && s.name === "delegate") { blk.push(...ld, `rb.delegate(this, ${this.args(s).list.join(", ")});`); continue; }
          if (k === "Call" && !s.receiver && /^(alias_method)$/.test(s.name)) { blk.push(...ld, `rb.call(this, "alias_method", [${this.args(s).list.join(", ")}]);`); continue; }
          if (k === "AliasMethod") { blk.push(...ld, `rb.call(this, "alias_method", [${this.expr(s.newName).c}, ${this.expr(s.oldName).c}]);`); continue; }
          blk.push(...ld, ...this.stable(() => this.stmt(s, VOIDS)));
        }
        sig = null;
      }
      return [];
    });
    if (modfns.length) blk.push(`rb.module_function(this, [${modfns.map(str).join(", ")}]);`);
    flush();
    this.module.push(...r.hoist);
    for (const c of ci.enums) decls.push(`declare static ${c}: ${struct ? "any" : local};`);
    if (!struct) for (const s of ci.scopes) decls.push(`declare static ${mangle(s)}: (...args: any[]) => ${this.ts({ k: "rel", model: ci.name })};`);
    for (const iv of ivars) { const t = ci.ivarTys.get("@" + iv) ?? ci.methods.get(iv)?.source === "attr" ? ci.ivarTys.get("@" + iv) ?? ci.methods.get(iv)?.ret ?? ANY : ANY; decls.push(`declare $${iv}: ${this.ts(t)};`); }
    for (const nm of ci.props) { const t = this.ts(ci.methods.get(nm)?.ret ?? ANY); decls.push(`declare ${mangle(nm)}: () => ${t};`, ...(ci.methods.has(nm + "=") ? [`declare set_${nm}: (v: ${t}) => ${t};`] : [])); }
    if (struct) for (const [nm, m] of ci.methods) if (m.source === "attr") decls.push(nm.endsWith("=") ? `declare ${mangle(nm)}: (v: any) => any;` : `declare ${mangle(nm)}: () => any;`);
    const meta = [...(ivars.size ? [`ivars: [${[...ivars].map(str).join(", ")}]`] : []), ...(kw.length ? [`kw: [${kw.map(str).join(", ")}]`] : []), ...(opts.length ? [`pos: { ${opts.join(", ")} }`] : [])];
    this.lexCls = pc; this.self = ps;
    while (members[0] === "") members.shift();
    return [`class ${local} extends ${sup} {`, ...indent([`static { rb.defclass(this, ${str(ci.name)}${meta.length ? `, { ${meta.join(", ")} }` : ""}); }`, ...decls, ...members]), "}"];
  }
  private attrs(n: any, sig: Sig | null, vis: string): string[] {
    const t = sig?.ret ?? ANY, out: string[] = [];
    for (const a of argsOf(n)) {
      const nm = symOrStr(a);
      if (!nm) { this.unsupported(a, "computed attr name"); continue; }
      if (n.name !== "attr_writer") out.push(`${vis}${mangle(nm)}(): ${this.ts(t)} { return this.$${nm}; }`);
      if (n.name !== "attr_reader") out.push(`${vis}set_${nm}(v: ${this.ts(t)}): any { return (this.$${nm} = v); }`);
    }
    return out;
  }
}

const RT_TYPES = new Set(["Application", "RouteSet", "Relation", "Set", "Hash", "Range", "Mapper", "TableDef", "Schema", "SerializerContext", "Sideload", "Exception", "StandardError", "ResourceProxy"]);
const one = (s: any) => !s || s.body.length === 1;
const jsName = (n: string) => (RESERVED.has(n) ? n + "_" : n);
const uniq = (n: string, list: string[]) => (n === "_" && list.some((x) => x.startsWith("_:")) ? "_".repeat(list.length + 1) : n);
const member = (s: string) => (IDENT.test(s) ? "." + s : `[${JSON.stringify(s)}]`);
const ends = (b: string[]) => /^(return|throw|break|continue)\b/.test(b.at(-1) ?? "");
const prevEnd = (n: any, w: any) => { const i = n.conditions.indexOf(w); const p = i ? n.conditions[i - 1] : n.predicate ?? n; return p.location.startOffset + p.location.length; };
/** Join list items on one line if short, otherwise one per line. */
function lines(items: string[], open: string, close: string): string {
  const flat = open + items.join(", ") + close;
  if (!items.length) return (open + close).replace("{  }", "{}");
  if (flat.length <= 110 && !flat.includes("\n")) return flat;
  if (items.length === 1) return flat;
  return `${open.trim()}\n${indent(items.map((i) => i + ",")).join("\n")}\n${close.trim()}`;
}
export const tsPath = (p: string) => p.replace(/\.rb$/, ".ts");
export function rel(from: string, to: string): string { const r = path.posix.relative(path.posix.dirname(from), to); return r.startsWith(".") ? r : "./" + r; }
function inTemplate(_s: string, _o: number): boolean { return true; }
export { DSL, newClass };
