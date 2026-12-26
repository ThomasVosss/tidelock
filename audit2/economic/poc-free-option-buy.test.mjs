// BUY free option: same as the SELL case but the first lock is on Ethereum, whose id the escrow
// derives deterministically from the sender nonce and terms, so it too can be TAKEn now and funded
// much later. The resolver locks its ROOT at the stale quoted price.
import { test } from "node:test";
import assert from "node:assert/strict";
import { setup, freshIce, newSecret, untilTaken, sleep, ROOT, fmt } from "./lib.mjs";

test("the resolver funds a BUY 6 h after the quote expired, at the stale price", async () => {
  const env = await setup();
  try {
    const att = await freshIce();
    const i = 7;
    const userEvm = env.evm.accounts[i];
    const rootAmount = 1000n * ROOT;
    const s = newSecret();
    const r = await env.request({ side: "buy", rootAmount, userIce: att.address, userEvm, hashLock: s.hashLock });
    const q = await env.waitQuote(r.request.id);
    assert.ok(q);
    const now = Number((await env.evm.pub.getBlock()).timestamp);
    const expiry = now + 6 * 3600 + 8 * 3600 + 600;
    const terms = { recipient: env.resolverEvm, amount: BigInt(q.tokenAmount), hashLock: s.hashLock, expiry };
    const predicted = await env.evm.predictLockId(userEvm, terms);
    await env.take(r.boardSecret, r.request, q, predicted.slice(2)); // TAKE now, lock withheld
    assert.ok(await untilTaken(env, r.request.id));
    await env.advance(6 * 3600);
    env.ice.mine(2700);
    for (let k = 0; k < 2; k++) await env.resolver.tick();
    assert.equal((await env.evm.locks()).length, 0, "nothing locked while withheld");
    const id = await env.evm.userLock(i, terms); // price moved the attacker's way: it funds now
    assert.equal(id, predicted, "lock got the predicted id");
    await env.evm.mine(2);
    for (let k = 0; k < 4; k++) { await env.resolver.tick(); await sleep(150); }
    const entry = env.resolver.state[r.request.id];
    assert.ok(entry.myLock && entry.onChain, "resolver locked ROOT for the stale quote");
    assert.equal(env.ice.state.locks.get(entry.myLock).amount, String(rootAmount), "full quoted ROOT amount");
    console.log(`resolver locked ${fmt(rootAmount)} ROOT against ${fmt(BigInt(q.tokenAmount))} ETH quoted 6 h earlier`);
  } finally {
    await env.close();
  }
});
