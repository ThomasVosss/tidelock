// MEDIUM (needs a state rollback). The sale half of recoverFromChain takes the FIRST open incoming
// ROOT lock with the hash lock of an escrow lock of ours, from any sender and of any amount, then
// stops ("break"). The seller chooses the secret, so it can lock 1 ROOT to the resolver with that
// hash lock before its real lock. After a rollback the resolver claims the 1 ROOT decoy; the seller
// has already claimed the tokens, and refunds its real ROOT lock at expiry.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { setup, newSecret, iceAddress, ROOT, sleep } from "../../test/helpers/resolver-harness.mjs";

test("sale recovery follows a decoy ROOT lock with the same hash lock and never claims the real one", async () => {
  const env = await setup();
  try {
    const older = readFileSync(env.config.stateFile, "utf8");
    const userIce = await iceAddress("d2d2".repeat(16));
    env.ice.setBalance(userIce, 1000n * ROOT);
    const userEvm = env.evm.accounts[2];
    const { secret, hashLock } = newSecret();
    const rootAmount = 100n * ROOT;
    const h = env.ice.state.height;
    const decoy = env.ice.addLock({ sender: userIce, recipient: env.resolverIce, amount: 1n * ROOT, hashLock, expiryHeight: h + 3600, createdHeight: h - 5 });
    const r = await env.request({ side: "sell", rootAmount, userIce, userEvm, hashLock });
    const q = await env.waitQuote(r.request.id);
    assert.ok(q);
    const real = env.ice.addLock({ sender: userIce, recipient: env.resolverIce, amount: rootAmount, hashLock, expiryHeight: h + 3600, createdHeight: h - 5 });
    await env.take(r.boardSecret, r.request, q, real);
    await sleep(300);
    await env.resolver.tick();
    const [evmLock] = (await env.evm.locks({ sender: env.resolverEvm, recipient: userEvm })).filter((l) => l.hashLock.slice(2) === hashLock);
    assert.ok(evmLock, "the resolver locked its tokens");
    await env.evm.escrow.as(2).write("claim", [evmLock.lockId, `0x${secret}`]); // the seller is paid

    env.resolver.stop();
    writeFileSync(env.config.stateFile, older);
    await env.restart();
    for (let i = 0; i < 5; i++) {
      await env.resolver.tick();
      env.ice.mine(3);
      await sleep(100);
    }
    const rec = Object.values(env.resolver.state).find((e) => e.recovered);
    assert.ok(rec, "the sale was recovered");
    console.log(`recovered userLock ${rec.userLock.slice(0, 10)} (decoy ${decoy.slice(0, 10)}, real ${real.slice(0, 10)}); decoy ${env.ice.state.locks.get(decoy).state}, real ${env.ice.state.locks.get(real).state}`);
    assert.equal(rec.userLock, decoy, "recovery picked the decoy");
    assert.equal(env.ice.state.locks.get(decoy).state, "claimed", "the resolver claimed 1 ROOT");
    assert.equal(env.ice.state.locks.get(real).state, "open", "and never the real lock");
    env.ice.mine(3700);
    env.ice.refundDirect(real);
    assert.equal(env.ice.state.locks.get(real).state, "refunded", "the seller has the tokens and its 100 ROOT back");
  } finally {
    await env.close();
  }
});
