// Parslet: PEG combinators, tree flattening and transforms, following the gem's rules.
import * as c from "./core.ts";
import { RObject, RHash, exc, hash, isNil, mangle, nameOf, register, StandardError } from "./core.ts";
type Fn = (...a: any[]) => any;
type Res = { ok: true; pos: number; v: any } | { ok: false; pos: number };
const SEQ = Symbol("sequence"), REP = Symbol("repetition"), MAYBE = Symbol("maybe");

export class ParseFailed extends StandardError {}
register("Parslet::ParseFailed", ParseFailed);

const isHash = (x: any): x is RHash => x instanceof RHash;
function mergeFold(l: any, r: any): any {
  if (isHash(l) && isHash(r)) return l.merge(r);
  if (typeof l === "string" && typeof r === "string") return l + r;
  if (Array.isArray(l) && Array.isArray(r)) return [...l, ...r];
  if (typeof r === "string") return l; // text next to a named result is dropped
  if (typeof l === "string") return r;
  return isHash(r) ? [...l, r] : [l, ...r];
}
export function flatten(v: any, named = false): any {
  if (!Array.isArray(v) || typeof v[0] !== "symbol" || ![SEQ, REP, MAYBE].includes(v[0])) return v;
  const parts = v.slice(1).map((x: any) => flatten(x));
  if (v[0] === MAYBE) return named ? parts[0] ?? null : parts[0] ?? "";
  if (v[0] === SEQ) { const l = parts.filter((x: any) => !isNil(x)); return l.length ? l.reduce(mergeFold) : null; }
  if (parts.some(isHash)) return parts.filter(isHash);
  if (parts.some(Array.isArray)) return parts.filter(Array.isArray).flat(1);
  const l = parts.filter((x: any) => !isNil(x));
  return l.length ? l.reduce((a: any, b: any) => a + b) : named ? [] : "";
}

export abstract class Atom extends RObject {
  abstract try_(s: string, pos: number): Res;
  shr(o: Atom): Atom { return new Seq(this instanceof Seq ? [...this.parts, o] : [this, o]); }
  or_op(o: Atom): Atom { return new Alt(this instanceof Alt ? [...this.parts, o] : [this, o]); }
  repeat(min = 0, max: number | null = null): Atom { return new Rep(this, min, max ?? Infinity); }
  maybe(): Atom { return new Maybe(this); }
  as(n: any): Atom { return new Named(this, n); }
  absent_q(): Atom { return new Look(this, false); }
  present_q(): Atom { return new Look(this, true); }
  ignore(): Atom { return new Ignore(this); }
  parse(s: any): any {
    const str = c.to_s(s), r = this.try_(str, 0);
    if (!r.ok) throw exc(ParseFailed, `Failed to match at line 1 char ${r.pos + 1}.`);
    if (r.pos < str.length) throw exc(ParseFailed, `Don't know what to do with ${c.inspect(str.slice(r.pos))} at line 1 char ${r.pos + 1}.`);
    return flatten(r.v);
  }
  parse_with_debug(s: any) { try { return this.parse(s); } catch (e) { if (e instanceof ParseFailed) return null; throw e; } }
}
class Lit extends Atom { s: string; constructor(s = "") { super(); this.s = s; } try_(s: string, p: number): Res { return s.startsWith(this.s, p) ? { ok: true, pos: p + this.s.length, v: this.s } : { ok: false, pos: p }; } }
class Re extends Atom { re: RegExp; constructor(src = "") { super(); const t = c.translateRegex(src, "m"); this.re = new RegExp(t.source, t.flags.replace("g", "") + "y"); } try_(s: string, p: number): Res { if (p >= s.length) return { ok: false, pos: p }; this.re.lastIndex = p; const m = this.re.exec(s); return m ? { ok: true, pos: p + m[0].length, v: m[0] } : { ok: false, pos: p }; } }
class Seq extends Atom { parts: Atom[]; constructor(p: Atom[] = []) { super(); this.parts = p; } try_(s: string, p: number): Res { const v: any[] = [SEQ]; for (const a of this.parts) { const r = a.try_(s, p); if (!r.ok) return r; p = r.pos; v.push(r.v); } return { ok: true, pos: p, v }; } }
class Alt extends Atom { parts: Atom[]; constructor(p: Atom[] = []) { super(); this.parts = p; } try_(s: string, p: number): Res { let far = p; for (const a of this.parts) { const r = a.try_(s, p); if (r.ok) return r; far = Math.max(far, r.pos); } return { ok: false, pos: far }; } }
class Rep extends Atom { a: Atom; min: number; max: number; constructor(a: any = null, min = 0, max = Infinity) { super(); this.a = a; this.min = min; this.max = max; } try_(s: string, p: number): Res { const v: any[] = [REP]; let n = 0; while (n < this.max) { const r = this.a.try_(s, p); if (!r.ok) { if (n < this.min) return r; break; } if (r.pos === p) break; p = r.pos; v.push(r.v); n++; } return { ok: true, pos: p, v }; } }
class Maybe extends Atom { a: Atom; constructor(a: any = null) { super(); this.a = a; } try_(s: string, p: number): Res { const r = this.a.try_(s, p); return r.ok ? { ok: true, pos: r.pos, v: [MAYBE, r.v] } : { ok: true, pos: p, v: [MAYBE] }; } }
class Named extends Atom { a: Atom; n: any; constructor(a: any = null, n: any = null) { super(); this.a = a; this.n = n; } try_(s: string, p: number): Res { const r = this.a.try_(s, p); return r.ok ? { ok: true, pos: r.pos, v: hash([this.n, flatten(r.v, true)]) } : r; } }
class Look extends Atom { a: Atom; want: boolean; constructor(a: any = null, w = true) { super(); this.a = a; this.want = w; } try_(s: string, p: number): Res { return this.a.try_(s, p).ok === this.want ? { ok: true, pos: p, v: null } : { ok: false, pos: p }; } }
class Ignore extends Atom { a: Atom; constructor(a: any = null) { super(); this.a = a; } try_(s: string, p: number): Res { const r = this.a.try_(s, p); return r.ok ? { ...r, v: null } : r; } }
class Entity extends Atom { f: Fn; private a?: Atom; constructor(f: any = null) { super(); this.f = f; } try_(s: string, p: number): Res { return (this.a ??= this.f()).try_(s, p); } }

