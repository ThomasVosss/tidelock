// MEDIUM: "one lock id can back one swap only" (C-1 fix) is decided by whoever names the lock first,
// before anything is checked on chain. An attacker who holds any quote of the same resolver (free)
// sees a victim's lock appear on chain (IceRoot or the escrow's Locked event, both public before
// the victim's TAKE is read, and long before a manual-wallet user's page finds the lock) and sends
// a TAKE that names the victim's lock id for the attacker's own quote. The resolver then:
//   - ignores the victim's TAKE ("that lock already backs another swap"),
//   - skips the lock in findUserLock (lockTaken), so the victim's quote is released,
//   - keeps the attacker's entry open for ever (the lock is not from the attacker's address).
// The victim's swap fails and its ROOT stays locked until the 8 h expiry; the attacker's entry
// also keeps the inventory reserved (see poc-take-bogus-lock-reserves-forever).
//
// src/resolver/bot.mjs onTake() / lockTaken() / findUserLock().
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { setup, newSecret, iceAddress, ROOT, sleep, logged } from "../../test/helpers/resolver-harness.mjs";

test("an attacker's TAKE naming the victim's lock blocks the victim's swap", async () => {
  const env = await setup();
  try {
    const tick = async (n = 2) => { for (let i = 0; i < n; i++) { await env.resolver.tick(); await sleep(100); } };
    // The attacker gets a quote of its own (fresh identity, nothing locked).
    const atk = await env.request({ side: "sell", rootAmount: 10n * ROOT, userIce: await iceAddress(randomBytes(32).toString("hex")), userEvm: `0x${randomBytes(20).toString("hex")}`, hashLock: newSecret().hashLock });
    const atkQuote = await env.waitQuote(atk.request.id);
    assert.ok(atkQuote);

    // The victim asks, is quoted and locks ROOT for the resolver as the quote says.
    const victimIce = await iceAddress("9a".repeat(32));
    const victimEvm = env.evm.accounts[4];
    const { hashLock } = newSecret();
    const rootAmount = 100n * ROOT;
    const v = await env.request({ side: "sell", rootAmount, userIce: victimIce, userEvm: victimEvm, hashLock });
    const vq = await env.waitQuote(v.request.id);
    assert.ok(vq);
    const h = env.ice.state.height;
    const lockId = env.ice.addLock({ sender: victimIce, recipient: env.resolverIce, amount: rootAmount, hashLock, expiryHeight: h + 3600, createdHeight: h - 5 });

    // The attacker sees the lock on chain first and names it for its own quote.
    await env.take(atk.boardSecret, atk.request, atkQuote, lockId);
    await sleep(300);
    await env.take(v.boardSecret, v.request, vq, lockId); // the victim's own TAKE
    await sleep(300);
    assert.ok(logged(/that lock already backs another swap, ignored/), "the victim's TAKE is refused");

    await tick(3);
    await env.advance(700); // past the victim's quote validity + grace
    await tick(3);
    const victimEntry = env.resolver.state[v.request.id];
    assert.equal(victimEntry.userLock, undefined, "the victim's entry never gets its lock");
    assert.equal(victimEntry.released, true, "the victim's quote was released");
    assert.equal((await env.evm.locks({ recipient: victimEvm })).length, 0, "the resolver never locked tokens for the victim");
    assert.equal(env.ice.state.locks.get(lockId).state, "open", "the victim's ROOT stays locked until its expiry");
    const atkEntry = env.resolver.state[atk.request.id];
    assert.equal(atkEntry.userLock, lockId);
    assert.ok(!atkEntry.done, "the attacker's entry stays open (and committed) indefinitely");
  } finally {
    await env.close();
  }
});
