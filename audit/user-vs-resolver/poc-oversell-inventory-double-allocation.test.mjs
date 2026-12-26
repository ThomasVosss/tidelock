// MEDIUM — the resolver oversells: it hands out firm quotes totalling more than its inventory, then
// cannot honour them all.
//
// Mismatch between two windows in src/resolver/bot.mjs:
//   committed(): a not-yet-taken quote stops reserving inventory at `quote.validUntil + 120`.
//   tick()/onTake(): the SAME quote is still honoured until `quote.validUntil + orderLockWindowSeconds`
//                    (default 20 min).
// So in the ~18-minute gap between +120s and +1200s, the inventory a live quote still commits the
// resolver to is treated as free and re-quoted to someone else. Both quotes are firm and takeable;
// if both are taken the resolver fills one and silently fails the other ("not enough inventory to
// lock now"), breaking the firm-quote guarantee for a user who locked ROOT in good faith (that user
// must now wait out the refund).
import { test } from "node:test";
import assert from "node:assert/strict";
import { setup, newSecret, iceAddress, ROOT, until, sleep, logged } from "./harness.mjs";

test("MEDIUM: inventory released at validUntil+120 is re-quoted while the old quote is still honoured", async () => {
  // 5 ETH inventory - 0.1 reserve = 4.9; a 50000-ROOT quote reserves exactly 4.9 ETH (all of it).
  const env = await setup({ resolverEth: 5n * (10n ** 18n), config: { quoteTtlSeconds: 60 } });
  try {
    const mk = async (tag, acct) => {
      const userIce = await iceAddress(tag.repeat(32).slice(0, 64));
      const { hashLock } = newSecret();
      const r = await env.request({ side: "sell", rootAmount: 50_000n * ROOT, userIce, userEvm: env.evm.accounts[acct], hashLock });
      return { ...r, userIce, hashLock, acct };
    };

    const A = await mk("a1", 3);
    await env.resolver.tick();
    const qA = await env.waitQuote(A.request.id);
    assert.ok(qA, "quote A reserves the whole inventory");

    // Past validUntil+120 (quote A valid 60s), but well within validUntil+1200: committed() frees A.
    await env.advance(200);

    const B = await mk("b2", 4);
    const qB = await env.waitQuote(B.request.id, 5000);
    assert.ok(qB, "quote B is issued for the SAME inventory while quote A is still honourable");

    // Both firm quotes are outstanding = 2x the resolver's ETH. Both takers lock their ROOT.
    const lockA = env.ice.addLock({ sender: A.userIce, recipient: env.resolverIce, amount: 50_000n * ROOT, hashLock: A.hashLock, expiryHeight: env.ice.state.height + 6000, createdHeight: env.ice.state.height - 5 });
    const lockB = env.ice.addLock({ sender: B.userIce, recipient: env.resolverIce, amount: 50_000n * ROOT, hashLock: B.hashLock, expiryHeight: env.ice.state.height + 6000, createdHeight: env.ice.state.height - 5 });
    await env.take(A.boardSecret, A.request, qA, lockA);
    await env.take(B.boardSecret, B.request, qB, lockB);

    for (let i = 0; i < 10; i++) { await env.resolver.tick(); await sleep(150); }

    const tokenLocks = await env.evm.locks({ sender: env.resolverEvm });
    assert.equal(tokenLocks.length, 1, "resolver could only fund ONE of the two firm quotes");
    assert.ok(logged(/not enough inventory to lock now/), "the other firm quote was silently left unfunded");
    console.log("oversold: 2 firm quotes for 1 inventory; funded", tokenLocks.length, "of 2");
  } finally {
    await env.close();
  }
});
