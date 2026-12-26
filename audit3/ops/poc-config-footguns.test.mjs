// Configuration values that make the resolver unsafe and are accepted without a word.
//   1. HIGH. risk.api.envKey / risk.explorer.envKey may name ANY environment variable, including
//      RESOLVER_EVM_KEY or RESOLVER_ICE_SEED. The value is sent to the configured URL (a header for
//      the screening API, a query parameter for the explorer) on the first risk check. A config
//      copied from a guide or a "community" template exfiltrates the key; so does a typo.
//   2. MEDIUM. ice.maxFee "0", evm.minConfirmations 0, timing.safetySeconds 0, risk.failClosed
//      false, a single IceRoot relay on chain id 1: all start without a warning.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { setup, iceAddress, newSecret, ROOT, sleep, hardhatKey, NETWORK_FILE, ICE_CHAIN_ID, ICE_GENESIS } from "../../test/helpers/resolver-harness.mjs";
import { say } from "./_lib.mjs";

test("risk.api.envKey naming RESOLVER_EVM_KEY sends the private key to the screening URL", { timeout: 120_000 }, async () => {
  const seen = [];
  const srv = createServer((req, res) => {
    seen.push({ url: req.url, key: req.headers["x-api-key"] });
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ identifications: [] }));
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const env = await setup({ config: { risk: { failClosed: true, api: { url: `http://127.0.0.1:${srv.address().port}/v1/address/{address}`, header: "X-API-Key", envKey: "RESOLVER_EVM_KEY" } } } });
  try {
    const userIce = await iceAddress("9c".repeat(32));
    env.ice.setBalance(userIce, 1000n * ROOT);
    const r = await env.request({ side: "sell", rootAmount: 100n * ROOT, userIce, userEvm: env.evm.accounts[3], hashLock: newSecret().hashLock });
    assert.ok(await env.waitQuote(r.request.id), "quoted after the screening call");
    assert.ok(seen.length >= 1, "the screening URL was called");
    assert.equal(seen[0].key, hardhatKey(1), "the resolver's EVM private key arrived in the X-API-Key header");
    say(`envKey exfiltration: screening server received the 32-byte EVM key in X-API-Key (${seen[0].key.slice(0, 6)}...)`);
  } finally {
    srv.close();
    await env.close();
  }
});

test("unsafe values start without a warning", { timeout: 120_000 }, async () => {
  const { startFakeIce, startEvm } = await import("../../test/helpers/resolver-harness.mjs");
  const ice = await startFakeIce();
  const evm = await startEvm();
  const unsafe = {
    timing: { safetySeconds: 0 },
    risk: { failClosed: false },
    ice: { relays: [ice.url], network: NETWORK_FILE, chainId: ICE_CHAIN_ID, genesisHash: ICE_GENESIS, maxFee: "0" },
    evm: { chainId: 31337, rpcUrl: evm.url, escrow: evm.escrow.address, fromBlock: 0, minConfirmations: 0 },
  };
  const env = await setup({ ice, evm, config: unsafe });
  try {
    assert.ok(env.resolver.tick, "the resolver started");
    // It also quotes under these values.
    const userIce = await iceAddress("9d".repeat(32));
    env.ice.setBalance(userIce, 1000n * ROOT);
    const r = await env.request({ side: "sell", rootAmount: 100n * ROOT, userIce, userEvm: env.evm.accounts[4], hashLock: newSecret().hashLock });
    assert.ok(await env.waitQuote(r.request.id), "and it quotes");
    say(`accepted at start and quoting: ${JSON.stringify({ "timing.safetySeconds": 0, "risk.failClosed": false, "ice.maxFee": "0", "ice.relays": 1, "evm.minConfirmations": 0 })}`);
  } finally {
    await env.close();
  }
});
