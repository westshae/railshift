// Compile-time types. They only ever choose between equivalent spellings of the
// same operation; `any` always falls back to full Ruby dispatch at runtime.
export type Ty =
  | { k: "any" | "nil" | "str" | "int" | "float" | "bool" | "sym" | "date" | "time" | "regex" | "void" | "proc" }
  | { k: "arr"; of: Ty } | { k: "hash"; key: Ty; val: Ty } | { k: "opt"; of: Ty }
  | { k: "inst"; name: string } | { k: "class"; name: string } | { k: "rel"; model: string };
export const ANY: Ty = { k: "any" }, NIL: Ty = { k: "nil" }, STR: Ty = { k: "str" }, INT: Ty = { k: "int" }, FLOAT: Ty = { k: "float" }, BOOL: Ty = { k: "bool" }, SYM: Ty = { k: "sym" }, DATE: Ty = { k: "date" }, TIME: Ty = { k: "time" }, PROC: Ty = { k: "proc" }, VOID: Ty = { k: "void" };
export const arr = (of: Ty): Ty => ({ k: "arr", of });
export const opt = (of: Ty): Ty => (of.k === "opt" || of.k === "any" || of.k === "nil" ? of : { k: "opt", of });
export const inst = (name: string): Ty => ({ k: "inst", name });
export const bare = (t: Ty): Ty => (t.k === "opt" ? t.of : t);
export const same = (a: Ty, b: Ty): boolean => JSON.stringify(a) === JSON.stringify(b);
export function join(a: Ty, b: Ty): Ty {
  if (same(a, b)) return a;
  if (a.k === "nil") return opt(b);
  if (b.k === "nil") return opt(a);
  if (same(bare(a), bare(b))) return opt(bare(a));
  return ANY;
}

export interface Method { name: string; params: string[]; paramTys: (Ty | null)[]; kw: string[]; hasKw: boolean; ret: Ty | null; source: "app" | "column" | "assoc" | "rbi" | "attr"; hasBlock?: boolean; sigged?: boolean; rest?: boolean; inferred?: Ty }
export interface Assoc { macro: string; name: string; className: string | null; through: string | null; source: string | null; polymorphic: boolean }
export interface ClassInfo {
  name: string; file: string | null; super: string | null; module: boolean; includes: string[];
  methods: Map<string, Method>; statics: Map<string, Method>; constants: Set<string>;
  table: string | null; assocs: Map<string, Assoc>; scopes: Set<string>; ivarTys: Map<string, Ty>;
  exportName: string; // identifier in the emitted module, or `Outer.Inner` for members
  topLevel: boolean; cvars: Set<string>; enums: Set<string>; props: Set<string>; model?: string;
}
export const newClass = (name: string, file: string | null): ClassInfo => ({ name, file, super: null, module: false, includes: [], methods: new Map(), statics: new Map(), constants: new Set(), table: null, assocs: new Map(), scopes: new Set(), ivarTys: new Map(), exportName: name.replace(/::/g, "_"), topLevel: true, cvars: new Set(), enums: new Set(), props: new Set() });

export type Severity = "error" | "warning" | "note";
export interface Diagnostic { file: string; line: number; severity: Severity; code: string; message: string }
