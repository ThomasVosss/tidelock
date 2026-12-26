// PoC (differential: protocol.mjs timing vs the IceRoot hash-lock rule). IceRoot accepts a ROOT
// claim while the FINALIZED height (as of the parent block) is below the lock's expiry
// (htlc.rs: `htlc_expired` when finalized >= expiry_height). resolverChecksUserEvmLock budgets the
// ROOT lock as iceShortBlocks blocks from the lowest tip, but the claim window ends when FINALITY
// reaches the expiry: the finality lag at the moment of the lock (up to ice.maxFinalityLagBlocks,
// default 150, which the resolver accepts) is extra time in which the user can still claim.
// Worst case the budget's own assumptions allow (IceRoot 1.5x slower, a 4 h stall): the safety
// window the resolver keeps after the user's last possible claim is 2 h minus 150 x 12 s = 1.5 h.
//
// Passes on r11 (it demonstrates the shortfall). Fails once the budget counts the lag.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_TIMING as T, resolverChecksUserEvmLock } from "../../src/protocol.mjs";

const H = "ab".repeat(32);
const order = { tokenAmount: "1", hashLock: H, token: "0x" + "11".repeat(20), userEvm: "0x" + "22".repeat(20), resolverEvm: "0x" + "33".repeat(20) };

test("BUY: the funding budget ignores the finality lag the resolver accepts", () => {
  const lag = 150; // bot.mjs: maxFinalityLagBlocks default; more is refused, this much is accepted
  const iceTip = { height: 10_000, lowHeight: 10_000, finalizedHeight: 10_000 - lag };
  const expiry = 1_000_000;
  // the smallest token lock the resolver funds
  let left = 0;
  for (let l = 30_000; l < 50_000; l++) {
    if (resolverChecksUserEvmLock({ order, iceTip, nowSeconds: expiry - l, confirmations: 99, evmLock: { state: 1, sender: order.userEvm, recipient: order.resolverEvm, token: order.token, hashLock: `0x${H}`, amount: 1n, expiry } }).ok) { left = l; break; }
  }
  assert.ok(left > 0);
  const r = resolverChecksUserEvmLock({ order, iceTip, nowSeconds: expiry - left, confirmations: 99, evmLock: { state: 1, sender: order.userEvm, recipient: order.resolverEvm, token: order.token, hashLock: `0x${H}`, amount: 1n, expiry } });
  // The ROOT lock expires at lowHeight + iceShortBlocks; claims are accepted until finality reaches it.
  const blocksOfFinality = r.iceExpiryHeight - iceTip.finalizedHeight;
  const slowBlock = T.blockSeconds * T.blockRateFactor;
  const lastClaim = blocksOfFinality * slowBlock + T.stallSeconds; // seconds after the lock
  const kept = left - lastClaim; // what the resolver has left to claim the tokens
  assert.equal(blocksOfFinality, T.iceShortBlocks + lag);
  assert.equal(kept, T.safetySeconds - lag * slowBlock);
  assert.ok(kept < T.safetySeconds, `the safety window shrinks to ${kept} s (configured ${T.safetySeconds} s)`);
});
