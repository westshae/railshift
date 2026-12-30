// Port of Graphiti 1.13: scoping, sideloading, serialization, links, and writes
// of a resource's own attributes and belongs_to links (not nested sideposting). Method names follow the gem so app overrides keep working.
import * as c from "./core.ts";
import { RObject, RHash, call, eq, exc, isNil, isPlain, mangle, nameOf, register, truthy, className, constantize, safe_constantize, instance_exec, pluralize, singularize, underscore, asHash, hash, to_s, StandardError, IndifferentHash } from "./core.ts";
import { Relation, Base, setTarget, connection, lit, Rollback, type Reflection } from "./active_record.ts";

type Fn = (...a: any[]) => any;
const S = (s: string) => Symbol.for(s);

// ---------------------------------------------------------------- errors
class GraphitiError extends StandardError {}
const err = (name: string, status: number) => { const k = class extends GraphitiError { static status = status; }; register("Graphiti::Errors::" + name, k); return k; };
export const Errors = {
  Base: GraphitiError, RecordNotFound: err("RecordNotFound", 404), AttributeError: err("AttributeError", 400), InvalidAttributeAccess: err("InvalidAttributeAccess", 400), UnknownAttribute: err("UnknownAttribute", 400),
  InvalidInclude: err("InvalidInclude", 400), UnsupportedOperator: err("UnsupportedOperator", 400), UnsupportedPageSize: err("UnsupportedPageSize", 400), UnsupportedPagination: err("UnsupportedPagination", 400), UnsupportedSort: err("UnsupportedSort", 400),
  SingularFilter: err("SingularFilter", 400), InvalidFilterValue: err("InvalidFilterValue", 400), RequiredFilter: err("RequiredFilter", 400), TypecastFailed: err("TypecastFailed", 400), InvalidJSONArray: err("InvalidJSONArray", 400), InvalidEndpoint: err("InvalidEndpoint", 400), UndefinedIDLookup: err("UndefinedIDLookup", 400),
  InvalidRequest: err("InvalidRequest", 400), ConflictRequest: err("ConflictRequest", 409),
  SideloadConfig: err("SideloadConfig", 500), ModelNotFound: err("ModelNotFound", 500), StatNotFound: err("StatNotFound", 400),
};
for (const k of [Errors.InvalidRequest, Errors.ConflictRequest]) k.prototype.message = function (this: any) { return `There were one or more errors with your request: ${this.$message.map(([a, , m]: string[]) => `${a} ${m}`).join("; ")}`; };
Object.setPrototypeOf(Errors.ConflictRequest, Errors.InvalidRequest); Object.setPrototypeOf(Errors.ConflictRequest.prototype, Errors.InvalidRequest.prototype);
Errors.RecordNotFound.prototype.message = function (this: any) { return this.$message ?? "Specified Record Not Found"; };

// ---------------------------------------------------------------- types
const strictArray = (of?: Fn) => (v: any) => { if (!Array.isArray(v)) throw exc(c.TypeError, `${c.inspect(v)} is not an Array`); return of ? v.map((x) => (isNil(x) && of !== to_s ? x : of(x))) : v; };
const bool = (v: any) => { const s = to_s(v).toLowerCase(); if (["true", "t", "1", "on", "yes", "y"].includes(s)) return true; if (["false", "f", "0", "off", "no", "n"].includes(s)) return false; throw exc(c.TypeError, `${c.inspect(v)} cannot be coerced to bool`); };
const date = (v: any) => (v instanceof c.Time ? v.to_date() : v instanceof c.Date ? v : c.Date.parse(v));
const time = (v: any) => (v instanceof c.Time ? v : v instanceof c.Date ? v.to_time() : c.Time.parse(v));
const strictHash = (v: any) => { if (v instanceof RHash) return v; throw exc(c.TypeError, `${c.inspect(v)} is not a Hash`); };
interface GType { canonical: string; params: Fn; read: Fn; write: Fn }
const ty = (canonical: string, params: Fn, read = params, write = read): GType => ({ canonical, params, read, write });
const TYPES: Record<string, GType> = {
  integer_id: ty("integer", c.toInt, to_s, c.toInt), uuid: ty("uuid", to_s), string: ty("string", to_s), string_enum: ty("enum", to_s), integer_enum: ty("enum", c.toInt), integer: ty("integer", c.toInt), float: ty("float", c.toFloat), big_decimal: ty("big_decimal", c.toFloat),
  boolean: ty("boolean", bool), date: ty("date", date), datetime: ty("datetime", time, (v) => time(v).datetime_iso8601(), time), hash: ty("hash", (v) => (typeof v === "string" ? c.parseJson(v) : strictHash(v)), strictHash), array: ty("array", strictArray()),
};
for (const [n, t] of Object.entries(TYPES)) if (!["boolean", "hash", "array"].includes(n)) TYPES["array_of_" + pluralize(n)] = { canonical: t.canonical, params: (v) => strictArray(t.params)(typeof v === "string" ? [v] : v), read: strictArray(t.read), write: strictArray(t.write) };
const typeOf = (n: any): GType => TYPES[nameOf(n)] ?? c.raise(StandardError, `Graphiti: unknown type ${nameOf(n)}`);
export const Types = { at: (n: any) => typeOf(n) };

const EQ = ["eq", "not_eq"], CMP = [...EQ, "gt", "gte", "lt", "lte"], STR = [...EQ, "eql", "not_eql", "prefix", "not_prefix", "suffix", "not_suffix", "match", "not_match"];
const OPERATORS: Record<string, string[]> = { string: STR, uuid: EQ, enum: ["eq", "not_eq", "eql", "not_eql"], integer_id: CMP, integer: CMP, float: CMP, big_decimal: CMP, date: CMP, datetime: CMP, boolean: ["eq"], hash: ["eq"], array: ["eq"] };

// ---------------------------------------------------------------- adapter
export class ActiveRecordAdapter extends RObject {
  resource: any;
  constructor(r: any = null) { super(); this.resource = r; }
  private column(scope: Relation, a: string) { return `"${scope.table()}"."${a}"`; }
  private any(parts: string[], not: boolean, scope: Relation) { const s = `(${parts.join(" OR ")})`; return scope.whereRaw(not ? `NOT ${s}` : s); }
  filter(scope: Relation, a: string, type: string, op: string, v: any[]): Relation {
    const not = op.startsWith("not_"), base = not ? op.slice(4) : op, h = hash([S(a), v]);
    const col = this.column(scope, a);
    if (type === "string" && base === "eq") {
      if (v.every((x) => c.Kernel.blank_q(x))) return this.filter(scope, a, type, not ? "not_eql" : "eql", []);
      return this.any(v.map((x) => `LOWER(${col}) = ${lit(to_s(x).toLowerCase())}`), not, scope);
    }
    if (base === "eql") { const hh = hash([S(a), v.length ? v : null]); return not ? scope.where().not(hh) : scope.where(hh); }
    if (["prefix", "suffix", "match"].includes(base)) {
      const like = (x: any) => { const e = to_s(x).toLowerCase().replace(/[\\%_]/g, "\\$&"); return base === "prefix" ? `${e}%` : base === "suffix" ? `%${e}` : `%${e}%`; };
      return this.any(v.map((x) => `LOWER(${col}) LIKE ${lit(like(x))}`), not, scope);
    }
    if (type === "datetime" && base === "eq") { const r = hash([S(a), v.map((t: any) => (isNil(t) ? t : new c.Range(t, new c.Time(t.ms + 999, 999))))]); return not ? scope.where().not(r) : scope.where(r); }
    if (type === "datetime" && base === "lte") v = v.map((t: any) => new c.Time(t.ms + 999, 999));
    const sym = { gt: ">", gte: ">=", lt: "<", lte: "<=" }[base];
    if (sym) return this.any(v.map((x) => `${col} ${sym} ${lit(x)}`), false, scope);
    return not ? scope.where().not(h) : scope.where(h);
  }
  base_scope(model: any) { return model.all(); }
  order(s: Relation, a: any, d: any) { return s.order(hash([a, d])); }
  paginate(s: Relation, page: number, per: number, offset: number | null) { return s.limit(per).offset((page - 1) * per + (offset ?? 0)); }
  count(s: Relation, a: any) { return nameOf(a) === "total" ? s.distinct().count(S("all")) : s.distinct().count(a); }
  resolve(s: any) { return s.to_a(); }
  destroy(m: any) { m.destroy(); return m; }
}

