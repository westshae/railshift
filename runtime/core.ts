// Ruby object model and core-library semantics.
//
// Value mapping:  nil -> null | String -> string | Symbol -> Symbol.for(..)
//   Integer/Float -> number | Array -> Array | Hash -> RHash | Proc -> function
// A plain JS object literal is only ever used for keyword arguments.
import { mangle, translateRegex, pluralize, singularize, underscore, camelize, classify } from "./names.ts";
export { mangle, translateRegex, pluralize, singularize, underscore, camelize, classify };

export type Fn = (...args: any[]) => any;

/** Ruby symbols: `sym.foo` is `:foo`. */
export const sym: Record<string, symbol> = new Proxy({} as any, { get: (_t, k) => (typeof k === "symbol" ? k : Symbol.for(k)) });
export const nameOf = (x: any): string => (typeof x === "symbol" ? x.description! : String(x));

// ---------------------------------------------------------------- objects
export class RObject {
  static new<T>(this: new () => T, ...args: any[]): T {
    const o = (this as any).allocate();
    o.initialize(...args);
    return o;
  }
  static allocate(this: any): any { return new this(); }
  static inherited(_sub: any): any { return null; }
  initialize(..._args: any[]): void {}
  method_missing(name: any, ..._a: any[]): any { throw exc(NoMethodError, `undefined method '${nameOf(name)}' for ${describe(this)}`); }
  respond_to_missing_q(_name: any, _all?: any): any { return false; }
}
/** Base for Ruby modules. Modules are never instantiated, only included. */
export class Module extends RObject {}

const registry = new Map<string, any>();
export function register(name: string, value: any): void {
  registry.set(name, value);
  if (typeof value === "function") Object.defineProperty(value, "$rname", { value: name, configurable: true });
}
export function constantize(name: string): any {
  const v = safe_constantize(name);
  if (v === null) throw exc(NameError, `uninitialized constant ${name}`);
  return v;
}
export const safe_constantize = (name: string): any => registry.get(name.replace(/^::/, "")) ?? null;
export const className = (c: any): string => (Object.hasOwn(c, "$rname") ? c.$rname : c.name);

/**
 * First statement of every emitted class body: registers the constant, makes
 * declared ivars read as nil, and fires the superclass's `inherited` hook.
 */
export function defclass(klass: any, name: string, meta: { ivars?: string[]; kw?: string[]; pos?: Record<string, number> } = {}): void {
  register(name, klass);
  for (const iv of meta.ivars ?? []) if (!("$" + iv in klass.prototype)) Object.defineProperty(klass.prototype, "$" + iv, { value: null, writable: true, configurable: true });
  const kw = new Set(meta.kw ?? []);
  for (const holder of [klass, klass.prototype]) {
    for (const key of Object.getOwnPropertyNames(holder)) {
      if (key === "constructor") continue;
      const d = Object.getOwnPropertyDescriptor(holder, key)!;
      if (typeof d.value === "function" && !d.value.prototype) { d.value.__app = true; d.value.__kw = kw.has(key); if (meta.pos && key in meta.pos) d.value.__pos = meta.pos[key]; }
    }
  }
  const parent = Object.getPrototypeOf(klass);
  if (typeof parent.inherited === "function") parent.inherited(klass);
}
const modulesOf = new WeakMap<any, any[]>();
export function include(target: any, ...mods: any[]): void {
  for (const mod of mods) {
    const list = modulesOf.get(target) ?? [];
    modulesOf.set(target, [...list, mod]);
    for (const key of Object.getOwnPropertyNames(mod.prototype)) {
      if (key === "constructor" || Object.hasOwn(target.prototype, key)) continue;
      Object.defineProperty(target.prototype, key, Object.getOwnPropertyDescriptor(mod.prototype, key)!);
    }
    if (mod.$included) mod.$included.call(target);
    for (const m of mod.$class_methods ?? []) extend(target, m);
    if (typeof mod.included === "function") mod.included(target);
  }
}
export function extend(target: any, ...mods: any[]): void {
  for (const mod of mods) {
    if (mod === ActiveSupport.Concern || mod === T.Sig || mod === T.Helpers) continue;
    for (const key of Object.getOwnPropertyNames(mod.prototype)) if (key !== "constructor" && !Object.hasOwn(target, key)) target[key] = mod.prototype[key];
  }
}
/** `def` evaluated inside a block (class_eval, included, Struct.new do ...). */
export function defmethod(target: any, name: string, fn: Fn, kwargs = false): void {
  const holder = typeof target === "function" ? target.prototype : target;
  (fn as any).__app = true;
  (fn as any).__kw = kwargs;
  Object.defineProperty(holder, mangle(name), { value: fn, writable: true, configurable: true });
}
/** Class-level instance variable: unlike JS statics, never inherited. */
export const civar = (klass: any, name: string): any => (Object.hasOwn(klass, "$" + name) ? klass["$" + name] : null);

export function attr_reader(target: any, ...names: any[]) { for (const n of names.map(nameOf)) defOnce(target, mangle(n), function (this: any) { return this["$" + n] ?? null; }); }
export function attr_writer(target: any, ...names: any[]) { for (const n of names.map(nameOf)) defOnce(target, "set_" + n, function (this: any, v: any) { return (this["$" + n] = v); }); }
export function attr_accessor(target: any, ...names: any[]) { attr_reader(target, ...names); attr_writer(target, ...names); }
export function defOnce(target: any, key: string, value: Fn) {
  if (!Object.hasOwn(target, key)) Object.defineProperty(target, key, { value, writable: true, configurable: true });
}
/** ActiveSupport class_attribute: inherited until reassigned. */
export function class_attribute(klass: any, names: string[]) {
  for (const n of names) {
    const slot = "$ca_" + n;
    defOnce(klass, n, function (this: any) { return this[slot] ?? null; });
    defOnce(klass, n + "_q", function (this: any) { return truthy(this[slot]); });
    defOnce(klass, "set_" + n, function (this: any, v: any) { Object.defineProperty(this, slot, { value: v, writable: true, configurable: true }); return v; });
    defOnce(klass.prototype, n, function (this: any) { return this.constructor[slot] ?? null; });
  }
}

// ---------------------------------------------------------------- exceptions
export class Exception extends RObject {
  declare $message: any;
  declare stack: string;
  constructor() { super(); this.$message = null; (Error as any).captureStackTrace?.(this, Exception.new); }
  initialize(msg: any = null) { this.$message = msg; }
  message(): any { return this.$message === null ? className(this.constructor) : to_s(this.$message); }
  full_message(): string { return `${this.message()} (${className(this.constructor)})`; }
  to_s(): string { return this.message(); }
  backtrace(): string[] { return (this.stack ?? "").split("\n").slice(1); }
  inspect() { return `#<${className(this.constructor)}: ${this.message()}>`; }
  toString() { return this.full_message(); }
}
export class StandardError extends Exception {}
export class RuntimeError extends StandardError {}
export class ArgumentError extends StandardError {}
export class TypeErr extends StandardError {}
export class NameError extends StandardError {}
export class NoMethodError extends NameError {}
export class IndexError extends StandardError {}
export class KeyError extends IndexError {}
export class ZeroDivisionError extends StandardError {}
export class NotImplementedError extends Exception {}
export { TypeErr as TypeError };
for (const [n, c] of Object.entries({ Exception, StandardError, RuntimeError, ArgumentError, TypeError: TypeErr, NameError, NoMethodError, IndexError, KeyError, ZeroDivisionError, NotImplementedError })) register(n, c);

let lastError: any = null;
/** Ruby's `$!`. */
export const errinfo = () => lastError;
export function exc(klass: any, msg?: any): any {
  if (typeof klass === "string") return RuntimeError.new(klass);
  if (typeof klass === "function") return msg === undefined ? klass.new() : klass.new(msg);
  return klass;
}
export function raise(klass: any = lastError, msg?: any): never { throw exc(klass, msg); }
/** Normalise what a JS `catch` receives so Ruby rescue clauses can match it. */
export function caught(e: any): any {
  if (e instanceof BreakSignal || e instanceof ReturnSignal) throw e;
  if (e instanceof Error) {
    const w = (e instanceof TypeError ? NoMethodError : e instanceof RangeError ? RuntimeError : StandardError).new(e.message);
    w.stack = e.stack;
    e = w;
  }
  return (lastError = e);
}
export const rescues = (e: any, ...classes: any[]) => (classes.length ? classes.flat() : [StandardError]).some((c) => is_a(e, c));

export class BreakSignal { tag: any; value: any; constructor(tag: any, value: any) { this.tag = tag; this.value = value; } }
export class ReturnSignal extends BreakSignal {}
/** Runs a method body whose blocks contain `return` or `break`. */
export function catching(fn: (tag: any) => any): any {
  const tag = {};
  try { return fn(tag); } catch (e) { if (e instanceof BreakSignal && e.tag === tag) return e.value; throw e; }
}
export const throwReturn = (tag: any, value: any = null): never => { throw new ReturnSignal(tag, value); };
export const throwBreak = (tag: any, value: any = null): never => { throw new BreakSignal(tag, value); };

// ---------------------------------------------------------------- predicates
export const truthy = (x: any): boolean => x !== null && x !== undefined && x !== false;
export const isNil = (x: any): boolean => x === null || x === undefined;
export const isPlain = (x: any): boolean => x !== null && typeof x === "object" && Object.getPrototypeOf(x) === Object.prototype;
const isClass = (x: any): boolean => typeof x === "function" && (x === RObject || x.prototype instanceof RObject || NATIVE_CLASS.has(x));

export function is_a(x: any, c: any): boolean {
  if (NATIVE_CLASS.has(c)) return NATIVE_CLASS.get(c)!(x);
  if (c === RObject) return true;
  if (x === null || x === undefined || typeof x !== "object") return false;
  if (x instanceof c) return true;
  for (let k = x.constructor; k && k !== Function.prototype; k = Object.getPrototypeOf(k)) if (modulesOf.get(k)?.includes(c)) return true;
  return false;
}
export function eq(a: any, b: any): boolean {
  if (a === b) return true;
  if (isNil(a) || isNil(b)) return isNil(a) && isNil(b);
  if (typeof a !== "object" || typeof b !== "object") {
    if (typeof a === "object" && typeof a.eql === "function") return a.eql(b);
    if (typeof b === "object" && typeof b.eql === "function" && !(b instanceof RHash)) return b.eql(a);
    return false;
  }
  if (Array.isArray(a)) {
    if (!Array.isArray(b)) return typeof b.records === "function" ? eq(a, b.records()) : false;
    return a.length === b.length && a.every((v, i) => eq(v, b[i]));
  }
  return typeof a.eql === "function" ? a.eql(b) : false;
}
/** `pattern === value`, as used by `case`. */
export function caseEq(pattern: any, v: any): boolean {
  if (isClass(pattern)) return is_a(v, pattern);
  if (pattern instanceof RegExp) return typeof v === "string" || typeof v === "symbol" ? rmatch(v, pattern) !== null : false;
  if (pattern instanceof RRange) return pattern.include_q(v);
  if (typeof pattern === "function") return truthy(pattern(v));
  return eq(pattern, v);
}
export function cmp(a: any, b: any): number {
  const r = cmpOrNil(a, b);
  if (r === null) throw exc(ArgumentError, `comparison of ${className(classOf(a))} with ${isNil(b) || typeof b !== "object" ? inspect(b) : className(classOf(b))} failed`);
  return r;
}
export function cmpOrNil(a: any, b: any): number | null {
  if (typeof a === "number" && typeof b === "number") return a < b ? -1 : a > b ? 1 : a === b ? 0 : null;
  if (typeof a === "string" && typeof b === "string") return strCmp(a, b);
  if (typeof a === "symbol" && typeof b === "symbol") return strCmp(a.description!, b.description!);
  if (Array.isArray(a) && Array.isArray(b)) {
    for (let i = 0; i < Math.min(a.length, b.length); i++) { const r = cmpOrNil(a[i], b[i]); if (r !== 0) return r; }
    return Math.sign(a.length - b.length);
  }
  if (a !== null && typeof a === "object" && typeof a.cmp === "function") return a.cmp(b);
  return eq(a, b) ? 0 : null;
}
// Ruby compares strings by byte; UTF-16 code units disagree outside the BMP.
function strCmp(a: string, b: string): number {
  if (a === b) return 0;
  const x = [...a], y = [...b];
  for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return x[i].codePointAt(0)! < y[i].codePointAt(0)! ? -1 : 1;
  return x.length < y.length ? -1 : 1;
}
export const or = (a: any, b: () => any): any => (truthy(a) ? a : b());
export const and = (a: any, b: () => any): any => (truthy(a) ? b() : a);

