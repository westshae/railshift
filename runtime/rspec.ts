// The part of RSpec, rspec-rails and graphiti_spec_helpers that transpiled
// specs call. A describe block is a class; each example is an instance of it.
import * as c from "./core.ts";
import { RObject, RHash, call, eq, exc, inspect, isNil, isPlain, mangle, nameOf, truthy, is_a, asHash, sym, IndifferentHash } from "./core.ts";
import { connection } from "./active_record.ts";
import { dispatch, statusCode } from "./rails.ts";
import { Graphiti, with_context, to_query } from "./graphiti.ts";

type Fn = (...a: any[]) => any;
export class ExpectationNotMet extends c.Exception {}
const isBlock = (x: any) => typeof x === "function" && !(x === RObject || x.prototype instanceof RObject);

// ---------------------------------------------------------------- matchers
class Matcher extends RObject {
  desc: string; ok: (a: any) => boolean;
  constructor(desc = "", ok: (a: any) => boolean = () => false) { super(); this.desc = desc; this.ok = ok; }
  matches(a: any) { return this.ok(a); }
  case_eq(a: any) { return this.ok(a); }
  and(o: Matcher) { return new Matcher(`${this.desc} and ${o.desc}`, (a) => this.ok(a) && o.ok(a)); }
  inspect() { return this.desc; }
}
/** Values may contain matchers, as in \`include(a: be_nil)\`. */
const same = (want: any, got: any): boolean => (want instanceof Matcher ? want.ok(got) : eq(want, got) || (want instanceof RegExp && typeof got === "string" && want.test(got)));
class RaiseError extends Matcher {
  constructor(klass: any, msg: any) {
    super(`raise ${klass ? c.className(klass) : "an error"}${isNil(msg) ? "" : ` with ${inspect(msg)}`}`, (f) => {
      try { f(); } catch (x) { const e = c.caught(x); this.got = e; return is_a(e, klass ?? c.Exception) && (isNil(msg) || (msg instanceof RegExp ? msg.test(e.message()) : same(msg, e.message()))); }
      return false;
    });
  }
  got: any = null;
  with_message(m: any) { return new RaiseError(c.StandardError, m); }
}
class Be extends Matcher { constructor() { super("be truthy", truthy); } }
for (const [n, f] of Object.entries({ gt: c.gt, lt: c.lt, gte: c.gte, lte: c.lte, eql: eq })) (Be.prototype as any)[n] = function (v: any) { return new Matcher(`be ${n} ${inspect(v)}`, (a) => f(a, v)); };
class Expectation extends RObject {
  v: any; constructor(v: any = null) { super(); this.v = v; }
  private check(m: Matcher, want: boolean, msg?: any): null {
    if (m.matches(this.v) === want) return null;
    const got = m instanceof RaiseError ? (m.got ? m.got.full_message() : "nothing was raised") : inspect(this.v);
    throw exc(ExpectationNotMet, `${isNil(msg) ? "" : c.to_s(msg) + "\n"}expected ${got.slice(0, 1500)}\n${want ? "to" : "not to"} ${m.desc.slice(0, 1500)}`);
  }
  to(m: any, msg?: any) { return m instanceof Receive ? m.install(this.v) : this.check(m, true, msg); }
  not_to(m: any, msg?: any) { return this.check(m, false, msg); }
  to_not(m: any, msg?: any) { return this.check(m, false, msg); }
}
/** \`receive(:x).and_raise / and_return\`: a stub undone when the example ends. */
class Receive extends RObject {
  name: string; act: Fn = () => null; static undo: Fn[] = [];
  constructor(n = "", f?: Fn) { super(); this.name = n; if (f) this.act = f; }
  and_raise(k: any, m?: any) { this.act = () => { throw exc(k, m); }; return this; }
  and_return(v: any) { this.act = () => v; return this; }
  and_call_original() { throw exc(c.NotImplementedError, "and_call_original"); }
  install(o: any) { const k = mangle(this.name), d = Object.getOwnPropertyDescriptor(o, k); Object.defineProperty(o, k, { value: this.act, configurable: true, writable: true }); Receive.undo.push(() => (d ? Object.defineProperty(o, k, d) : delete o[k])); return this; }
}