// ---------------------------------------------------------------- request context
export const context: { object: any; namespace: symbol | null } = { object: null, namespace: null };
export function with_context(object: any, namespace: any, f: Fn) { const p = { ...context }; context.object = object; context.namespace = namespace; try { return f(); } finally { Object.assign(context, p); } }
export const config = { pagination_links: false, links_on_demand: false, raise_on_missing_sideload: true, cache_rendering: false };
class ConfigDsl extends RObject {
  method_missing(n: symbol, v: any) { const k = n.description!; if (!k.endsWith("=")) return (config as any)[k] ?? null; if (!(k.slice(0, -1) in config)) throw exc(c.NotImplementedError, `Graphiti.config.${k}`); return ((config as any)[k.slice(0, -1)] = v); }
}
const dsl = new Proxy(new ConfigDsl(), { get: (t, k) => (typeof k === "string" && k.startsWith("set_") ? (v: any) => t.method_missing(S(k.slice(4) + "="), v) : Reflect.get(t, k)) });

// ---------------------------------------------------------------- sideloads
type Kind = "has_many" | "belongs_to" | "has_one" | "many_to_many";
export class Sideload extends RObject {
  name_: string; kind: Kind; opts: any; parent_class: any; procs: Record<string, Fn> = {}; private rc: any;
  constructor(name = "", kind: Kind = "has_many", opts: any = {}, parent: any = null) { super(); this.name_ = name; this.kind = kind; this.opts = opts; this.parent_class = parent; }
  // DSL available inside the relationship block
  link(f: Fn) { this.procs.link = f; } scope(f: Fn) { this.procs.scope = f; } params(f: Fn) { this.procs.params = f; } assign(f: Fn) { this.procs.assign = f; } assign_each(f: Fn) { this.procs.assign_each = f; } pre_load(f: Fn) { this.procs.pre_load = f; }
  name() { return S(this.name_); }
  type() { return S(this.kind); }
  resource_class(): any {
    if (this.rc) return this.rc;
    const r = this.opts.resource;
    if (r) return (this.rc = typeof r === "string" ? constantize(r) : r);
    const cls = c.classify(this.name_) + "Resource";
    return (this.rc = safe_constantize(cls) ?? c.raise(Errors.SideloadConfig, `${className(this.parent_class)}: could not find resource ${cls} for relationship ${this.name_}`));
  }
  association_name() { return nameOf(this.opts.as ?? this.name_); }
  primary_key() { return nameOf(this.opts.primary_key ?? "id"); }
  private reflection(): Reflection { return this.parent_class.model().reflect(this.association_name()); }
  private through_reflection(): Reflection { const r = this.reflection(); return r.through() ?? c.raise(Errors.SideloadConfig, `${className(this.parent_class)}.${this.name_}: many_to_many needs a has_many :through association on ${className(this.parent_class.model())}`); }
  foreign_key(): any {
    const fk = this.opts.foreign_key;
    if (fk) return isPlain(fk) || fk instanceof RHash ? asHash(fk) : nameOf(fk);
    if (this.kind === "many_to_many") { const t = this.through_reflection(); return hash([t.name(), S([t.foreign_key()].flat()[0])]); }
    if (this.kind === "belongs_to") {
      const r = this.parent_class.model().reflections_map().get(this.association_name());
      if (r?.macro === "belongs_to" && r.opts.foreign_key) return [r.foreign_key()].flat()[0];
      return underscore(className(this.resource_class().model()).replace(/^.*::/, "")) + "_id";
    }
    const r = this.parent_class.model().reflections_map().get(this.association_name());
    if (r && !r.opts.through && r.opts.foreign_key) return [r.foreign_key()].flat()[0];
    return underscore(className(this.parent_class.model()).replace(/^.*::/, "")) + "_id";
  }
  through(): string { return nameOf(this.foreign_key().keys()[0]); }
  true_foreign_key(): string { return nameOf(this.foreign_key().values()[0]); }
  inverse_filter(): string {
    if (this.opts.inverse_filter) return nameOf(this.opts.inverse_filter);
    if (this.kind !== "many_to_many") return this.foreign_key();
    const inv = this.through_reflection().klass().reflections_map().get(singularize(this.name_))?.opts.inverse_of;
    return inv ? singularize(nameOf(inv)) + "_id" : this.true_foreign_key();
  }
  readable() { return this.opts.readable !== false; }
  linked() { return !!this.procs.link || (truthy(isNil(this.opts.link) ? this.parent_class.autolink() : this.opts.link) && !isNil(this.resource_class().endpoint())); }
  private parentIds(ps: any[]) { return c.Arr.uniq(ps.map((p) => call(p, this.kind === "belongs_to" ? this.foreign_key() : this.primary_key())).filter((v: any) => !isNil(v))); }
  /** Href of the `related` link, or null when a belongs_to key is empty. */
  link_for(model: any): string | null {
    if (this.kind === "belongs_to" && isNil(call(model, this.foreign_key()))) return null;
    if (this.procs.link) return to_s(this.procs.link(model));
    const url = to_s(this.resource_class().endpoint().get(c.sym.url));
    if (this.kind === "belongs_to") return `${url}/${to_s(call(model, this.foreign_key()))}`;
    const params = hash([c.sym.filter, hash([S(this.inverse_filter()), this.parentIds([model]).map(to_s).join(",")])]);
    this.procs.params?.(params, [model], context.object);
    return `${url}?${decodeURIComponent(to_query(params))}`;
  }
  /** Many-to-many relationships add an `<inverse>_id` filter on the other resource. */
  apply_inverse_filter() {
    if (this.kind !== "many_to_many") return;
    const target = this.resource_class(), inv = this.inverse_filter();
    if (target.$cfg.filters.has(inv)) return;
    const self = this;
    target.filter(S(inv), this.parent_class.$cfg.attributes.get("id").type, function (this: any) {
      this.eq((scope: Relation, value: any) => self.belongs_to_many_filter(scope, value));
    });
  }
  belongs_to_many_filter(scope: Relation, value: any) {
    // The filter lives on the target resource, whose model must reach the join table too.
    const table = this.through_reflection().klass().table_name(), through = this.through();
    const name = this.resource_class().model().reflections_map().has(through) ? through : [...this.resource_class().model().reflections_map().values()].find((r: any) => !r.opts.through && r.klass().table_name() === table)?.$name ?? through;
    return scope.includes(S(name)).where(hash([S(table), hash([S(this.true_foreign_key()), value])]));
  }
  load(parents: any[], query: Query) {
    if (!parents.length) return;
    let children: any[];
    if (this.procs.scope) children = new Scope(instance_exec(this, this.procs.scope, this.parentIds(parents), parents), new (this.resource_class())(), query, { default_paginate: false, parents: parents.length }).resolve();
    else {
      const ids = this.parentIds(parents);
      if (!ids.length) { this.fire_assign(parents, []); return; }
      const key = this.kind === "belongs_to" ? this.primary_key() : this.kind === "many_to_many" ? this.true_foreign_key() : this.foreign_key();
      const q = query.withFilter(key, ids.map(to_s).join(","));
      this.procs.params?.(q.hash_params, parents, context.object);
      const res = this.resource_class().allocate();
      children = new Scope(res.base_scope(), res, q, { default_paginate: false, parents: parents.length }).resolve((r) => this.fire_assign(parents, r));
      return;
    }
    this.fire_assign(parents, children);
  }
  private fire_assign(parents: any[], children: any[]) {
    if (this.procs.assign) { instance_exec(this, this.procs.assign, parents, children); return; }
    const pk = this.primary_key();
    const byKey = new Map<string, any[]>();
    if (this.kind !== "many_to_many" && !this.procs.assign_each) for (const ch of children) { const k = to_s(call(ch, this.kind === "belongs_to" ? pk : this.foreign_key())); (byKey.get(k) ?? byKey.set(k, []).get(k)!).push(ch); }
    for (const p of parents) {
      let rel: any;
      if (this.procs.assign_each) rel = instance_exec(this, this.procs.assign_each, p, children);
      else if (this.kind === "many_to_many") { const fk = this.true_foreign_key(), t = this.through(); rel = children.filter((ch) => c.toArray(call(ch, respondThrough(ch, t))).some((x: any) => eq(call(x, fk), call(p, pk)))); }
      else rel = byKey.get(to_s(call(p, this.kind === "belongs_to" ? this.foreign_key() : pk))) ?? [];
      const many = this.kind === "has_many" || this.kind === "many_to_many";
      const v = many ? c.toArray(rel) : Array.isArray(rel) ? rel[0] ?? null : rel;
      const r = p instanceof Base ? p.klass().reflections_map().get(this.association_name()) : null;
      if (r) setTarget(p, r, v); else p["$sl_" + this.association_name()] = v;
    }
  }
  records(model: any): any { const n = this.association_name(); return "$sl_" + n in model ? model["$sl_" + n] : call(model, n); }
}
const respondThrough = (ch: any, t: string) => (c.respond_to(ch, t) ? t : c.raise(Errors.SideloadConfig, `${className(ch.constructor)} does not respond to ${t}`));

