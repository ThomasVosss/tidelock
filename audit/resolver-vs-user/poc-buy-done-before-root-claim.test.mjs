// PoC: on a BUY the app decides "completed" from the user's OWN token lock being claimed (by the
// resolver), not from the user's ROOT claim being on chain. The resolver learns the secret as soon as
// the user's IceRoot claim is broadcast (mempool, or the relay it went to), claims the user's tokens
// on Ethereum at once, and the app switches to "Done: you received the ROOT" and stops. If that
// IceRoot claim is dropped (the code itself expects drops: see the 120 s re-send), it is never sent
// again; the resolver's short ROOT lock expires and the resolver refunds it. The user paid and got
// nothing, while the screen says Done.
import { test } from "node:test";
import assert from "node:assert/strict";
import { advance, secretStillPrivate, takeQuote } from "../../src/client/swap.mjs";
import { readEvmLock } from "../../src/evm.mjs";
import { with0x } from "../../src/protocol.mjs";
import { FakeRelay, RESOLVER, USER, evmSetup, fakePool, iceLock, jsonRpcAccount, market, swapRecord } from "./helpers.mjs";

test("BUY: resolver claims the tokens with a leaked-but-dropped ROOT claim; app shows Done and never re-sends", async () => {
  const { evm, A, usdc, escrow } = await evmSetup();
  const pool = fakePool();
  const locks = {};
  const tip = { height: 5000, finalizedHeight: 4995 };
  const relays = [new FakeRelay("r0", { tip, locks }), new FakeRelay("r1", { tip, locks }), new FakeRelay("r2", { tip, locks })];
  const m = market({ pool, evmPub: evm.pub, escrow: escrow.address, relays });
  const { rec, quote, lockedMsg } = swapRecord({ side: "buy", token: usdc.address, escrow: escrow.address, userEvm: A[USER], resolverEvm: A[RESOLVER] });
  const userAct = { pub: evm.pub, wallet: evm.wallet(USER), account: jsonRpcAccount(A[USER]) };
  const before = await usdc.read("balanceOf", [A[USER]]);
  await takeQuote(m, rec, quote, { evm: userAct });

  // A perfectly valid ROOT lock for the user: right amount, hash, sender, final, 1350 blocks.
  const rootLock = iceLock({ hashLock: rec.request.hashLock, amount: BigInt(rec.request.rootAmount), createdHeight: 4990, expiryHeight: 4990 + 1350 });
  locks[rootLock.lockId] = rootLock;
  pool.locked = [lockedMsg(rootLock.lockId)];

  // The user's IceRoot claim: the secret leaves the device (resolver sees it), the tx never lands.
  const broadcast = [];
  const iceSigner = { claim: async ({ secret }) => (broadcast.push(secret), `claim-${broadcast.length}`), refund: async () => "r" };
  await advance(m, rec, { iceSigner });
  assert.equal(rec.state, "claiming");
  assert.equal(broadcast.length, 1);

  // Resolver: claim the user's token lock on Ethereum with the observed secret.
  await evm.wallet(RESOLVER).writeContract({ address: escrow.address, abi: (await import("../../src/evm.mjs")).ESCROW_ABI, functionName: "claim", args: [with0x(rec.userLock), with0x(broadcast[0])] });
  assert.equal((await readEvmLock(evm.pub, escrow.address, with0x(rec.userLock))).state, 2);

  await advance(m, rec, { iceSigner });
  assert.equal(rec.state, "completed");
  assert.match(rec.next, /Done: you received the ROOT/);
  for (const r of relays) assert.equal((await r.lock(rootLock.lockId)).state, "open", "every relay: the user's ROOT claim is NOT on chain");

  // More than 120 s pass: without the 'completed' shortcut the claim would be re-sent now.
  rec.claimSentAt = 0;
  await advance(m, rec, { iceSigner });
  assert.equal(broadcast.length, 1, "the dropped ROOT claim is never re-sent");
  assert.equal(secretStillPrivate(rec), false);

  // The resolver's ROOT lock expires; it takes its ROOT back.
  rootLock.state = "refunded";
  rootLock.expiryFinal = true;
  await advance(m, rec, { iceSigner });
  assert.equal(rec.state, "completed", "still 'Done' after the ROOT went back to the resolver");
  assert.equal(await usdc.read("balanceOf", [A[USER]]), before - BigInt(quote.tokenAmount), "the user paid the full quote and received no ROOT");
});
