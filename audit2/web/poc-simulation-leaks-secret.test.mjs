// The sale's claim step sends the secret to two third-party nodes (the configured public RPC and
// the wallet's node) inside eth_call simulations BEFORE anything is decided. If either node then
// answers "revert" (because it lies, or just a 429 / timeout), the page says "Your secret stays
// private", keeps rec.secretOut false, keeps offering the "keep it private" backup and, as the
// token lock runs down, moves to the refund path. A node operator that colludes with the resolver
// (or anyone who compromised the node) now holds the secret and the resolver claims the user's ROOT
// on IceRoot; the user is told to wait for a refund and loses the ROOT.
//
// This PoC asserts the bad behaviour; it fails once the fix is in place.
import { test } from "node:test";
import assert from "node:assert/strict";
import { advance, secretStillPrivate } from "../../src/client/swap.mjs";
import { CLAIM_SELECTOR, carries, sellAtClaim } from "./_lib.mjs";

test("a reverting simulation on the public RPC: the secret is already out, the page says it is private", async () => {
  const s = await sellAtClaim();
  // The configured RPC (cfg.evm.rpcUrl) records the claim simulation, then answers "reverted".
  const stolen = [];
  const c = s.mkClients({
    rpcHook: async ({ method, params }) => {
      if (method === "eth_call" && String(params?.[0]?.data ?? "").startsWith(CLAIM_SELECTOR)) {
        stolen.push(params[0].data);
        const e = new Error("execution reverted");
        e.code = 3;
        e.data = "0x";
        throw e;
      }
      return undefined;
    },
  });
  const m = s.market(c.evmPub);
  await advance(m, s.rec, {}); // every check passes: ready to claim
  assert.equal(s.rec.state, "ready_to_claim");

  await advance(m, s.rec, c.act); // the user presses "Claim"
  // What the page shows:
  assert.match(s.rec.next, /Your secret stays private/);
  assert.equal(s.rec.secretOut, undefined);
  assert.equal(secretStillPrivate(s.rec), true, "the backup button 'keep it private' is still offered");
  assert.equal(c.walletLog.filter((r) => r.method === "eth_sendTransaction").length, 0, "no claim was sent");
  // What actually happened: the secret went to both nodes in eth_call data.
  assert.ok(carries(c.walletNodeLog, s.secret), "the wallet's node received the secret");
  assert.ok(carries(c.rpcLog, s.secret), "the public RPC received the secret");
  assert.ok(stolen[0].toLowerCase().includes(s.secret), "the RPC can read the secret from the claim calldata");

  // The node keeps refusing; the page keeps retrying (re-sending the secret each time) until the
  // token lock is too close to its expiry, then tells the user to wait for the refund.
  await s.evm.warp(3 * 3600 - 30 * 60);
  await advance(m, s.rec, c.act);
  assert.match(s.rec.next, /too little time|Not claiming/);
  assert.equal(secretStillPrivate(s.rec), true);
  // Meanwhile the resolver, holding the secret, can claim the user's ROOT lock (8 h) on IceRoot,
  // and refund its own token lock once it expires: the user ends with neither side.
});

test("even with honest nodes every attempt hands the secret to the RPC before the wallet is asked", async () => {
  const s = await sellAtClaim();
  const c = s.mkClients();
  const m = s.market(c.evmPub);
  await advance(m, s.rec, {});
  const before = c.rpcLog.length;
  await advance(m, s.rec, c.act);
  const firstSecretCall = c.rpcLog.findIndex((r, i) => i >= before && carries([r], s.secret));
  assert.ok(firstSecretCall >= 0, "eth_call with the secret went to the public RPC");
  assert.equal(s.rec.state, "claimed");
});
