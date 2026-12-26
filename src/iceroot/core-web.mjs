// Loads the IceRoot core in a browser. The module is fetched from `url`, its SHA-256 checked against
// the pinned value before it runs, and given the five WASI calls it imports: random_get (backed by
// the browser's CSPRNG), environ_get and environ_sizes_get (an empty environment), fd_write
// (discarded) and proc_exit.
import { IceRootCore } from "./core-base.mjs";
import { CORE_WASM_SHA256 } from "./wasm/sum.mjs";

export { IceRootCore, IceRootError, ROOT_ASSET_ID, Root } from "./core-base.mjs";

const hex = (buf) => Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");

export async function loadCoreWeb(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`IceRoot core: HTTP ${res.status}`);
  const bytes = await res.arrayBuffer();
  const actual = hex(await crypto.subtle.digest("SHA-256", bytes));
  if (actual !== CORE_WASM_SHA256) throw new Error("IceRoot core checksum mismatch: refusing to run it");
  let memory = null;
  const view = () => new DataView(memory.buffer);
  const wasi = {
    random_get(ptr, len) {
      for (let off = 0; off < len; off += 65536) {
        crypto.getRandomValues(new Uint8Array(memory.buffer, ptr + off, Math.min(65536, len - off)));
      }
      return 0;
    },
    environ_sizes_get(countPtr, sizePtr) {
      view().setUint32(countPtr, 0, true);
      view().setUint32(sizePtr, 0, true);
      return 0;
    },
    environ_get() {
      return 0;
    },
    fd_write(_fd, iovs, iovsLen, nwrittenPtr) {
      let n = 0;
      for (let i = 0; i < iovsLen; i++) n += view().getUint32(iovs + i * 8 + 4, true);
      view().setUint32(nwrittenPtr, n, true);
      return 0;
    },
    proc_exit(code) {
      throw new Error(`IceRoot core exited (${code})`);
    },
  };
  const { instance } = await WebAssembly.instantiate(bytes, { wasi_snapshot_preview1: wasi });
  memory = instance.exports.memory;
  if (typeof instance.exports._initialize === "function") instance.exports._initialize();
  return new IceRootCore(instance.exports);
}
