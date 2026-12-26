// MEDIUM (needs a state rollback, the case the start-up recovery exists for).
// recoverFromChain rebuilds a purchase from the FIRST escrow Locked event to the resolver that has
// the journaled hash lock, whoever sent it and whatever its amount. The buyer chooses the hash lock,
// so it can send a decoy lock first (1 wei, same hash lock, to the resolver), then the real one, and
// take the quote with the real one. After a rollback, recovery follows the decoy: the resolver
// claims 1 wei, never the buyer's real lock, which the buyer refunds at expiry. If the decoy is
// refunded instead (or claimed), recovery skips the hash lock altogether ("continue" on the first
// match) and the real lock is not followed either.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { setup, newSecret, iceAddress, ROOT, sleep } from "../../test/helpers/resolver-harness.mjs";
import { NATIVE } from "../../src/evm.mjs";

test("purchase recovery follows a decoy lock with the same hash lock and never claims the real one", async () => {
  const env = await setup();
  try {
    const older = readFileSync(env.config.stateFile, "utf8"); // a copy from before the swap
    const userIce = await iceAddress("d1d1".repeat(16));
    const userEvm = env.evm.accounts[2];
    const { secret, hashLock } = newSecret();
    const expiry = (await env.evm.now()) + 12 * 3600;
    const decoy = await env.evm.userLock(2, { token: NATIVE, recipient: env.resolverEvm, amount: 1n, hashLock, expiry });
    const r = await env.request({ side: "buy", rootAmount: 100n * ROOT, userIce, userEvm, hashLock });
    const q = await env.waitQuote(r.request.id);
    assert.ok(q);
    const real = await env.evm.userLock(2, { token: NATIVE, recipient: env.resolverEvm, amount: BigInt(q.tokenAmount), hashLock, expiry });
    await env.take(r.boardSecret, r.request, q, real.slice(2));
    await sleep(300);
    await env.evm.mine(3);
    for (let i = 0; i < 4 && !env.resolver.state[r.request.id]?.myLock; i++) await env.resolver.tick();
    const rootLock = env.resolver.state[r.request.id].myLock;
    assert.ok(rootLock, "the resolver locked ROOT for the real lock");
    env.ice.mine(5);
    env.ice.claimDirect(rootLock, secret); // the buyer takes the ROOT

    env.resolver.stop();
    writeFileSync(env.config.stateFile, older); // rollback to the older copy
    await env.restart();
    for (let i = 0; i < 6; i++) {
      await env.resolver.tick();
      await env.evm.mine(3);
      await sleep(100);
    }
    const rec = Object.values(env.resolver.state).find((e) => e.recovered);
    assert.ok(rec, "the purchase was recovered");
    const st = async (id) => Number((await env.evm.escrow.read("getLock", [id])).state);
    console.log(`recovered userLock ${rec.userLock.slice(0, 10)} (decoy ${decoy.slice(2, 12)}, real ${real.slice(2, 12)}); decoy state ${await st(decoy)}, real state ${await st(real)}`);
    assert.equal(rec.userLock, decoy.slice(2).toLowerCase(), "recovery picked the decoy");
    assert.equal(await st(real), 1, "the real token lock is never claimed");
    // the buyer takes the real lock back once it expires: ROOT and tokens both end with the buyer
    await env.advance(12 * 3600 + 60);
    await env.evm.escrow.as(2).write("refund", [real]);
    assert.equal(await st(real), 3, "refunded to the buyer");
  } finally {
    await env.close();
  }
});