// ---------------------------------------------------------------- examples
class Node extends RObject { // GraphitiSpecHelpers::Node
  attrs: IndifferentHash; rels: any; cx: any;
  constructor(d: any = null, cx: any = null) { super(); this.attrs = new IndifferentHash(); this.cx = cx; if (d) { this.attrs.set("id", d.get("id")); this.attrs.set("jsonapi_type", d.get("type")); this.attrs.merge_bang(d.get("attributes") ?? new RHash()); this.rels = d.get("relationships"); } }
  id() { const r = this.rawid(); return typeof r === "string" && /^\s*[+-]?\d+\s*$/.test(r) && !/^\s*[+-]?0\d*[89]/.test(r) ? (/^0[0-7]+$/.test(r) ? parseInt(r, 8) : Number(r)) : r; } // Integer("017") is octal
  rawid() { return this.attrs.get("id"); } jsonapi_type() { return this.attrs.get("jsonapi_type"); }
  attributes() { return this.attrs; } to_hash() { return this.attrs; } relationships() { return this.rels; }
  key_q(k: any) { return this.attrs.key_q(k); } has_key_q(k: any) { return this.key_q(k); } at(k: any) { return this.attrs.get(k); }
  sideload(n: any) { const r = this.rels?.get(nameOf(n)) ?? c.raise(c.KeyError, `relationship ${nameOf(n)} was not found`), d = r.get("data"); const f = (x: any) => new Node(this.cx.json().get("included").find((i: any) => i.get("type") === x.get("type") && i.get("id") === x.get("id")), this.cx); return isNil(d) ? null : Array.isArray(d) ? d.map(f) : f(d); }
  link(n: any, k: any) { return this.rels.get(nameOf(n)).get("links").get(nameOf(k)); }
  method_missing(n: symbol) { if (!this.attrs.key_q(n)) throw exc(c.NoMethodError, `no attribute ${n.description} in ${inspect(this.attrs)}`); return this.attrs.get(n); }
}
interface Run { desc: string[]; file: string; f: Fn | null; klass: any }
const all: Run[] = [];
let file = "", fixture: ((table: string, label: string) => any) | null = null;
export class ExampleGroup extends RObject {
  static $desc: string[] = []; static $before: Fn[] = []; static $after: Fn[] = []; static $eager: string[] = []; static $described: any = null; static $type: string | null = null;
  static group(this: any, args: any[]) {
    const f = args.pop() as Fn, o = isPlain(args.at(-1)) ? args.pop() : {};
    const k: any = class extends this {};
    k.$desc = [...this.$desc, ...args.map((a) => (typeof a === "function" ? c.className(a) : c.to_s(a)))];
    k.$before = [...this.$before]; k.$after = [...this.$after]; k.$eager = [...this.$eager];
    if (typeof args[0] === "function") k.$described = args[0];
    if (o.type) k.$type = nameOf(o.type);
    f.call(k);
    return k;
  }
  static describe(this: any, ...a: any[]) { return this.group(a); }
  static context(this: any, ...a: any[]) { return this.group(a); }
  static it(this: any, ...a: any[]) { const f = isBlock(a.at(-1)) ? a.pop() : null; all.push({ desc: [...this.$desc, a.length && !isPlain(a[0]) ? c.to_s(a[0]) : "example"], file, f, klass: this }); }
  static specify(this: any, ...a: any[]) { return this.it(...a); } static example(this: any, ...a: any[]) { return this.it(...a); }
  static let(this: any, n: any, f: Fn) { const id = nameOf(n), slot = Symbol(id); Object.defineProperty(this.prototype, mangle(id), { configurable: true, writable: true, value(this: any) { if (!(slot in this)) this[slot] = f.call(this) ?? null; return this[slot]; } }); }
  static let_bang(this: any, n: any, f: Fn) { this.let(n, f); this.$eager.push(mangle(nameOf(n))); this.$before.push(function (this: any) { this[mangle(nameOf(n))](); }); }
  static subject(this: any, ...a: any[]) { const f = a.pop(); this.let(sym.subject, f); if (a.length) this.let(a[0], function (this: any) { return this.subject(); }); }
  static before(this: any, ...a: any[]) { const f = a.pop(); if (a.length && nameOf(a[0]) !== "each") throw exc(c.NotImplementedError, `before(:${nameOf(a[0])})`); this.$before.push(f); }
  static after(this: any, ...a: any[]) { this.$after.unshift(a.pop()); }
  static fixtures() {}
  static described_class(this: any) { return this.$described; }

