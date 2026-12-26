// PoC (F-3): on a BUY where the resolver never locks, advanceBuy calls findResolverLock before its
// refund step, and findResolverLock reads the first IceRoot relay (m.ice.incomingHashLocks) without
// catching its errors. While that one relay fails, advance() throws on every call: the user's token
// refund, which needs no IceRoot at all, is never sent, and the page never offers it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { swapFixture } from "./lib/poc-client.mjs";

test("BUY: the token refund is never reached while relay 0 fails", async () => {
  const F = await swapFixture("buy", { relays: 2 });
  await F.take();
  F.relays[0].incomingHashLocks = async () => { throw new Error("/account/locks: not JSON: <html>bad gateway</html>"); };
  await F.warp(8 * 3600 + 60); // the user's lock has expired: refundable on chain
  let err = null;
  for (let k = 0; k < 5; k++) {
    err = await F.step({ evm: F.act(), persist: () => {} });
    await F.warp(600);
  }
  assert.ok(err, "advance throws");
  assert.match(err.message, /bad gateway/);
  assert.equal(F.sent.filter((x) => x.fn === "refund").length, 0, "no refund was sent");
  assert.equal((await F.evmLock(F.rec.userLock)).state, 1, "the tokens stay locked");
  assert.notEqual(F.rec.state, "refund_due", "the page never asks for the refund");
});
