// Shared by the compiler and the runtime: both must agree on how a Ruby method
// name or regex is spelled in JavaScript.

const OPERATORS: Record<string, string> = {
  "[]": "at", "[]=": "set_at", "<<": "shl", "==": "eql", "<=>": "cmp", "===": "case_eq",
  "+": "plus", "-": "minus", "*": "times_op", "/": "div_op", "%": "mod_op", "**": "pow_op",
  "<": "lt", ">": "gt", "<=": "lte", ">=": "gte", "!": "not_op", "-@": "neg", "=~": "match_op",
  "&": "and_op", "|": "or_op", "^": "xor_op", ">>": "shr", "!=": "neq",
};
const RESERVED = new Set(["constructor", "prototype", "arguments", "caller", "__proto__"]);
const cache = new Map<string, string>();

export function mangle(name: string): string {
  let m = cache.get(name);
  if (m !== undefined) return m;
  if (OPERATORS[name]) m = OPERATORS[name];
  else if (name.endsWith("?")) m = name.slice(0, -1) + "_q";
  else if (name.endsWith("!")) m = name.slice(0, -1) + "_bang";
  else if (name.endsWith("=")) m = "set_" + name.slice(0, -1);
  else m = RESERVED.has(name) ? name + "_" : name;
  cache.set(name, m);
  return m;
}

/** Translate Ruby (Onigmo) regex source to an equivalent JS source + flags. */
export function translateRegex(src: string, rubyFlags = ""): { source: string; flags: string } {
  let out = "";
  let inClass = 0;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (c === "\\") {
      const n = src[++i];
      if (n === undefined) { out += "\\\\"; break; }
      if (n === "A" && !inClass) out += "(?<![\\s\\S])";
      else if (n === "z" && !inClass) out += "(?![\\s\\S])";
      else if (n === "Z" && !inClass) out += "(?=\\n?(?![\\s\\S]))";
      else if (n === "h") out += inClass ? "0-9a-fA-F" : "[0-9a-fA-F]";
      else if (n === "p" || n === "P") {
        const end = src.indexOf("}", i);
        out += "\\" + n + "{" + src.slice(i + 2, end).trim().replace(/ /g, "_") + "}";
        i = end;
      } else if (n === "G" || n === "K" || n === "R" || n === "X") {
        throw new Error(`regex escape \\${n} has no JavaScript equivalent`);
      } else if (/[a-zA-Z0-9]/.test(n)) out += "\\" + n;
      // The `u` flag rejects needless escapes such as \' or \_ .
      else if ("^$\\.*+?()[]{}|/".includes(n) || (inClass && n === "-")) out += "\\" + n;
      else out += n;
      continue;
    }
    if (c === "[" && src.startsWith("[:", i) && inClass) {
      const end = src.indexOf(":]", i);
      const POSIX: Record<string, string> = {
        word: "\\p{L}\\p{M}\\p{N}\\p{Pc}", alpha: "\\p{L}\\p{M}", digit: "\\p{Nd}", space: "\\s",
        upper: "\\p{Lu}", lower: "\\p{Ll}", alnum: "\\p{L}\\p{M}\\p{N}", punct: "\\p{P}",
      };
      const cls = POSIX[src.slice(i + 2, end)];
      if (!cls) throw new Error(`POSIX class ${src.slice(i, end + 2)} not supported`);
      out += cls;
      i = end + 1;
      continue;
    }
    if (c === "[") { if (inClass) out += "\\["; else { inClass = 1; out += c; } continue; }
    if (c === "]") { inClass = 0; out += c; continue; }
    if (c === "-" && inClass) {
      // A leading or trailing dash is literal in both; keep it explicit for `u`.
      const prev = src[i - 1];
      out += prev === "[" || prev === "^" || src[i + 1] === "]" ? "\\-" : "-";
      continue;
    }
    if (c === "(" && src.startsWith("(?<", i) && /[A-Za-z_]/.test(src[i + 3] ?? "")) { out += "(?<"; i += 2; continue; }
    out += c;
  }
  // Ruby's ^ and $ always match at line boundaries; `m` in Ruby is dotAll.
  let flags = "u";
  if (/(^|[^\\[])[\^$]/.test(src)) flags += "m";
  if (rubyFlags.includes("i")) flags += "i";
  if (rubyFlags.includes("m")) flags += "s";
  return { source: out, flags };
}

