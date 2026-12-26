// PoC (F-2): on a SELL, once the secret has gone out in an Ethereum claim that did not land, the
// claim is sent again only if every IceRoot relay answers and agrees: advanceSell returns "Not acting
// yet" before it reaches the claim. The Ethereum claim does not need IceRoot at all. One relay that is
// down (or lies) until the resolver's token lock expires lets the resolver take the ROOT with the
// public secret and its tokens back: the user ends with nothing.
import { test } from "node:test";
import assert from "node:assert/strict";
import { swapFixture } from "./lib/poc-client.mjs";

test("SELL: a dropped claim is never re-sent while one IceRoot relay is down", async () => {
  const F = await swapFixture("sell", { relays: 2 });
  await F.take();
  const rl = await F.resolverEvmLock();
  await F.warp(60);
  // the claim goes out (the secret is public: mempool) and is dropped
  F.drop = true;
  const e1 = await F.step({ evm: F.act(), persist: () => {} });
  assert.ok(F.sent.some((x) => x.fn === "claim"), "the claim was broadcast");
  assert.equal(F.rec.secretOut, true);
  void e1;
  // the resolver takes the user's ROOT with the secret
  Object.assign(F.locks[F.rec.userLock], { state: "claimed", secret: F.rec.secret, closedHeight: F.tip.height });
  // one relay goes down; the user keeps the page open and its wallet works again
  F.drop = false;
  F.relays[1].status = async () => { throw new Error("fetch failed"); };
  const before = F.sent.length;
  for (let t = 0; t < 3 * 3600; t += 600) {
    await F.warp(600);
    await F.step({ evm: F.act(), persist: () => {} });
  }
  assert.equal(F.sent.length, before, "no claim was sent again in 3 hours");
  assert.match(F.rec.next, /Not acting yet/);
  const l = await F.evmLock(rl);
  assert.equal(l.state, 1, "the token lock was never claimed");
  assert.ok(Number(l.expiry) <= Number((await F.evm.pub.getBlock()).timestamp), "and has expired: the resolver refunds it");
});
