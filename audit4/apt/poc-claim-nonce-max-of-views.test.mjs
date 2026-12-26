// FINDING D (High): the two-view fee/nonce logic (swap.mjs ~403-423) takes the MAX of both RPCs'
// values. For the fee this is right (a liar cannot price the claim out of a block). For the NONCE it
// is wrong: rec.claimNonce = Math.max(pending of configured RPC, pending of wallet node). A single
// malicious RPC that reports a huge pending count therefore sets the claim's nonce to an unminable
// GAP -- and the honest second view cannot help, because max() keeps the larger value.
//
// On a SELL the claim is already broadcast through the wallet (secretOut true) with that gapped
// nonce: it sits in the mempool forever, the secret is public, and the counterparty/resolver reads
// the secret and claims the ROOT while the user's token claim never lands. The user loses the ROOT.
// This holds even when the resolver is honest and both nodes agree the lock exists: the attacker is
// only the RPC the victim uses (granted by the model). The resend path re-reads the nonce the same
// way (max), so it never recovers.
//
// Run: node --test audit4/apt/poc-claim-nonce-max-of-views.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { advance } from "../../src/client/swap.mjs";
import { strip0x } from "../../src/protocol.mjs";
import { sellRecord, fabricatedEvmLock, stubPub, capturingWallet, sellMarket } from "./_lib.mjs";

const secret = "a1".repeat(32);
const HUGE = 1_000_000; // the attacker RPC's pending count: a gap no block will ever reach soon
const REAL = 3;         // the honest wallet node's true pending count

test("the claim nonce is max(both views) -> a malicious RPC gaps it despite an honest second view", async () => {
  const rec = sellRecord({ secret });
  // Both nodes agree the resolver's lock exists (an honest swap); only the pending nonce differs.
  const lock = fabricatedEvmLock(rec);
  const pub = stubPub(lock, { txCount: HUGE });     // configured RPC: lies about the pending nonce
  const checkPub = stubPub(lock, { txCount: REAL }); // honest wallet node: the true nonce
  const m = sellMarket(pub, { requireSecondView: true });
  const wallet = capturingWallet();

  await advance(m, rec, { evm: { pub, wallet, account: wallet.account, checkPub }, persist: () => {} });

  const claim = wallet.calls.find((c) => c.functionName === "claim");
  assert.ok(claim, "the claim was broadcast");
  assert.equal(rec.secretOut, true, "the secret is already public");
  assert.equal(claim.nonce, HUGE, "the claim nonce is the attacker RPC's huge value (max of both views), an unminable gap");
  assert.notEqual(claim.nonce, REAL, "the honest node's true nonce was discarded by max()");
  console.log(`  claim broadcast with nonce ${claim.nonce} (true nonce ${REAL}); secret public, claim never mines`);
});