/** Hash#to_query: keys sorted, nested keys bracketed. */
export function to_query(h: any, ns = ""): string {
  const enc = (s: string) => encodeURIComponent(s).replace(/%20/g, "+").replace(/[!'()]/g, (x) => "%" + x.charCodeAt(0).toString(16).toUpperCase());
  const parts: string[] = [];
  for (const [k, v] of asHash(h).entries()) {
    const key = ns ? `${ns}[${nameOf(k)}]` : nameOf(k);
    if (v instanceof RHash) { if (!v.empty_q()) parts.push(to_query(v, key)); }
    else if (Array.isArray(v)) parts.push(v.length ? v.map((x) => `${enc(key + "[]")}=${enc(to_s(x))}`).join("&") : `${enc(key + "[]")}=`);
    else parts.push(`${enc(key)}=${enc(to_s(v))}`);
  }
  return parts.sort().join("&");
}

// ---------------------------------------------------------------- query
export class Query {
  resource: any; params: RHash; path: string[]; include: Map<string, any>; extra: [string, any][] = []; action: string;
  constructor(resource: any, params: RHash, path: string[] = [], include?: Map<string, any>, action = "all") {
    this.resource = resource; this.params = params; this.path = path; this.action = action;
    this.include = include ?? parseInclude(params.get(c.sym.include));
  }
  get hash_params() { return this.params; }
  withFilter(k: string, v: any) { const q = new Query(this.resource, this.params, this.path, this.include, this.action); q.extra = [...this.extra, [k, v]]; return q; }
  private nested(name: string): string | null { // "printings.id" -> "id" when it addresses this sideload
    const p = name.split(".");
    if (this.path.length === 0) return p.length === 1 ? name : null;
    return p.length > 1 && p.slice(0, -1).join(".") === this.path.join(".") ? p.at(-1)! : null;
  }
  filters(): [string, any][] {
    const out: [string, any][] = [];
    for (const [k0, v] of asHash(this.params.get(c.sym.filter)).entries()) {
      const k = nameOf(k0);
      if (this.path.length && v instanceof RHash && (k === this.path.at(-1) || k === nameOf(this.resource.type()))) { for (const [a, b] of v.entries()) out.push([nameOf(a), b]); continue; }
      const n = this.nested(k);
      if (n !== null && (this.path.length || !this.isAssociation(k))) out.push([n, v]);
    }
    return [...out, ...this.extra];
  }
  /** `filter[printings][id]` belongs to the sideload unless an attribute has that name. */
  private isAssociation(k: string) { return !this.resource.$cfg.attributes.has(k) && !this.resource.$cfg.filters.has(k) && [...this.include.keys()].includes(k); }
  sorts(): [string, string][] {
    const s = this.params.get(c.sym.sort);
    if (isNil(s)) return [];
    return to_s(s).split(",").flatMap((x) => { const d = x.startsWith("-"), n = this.nested(x.replace(/^-/, "")); return n === null ? [] : [[n, d ? "desc" : "asc"] as [string, string]]; });
  }
  page(): RHash {
    const h = new RHash();
    for (const [k, v] of asHash(this.params.get(c.sym.page)).entries()) {
      if (this.path.length && v instanceof RHash && nameOf(k) === this.path.at(-1)) { for (const [a, b] of v.entries()) h.set(S(nameOf(a)), c.Kernel.Integer(null, to_s(b))); continue; }
      const n = this.nested(nameOf(k));
      if (n && ["number", "size", "offset"].includes(n)) h.set(S(n), c.Str.to_i(to_s(v)));
      else if (n === "after" || n === "before") throw exc(c.NotImplementedError, "Graphiti cursor pagination");
    }
    return h;
  }
  fields(kind = "fields"): Map<string, string[]> { return new Map(asHash(this.params.get(S(kind))).entries().map(([k, v]) => [nameOf(k), Array.isArray(v) ? v.map(nameOf) : to_s(v).split(",")])); }
  stats(): Map<string, string[]> { return new Map(this.path.length ? [] : asHash(this.params.get(c.sym.stats)).entries().map(([k, v]) => [nameOf(k), (Array.isArray(v) ? v.flat() : to_s(v).split(",")).map(nameOf)])); }
  sideloads(): [Sideload, Query][] {
    return [...this.include].flatMap(([k, sub]) => {
      const sl = this.resource.$cfg.sideloads.get(k);
      if (!sl) { if (config.raise_on_missing_sideload) throw exc(Errors.InvalidInclude, `${className(this.resource)}: The requested included relationship "${k}" is not supported.`); return []; }
      return sl.readable() ? [[sl, new Query(sl.resource_class(), this.params, [...this.path, k], sub)] as [Sideload, Query]] : [];
    });
  }
}
function parseInclude(v: any): Map<string, any> {
  const root = new Map<string, any>();
  const add = (m: Map<string, any>, x: any) => {
    if (isNil(x)) return;
    if (Array.isArray(x)) return x.forEach((y) => add(m, y));
    if (x instanceof RHash) return x.entries().forEach(([k, y]) => { const s = m.get(nameOf(k)) ?? new Map(); m.set(nameOf(k), s); add(s, y); });
    for (const p of nameOf(x).split(",").filter(Boolean)) { let cur = m; for (const seg of p.trim().split(".")) { if (!cur.has(seg)) cur.set(seg, new Map()); cur = cur.get(seg); } }
  };
  add(root, v);
  return root;
}

// ---------------------------------------------------------------- scope
class Scope {
  unpaginated: any; object: any; resource: any; query: Query; opts: any;
  constructor(object: any, resource: any, query: Query, opts: any = {}) {
    this.resource = resource; this.query = query; this.opts = opts;
    object = this.filter(object);
    object = this.sort(object);
    this.unpaginated = object;
    this.object = this.paginate(object);
  }
  private filter(scope: any) {
    const r = this.resource, cfg = r.constructor.$cfg, given = this.query.filters().map(([n, v]: [string, any]): [string, any] => [cfg.aliases.get(n) ?? n, v]);
    r.constructor.apply_inverse_filters();
    for (const [n, f] of cfg.filters) if (truthy(f.required) && !given.some((g) => g[0] === n) && !this.opts.bypass_required) throw exc(Errors.RequiredFilter, `${className(r.constructor)}: The required filter "${n}" was not provided`);
    for (const [n, f] of cfg.default_filters) if (!given.some((g) => g[0] === n)) scope = instance_exec(r, f, scope, context.object);
    for (const [name, raw] of given) {
      r.constructor.check_attr(name, "filterable");
      const f = cfg.filters.get(name), t = typeOf(f.type);
      const ops: [string, any][] = raw instanceof RHash && !raw.empty_q() && t.canonical !== "hash" ? raw.entries().map(([o, v]) => [nameOf(o), v]) : [["eq", raw]];
      for (let [op, v] of ops) {
        op = op.replace("!", "not_");
        if (!f.operators.has(op)) throw exc(Errors.UnsupportedOperator, `${className(r.constructor)}: Tried to filter on "${name}" using operator "${op}", but the supported operators are [${[...f.operators.keys()].map((x: string) => ":" + x).join(", ")}].`);
        if (typeof v === "string" && t.canonical !== "hash") v = parseFilterString(v, t, f.single);
        if (truthy(f.deny_empty) && c.Kernel.blank_q(v)) throw exc(Errors.InvalidFilterValue, `${className(r.constructor)}: tried to filter on "${name}", but passed an empty value`);
        if (truthy(f.allow_nil)) v = Array.isArray(v) ? v.map((x) => (x === "null" ? null : x)) : v === "null" ? null : v;
        if (truthy(f.single) && Array.isArray(v)) throw exc(Errors.SingularFilter, `${className(r.constructor)}: passed multiple values to filter "${name}", which was marked single: true.`);
        const arr = nameOf(f.type).startsWith("array");
        const castOne = (x: any) => { try { return isNil(x) && truthy(f.allow_nil) ? null : t.params(x); } catch (e: any) { throw exc(Errors.TypecastFailed, `${className(r.constructor)}: Failed typecasting :${name}! Given ${c.inspect(x)} but the following error was raised: ${c.caught(e).message()}`); } };
        let vals: any = arr ? castOne(v) : (isNil(v) || v instanceof RHash ? [v] : c.toArray(v)).map(castOne);
        for (const x of vals) if ((f.allow && !c.Arr.include_q(c.toArray(f.allow), x)) || (f.deny && c.Arr.include_q(c.toArray(f.deny), x))) throw exc(Errors.InvalidFilterValue, `${className(r.constructor)}: tried to filter on "${name}", but passed invalid value ${c.inspect(x)}.`);
        if (truthy(f.single)) vals = vals[0];
        const custom = f.operators.get(op);
        scope = custom ? instance_exec(r, wrap3(custom), scope, vals, context.object) : r.adapter().filter(scope, name, t.canonical, op, vals);
      }
    }
    return scope;
  }
  private sort(scope: any) {
    const r = this.resource, given = this.query.sorts();
    const sorts = given.length ? given : c.toArray(r.default_sort()).flatMap((h: any) => asHash(h).entries().map(([k, d]: any) => [nameOf(k), nameOf(d)]));
    for (const [n, d] of sorts) {
      r.constructor.check_attr(n, "sortable");
      const s = r.constructor.$cfg.sorts.get(n);
      if (s?.only && nameOf(s.only) !== d) throw exc(Errors.UnsupportedSort, `${className(r.constructor)}: tried to sort on attribute :${n}, but passed :${d} when only :${nameOf(s.only)} is supported.`);
      scope = s?.proc ? instance_exec(r, wrap3(s.proc), scope, S(d)) : r.adapter().order(scope, S(n), S(d));
    }
    return scope;
  }
  private paginate(scope: any) {
    const p = this.query.page(), r = this.resource, requested = !p.empty_q();
    const size = p.get(c.sym.size) ?? r.default_page_size() ?? 20;
    if (size > r.max_page_size()) throw exc(Errors.UnsupportedPageSize, `Requested page size ${size} is greater than max supported size ${r.max_page_size()}`);
    if (requested && (this.opts.parents ?? 0) > 1) throw exc(Errors.UnsupportedPagination, "It looks like you are requesting pagination of a sideload, but there are > 1 parents.");
    if (this.opts.default_paginate === false && !requested) return scope;
    const custom = r.constructor.$cfg.pagination;
    const n = p.get(c.sym.number) ?? 1, off = p.get(c.sym.offset);
    return custom ? instance_exec(r, custom, scope, n, size, context.object, off) : r.adapter().paginate(scope, n, size, off);
  }
  resolve(after?: (r: any[]) => void): any[] {
    if (this.query.page().get(c.sym.size) === 0) return [];
    const rows = this.resource.resolve(this.object);
    after?.(rows);
    if (rows.length) for (const [sl, q] of this.query.sideloads()) sl.load(rows, q);
    return rows;
  }
}
// User blocks commonly omit the trailing context argument.
const wrap3 = (f: Fn): Fn => function (this: any, a: any, b: any, ctx: any) { return f.call(this, a, b, ctx); };
function parseFilterString(v: string, t: GType, single: boolean): any {
  const json = v.match(/\[.*?\]/g);
  if (json && ["string", "array"].includes(t.canonical)) { try { const p = json.map((j) => c.parseJson(j)); return p.length === 1 ? p[0] : p; } catch { if (t.canonical === "array") throw exc(Errors.InvalidJSONArray, `passed filter with value ${c.inspect(v)}, and failed attempting to parse as JSON array.`); return v; } }
  const quoted = [...v.matchAll(/\{\{(.*?)\}\}/g)].map((m) => m[1]);
  const rest = v.replace(/\{\{.*?\}\}/g, "");
  const out = [...(truthy(single) ? [rest] : rest.split(",")), ...quoted].filter((x) => x.length);
  return out.length === 1 ? out[0] : out;
}

// ---------------------------------------------------------------- serializer context
/** `self` inside `attribute :x do ... end`: @object plus access to the resource's own methods. */
export class SerializerContext<M = any, R = any> extends RObject {
  $object: M; $resource: R; $proxy: any;
  constructor(o: any = null, r: any = null, p: any = null) { super(); this.$object = o; this.$resource = r; this.$proxy = p; }
  object() { return this.$object; }
  method_missing(n: symbol, ...a: any[]) { return call(this.$resource, n.description!, a); }
  respond_to_missing_q(n: any) { return c.respond_to(this.$resource, n); }
}

// ---------------------------------------------------------------- resource
interface Cfg { attributes: Map<string, any>; extra_attributes: Map<string, any>; filters: Map<string, any>; default_filters: Map<string, Fn>; sorts: Map<string, any>; sideloads: Map<string, Sideload>; stats: Map<string, any>; links: Map<string, Fn>; pagination: Fn | null; callbacks: Hook[]; aliases: Map<string, string> }
interface Hook { kind: string; when: string; fn: any; only: string[] }
const emptyCfg = (): Cfg => ({ attributes: new Map(), extra_attributes: new Map(), filters: new Map(), default_filters: new Map(), sorts: new Map(), sideloads: new Map(), stats: new Map(), links: new Map(), pagination: null, callbacks: [], aliases: new Map() });
const FLAGS = ["readable", "writable", "sortable", "filterable", "schema"];
class FilterDsl extends RObject {
  ops: Map<string, Fn | null>;
  constructor(ops: any = new Map()) { super(); this.ops = ops; }
  private def(n: string, f: Fn) { this.ops.set(n, f); }
  eql(f: any): any { this.def("eql", f); }
  not_eql(f: Fn) { this.def("not_eql", f); }
  method_missing(n: symbol, f: Fn): any { this.def(n.description!, f); return null; }
}
for (const n of ["eq", "not_eq", "gt", "gte", "lt", "lte", "prefix", "not_prefix", "suffix", "not_suffix", "match", "not_match"]) (FilterDsl.prototype as any)[n] = function (this: any, f: Fn) { this.def(n, f); };

export interface Resource { endpoint(): RHash; default_page_size(): any; max_page_size(): any; default_sort(): any }
export class Resource extends RObject {
  declare static adapter: () => any; declare static set_adapter: (v: any) => any;
  declare static base_url: () => any; declare static set_base_url: (v: any) => any;
  declare static endpoint_namespace: () => any; declare static set_endpoint_namespace: (v: any) => any;
  declare static autolink: () => any; declare static set_autolink: (v: any) => any;
  declare static validate_endpoints: () => any; declare static set_validate_endpoints: (v: any) => any;
  declare static default_page_size: () => any; declare static set_default_page_size: (v: any) => any;
  declare static default_sort: () => any; declare static set_default_sort: (v: any) => any;
  declare static max_page_size: () => any; declare static set_max_page_size: (v: any) => any;
  declare static attributes_readable_by_default: () => any; declare static set_attributes_readable_by_default: (v: any) => any;
  declare static attributes_writable_by_default: () => any; declare static set_attributes_writable_by_default: (v: any) => any;
  declare static attributes_sortable_by_default: () => any; declare static set_attributes_sortable_by_default: (v: any) => any;
  declare static attributes_filterable_by_default: () => any; declare static set_attributes_filterable_by_default: (v: any) => any;
  declare static attributes_schema_by_default: () => any; declare static set_attributes_schema_by_default: (v: any) => any;
  declare static before_attributes: Fn; declare static after_attributes: Fn; declare static around_attributes: Fn; declare static before_save: Fn; declare static after_save: Fn; declare static around_save: Fn;
  declare static before_destroy: Fn; declare static after_destroy: Fn; declare static around_destroy: Fn; declare static around_persistence: Fn;
  static $cfg: Cfg = emptyCfg();
  static inherited(this: any, k: any) {
    const p = this.$cfg;
    k.$cfg = { attributes: new Map(p.attributes), extra_attributes: new Map(p.extra_attributes), filters: new Map([...p.filters].map(([n, f]: any) => [n, { ...f, operators: new Map(f.operators) }])), default_filters: new Map(p.default_filters), sorts: new Map(p.sorts), sideloads: new Map(p.sideloads), stats: new Map(p.stats), links: new Map(p.links), pagination: p.pagination, callbacks: [...p.callbacks], aliases: new Map(p.aliases) };
    k.$pending = [...(this.$pending ?? [])];
    if (!k.$cfg.attributes.has("id")) k.attribute(c.sym.id, c.sym.integer_id);
  }
  static $abstract = false;
  static set_abstract_class(this: any, v: any) { Object.defineProperty(this, "$abstract", { value: v, writable: true, configurable: true }); }
  static abstract_class_q(this: any) { return Object.hasOwn(this, "$abstract") && this.$abstract; }
  static model(this: any) { return this.$model ?? safe_constantize(className(this).replace(/Resource$/, "")) ?? c.raise(Errors.ModelNotFound, `could not find a model for ${className(this)}`); }
  static set_model(this: any, m: any) { this.$model = m; }
  static type(this: any) { return Object.hasOwn(this, "$type") ? this.$type : S(pluralize(underscore(className(this).replace(/^.*::/, "").replace(/Resource$/, "")))); }
  static set_type(this: any, t: any) { this.$type = S(nameOf(t)); }

  static attribute(this: any, name: any, type: any, ...rest: any[]) { this.add_attr("attributes", name, type, rest); }
  static extra_attribute(this: any, name: any, type: any, ...rest: any[]) { this.add_attr("extra_attributes", name, type, rest); }
  private static add_attr(this: any, kind: "attributes" | "extra_attributes", name: any, type: any, rest: any[]) {
    const n = nameOf(name), proc = typeof rest.at(-1) === "function" ? rest.pop() : null, o = { ...(rest[0] ?? {}) };
    typeOf(type);
    if (o.only) for (const f of FLAGS) o[f] = [o.only].flat().map(nameOf).includes(f);
    if (o.except) for (const f of FLAGS) o[f] = ![o.except].flat().map(nameOf).includes(f);
    const a: any = { type: nameOf(type), proc };
    for (const f of FLAGS) a[f] = o[f] ?? (kind === "extra_attributes" && f !== "readable" ? false : this[`attributes_${f}_by_default`]?.() ?? true);
    this.$cfg[kind].set(n, a);
    if (kind !== "attributes") return;
    // Redeclaring an attribute (every resource inherits an integer `id`) replaces its filter.
    if (truthy(a.filterable)) this.filter(S(n), { allow: o.allow }); else this.$cfg.filters.delete(n);
    this.$cfg.sorts.delete(n);
  }
  static filter(this: any, name: any, ...rest: any[]) {
    const n = nameOf(name), blk = typeof rest.at(-1) === "function" ? rest.pop() : null, o = isPlain(rest.at(-1)) ? rest.pop() : {}, type = rest[0] ? nameOf(rest[0]) : null;
    let att = this.$cfg.attributes.get(n);
    if (!att) { if (!type) throw exc(Errors.AttributeError, `${className(this)}: filter ${n} needs a type`); this.$cfg.attributes.set(n, (att = { type, proc: null, readable: false, writable: false, sortable: false, schema: true, filterable: true })); }
    else if (!truthy(att.filterable)) att.filterable = true;
    const t = type ?? att.type;
    let names = nameOf(t).startsWith("array") ? ["eq"] : OPERATORS[t] ?? OPERATORS[typeOf(t).canonical];
    if (o.only) names = [o.only].flat().map(nameOf);
    if (o.except) names = names.filter((x) => ![o.except].flat().map(nameOf).includes(x));
    const ops = new Map<string, Fn | null>(names.map((x): [string, Fn | null] => [x, null]));
    if (blk) { const custom = new Map<string, Fn>(); instance_exec(new FilterDsl(custom), blk); if (!type) for (const [k, f] of custom) ops.set(k, f); else { for (const [k, f] of custom) ops.set(k, f); } }
    const canon = typeOf(att.type).canonical;
    if (o.dependent) throw exc(c.NotImplementedError, `${className(this)}: filter dependent:`);
    if (canon === "enum" && c.Kernel.blank_q(o.allow ?? null)) throw exc(Errors.AttributeError, `${className(this)}: filter ${n} of type ${att.type} needs a list of permitted values (allow:)`);
    for (const al of [o.aliases ?? []].flat()) this.$cfg.aliases.set(nameOf(al), n);
    this.$cfg.filters.set(n, { type: t, operators: ops, single: o.single ?? canon === "boolean", required: o.required ?? (typeof att.filterable === "symbol" && att.filterable === c.sym.required), allow: o.allow, deny: o.deny ?? o.reject, allow_nil: o.allow_nil ?? this.filters_accept_nil_by_default() ?? false, deny_empty: o.deny_empty ?? this.filters_deny_empty_by_default() ?? false });
  }
  static default_filter(this: any, name: any, f: Fn) { this.$cfg.default_filters.set(nameOf(name), f); }
  static sort(this: any, name: any, ...rest: any[]) { const proc = typeof rest.at(-1) === "function" ? rest.pop() : null; const o = isPlain(rest.at(-1)) ? rest.pop() : {}; const n = nameOf(name); if (!this.$cfg.attributes.has(n)) this.$cfg.attributes.set(n, { type: nameOf(rest[0]), proc: null, readable: false, writable: false, sortable: true, filterable: false, schema: true }); else this.$cfg.attributes.set(n, { ...this.$cfg.attributes.get(n), sortable: true }); this.$cfg.sorts.set(n, { proc, only: o.only }); }
  static paginate(this: any, f: Fn) { this.$cfg.pagination = f; }
  static stat(this: any, name: any, f?: Fn) { const stats = this.$cfg.stats; if (isPlain(name)) return; const m = new Map<string, Fn>(); f?.call(new Proxy(new RObject(), { get: (_t, k) => (k === "method_missing" ? undefined : (g: Fn) => m.set(String(k), g)) })); stats.set(nameOf(name), m); }
  static link(this: any, name: any, f: Fn) { this.$cfg.links.set(nameOf(name), f); }
  static hook(this: any, kind: string, when: string, a: any[], only = ["create", "update"]) {
    const o = isPlain(a.at(-1)) ? a.pop() : isPlain(a[0]) ? a.shift() : {};
    this.$cfg.callbacks.push({ kind, when, fn: a[0], only: o.only ? [o.only].flat().map(nameOf) : only });
  }
  /** Finds nothing yet: `save` on the returned proxy creates the record. */
  static build(this: any, params: any = {}, base: any = null) { const p = indiff(params); this.validate_request(p); const r = this.allocate(); r.initialize(); return new ResourceProxy(r, base ?? r.base_scope(), new Query(this, sym_keys(p)), { single: true, raise_on_missing: true, payload: sym_keys(p) }); }
  static cache_resource(_o?: any) {} // render caching is transparent to callers

  private static sideload_macro(this: any, kind: Kind, name: any, rest: any[]) {
    const blk = typeof rest.at(-1) === "function" ? rest.pop() : null;
    const o = { ...(rest[0] ?? {}) };
    delete o.through; // accepted and ignored by the gem as well
    const sl = new Sideload(nameOf(name), kind, o, this);
    if (blk) instance_exec(sl, blk);
    this.$cfg.sideloads.set(sl.name_, sl);
    // The gem registers inverse filters at class-load time through autoload; here
    // every class must exist first, so it happens on first use.
    if (kind === "many_to_many") pendingInverse.push(sl);
  }
  static has_many(this: any, n: any, ...r: any[]) { this.sideload_macro("has_many", n, r); }
  static belongs_to(this: any, n: any, ...r: any[]) { this.sideload_macro("belongs_to", n, r); }
  static has_one(this: any, n: any, ...r: any[]) { this.sideload_macro("has_one", n, r); }
  static many_to_many(this: any, n: any, ...r: any[]) { this.sideload_macro("many_to_many", n, r); }
  static apply_inverse_filters() { while (pendingInverse.length) pendingInverse.shift()!.apply_inverse_filter(); }
  static sideload(this: any, n: any) { return this.$cfg.sideloads.get(nameOf(n)) ?? null; }

  static primary_endpoint(this: any, path: any, actions: any[] = ["index", "show", "create", "update", "destroy"].map(S)) { this.$endpoint = this.build_endpoint(nameOf(path), actions); }
  static secondary_endpoint(this: any, path: any, actions: any[] = ["index", "show", "create", "update", "destroy"].map(S)) { this.$secondary = [...(this.$secondary ?? []), this.build_endpoint(nameOf(path), actions)]; }
  private static build_endpoint(this: any, path: string, actions: any[]) { const full = to_s(this.endpoint_namespace()) + path; return hash([c.sym.path, S(path)], [c.sym.full_path, S(full)], [c.sym.url, S(to_s(this.base_url()) + full)], [c.sym.actions, actions]); }
  static endpoint(this: any): RHash { return Object.hasOwn(this, "$endpoint") ? this.$endpoint : this.build_endpoint("/" + underscore(pluralize(className(this).replace("Resource", ""))), ["index", "show", "create", "update", "destroy"].map(S)); }
  static set_endpoint(this: any, e: any) { this.$endpoint = e; }
  static allow_request_q(this: any, path: string, params: RHash, action: string) {
    path = path.split(".")[0];
    const id = params.get(c.sym.id) ?? (params.get(c.sym.data) instanceof RHash ? params.get(c.sym.data).get(c.sym.id) : null);
    if (["update", "show", "destroy"].includes(action) && !isNil(id)) { const p = path.split("/"); if (decodeURIComponent(p.at(-1)!) === to_s(id)) p.pop(); path = p.join("/"); }
    return [this.endpoint(), ...(this.$secondary ?? [])].some((e: RHash) => nameOf(e.get(c.sym.full_path)) === path && e.get(c.sym.actions).some((a: any) => nameOf(a) === action));
  }
  static check_attr(this: any, name: string, flag: string) {
    const a = this.$cfg.attributes.get(name) ?? (flag === "readable" ? this.$cfg.extra_attributes.get(name) : undefined);
    if (!a) throw exc(Errors.UnknownAttribute, `${className(this)}: Tried to ${flag.replace(/able$/, "").replace("writ", "write").replace("sort", "sort on").replace("filter", "filter on")} attribute :${name}, but could not find an attribute with that name.`);
    if (!truthy(a[flag])) throw exc(Errors.InvalidAttributeAccess, `${className(this)}: Tried to ${flag.replace(/able$/, "")} on attribute :${name}, but the attribute was marked :${flag} => false.`);
    if (typeof a[flag] === "symbol" && a[flag] !== c.sym.required && !truthy(call(this.allocate(), nameOf(a[flag])))) throw exc(Errors.InvalidAttributeAccess, `${className(this)}: attribute :${name} is guarded by :${nameOf(a[flag])}`);
    return a;
  }

  private static validate_request(this: any, params: RHash) {
    const cx = context.object;
    if (!cx || typeof cx.request !== "function" || this.validate_endpoints() === false) return;
    const path = cx.request().path();
    if (!this.allow_request_q(path, params, nameOf(context.namespace))) throw exc(Errors.InvalidEndpoint, `${className(this)} cannot be called directly from endpoint ${path}#${nameOf(context.namespace)}!`);
  }
  static all(this: any, params: any = {}, base: any = null) { const p = indiff(params); this.validate_request(p); return this._all(p, base); }
  static _all(this: any, p: any, base: any = null) { const r = this.allocate(); r.initialize(); return new ResourceProxy(r, base ?? r.base_scope(), new Query(this, sym_keys(indiff(p))), {}); }
  static find(this: any, params: any = {}, base: any = null) { const p = indiff(params); this.validate_request(p); return this._find(p, base); }
  static _find(this: any, params: any, base: any = null) {
    const p = sym_keys(indiff(params)), data = p.get(c.sym.data);
    for (const h of [data, p]) if (h instanceof RHash && h.key_q(c.sym.id) && isNil(h.get(c.sym.id))) throw exc(Errors.UndefinedIDLookup, `${className(this)}: tried to resolve with id: nil`);
    const own = p.delete(c.sym.id), id = (data instanceof RHash ? data.get(c.sym.id) : null) ?? own;
    const f = asHash(p.get(c.sym.filter)).dup();
    if (!isNil(id)) f.set(c.sym.id, id);
    p.set(c.sym.filter, f);
    const r = this.allocate(); r.initialize();
    return new ResourceProxy(r, base ?? r.base_scope(), new Query(this, p, [], undefined, "find"), { single: true, raise_on_missing: true, bypass_required: true, payload: p });
  }

  // ---- instance
  adapter(): any { return ((this as any).$adapter ??= new ((this.constructor as any).adapter() ?? ActiveRecordAdapter)(this)); }
  base_scope(): any { return this.adapter().base_scope((this.constructor as any).model()); }
  resolve(scope: any): any[] { return this.adapter().resolve(scope instanceof Relation ? scope : typeof scope?.all === "function" ? scope.all() : scope); }
  context() { return context.object; }
  current_user(): any { return call(context.object, "current_user"); }
  model() { return (this.constructor as any).model(); }
  // Overridable persistence, as in Graphiti::Resource::Persistence. `meta` is passed only to methods that accept it.
  create(attrs: any, meta: any = null): any {
    return this.fire("persistence", "create", [attrs, meta], (a) => {
      const m = this.fire("attributes", "create", [a, meta], (p) => { const x = this.withMeta("build", [this.model(), meta]); this.withMeta("assign_attributes", [x, p, meta]); return x; });
      return this.fire("save", "create", [m, meta], (x) => this.withMeta("save", [x, meta]));
    });
  }
  update(attrs: any, meta: any = null): any {
    const id = attrs.get(c.sym.id), rest = attrs.except(c.sym.id);
    return this.fire("persistence", "update", [rest, meta], (a) => {
      const m = this.fire("attributes", "update", [a, meta], (p) => { const x = (this.constructor as any)._find(hash([c.sym.id, id])).data(); this.withMeta("assign_attributes", [x, p, meta]); return x; });
      return this.fire("save", "update", [m, meta], (x) => this.withMeta("save", [x, meta]));
    });
  }
  destroy(id: any, meta: any = null): any { const m = (this.constructor as any)._find(hash([c.sym.id, id])).data(); return this.fire("destroy", "destroy", [m, meta], (x) => { this.withMeta("delete", [x, meta]); return x; }); }
  build(model: any, _meta?: any): any { return model.new(); }
  assign_attributes(m: any, attrs: any, _meta?: any): any { for (const [k, v] of asHash(attrs).entries()) call(m, nameOf(k) + "=", [v]); }
  save(m: any, _meta?: any): any { m.save(); return m; }
  delete(m: any, _meta?: any): any { return this.adapter().destroy(m); }
  after_graph_persist(_m: any, _meta?: any): any { return null; }
  before_commit(_m: any, _meta?: any): any { return null; }
  after_commit(_m: any, _meta?: any): any { return null; }
  private withMeta(f: any, a: any[]): any {
    if (typeof f === "function") return instance_exec(this, f, ...a.slice(0, Math.max(1, f.length)));
    const fn = c.find_method(this, mangle(nameOf(f)))!, n = (fn?.fn as any)?.__app ? fn.fn.length : a.length;
    return call(this, nameOf(f), a.slice(0, n));
  }
  private fire(kind: string, action: string, args: any[], body: (x: any) => any): any {
    const hooks = ((this.constructor as any).$cfg as Cfg).callbacks.filter((h) => h.kind === kind && h.only.includes(action));
    const run = (x: any): any => {
      for (const h of hooks) if (h.when === "before") this.withMeta(h.fn, [x, ...args.slice(1)]);
      const r = body(x);
      for (const h of hooks) if (h.when === "after") this.withMeta(h.fn, [r, args.at(-1)]);
      return r;
    };
    return hooks.filter((h) => h.when === "around").reduceRight((next: (x: any) => any, h) => (x: any) => { let r: any = null; const fn = c.find_method(this, mangle(nameOf(h.fn)))!.fn; const blk = (y: any) => (r = next(y)); fn.length > 2 ? fn.call(this, x, args.at(-1), blk) : fn.call(this, x, blk); return r; }, run)(args[0]);
  }
  /** Checks and typecasts a write payload; every problem is reported, not just the first. */
  prepare(payload: RHash, action: string): RHash {
    const K = this.constructor as any, errs: string[][] = [], data = payload.get(c.sym.data), conflict = (a: string) => errs.push([a, "attribute_mismatch", "does not match the server endpoint"]);
    if (action === "update") {
      for (const k of ["type", "id"]) if (!(data instanceof RHash) || isNil(data.get(S(k)))) conflict(`data.${k}`);
      if (!(data instanceof RHash)) errs.unshift(["data", "attribute_mismatch", "does not match the server endpoint"]);
      if (!errs.length) { if (!eq(data.get(c.sym.id), payload.get(c.sym.filter)?.get(c.sym.id))) conflict("data.id"); if (to_s(data.get(c.sym.type)) !== nameOf(K.type())) conflict("data.type"); }
      if (errs.length) throw exc(Errors.ConflictRequest, errs);
    }
    const out = new RHash();
    if (!(data instanceof RHash)) return out;
    if (!data.key_q(c.sym.type)) throw exc(Errors.InvalidRequest, [["data.type", "missing", "is missing"]]);
    const attrs = asHash(data.get(c.sym.attributes)).dup();
    if (!isNil(data.get(c.sym.id))) attrs.set(c.sym.id, data.get(c.sym.id));
    for (const [k, v] of attrs.entries()) {
      const n = nameOf(k), a = K.$cfg.attributes.get(n), add = (code: string, m: string) => errs.push([`data.attributes.${n}`, code, m]);
      if (action !== "create" && n === "id" && a?.writable === false) { out.set(k, v); continue; }
      if (!a) { add("unknown_attribute", "is an unknown attribute"); continue; }
      if (!(typeof a.writable === "symbol" ? truthy(call(this, nameOf(a.writable))) : truthy(a.writable))) { add("unwritable_attribute", "cannot be written"); continue; }
      try { out.set(k, isNil(v) ? null : typeOf(a.type).write(v)); } catch { add("type_error", `should be type ${a.type}`); }
    }
    for (const [k, r] of asHash(data.get(c.sym.relationships)).entries()) {
      const n = nameOf(k), sl: Sideload | undefined = K.$cfg.sideloads.get(n), d = r instanceof RHash ? r.get(c.sym.data) : null;
      if (!sl) { errs.push([`data.relationships.${n}`, "invalid_relationship", "is not a valid relationship"]); continue; }
      if (isNil(d)) continue;
      if (sl.opts.writable === false) { errs.push([`data.relationships.${n}`, "unwritable_relationship", "is unwritable relationship"]); continue; }
      const side = asHash(payload).get(c.sym.included)?.some((i: any) => eq(i.get(c.sym.type), d instanceof RHash ? d.get(c.sym.type) : null) && eq(i.get(c.sym.id), d instanceof RHash ? d.get(c.sym.id) : null));
      if (sl.kind !== "belongs_to" || side || !(d instanceof RHash) || isNil(d.get(c.sym.id)) || !isNil(d.get(c.sym.method))) throw exc(c.NotImplementedError, `Graphiti sideposting through ${className(K)}.${n}: only linking an existing belongs_to record is implemented`);
      if (!errs.length) out.set(S(nameOf(sl.foreign_key())), call(sl.resource_class()._find(hash([c.sym.id, d.get(c.sym.id)])).data(), sl.primary_key()));
    }
    if (errs.length) throw exc(Errors.InvalidRequest, errs);
    return out;
  }
}
for (const [when, kinds] of [["before", ["attributes", "save", "destroy"]], ["after", ["attributes", "save", "destroy"]], ["around", ["attributes", "save", "persistence", "destroy"]]] as const) for (const k of kinds) (Resource as any)[`${when}_${k}`] = function (this: any, ...a: any[]) { this.hook(k, when, a, k === "destroy" ? ["destroy"] : undefined); };
const pendingInverse: Sideload[] = [];
c.class_attribute(Resource, ["adapter", "base_url", "endpoint_namespace", "autolink", "validate_endpoints", "default_page_size", "default_sort", "max_page_size", "attributes_readable_by_default", "attributes_writable_by_default", "attributes_sortable_by_default", "attributes_filterable_by_default", "attributes_schema_by_default", "relationships_readable_by_default", "relationships_writable_by_default", "filters_accept_nil_by_default", "filters_deny_empty_by_default", "secondary_endpoints", "remote", "polymorphic"]);
c.defOnce(Resource.prototype, "endpoint", function (this: any) { return this.constructor.endpoint(); });
delete (Resource.prototype as any).adapter; Resource.prototype.adapter = function (this: any) { return (this.$adapter ??= new ((this.constructor as any).adapter() ?? ActiveRecordAdapter)(this)); };
for (const k of ["remote", "polymorphic"]) (Resource as any)["set_" + k] = (v: any) => { if (truthy(v)) throw exc(c.NotImplementedError, `Graphiti ${k} resources`); return v; };
(Resource as any).set_max_page_size(1000); (Resource as any).set_autolink(true);

const indiff = (p: any): RHash => (p instanceof RHash ? p : asHash(p));
const sym_keys = (p: RHash): RHash => p.deep_symbolize_keys();

// ---------------------------------------------------------------- proxy + rendering
export class ResourceProxy extends RObject {
  $resource: any; scope: Scope; query: Query; opts: any; private $data: any; private $stats: RHash | null = null; private done = false; private saved: any = null;
  constructor(r: any = null, base: any = null, q: any = null, opts: any = {}) { super(); this.$resource = r; this.query = q; this.opts = opts; this.scope = new Scope(base, r, q, { bypass_required: opts.bypass_required }); }
  data(): any {
    if (this.saved) return this.saved;
    if (this.done) return this.$data;
    const rows = this.scope.resolve();
    if (this.opts.raise_on_missing && !rows.length) throw exc(Errors.RecordNotFound);
    this.done = true;
    return (this.$data = this.opts.single ? rows[0] : rows);
  }
  to_a() { return this.data(); } records() { return c.toArray(this.data()); }
  resource() { return this.$resource; }
  errors() { return this.data().errors(); }
  each(f: Fn) { this.records().forEach((x) => f(x)); return this; }
  map(f: Fn) { return this.records().map((x) => f(x)); }
  stats(): RHash {
    if (this.$stats) return this.$stats;
    const out = new RHash(), given = this.query.stats();
    if (given.size) { this.data(); for (const [n, calcs] of given) { const h = new RHash(); for (const k of calcs) h.set(S(k), this.calc(n, k)); out.set(S(n), h); } }
    return (this.$stats = out);
  }
  private calc(n: string, k: string) {
    const custom = this.$resource.constructor.$cfg.stats.get(n)?.get(k);
    if (custom) return custom(this.scope.unpaginated, S(n));
    if (k === "count") return this.$resource.adapter().count(this.scope.unpaginated, S(n));
    this.$resource.constructor.check_attr(n, "readable");
    const m = ({ sum: "sum", average: "average", minimum: "minimum", maximum: "maximum" } as any)[k] ?? c.raise(Errors.StatNotFound, `No stat configured for calculation :${k} on attribute :${n}`);
    return this.scope.unpaginated[m](S(n));
  }
  private pageLinks(): RHash | null {
    if (!config.pagination_links || this.query.action === "find" || !c.toArray(this.data()).length) return null;
    const p = this.query.page(), size = p.get(c.sym.size) ?? this.$resource.default_page_size() ?? 20, cur = p.get(c.sym.number) ?? 1, off = p.get(c.sym.offset);
    let total = this.stats().get(c.sym.total)?.get(c.sym.count) ?? this.calc("total", "count");
    if (typeof total !== "number") total = 0; // a grouped scope counts to a Hash, which the gem treats as "unknown"
    const n = off ? total - off : total, last = size === 0 || n === 0 ? null : Math.ceil(n / size);
    const base = this.query.params.dup(); for (const k of ["action", "controller", "format"]) base.delete(S(k));
    const url = to_s(this.$resource.constructor.endpoint().get(c.sym.url));
    const mk = (i: number | null) => { const ph = new RHash().set(c.sym.number, i).set(c.sym.size, size); if (off) ph.set(c.sym.offset, off); return `${url}?${to_query(base.merge(hash([c.sym.page, ph])))}`; };
    const l = new RHash().set(c.sym.self, mk(cur)).set(c.sym.first, mk(1));
    l.set(c.sym.last, mk(last));
    if (cur !== 1 || off) l.set(c.sym.prev, mk(cur - 1));
    if (last !== null && cur !== last) l.set(c.sym.next, mk(cur + 1));
    return l;
  }
  as_jsonapi(): RHash {
    const data = this.data();
    const fields = this.query.fields(), extra = this.query.fields("extra_fields");
    const included: RHash[] = [], seen = new globalThis.Set<string>();
    const key = (m: any, r: any) => nameOf(r.constructor.type()) + "\0" + to_s(call(m, "id"));
    const primary = c.toArray(data);
    for (const m of primary) seen.add(key(m, this.$resource));
    const walk = (models: any[], res: any, q: Query) => {
      for (const [sl, sq] of q.sideloads()) {
        const r = sl.resource_class().allocate();
        for (const m of models) { const kids = c.toArray(sl.records(m)).filter((x: any) => !isNil(x)); for (const k of kids) { const id = key(k, r); if (seen.has(id)) continue; seen.add(id); included.push(this.resourceObject(k, r, sq, fields, extra)); walk([k], r, sq); } }
      }
    };
    const out = new RHash();
    out.set(c.sym.data, Array.isArray(data) ? data.map((m) => this.resourceObject(m, this.$resource, this.query, fields, extra)) : this.resourceObject(data, this.$resource, this.query, fields, extra));
    walk(primary, this.$resource, this.query);
    if (this.query.include.size) out.set(c.sym.included, included);
    const links = this.pageLinks();
    if (links) out.set(c.sym.links, links);
    const st = this.stats();
    out.set(c.sym.meta, st.empty_q() ? new RHash() : hash([c.sym.stats, st]));
    return out;
  }
  private resourceObject(m: any, res: any, q: Query, fields: Map<string, string[]>, extra: Map<string, string[]>): RHash {
    const K = res.constructor, cfg: Cfg = K.$cfg, type = nameOf(K.type()), cx = new SerializerContext(m, res, this);
    const only = fields.get(type), ex = extra.get(type) ?? [];
    const value = (n: string, a: any) => {
      const v = a.proc ? instance_exec(cx, a.proc) : call(m, n);
      if (isNil(v)) return null;
      try { return typeOf(a.type).read(v); } catch (e) { throw exc(Errors.TypecastFailed, `${className(K)}: Failed typecasting :${n}! Given ${c.inspect(v)} but the following error was raised: ${c.caught(e).message()}`); }
    };
    const readable = (a: any) => (typeof a.readable === "symbol" ? truthy(call(res, nameOf(a.readable))) : truthy(a.readable));
    const out = hash([c.sym.id, to_s(cfg.attributes.has("id") && !cfg.attributes.get("id").proc ? call(m, "id") : value("id", cfg.attributes.get("id")))], [c.sym.type, K.type()]);
    const attrs = new RHash();
    for (const [n, a] of cfg.attributes) if (n !== "id" && readable(a) && (!only || only.includes(n))) attrs.set(S(n), value(n, a));
    for (const [n, a] of cfg.extra_attributes) if (ex.includes(n) && readable(a)) attrs.set(S(n), value(n, a));
    if (!attrs.empty_q()) out.set(c.sym.attributes, attrs);
    const rels = new RHash(), inc = new Map(q.sideloads().map(([s]) => [s.name_, s]));
    for (const [n, sl] of cfg.sideloads) {
      if (!sl.readable()) continue;
      const r = new RHash();
      if (sl.linked()) r.set(c.sym.links, hash([c.sym.related, sl.link_for(m)]));
      if (inc.has(n)) { const t = sl.resource_class().type(), v = sl.records(m), ref = (x: any) => hash([c.sym.type, t], [c.sym.id, to_s(call(x, "id"))]); r.set(c.sym.data, isNil(v) ? null : sl.kind === "has_many" || sl.kind === "many_to_many" ? c.toArray(v).map(ref) : ref(v)); }
      else if (r.empty_q()) r.set(c.sym.meta, hash([c.sym.included, false]));
      rels.set(S(n), r);
    }
    if (!rels.empty_q()) out.set(c.sym.relationships, rels);
    if (cfg.links.size) { const l = new RHash(); for (const [n, f] of cfg.links) l.set(S(n), instance_exec(res, f, m)); out.set(c.sym.links, l); }
    return out;
  }
  to_jsonapi() { return c.to_json(this.as_jsonapi()); }
  /** Runs a write in a transaction that is rolled back when the model ends up with errors. */
  private persist(action: string, f: () => any): boolean {
    let m: any, ok = false;
    const r = this.$resource, meta = hash([c.sym.type, r.constructor.type()], [c.sym.method, S(action)]);
    Base.transaction(() => { m = f(); ok = !m.errors || truthy(m.errors().empty_q()); if (!ok) throw exc(Rollback); r.after_graph_persist(m, meta); r.before_commit(m, meta); });
    this.saved = m;
    if (ok) r.after_commit(m, meta);
    return ok;
  }
  destroy() { this.data(); const id = this.query.params.get(c.sym.filter).get(c.sym.id); return this.persist("destroy", () => this.$resource.destroy(id, hash([c.sym.method, c.sym.destroy]))); }
  save(o: any = {}) {
    const action = nameOf(o.action ?? c.sym.create), attrs = this.$resource.prepare(this.opts.payload, action);
    return this.persist(action, () => this.$resource[action](attrs, hash([c.sym.type, this.$resource.constructor.type()], [c.sym.method, S(action)])));
  }
  update() { this.data(); return this.save({ action: c.sym.update }); }
  update_attributes() { return this.update(); }
}

export const Graphiti = { Resource, Errors, Types, Adapters: { ActiveRecord: ActiveRecordAdapter }, Rails: { Responders: class Responders extends c.Module {} }, set_cache: (_c?: any) => {}, cache: (): any => null, configure: (f: Fn) => f(dsl), config: () => dsl, context: () => hash([c.sym.object, context.object], [c.sym.namespace, context.namespace]), with_context };
register("Graphiti::Resource", Resource);
