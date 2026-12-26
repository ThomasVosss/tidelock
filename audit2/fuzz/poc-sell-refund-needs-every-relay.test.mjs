// PoC (F-5): the SELL refund is decided from readLockAgreed: every relay must have seen the user's
// lock and agree on every field. One relay that has not seen it (or lies about any field, or is
// down) makes `mine` null or throws, so refundStep never reaches refund_due and never sends the
// refund. A refund needs no such agreement: the chain itself refuses a refund that is not due.
import { test } from "node:test";
import assert from "node:assert/strict";
import { swapFixture } from "./lib/poc-client.mjs";

test("SELL: one relay that does not show the lock freezes the refund", async () => {
  const F = await swapFixture("sell", { relays: 3 });
  await F.take();
  F.relays[2].locks = {}; // this relay never saw the user's lock
  await F.warp(3600 * 8 + 600);
  for (let k = 0; k < 6; k++) {
    await F.step({ iceSigner: F.iceSigner, persist: () => {} });
    await F.warp(600);
  }
  assert.equal(F.refunds.length, 0, "no refund sent");
  assert.ok(!["refund_due", "refunding", "refunded"].includes(F.rec.state), `state ${F.rec.state}: the refund is never offered`);
  assert.equal(F.locks[F.rec.userLock].expiryFinal, true, "although the lock is refundable on chain");
});