// ---------------------------------------------------------------- blocks
/** Yield to a block with Ruby's argument rules (a lone array is splatted across |a, b|). */
export function yld(fn: Fn | null | undefined, ...args: any[]): any {
  if (!fn) throw exc(LocalJumpError, "no block given (yield)");
  if (fn.length > 1 && args.length === 1 && Array.isArray(args[0])) args = args[0];
  while (args.length < fn.length) args.push(null);
  return fn(...args);
}
export class LocalJumpError extends StandardError {}
export class StopIteration extends IndexError {}
register("LocalJumpError", LocalJumpError); register("StopIteration", StopIteration);
export const yldt = (fn: Fn, ...args: any[]): boolean => truthy(yld(fn, ...args));
export function instance_exec(self: any, fn: Fn, ...args: any[]): any {
  if (fn.length > 1 && args.length === 1 && Array.isArray(args[0])) args = args[0];
  while (args.length < fn.length) args.push(null);
  return fn.apply(self, args);
}
/** `&expr` in argument position. */
export function toProc(x: any): any {
  if (isNil(x)) return undefined;
  if (typeof x === "symbol") return (r: any, ...a: any[]) => call(r, x.description!, a);
  return x;
}
export function kwToHash(o: any): RHash { const h = new RHash(); for (const k of Object.keys(o)) h.set(Symbol.for(k), o[k]); return h; }
export function hashToKw(h: any): any { const o: any = {}; if (isNil(h)) return o; if (isPlain(h)) return h; h.each_pair((k: any, v: any) => { o[nameOf(k)] = v; }); return o; }

// ---------------------------------------------------------------- dispatch
const BUILTIN = new Set<any>([...Object.getOwnPropertyNames(Object.prototype).map((k) => (Object.prototype as any)[k]), ...["call", "apply", "bind", "toString"].map((k) => (Function.prototype as any)[k])]);
const lookup = (o: any, m: string): Fn | undefined => { const f = o[m]; return typeof f === "function" && !BUILTIN.has(f) && !(isClass(f)) ? f : undefined; };

export function find_method(recv: any, m: string): { fn: Fn; self: boolean } | null {
  let table: any;
  if (isNil(recv)) table = Nil;
  else if (typeof recv === "string") table = Str;
  else if (typeof recv === "number") table = Num;
  else if (typeof recv === "boolean") table = Bool;
  else if (typeof recv === "symbol") table = Sym;
  else if (Array.isArray(recv)) table = Arr;
  else if (recv instanceof RegExp) table = Rx;
  else if (typeof recv === "function" && !isClass(recv)) table = ProcM;
  if (table) { if (Object.hasOwn(table, m)) return { fn: table[m], self: true }; }
  else {
    const f = lookup(recv, m);
    if (f) return { fn: f, self: false };
    if (typeof recv === "function" && Object.hasOwn(ClassM, m)) return { fn: ClassM[m], self: true };
  }
  return Object.hasOwn(Kernel, m) ? { fn: Kernel[m], self: true } : null;
}
/** Full Ruby method dispatch, used wherever the receiver's type is not statically known. */
export function call(recv: any, name: string, args: any[] = [], block?: Fn | null): any {
  const m = mangle(name);
  const found = find_method(recv, m);
  if (found) {
    if (args.length && !found.self && (found.fn as any).__app && !(found.fn as any).__kw && isPlain(args[args.length - 1])) args = [...args.slice(0, -1), kwToHash(args[args.length - 1])];
    const f = found.fn as any;
    if (f.__app && (f.__kw || f.__pos !== undefined) && (block || isPlain(args.at(-1)))) { // line kwargs and block up with their parameters
      const k = f.__kw && isPlain(args.at(-1)) ? args.at(-1) : undefined, pos = k ? args.slice(0, -1) : [...args];
      while (pos.length < (f.__pos ?? f.length)) pos.push(undefined);
      args = f.__kw ? [...pos, k] : pos;
    }
    if (block) args = [...args, block];
    return (found.self ? found.fn(recv, ...args) : found.fn.apply(recv, args)) ?? null;
  }
  if (!isNil(recv) && typeof recv.method_missing === "function") return recv.method_missing(Symbol.for(name), ...args, ...(block ? [block] : []));
  throw exc(NoMethodError, `undefined method '${name}' for ${describe(recv)}`);
}
export const scall = (recv: any, name: string, args: any[] = [], block?: Fn | null): any => (isNil(recv) ? null : call(recv, name, args, block));
const describe = (x: any) => (isNil(x) ? "nil" : typeof x === "boolean" ? String(x) : isClass(x) ? `class ${className(x)}` : `an instance of ${className(classOf(x))}`);
export function respond_to(recv: any, name: any): boolean {
  if (find_method(recv, mangle(nameOf(name)))) return true;
  return !isNil(recv) && typeof recv.respond_to_missing_q === "function" && truthy(recv.respond_to_missing_q(name, true));
}

// ---------------------------------------------------------------- native class stand-ins
class RString extends RObject { static new(this: any, s: any = ""): any { return s; } }
class RSymbol extends RObject {}
class Integer extends RObject {}
class Float_ extends RObject {}
class Numeric extends RObject {}
class RArray extends RObject { static new(this: any, n: any = 0, v: any = null): any { return Array.isArray(n) ? [...n] : typeof v === "function" ? Array.from({ length: n }, (_, i) => v(i)) : Array(n).fill(v); } }
class NilClass extends RObject {}
class TrueClass extends RObject {}
class FalseClass extends RObject {}
class Proc extends RObject { static new(this: any, fn?: any): any { return fn; } }
class Regexp extends RObject { static new(this: any, s?: any): any { return s instanceof RegExp ? s : regex(s); } static escape(s: string) { return s.replace(/[.*+?^${}()|[\]\\\-\s]/g, "\\$&"); } }
class Class_ extends RObject { static new(this: any, parent: any = RObject, body?: Fn): any { if (!isClass(parent)) { body = parent; parent = RObject; } const k = class extends parent {}; body?.call(k); return k; } }
const NATIVE_CLASS = new Map<any, (x: any) => boolean>([
  [RString, (x) => typeof x === "string"], [RSymbol, (x) => typeof x === "symbol"],
  [Integer, (x) => Number.isInteger(x)], [Float_, (x) => typeof x === "number" && !Number.isInteger(x)], [Numeric, (x) => typeof x === "number"],
  [RArray, (x) => Array.isArray(x)], [NilClass, isNil], [TrueClass, (x) => x === true], [FalseClass, (x) => x === false],
  [Proc, (x) => typeof x === "function" && !isClass(x)], [Regexp, (x) => x instanceof RegExp], [Class_, (x) => isClass(x) && !(x.prototype instanceof Module)], [Module, (x) => isClass(x)],
]);
export { RString as String, RSymbol as Symbol, Integer, Float_ as Float, Numeric, RArray as Array, NilClass, TrueClass, FalseClass, Proc, Regexp, Class_ as Class, RObject as Object };
for (const [n, c] of Object.entries({ String: RString, Symbol: RSymbol, Integer, Float: Float_, Numeric, Array: RArray, NilClass, TrueClass, FalseClass, Proc, Regexp, Class: Class_, Object: RObject, Module })) register(n, c);
export function classOf(x: any): any {
  if (isNil(x)) return NilClass;
  if (typeof x === "string") return RString;
  if (typeof x === "symbol") return RSymbol;
  if (typeof x === "number") return Number.isInteger(x) ? Integer : Float_;
  if (typeof x === "boolean") return x ? TrueClass : FalseClass;
  if (Array.isArray(x)) return RArray;
  if (x instanceof RegExp) return Regexp;
  if (typeof x === "function") return !isClass(x) ? Proc : x.prototype instanceof Module ? Module : Class_;
  return x.constructor;
}
export const regex = (source: string, flags = ""): RegExp => { const t = translateRegex(source, flags); return new RegExp(t.source, t.flags); };

// ---------------------------------------------------------------- Hash
const hkey = (k: any): any => (k === null || typeof k !== "object" ? k : Array.isArray(k) || typeof k.hash_key === "function" ? "\0" + (Array.isArray(k) ? inspect(k) : k.hash_key()) : k);
/** Ruby Hash: insertion-ordered, any key type, :a and "a" are distinct. */
export class RHash extends RObject {
  m = new Map<any, [any, any]>();
  dflt: any = null;
  dfltProc: Fn | null = null;
  static new(this: any, d: any = null): any { const h = new this(); if (typeof d === "function") h.dfltProc = d; else h.dflt = d; return h; }
  key(k: any) { return k; }
  norm(v: any) { return v; }
  set(k: any, v: any): this { k = this.key(k); const n = hkey(k); const e = this.m.get(n); v = this.norm(v); if (e) e[1] = v; else this.m.set(n, [k, v]); return this; }
  get(k: any): any { const e = this.m.get(hkey(this.key(k))); return e ? e[1] : this.dfltProc ? this.dfltProc(this, k) : this.dflt; }
  at(k: any) { return this.get(k); }
  set_at(k: any, v: any) { this.set(k, v); return v; }
  store(k: any, v: any) { return this.set_at(k, v); }
  key_q(k: any): boolean { return this.m.has(hkey(this.key(k))); }
  has_key_q(k: any) { return this.key_q(k); }
  include_q(k: any) { return this.key_q(k); }
  member_q(k: any) { return this.key_q(k); }
  value_q(v: any) { return this.values().some((x) => eq(x, v)); }
  fetch(k: any, d?: any): any {
    if (this.key_q(k)) return this.get(k);
    if (typeof d === "function") return d(k);
    if (d === undefined) throw exc(KeyError, `key not found: ${inspect(k)}`);
    return d;
  }
  dig(k: any, ...rest: any[]): any { const v = this.get(k); return rest.length === 0 || isNil(v) ? v : call(v, "dig", rest); }
  delete(k: any, blk?: Fn) { const n = hkey(this.key(k)); const e = this.m.get(n); if (!e) return blk ? blk(k) : null; this.m.delete(n); return e[1]; }
  keys(): any[] { return [...this.m.values()].map((e) => e[0]); }
  values(): any[] { return [...this.m.values()].map((e) => e[1]); }
  entries(): [any, any][] { return [...this.m.values()].map((e) => [e[0], e[1]]); }
  to_a() { return this.entries(); }
  length(): number { return this.m.size; }
  size(): number { return this.m.size; }
  empty_q() { return this.m.size === 0; }
  blank_q() { return this.m.size === 0; }
  clear() { this.m.clear(); return this; }
  fresh(): any { return new (this.constructor as any)(); }
  from(es: [any, any][]): any { const h = this.fresh(); for (const [k, v] of es) h.set(k, v); return h; }
  dup() { return this.from(this.entries()); }
  each(f: Fn) { for (const e of this.entries()) yld(f, e); return this; }
  each_pair(f: Fn) { return this.each(f); }
  each_key(f: Fn) { for (const k of this.keys()) f(k); return this; }
  each_value(f: Fn) { for (const v of this.values()) f(v); return this; }
  // select/reject/any-of-two-values yield (key, value) as two arguments, so |k| gets just the key.
  select(f: Fn) { return this.from(this.entries().filter(([k, v]) => truthy(f(k, v)))); }
  filter(f: Fn) { return this.select(f); }
  reject(f: Fn) { return this.from(this.entries().filter(([k, v]) => !truthy(f(k, v)))); }
  delete_if(f: Fn) { for (const [k, v] of this.entries()) if (truthy(f(k, v))) this.delete(k); return this; }
  reject_bang(f: Fn) { return this.delete_if(f); }
  select_bang(f: Fn) { return this.delete_if((k, v) => !truthy(f(k, v))); }
  merge(...os: any[]) { const f = typeof os.at(-1) === "function" ? os.pop() : null; const h = this.dup(); for (const o of os) for (const [k, v] of asHash(o).entries()) h.set(k, f && h.key_q(k) ? f(k, h.get(k), v) : v); return h; }
  merge_bang(...os: any[]) { for (const o of os) for (const [k, v] of asHash(o).entries()) this.set(k, v); return this; }
  update(...os: any[]) { return this.merge_bang(...os); }
  deep_merge(o: any): any { return this.merge(o, (_k: any, a: any, b: any) => (a instanceof RHash && b instanceof RHash ? a.deep_merge(b) : b)); }
  transform_values(f: Fn) { return this.from(this.entries().map(([k, v]) => [k, f(v)])); }
  transform_keys(f: Fn) { return this.from(this.entries().map(([k, v]) => [f(k), v])); }
  deep_transform_keys(f: Fn): any { const go = (v: any): any => (v instanceof RHash ? v.from(v.entries().map(([k, x]) => [f(k), go(x)])) : Array.isArray(v) ? v.map(go) : v); return go(this); }
  deep_transform_keys_bang(f: Fn) { const h = this.deep_transform_keys(f); this.clear(); for (const [k, v] of h.entries()) this.set(k, v); return this; }
  symbolize_keys() { return this.transform_keys((k) => (typeof k === "string" ? Symbol.for(k) : k)); }
  stringify_keys() { return this.transform_keys((k) => to_s(k)); }
  deep_symbolize_keys(): any { return plainHash(this).deep_transform_keys((k: any) => (typeof k === "string" ? Symbol.for(k) : k)); }
  deep_stringify_keys(): any { return this.deep_transform_keys((k) => to_s(k)); }
  slice(...ks: any[]) { return this.from(ks.filter((k) => this.key_q(k)).map((k) => [k, this.get(k)])); }
  except(...ks: any[]) { const h = this.dup(); for (const k of ks) h.delete(k); return h; }
  compact() { return this.from(this.entries().filter((e) => !isNil(e[1]))); }
  invert() { return this.from(this.entries().map(([k, v]) => [v, k])); }
  to_h(f?: Fn) { return f ? Arr.to_h(this.entries(), f) : this; }
  to_hash() { return this; }
  any_q(f?: Fn) { return f ? this.entries().some((e) => yldt(f, e)) : this.m.size > 0; }
  count(f?: Fn) { return f ? this.entries().filter((e) => yldt(f, e)).length : this.m.size; }
  sum(f: Fn) { return Arr.sum(this.entries(), f); }
  values_at(...ks: any[]) { return ks.map((k) => this.get(k)); }
  eql(o: any): boolean { return o instanceof RHash && o.m.size === this.m.size && this.entries().every(([k, v]) => o.key_q(k) && eq(v, o.get(k))); }
  hash_key() { return inspect(this); }
  method_missing(name: symbol, ...args: any[]) {
    const m = mangle(name.description!);
    if (Object.hasOwn(Arr, m)) return Arr[m](this.entries(), ...args) ?? null;
    throw exc(NoMethodError, `undefined method '${name.description}' for an instance of ${className(this.constructor)}`);
  }
  respond_to_missing_q(name: any) { return Object.hasOwn(Arr, mangle(nameOf(name))); }
}
register("Hash", RHash);
export { RHash as Hash };
export const hash = (...entries: [any, any][]): RHash => { const h = new RHash(); for (const [k, v] of entries) h.set(k, v); return h; };
/** `{ a: 1 }` with symbol keys. */
export const shash = (o: Record<string, any>): RHash => kwToHash(o);
export const asHash = (x: any): RHash => (x instanceof RHash ? x : isPlain(x) ? kwToHash(x) : isNil(x) ? new RHash() : x.to_h());
const plainHash = (h: RHash): RHash => { const go = (v: any): any => { if (v instanceof RHash) { const n = new RHash(); for (const [k, x] of v.entries()) n.set(k, go(x)); return n; } return Array.isArray(v) ? v.map(go) : v; }; return go(h); };
/** HashWithIndifferentAccess / ActionController::Parameters. */
export class IndifferentHash extends RHash {
  key(k: any) { return typeof k === "symbol" ? k.description : k; }
  norm(v: any): any { return v instanceof RHash && !(v instanceof IndifferentHash) ? new IndifferentHash().from(v.entries()) : isPlain(v) ? this.norm(kwToHash(v)) : Array.isArray(v) ? v.map((x) => this.norm(x)) : v; }
  permit_bang() { return this; }
  to_unsafe_h() { return this; }
}

