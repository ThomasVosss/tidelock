// Phantom-TAKE inventory DoS (no capital, no on-chain lock).
//
// onTake() accepts a TAKE and sets e.userLock from the message's lockId after checking only the
// time window and lock-id uniqueness — it never verifies the lock exists on chain. From then on
// committed() counts the entry in the TAKEN bucket (e.userLock set), which is NOT bounded by
// maxUntakenShare and is never released: the only release path in tick() is for entries that still
// have no userLock. So an attacker who TAKEs with random/predicted lock ids ties up essentially the
// whole book with signed board events alone, defeating the maxUntakenShare 0.5 cap.
import { test } from "node:test";
import assert from "node:assert/strict";
import { setup, farmQuote, phantomTake, untilTaken, ROOT, fmt } from "./lib.mjs";

test("phantom TAKEs tie up ~all inventory indefinitely, with no capital and no lock", async () => {
  const env = await setup(); // 10 ETH book, ~9.9 ETH usable; maxUntakenShare 0.5
  try {
    const takes = [];
    for (let i = 0; i < 20; i++) {
      const f = await farmQuote(env, { rootAmount: 20_000n * ROOT, waitMs: 2500 });
      if (!f.quote) break;
      await phantomTake(env, f);
      assert.ok(await untilTaken(env, f.request.id), "TAKE recorded with no on-chain lock");
      takes.push(f);
    }
    const reserved = takes.reduce((a, f) => a + BigInt(f.quote.tokenAmount), 0n);
    const book = await env.evm.balance(env.resolverEvm);
    console.log(`phantom takes: ${takes.length}; reserved ${fmt(reserved)} ETH of ${fmt(book)} ETH book; locks on chain: ${(await env.evm.locks()).length}; ice tx: ${env.ice.state.submitted.length}`);
    assert.ok(reserved > (book * 9n) / 10n, "more than 90% of the book is tied up");
    assert.equal((await env.evm.locks()).length, 0, "attacker made no lock");

    // Honest seller wants a normal 5 000-ROOT swap (~0.49 ETH): refused for lack of inventory.
    const honest = await farmQuote(env, { rootAmount: 5_000n * ROOT, waitMs: 3000 });
    assert.equal(honest.quote, null, "honest seller starved");

    // A day later the reservations are still there (never released for a taken entry).
    await env.advance(24 * 3600);
    env.ice.mine(10_800);
    for (let i = 0; i < 3; i++) await env.resolver.tick();
    const live = Object.values(env.resolver.state).filter((e) => e.userLock && !e.done).length;
    assert.equal(live, takes.length, "every phantom reservation survives 24 h");
  } finally {
    await env.close();
  }
});
