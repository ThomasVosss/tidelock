// PoC (model R5, finding F3): SELL, the user's side. advanceSell reads the user's own ROOT lock with
// readLockAgreed. One relay answering 404 for the lock makes that read return null (no error, so the
// degraded any-relay path never runs), refundStep sees no open lock and the refund is never sent or
// offered, whatever the honest relays say. A resolver that runs one of the user's relays (or a relay
// that pruned or lost the lock) keeps the user's ROOT locked after expiry with no refund in the app.
import { test } from "node:test";
import assert from "node:assert/strict";
import { advance, takeQuote } from "../../src/client/swap.mjs";
import { FakeRelay, RESOLVER, USER, USER_ICE, RESOLVER_ICE, evmSetup, fakePool, iceLock, market, swapRecord } from "../../audit/resolver-vs-user/helpers.mjs";

async function run({ relay1SeesLock }) {
  const { evm, A, usdc, escrow } = await evmSetup();
  const pool = fakePool();
  const locks = {};
  const tip = { height: 9000, finalizedHeight: 8990, timestampMs: Date.now() };
  const relays = [new FakeRelay("r0", { tip, locks }), new FakeRelay("r1", { tip, locks: relay1SeesLock ? locks : {} })];
  const m = market({ pool, evmPub: evm.pub, escrow: escrow.address, relays });
  const { rec, quote } = swapRecord({ side: "sell", token: usdc.address, escrow: escrow.address, userEvm: A[USER], resolverEvm: A[RESOLVER] });
  // The user's ROOT lock, made at height 5000 for 3 600 blocks: expired and final at 8 990.
  const mine = iceLock({ sender: USER_ICE, recipient: RESOLVER_ICE, hashLock: rec.request.hashLock, amount: BigInt(rec.request.rootAmount), createdHeight: 5000, expiryHeight: 8600, expiryFinal: true });
  locks[mine.lockId] = mine;
  await takeQuote(m, rec, quote, { iceSigner: { lock: async () => mine.lockId } });
  const refunds = [];
  const act = { iceSigner: { claim: null, refund: async (x) => (refunds.push(x), "refund-tx") }, persist: () => {} };
  for (let i = 0; i < 5; i++) await advance(m, rec, act);
  return { rec, refunds };
}

test("control: with both relays seeing the lock, the expired ROOT lock is refunded", async () => {
  const { rec, refunds } = await run({ relay1SeesLock: true });
  assert.ok(refunds.length >= 1);
  assert.equal(rec.state, "refunding");
});

test("SELL: one relay answering 404 for the user's lock stops the user's refund for good", async () => {
  const { rec, refunds } = await run({ relay1SeesLock: false });
  assert.equal(refunds.length, 0, "no refund was sent");
  assert.notEqual(rec.state, "refund_due", "nor offered");
  assert.match(rec.next, /Waiting for the resolver/);
});