export function idx(o: any, ...k: any[]): any {
  if (o instanceof RHash) return o.get(k[0]) ?? null;
  if (Array.isArray(o)) return Arr.at(o, ...k);
  if (typeof o === "string") return Str.at(o, ...k);
  return call(o, "[]", k);
}
export function setIdx(o: any, k: any, v: any): any {
  if (o instanceof RHash) o.set(k, v);
  else if (Array.isArray(o)) { const i = k < 0 ? o.length + k : k; while (o.length < i) o.push(null); o[i] = v; }
  else call(o, "[]=", [k, v]);
  return v;
}

// ---------------------------------------------------------------- Range, Set, Struct
export class RRange extends RObject {
  b: any; e: any; excl: boolean;
  constructor(b: any = null, e: any = null, excl = false) { super(); this.b = b; this.e = e; this.excl = excl; }
  first() { return this.b; } last() { return this.e; } min() { return this.b; } max() { return this.excl ? this.e - 1 : this.e; }
  include_q(v: any) { return (isNil(this.b) || (cmpOrNil(this.b, v) ?? 1) <= 0) && (isNil(this.e) || (this.excl ? (cmpOrNil(v, this.e) ?? 1) < 0 : (cmpOrNil(v, this.e) ?? 1) <= 0)); }
  cover_q(v: any) { return this.include_q(v); }
  to_a() { if (typeof this.b === "number") { const r = []; for (let i = this.b; this.excl ? i < this.e : i <= this.e; i++) r.push(i); return r; } const r = []; for (let s = this.b; ; s = Str.succ(s)) { if (this.excl && s === this.e) break; r.push(s); if (s === this.e || s.length > this.e.length) break; } return r; }
  eql(o: any) { return o instanceof RRange && eq(o.b, this.b) && eq(o.e, this.e) && o.excl === this.excl; }
  inspect() { return `${inspect(this.b)}${this.excl ? "..." : ".."}${inspect(this.e)}`; }
  to_s() { return `${to_s(this.b)}${this.excl ? "..." : ".."}${to_s(this.e)}`; }
  method_missing(n: symbol, ...a: any[]) { return callArr(this.to_a(), n, a, this); }
}
const callArr = (arr: any[], n: symbol, a: any[], self: any) => { const m = mangle(n.description!); if (Object.hasOwn(Arr, m)) return Arr[m](arr, ...a) ?? null; throw exc(NoMethodError, `undefined method '${n.description}' for an instance of ${className(self.constructor)}`); };
export class RSet extends RObject {
  h = new RHash();
  static new(this: any, items: any = null): any { const s = new this(); if (!isNil(items)) for (const x of Kernel.to_a_any(items)) s.add(x); return s; }
  add(x: any) { this.h.set(x, true); return this; }
  shl(x: any) { return this.add(x); }
  delete(x: any) { this.h.delete(x); return this; }
  include_q(x: any) { return this.h.key_q(x); }
  member_q(x: any) { return this.h.key_q(x); }
  size() { return this.h.size(); } length() { return this.h.size(); } count() { return this.h.size(); }
  empty_q() { return this.h.empty_q(); }
  to_a() { return this.h.keys(); }
  each(f: Fn) { for (const x of this.to_a()) f(x); return this; }
  to_set() { return this; }
  or_op(o: any) { return RSet.new([...this.to_a(), ...call(o, "to_a")]); }
  eql(o: any) { return o instanceof RSet && o.size() === this.size() && this.to_a().every((x) => o.include_q(x)); }
  hash_key() { return inspect(this); }
  inspect() { return `#<Set: {${this.to_a().map(inspect).join(", ")}}>`; }
  method_missing(n: symbol, ...a: any[]) { return callArr(this.to_a(), n, a, this); }
}
register("Set", RSet); register("Range", RRange);
export { RSet as Set, RRange as Range };

/** Comparable: everything follows from the including class's <=>. */
class Comparable extends Module {
  lt(o: any) { return cmp(this, o) < 0; } gt(o: any) { return cmp(this, o) > 0; }
  lte(o: any) { return cmp(this, o) <= 0; } gte(o: any) { return cmp(this, o) >= 0; }
  between_q(a: any, b: any) { return cmp(this, a) >= 0 && cmp(this, b) <= 0; }
  clamp(a: any, b?: any) { if (a instanceof RRange) { b = a.e; a = a.b; } return !isNil(a) && cmp(this, a) < 0 ? a : !isNil(b) && cmp(this, b) > 0 ? b : this; }
  eql(o: any) { return this === o || (o !== null && typeof o === "object" && (this as any).cmp(o) === 0); }
}
/** Enumerable: every method of Array that only needs `each`. */
class Enumerable extends Module {}
const NOT_ENUM = new Set(["each", "length", "size", "empty_q", "last", "at", "dig", "fetch", "slice", "dup", "to_ary", "records", "push", "append", "pop", "shift", "unshift", "prepend", "insert", "concat", "clear", "shl", "plus", "minus", "and_op", "or_op", "times_op", "join", "reverse", "rotate", "compact", "flatten", "transpose", "sample", "shuffle", "delete", "delete_at", "delete_if", "second", "index", "union", "difference", "intersection", "find_each", "values_at", "to_json"]);
const collectEach = (o: any): any[] => { const r: any[] = []; call(o, "each", [], (...a: any[]) => { r.push(a.length > 1 ? a : a[0] ?? null); return null; }); return r; };
class Math_ extends Module {
  static PI = Math.PI; static E = Math.E;
}
for (const n of ["sqrt", "sin", "cos", "tan", "atan", "atan2", "exp", "log2", "log10", "hypot", "cbrt", "pow", "asin", "acos", "sinh", "cosh", "tanh"]) (Math_ as any)[n] = (...a: any[]) => { const v = (Math as any)[n](...a.map(toFloat)); if (n === "sqrt" && a[0] < 0) throw exc(ArgumentError, 'Numerical argument is out of domain - "sqrt"'); return v; };
(Math_ as any).log = (x: any, b?: any) => (b === undefined ? Math.log(x) : Math.log(x) / Math.log(b));
register("Comparable", Comparable); register("Enumerable", Enumerable); register("Math", Math_);
const MathM: any = Math_;
export { Comparable, Enumerable, MathM as Math };

export class Struct extends RObject {
  static $members: string[] = [];
  static $kwinit = false;
  /** `Struct.new(:a, :b) { ... }` returns a new class; on that class, `new` instantiates. */
  static new(this: any, ...args: any[]): any {
    if (this !== Struct) return RObject.new.apply(this, args as any);
    const body = typeof args.at(-1) === "function" ? args.pop() : null;
    const opts = isPlain(args.at(-1)) ? args.pop() : {};
    const klass = class extends Struct {};
    struct_members(klass, args.map(nameOf), opts);
    body?.call(klass);
    return klass;
  }
  static members() { return (this as any).$members.map((m: string) => Symbol.for(m)); }
  initialize(...args: any[]) {
    const k = this.constructor as any;
    if (args.length > k.$members.length) throw exc(ArgumentError, "struct size differs");
    const kw = args.length === 1 && isPlain(args[0]) ? args[0] : null;
    k.$members.forEach((m: string, i: number) => { (this as any)["$" + m] = (kw ? kw[m] : args[i]) ?? null; });
  }
  to_a() { return (this.constructor as any).$members.map((m: string) => (this as any)["$" + m]); }
  to_h() { const h = new RHash(); for (const m of (this.constructor as any).$members) h.set(Symbol.for(m), (this as any)["$" + m]); return h; }
  at(k: any) { return typeof k === "number" ? this.to_a()[k] : (this as any)["$" + nameOf(k)] ?? null; }
  set_at(k: any, v: any) { return ((this as any)["$" + nameOf(k)] = v); }
  eql(o: any) { return o?.constructor === this.constructor && eq(this.to_a(), o.to_a()); }
  hash_key() { return inspect(this); }
  inspect() { return `#<struct ${className(this.constructor)} ${(this.constructor as any).$members.map((m: string) => `${m}=${inspect((this as any)["$" + m])}`).join(", ")}>`; }
}
export function struct_members(klass: any, members: string[], opts: any = {}) {
  klass.$members = members;
  klass.$kwinit = truthy(opts.keyword_init);
  attr_accessor(klass.prototype, ...members);
}
register("Struct", Struct);

