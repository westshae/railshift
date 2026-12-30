// Loads Prism's WebAssembly build without node:wasi: Bun's WASI class has no
// getImportObject(), which @ruby/prism's own loader calls. A parser needs no
// system access, so the few WASI functions it imports are answered here.
import { parsePrism } from "@ruby/prism/src/parsePrism.js";

const EBADF = 8;
export async function loadPrism(): Promise<(source: Uint8Array) => any> {
  const wasm = await WebAssembly.compile(await Bun.file(Bun.fileURLToPath(import.meta.resolve("@ruby/prism/src/prism.wasm"))).arrayBuffer());
  let mem!: WebAssembly.Memory;
  const { exports } = await WebAssembly.instantiate(wasm, { wasi_snapshot_preview1: {
    // No preopened directories and no files.
    fd_prestat_get: () => EBADF, fd_prestat_dir_name: () => EBADF, fd_close: () => EBADF, fd_seek: () => EBADF,
    // Prism only writes when it aborts: pass the message on.
    fd_write(_fd: number, iovs: number, n: number, written: number) {
      const v = new DataView(mem.buffer); let len = 0;
      for (let i = 0; i < n; i++) { const p = v.getUint32(iovs + i * 8, true), l = v.getUint32(iovs + i * 8 + 4, true); process.stderr.write(new Uint8Array(mem.buffer, p, l).slice()); len += l; }
      v.setUint32(written, len, true);
      return 0;
    },
    random_get(p: number, n: number) { crypto.getRandomValues(new Uint8Array(mem.buffer, p, n)); return 0; },
    proc_exit(code: number) { throw new Error(`prism exited with status ${code}`); },
  } });
  mem = exports.memory as WebAssembly.Memory;
  (exports._initialize as () => void)();
  return (source) => parsePrism(exports as any, source);
}
