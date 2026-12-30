// What the compiler knows about Rails, Graphiti and core-library call shapes:
// which blocks rebind `self`, what blocks receive, and what calls return.
import { type Ty, ANY, NIL, STR, INT, BOOL, FLOAT, arr, opt, inst, bare, same } from "./types.ts";
import { type Emitter, type Self, type E } from "./emit.ts";
import { kind, args, kwargs, symOrStr, runtimeConst } from "./project.ts";
import { constName } from "./sorbet.ts";
import { singularize, classify } from "../runtime/names.ts";

/** DSL calls whose block contains further DSL calls (as opposed to ordinary code). */
export const DSL = new Set(["filter", "belongs_to", "has_many", "has_one", "many_to_many", "polymorphic_belongs_to", "stat", "draw", "scope", "namespace", "resources", "resource", "define", "describe", "context", "class_eval", "class_exec", "included", "shared_examples", "shared_context", "constraints", "configure", "concern"]);
const RELS = new Set(["belongs_to", "has_many", "has_one", "many_to_many"]);

export function modelOf(em: Emitter, resource: string | undefined): string | null {
  if (!resource) return null;
  const n = em.p.classes.get(resource)?.model ?? resource.replace(/Resource$/, "");
  return em.isModel(n) ? n : null;
}
const isResource = (em: Emitter, c?: string) => !!c && em.p.isA(c, "Graphiti::Resource");

/** Returns the new `self` if the callee rebinds it, or null if the block keeps the lexical one. */
export function blockSelf(em: Emitter, name: string, call: any, lambda: boolean, recv?: E): Self | null {
  const cur = em.self, cls = cur.cls?.name;
  const mk = (ty: Ty, dsl: boolean, x: Partial<Self> = {}): Self => ({ ty, dsl, code: "this", cls: null, ...x });
  if (call.receiver) {
    if (name === "draw") return mk(inst("Mapper"), true, { ts: "rb.Mapper" });
    if (name === "define" && /Schema/.test(em.src(call.receiver))) return mk(inst("Schema"), true, { ts: "rb.Schema" });
    if (["class_eval", "class_exec"].includes(name)) return mk(ANY, true, { ts: "any" });
    if (["instance_eval", "instance_exec"].includes(name)) return mk(recv?.t ?? ANY, false, { ts: "any" });
    if (name === "describe" && constName(call.receiver) === "RSpec") return mk(ANY, true, { ts: "any" });
    if (name === "new" && ["Struct", "Class", "Parslet::Transform"].includes(constName(call.receiver) ?? "")) return mk(ANY, true, { ts: "any" });
    if (name === "configure" && /Rails\.application/.test(em.src(call.receiver))) return mk(ANY, false, { ts: "any" });
    return null;
  }
  if (!cur.dsl) return null;
  if (isResource(em, cls) && cur.ty.k === "class") {
    const model = modelOf(em, cls), mt = model ? inst(model) : ANY;
    if (name === "attribute" || name === "extra_attribute") return mk(inst("SerializerContext"), false, { ivars: new Map([["@object", mt]]), resource: cls, ts: `rb.SerializerContext<${em.ts(mt)}, ${cur.cls!.exportName}>` });
    if (name === "filter") return mk(ANY, true, { resourceCls: cls, ts: "any" } as any);
    if (RELS.has(name)) return mk(inst("Sideload"), true, { resourceCls: cls, target: symOrStr(args(call)[0]), ts: "any" } as any);
    if (["sort", "paginate", "default_filter"].includes(name)) return mk(inst(cls!), false, { cls: cur.cls, ts: cur.cls!.exportName });
    if (name === "link") return mk(inst(cls!), false, { cls: cur.cls, ts: cur.cls!.exportName });
  }
  const rc = (cur as any).resourceCls as string | undefined;
  if (rc) {
    if (name === "link" || name === "params") return null; // called without rebinding, so self stays the sideload
    if (["scope", "assign", "assign_each", "pre_load"].includes(name)) return mk(inst("Sideload"), false, { ts: "any" });
    return mk(inst(rc), false, { cls: em.p.classes.get(rc) ?? null, ts: em.ts(inst(rc)) }); // filter operators
  }
  if (cur.ty.k === "class" && em.isModel(cur.ty.name)) {
    if (name === "scope") return mk({ k: "rel", model: cur.ty.name }, false, { ts: em.ts({ k: "rel", model: cur.ty.name }) });
    if (RELS.has(name)) { const t = em.p.assocTarget(cur.ty.name, symOrStr(args(call)[0]) ?? ""); return mk(t ? { k: "rel", model: t } : ANY, false, { ts: t ? em.ts({ k: "rel", model: t }) : "any" }); }
    return mk(inst(cur.ty.name), false, { cls: cur.cls, ts: "any" }); // callbacks, validations
  }
  if (cur.ty.k === "class" && em.p.isA(cur.ty.name, "ActionController::Base") && !lambda) return mk(inst(cur.ty.name), false, { cls: cur.cls, ts: "any" });
  if (cur.ty.k === "class" && em.p.isA(cur.ty.name, "Parslet::Parser")) return mk(inst(cur.ty.name), false, { cls: cur.cls, ts: cur.cls!.exportName });
  if (cur.ty.k === "inst" && cur.ty.name === "Schema") return null;
  if (cur.ty.k === "inst" && cur.ty.name === "Mapper") return mk(inst("Mapper"), true, { ts: "rb.Mapper" });
  if (lambda) return null;
  return mk(ANY, DSL.has(name), { ts: "any" });
}