// ---------------------------------------------------------------- Date / Time
const p2 = (n: number, w = 2) => String(Math.abs(n)).padStart(w, "0");
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
function strftime(d: globalThis.Date, us: number, fmt: string): string {
  return fmt.replace(/%([-0^:]*)(\d*)([a-zA-Z%])/g, (_all, fl, w, c) => {
    const Y = d.getUTCFullYear(), M = d.getUTCMonth(), D = d.getUTCDate(), h = d.getUTCHours();
    const num = (n: number, width = 2) => (fl.includes("-") ? String(n) : p2(n, width));
    let r: string;
    switch (c) {
      case "Y": r = String(Y); break; case "m": r = num(M + 1); break; case "d": r = num(D); break; case "e": r = String(D).padStart(2); break;
      case "H": r = num(h); break; case "I": r = num(h % 12 || 12); break; case "M": r = num(d.getUTCMinutes()); break; case "S": r = num(d.getUTCSeconds()); break;
      case "L": r = p2(d.getUTCMilliseconds(), 3); break; case "N": r = (p2(d.getUTCMilliseconds(), 3) + p2(us, 3) + "000").slice(0, Number(w || 9)); break;
      case "z": r = fl.includes(":") ? "+00:00" : "+0000"; break; case "Z": r = "UTC"; break; case "F": r = `${Y}-${p2(M + 1)}-${p2(D)}`; break;
      case "T": r = `${p2(h)}:${p2(d.getUTCMinutes())}:${p2(d.getUTCSeconds())}`; break; case "y": r = p2(Y % 100); break; case "p": r = h < 12 ? "AM" : "PM"; break;
      case "B": r = MONTHS[M]; break; case "b": r = MONTHS[M].slice(0, 3); break; case "A": r = DAYS[d.getUTCDay()]; break; case "a": r = DAYS[d.getUTCDay()].slice(0, 3); break;
      case "s": r = String(Math.floor(d.getTime() / 1000)); break; case "j": r = p2(Math.floor((d.getTime() - Date.UTC(Y, 0, 1)) / 864e5) + 1, 3); break; case "%": r = "%"; break;
      default: throw exc(NotImplementedError, `strftime directive %${c}`);
    }
    return fl.includes("^") ? r.toUpperCase() : r;
  });
}
/** Time / DateTime / TimeWithZone. Always UTC, microsecond precision. */
export class Time extends RObject {
  ms: number; us: number;
  constructor(ms = 0, us = 0) { super(); this.ms = ms; this.us = us; }
  static now() { return new Time(globalThis.Date.now()); }
  static current() { return Time.now(); }
  static utc(y: number, m = 1, d = 1, h = 0, mi = 0, s = 0) { return new Time(globalThis.Date.UTC(y, m - 1, d, h, mi, s)); }
  static at(s: number) { return new Time(Math.floor(s * 1000)); }
  static zone() { return Time; }
  static parse(s: string) {
    const m = /^(\d{4})-?(\d\d)-?(\d\d)(?:[T ](\d\d):?(\d\d)(?::?(\d\d)(?:\.(\d+))?)?)?\s*(Z|UTC|[+-]\d\d(?::?\d\d)?)?$/.exec(s.trim());
    if (!m) throw exc(ArgumentError, "invalid date");
    const f = (m[7] ?? "").padEnd(6, "0").slice(0, 6);
    let ms = globalThis.Date.UTC(+m[1], +m[2] - 1, +m[3], +(m[4] ?? 0), +(m[5] ?? 0), +(m[6] ?? 0), +f.slice(0, 3));
    if (m[8] && /^[+-]/.test(m[8])) { const z = m[8].replace(":", ""); ms -= (z[0] === "-" ? -1 : 1) * (+z.slice(1, 3) * 60 + +(z.slice(3, 5) || 0)) * 60000; }
    return new Time(ms, +f.slice(3));
  }
  get d() { return new globalThis.Date(this.ms); }
  utc() { return this; } in_time_zone() { return this; } to_time() { return this; } to_datetime() { return this; }
  strftime(f: string) { return strftime(this.d, this.us, f); }
  iso8601(n = 0) { const f = n ? "." + (p2(this.d.getUTCMilliseconds(), 3) + p2(this.us, 3) + "000000").slice(0, n) : ""; return this.strftime("%Y-%m-%dT%H:%M:%S") + f + "Z"; }
  /** DateTime#iso8601 spells UTC as +00:00 where Time says Z. */
  datetime_iso8601() { return this.strftime("%Y-%m-%dT%H:%M:%S+00:00"); }
  to_fs(k?: any) { const n = k ? nameOf(k) : "default"; return n === "db" ? this.strftime("%Y-%m-%d %H:%M:%S") : n === "iso8601" ? this.iso8601() : n === "number" ? this.strftime("%Y%m%d%H%M%S") : this.to_s(); }
  sql() { return this.strftime("%Y-%m-%d %H:%M:%S.%6N"); }
  to_date() { return new RDate(this.d.getUTCFullYear(), this.d.getUTCMonth() + 1, this.d.getUTCDate()); }
  to_i() { return Math.floor(this.ms / 1000); } to_f() { return this.ms / 1000 + this.us / 1e6; }
  year() { return this.d.getUTCFullYear(); } month() { return this.d.getUTCMonth() + 1; } day() { return this.d.getUTCDate(); } hour() { return this.d.getUTCHours(); } min() { return this.d.getUTCMinutes(); } sec() { return this.d.getUTCSeconds(); }
  plus(s: number) { return new Time(this.ms + s * 1000, this.us); }
  minus(o: any) { return o instanceof Time ? this.to_f() - o.to_f() : new Time(this.ms - o * 1000, this.us); }
  cmp(o: any) { if (o instanceof RDate) o = o.to_time(); return o instanceof Time ? Math.sign(this.ms - o.ms || this.us - o.us) : null; }
  eql(o: any) { return this.cmp(o) === 0; }
  hash_key() { return "T" + this.sql(); }
  as_json() { return this.iso8601(3); }
  to_s() { return this.strftime("%Y-%m-%d %H:%M:%S UTC"); }
  inspect() { return this.strftime("%Y-%m-%d %H:%M:%S.%6N UTC"); }
}
export class RDate extends RObject {
  y: number; mo: number; dd: number;
  constructor(y = 1970, m = 1, d = 1) { super(); this.y = y; this.mo = m; this.dd = d; }
  static new(this: any, y: number = -4712, m = 1, d = 1): any { return new RDate(y, m, d); }
  static today() { return Time.now().to_date(); } static current() { return RDate.today(); }
  static parse(s: string) { return Time.parse(s).to_date(); }
  get d() { return new globalThis.Date(globalThis.Date.UTC(this.y, this.mo - 1, this.dd)); }
  strftime(f: string) { return strftime(this.d, 0, f); }
  iso8601() { return `${p2(this.y, 4)}-${p2(this.mo)}-${p2(this.dd)}`; }
  to_s() { return this.iso8601(); } to_fs() { return this.iso8601(); } as_json() { return this.iso8601(); } inspect() { return DAYS[this.d.getUTCDay()].slice(0, 3) + ", " + this.strftime("%d %b %Y"); }
  to_date() { return this; } to_time() { return new Time(this.d.getTime()); }
  year() { return this.y; } month() { return this.mo; } day() { return this.dd; }
  plus(n: number) { return new Time(this.d.getTime() + n * 864e5).to_date(); }
  minus(o: any) { return o instanceof RDate ? (this.d.getTime() - o.d.getTime()) / 864e5 : this.plus(-o); }
  cmp(o: any) { if (o instanceof Time) return this.to_time().cmp(o); return o instanceof RDate ? Math.sign(this.d.getTime() - o.d.getTime()) : null; }
  eql(o: any) { return this.cmp(o) === 0; }
  hash_key() { return "D" + this.iso8601(); }
}
register("Time", Time); register("Date", RDate); register("DateTime", Time);
export { RDate as Date, Time as DateTime };