  $res: any = null; private memo: any = {};
  described_class() { return (this.constructor as any).$described; }
  subject() { return this.described_class().new(); }
  // rspec-expectations
  expect(...a: any[]) { return new Expectation(a[0]); }
  allow(o: any) { return new Expectation(o); }
  receive(n: any, f?: Fn) { return new Receive(nameOf(n), f); }
  eq(v: any) { return new Matcher(`eq ${inspect(v)}`, (a) => eq(a, v)); }
  eql(v: any) { return this.eq(v); }
  be(...a: any[]): any { return a.length ? new Matcher(`be ${inspect(a[0])}`, (x) => (isNil(a[0]) ? isNil(x) : x === a[0])) : new Be(); }
  be_nil() { return new Matcher("be nil", isNil); }
  be_truthy() { return new Matcher("be truthy", truthy); }
  be_falsy() { return new Matcher("be falsy", (x) => !truthy(x)); } be_falsey() { return this.be_falsy(); }
  be_a(k: any) { return new Matcher(`be a ${c.className(k)}`, (x) => is_a(x, k)); } be_an(k: any) { return this.be_a(k); } be_kind_of(k: any) { return this.be_a(k); }
  match(p: any) { return new Matcher(`match ${inspect(p)}`, (x) => (p instanceof RegExp ? p.test(c.to_s(x)) : same(p, x))); }
  a_string_matching(p: any) { return this.match(p); } a_hash_including(...w: any[]) { return this.include(...w); } a_string_including(...w: any[]) { return this.include(...w); }
  match_array(w: any[]) { return new Matcher(`contain exactly ${inspect(w)}`, (x) => { const r = [...c.toArray(x)]; return r.length === w.length && w.every((v) => { const i = r.findIndex((y) => same(v, y)); if (i < 0) return false; r.splice(i, 1); return true; }); }); }
  contain_exactly(...w: any[]) { return this.match_array(w); }
  include(...w: any[]) {
    return new Matcher(`include ${w.map((x) => inspect(isPlain(x) ? asHash(x) : x)).join(", ")}`, (x) => w.every((v) => {
      if ((isPlain(v) || v instanceof RHash) && x instanceof RHash) return asHash(v).entries().every(([k, y]) => x.key_q(k) && same(y, x.get(k)));
      return Array.isArray(x) ? x.some((y) => same(v, y)) : truthy(call(x, "include?", [v]));
    }));
  }
  raise_error(k: any = null, m: any = null) { return typeof k === "function" || k === null ? new RaiseError(k, m) : new RaiseError(null, k); }
  have_http_status(s: any) { return new Matcher(`have status ${inspect(s)}`, (r) => r.status() === statusCode(s)); }
  method_missing(n: symbol, ...a: any[]): any {
    const m = /^(be|have)_(\w+)$/.exec(n.description!);
    if (!m && a.length === 1 && typeof a[0] === "symbol") { const r = fixture?.(n.description!, nameOf(a[0])); if (r !== undefined) return r; }
    if (!m) throw exc(c.NoMethodError, `undefined local variable or method '${n.description}' for the example`);
    const p = (m[1] === "have" ? "has_" : "") + m[2] + "?";
    return new Matcher(n.description!.replace(/_/g, " ") + (a.length ? " " + a.map(inspect).join(", ") : ""), (x) => truthy(call(x, p, a)));
  }
  // request specs
  private req(verb: string, url: string, o: any = {}) {
    let body = "", h: any = o.headers ? Object.fromEntries(asHash(o.headers).entries().map(([k, v]) => [nameOf(k), v])) : {};
    if (!isNil(o.params)) { if (typeof o.params === "string") body = o.params; else if (verb === "GET") url += (url.includes("?") ? "&" : "?") + to_query(asHash(o.params)); else { body = to_query(asHash(o.params)); h = { "content-type": "application/x-www-form-urlencoded", ...h }; } }
    this.$res = dispatch(verb, url, h, body);
    return this.$res.status();
  }
  get(u: any, o?: any) { return this.req("GET", u, o); } post(u: any, o?: any) { return this.req("POST", u, o); } patch(u: any, o?: any) { return this.req("PATCH", u, o); } put(u: any, o?: any) { return this.req("PUT", u, o); } delete(u: any, o?: any) { return this.req("DELETE", u, o); }
  response() { return this.$res; }
  // resource specs
  resource() { return this.described_class(); }
  params() { return (this.memo.params ??= new RHash()); }
  proxy() { return (this.memo.proxy ??= this.resource().all(this.params(), ...(c.respond_to(this, "base_scope") ? [call(this, "base_scope")] : []))); }
  render() { const b = this.proxy().to_jsonapi(); this.$res = { body: () => b }; return b; }
  records() { return this.proxy().data(); }
  json() { return new IndifferentHash().merge_bang(c.parseJson(this.$res.body())); }
  jsonapi_data() { return (this.memo.data ??= ((d) => (Array.isArray(d) ? d.map((x) => new Node(x, this)) : new Node(d, this)))(this.json().get("data"))); }
  d() { return this.jsonapi_data(); }
  jsonapi_included(t?: any) { const r = c.toArray(this.json().get("included")).map((x: any) => new Node(x, this)); return isNil(t) ? r : r.filter((n: Node) => n.jsonapi_type() === nameOf(t)); }
}

