// The IceRoot core loads and works the same in Node and through the browser loader.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { loadCore } from "../src/iceroot/core.mjs";
import { loadCoreWeb } from "../src/iceroot/core-web.mjs";
import { CORE_WASM_SHA256 } from "../src/iceroot/wasm/sum.mjs";

const wasmUrl = new URL("../src/iceroot/wasm/iceroot_sdk_ffi.wasm", import.meta.url);
const network = readFileSync(new URL("../config/iceroot-testnet.network.json", import.meta.url), "utf8");
const net = JSON.parse(network);
const SEED = "11".repeat(32);

test("the pinned checksum matches SHA256SUMS", () => {
  const sums = readFileSync(new URL("../src/iceroot/wasm/SHA256SUMS", import.meta.url), "utf8").split(/\s+/)[0];
  assert.equal(CORE_WASM_SHA256, sums);
});

test("the browser loader verifies the module and derives the same keys and hash locks as Node", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (u) => (String(u) === "core.wasm" ? new Response(readFileSync(wasmUrl)) : realFetch(u));
  try {
    const web = await loadCoreWeb("core.wasm");
    const node = await loadCore();
    const chainW = web.loadChain({ network, chainId: net.chainId, genesisHash: net.genesisHash });
    const chainN = node.loadChain({ network, chainId: net.chainId, genesisHash: net.genesisHash });
    const kw = web.keyFromSeed(chainW, SEED);
    const kn = node.keyFromSeed(chainN, SEED);
    assert.equal(kw.address, kn.address);
    assert.match(kw.address, /^tice1/);
    const secret = web.newSecret();
    assert.match(secret, /^[0-9a-f]{64}$/);
    assert.equal(web.hashLock(secret), node.hashLock(secret));
    // an offline HTLC lock draft signs in the browser core and decodes to the same terms in Node
    const signed = web.htlcLock(chainW, kw, 1n, {}, { recipient: kn.address, amount: 5n * 10n ** 18n, hashLock: web.hashLock(secret), expiryHeight: 5000 });
    assert.match(signed.lockId, /^[0-9a-f]{64}$/);
    const decoded = JSON.stringify(node.decode(chainN, signed.bytes));
    assert.ok(decoded.includes(web.hashLock(secret)));
    web.close();
    node.close();
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("the browser loader refuses a module with another checksum", async () => {
  const realFetch = globalThis.fetch;
  const bytes = readFileSync(wasmUrl);
  bytes[bytes.length - 1] ^= 1;
  globalThis.fetch = async () => new Response(bytes);
  try {
    await assert.rejects(loadCoreWeb("x"), /checksum mismatch/);
  } finally {
    globalThis.fetch = realFetch;
  }
});
