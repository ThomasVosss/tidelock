// PoC (F-4): a refund that was sent and then dropped is never sent again. refundStep (SELL) and the
// BUY refund branch test `!rec.refundTx` only; nothing ever clears it. The page shows "Refund sent"
// (SELL) or keeps asking for a refund that its own button no longer sends (BUY), for good.
import { test } from "node:test";
import assert from "node:assert/strict";
import { swapFixture } from "./lib/poc-client.mjs";

test("SELL: a dropped ROOT refund stays 'Refund sent' forever", async () => {
  const F = await swapFixture("sell");
  await F.take();
  await F.warp(3600 * 8 + 600); // no resolver lock; the user's ROOT lock is expired and final
  F.drop = true;
  await F.step({ iceSigner: F.iceSigner, persist: () => {} });
  assert.equal(F.refunds.length, 1);
  F.drop = false;
  for (let k = 0; k < 10; k++) {
    await F.warp(600);
    await F.step({ iceSigner: F.iceSigner, persist: () => {} });
  }
  assert.equal(F.refunds.length, 1, "never sent again");
  assert.equal(F.rec.state, "refunding");
  assert.equal(F.locks[F.rec.userLock].state, "open", "the ROOT is still locked");
});

test("BUY: a dropped token refund is never sent again", async () => {
  const F = await swapFixture("buy");
  await F.take();
  await F.warp(8 * 3600 + 60);
  F.drop = true;
  const e = await F.step({ evm: F.act(), persist: () => {} });
  assert.ok(e, "the receipt never comes: advance throws");
  F.drop = false;
  for (let k = 0; k < 5; k++) {
    await F.warp(600);
    await F.step({ evm: F.act(), persist: () => {} });
  }
  assert.equal(F.sent.filter((x) => x.fn === "refund").length, 1, "the refund was sent once only");
  assert.equal(F.rec.state, "refund_due");
  assert.equal((await F.evmLock(F.rec.userLock)).state, 1, "the tokens are still locked");
});
