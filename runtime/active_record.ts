// The slice of ActiveRecord that the emitted applications call. SQL is built the
// way Rails builds it (qualified columns, IN lists, subqueries, alias naming).
import * as c from "./core.ts";
import { RObject, RHash, RRange, call, eq, exc, isNil, mangle, nameOf, register, truthy, yld, pluralize, singularize, underscore, classify, camelize, constantize, className, isPlain, asHash, Arr, StandardError } from "./core.ts";
import { Connection, quote, ActiveRecordError, StatementInvalid, RecordNotUnique, type Column } from "./db.ts";

type Fn = (...a: any[]) => any;
export class RecordNotFound extends ActiveRecordError {}
export class RecordInvalid extends ActiveRecordError {}
export class RecordNotSaved extends ActiveRecordError {}
export class Rollback extends ActiveRecordError {}
for (const [n, k] of Object.entries({ RecordNotFound, RecordInvalid, RecordNotSaved, Rollback })) register("ActiveRecord::" + n, k);

let conn: Connection | null = null;
export const connection = (): Connection => conn ?? c.raise(ActiveRecordError, "no database connection; call establish_connection first");
export function establish_connection(cfg: ConstructorParameters<typeof Connection>[0]) { conn = new Connection(cfg); return conn; }
export const useConnection = (x: Connection | null) => { conn = x; };

const q = (id: string) => `"${id.replace(/"/g, '""')}"`;
const col = (t: string, n: string) => `${q(t)}.${n === "*" ? "*" : q(n)}`;

/** Quote a Ruby value as an SQL literal (Rails' `quote`). */
export function lit(v: any): string {
  if (isNil(v)) return "NULL";
  if (v === true) return "TRUE";
  if (v === false) return "FALSE";
  if (typeof v === "number") return String(v);
  if (v instanceof c.Time) return quote(v.sql());
  if (v instanceof c.Date) return quote(v.iso8601());
  if (Array.isArray(v)) return v.length ? v.map(lit).join(", ") : "NULL";
  if (v instanceof Relation) return v.toSubquery();
  if (v instanceof Base) return lit(v.read(v.klass().pk()));
  if (v instanceof RHash) return quote(c.to_json(v));
  return quote(c.to_s(v));
}
const TRUE = new Set(["t", "true", "1", "on", "yes", "T", "TRUE", "ON"]), FALSE = new Set(["f", "false", "0", "off", "F", "FALSE", "OFF", "no"]);
/** ActiveModel type casting for assignment and for `where(col: value)`. */
export function cast(v: any, column: Column | undefined): any {
  if (isNil(v) || !column) return v ?? null;
  if (column.array) return Array.isArray(v) ? v.map((x) => cast(x, { ...column, array: false })) : v;
  switch (column.type) {
    case "string": case "uuid": return typeof v === "string" ? v : v === true ? "t" : v === false ? "f" : c.to_s(v);
    case "integer": return typeof v === "number" ? Math.trunc(v) : v === true ? 1 : v === false ? 0 : typeof v === "string" ? (v.trim() === "" ? null : c.Str.to_i(v)) : v;
    case "float": case "decimal": return typeof v === "string" ? (v.trim() === "" ? null : c.Str.to_f(v)) : v;
    case "boolean": return typeof v === "boolean" ? v : v === "" ? null : FALSE.has(c.to_s(v)) ? false : true;
    case "date": return typeof v === "string" ? tryParse(() => c.Date.parse(v)) : v instanceof c.Time ? v.to_date() : v;
    case "datetime": return typeof v === "string" ? tryParse(() => c.Time.parse(v)) : v instanceof c.Date ? v.to_time() : v;
    default: return v;
  }
}
const tryParse = (f: Fn) => { try { return f(); } catch { return null; } };
function colLit(v: any, column: Column | undefined): string {
  v = cast(v, column);
  if (Array.isArray(v) && column?.array) return quote("{" + v.map((x) => (isNil(x) ? "NULL" : `"${c.to_s(x).replace(/[\\"]/g, "\\$&")}"`)).join(",") + "}");
  if (column?.type === "json" && !isNil(v)) return quote(c.to_json(v));
  return lit(v);
}
/** Substitute `?` and `:name` binds. */
export function sanitize(sql: string, binds: any[]): string {
  if (binds.length === 1 && (isPlain(binds[0]) || (binds[0] instanceof RHash))) { const h = asHash(binds[0]); return sql.replace(/(:?):([a-zA-Z]\w*)/g, (m, pre, n) => (pre ? m : lit(h.fetch(Symbol.for(n))))); }
  if (!binds.length) return sql;
  const want = (sql.match(/\?/g) ?? []).length;
  if (want !== binds.length) throw exc(PreparedStatementInvalid, `wrong number of bind variables (${binds.length} for ${want}) in: ${sql}`);
  let i = 0;
  return sql.replace(/\?/g, () => lit(binds[i++]));
}
class PreparedStatementInvalid extends ActiveRecordError {}

// ---------------------------------------------------------------- reflections
type Macro = "belongs_to" | "has_many" | "has_one";
export class Reflection extends RObject {
  macro: Macro; $name: string; scope: Fn | null; opts: any; owner: any;
  constructor(macro: Macro = "has_many", name = "", scope: Fn | null = null, opts: any = {}, owner: any = null) { super(); this.macro = macro; this.$name = name; this.scope = scope; this.opts = opts; this.owner = owner; }
  get many() { return this.macro === "has_many"; }
  through(): Reflection | null { return this.opts.through ? this.owner.reflect(nameOf(this.opts.through)) : null; }
  source(): Reflection {
    const t = this.through()!.klass();
    const names = this.opts.source ? [nameOf(this.opts.source)] : [singularize(this.$name), this.$name];
    for (const n of names) { const r = t.reflections_map().get(n); if (r) return r; }
    throw exc(ActiveRecordError, `Could not find the source association(s) ${names.join(" or ")} in model ${className(t)}`);
  }
  klass(): any {
    if (this.opts.through) return this.source().klass();
    return constantize(this.opts.class_name ? c.to_s(this.opts.class_name) : this.many ? classify(this.$name) : camelize(this.$name));
  }
  foreign_key(): string | string[] {
    const fk = this.opts.foreign_key;
    if (fk) return Array.isArray(fk) ? fk.map(nameOf) : nameOf(fk);
    return this.macro === "belongs_to" ? this.$name + "_id" : underscore(className(this.owner).replace(/^.*::/, "")) + "_id";
  }
  /** Key on the referenced side: the target for belongs_to, the owner otherwise. */
  primary_key(): string | string[] {
    const pk = this.opts.primary_key;
    if (pk) return Array.isArray(pk) ? pk.map(nameOf) : nameOf(pk);
    return this.macro === "belongs_to" ? this.klass().pk() : this.owner.pk();
  }
  /** Flatten `through` into single-join steps from the owner to the target. */
  steps(): Reflection[] {
    if (!this.opts.through) return [this];
    return [...this.through()!.steps(), ...this.source().steps()];
  }
  keyPairs(): [string, string][] { // [column on owner side, column on target side]
    const fk = [this.foreign_key()].flat(), pk = [this.primary_key()].flat();
    return this.macro === "belongs_to" ? fk.map((f, i) => [f, pk[i]]) : pk.map((p, i) => [p, fk[i]]);
  }
  name() { return Symbol.for(this.$name); }
  options() { return c.kwToHash(this.opts); }
}

// ---------------------------------------------------------------- relation
type Join = string | ((aliases: Record<string, number>, refs: Set<string>) => string);
interface State {
  /** Rendered when the query runs: aliases depend on every join and on hash conditions added later. */
  joins: Join[]; where: string[]; order: string[]; limit: number | null; offset: number | null;
  select: string[] | null; group: string[]; having: string[]; distinct: boolean; none: boolean;
  preload: any[]; includes: any[]; refs: Set<string>;
}
const blankState = (): State => ({ joins: [], where: [], order: [], limit: null, offset: null, select: null, group: [], having: [], distinct: false, none: false, preload: [], includes: [], refs: new Set() });

