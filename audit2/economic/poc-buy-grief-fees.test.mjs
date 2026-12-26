// BUY fee-griefing: asymmetric ROOT-fee bleed. On a BUY the resolver locks ROOT on IceRoot, which
// costs ~1.04 ROOT in network fee (about 1 ROOT per lock on testnet). If the user never claims, the
// resolver also pays the refund fee. The attacker only ever touches Ethereum (its token lock, which
// it gets back), so it pays no ROOT fee at all. With minRoot = 10 ROOT the resolver burns ~10% of a
// minimum order in non-recoverable ROOT fees per griefed swap.
import { test } from "node:test";
import assert from "node:assert/strict";
import { setup, freshIce, newSecret, sleep, ROOT, fmt, iceFees } from "./lib.mjs";

test("a BUY the user abandons makes the resolver pay the ROOT lock fee for nothing", async () => {
  const env = await setup();
  try {
    const fees = await iceFees();
    const att = await freshIce();
    const i = 6;
    const userEvm = env.evm.accounts[i];
    const rootAmount = 10n * ROOT; // the minimum order
    const s = newSecret();
    const r = await env.request({ side: "buy", rootAmount, userIce: att.address, userEvm, hashLock: s.hashLock });
    const q = await env.waitQuote(r.request.id);
    assert.ok(q);
    const now = Number((await env.evm.pub.getBlock()).timestamp);
    const expiry = now + 8 * 3600 + 600;
    const id = await env.evm.userLock(i, { recipient: env.resolverEvm, amount: BigInt(q.tokenAmount), hashLock: s.hashLock, expiry });
    await env.take(r.boardSecret, r.request, q, id.slice(2));
    await env.evm.mine(2);
    const before = env.ice.balance(env.resolverIce);
    for (let k = 0; k < 4; k++) { await env.resolver.tick(); await sleep(150); }
    // The resolver has locked ROOT (fee paid). Attacker never claims; let the lock expire and refund.
    const entry = env.resolver.state[r.request.id];
    assert.ok(entry.myLock, "resolver locked ROOT");
    const locked = env.ice.state.locks.get(entry.myLock);
    env.ice.mine(1400 + 300); // past iceShort expiry and finalised
    await env.advance(3 * 3600 + 600);
    for (let k = 0; k < 4; k++) { await env.resolver.tick(); await sleep(150); }
    const after = env.ice.balance(env.resolverIce);
    assert.equal(env.ice.state.locks.get(entry.myLock).state, "refunded", "ROOT refunded to resolver");
    const feePaid = (before - after) - 0n; // the 10 ROOT came back; only fees are lost
    console.log(`order ${fmt(rootAmount)} ROOT; resolver lock fee ${fmt(fees.lock)} + refund ${fmt(fees.refund)} ROOT = ${fmt(fees.lock + fees.refund)} ROOT burned`);
    console.log(`that is ${(Number(fees.lock + fees.refund) / Number(rootAmount) * 100).toFixed(1)}% of a minimum order, paid every griefed round; attacker pays only Ethereum gas on a lock it gets back`);
    assert.ok(fees.lock > ROOT / 2n, "the lock fee is on the order of 1 ROOT");
  } finally {
    await env.close();
  }
});
