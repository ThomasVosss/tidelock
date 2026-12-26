// PoC: the Node loader (src/iceroot/core.mjs, used by the resolver and the scripts) checks the module
// against wasm/SHA256SUMS, a data file that sits next to the module, and never against the pinned
// constant CORE_WASM_SHA256 (wasm/sum.mjs) that the browser loader uses. Whoever can replace the
// module (a release asset, a package mirror, a build step that fetches it, a shared volume) can
// replace the sums line next to it, and the tampered signer loads with no warning.
//
// No devnet needed. Run: node --test audit/iceroot/poc-node-wasm-pin.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { CORE_WASM_SHA256 } from "../../src/iceroot/wasm/sum.mjs";

/** A WebAssembly custom section: valid anywhere at the end of a module, so the module still runs. */
function customSection(name, payload) {
  const leb = (n) => { const out = []; do { let b = n & 0x7f; n >>>= 7; if (n) b |= 0x80; out.push(b); } while (n); return out; };
  const body = [...leb(name.length), ...Buffer.from(name), ...payload];
  return Buffer.from([0x00, ...leb(body.length), ...body]);
}

test("a modified module with a matching SHA256SUMS line loads in Node", async () => {
  const dir = mkdtempSync(join(tmpdir(), "audit-ice-pin-"));
  try {
    cpSync(new URL("../../src/iceroot/", import.meta.url), join(dir, "iceroot"), { recursive: true });
    const wasm = join(dir, "iceroot/wasm/iceroot_sdk_ffi.wasm");
    const tampered = Buffer.concat([readFileSync(wasm), customSection("not-the-sdk", Buffer.from("replaced by a third party"))]);
    writeFileSync(wasm, tampered);
    const sum = createHash("sha256").update(tampered).digest("hex");
    writeFileSync(join(dir, "iceroot/wasm/SHA256SUMS"), `${sum}  iceroot_sdk_ffi.wasm\n`);

    const { loadCore } = await import(pathToFileURL(join(dir, "iceroot/core.mjs")).href);
    const core = await loadCore();
    assert.notEqual(sum, CORE_WASM_SHA256, "this is not the pinned module");
    assert.match(core.newSecret(), /^[0-9a-f]{64}$/, "and it runs as the signer");
    core.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
