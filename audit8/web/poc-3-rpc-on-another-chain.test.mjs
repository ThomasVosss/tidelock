// Headless Chrome. The page never asks the configured Ethereum endpoint (cfg.evm.rpcUrl, nor the
// second view cfg.evm.secondViewRpcUrl) which chain it serves. It checks the WALLET's chain id
// (ensureChain) and then reads every lock, event, confirmation count and the escrow's code from an
// endpoint that may be on another chain: a config with a testnet URL on mainnet (or the reverse),
// or an endpoint that changed what it serves. The escrow check passes there too whenever the
// escrow has the same address on both chains (one deployer key, same nonce: the usual case).
//
// What follows on a purchase: the lock goes out through the wallet on the right chain, the page
// waits for its receipt on the other one (lockIdOf, 120 s), then looks for it there for good: the
// refund button never appears, and the tokens can be taken back only by hand on an explorer.
//
// The PoC serves an endpoint that answers chain id 1 to a page built for Sepolia (11155111) and
// shows that the page starts as usual, with no word about it.
//
// Run: node --test audit8/web/poc-3-rpc-on-another-chain.test.mjs   (needs google-chrome)
// This PoC asserts the bad behaviour; it fails once patch 03 is in place.
import { test } from "node:test";
import assert from "node:assert/strict";
import { startSite, startChrome, hasChrome, startHint, sleep } from "./lib.mjs";

test("the page starts on an Ethereum endpoint of another chain", { skip: !hasChrome(), timeout: 120_000 }, async (t) => {
  const site = await startSite({ chainId: 1 });
  t.after(site.close);
  const cfg = site.build();
  assert.equal(cfg.evm.chainId, 11155111);
  const c = await startChrome();
  t.after(c.close);
  await c.tab.goto(`${site.origin}/`);
  await sleep(2500);
  const hint = await c.tab.evaluate(startHint);
  assert.equal(hint, "Connect your Ethereum wallet to continue.", "the page started normally");
  assert.ok(site.rpcLog.some((x) => x.method === "eth_getCode"), "it read the escrow's code from that endpoint");
  assert.ok(!site.rpcLog.some((x) => x.method === "eth_chainId"), "and never asked it which chain it is");
});
