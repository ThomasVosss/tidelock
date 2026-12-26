// Sale, Ethereum claim. The claim is sent with a nonce the page picked once (rec.claimNonce) and the
// page waits for it with viem's waitForTransactionReceipt. When the claim is replaced in its nonce
// slot by another transaction of the same account (the wallet's "Cancel" or any other transaction
// with that nonce), viem resolves with the *replacement's* receipt. The page only checks
// `receipt.status === "success"`, so it records the swap as paid ("You received the tokens") while
// the resolver's lock is still open. Every later claim reuses the consumed nonce and is refused by
// the node ("nonce too low"); the stored nonce is never refreshed, so the claim can never be sent
// again. The cancelled claim already carried the secret to the mempool: the resolver takes the ROOT
// and, after the expiry, refunds its own lock.
//
// Run: node --test audit3/client/poc-claim-replaced-reads-as-paid.test.mjs
// This PoC asserts the bad behaviour; it fails once the fix is in place.
import { test } from "node:test";
import assert from "node:assert/strict";
import { advance, secretStillPrivate } from "../../src/client/swap.mjs";
import { readEvmLock, ESCROW_ABI } from "../../src/evm.mjs";
import { pageStore, sellAtClaim, sends, until } from "./_lib.mjs";

test("a cancelled claim is reported as paid, and the stored nonce blocks every later claim", { timeout: 120_000 }, async () => {
  const s = await sellAtClaim();
  const { evm, rec, escrow, user, secret } = s;
  const c = s.mkClients();
  const m = s.market(c.evmPub);
  const store = pageStore();

  // The resolver's lock passes every check; the user presses Claim. Blocks are not mined at once
  // (a busy chain), so the claim waits in the mempool.
  await evm.provider.request({ method: "evm_setAutomine", params: [false] });
  const run = advance(m, rec, { ...c.act, persist: store.persist });
  const claim = (await until(() => sends(c.walletLog)[0], 20_000, "the claim"));
  assert.ok(claim.data.includes(secret), "the claim transaction carries the secret (now in the mempool)");
  const nonce = Number(claim.nonce);

  // The user presses "Cancel" in the wallet: a 0-value transaction to itself with the same nonce and
  // a higher fee. It is mined; the claim is not.
  const cancel = await evm.provider.request({ method: "eth_sendTransaction", params: [{ from: user, to: user, value: "0x0", nonce: `0x${nonce.toString(16)}`, maxFeePerGas: `0x${(BigInt(claim.maxFeePerGas) * 2n).toString(16)}`, maxPriorityFeePerGas: `0x${(BigInt(claim.maxPriorityFeePerGas) * 2n).toString(16)}` }] });
  await evm.provider.request({ method: "evm_mine", params: [] });
  await evm.provider.request({ method: "evm_setAutomine", params: [true] });
  await run;

  const lock = await readEvmLock(c.evmPub, escrow.address, `0x${rec.resolverLock}`);
  assert.equal(lock.state, 1, "the resolver's lock is still open: nothing was paid");
  assert.equal(rec.state, "claimed", "yet the page records the swap as claimed");
  assert.equal(rec.claimed, true);
  assert.match(rec.next, /You received the tokens/);
  assert.equal(secretStillPrivate(rec), false);
  const cancelReceipt = await c.evmPub.getTransactionReceipt({ hash: cancel });
  assert.equal(cancelReceipt.status, "success", "the receipt the page accepted is the cancellation's");

  // Two minutes later the page notices the claim is not in a block and sends it again, with the
  // stored nonce, which the cancellation consumed. Every try fails the same way.
  const errors = [];
  for (let i = 0; i < 3; i++) {
    rec.claimSentAt -= 200;
    await advance(m, rec, { ...c.act, persist: store.persist });
    errors.push(rec.next);
  }
  assert.ok(sends(c.walletLog).slice(1).every((t) => Number(t.nonce) === nonce), "every resend reuses the consumed nonce");
  assert.ok(errors.every((e) => /claim was not sent/i.test(e) && /nonce/i.test(e)), `every resend is refused for its nonce: ${errors[0]}`);
  assert.equal(rec.claimNonce, nonce, "the stored nonce is never refreshed");
  console.log(`page after the resends: state ${rec.state}; ${errors[0].slice(0, 140)}`);

  // The resolver read the secret from the cancelled claim and claims the user's ROOT lock on IceRoot
  // (not modelled here); after the expiry it takes its own ETH back.
  await evm.warp(3 * 3600 + 60);
  await escrow.as(1).write("refund", [`0x${rec.resolverLock}`]);
  const after = await c.evmPub.readContract({ address: escrow.address, abi: ESCROW_ABI, functionName: "getLock", args: [`0x${rec.resolverLock}`] });
  assert.equal(Number(after.state), 3, "the resolver refunded its lock: the user never received the ETH");
});