// ---------------------------------------------------------------- conversions
export function to_s(x: any): string {
  if (typeof x === "string") return x;
  if (isNil(x)) return "";
  if (typeof x === "number") return numStr(x);
  if (typeof x === "symbol") return x.description!;
  if (typeof x === "boolean") return String(x);
  if (Array.isArray(x)) return inspect(x);
  if (typeof x === "function") return isClass(x) ? className(x) : "#<Proc>";
  return typeof x.to_s === "function" ? x.to_s() : inspect(x);
}
const numStr = (n: number) => (Number.isInteger(n) ? BigInt(n).toString() : floStr(n));
/** Float#to_s, for values known to be Floats: 2.0 stays "2.0". */
export function floStr(n: any): string {
  if (typeof n !== "number") return to_s(n);
  if (!Number.isFinite(n)) return Number.isNaN(n) ? "NaN" : n > 0 ? "Infinity" : "-Infinity";
  const a = Math.abs(n);
  if (a !== 0 && (a >= 1e16 || a < 1e-4)) { const [m, x] = n.toExponential().split("e"); return `${m.includes(".") ? m : m + ".0"}e${x[0]}${x.slice(1).padStart(2, "0")}`; }
  return Number.isInteger(n) ? n + ".0" : String(n);
}
export function inspect(x: any): string {
  if (isNil(x)) return "nil";
  if (typeof x === "string") return '"' + x.replace(/[\\"]/g, "\\$&").replace(/#(?=[{$@])/g, "\\#").replace(/\n/g, "\\n").replace(/\t/g, "\\t").replace(/\r/g, "\\r").replace(/[\0-\x1f\x7f]/g, (c) => ({ "\x1b": "\\e", "\x07": "\\a", "\b": "\\b", "\v": "\\v", "\f": "\\f", "\x7f": "\\x7F" })[c] ?? "\\u" + c.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")) + '"';
  if (typeof x === "symbol") return ":" + (/^[A-Za-z_]\w*[?!=]?$/.test(x.description!) ? x.description : inspect(x.description));
  if (Array.isArray(x)) return "[" + x.map(inspect).join(", ") + "]";
  if (x instanceof RHash) return x.empty_q() ? "{}" : "{" + x.entries().map(([k, v]) => (typeof k === "symbol" ? (/^[A-Za-z_]\w*[?!]?$/.test(k.description!) ? k.description : inspect(k.description)) + ": " : inspect(k) + " => ") + inspect(v)).join(", ") + "}";
  if (x instanceof RegExp) return "/" + x.source + "/";
  if (typeof x === "object") return typeof x.inspect === "function" ? x.inspect() : `#<${className(classOf(x))}>`;
  return to_s(x);
}
/** ActiveSupport's as_json: reduce to plain JS data. */
export function as_json(x: any): any {
  if (isNil(x)) return null;
  if (typeof x === "symbol") return x.description;
  if (typeof x === "number") return Number.isFinite(x) ? x : null;
  if (typeof x !== "object") return typeof x === "function" ? to_s(x) : x;
  if (Array.isArray(x)) return x.map(as_json);
  if (x instanceof RHash) return new JsonObject(x.entries().map(([k, v]) => [to_s(k), as_json(v)]));
  if (isPlain(x)) return as_json(kwToHash(x));
  if (typeof x.as_json === "function") return as_json(x.as_json());
  if (typeof x.to_a === "function") return as_json(x.to_a());
  if (typeof x.to_h === "function") return as_json(x.to_h());
  return to_s(x);
}
/** Ordered object: JS objects would move integer-like keys to the front. */
export class JsonObject { e: [string, any][]; constructor(e: [string, any][]) { this.e = e; } }
function dump(x: any): string {
  if (x instanceof JsonObject) return "{" + x.e.map(([k, v]) => dump(k) + ":" + dump(v)).join(",") + "}";
  if (Array.isArray(x)) return "[" + x.map(dump).join(",") + "]";
  // ActiveSupport escapes these for safe embedding in HTML.
  return JSON.stringify(x).replace(/[<>&\u2028\u2029]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
}
export const to_json = (x: any): string => dump(as_json(x));
export function fromJs(x: any): any {
  if (Array.isArray(x)) return x.map(fromJs);
  if (x !== null && typeof x === "object") { const h = new RHash(); for (const k of Object.keys(x)) h.set(k, fromJs(x[k])); return h; }
  return x;
}
export class JSONParserError extends StandardError {}
/** JSON.parse that keeps object key order even for integer-like keys. */
export function parseJson(s: string): any {
  let i = 0;
  const ws = () => { while (i < s.length && " \t\n\r".includes(s[i])) i++; };
  const fail = (): never => { throw exc(JSONParserError, `unexpected token at '${s.slice(i, i + 20)}'`); };
  const val = (): any => {
    ws();
    if (s[i] === "{") { i++; const h = new RHash(); ws(); if (s[i] === "}") { i++; return h; } for (;;) { ws(); if (s[i] !== '"') fail(); const k = str(); ws(); if (s[i++] !== ":") fail(); h.set(k, val()); ws(); if (s[i] === ",") { i++; continue; } if (s[i] === "}") { i++; return h; } fail(); } }
    if (s[i] === "[") { i++; const a: any[] = []; ws(); if (s[i] === "]") { i++; return a; } for (;;) { a.push(val()); ws(); if (s[i] === ",") { i++; continue; } if (s[i] === "]") { i++; return a; } fail(); } }
    if (s[i] === '"') return str();
    const m = /^(?:true|false|null|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(s.slice(i, i + 40));
    if (!m) fail();
    i += m![0].length;
    return JSON.parse(m![0]);
  };
  const str = (): string => { const st = i++; while (s[i] !== '"') { if (i >= s.length) fail(); i += s[i] === "\\" ? 2 : 1; } i++; return JSON.parse(s.slice(st, i)); };
  const v = val(); ws(); if (i < s.length) fail();
  return v;
}
class JSON_ extends Module { static parse = (s: string) => parseJson(s); static generate = to_json; static ParserError = JSONParserError; }
export { JSON_ as JSON };

/** Kernel#format */
export function format(fmt: string, ...args: any[]): string {
  let i = 0;
  const named = args.length === 1 && (isPlain(args[0]) || args[0] instanceof RHash) ? asHash(args[0]) : null;
  return fmt.replace(/%(?:([-+0 #]*)<(\w+)>([-+0 #]*)(\d*)(?:\.(\d+))?([sdifgxXob])|\{(\w+)\}|([-+0 #]*)(\d*)(?:\.(\d+))?([sdifgxXobp%]))/g, (_a, f1, name, f2, w1, p1, c1, brace, f3, w2, p2_, c2) => {
    const c = c1 ?? c2;
    if (c === "%") return "%";
    const get = (n: string) => { if (!named || !named.key_q(Symbol.for(n))) throw exc(KeyError, `key<${n}> not found`); return named.get(Symbol.for(n)); };
    if (brace) return to_s(get(brace));
    const flags = (f1 ?? "") + (f2 ?? "") + (f3 ?? ""), width = Number(w1 || w2 || 0), prec = p1 ?? p2_;
    if (!name && i >= args.length) throw exc(ArgumentError, "too few arguments");
    const v = name ? get(name) : args[i++];
    let s: string;
    if (c === "s") { s = to_s(v); if (prec !== undefined) s = s.slice(0, Number(prec)); }
    else if (c === "p") s = inspect(v);
    else {
      const n = c === "f" || c === "g" ? toFloat(v) : toInt(v);
      s = c === "f" ? n.toFixed(prec === undefined ? 6 : Number(prec)) : c === "x" ? n.toString(16) : c === "X" ? n.toString(16).toUpperCase() : c === "o" ? n.toString(8) : c === "b" ? n.toString(2) : c === "g" ? String(n) : numStr(n);
      if (flags.includes("+") && n >= 0) s = "+" + s;
    }
    return flags.includes("-") ? s.padEnd(width) : flags.includes("0") && c !== "s" ? (s[0] === "-" ? "-" + s.slice(1).padStart(width - 1, "0") : s.padStart(width, "0")) : s.padStart(width);
  });
}
/** Kernel#Integer: strict, unlike to_i. */
export function toInt(v: any): number {
  if (typeof v === "number") { if (!Number.isFinite(v)) throw exc(StandardError, "FloatDomainError"); return Math.trunc(v); }
  if (typeof v === "string" && /^\s*[+-]?\d+(_\d+)*\s*$/.test(v)) return Number(v.replace(/_/g, ""));
  if (typeof v === "string") throw exc(ArgumentError, `invalid value for Integer(): ${inspect(v)}`);
  throw exc(TypeErr, `can't convert ${isNil(v) ? "nil" : className(classOf(v))} into Integer`);
}
export function toFloat(v: any): number {
  if (typeof v === "number") return v;
  if (typeof v === "string" && /^\s*[+-]?\d+(\.\d+)?([eE][+-]?\d+)?\s*$/.test(v)) return Number(v);
  if (typeof v === "string") throw exc(ArgumentError, `invalid value for Float(): ${inspect(v)}`);
  throw exc(TypeErr, `can't convert ${isNil(v) ? "nil" : className(classOf(v))} into Float`);
}
/** Kernel#Array */
export const toArray = (v: any): any[] => (isNil(v) ? [] : Array.isArray(v) ? v : v instanceof RHash || typeof v?.to_a === "function" ? v.to_a() : [v]);

// ---------------------------------------------------------------- operators
const typeErr = (a: any, op: string, b: any) => exc(TypeErr, `${typeof a === "string" ? `no implicit conversion of ${describe(b).replace("an instance of ", "")} into String` : `${describe(b)} can't be coerced (${op})`}`);
export function add(a: any, b: any): any {
  if (typeof a === "number" && typeof b === "number") return a + b;
  if (typeof a === "string") { if (typeof b !== "string") throw typeErr(a, "+", b); return a + b; }
  if (Array.isArray(a)) return [...a, ...toArray(b)];
  if (typeof a === "number") throw typeErr(a, "+", b);
  return call(a, "+", [b]);
}
const arith = (op: string, f: (a: number, b: number) => number) => (a: any, b: any): any => { if (typeof a === "number") { if (typeof b !== "number") throw typeErr(a, op, b); return f(a, b); } return call(a, op, [b]); };
export const sub = arith("-", (a, b) => a - b);
export const mul = arith("*", (a, b) => a * b);
export const pow = arith("**", (a, b) => a ** b);
export const mod = (a: any, b: any): any => (typeof a === "string" ? format(a, ...(Array.isArray(b) ? b : [b])) : arith("%", (x, y) => { if (y === 0) throw exc(ZeroDivisionError, "divided by 0"); return ((x % y) + y) % y; })(a, b));
/** Integer division floors, as in Ruby. */
export const div = arith("/", (a, b) => { if (Number.isInteger(a) && Number.isInteger(b)) { if (b === 0) throw exc(ZeroDivisionError, "divided by 0"); return Math.floor(a / b); } return a / b; });
const rel = (op: string, f: (n: number) => boolean) => (a: any, b: any): boolean => { if (isNil(a)) throw exc(NoMethodError, `undefined method '${op}' for nil`); if (isClass(a)) return ClassM[mangle(op)](a, b); return f(cmp(a, b)); };
export const lt = rel("<", (n) => n < 0), gt = rel(">", (n) => n > 0), lte = rel("<=", (n) => n <= 0), gte = rel(">=", (n) => n >= 0);
export function shl(a: any, b: any): any {
  if (Array.isArray(a)) { a.push(b); return a; }
  if (typeof a === "string") return a + (typeof b === "number" ? String.fromCodePoint(b) : b); // callers assign the result back; see Emitter.assign
  return call(a, "<<", [b]);
}

// ---------------------------------------------------------------- method tables
type Table = Record<string, Fn>;
const blank = (x: any): boolean => isNil(x) || x === false || (typeof x === "string" ? !/\S/u.test(x) : Array.isArray(x) ? x.length === 0 : typeof x === "object" && typeof x.empty_q === "function" ? truthy(x.empty_q()) : false);

export const Kernel: Table = {
  nil_q: isNil, eql: eq, eql_q: eq, neq: (a, b) => !eq(a, b), equal_q: (a, b) => a === b, not_op: (x) => !truthy(x), case_eq: caseEq,
  is_a_q: is_a, kind_of_q: is_a, instance_of_q: (x, c) => classOf(x) === c, class: classOf, inspect, to_s, itself: (x) => x,
  present_q: (x) => !blank(x), blank_q: blank, presence: (x) => (blank(x) ? null : x), in_q: (x, c) => truthy(call(c, "include?", [x])),
  respond_to_q: respond_to, tap: (x, f) => { f(x); return x; }, then: (x, f) => f(x), yield_self: (x, f) => f(x), freeze: (x) => x, frozen_q: () => false,
  send: (x, n, ...a) => { const b = typeof a.at(-1) === "function" ? a.pop() : null; return call(x, nameOf(n), a, b); },
  try: (x, n, ...a) => (isNil(x) ? null : typeof n === "function" ? n(x) : respond_to(x, n) ? call(x, nameOf(n), a) : null),
  instance_variable_get: (x, n) => x["$" + nameOf(n).slice(1)] ?? null, instance_variable_set: (x, n, v) => (x["$" + nameOf(n).slice(1)] = v),
  instance_exec: (x, ...a) => { const f = a.pop(); return instance_exec(x, f, ...a); }, instance_eval: (x, f) => f.call(x, x),
  dup: (x) => { if (x === null || typeof x !== "object") return x; if (Array.isArray(x)) return [...x]; if (x instanceof RHash) return x.dup(); const o = Object.create(Object.getPrototypeOf(x)); return Object.assign(o, x); },
  clone: (x) => Kernel.dup(x), deep_dup: (x) => (Array.isArray(x) ? x.map(Kernel.deep_dup) : x instanceof RHash ? x.from(x.entries().map(([k, v]) => [k, Kernel.deep_dup(v)])) : x === null || typeof x !== "object" ? x : call(x, "dup")),
  to_json, as_json: (x) => x, cmp: cmpOrNil, object_id: (x) => { if (!ids.has(x)) ids.set(x, ids.size * 8 + 8); return ids.get(x); }, hash: (x) => inspect(x), method: (x, n) => (...a: any[]) => call(x, nameOf(n), a),
  to_a_any: (x) => toArray(x), extend: (x, ...m) => { extend(x, ...m); return x; }, with_indifferent_access: (x) => new IndifferentHash().from(x.entries()),
  html_safe: (x) => x, methods: () => [], instance_variables: (x) => Object.keys(x).filter((k) => k.startsWith("$")).map((k) => Symbol.for("@" + k.slice(1))),
  raise: (_x, ...a) => raise(...(a as [any, any])), format: (_x, ...a) => format(...(a as [string])), sprintf: (_x, ...a) => format(...(a as [string])), puts: (_x, ...a) => { const f = flat(a); process.stdout.write(f.length ? f.map((v) => to_s(v).replace(/\n?$/, "\n")).join("") : a.length ? "" : "\n"); return null; }, print: (_x, ...a) => { process.stdout.write(a.map(to_s).join("")); return null; }, p: (_x, ...a) => { process.stdout.write(a.map((v) => inspect(v) + "\n").join("")); return a.length ? (a.length === 1 ? a[0] : a) : null; }, require: () => true, lambda: (_x, f) => f, proc: (_x, f) => f, rand: () => Math.random(),
  Integer: (_x, v) => toInt(v), Float: (_x, v) => toFloat(v), Array: (_x, v) => toArray(v), String: (_x, v) => to_s(v),
};
Kernel.loop = (_x, f) => { try { for (;;) f(); } catch (e) { if (e instanceof StopIteration) return null; throw e; } };
/** A top-level `def`: a method every object has. */
export function defmain(name: string, fn: Fn, kwargs = false, pos?: number) { const w: any = (self: any, ...a: any[]) => fn.apply(self, a); w.__app = true; w.__kw = kwargs; w.__pos = pos ?? fn.length; Kernel[mangle(name)] = w; }
/** `module_function`: instance methods double as singleton methods. */
export function module_function(mod: any, names: string[]) { for (const n of names) mod[n] = mod.prototype[n]; }
export const fwdArgs = (a: any[]): any[] => (typeof a.at(-1) === "function" && !isClass(a.at(-1)) ? a.slice(0, -1) : a);
export const fwdBlock = (a: any[]): any => (typeof a.at(-1) === "function" && !isClass(a.at(-1)) ? a.at(-1) : undefined);
Kernel.public_send = Kernel.send; Kernel.__send__ = Kernel.send;
const ids = new Map<any, number>();
const Nil: Table = { to_a: () => [], to_s: () => "", to_i: () => 0, to_f: () => 0, to_h: () => new RHash(), and_op: () => false, or_op: (_n, b) => truthy(b) };
const Bool: Table = { and_op: (a, b) => a && truthy(b), or_op: (a, b) => a || truthy(b), xor_op: (a, b) => a !== truthy(b) };
const Rx: Table = { match: (r, s) => (isNil(s) ? null : rmatch(s, r)), match_q: (r, s) => !isNil(s) && r.test(nameOf(s)), match_op: (r, s) => Str.match_op(s, r), source: (r) => r.source };
const Sym: Table = { to_sym: (s) => s, to_proc: toProc, length: (s) => s.description.length, size: (s) => s.description.length, id2name: (s) => s.description, name: (s) => s.description };
for (const n of ["upcase", "downcase", "capitalize", "pluralize", "singularize", "camelize", "succ"]) Sym[n] = (s) => Symbol.for(Str[n](s.description));
for (const n of ["start_with_q", "end_with_q", "empty_q", "at"]) Sym[n] = (s, ...a) => Str[n](s.description, ...a);
const ProcM: Table = { call: (f, ...a) => f(...a) ?? null, yield: (f, ...a) => f(...a), at: (f, ...a) => f(...a), arity: (f) => f.length, to_proc: (f) => f, shr: (f, g) => (...a: any[]) => call(g, "call", [f(...a)]), shl: (f, g) => (...a: any[]) => f(call(g, "call", a)), curry: (f) => (a: any) => f(a), parameters: (f) => Array(f.length).fill([Symbol.for("opt")]) };
const ClassM: Table = {
  name: className, to_s: className, inspect: className, superclass: (c) => Object.getPrototypeOf(c), instance_methods: (c) => Object.getOwnPropertyNames(c.prototype).map((s) => Symbol.for(s)),
  class_eval: (c, f) => f.call(c), class_exec: (c, ...a) => { const f = a.pop(); return f.apply(c, a); }, include: (c, ...m) => include(c, ...m), extend: (c, ...m) => extend(c, ...m),
  define_method: (c, n, f) => defmethod(c, nameOf(n), f), instance_method: (c, n) => c.prototype[mangle(nameOf(n))], method_defined_q: (c, n) => mangle(nameOf(n)) in c.prototype,
  ancestors: (c) => { const r = []; for (let k = c; k && k !== Function.prototype; k = Object.getPrototypeOf(k)) r.push(k, ...(modulesOf.get(k) ?? [])); return r; },
  lt: (a, b) => a !== b && (a.prototype instanceof b || ClassM.ancestors(a).includes(b)), lte: (a, b) => a === b || ClassM.lt(a, b), gt: (a, b) => ClassM.lt(b, a), gte: (a, b) => ClassM.lte(b, a), case_eq: (c, x) => is_a(x, c), const_get: (c, n) => c[nameOf(n)] ?? constantize(nameOf(n)),
  alias_method: (c, a, b) => { c.prototype[mangle(nameOf(a))] = c.prototype[mangle(nameOf(b))]; },
};
const nyi = (): any => null;
for (const n of ["private", "public", "protected", "private_class_method", "module_function", "private_constant", "attr_readonly"]) ClassM[n] = nyi;
ClassM.attr_reader = (c, ...n) => attr_reader(c.prototype, ...n); ClassM.attr_writer = (c, ...n) => attr_writer(c.prototype, ...n); ClassM.attr_accessor = (c, ...n) => attr_accessor(c.prototype, ...n);
/** Module#delegate */
export function delegate(klass: any, ...args: any[]) {
  const o = args.pop();
  for (const n of args.map(nameOf)) {
    const pre = o.prefix === true ? nameOf(o.to) + "_" : o.prefix ? nameOf(o.prefix) + "_" : "";
    defOnce(klass.prototype, mangle(pre + n), function (this: any, ...a: any[]) {
      const to = nameOf(o.to) === "class" ? this.constructor : call(this, nameOf(o.to));
      if (isNil(to)) { if (truthy(o.allow_nil)) return null; throw exc(NoMethodError, `${n} delegated to ${nameOf(o.to)}, but ${nameOf(o.to)} is nil`); }
      return call(to, n, a);
    });
  }
}
ClassM.delegate = delegate;

export class MatchData extends RObject {
  m: RegExpExecArray;
  constructor(m: any) { super(); this.m = m; }
  at(k: any) { return (typeof k === "number" ? this.m[k] : this.m.groups?.[nameOf(k)]) ?? null; }
  captures() { return [...this.m].slice(1).map((x) => x ?? null); }
  named_captures() { const h = new RHash(); for (const [k, v] of Object.entries(this.m.groups ?? {})) h.set(k, v ?? null); return h; }
  to_a() { return [...this.m].map((x) => x ?? null); }
  pre_match() { return this.m.input.slice(0, this.m.index); } post_match() { return this.m.input.slice(this.m.index + this.m[0].length); }
  to_s() { return this.m[0]; }
}
let last: MatchData | null = null;
/** Ruby's `$~`; one per process here, one per method frame in Ruby. */
export const lastMatch = () => last;
export const nth = (n: number): any => last?.at(n) ?? null;
const rmatch = (s: any, r: any) => { const m = (r instanceof RegExp ? r : regex(Regexp.escape(r))).exec(nameOf(s)); return (last = m ? new MatchData(m) : null); };
const glob = (r: RegExp) => new RegExp(r.source, r.flags.replace("g", "") + "g");
function gsub(s: string, p: any, r: any, all: boolean): string {
  const rep = typeof r === "function" ? (...m: any[]) => { if (p instanceof RegExp) { const k = m.findIndex((x, i) => i > 0 && typeof x === "number"); last = new MatchData(Object.assign(m.slice(0, k), { index: m[k], input: s, groups: m[k + 2] })); } return to_s(r(m[0])); }
    : r instanceof RHash ? (m: string) => to_s(r.get(m))
    : typeof p === "string" ? () => r
    : (...m: any[]) => { const groups = typeof m.at(-1) === "object" ? m.at(-1) : {}; return r.replace(/\\(\d|k<(\w+)>|\\)/g, (_: string, d: string, k: string) => (d === "\\" ? "\\" : k ? groups[k] ?? "" : m[Number(d)] ?? "")); };
  if (typeof p === "string") return all ? s.replaceAll(p, rep as any) : s.replace(p, rep as any);
  return s.replace(all ? glob(p) : p, rep as any);
}
const chars = (s: string) => [...s];
/** String#succ: the rightmost alphanumeric is incremented, carrying to the left. */
function strSucc(s: string): string {
  if (s === "") return "";
  const c = chars(s);
  let i = c.findLastIndex((x) => /[A-Za-z0-9]/.test(x));
  if (i < 0) { c[c.length - 1] = String.fromCodePoint(c.at(-1)!.codePointAt(0)! + 1); return c.join(""); }
  for (;;) {
    const x = c[i];
    if (x !== "z" && x !== "Z" && x !== "9") { c[i] = String.fromCharCode(x.charCodeAt(0) + 1); return c.join(""); }
    c[i] = x === "9" ? "0" : x === "z" ? "a" : "A";
    const j = c.slice(0, i).findLastIndex((y) => /[A-Za-z0-9]/.test(y));
    if (j < 0) { c.splice(i, 0, x === "9" ? "1" : c[i]); return c.join(""); }
    i = j;
  }
}
export const Str: Table = {
  to_s: (s) => s, to_str: (s) => s, to_sym: (s) => Symbol.for(s), to_i: (s, b = 10) => { const m = (b === 16 ? /^\s*[+-]?[0-9a-f]+/i : /^\s*[+-]?\d+/).exec(s.replace(/(?<=\d)_(?=\d)/g, "")); return m ? parseInt(m[0], b) : 0; }, to_f: (s) => { const m = /^\s*[+-]?\d+(\.\d+)?(e[+-]?\d+)?/i.exec(s); return m ? Number(m[0]) : 0; },
  length: (s) => chars(s).length, size: (s) => chars(s).length, bytesize: (s) => new TextEncoder().encode(s).length, empty_q: (s) => s === "",
  downcase: (s) => s.toLowerCase(), upcase: (s) => s.toUpperCase(), capitalize: (s) => s.charAt(0).toUpperCase() + s.slice(1).toLowerCase(), swapcase: (s) => chars(s).map((c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase())).join(""),
  strip: (s) => s.replace(/^[\s\0]+|[\s\0]+$/g, ""), lstrip: (s) => s.replace(/^\s+/, ""), rstrip: (s) => s.replace(/[\s\0]+$/, ""), chomp: (s, x) => (x ? (s.endsWith(x) ? s.slice(0, -x.length) : s) : s.replace(/\r?\n$|\r$/, "")), chop: (s) => s.slice(0, -1), squish: (s) => s.trim().replace(/\s+/g, " "),
  split: (s, sep: any = null, lim = 0) => { let r: string[]; if (isNil(sep) || sep === " ") r = s.trim() === "" ? [] : s.trim().split(/\s+/); else if (lim > 0) { r = []; let rest = s; while (r.length < lim - 1) { const m = sep instanceof RegExp ? sep.exec(rest) : null, i = m ? m.index : sep instanceof RegExp ? -1 : rest.indexOf(sep); if (i < 0) break; r.push(rest.slice(0, i)); rest = rest.slice(i + (m ? m[0].length : sep.length)); } r.push(rest); return r; } else r = s.split(sep); if (lim === 0) while (r.length && r.at(-1) === "") r.pop(); return r; },
  start_with_q: (s, ...p) => p.some((x) => (x instanceof RegExp ? new RegExp(x.source, x.flags + "y").test(s) : s.startsWith(x))), end_with_q: (s, ...p) => p.some((x) => s.endsWith(x)), include_q: (s, x) => { if (typeof x !== "string") throw typeErr("", "", x); return s.includes(x); },
  gsub: (s, p, r) => gsub(s, p, r, true), sub: (s, p, r) => gsub(s, p, r, false), delete: (s, set) => s.replace(new RegExp("[" + set.replace(/[\]\\]/g, "\\$&") + "]", "g"), ""), tr: (s, a, b) => { const ex = (x: string) => x.replace(/(.)-(.)/g, (_m, p, q) => { let o = ""; for (let c = p.charCodeAt(0); c <= q.charCodeAt(0); c++) o += String.fromCharCode(c); return o; }); const A = ex(a), B = ex(b); return chars(s).map((c) => { const i = A.indexOf(c); return i < 0 ? c : B[Math.min(i, B.length - 1)] ?? ""; }).join(""); },
  match: (s, r) => rmatch(s, r), match_q: (s, r) => (r instanceof RegExp ? r.test(s) : regex(r).test(s)), match_op: (s, r) => { const m = rmatch(s, r); return m ? chars(s.slice(0, m.m.index)).length : null; },
  scan: (s, r, f) => { const out = [...s.matchAll(typeof r === "string" ? new RegExp(Regexp.escape(r), "g") : glob(r))].map((m) => (m.length > 1 ? [...m].slice(1).map((x) => x ?? null) : m[0])); if (f) { out.forEach((x) => yld(f, x)); return s; } return out; },
  at: (s, i, n) => { if (typeof i === "string") return s.includes(i) ? i : null; if (i instanceof RegExp) return rmatch(s, i)?.at(n ?? 0) ?? null; const c = chars(s); if (i instanceof RRange) { const b = i.b ?? 0, e = i.e ?? -1; const st = b < 0 ? c.length + b : b; const en = (e < 0 ? c.length + e : e) + (i.excl && i.e !== null ? 0 : 1); return st > c.length ? null : c.slice(st, en).join(""); } if (n !== undefined) { const st = i < 0 ? c.length + i : i; return st > c.length || st < 0 ? null : c.slice(st, st + n).join(""); } return c.at(i) ?? null; },
  chars, bytes: (s) => [...new TextEncoder().encode(s)], lines: (s) => s.match(/[^\n]*\n|[^\n]+/g) ?? [], reverse: (s) => chars(s).reverse().join(""), index: (s, x) => { const i = s.indexOf(x); return i < 0 ? null : i; }, ord: (s) => s.codePointAt(0), hex: (s) => parseInt(s, 16) || 0,
  plus: add, times_op: (s, n) => s.repeat(n), mod_op: mod, concat: (s, ...a) => s + a.join(""), center: (s, n, p = " ") => { const t = Math.max(0, n - s.length); return p.repeat(Math.floor(t / 2)) + s + p.repeat(Math.ceil(t / 2)); }, ljust: (s, n, p = " ") => s.padEnd(n, p), rjust: (s, n, p = " ") => s.padStart(n, p),
  lt: (a, b) => cmp(a, b) < 0, gt: (a, b) => cmp(a, b) > 0, lte: (a, b) => cmp(a, b) <= 0, gte: (a, b) => cmp(a, b) >= 0,
  unicode_normalize: (s, f: any = Symbol.for("nfc")) => s.normalize(nameOf(f).toUpperCase()), encode: (s) => s, force_encoding: (s) => s, unpack1: () => null, succ: strSucc,
  partition: (s, x) => { const m = x instanceof RegExp ? x.exec(s) : null, i = x instanceof RegExp ? m?.index ?? -1 : s.indexOf(x), l = m ? m[0].length : x.length; return i < 0 ? [s, "", ""] : [s.slice(0, i), s.slice(i, i + l), s.slice(i + l)]; },
  rpartition: (s, x) => { const i = s.lastIndexOf(x); return i < 0 ? ["", "", s] : [s.slice(0, i), x, s.slice(i + x.length)]; }, rindex: (s, x) => { const i = s.lastIndexOf(x); return i < 0 ? null : i; },
  slice: (s, ...a) => Str.at(s, ...a), each_line: (s, f) => { const l = Str.lines(s); if (!f) return l; l.forEach((x: string) => f(x)); return s; }, squeeze: (s) => s.replace(/([\s\S])\1+/gu, "$1"), insert: (s, i, x) => (i < 0 ? s.slice(0, s.length + i + 1) + x + s.slice(s.length + i + 1) : s.slice(0, i) + x + s.slice(i)), clamp: (s, a, b) => (cmp(s, a) < 0 ? a : cmp(s, b) > 0 ? b : s), between_q: (s, a, b) => cmp(s, a) >= 0 && cmp(s, b) <= 0, frozen_q: () => true,
  casecmp_q: (a, b) => a.toLowerCase() === b.toLowerCase(), truncate: (s, n, o: any = {}) => (s.length <= n ? s : s.slice(0, n - (o.omission ?? "...").length) + (o.omission ?? "...")), first: (s, n = 1) => s.slice(0, n), last: (s, n = 1) => s.slice(-n), remove: (s, ...p) => p.reduce((a, x) => gsub(a, x, "", true), s), delete_prefix: (s, p) => (s.startsWith(p) ? s.slice(p.length) : s), delete_suffix: (s, p) => (s.endsWith(p) ? s.slice(0, -p.length) : s),
  pluralize, singularize, underscore, camelize, classify, tableize: (s) => pluralize(underscore(s)), dasherize: (s) => s.replace(/_/g, "-"), demodulize: (s) => s.replace(/^.*::/, ""), humanize: (s) => { const t = s.replace(/_id$/, "").replace(/_/g, " "); return t.charAt(0).toUpperCase() + t.slice(1); }, titleize: (s) => Str.humanize(Str.underscore(s)).replace(/\b[a-z]/g, (c: string) => c.toUpperCase()), parameterize: (s) => s.normalize("NFKD").replace(/[^\w\s-]/g, "").trim().toLowerCase().replace(/[\s-]+/g, "-"), constantize, safe_constantize,
  to_date: (s) => RDate.parse(s), to_time: (s) => Time.parse(s), to_datetime: (s) => Time.parse(s), each_char: (s, f) => { if (!f) return chars(s); chars(s).forEach((c) => f(c)); return s; }, dup: (s) => s, exclude_q: (s, x) => !s.includes(x), count: (s, x) => chars(s).filter((c) => x.includes(c)).length,
};
export const Num: Table = {
  to_i: Math.trunc, to_f: (n) => n, to_int: Math.trunc, to_s: (n, b) => (b ? n.toString(b) : numStr(n)), plus: add, minus: sub, times_op: mul, div_op: div, mod_op: mod, pow_op: pow, neg: (n) => -n, div: (a, b) => Math.floor(a / b), modulo: mod, fdiv: (a, b) => a / b, divmod: (a, b) => [Math.floor(a / b), mod(a, b)],
  lt, gt, lte, gte, zero_q: (n) => n === 0, positive_q: (n) => n > 0, negative_q: (n) => n < 0, nonzero_q: (n) => (n === 0 ? null : n), abs: Math.abs, floor: (n, d = 0) => Math.floor(n * 10 ** d) / 10 ** d, ceil: (n, d = 0) => Math.ceil(n * 10 ** d) / 10 ** d, round: (n, d = 0) => { const f = 10 ** d; return (Math.sign(n) * Math.round(Math.abs(n) * f)) / f; }, truncate: Math.trunc,
  even_q: (n) => n % 2 === 0, odd_q: (n) => n % 2 !== 0, succ: (n) => n + 1, pred: (n) => n - 1, times: (n, f) => { if (!f) return Array.from({ length: n }, (_, i) => i); for (let i = 0; i < n; i++) f(i); return n; }, upto: (a, b, f) => { for (let i = a; i <= b; i++) f(i); return a; }, downto: (a, b, f) => { for (let i = a; i >= b; i--) f(i); return a; }, clamp: (n, a, b) => Math.min(Math.max(n, a), b), between_q: (n, a, b) => n >= a && n <= b, integer_q: Number.isInteger, chr: (n) => String.fromCodePoint(n), and_op: (a, b) => a & b, or_op: (a, b) => a | b, coerce: (a, b) => [b, a],
  second: (n) => n, minute: (n) => n * 60, hour: (n) => n * 3600, day: (n) => n * 86400, week: (n) => n * 604800, month: (n) => n * 2629746, year: (n) => n * 31556952, ago: (n) => Time.now().minus(n), from_now: (n) => Time.now().plus(n),
};
for (const n of ["second", "minute", "hour", "day", "week", "month", "year"]) Num[n + "s"] = Num[n];
const uniq = (a: any[], f?: Fn) => { const h = new RHash(); for (const x of a) { const k = f ? yld(f, x) : x; if (!h.key_q(k)) h.set(k, x); } return h.values(); };
const flat = (a: any[], d = Infinity): any[] => a.flatMap((x) => (Array.isArray(x) && d > 0 ? flat(x, d - 1) : [x]));
const minmax = (s: number) => (a: any[], n?: any, f?: Fn) => { if (typeof n === "function") { f = n; n = undefined; } const r = [...a].sort((x, y) => s * (f ? f(x, y) : cmp(x, y))); return n === undefined ? r[0] ?? null : r.slice(0, n); };
const by = (a: any[], f: Fn) => a.map((x) => [yld(f, x), x] as [any, any]).sort((x, y) => cmp(x[0], y[0])).map((p) => p[1]);
const mutate = (n: string) => (a: any[], ...r: any[]) => { const o = Arr[n](a, ...r); const changed = o.length !== a.length || o.some((x: any, i: number) => x !== a[i]); a.splice(0, a.length, ...o); return changed || n === "map" || n === "sort" || n === "sort_by" || n === "reverse" ? a : null; };
export const Arr: Table = {
  to_a: (a) => a, to_ary: (a) => a, entries: (a) => [...a], length: (a) => a.length, size: (a) => a.length, empty_q: (a) => a.length === 0, dup: (a) => [...a], records: (a) => a,
  each: (a, f) => { if (!f) return a; for (let i = 0; i < a.length; i++) yld(f, a[i]); return a; }, find_each: (a, f) => Arr.each(a, f), each_with_index: (a, f) => { if (!f) return a.map((x: any, i: number) => [x, i]); a.forEach((x: any, i: number) => f(x, i)); return a; }, each_with_object: (a, m, f) => { for (const x of a) f(x, m); return m; }, each_index: (a, f) => { a.forEach((_: any, i: number) => f(i)); return a; }, reverse_each: (a, f) => { [...a].reverse().forEach((x) => yld(f, x)); return a; }, each_slice: (a, n, f) => { const r = []; for (let i = 0; i < a.length; i += n) r.push(a.slice(i, i + n)); if (f) { r.forEach((x) => f(x)); return a; } return r; }, each_cons: (a, n, f) => { const r = []; for (let i = 0; i + n <= a.length; i++) r.push(a.slice(i, i + n)); if (f) { r.forEach((x) => yld(f, x)); return a; } return r; },
  map: (a, f) => (f ? a.map((x: any) => yld(f, x) ?? null) : a), flat_map: (a, f) => flat(a.map((x: any) => yld(f, x)), 1), filter_map: (a, f) => a.map((x: any) => yld(f, x)).filter(truthy), with_index: (a, o, f) => (typeof o === "function" ? a.map((x: any, i: number) => o(x, i)) : a.map((x: any, i: number) => f(x, i + o))),
  select: (a, f) => a.filter((x: any) => yldt(f, x)), reject: (a, f) => a.filter((x: any) => !yldt(f, x)), find: (a, f) => a.find((x: any) => yldt(f, x)) ?? null, find_index: (a, f) => { const i = a.findIndex((x: any) => (typeof f === "function" ? yldt(f, x) : eq(x, f))); return i < 0 ? null : i; }, partition: (a, f) => [Arr.select(a, f), Arr.reject(a, f)], grep: (a, p) => a.filter((x: any) => caseEq(p, x)),
  any_q: (a, f) => (f === undefined ? a.some(truthy) : a.some((x: any) => (typeof f === "function" && !isClass(f) ? yldt(f, x) : caseEq(f, x)))), all_q: (a, f) => (f === undefined ? a.every(truthy) : a.every((x: any) => (typeof f === "function" && !isClass(f) ? yldt(f, x) : caseEq(f, x)))), none_q: (a, f) => !Arr.any_q(a, f), one_q: (a, f) => a.filter((x: any) => (f ? yldt(f, x) : truthy(x))).length === 1,
  include_q: (a, v) => a.some((x: any) => eq(x, v)), exclude_q: (a, v) => !Arr.include_q(a, v), count: (a, f) => (f === undefined ? a.length : a.filter((x: any) => (typeof f === "function" ? yldt(f, x) : eq(x, f))).length),
  first: (a, n) => (n === undefined ? a[0] ?? null : a.slice(0, n)), last: (a, n) => (n === undefined ? a.at(-1) ?? null : n === 0 ? [] : a.slice(-n)), second: (a) => a[1] ?? null, take: (a, n) => a.slice(0, n), drop: (a, n) => a.slice(n), take_while: (a, f) => { const i = a.findIndex((x: any) => !yldt(f, x)); return i < 0 ? [...a] : a.slice(0, i); }, drop_while: (a, f) => { const i = a.findIndex((x: any) => !yldt(f, x)); return i < 0 ? [] : a.slice(i); },
  at: (a, i, n) => { if (i instanceof RRange) { const b = i.b ?? 0, e = i.e ?? -1; const st = b < 0 ? a.length + b : b; return st > a.length ? null : a.slice(st, (e < 0 ? a.length + e : e) + (i.excl && i.e !== null ? 0 : 1)); } if (n !== undefined) return a.slice(i < 0 ? a.length + i : i, (i < 0 ? a.length + i : i) + n); return a.at(i) ?? null; }, slice: (a, ...r) => Arr.at(a, ...r), dig: (a, i, ...r) => { const v = a.at(i); return r.length && !isNil(v) ? call(v, "dig", r) : v ?? null; }, fetch: (a, i, d) => { if (i < a.length && i >= -a.length) return a.at(i); if (d === undefined) throw exc(IndexError, `index ${i} outside of array bounds: ${-a.length}...${a.length}`); return typeof d === "function" ? d(i) : d; }, values_at: (a, ...i) => i.map((x) => a.at(x) ?? null), set_at: (a, i, v) => setIdx(a, i, v),
  shl: (a, x) => { a.push(x); return a; }, push: (a, ...x) => { a.push(...x); return a; }, append: (a, ...x) => { a.push(...x); return a; }, pop: (a) => a.pop() ?? null, shift: (a, n) => (n === undefined ? a.shift() ?? null : a.splice(0, n)), unshift: (a, ...x) => { a.unshift(...x); return a; }, prepend: (a, ...x) => { a.unshift(...x); return a; }, insert: (a, i, ...x) => { a.splice(i, 0, ...x); return a; }, concat: (a, ...b) => { for (const x of b) a.push(...x); return a; }, clear: (a) => { a.length = 0; return a; }, replace: (a, b) => { a.splice(0, a.length, ...b); return a; }, delete: (a, v) => { const had = Arr.include_q(a, v); mutate("reject")(a, (x: any) => eq(x, v)); return had ? v : null; }, delete_at: (a, i) => a.splice(i, 1)[0] ?? null, delete_if: (a, f) => { mutate("reject")(a, f); return a; },
  plus: (a, b) => [...a, ...toArray(b)], minus: (a, b) => { const s = RSet.new(b); return a.filter((x: any) => !s.include_q(x)); }, and_op: (a, b) => { const s = RSet.new(b); return uniq(a).filter((x) => s.include_q(x)); }, or_op: (a, b) => uniq([...a, ...toArray(b)]), times_op: (a, n) => (typeof n === "string" ? Arr.join(a, n) : Array.from({ length: n }, () => a).flat()),
  join: (a, s = "") => flat(a).map(to_s).join(s ?? ""), reverse: (a) => [...a].reverse(), rotate: (a, n = 1) => [...a.slice(n), ...a.slice(0, n)], compact: (a) => a.filter((x: any) => !isNil(x)), compact_blank: (a) => a.filter((x: any) => !blank(x)), flatten: (a, d) => flat(a, d), uniq, sort: (a, f) => [...a].sort(f ? (x, y) => f(x, y) : cmp), sort_by: by, min: minmax(1), max: minmax(-1), min_by: (a, f) => by(a, f)[0] ?? null, max_by: (a, f) => { let r: any = null, k: any; for (const x of a) { const v = yld(f, x); if (k === undefined || cmp(v, k) > 0) { k = v; r = x; } } return r; }, minmax: (a) => [minmax(1)(a), minmax(-1)(a)],
  sum: (a, i, f) => { if (typeof i === "function") { f = i; i = 0; } return a.reduce((s: any, x: any) => add(s, f ? yld(f, x) : x), i ?? 0); }, inject: (a, ...r) => { const f = r.at(-1); const op = typeof f === "symbol" ? (x: any, y: any) => call(x, f.description!, [y]) : f; let s = r.length > 1 ? r[0] : a[0]; for (const x of r.length > 1 ? a : a.slice(1)) s = op(s, x); return s ?? null; },
  group_by: (a, f) => { const h = new RHash(); for (const x of a) { const k = yld(f, x); if (h.key_q(k)) h.get(k).push(x); else h.set(k, [x]); } return h; }, index_by: (a, f) => { const h = new RHash(); for (const x of a) h.set(yld(f, x), x); return h; }, index_with: (a, f) => { const h = new RHash(); for (const x of a) h.set(x, typeof f === "function" ? f(x) : f); return h; }, tally: (a) => { const h = new RHash(); for (const x of a) h.set(x, (h.get(x) ?? 0) + 1); return h; }, chunk_while: (a, f) => { const r: any[] = []; a.forEach((x: any, i: number) => (i && truthy(f(a[i - 1], x)) ? r.at(-1).push(x) : r.push([x]))); return r; },
  to_h: (a, f) => { const h = new RHash(); for (const x of a) { const e = f ? yld(f, x) : x; h.set(e[0], e[1]); } return h; }, to_set: (a) => RSet.new(a), zip: (a, ...b) => a.map((x: any, i: number) => [x, ...b.map((y) => y[i] ?? null)]), product: (a, b) => a.flatMap((x: any) => b.map((y: any) => [x, y])), transpose: (a) => (a[0] ?? []).map((_: any, i: number) => a.map((r: any) => r[i])), combination: (a, n) => { const go = (s: number, k: number): any[] => (k === 0 ? [[]] : a.slice(s).flatMap((x: any, i: number) => go(s + i + 1, k - 1).map((r) => [x, ...r]))); return go(0, n); }, sample: (a) => a[Math.floor(Math.random() * a.length)] ?? null, shuffle: (a) => [...a].sort(() => Math.random() - 0.5), extract_options_bang: (a) => (a.at(-1) instanceof RHash ? a.pop() : new RHash()), many_q: (a) => a.length > 1, pluck: (a, ...k) => a.map((x: any) => (k.length === 1 ? idx(x, k[0]) : k.map((y) => idx(x, y)))), cycle: (a) => a, to_sentence: (a) => (a.length < 2 ? to_s(a[0]) : a.length === 2 ? `${to_s(a[0])} and ${to_s(a[1])}` : a.slice(0, -1).map(to_s).join(", ") + ", and " + to_s(a.at(-1))), lazy: (a) => a,
};
Arr.cycle = (a, n, f) => { if (typeof n === "function") { f = n; n = null; } if (f) { for (let i = 0; n === null || i < n; i++) a.forEach((x: any) => yld(f, x)); return null; } return new Cycle(a, n ?? Infinity); };
class Cycle extends RObject {
  a: any[]; n: number;
  constructor(a: any[] = [], n = 0) { super(); this.a = a; this.n = n; }
  first(k?: number) { return k === undefined ? this.a[0] ?? null : Array.from({ length: Math.min(k, this.a.length * this.n) }, (_, i) => this.a[i % this.a.length]); }
  take(k: number) { return this.first(k); }
}
Object.assign(Arr, { collect: Arr.map, filter: Arr.select, detect: Arr.find, index: Arr.find_index, reduce: Arr.inject, member_q: Arr.include_q, collect_concat: Arr.flat_map, union: Arr.or_op, difference: Arr.minus, intersection: Arr.and_op, append: Arr.push });
for (const n of ["map", "select", "reject", "filter", "uniq", "compact", "flatten", "sort", "sort_by", "reverse"]) Arr[n + "_bang"] = mutate(n);

for (const n of Object.keys(Arr)) if (!NOT_ENUM.has(n) && !n.endsWith("_bang")) (Enumerable.prototype as any)[n] = function (this: any, ...a: any[]) { return Arr[n](collectEach(this), ...a); };

// ---------------------------------------------------------------- Sorbet
/** A Sorbet type used as a value, i.e. in `const :x, T.nilable(String)`. */
export class TType extends RObject {
  name: string; test: (x: any) => boolean; args: any[]; nil: boolean;
  constructor(name = "", test: (x: any) => boolean = () => true, args: any[] = [], nil = false) { super(); this.name = name; this.test = test; this.args = args; this.nil = nil; }
  to_s() { return this.name; } inspect() { return this.name; }
  case_eq(x: any) { return this.test(x); }
}
const typeName = (t: any): string => (t instanceof TType ? t.name : to_s(t));
const valid = (t: any, x: any): boolean => (t instanceof TType ? t.test(x) : t === Float_ ? typeof x === "number" : // JS cannot tell 200.0 from 200
   typeof t === "function" ? is_a(x, t) : true);
const generic = (name: string, test: (x: any, a: any[]) => boolean) => ({ at: (...a: any[]) => new TType(`${name}[${a.map(typeName).join(", ")}]`, (x) => test(x, a), a) });
export const T = {
  Sig: class Sig extends Module {}, Helpers: class Helpers extends Module {}, Generic: class Generic extends Module {},
  Array: generic("T::Array", (x, a) => Array.isArray(x) && x.every((v) => valid(a[0], v))), Hash: generic("T::Hash", (x, a) => x instanceof RHash && x.entries().every(([k, v]) => valid(a[0], k) && valid(a[1], v))), Set: generic("T::Set", (x) => x instanceof RSet), Enumerable: generic("T::Enumerable", (x) => typeof x === "object"), Range: generic("T::Range", (x) => x instanceof RRange), Class: generic("T::Class", (x) => isClass(x)),
  nilable: (t: any) => new TType(`T.nilable(${typeName(t)})`, (x) => isNil(x) || valid(t, x), [t], true), untyped: () => new TType("T.untyped", () => true, [], true), anything: () => new TType("T.anything", () => true, [], true), noreturn: () => new TType("T.noreturn", () => false),
  any: (...ts: any[]) => new TType(`T.any(${ts.map(typeName).join(", ")})`, (x) => ts.some((t) => valid(t, x)), ts, ts.some((t) => t === NilClass)), all: (...ts: any[]) => new TType(`T.all(${ts.map(typeName).join(", ")})`, (x) => ts.every((t) => valid(t, x)), ts),
  class_of: (c: any) => new TType(`T.class_of(${typeName(c)})`, (x) => isClass(x) && (x === c || x.prototype instanceof c)), type_alias: (f: Fn) => f(), type_member: () => T.untyped(), type_template: () => T.untyped(), self_type: () => T.untyped(), attached_class: () => T.untyped(),
  proc: () => { const t: any = new TType("T.proc", (x) => typeof x === "function"); t.params = t.returns = t.void = t.bind = () => t; return t; },
  must: (x: any) => { if (isNil(x)) throw exc(TypeErr, "Passed `nil` into T.must"); return x; },
  let: (x: any) => x, cast: (x: any) => x, unsafe: (x: any) => x, bind: (x: any) => x, assert_type_bang: (x: any) => x, reveal_type: (x: any) => x,
  absurd: (x: any) => { throw exc(TypeErr, `Control flow reached T.absurd. Got value: ${inspect(x)}`); },
  // `T.untyped`, `T.nilable(X)` and friends only appear as values inside `const`/`prop`; they carry no runtime meaning here.
  Struct: class TStruct extends RObject {
    static inherited(k: any) { k.$props = new Map(Object.getPrototypeOf(k).$props ?? []); }
    static const(n: any, t: any, o: any = {}) { TStructProp(this, n, t, o, false); }
    static prop(n: any, t: any, o: any = {}) { TStructProp(this, n, t, o, true); }
    /** Like sorbet-runtime: unknown keys are ignored, nested structs and enums are revived. */
    static from_hash(h: any): any {
      const kw: any = {};
      for (const [n, o] of (this as any).$props) if (h.key_q(o.name ?? n)) kw[n] = revive(o.type, h.get(o.name ?? n));
      const o = (this as any).allocate(); T.Struct.prototype.initialize.call(o, kw); return o;
    }
    initialize(kw: any = {}) {
      const props: Map<string, any> = (this.constructor as any).$props;
      for (const k of Object.keys(kw)) if (!props.has(k)) throw exc(ArgumentError, `${className(this.constructor)}: Unrecognized properties: ${k}`);
      for (const [n, o] of props) {
        if (!(n in kw) && !("default" in o) && !("factory" in o) && !(o.type instanceof TType && o.type.nil)) throw exc(ArgumentError, `Missing required prop \`${n}\` for class \`${className(this.constructor)}\``);
        const v = n in kw ? kw[n] : "factory" in o ? o.factory() : Kernel.dup(o.default ?? null);
        propCheck(this, n, o, v);
        (this as any)["$" + n] = v;
      }
    }
    with(kw: any = {}) { const o: any = {}; for (const n of (this.constructor as any).$props.keys()) o[n] = (this as any)["$" + n]; return (this.constructor as any).new({ ...o, ...kw }); }
    inspect() { const ps = [...(this.constructor as any).$props.keys()].sort(); return `<${className(this.constructor)}${ps.map((n) => ` ${n}=${inspect((this as any)["$" + n])}`).join("")}>`; }
    serialize() { const go = (v: any): any => (v instanceof T.Enum || v instanceof T.Struct ? v.serialize() : Array.isArray(v) ? v.map(go) : v instanceof RHash ? v.from(v.entries().map(([k, x]) => [go(k), go(x)])) : v), h = new RHash(); for (const [n, o] of (this.constructor as any).$props) { const v = (this as any)["$" + n]; if (!isNil(v)) h.set(o.name ?? n, go(v)); } return h; }
  },
  Enum: class TEnum extends RObject {
    $value: any = null; declare $const: any;
    initialize(v: any = null) { this.$value = v; }
    static enums(f: Fn) { f.call(this); (this as any).$values = Object.values(Object.getOwnPropertyDescriptors(this)).map((d) => d.value).filter((v) => v instanceof this); for (const [k, d] of Object.entries(Object.getOwnPropertyDescriptors(this))) if (d.value instanceof this) { d.value.$const = k; d.value.$value ??= k.toLowerCase(); } }
    static values() { return (this as any).$values; }
    static try_deserialize(v: any) { return (this as any).$values.find((e: any) => eq(e.$value, v)) ?? null; }
    static deserialize(v: any) { const e = (this as any).try_deserialize(v); if (!e) throw exc(KeyError, `Enum ${className(this)} key not found: ${inspect(v)}`); return e; }
    serialize() { return this.$value; } to_s() { return `#<${className(this.constructor)}::${(this as any).$const}>`; } as_json() { return this.$value; } inspect() { return this.to_s(); } cmp(o: any) { return o?.constructor === this.constructor ? cmpOrNil(this.$value, o.$value) : null; }
    static has_serialized_q(v: any) { return !isNil((this as any).try_deserialize(v)); }
  },
};
const TStructProp = (k: any, n: any, type: any, o: any, w: boolean) => {
  const f = { ...o, type }; n = nameOf(n);
  k.$props.set(n, f); attr_reader(k.prototype, n);
  if (w) defOnce(k.prototype, "set_" + n, function (this: any, v: any) { propCheck(this, n, f, v); return (this["$" + n] = v); });
};
const propCheck = (s: any, n: string, o: any, v: any) => { if (!valid(o.type, v)) throw exc(TypeErr, `Parameter '${n}': Can't set ${className(s.constructor)}.${n} to ${inspect(v)} (instance of ${className(classOf(v))}) - need a ${typeName(o.type)}`); };
const revive = (t: any, v: any): any => {
  if (isNil(v)) return v;
  if (typeof t === "function") return t.prototype instanceof T.Struct ? (v instanceof RHash ? t.from_hash(v) : v) : t.prototype instanceof T.Enum ? t.deserialize(v) : v;
  if (t instanceof TType) { if (t.name.startsWith("T.nilable")) return revive(t.args[0], v); if (Array.isArray(v) && t.name.startsWith("T::Array")) return v.map((x) => revive(t.args[0], x)); if (v instanceof RHash && t.name.startsWith("T::Hash")) return v.from(v.entries().map(([k, x]) => [revive(t.args[0], k), revive(t.args[1], x)])); }
  return v;
};
/** `Spades = new` inside `enums do`: a constant assigned from a block. */
export const constSet = (k: any, n: string, v: any): any => (k[n] = v);
(T as any).Boolean = new TType("T::Boolean", (x) => typeof x === "boolean"); (T as any).Sig.WithoutRuntime = T.Sig;
register("T::Struct", T.Struct); register("T::Enum", T.Enum);
export const ActiveSupport = { Concern: class Concern extends Module {}, HashWithIndifferentAccess: IndifferentHash };
/** `included do ... end` in a concern. */
export const included = (mod: any, fn: Fn) => { mod.$included = fn; };
export const ENV = { fetch: (k: string, d?: any) => process.env[k] ?? (d === undefined ? raise(KeyError, `key not found: "${k}"`) : typeof d === "function" ? d(k) : d), at: (k: string) => process.env[k] ?? null, key_q: (k: string) => k in process.env };

// ---------------------------------------------------------------- parameter plumbing for emitted methods
/** Default of a required keyword argument. */
export const missing = (name: string): never => { throw exc(ArgumentError, `missing keyword: :${name}`); };
/** For `def m(*args, k: 1, &blk)`: JS rest parameters must come last, so these peel the tail off. */
export const takeBlock = (rest: any[]): any => (typeof rest.at(-1) === "function" && !isClass(rest.at(-1)) ? rest.pop() : null);
export const takeKw = (rest: any[]): any => (isPlain(rest.at(-1)) ? rest.pop() : (rest.length && rest.at(-1) === undefined && rest.pop(), {})); // undefined marks "no keywords given"
export const kwLast = (rest: any[]): void => { if (isPlain(rest.at(-1))) rest.push(kwToHash(rest.pop())); };
/** Right-hand side of `a, b = value`: missing elements are nil. */
export const masgn = (v: any, n: number): any[] => { const a = toArray(v); return Array.from({ length: n }, (_, i) => a[i] ?? null); };
/** `self` at the top level of a file. */
export const main: any = new RObject();