export class Relation<M = any> extends RObject {
  model: any; s: State; loaded: M[] | null = null;
  constructor(model: any = null, s: State = blankState()) { super(); this.model = model; this.s = s; }
  protected spawn(f: (s: State) => void): Relation<M> {
    const s: State = { ...this.s, joins: [...this.s.joins], where: [...this.s.where], order: [...this.s.order], group: [...this.s.group], having: [...this.s.having], preload: [...this.s.preload], includes: [...this.s.includes], refs: new Set(this.s.refs), select: this.s.select && [...this.s.select] };
    f(s);
    return new Relation<M>(this.model, s);
  }
  klass() { return this.model; }
  table(): string { return this.model.table_name(); }
  all() { return this.spawn(() => {}); }
  none() { return this.spawn((s) => { s.none = true; }); }

  private conditions(args: any[], s: State): string[] {
    const [first, ...binds] = args;
    if (typeof first === "string") return first === "" ? [] : [`(${sanitize(first, binds)})`];
    if (Array.isArray(first)) return [`(${sanitize(first[0], first.slice(1))})`];
    if (isNil(first)) return [];
    const out: string[] = [];
    const walk = (table: string, model: any, h: RHash) => {
      for (const [k0, v] of h.entries()) {
        const k = nameOf(k0);
        if (v instanceof RHash || isPlain(v)) { const r = model?.reflections_map().get(k); s.refs.add(k); walk(k, r?.klass() ?? modelForTable(k), asHash(v)); continue; }
        if (k.includes(".")) { const [t, n] = k.split("."); s.refs.add(t); out.push(this.predicate(t, n, v, modelForTable(t))); continue; }
        const r = model?.reflections_map().get(k);
        if (r && r.macro === "belongs_to" && !model.column(k)) { out.push(this.predicate(table, r.foreign_key(), v instanceof Base ? v.read(r.primary_key()) : v, model)); continue; }
        out.push(this.predicate(table, k, v, model));
      }
    };
    walk(this.table(), this.model, asHash(first));
    return out;
  }
  private predicate(table: string, name: string, v: any, model: any): string {
    const column = model?.column(name) ?? tableColumns(table)?.find((x) => x.name === name);
    const lhs = col(table, name);
    if (v instanceof c.Set) v = v.to_a();
    if (v instanceof Relation) return `${lhs} IN (${v.toSubquery()})`;
    if (v instanceof RRange) { const p = []; if (!isNil(v.b)) p.push(`${lhs} >= ${colLit(v.b, column)}`); if (!isNil(v.e)) p.push(`${lhs} ${v.excl ? "<" : "<="} ${colLit(v.e, column)}`); return p.join(" AND ") || "TRUE"; }
    if (Array.isArray(v) && !column?.array) {
      if (v.some((x) => x instanceof RRange)) return "(" + v.map((x) => this.predicate(table, name, x, model)).join(" OR ") + ")";
      const vals = v.filter((x) => !isNil(x)).map((x) => colLit(x instanceof Base ? x.id() : x, column));
      const list = vals.length === 0 ? null : vals.length === 1 ? `${lhs} = ${vals[0]}` : `${lhs} IN (${vals.join(", ")})`;
      if (vals.length < v.length) return list ? `(${list} OR ${lhs} IS NULL)` : `${lhs} IS NULL`;
      return list ?? "1=0";
    }
    if (isNil(cast(v, column))) return `${lhs} IS NULL`;
    return `${lhs} = ${colLit(v, column)}`;
  }
  where(): WhereChain<M>; where(a: any, ...b: any[]): Relation<M>;
  where(...args: any[]): any { return args.length ? this.spawn((s) => s.where.push(...this.conditions(args, s))) : new WhereChain(this); }
  whereNot(args: any[]) { return this.spawn((s) => { const cs = this.conditions(args, s); if (cs.length) s.where.push(cs.length === 1 && / IN \(/.test(cs[0]) && !cs[0].startsWith("(") ? cs[0].replace(/ IN \(/, " NOT IN (") : `NOT (${cs.join(" AND ")})`); }); }
  /** Graphiti's adapter passes Arel nodes; here, a raw SQL fragment. */
  whereRaw(sql: string) { return this.spawn((s) => s.where.push(sql)); }
  or(o: Relation) { return this.spawn((s) => { s.where = [`(${this.s.where.join(" AND ") || "TRUE"} OR ${o.s.where.join(" AND ") || "TRUE"})`]; }); }
  rewhere(h: any) { return this.where(h); }
  having(sql: string, ...b: any[]) { return this.spawn((s) => s.having.push(sanitize(sql, b))); }
  group(...ks: any[]) { return this.spawn((s) => s.group.push(...ks.flat().map((k) => this.colExpr(k)))); }
  order(...args: any[]) {
    return this.spawn((s) => {
      for (const a of args.flat()) {
        if (a instanceof RHash || isPlain(a)) for (const [k, d] of asHash(a).entries()) s.order.push(`${this.colExpr(k)} ${nameOf(d).toUpperCase()}`);
        else s.order.push(typeof a === "symbol" ? `${this.colExpr(a)} ASC` : a);
      }
    });
  }
  reorder(...a: any[]) { return this.spawn((s) => { s.order = []; }).order(...a); }
  reverse_order() { return this.spawn((s) => { s.order = (s.order.length ? s.order : [`${col(this.table(), this.model.pk())} ASC`]).map((o) => (/ DESC$/.test(o) ? o.replace(/ DESC$/, " ASC") : o.replace(/ ASC$/, "") + " DESC")); }); }
  limit(n: any) { return this.spawn((s) => { s.limit = isNil(n) ? null : Number(n); }); }
  offset(n: any) { return this.spawn((s) => { s.offset = Number(n); }); }
  distinct() { return this.spawn((s) => { s.distinct = true; }); }
  select(...a: any[]): any { if (typeof a[0] === "function") return Arr.select(this.records(), a[0]); return this.spawn((s) => { s.select = [...(s.select ?? []), ...a.flat().map((k) => this.colExpr(k))]; }); }
  reselect(...a: any[]) { return this.spawn((s) => { s.select = null; }).select(...a); }
  preload(...a: any[]) { return this.spawn((s) => s.preload.push(...a.flat())); }
  includes(...a: any[]) { return this.spawn((s) => s.includes.push(...a.flat())); }
  eager_load(...a: any[]) { return this.left_joins(...a).preload(...a); }
  references(...a: any[]) { return this.spawn((s) => { for (const x of a) s.refs.add(nameOf(x)); }); }
  joins(...a: any[]) { return this.addJoins(a, "INNER JOIN"); }
  left_joins(...a: any[]) { return this.addJoins(a, "LEFT OUTER JOIN"); }
  left_outer_joins(...a: any[]) { return this.left_joins(...a); }
  merge(o: Relation) { return this.spawn((s) => { s.where.push(...o.s.where); s.joins.push(...o.s.joins); s.order.push(...o.s.order); }); }
  extending() { return this; } lock() { return this; } readonly() { return this; } unscoped() { return new Relation(this.model); }
  private addJoins(args: any[], kind: string) {
    const steps: Join[] = args.flat().map((a) => (typeof a === "string" ? a : Object.assign((aliases: Record<string, number>, refs: Set<string>) => {
      const out: string[] = [];
      const go = (model: any, alias: string, a: any) => {
        if (Array.isArray(a)) { a.forEach((x) => go(model, alias, x)); return; }
        if (a instanceof RHash || isPlain(a)) { for (const [k, v] of asHash(a).entries()) { const t = this.joinSteps(out, aliases, refs, model.reflect(nameOf(k)), alias, kind); go(model.reflect(nameOf(k)).klass(), t, v); } return; }
        this.joinSteps(out, aliases, refs, model.reflect(nameOf(a)), alias, kind);
      };
      go(this.model, this.table(), a);
      return out.join(" ");
    }, { key: c.inspect(isPlain(a) ? asHash(a) : a) })));
    // Rails joins each association once, however often it is named.
    return this.spawn((s) => { for (let i = 0; i < steps.length; i++) { const j = steps[i] as any; if (!s.joins.some((x: any) => (typeof j === "string" ? x === j : x.key === j.key))) s.joins.push(j); } });
  }
  private joinSteps(out: string[], aliases: Record<string, number>, refs: Set<string>, r: Reflection, from: string, kind: string): string {
    for (const step of r.steps()) {
      const table = step.klass().table_name();
      // `where(assoc_name: {...})` makes Rails alias the join to the association's name.
      const want = refs.has(step.$name) ? step.$name : table;
      const n = (aliases[want] = (aliases[want] ?? (want === this.table() ? 1 : 0)) + 1);
      const alias = n === 1 ? want : `${pluralize(step.$name)}_${this.table()}${n > 2 ? "_" + (n - 1) : ""}`.slice(0, 63);
      const on = step.keyPairs().map(([l, rr]) => `${col(alias, rr)} = ${col(from, l)}`);
      if (step.scope) on.push(...(c.instance_exec(new Relation(step.klass()), step.scope) as Relation).s.where.map((w) => (alias === table ? w : w.replaceAll(q(table) + ".", q(alias) + "."))));
      out.push(`${kind} ${q(table)}${alias === table ? "" : " " + q(alias)} ON ${on.join(" AND ")}`);
      from = alias;
    }
    return from;
  }
  private colExpr(k: any): string { const n = nameOf(k); return this.model.column(n) ? col(this.table(), n) : typeof k === "symbol" && /^\w+$/.test(n) ? q(n) : n; }

  // ---- SQL
  /** `includes` on an association whose table is referenced in WHERE becomes a LEFT JOIN, as in Rails. */
  private eager(): { rel: Relation; preloads: any[] } {
    const joined: any[] = [], pre: any[] = [];
    for (const a of this.s.includes) { const r = typeof a === "symbol" || typeof a === "string" ? this.model.reflect(nameOf(a)) : null; (r && r.steps().some((x: Reflection) => this.s.refs.has(x.klass().table_name()) || this.s.refs.has(x.$name)) ? joined : pre).push(a); }
    if (!joined.length) return { rel: this, preloads: [...this.s.preload, ...pre] };
    const rel = this.spawn((s) => { s.includes = []; }).left_joins(...joined);
    rel.s.includes = []; (rel as any).$eager = true;
    return { rel, preloads: [...this.s.preload, ...pre, ...joined] };
  }
  to_sql(cols?: string[], opts: { noOrder?: boolean } = {}): string {
    const s = this.s, t = this.table();
    const sel = cols ?? s.select ?? [col(t, "*")];
    let sql = `SELECT ${s.distinct ? "DISTINCT " : ""}${sel.join(", ")} FROM ${q(t)}`;
    if (s.joins.length) { const aliases: Record<string, number> = {}; for (const j of s.joins) if (typeof j === "string") for (const m of j.matchAll(/\bJOIN\s+"?(\w+)"?(?:\s+(?!ON\b)(?:AS\s+)?"?(\w+)"?)?/gi)) { const k = m[2] ?? m[1]; aliases[k] = (aliases[k] ?? 0) + 1; } sql += " " + [...new globalThis.Set(s.joins.map((j) => (typeof j === "string" ? j : j(aliases, s.refs))))].join(" "); }
    if (s.where.length) sql += " WHERE " + s.where.join(" AND ");
    if (s.group.length) sql += " GROUP BY " + s.group.join(", ");
    if (s.having.length) sql += " HAVING " + s.having.join(" AND ");
    if (s.order.length && !opts.noOrder) sql += " ORDER BY " + s.order.join(", ");
    if (s.limit !== null) sql += ` LIMIT ${s.limit}`;
    if (s.offset) sql += ` OFFSET ${s.offset}`;
    return sql;
  }
  toSubquery(): string { return this.s.select ? this.to_sql() : this.to_sql([col(this.table(), this.model.pk())]); }
  records(): M[] {
    if (this.loaded) return this.loaded;
    if (this.s.none) return (this.loaded = []);
    let { rel, preloads } = this.eager();
    if ((rel as any).$eager) {
      const pk = col(this.table(), this.model.pk());
      // With LIMIT, Rails first selects the distinct ids of the page, then loads those rows.
      const ids = rel.spawn((s) => { s.distinct = true; });
      const list = connection().query(ids.to_sql([pk, ...rel.s.order.map((o, i) => `${o.replace(/ (ASC|DESC)$/, "")} AS alias_${i}`)])).rows.map((r) => r[0]);
      rel = new Relation(this.model).where(c.hash([Symbol.for(this.model.pk()), list])) as Relation;
      rel.s.order = this.s.order;
    }
    const r = connection().query(rel.to_sql());
    const out = r.rows.map((row) => this.model.instantiate(r.columns, row));
    this.loaded = out;
    if (preloads.length) preload(out as any, preloads);
    return out;
  }
  load() { this.records(); return this; } reload() { this.loaded = null; return this; } reset() { this.loaded = null; return this; }
  to_a() { return this.records(); } to_ary() { return this.records(); }

  // ---- finders
  find(...ids: any[]): any {
    if (typeof ids[0] === "function") return Arr.find(this.records(), ids[0]);
    const pk = this.model.pk();
    const want = ids.length > 1 ? ids : Array.isArray(ids[0]) ? ids[0] : null;
    if (want) { const r = this.where(c.hash([Symbol.for(pk), want])).records(); if (r.length !== new Set(want).size) throw exc(RecordNotFound, `Couldn't find all ${pluralize(className(this.model))} with '${pk}': (${want.join(", ")}) (found ${r.length} results, but was looking for ${want.length}).`); return want.map((id: any) => r.find((x: any) => eq(x.read(pk), cast(id, this.model.column(pk))))); }
    if (isNil(ids[0])) throw exc(RecordNotFound, `Couldn't find ${className(this.model)} without an ID`);
    const r = this.where(c.hash([Symbol.for(pk), ids[0]])).limit(1).records()[0];
    if (!r) throw exc(RecordNotFound, `Couldn't find ${className(this.model)} with '${pk}'=${c.inspect(cast(ids[0], this.model.column(pk)))}`);
    return r;
  }
  find_by(a: any, ...b: any[]) { return this.where(a, ...b).limit(1).records()[0] ?? null; }
  find_by_bang(a: any, ...b: any[]) { return this.find_by(a, ...b) ?? c.raise(RecordNotFound, `Couldn't find ${className(this.model)}`); }
  take(n?: number) { const r = this.limit(n ?? 1).records(); return n === undefined ? r[0] ?? null : r; }
  first(n?: number) { if (this.loaded) return Arr.first(this.loaded, n); const r = (this.s.order.length ? this : this.order(c.hash([Symbol.for(this.model.pk()), c.sym.asc]))).limit(n ?? 1).records(); return n === undefined ? r[0] ?? null : r; }
  first_bang() { return this.first() ?? c.raise(RecordNotFound, `Couldn't find ${className(this.model)}`); }
  last(n?: number) { if (this.loaded) return Arr.last(this.loaded, n); const r = this.reverse_order().limit(n ?? 1).records(); return n === undefined ? r[0] ?? null : r.reverse(); }
  exists_q(a?: any) { let r: Relation = this; if (a !== undefined) r = typeof a === "object" && a !== null ? this.where(a) : this.where(c.hash([Symbol.for(this.model.pk()), a])); return !this.s.none && connection().query(r.limit(1).to_sql(["1 AS one"])).rows.length > 0; }
  empty_q() { return this.loaded ? this.loaded.length === 0 : !this.exists_q(); }
  any_q(f?: Fn) { return f ? Arr.any_q(this.records(), f) : !this.empty_q(); }
  none_q(f?: Fn) { return !this.any_q(f); }
  include_q(x: any) { return this.records().some((r) => eq(r, x)); }
  find_each(...a: any[]) { const f = a.at(-1); if (typeof f !== "function") return this; const pk = this.model.pk(); for (const r of (this.loaded ?? this.reorder(Symbol.for(pk)).records())) f(r); return null; }
  in_batches() { return [this]; }

  // ---- calculations
  private calc(fn: string, expr: string): any {
    if (this.s.none) return fn === "COUNT" ? 0 : null;
    const { rel } = this.eager();
    const s = rel.s;
    if (s.group.length) { const h = new RHash(); for (const r of connection().query(rel.to_sql([...s.group, `${fn}(${expr})`])).rows) h.set(s.group.length === 1 ? r[0] : r.slice(0, -1), r.at(-1)); return h; }
    if (s.limit !== null || s.offset) return connection().query(`SELECT ${fn}(${fn === "COUNT" ? "*" : "x"}) FROM (${rel.to_sql([fn === "COUNT" ? "1 AS one" : `${expr} AS x`])}) subquery_for_count`).rows[0][0];
    const plain = rel.spawn((z) => { z.distinct = false; });
    return connection().query(plain.to_sql([`${fn}(${expr})`], { noOrder: true })).rows[0][0];
  }
  count(a?: any) {
    if (typeof a === "function") return Arr.count(this.records(), a);
    const pk = this.model.pk();
    const { rel } = this.eager();
    const d = this.s.distinct || (rel as any).$eager;
    const name = isNil(a) || nameOf(a) === "all" ? null : this.colExpr(a);
    const sel = this.s.select && this.s.select.length === 1 ? this.s.select[0] : null;
    return this.calc("COUNT", d ? `DISTINCT ${name ?? sel ?? (pk ? col(this.table(), pk) : "*")}` : name ?? sel ?? "*");
  }
  minimum(k: any) { return this.calc("MIN", this.colExpr(k)); }
  maximum(k: any) { return this.calc("MAX", this.colExpr(k)); }
  average(k: any) { return this.calc("AVG", this.colExpr(k)); }
  sum(k?: any, f?: Fn) { if (typeof k === "function" || f || isNil(k)) return Arr.sum(this.records(), k, f); return this.calc("SUM", this.colExpr(k)) ?? 0; }
  size() { return this.loaded ? this.loaded.length : this.count(); }
  length() { return this.records().length; }
  pluck(...ks: any[]) { if (this.s.none) return []; const { rel } = this.eager(); const r = connection().query(rel.to_sql(ks.map((k) => this.colExpr(k)))); return ks.length === 1 ? r.rows.map((x) => x[0]) : r.rows; }
  pick(...ks: any[]) { return this.limit(1).pluck(...ks)[0] ?? null; }
  ids() { return this.pluck(Symbol.for(this.model.pk())); }

  // ---- writes
  protected scopeAttrs(): RHash { return new RHash(); }
  new(a: any = {}) { return this.build(a); }
  build(a: any = {}): any { return this.model.new(this.scopeAttrs().merge(a)); }
  create(a: any = {}): any { const r = this.build(a); r.save(); return r; }
  create_bang(a: any = {}): any { const r = this.build(a); r.save_bang(); return r; }
  find_or_create_by(a: any) { return this.find_by(a) ?? this.create(a); }
  find_or_create_by_bang(a: any) { return this.find_by(a) ?? this.create_bang(a); }
  find_or_initialize_by(a: any) { return this.find_by(a) ?? this.build(a); }
  private bulkWhere() { const s = this.s; return s.joins.length || s.limit !== null || s.offset ? ` WHERE ${col(this.table(), this.model.pk())} IN (${this.toSubquery()})` : s.where.length ? " WHERE " + s.where.join(" AND ") : ""; }
  delete_all() { this.loaded = null; return connection().query(`DELETE FROM ${q(this.table())}${this.bulkWhere()}`).affected; }
  update_all(a: any) { const set = typeof a === "string" ? a : asHash(a).entries().map(([k, v]) => `${q(nameOf(k))} = ${colLit(v, this.model.column(nameOf(k)))}`).join(", "); return connection().query(`UPDATE ${q(this.table())} SET ${set}${this.bulkWhere()}`).affected; }
  destroy_all() { const r = this.records(); r.forEach((x: any) => x.destroy()); this.loaded = []; return r; }

  eql(o: any): boolean { return o instanceof Relation ? eq(this.records(), o.records()) : Array.isArray(o) && eq(this.records(), o); }
  inspect() { return `#<ActiveRecord::Relation [${this.records().map(c.inspect).join(", ")}]>`; }
  /** Scopes and class methods run against this relation; everything else is Enumerable. */
  method_missing(name: symbol, ...args: any[]): any {
    const n = name.description!, m = mangle(n);
    const sc = this.model.$scopes_for(n);
    if (sc) return c.instance_exec(this, sc, ...args) ?? this.all();
    if (Object.hasOwn(Arr, m)) return Arr[m](this.records(), ...args) ?? null;
    const own = c.find_method(this.model, m);
    if (own && (own.fn as any).__app) return own.fn.apply(new Proxy(this.model, { get: (t, k) => (k === "all" ? () => this.all() : Reflect.get(t, k)) }), args);
    throw exc(c.NoMethodError, `undefined method '${n}' for an instance of ActiveRecord::Relation (${className(this.model)})`);
  }
  respond_to_missing_q(n: any) { return Object.hasOwn(Arr, mangle(nameOf(n))) || !!this.model.$scopes_for(nameOf(n)); }
}
class WhereChain<M = any> extends RObject {
  r: Relation<M>;
  constructor(r: any = null) { super(); this.r = r; }
  not(...a: any[]) { return this.r.whereNot(a); }
  missing(...a: any[]) { return a.reduce((r, n) => r.left_joins(n).where(c.hash([this.r.model.reflect(nameOf(n)).klass().table_name(), c.hash([Symbol.for(this.r.model.reflect(nameOf(n)).klass().pk()), null])])), this.r); }
}

/** `owner.things`: a relation that also knows how to build, append and cache. */
export class Association<M = any> extends Relation<M> {
  owner!: Base; refl!: Reflection;
  static for(owner: Base, refl: Reflection): Association {
    const steps = refl.steps();
    const target = steps.at(-1)!.klass();
    const a = new Association(target);
    a.owner = owner; a.refl = refl;
    // Join back from the target to the first step, then filter by the owner's key.
    let alias = target.table_name();
    const base = new Relation(target), used: Record<string, number> = {};
    for (let i = steps.length - 1; i >= 0; i--) {
      const st = steps[i];
      if (st.scope) base.s.where.push(...(c.instance_exec(new Relation(st.klass()), st.scope) as Relation).s.where.map((w) => (alias === st.klass().table_name() ? w : w.replaceAll(q(st.klass().table_name()) + ".", q(alias) + "."))));
      if (i === 0) base.s.where.push(...st.keyPairs().map(([l, r]) => `${col(alias, r)} = ${colLit(owner.read(l), st.klass().column(r))}`));
      else {
        const prev = steps[i - 1].klass().table_name();
        const n = (used[prev] = (used[prev] ?? (prev === target.table_name() ? 1 : 0)) + 1);
        const pa = n === 1 ? prev : `${pluralize(steps[i - 1].$name)}_${target.table_name()}_join${n > 2 ? n : ""}`;
        base.s.joins.push(`INNER JOIN ${q(prev)}${pa === prev ? "" : " " + q(pa)} ON ${st.keyPairs().map(([l, r]) => `${col(alias, r)} = ${col(pa, l)}`).join(" AND ")}`);
        alias = pa;
      }
    }
    a.s = base.s;
    if (owner.new_record_q()) a.loaded = [];
    return a;
  }
  protected scopeAttrs() { const h = new RHash(); if (!this.refl.opts.through) for (const [l, r] of this.refl.keyPairs()) h.set(Symbol.for(r), this.owner.read(l)); return h; }
  build(a: any = {}) { const r = super.build(a); (this.loaded ??= this.owner.new_record_q() ? [] : null)?.push(r); return r; }
  shl(x: any) { for (const r of [x].flat()) { for (const [l, k] of this.refl.keyPairs()) r.write(k, this.owner.read(l)); if (!this.owner.new_record_q()) r.save(); this.loaded?.push(r); } return this; }
  push(...x: any[]) { return this.shl(x); }
  loaded_bang() { this.loaded ??= []; }
}

/** Batch-load associations, so `includes`/`preload` cost one query per step rather than one per row. */
export function preload(records: Base[], specs: any[]) {
  if (!records.length) return;
  for (const a of specs) {
    if (Array.isArray(a)) { preload(records, a); continue; }
    if (a instanceof RHash || isPlain(a)) { for (const [k, v] of asHash(a).entries()) { preload(records, [k]); preload(records.flatMap((r) => c.toArray(targetOf(r, nameOf(k)))), [v].flat()); } continue; }
    const name = nameOf(a), r: Reflection = records[0].klass().reflect(name);
    const todo = records.filter((x) => !x.assoc.has(name));
    if (!todo.length) continue;
    if (r.opts.through) {
      const thr = r.through()!, src = r.source();
      preload(todo, [thr.name()]);
      const mids = todo.flatMap((x) => c.toArray(targetOf(x, thr.$name)) as Base[]);
      preload(mids, [src.name()]);
      for (const x of todo) { const out = c.toArray(targetOf(x, thr.$name)).flatMap((m: Base) => c.toArray(targetOf(m, src.$name))); setTarget(x, r, r.many ? out : out[0] ?? null); }
      continue;
    }
    const pairs = r.keyPairs();
    if (pairs.length > 1) continue; // composite keys fall back to lazy loading
    const [l, rk] = pairs[0];
    const keys = c.Arr.uniq(todo.map((x) => x.read(l)).filter((v) => !isNil(v)));
    let rel = new Relation(r.klass());
    if (r.scope) rel = c.instance_exec(rel, r.scope);
    const found: any[] = keys.length ? rel.where(c.hash([Symbol.for(rk), keys])).records() : [];
    const idx = new Map<any, any[]>();
    for (const f of found) { const k = c.to_s(f.read(rk)); (idx.get(k) ?? idx.set(k, []).get(k)!).push(f); }
    for (const x of todo) { const m = idx.get(c.to_s(x.read(l))) ?? []; setTarget(x, r, r.many ? m : m[0] ?? null); }
  }
}
const targetOf = (r: Base, name: string) => { const t = r.assoc.get(name); return t instanceof Association ? t.records() : t; };
export function setTarget(owner: Base, r: Reflection, v: any) { if (r.many) { const a = Association.for(owner, r); a.loaded = v; owner.assoc.set(r.$name, a); } else owner.assoc.set(r.$name, v); }

// ---------------------------------------------------------------- errors
export class Errors extends RObject {
  list: [string, string, any][] = []; // attribute, message, code
  add(attr: any, msg: any = Symbol.for("invalid"), code: any = msg) { this.list.push([nameOf(attr), typeof msg === "symbol" ? { blank: "can't be blank", taken: "has already been taken", invalid: "is invalid", required: "must exist" }[msg.description as "blank"] ?? msg.description! : msg, code]); return this; }
  full_messages() { return this.list.map(([a, m]) => (a === "base" ? m : `${c.Str.humanize(a)} ${m}`)); }
  empty_q() { return this.list.length === 0; } any_q() { return !this.empty_q(); } count() { return this.list.length; } size() { return this.list.length; }
  at(k: any) { return this.list.filter((x) => x[0] === nameOf(k)).map((x) => x[1]); }
  clear() { this.list = []; } include_q(k: any) { return this.at(k).length > 0; } key_q(k: any) { return this.include_q(k); }
  messages() { return Arr.index_with(c.Arr.uniq(this.list.map((x) => Symbol.for(x[0]))), (k: any) => this.at(k)); }
}

// ---------------------------------------------------------------- base
const byTable = new Map<string, any>();
const modelForTable = (t: string) => byTable.get(t) ?? null;
const tableColumns = (t: string): Column[] | null => { try { return connection().columns(t); } catch (e) { if (e instanceof StatementInvalid) return null; throw e; } };

export class Base extends RObject {
  // Relation methods callable on the class; defined in a loop below.
  declare static where: { <T>(this: new () => T): WhereChain<T>; <T>(this: new () => T, a: any, ...b: any[]): Relation<T> };
  declare static none: <T>(this: new () => T, ...a: any[]) => Relation<T>;
  declare static order: <T>(this: new () => T, ...a: any[]) => Relation<T>;
  declare static reorder: <T>(this: new () => T, ...a: any[]) => Relation<T>;
  declare static limit: <T>(this: new () => T, ...a: any[]) => Relation<T>;
  declare static offset: <T>(this: new () => T, ...a: any[]) => Relation<T>;
  declare static distinct: <T>(this: new () => T, ...a: any[]) => Relation<T>;
  declare static select: <T>(this: new () => T, ...a: any[]) => Relation<T>;
  declare static group: <T>(this: new () => T, ...a: any[]) => Relation<T>;
  declare static having: <T>(this: new () => T, ...a: any[]) => Relation<T>;
  declare static joins: <T>(this: new () => T, ...a: any[]) => Relation<T>;
  declare static left_joins: <T>(this: new () => T, ...a: any[]) => Relation<T>;
  declare static left_outer_joins: <T>(this: new () => T, ...a: any[]) => Relation<T>;
  declare static preload: <T>(this: new () => T, ...a: any[]) => Relation<T>;
  declare static includes: <T>(this: new () => T, ...a: any[]) => Relation<T>;
  declare static eager_load: <T>(this: new () => T, ...a: any[]) => Relation<T>;
  declare static references: <T>(this: new () => T, ...a: any[]) => Relation<T>;
  declare static merge: <T>(this: new () => T, ...a: any[]) => Relation<T>;
  declare static unscoped: <T>(this: new () => T, ...a: any[]) => Relation<T>;
  declare static create: <T>(this: new () => T, ...a: any[]) => T;
  declare static create_bang: <T>(this: new () => T, ...a: any[]) => T;
  declare static find_by_bang: <T>(this: new () => T, ...a: any[]) => T;
  declare static find_or_create_by: <T>(this: new () => T, ...a: any[]) => T;
  declare static find_or_create_by_bang: <T>(this: new () => T, ...a: any[]) => T;
  declare static find_or_initialize_by: <T>(this: new () => T, ...a: any[]) => T;
  declare static first_bang: <T>(this: new () => T, ...a: any[]) => T;
  declare static find: { <T>(this: new () => T, id: any): T; <T>(this: new () => T, ...ids: any[]): any };
  declare static find_by: <T>(this: new () => T, ...a: any[]) => T | null;
  declare static to_a: <T>(this: new () => T) => T[];
  declare static first: (...a: any[]) => any;
  declare static last: (...a: any[]) => any;
  declare static take: (...a: any[]) => any;
  declare static exists_q: (...a: any[]) => any;
  declare static any_q: (...a: any[]) => any;
  declare static empty_q: (...a: any[]) => any;
  declare static count: (...a: any[]) => any;
  declare static minimum: (...a: any[]) => any;
  declare static maximum: (...a: any[]) => any;
  declare static average: (...a: any[]) => any;
  declare static sum: (...a: any[]) => any;
  declare static pluck: (...a: any[]) => any;
  declare static pick: (...a: any[]) => any;
  declare static ids: (...a: any[]) => any;
  declare static delete_all: (...a: any[]) => any;
  declare static destroy_all: (...a: any[]) => any;
  declare static update_all: (...a: any[]) => any;
  declare static find_each: (...a: any[]) => any;
  declare static in_batches: (...a: any[]) => any;
  declare static map: (...a: any[]) => any;
  declare static each: (...a: any[]) => any;
  declare static size: (...a: any[]) => any;
  declare static before_validation: (...ms: any[]) => void;
  declare static before_save: (...ms: any[]) => void;
  declare static after_save: (...ms: any[]) => void;
  declare static before_create: (...ms: any[]) => void;
  declare static after_create: (...ms: any[]) => void;
  declare static before_update: (...ms: any[]) => void;
  declare static after_update: (...ms: any[]) => void;
  declare static before_destroy: (...ms: any[]) => void;
  declare static after_destroy: (...ms: any[]) => void;
  attrs = new Map<string, any>();
  orig = new Map<string, any>();
  assoc = new Map<string, any>();
  persisted = false;
  destroyed = false;
  $err = new Errors();

  // ---- class level
  static inherited(k: any) { k.$refl = new Map(this.$refl ?? []); k.$scopes = new Map((this as any).$scopes ?? []); k.$validations = [...((this as any).$validations ?? [])]; k.$callbacks = [...((this as any).$callbacks ?? [])]; }
  static $refl: Map<string, Reflection>;
  static $ready: any;
  static abstract_q(this: any) { return Object.hasOwn(this, "$abstract") && this.$abstract; }
  static primary_abstract_class(this: any) { this.$abstract = true; }
  static set_abstract_class(this: any, v: any) { this.$abstract = v; }
  static abstract_class_q(this: any) { return this.abstract_q(); }
  static table_name(this: any): string { return this.$table ?? (this.$table = pluralize(underscore(className(this)).replace(/\//g, "_"))); }
  static set_table_name(this: any, n: any) { this.$table = nameOf(n); }
  static set_primary_key(this: any, k: any) { this.$pk = nameOf(k); }
  static pk(this: any): string { if (!Object.hasOwn(this, "$pk")) { const ks = connection().primaryKey(this.table_name()); this.$pk = ks.length === 1 ? ks[0] : this.column("id") ? "id" : ks[0] ?? null; } return this.$pk; }
  static primary_key(this: any) { return this.pk(); }
  static columns(this: any): Column[] { this.load_schema(); return connection().columns(this.table_name()); }
  static column(this: any, n: string): Column | undefined { return connection().columns(this.table_name()).find((x) => x.name === n); }
  static column_names(this: any) { return this.columns().map((x: Column) => x.name); }
  static attribute_names(this: any) { return this.column_names(); }
  static load_schema(this: any) {
    if (Object.hasOwn(this, "$ready") && this.$ready === conn) return;
    this.$ready = conn;
    byTable.set(this.table_name(), this);
    for (const { name: n } of connection().columns(this.table_name())) {
      const def = (k: string, f: Fn) => { if (!(k in this.prototype)) c.defOnce(this.prototype, k, f); };
      def(mangle(n), function (this: Base) { return this.read(n); });
      def("set_" + n, function (this: Base, v: any) { return this.write(n, v); });
      def(n + "_q", function (this: Base) { const v = this.read(n); return typeof v === "number" ? v !== 0 : !c.Kernel.blank_q(v); });
      def(n + "_in_database", function (this: Base) { return (this.orig.has(n) ? this.orig.get(n) : this.read(n)) ?? null; });
      def(n + "_was", function (this: Base) { return this.orig.get(n) ?? null; });
      def(n + "_changed_q", function (this: Base) { return !eq(this.orig.get(n), this.read(n)); });
    }
  }
  static instantiate(this: any, cols: string[], row: any[]) { this.load_schema(); const o = new this(); cols.forEach((k, i) => { o.attrs.set(k, row[i]); o.orig.set(k, row[i]); }); o.persisted = true; return o; }
  static allocate(this: any) { this.load_schema(); const o = new this(); for (const col of this.columns()) o.attrs.set(col.name, staticDefault(col)); return o; }
  static reflections_map(this: any): Map<string, Reflection> { return this.$refl; }
  static reflections(this: any) { const h = new RHash(); for (const [k, v] of this.$refl) h.set(k, v); return h; }
  static reflect_on_association(this: any, n: any) { return this.$refl.get(nameOf(n)) ?? null; }
  static reflect(this: any, n: string): Reflection { return this.$refl.get(n) ?? c.raise(ActiveRecordError, `Association named '${n}' was not found on ${className(this)}; perhaps you misspelled it?`); }
  static $scopes_for(this: any, n: string): Fn | null { return this.$scopes?.get(n) ?? null; }

  static macro(this: any, macro: Macro, name: any, a: any, b: any) {
    const n = nameOf(name), scope = typeof a === "function" ? a : null, opts = { ...((scope ? b : a) ?? {}) };
    const r = new Reflection(macro, n, scope, opts, this);
    this.$refl.set(n, r);
    const P = this.prototype, m = mangle(n);
    if (macro === "has_many") {
      c.defOnce(P, m, function (this: Base) { let t = this.assoc.get(n); if (!t) this.assoc.set(n, (t = Association.for(this, r))); return t; });
      c.defOnce(P, "set_" + n, function (this: Base, v: any[]) { this.assoc.set(n, null); const t = Association.for(this, r); t.loaded = []; this.assoc.set(n, t); v.forEach((x) => t.shl(x)); return v; });
      c.defOnce(P, singularize(n) + "_ids", function (this: any) { const t = this[m](); return t.loaded ? t.loaded.map((x: any) => x.id()) : t.ids(); });
    } else {
      c.defOnce(P, m, function (this: Base) {
        if (this.assoc.has(n)) return this.assoc.get(n);
        const nullKey = r.steps()[0].keyPairs().some(([l]) => isNil(this.read(l)));
        const v = nullKey ? null : Association.for(this, r).limit(1).records()[0] ?? null;
        this.assoc.set(n, v);
        return v;
      });
      c.defOnce(P, "set_" + n, function (this: Base, v: any) { if (macro === "belongs_to") for (const [l, k] of r.keyPairs()) this.write(l, isNil(v) ? null : v.read(k)); this.assoc.set(n, v); return v; });
      c.defOnce(P, "reload_" + n, function (this: any) { this.assoc.delete(n); return this[m](); });
      if (macro === "belongs_to" && !truthy(opts.optional) && opts.required !== false) this.$validations.push((x: any) => { if (isNil(x[m]())) x.$err.add(n, Symbol.for("required")); });
    }
  }
  static belongs_to(this: any, n: any, a?: any, b?: any) { this.macro("belongs_to", n, a, b); }
  static has_many(this: any, n: any, a?: any, b?: any) { this.macro("has_many", n, a, b); }
  static has_one(this: any, n: any, a?: any, b?: any) { this.macro("has_one", n, a, b); }
  static scope(this: any, name: any, fn: Fn) { const n = nameOf(name); this.$scopes.set(n, fn); c.defOnce(this, mangle(n), function (this: any, ...a: any[]) { return this.all().method_missing(Symbol.for(n), ...a); }); }
  static delegate(this: any, ...a: any[]) { c.delegate(this, ...a); }
  static validates(this: any, ...args: any[]) {
    const o = args.pop(), P: any = Object.fromEntries(Object.entries(o).map(([k, x]) => [k, x instanceof RHash ? c.hashToKw(x) : x]));
    for (const k of Object.keys(o)) if (!["uniqueness", "presence", "inclusion", "length", "numericality", "format", "allow_nil", "allow_blank"].includes(k)) throw exc(c.NotImplementedError, `validates ${k}:`);
    for (const n of args.map(nameOf)) this.$validations.push((x: any) => {
      const v = x.read(n);
      if (P.allow_nil && isNil(v)) return;
      if (P.allow_blank && c.Kernel.blank_q(v)) return;
      if (truthy(P.presence) && c.Kernel.blank_q(v)) x.$err.add(n, Symbol.for("blank"));
      if (truthy(P.uniqueness)) { let r = this.all().where(c.hash([Symbol.for(n), v])); const sc = P.uniqueness.scope; for (const s of sc ? [sc].flat() : []) r = r.where(c.hash([s, x.read(nameOf(s))])); if (x.persisted) r = r.where().not(c.hash([Symbol.for(this.pk()), x.id()])); if (r.exists_q()) x.$err.add(n, Symbol.for("taken")); }
      if (P.inclusion && !truthy(call(P.inclusion.in ?? P.inclusion, "include?", [v]))) x.$err.add(n, "is not included in the list", "inclusion");
      if (P.length) { const l = (v ?? "").length; if (P.length.minimum !== undefined && l < P.length.minimum) x.$err.add(n, `is too short (minimum is ${P.length.minimum} characters)`, "too_short"); if (P.length.maximum !== undefined && l > P.length.maximum) x.$err.add(n, `is too long (maximum is ${P.length.maximum} characters)`, "too_long"); }
      if (P.numericality && typeof v !== "number") x.$err.add(n, "is not a number", "not_a_number");
      if (P.format && !P.format.with.test(c.to_s(v))) x.$err.add(n, Symbol.for("invalid"));
    });
  }
  static validate(this: any, ...ms: any[]) { for (const m of ms) this.$validations.push((x: any) => (typeof m === "function" ? m.call(x, x) : call(x, nameOf(m)))); }
  static callback(this: any, on: string, ms: any[]) { for (const m of ms) if (typeof m === "function" || typeof m === "symbol") this.$callbacks.push([on, m]); else throw exc(c.NotImplementedError, `conditional ${on} callbacks`); }
  static all<T>(this: new () => T): Relation<T>;
  static all(this: any): Relation { this.load_schema(); return new Relation(this); }
  static connection() { return connection(); }
  static transaction(...a: any[]) {
    const f = a.at(-1), depth = txDepth++;
    const sp = `rs_${depth}`;
    connection().query(depth ? `SAVEPOINT ${sp}` : "BEGIN");
    try { const r = f(); connection().query(depth ? `RELEASE SAVEPOINT ${sp}` : "COMMIT"); return r; }
    catch (e) { connection().query(depth ? `ROLLBACK TO SAVEPOINT ${sp}` : "ROLLBACK"); if (e instanceof Rollback) return null; throw e; }
    finally { txDepth--; }
  }

  // ---- instance level
  klass(): any { return this.constructor; }
  initialize(a: any = {}) { this.assign_attributes(a); }
  assign_attributes(a: any) { for (const [k, v] of asHash(a).entries()) { const set = "set_" + nameOf(k); if (typeof (this as any)[set] !== "function") throw exc(UnknownAttributeError, `unknown attribute '${nameOf(k)}' for ${className(this.klass())}.`); (this as any)[set](v); } }
  set_attributes(a: any) { this.assign_attributes(a); }
  read(n: any): any { const v = this.attrs.get(nameOf(n)); return v === undefined ? null : v; }
  write(n: any, v: any) { const k = nameOf(n); this.attrs.set(k, cast(v, this.klass().column(k))); for (const [an, r] of this.klass().$refl) if (r.macro === "belongs_to" && this.assoc.has(an) && [r.foreign_key()].flat().includes(k)) this.assoc.delete(an); return v; }
  at(n: any) { return this.read(n); } set_at(n: any, v: any) { return this.write(n, v); }
  read_attribute(n: any) { return this.read(n); } write_attribute(n: any, v: any) { return this.write(n, v); }
  has_attribute_q(n: any) { return this.attrs.has(nameOf(n)); }
  id(): any { return this.read(this.klass().pk()); }
  set_id(v: any) { return this.write(this.klass().pk(), v); }
  attributes() { const h = new RHash(); for (const [k, v] of this.attrs) h.set(k, v); return h; }
  as_json() { return this.attributes(); }
  errors() { return this.$err; }
  new_record_q() { return !this.persisted && !this.destroyed; } persisted_q() { return this.persisted; } destroyed_q() { return this.destroyed; }
  changed() { return [...this.attrs.keys()].filter((k) => !eq(this.attrs.get(k), this.orig.get(k) ?? null)); }
  changed_q() { return this.changed().length > 0; }
  valid_q() { this.$err.clear(); this.fire("before_validation"); for (const v of this.klass().$validations) v(this); return this.$err.empty_q(); }
  validate() { return this.valid_q(); } invalid_q() { return !this.valid_q(); }
  private fire(on: string) { for (const [k, m] of this.klass().$callbacks) if (k === on) typeof m === "function" ? m.call(this, this) : call(this, nameOf(m)); }
  save(o: any = {}) {
    if (o.validate !== false && !this.valid_q()) return false;
    return Base.transaction(() => { this.fire("before_save"); this.persisted ? this.update_row() : this.insert_row(); this.fire("after_save"); return true; });
  }
  save_bang(o: any = {}) { if (!this.save(o)) throw exc(RecordInvalid, `Validation failed: ${this.$err.full_messages().join(", ")}`); return true; }
  private insert_row() {
    this.fire("before_create");
    const K = this.klass(), now = c.Time.now();
    for (const t of ["created_at", "updated_at"]) if (K.column(t) && isNil(this.read(t))) this.write(t, now);
    const cols = K.columns().filter((x: Column) => !(isNil(this.read(x.name)) && (x.default !== null || x.name === K.pk())));
    const r = connection().query(`INSERT INTO ${q(K.table_name())} ${cols.length ? `(${cols.map((x: Column) => q(x.name)).join(", ")}) VALUES (${cols.map((x: Column) => colLit(this.read(x.name), x)).join(", ")})` : "DEFAULT VALUES"} RETURNING *`);
    r.columns.forEach((k, i) => { this.attrs.set(k, r.rows[0][i]); this.orig.set(k, r.rows[0][i]); });
    this.persisted = true;
    this.touchParents();
    this.fire("after_create");
  }
  private pkWhere(): string {
    const K = this.klass();
    if (!K.pk()) throw exc(ActiveRecordError, `${K.table_name()} has no primary key`);
    return `${q(K.pk())} = ${colLit(this.orig.get(K.pk()) ?? this.id(), K.column(K.pk()))}`;
  }
  private update_row() {
    this.fire("before_update");
    const K = this.klass(), ch = this.changed();
    if (!ch.length) return;
    if (K.column("updated_at") && !ch.includes("updated_at")) { this.write("updated_at", c.Time.now()); ch.push("updated_at"); }
    connection().query(`UPDATE ${q(K.table_name())} SET ${ch.map((k) => `${q(k)} = ${colLit(this.read(k), K.column(k))}`).join(", ")} WHERE ${this.pkWhere()}`);
    for (const k of ch) this.orig.set(k, this.read(k));
    this.touchParents();
    this.fire("after_update");
  }
  private touchParents() { for (const [n, r] of this.klass().$refl) if (r.macro === "belongs_to" && truthy(r.opts.touch)) (this as any)[mangle(n)]()?.touch(); }
  touch() { if (this.klass().column("updated_at")) { const t = c.Time.now(); connection().query(`UPDATE ${q(this.klass().table_name())} SET "updated_at" = ${lit(t)} WHERE ${this.pkWhere()}`); this.attrs.set("updated_at", t); this.orig.set("updated_at", t); } return true; }
  update(a: any) { this.assign_attributes(a); return this.save(); }
  update_bang(a: any) { this.assign_attributes(a); return this.save_bang(); }
  update_attributes(a: any) { return this.update(a); }
  update_columns(a: any) { new Relation(this.klass()).where(c.hash([Symbol.for(this.klass().pk()), this.id()])).update_all(a); for (const [k, v] of asHash(a).entries()) { this.write(k, v); this.orig.set(nameOf(k), this.read(k)); } return true; }
  update_column(k: any, v: any) { return this.update_columns(c.hash([k, v])); }
  destroy() {
    return Base.transaction(() => {
      this.fire("before_destroy");
      for (const [n, r] of this.klass().$refl) {
        const d = r.opts.dependent && nameOf(r.opts.dependent);
        if (!d) continue;
        const t = (this as any)[mangle(n)]();
        if (d === "destroy") (r.many ? t.records() : c.toArray(t)).forEach((x: any) => x.destroy());
        else if (d === "delete_all" || d === "delete") new Relation(r.klass()).where(c.hash(...r.keyPairs().map(([l, k]: any): any => [Symbol.for(k), this.read(l)] as [any, any]))).delete_all();
        else if (d === "nullify") new Relation(r.klass()).where(c.hash(...r.keyPairs().map(([l, k]: any): any => [Symbol.for(k), this.read(l)] as [any, any]))).update_all(c.hash(...r.keyPairs().map(([, k]: any): any => [k, null] as [any, any])));
        else throw exc(c.NotImplementedError, `dependent: :${d}`);
      }
      if (this.persisted) this.delete();
      this.fire("after_destroy");
      return this;
    });
  }
  destroy_bang() { return this.destroy(); }
  delete() {
    const K = this.klass();
    // Join tables without a primary key are matched on every column.
    const w = K.pk() ? this.pkWhere() : K.columns().map((x: Column) => (isNil(this.read(x.name)) ? `${q(x.name)} IS NULL` : `${q(x.name)} = ${colLit(this.read(x.name), x)}`)).join(" AND ");
    connection().query(`DELETE FROM ${q(K.table_name())} WHERE ${w}`);
    this.persisted = false; this.destroyed = true;
    return this;
  }
  reload() { const f = this.klass().all().find(this.id()); this.attrs = f.attrs; this.orig = f.orig; this.assoc.clear(); return this; }
  association(n: any) { const r = this.klass().reflect(nameOf(n)); return { set: (v: any) => setTarget(this, r, v) }; }
  eql(o: any) { return o instanceof Base && o.constructor === this.constructor && !isNil(this.id()) && eq(this.id(), o.id()); }
  hash_key() { return `AR${className(this.klass())}#${c.to_s(this.id())}`; }
  dup() { const o = this.klass().allocate(); for (const [k, v] of this.attrs) if (k !== this.klass().pk()) o.attrs.set(k, v); return o; }
  to_param() { return isNil(this.id()) ? null : c.to_s(this.id()); }
  inspect() { return `#<${className(this.klass())} ${[...this.attrs].map(([k, v]) => `${k}: ${c.inspect(v)}`).join(", ")}>`; }
}
class UnknownAttributeError extends ActiveRecordError {}
let txDepth = 0;
for (const cb of ["before_validation", "before_save", "after_save", "before_create", "after_create", "before_update", "after_update", "before_destroy", "after_destroy"]) (Base as any)[cb] = function (this: any, ...ms: any[]) { this.callback(cb, ms); };
for (const m of ["where", "none", "find", "find_by", "find_by_bang", "first", "first_bang", "last", "take", "exists_q", "any_q", "empty_q", "count", "minimum", "maximum", "average", "sum", "pluck", "pick", "ids", "order", "reorder", "limit", "offset", "distinct", "select", "group", "having", "joins", "left_joins", "left_outer_joins", "preload", "includes", "eager_load", "references", "create", "create_bang", "find_or_create_by", "find_or_create_by_bang", "find_or_initialize_by", "delete_all", "destroy_all", "update_all", "find_each", "in_batches", "to_a", "map", "each", "size", "merge", "unscoped"])
  if (!Object.hasOwn(Base, m)) (Base as any)[m] = function (this: any, ...a: any[]) { const r = this.all(); return typeof r[m] === "function" ? r[m](...a) : r.method_missing(Symbol.for(m), ...a); };

/** Column defaults Rails would show on an unsaved record; database functions stay nil. */
function staticDefault(x: Column): any {
  const d = x.default;
  if (d === null) return null;
  const m = /^'((?:[^']|'')*)'::/.exec(d);
  if (m) return x.array ? [] : cast(m[1].replace(/''/g, "'"), x);
  if (/^(true|false|-?\d+(\.\d+)?)$/.test(d)) return cast(d, x);
  return null;
}

// ---------------------------------------------------------------- schema.rb
const TYPES: Record<string, string> = { string: "character varying", text: "text", integer: "integer", bigint: "bigint", float: "double precision", decimal: "numeric", boolean: "boolean", date: "date", datetime: "timestamp(6) without time zone", timestamp: "timestamp(6) without time zone", timestamptz: "timestamptz", time: "time", uuid: "uuid", json: "json", jsonb: "jsonb", binary: "bytea", inet: "inet", citext: "citext" };
export class TableDef extends RObject {
  cols: string[] = []; indexes: [any[], any][] = [];
  add(type: string, name: any, o: any = {}) {
    const base = type === "string" && o.limit ? `varchar(${o.limit})` : type === "decimal" && o.precision ? `numeric(${o.precision}, ${o.scale ?? 0})` : type === "integer" && o.limit === 8 ? "bigint" : TYPES[type];
    const dflt = o.default === undefined || o.default === null ? "" : ` DEFAULT ${typeof o.default === "function" ? o.default() : Array.isArray(o.default) ? "'{}'" : o.default instanceof RHash ? quote(c.to_json(o.default)) : lit(o.default)}`;
    this.cols.push(`${q(nameOf(name))} ${base}${o.array ? "[]" : ""}${dflt}${o.null === false ? " NOT NULL" : ""}`);
  }
  index(cols: any, o: any = {}) { this.indexes.push([[cols].flat(), o]); }
  method_missing(n: symbol, ...a: any[]): any { if (!TYPES[n.description!]) throw exc(c.NotImplementedError, `schema column type ${n.description}`); const o = isPlain(a.at(-1)) ? a.pop() : {}; for (const x of a) this.add(n.description!, x, o); return null; }
}
export class Schema extends RObject {
  static at(_v: any) { return this; }
  static define(...a: any[]) { const f = a.at(-1); f.call(new Schema()); connection().forgetSchema(); }
  enable_extension(n: string) { if (!/plpgsql/.test(n)) connection().exec(`CREATE EXTENSION IF NOT EXISTS ${q(n.replace(/^.*\./, ""))}`); }
  create_table(name: any, o: any, f: Fn) {
    if (typeof o === "function") { f = o; o = {}; }
    const t = new TableDef(), n = nameOf(name), pk = o.primary_key;
    if (Array.isArray(pk)) t.cols.push(`PRIMARY KEY (${pk.map((k: any) => q(nameOf(k))).join(", ")})`);
    else if (o.id !== false) { const ty = o.id ? nameOf(o.id) : "bigint"; const d = o.default === undefined ? (ty === "bigint" ? null : ty === "uuid" ? " DEFAULT gen_random_uuid()" : "") : ` DEFAULT ${typeof o.default === "function" ? o.default() : lit(o.default)}`; t.cols.push(`${q(pk ? nameOf(pk) : "id")} ${d === null ? "bigserial" : TYPES[ty] + d} PRIMARY KEY`); }
    f?.(t);
    connection().exec(`CREATE TABLE ${q(n)} (${t.cols.join(", ")})`);
    for (const [cs, io] of t.indexes) this.add_index(n, cs, io);
  }
  add_index(t: any, cs: any, o: any = {}) { connection().exec(`CREATE ${o.unique ? "UNIQUE " : ""}INDEX ${q(nameOf(o.name ?? `index_${nameOf(t)}_on_${[cs].flat().map(nameOf).join("_and_")}`))} ON ${q(nameOf(t))} USING ${o.using ? nameOf(o.using) : "btree"} (${[cs].flat().map((k: any) => (typeof k === "string" && /\W/.test(k) ? k : q(nameOf(k)))).join(", ")})${o.where ? " WHERE " + o.where : ""}`); }
  add_foreign_key(a: any, b: any, o: any = {}) { const cs = [o.column ?? singularize(nameOf(b)) + "_id"].flat(), ps = [o.primary_key ?? "id"].flat(); connection().exec(`ALTER TABLE ${q(nameOf(a))} ADD FOREIGN KEY (${cs.map((x: any) => q(nameOf(x))).join(", ")}) REFERENCES ${q(nameOf(b))} (${ps.map((x: any) => q(nameOf(x))).join(", ")})${o.on_delete ? ` ON DELETE ${{ cascade: "CASCADE", nullify: "SET NULL", restrict: "RESTRICT" }[nameOf(o.on_delete) as "cascade"]}` : ""}`); }
  create_view(n: any, o: any) { connection().exec(`CREATE ${o.materialized ? "MATERIALIZED " : ""}VIEW ${q(nameOf(n))} AS ${o.sql_definition}`); }
}
export const ActiveRecord = { Base, Relation, RecordNotFound, RecordInvalid, RecordNotSaved, Rollback, RecordNotUnique, StatementInvalid, ActiveRecordError, Schema, Migration: { maintain_test_schema_bang() {} } };
register("ActiveRecord::Base", Base);