export const RSpec = {
  describe: (...a: any[]) => (ExampleGroup as any).group(a),
  /** Runs every example registered so far. Each gets its own transaction, rolled back afterwards. */
  run(opts: { includeByType?: Record<string, any[]>; only?: string; verbose?: boolean; fixture?: (table: string, label: string) => any } = {}) {
    const failures: { name: string; file: string; error: string }[] = []; let ran = 0, pending = 0;
    fixture = opts.fixture ?? null;
    const prev = (Graphiti.Resource as any).validate_endpoints();
    for (const x of all.splice(0)) {
      const name = x.desc.join(" ");
      if (opts.only && !name.includes(opts.only)) continue;
      if (!x.f) { pending++; continue; }
      const type = x.klass.$type ?? (/(?:^|\/)requests\//.test(x.file) ? "request" : /(?:^|\/)resources\//.test(x.file) ? "resource" : null);
      for (const m of opts.includeByType?.[type] ?? []) c.include(x.klass, m);
      const ex = new x.klass(), db = connection();
      ran++;
      db.query("BEGIN");
      const body = () => { try { for (const b of x.klass.$before) b.call(ex); x.f!.call(ex); } finally { for (const a of x.klass.$after) a.call(ex); } };
      try {
        if (type === "resource") { (Graphiti.Resource as any).set_validate_endpoints(false); with_context(ex, null, body); } else body();
        if (opts.verbose) console.log("ok   " + name);
      } catch (e0) { const e = c.caught(e0); failures.push({ name, file: x.file, error: `${e.full_message()}\n${e instanceof ExpectationNotMet ? "" : e.backtrace().filter((l: string) => !/runtime\/(core|rspec)\.ts/.test(l)).slice(0, 6).join("\n")}` }); }
      finally { (Graphiti.Resource as any).set_validate_endpoints(prev); for (const u of Receive.undo.splice(0).reverse()) u(); db.query("ROLLBACK"); }
    }
    return { ran, pending, failures };
  },
  at(f: string) { file = f; },
};
c.register("RSpec::ExampleGroup", ExampleGroup);
