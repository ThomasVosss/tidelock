// LOW (C2-7) — refunds on IceRoot are sent once and never again. src/resolver/bot.mjs handleBuy
// sets e.refundTx before submitting and the loop marks the swap done as soon as e.refundTx is set,
// so a refund that a full pool refused (or that a relay dropped) is never sent again: the ROOT stays
// in the expired lock, refundable only by the resolver, until someone notices. The user's side has
// the same shape (src/client/swap.mjs refundStep: once rec.refundTx is set it only says "Refund
// sent" and never checks or resends). No funds move to anyone else, but they stay locked, and on a
// SELL the user keeps being told to wait.
//
// Run: node --test audit2/chain/poc-refund-not-resent.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { setup, newSecret, users, ROOT, sleep, hardhatKey } from "../../test/helpers/resolver-harness.mjs";
import { evmClients, evmLock, evmNow } from "../../src/evm.mjs";

test("LOW: a BUY resolver's ROOT refund refused once is never sent again", { timeout: 120_000 }, async () => {
  const env = await setup();
  try {
    const [u] = await users(env, 1, 10);
    const { hashLock } = newSecret();
    const buy = await env.request({ side: "buy", rootAmount: 100n * ROOT, userIce: u.ice, userEvm: u.evm, hashLock });
    const q = await env.waitQuote(buy.request.id);
    const user = evmClients({ chainId: 31337, rpcUrl: env.evm.url, privateKey: hardhatKey(u.evmIndex) });
    const { lockId } = await evmLock(user, env.evm.escrow.address, { token: q.token, recipient: env.resolverEvm, amount: BigInt(q.tokenAmount), hashLock: `0x${hashLock}`, expiry: (await evmNow(env.evm.pub)) + 8 * 3600 });
    await env.take(buy.boardSecret, buy.request, q, lockId.slice(2));
    for (let i = 0; i < 4; i++) { await env.resolver.tick(); await sleep(100); }
    const rootLock = env.ice.state.submitted.find((t) => t.kind === "htlc-lock" && t.operation.hashLock === hashLock);
    assert.ok(rootLock);
    // The user never claims. Past the expiry, the pool is full exactly when the refund goes out.
    env.ice.mine(1350 + 5);
    let full = true;
    env.ice.state.beforeSubmit = (tx) => (full && tx.kind === "htlc-refund" ? { excess: "pool full" } : undefined);
    await env.resolver.tick();
    full = false;
    for (let i = 0; i < 10; i++) { env.ice.mine(10); await env.resolver.tick(); await sleep(50); }
    const refunds = env.ice.state.submitted.filter((t) => t.kind === "htlc-refund");
    const st = Object.values(env.resolver.state).find((e) => e.request.hashLock === hashLock);
    console.log(`  refunds sent: ${refunds.length} (${refunds.map((r) => r.outcome).join(", ")}); swap done=${st.done}; ROOT lock ${env.ice.state.locks.get(rootLock.id).state}`);
    assert.equal(refunds.length, 2, "one attempt only (the same refund to each of the two configured relays), then never again");
    assert.equal(st.done, true);
    assert.equal(env.ice.state.locks.get(rootLock.id).state, "open", "the ROOT stays locked");
  } finally {
    await env.close();
  }
});