// ---- inflection (the subset of ActiveSupport's rules that is regular) ----
const IRREGULAR: [string, string][] = [["person", "people"], ["man", "men"], ["child", "children"], ["sex", "sexes"], ["move", "moves"], ["zombie", "zombies"]];
const UNCOUNTABLE = new Set(["equipment", "information", "rice", "money", "species", "series", "fish", "sheep", "jeans", "police"]);
const PLURAL: [RegExp, string][] = [
  [/(quiz)$/i, "$1zes"], [/^(oxen)$/i, "$1"], [/^(ox)$/i, "$1en"], [/^(m|l)ice$/i, "$1ice"], [/^(m|l)ouse$/i, "$1ice"],
  [/(matr|vert|ind)(?:ix|ex)$/i, "$1ices"], [/(x|ch|ss|sh)$/i, "$1es"], [/([^aeiouy]|qu)y$/i, "$1ies"], [/(hive)$/i, "$1s"],
  [/(?:([^f])fe|([lr])f)$/i, "$1$2ves"], [/sis$/i, "ses"], [/([ti])a$/i, "$1a"], [/([ti])um$/i, "$1a"],
  [/(buffal|tomat)o$/i, "$1oes"], [/(bu)s$/i, "$1ses"], [/(alias|status)$/i, "$1es"], [/(octop|vir)us$/i, "$1i"],
  [/^(ax|test)is$/i, "$1es"], [/s$/i, "s"], [/$/, "s"],
];
const SINGULAR: [RegExp, string][] = [
  [/(database)s$/i, "$1"], [/(quiz)zes$/i, "$1"], [/(matr)ices$/i, "$1ix"], [/(vert|ind)ices$/i, "$1ex"], [/^(ox)en/i, "$1"],
  [/(alias|status)(es)?$/i, "$1"], [/(octop|vir)(us|i)$/i, "$1us"], [/^(a)x[ie]s$/i, "$1xis"], [/(cris|test)(is|es)$/i, "$1is"],
  [/(shoe)s$/i, "$1"], [/(o)es$/i, "$1"], [/(bus)(es)?$/i, "$1"], [/^(m|l)ice$/i, "$1ouse"], [/(x|ch|ss|sh)es$/i, "$1"],
  [/(m)ovies$/i, "$1ovie"], [/(s)eries$/i, "$1eries"], [/([^aeiouy]|qu)ies$/i, "$1y"], [/([lr])ves$/i, "$1f"], [/(tive)s$/i, "$1"],
  [/(hive)s$/i, "$1"], [/([^f])ves$/i, "$1fe"], [/(^analy)(sis|ses)$/i, "$1sis"],
  [/((a)naly|(b)a|(d)iagno|(p)arenthe|(p)rogno|(s)ynop|(t)he)(sis|ses)$/i, "$1sis"], [/([ti])a$/i, "$1um"], [/(n)ews$/i, "$1ews"],
  [/(ss)$/i, "$1"], [/s$/i, ""],
];
function inflect(w: string, rules: [RegExp, string][], irr: number): string {
  const tail = w.match(/[A-Za-z]+$/)?.[0] ?? w;
  const last = tail.split("_").pop()!;
  if (UNCOUNTABLE.has(last.toLowerCase())) return w;
  for (const pair of IRREGULAR) {
    if (last.toLowerCase().endsWith(pair[irr])) return w.slice(0, w.length - pair[irr].length + 1) + pair[1 - irr].slice(1);
    if (last.toLowerCase().endsWith(pair[1 - irr])) return w;
  }
  for (const [re, rep] of rules) if (re.test(w)) return w.replace(re, rep);
  return w;
}
export const pluralize = (w: string) => inflect(w, PLURAL, 0);
export const singularize = (w: string) => inflect(w, SINGULAR, 1);
export const underscore = (w: string) =>
  w.replace(/::/g, "/").replace(/([A-Z\d]+)([A-Z][a-z])/g, "$1_$2").replace(/([a-z\d])([A-Z])/g, "$1_$2").replace(/-/g, "_").toLowerCase();
export const camelize = (w: string) => w.replace(/(^|_|\/)([a-z\d]*)/g, (_, s, r) => (s === "/" ? "::" : "") + r.charAt(0).toUpperCase() + r.slice(1));
export const classify = (w: string) => camelize(singularize(w.replace(/.*\./, "")));
