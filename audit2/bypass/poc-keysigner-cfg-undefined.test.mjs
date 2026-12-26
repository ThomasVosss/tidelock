// MEDIUM (regression of the minRelays change): keySigner() reads `cfg.ice.minRelays`, but `cfg` is
// not in scope in src/client/swap.mjs (it is a parameter of createMarket only, and web/app.mjs keeps
// its own `cfg` in module scope, which other modules cannot see). Every call throws ReferenceError
// before a signer exists. In the web app's key mode (test networks) that means:
//   - SELL: take() throws before the lock (harmless), so no key-mode sale can start;
//   - BUY: the token lock is made with the EVM wallet, then doClaim() -> signerFor() -> keySigner()
//     throws, so the ROOT claim can never be sent from the page: the user waits 8 h for a refund;
//   - any key-mode SELL record from before the change: the "Take back" button (doRefund) throws,
//     so the refund can only be done by exporting the seed into another wallet.
// The `minRelays` guard it was meant to add does not exist either (enough() is never reached).
// scripts/e2e.mjs and audit/sim/sim.mjs use keySigner too and fail the same way.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { keySigner } from "../../src/client/swap.mjs";

test("keySigner throws ReferenceError: cfg is not defined, whatever it is given", () => {
  const relay = { account: async () => ({ nextNonce: 1n, rootBalance: 10n ** 21n }), buildContext: async () => ({}), submit: async () => "id" };
  for (const args of [{ core: {}, chain: {}, key: { address: "tice1x" }, ice: relay }, { core: {}, chain: {}, key: { address: "tice1x" }, ice: relay, iceAll: [relay, relay] }]) {
    assert.throws(() => keySigner(args), (e) => e instanceof ReferenceError && /cfg is not defined/.test(e.message));
  }
});

test("the web app reaches keySigner for every key-mode claim and refund", () => {
  const app = readFileSync(new URL("../../web/app.mjs", import.meta.url), "utf8");
  assert.match(app, /async function signerFor\(rec\)[\s\S]*?return keySigner\(\{ \.\.\.testKey, ice, iceAll \}\)/);
  assert.match(app, /async function doClaim\(\)[\s\S]*?signerFor\(rec\)/);
  assert.match(app, /async function doRefund\(\)[\s\S]*?signerFor\(rec\)/);
  const swap = readFileSync(new URL("../../src/client/swap.mjs", import.meta.url), "utf8");
  const body = swap.slice(swap.indexOf("export function keySigner"), swap.indexOf("export function manualSigner"));
  assert.match(body, /cfg\.ice\.minRelays/);
  assert.doesNotMatch(body, /\bcfg\b\s*[,)}=]/, "keySigner takes no cfg argument");
});
