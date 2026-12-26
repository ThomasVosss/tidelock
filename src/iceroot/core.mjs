// Loads the IceRoot core in Node: the module's SHA-256 must equal the value pinned in the code
// (wasm/sum.mjs) and the one in wasm/SHA256SUMS; WASI from node:wasi.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { WASI } from "node:wasi";
import { IceRootCore } from "./core-base.mjs";
import { CORE_WASM_SHA256 } from "./wasm/sum.mjs";

export { IceRootCore, IceRootError, ROOT_ASSET_ID, Root } from "./core-base.mjs";

const WASM_URL = new URL("./wasm/iceroot_sdk_ffi.wasm", import.meta.url);
const SUMS_URL = new URL("./wasm/SHA256SUMS", import.meta.url);

export async function loadCore() {
  const bytes = readFileSync(WASM_URL);
  const expected = readFileSync(SUMS_URL, "utf8").split(/\s+/)[0];
  const actual = createHash("sha256").update(bytes).digest("hex");
  if (actual !== CORE_WASM_SHA256 || actual !== expected) throw new Error(`IceRoot core checksum mismatch: ${actual}`);
  // The module reads randomness through WASI (random_get), which Node backs with its CSPRNG.
  const wasi = new WASI({ version: "preview1", args: [], env: {}, returnOnExit: true });
  const module = await WebAssembly.compile(bytes);
  const instance = await WebAssembly.instantiate(module, wasi.getImportObject());
  wasi.initialize(instance); // a reactor module: binds WASI to its memory, runs no main
  return new IceRootCore(instance.exports);
}

IceRootCore.load = loadCore;
