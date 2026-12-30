// Sorbet signatures (`sig { ... }`) and RBI files (hand-written or from Tapioca).
import type { Ty, Method } from "./types.ts";
import { ANY, STR, INT, FLOAT, BOOL, SYM, DATE, TIME, NIL, VOID, PROC, arr, opt, inst } from "./types.ts";

const PRIM: Record<string, Ty> = { String: STR, Integer: INT, Float: FLOAT, Symbol: SYM, NilClass: NIL, Date: DATE, Time: TIME, DateTime: TIME, "ActiveSupport::TimeWithZone": TIME, TrueClass: BOOL, FalseClass: BOOL, Proc: PROC, BigDecimal: FLOAT };
export const constName = (n: any): string | null => {
  const k = n?.constructor.name;
  if (k === "ConstantReadNode") return n.name;
  if (k === "ConstantPathNode") { const p = n.parent ? constName(n.parent) : ""; return p === null ? null : p ? `${p}::${n.name}` : n.name; }
  return null;
};
/** `Ids = T.type_alias { ... }`, by constant name; null when two aliases share a name. */
export const typeAliases = new Map<string, any>();
export function readAliases(n: any) {
  if (n.constructor.name === "ConstantWriteNode" && n.value.constructor.name === "CallNode" && n.value.name === "type_alias") typeAliases.set(n.name, typeAliases.has(n.name) ? null : n.value.block?.body?.body?.[0] ?? null);
  for (const c of n.compactChildNodes()) readAliases(c);
}
export function parseType(n: any): Ty {
  const c = constName(n);
  if (c) {
    const al = c.split("::").at(-1)!;
    if (typeAliases.has(al)) { const t = typeAliases.get(al); if (!t) return ANY; typeAliases.set(al, null); try { return parseType(t); } finally { typeAliases.set(al, t); } } // null meanwhile: recursive aliases
    if (c === "T::Boolean") return BOOL;
    // Tapioca's relation classes: Card::PrivateRelation, Card::PrivateCollectionProxy, ...
    const m = /^(.*)::Private\w*(Relation|CollectionProxy)$/.exec(c);
    if (m) return { k: "rel", model: m[1] };
    return PRIM[c] ?? inst(c);
  }
  if (n?.constructor.name !== "CallNode") return ANY;
  const recv = constName(n.receiver), args: any[] = n.arguments_?.arguments_ ?? [];
  if (recv === "T") {
    if (n.name === "nilable") return opt(parseType(args[0]));
    if (n.name === "class_of") { const t = parseType(args[0]); return t.k === "inst" ? { k: "class", name: t.name } : ANY; }
    if (n.name === "any") { const ts = args.map(parseType); return ts.every((t) => t.k === "bool") ? BOOL : ts.some((t) => t.k === "nil") && ts.length === 2 ? opt(ts.find((t) => t.k !== "nil")!) : ANY; }
    return ANY; // untyped, noreturn, self_type, attached_class, all, proc
  }
  if (n.name === "[]") {
    if (recv === "T::Array" || recv === "T::Enumerable") return arr(parseType(args[0]));
    if (recv === "T::Hash") return { k: "hash", key: parseType(args[0]), val: parseType(args[1]) };
    if (recv === "T::Class") return ANY;
  }
  return ANY;
}
export interface Sig { params: Map<string, Ty>; ret: Ty; abstract?: boolean }
/** Reads a `sig { ... }` / `sig do ... end` call. */
export function parseSig(call: any): Sig {
  const out: Sig = { params: new Map(), ret: ANY };
  let n = call.block?.body?.body?.[0];
  while (n?.constructor.name === "CallNode") {
    if (n.name === "void") out.ret = VOID;
    else if (n.name === "abstract") out.abstract = true;
    else if (n.name === "returns") out.ret = parseType(n.arguments_?.arguments_?.[0]);
    else if (n.name === "params") for (const e of n.arguments_?.arguments_?.[0]?.elements ?? []) out.params.set(e.key.unescaped.value, parseType(e.value));
    n = n.receiver;
  }
  return out;
}
export const isSig = (n: any) => n?.constructor.name === "CallNode" && n.name === "sig" && !n.receiver && n.block;

/** Method declarations of one RBI class/module body, keyed by the class they apply to. */
export function readRbi(program: any, add: (cls: string, isStatic: boolean, m: Method) => void, addSuper: (cls: string, sup: string | null, module: boolean) => void) {
  const walk = (body: any, path: string[], isStatic: boolean) => {
    let sig: Sig | null = null;
    for (const n of body?.body ?? []) {
      const k = n.constructor.name;
      if (isSig(n)) { sig = parseSig(n); continue; }
      if (k === "ClassNode" || k === "ModuleNode") {
        const name = constName(n.constantPath)!;
        // Tapioca groups DSL methods in Generated* modules that the class includes or extends.
        if (/^Generated/.test(name) || /^CommonRelationMethods$/.test(name)) walk(n.body, path, /RelationMethods$|^CommonRelation/.test(name));
        else if (!/^Private/.test(name)) { addSuper([...path, name].join("::"), k === "ClassNode" && n.superclass ? constName(n.superclass) : null, k === "ModuleNode"); walk(n.body, [...path, name], false); }
      } else if (k === "SingletonClassNode") walk(n.body, path, true);
      else if (k === "DefNode") {
        const p = n.parameters, req = (p?.requireds ?? []).map((x: any) => x.name), op = (p?.optionals ?? []).map((x: any) => x.name), kw = (p?.keywords ?? []).map((x: any) => x.name);
        add(path.join("::"), isStatic || !!n.receiver, { name: n.name, params: [...req, ...op], paramTys: [...req, ...op].map((x) => sig?.params.get(x) ?? null), kw, hasKw: kw.length > 0 || !!p?.keywordRest, ret: sig?.ret ?? null, source: "rbi", sigged: true });
      }
      sig = null;
    }
  };
  walk(program.statements, [], false);
}