export function blockParamTypes(em: Emitter, call: any, recv?: E): Ty[] {
  const name: string = call.name, cur = em.self, rc = (cur as any).resourceCls as string | undefined;
  if (!call.receiver || !recv) {
    if (rc) {
      const m = modelOf(em, rc), mt = m ? inst(m) : ANY;
      if (name === "link") return [mt];
      if (name === "assign") return [arr(mt), arr(ANY)];
      if (name === "assign_each") { const t = (cur as any).target && classify((cur as any).target); return [mt, t && em.isModel(t) ? arr(inst(t)) : arr(ANY)]; }
      if (cur.ty.k === "any") return [m ? { k: "rel", model: m } : ANY, ANY];
    }
    if (name === "link" && cur.cls && isResource(em, cur.cls.name)) { const m = modelOf(em, cur.cls.name); return [m ? inst(m) : ANY]; }
    if (name === "create_table") return [inst("TableDef")];
    return [];
  }
  const t = bare(recv.t);
  const el: Ty | null = t.k === "arr" ? t.of : t.k === "rel" ? inst(t.model) : null;
  if (el) {
    if (["each_with_index", "map_with_index"].includes(name)) return [el, INT];
    if (["inject", "reduce"].includes(name)) return [];
    if (["each_with_object"].includes(name)) return [el, ANY];
    if (["each", "map", "flat_map", "filter_map", "select", "filter", "reject", "find", "detect", "find_each", "any?", "all?", "none?", "sum", "sort_by", "min_by", "max_by", "group_by", "index_by", "to_h", "partition", "count", "uniq", "find_index", "take_while", "drop_while"].includes(name)) return el.k === "arr" ? [] : [el];
    if (["sort", "min", "max"].includes(name)) return [el, el];
  }
  if (t.k === "int" && name === "times") return [INT];
  if (t.k === "hash" && ["each", "each_pair", "select", "reject", "filter", "map", "filter_map", "sum"].includes(name)) return t.key.k === "any" ? [] : [t.key, t.val];
  return [];
}