export class Parser extends Atom {
  static rule(this: any, name: any, f: Fn) { const slot = "$rule_" + nameOf(name); c.defmethod(this, nameOf(name), function (this: any) { return (this[slot] ??= new Entity(() => f.call(this))); }); }
  static root(this: any, name: any) { c.defmethod(this, "root", function (this: any) { return this[mangle(nameOf(name))](); }); }
  root(): Atom { throw exc(c.NotImplementedError, "no root rule"); }
  str(s: string) { return new Lit(s); }
  match(s: any) { return s === undefined ? { at: (x: string) => new Re(`[${x}]`) } : new Re(s); }
  any() { return new Re("."); }
  try_(s: string, p: number) { return this.root().try_(s, p); }
}

class Bind { kind: string; n: any; constructor(k: string, n: any) { this.kind = k; this.n = n; } ok(v: any) { const simple = (x: any) => !isHash(x) && !Array.isArray(x); return this.kind === "simple" ? simple(v) : this.kind === "sequence" ? Array.isArray(v) && v.every(simple) : true; } }
export class Transform extends RObject {
  rules: [any, Fn][] = [];
  static rule(this: any, p: any, f: Fn) { if (!Object.hasOwn(this, "$rules")) this.$rules = [...(this.$rules ?? [])]; this.$rules.push([p, f]); }
  initialize(f: Fn | null = null) { this.rules = [...((this.constructor as any).$rules ?? [])]; f?.call(this); }
  rule(p: any, f: Fn) { this.rules.push([p, f]); }
  simple(n: any) { return new Bind("simple", n); } sequence(n: any) { return new Bind("sequence", n); } subtree(n: any) { return new Bind("subtree", n); }
  static simple(n: any) { return new Bind("simple", n); } static sequence(n: any) { return new Bind("sequence", n); } static subtree(n: any) { return new Bind("subtree", n); }
  apply(t: any): any {
    t = isHash(t) ? t.transform_values((v) => this.apply(v)) : Array.isArray(t) ? t.map((x) => this.apply(x)) : t;
    for (const [p, f] of this.rules) {
      const b = new Map<string, any>();
      if (!this.match(c.isPlain(p) ? c.kwToHash(p) : p, t, b)) continue;
      if (f.length === 1) return f(hash(...[...b].map(([k, v]) => [Symbol.for(k), v] as [any, any])));
      // Zero-arity blocks see the bindings as methods on self.
      const cx: any = new RObject();
      for (const [k, v] of b) cx[mangle(k)] = () => v;
      return f.call(cx);
    }
    return t;
  }
  private match(p: any, t: any, b: Map<string, any>): boolean {
    if (p instanceof Bind) { if (!p.ok(t)) return false; const k = nameOf(p.n); if (b.has(k) && !c.eq(b.get(k), t)) return false; b.set(k, t); return true; }
    if (isHash(p)) return isHash(t) && p.size() === t.size() && p.entries().every(([k, v]) => t.key_q(k) && this.match(v, t.get(k), b));
    if (Array.isArray(p)) return Array.isArray(t) && p.length === t.length && p.every((x, i) => this.match(x, t[i], b));
    return c.eq(p, t);
  }
}
export const Parslet = { Parser, Transform, ParseFailed };
