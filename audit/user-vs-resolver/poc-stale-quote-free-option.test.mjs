// MEDIUM — the resolver honors (locks against) a quote long after the quote's own validUntil.
//
// onTake(): accepts a take while `nowS() <= quote.validUntil + timing.orderLockWindowSeconds`.
// The tick loop keeps the entry live and findUserLock() keeps matching the user's lock over the
// same window. orderLockWindowSeconds defaults to 20 minutes and is added ON TOP of validUntil, so
// a quote the resolver signed as valid for `quoteTtlSeconds` (e.g. 60s) is actually honoured for
// quoteTtlSeconds + 20min. The resolver cannot shrink this exposure below orderLockWindowSeconds.
//
// For a volatile pair this is a ~20-minute free option handed to the taker at a price the resolver
// considered stale minutes ago: the user watches the market, and only locks (forcing the resolver
// to lock its side at the old price) if the price moved in the user's favour.
import { test } from "node:test";
import assert from "node:assert/strict";
import { setup, newSecret, iceAddress, ROOT, until, sleep } from "./harness.mjs";

test("MEDIUM: a quote is honoured ~20 min after its validUntil (orderLockWindowSeconds is added on top)", async () => {
  const env = await setup({ config: undefined });
  // Re-create with a short quote TTL to show it does not bound the exposure.
  await env.close();
  const env2 = await setup({ config: { quoteTtlSeconds: 60 } });
  try {
    const userIce = await iceAddress("ab12".repeat(16));
    const userEvm = env2.evm.accounts[3];
    const { hashLock } = newSecret();
    const rootAmount = 100n * ROOT;
    const a = await env2.request({ side: "sell", rootAmount, userIce, userEvm, hashLock });
    await env2.resolver.tick();
    const q = await env2.waitQuote(a.request.id);
    assert.ok(q, "quoted");
    const validFor = q.validUntil - Math.floor(Date.now() / 1000);
    assert.ok(validFor <= 65, `quote signed valid for only ~60s (was ${validFor}s)`);

    // Jump 15 minutes: the quote expired 14 min ago by its own terms. A correct client rejects it,
    // but an attacker ignores that and locks now.
    await env2.advance(15 * 60);
    assert.ok(q.validUntil < Math.floor(Date.now() / 1000), "the quote's validUntil is in the past");

    const lockId = env2.ice.addLock({
      sender: userIce, recipient: env2.resolverIce, amount: rootAmount, hashLock,
      expiryHeight: env2.ice.state.height + 4000, createdHeight: env2.ice.state.height - 5,
    });
    await env2.take(a.boardSecret, a.request, q, lockId);

    for (let i = 0; i < 8; i++) { await env2.resolver.tick(); await sleep(150); }
    const my = (await env2.evm.locks({ sender: env2.resolverEvm, recipient: userEvm })).filter((l) => l.hashLock.slice(2) === hashLock);
    assert.equal(my.length, 1, "resolver locked its tokens against a quote that expired ~14 minutes earlier");
    console.log("resolver honoured a quote", Math.floor(Date.now() / 1000) - q.validUntil, "s past its validUntil");
  } finally {
    await env2.close();
  }
});