const CHAIN = new Set(["where", "order", "joins", "left_joins", "left_outer_joins", "includes", "preload", "eager_load", "references", "limit", "offset", "distinct", "group", "having", "reorder", "all", "none", "not", "merge", "unscoped", "or", "rewhere", "reselect", "reverse_order", "load"]);
export function relationReturn(model: string, name: string, ar: { list: string[]; block: string | null; blkRet?: Ty }): Ty {
  const rel: Ty = { k: "rel", model }, one = inst(model);
  if (name === "where") return ar.list.length ? rel : ANY;
  if (CHAIN.has(name)) return rel;
  if (name === "select") return ar.block ? arr(one) : rel;
  if (["first", "last", "take"].includes(name)) return ar.list.length ? arr(one) : opt(one);
  if (name === "find") return ar.list.length === 1 ? one : ANY;
  if (name === "find_by") return opt(one);
  if (["new", "build", "create", "create!", "find_by!", "find_or_create_by", "find_or_create_by!", "find_or_initialize_by", "first!"].includes(name)) return one;
  if (["to_a", "records", "destroy_all", "reject", "filter", "sort_by"].includes(name)) return arr(one);
  if (["count", "size", "length", "delete_all", "update_all"].includes(name)) return name === "count" ? ANY : INT;
  if (["pluck", "ids"].includes(name)) return arr(ANY);
  if (["map", "filter_map", "flat_map"].includes(name)) return arr(ar.blkRet ?? ANY);
  if (["exists?", "any?", "empty?", "none?", "include?"].includes(name)) return BOOL;
  if (name === "table_name" || name === "to_sql") return STR;
  return ANY;
}
const RT: Record<string, string> = { "Rails.application": "Application", "Application.routes": "RouteSet", "Rails.logger": "Logger" };
const S_STR = new Set(["downcase", "upcase", "capitalize", "swapcase", "strip", "lstrip", "rstrip", "chomp", "chop", "squish", "gsub", "sub", "delete", "tr", "reverse", "unicode_normalize", "encode", "center", "ljust", "rjust", "truncate", "remove", "delete_prefix", "delete_suffix", "pluralize", "singularize", "underscore", "camelize", "classify", "humanize", "titleize", "parameterize", "dasherize", "tableize", "to_s", "dup", "concat"]);
export function builtinReturn(em: Emitter, t0: Ty, name: string, ar: { list: string[]; block: string | null; blkRet?: Ty }): Ty {
  void em;
  const t = t0;
  if (name.endsWith("?") && ["str", "arr", "int", "float", "hash", "date", "time"].includes(t.k)) return BOOL;
  if (t.k === "str") { if (S_STR.has(name)) return STR; if (["length", "size", "to_i", "ord", "bytesize"].includes(name)) return INT; if (name === "to_f") return FLOAT; if (["split", "chars", "lines"].includes(name)) return arr(STR); if (name === "to_sym") return { k: "sym" }; if (name === "index") return opt(INT); return ANY; }
  if (t.k === "int") return ["to_i", "abs", "succ", "pred"].includes(name) ? INT : name === "to_f" ? FLOAT : name === "to_s" ? STR : ANY;
  if (t.k === "class" || t.k === "inst") { const r = RT[`${t.name}.${name}`]; return r ? inst(r) : ANY; }
  if (t.k === "rel") return ANY;
  if (t.k === "arr") {
    const br = ar.blkRet ?? ANY;
    if (["select", "filter", "reject", "sort_by", "sort", "reverse", "uniq", "take", "drop", "take_while", "drop_while", "dup", "to_a", "rotate", "shuffle", "-", "minus"].includes(name)) return t;
    if (name === "compact") return arr(bare(t.of));
    if (name === "map" || name === "collect") return arr(br);
    if (name === "filter_map") return arr(bare(br));
    if (["flatten", "flat_map", "zip", "partition", "each_slice", "concat", "values_at"].includes(name)) return arr(ANY);
    if (["first", "last", "find", "detect", "sample", "min_by", "max_by"].includes(name)) return ar.list.length ? ANY : opt(t.of);
    if (name === "min" || name === "max") return ar.list.length ? ANY : opt(t.of);
    if (name === "sum") return t.of.k === "int" && !ar.block ? INT : ar.block && br.k === "int" ? INT : ANY;
    if (["length", "size", "count"].includes(name)) return INT;
    if (name === "join") return STR;
    if (["to_h", "group_by", "index_by", "tally"].includes(name)) return { k: "hash", key: ANY, val: ANY };
    if (name === "each" || name === "each_with_index") return t;
    return ANY;
  }
  if (t.k === "hash") { if (["keys", "values", "to_a"].includes(name)) return arr(name === "keys" ? t.key : name === "values" ? t.val : ANY); if (["length", "size"].includes(name)) return INT; if (["merge", "select", "reject", "slice", "except", "transform_values", "transform_keys", "compact", "dup"].includes(name)) return { k: "hash", key: ANY, val: ANY }; return ANY; }
  if (t.k === "date" || t.k === "time") return ["strftime", "iso8601", "to_s", "to_fs"].includes(name) ? STR : ["year", "month", "day"].includes(name) ? INT : ANY;
  return ANY;
}
void NIL; void same; void kind; void kwargs; void runtimeConst; void singularize;
