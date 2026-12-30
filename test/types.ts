// The emitted types must accept the app and reject misuse of it. Usage: types.ts <blog-out-dir>
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
const out = path.resolve(process.argv[2]), file = path.join(out, "app/_misuse.ts");
const lines = [
  `import { Post } from "./models/post.ts"; import { Author } from "./models/author.ts"; import { ReadingTime } from "./services/reading_time.ts"; declare const p: Post; declare const a: Author;`,
  `const ok1: string = a.initials(); const ok2: string | null = p.excerpt(3); const ok3: number = p.words(); void [ok1, ok2, ok3];`,
  `p.excerpt("3");`, `const b: number = a.initials();`, `const c: string = p.words();`, `p.no_such_method();`, `ReadingTime.new([a]).estimate(a);`, `a.word_count().toUpperCase();`,
];
fs.writeFileSync(file, lines.join("\n") + "\n");
const r = spawnSync(process.execPath, ["check", "--no-script", "--no-pretty", "-p", out], { encoding: "utf8" });
fs.rmSync(file);
const errs = r.stdout.split("\n").filter((l) => l.includes("error TS")), hit = new Set(errs.filter((l) => l.includes("_misuse")).map((l) => Number(/\((\d+),/.exec(l)![1])));
const want = lines.map((_, i) => i + 1).slice(2), miss = want.filter((l) => !hit.has(l)), extra = errs.filter((l) => !l.includes("_misuse") || /\([12],/.test(l));
for (const m of miss) console.log("FAIL not rejected: " + lines[m - 1]);
for (const x of extra) console.log("FAIL " + x);
console.log(`${want.length - miss.length}/${want.length} type errors caught by bun check, ${extra.length} unexpected`);
process.exit(miss.length || extra.length ? 1 : 0);
