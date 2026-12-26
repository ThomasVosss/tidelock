// MEDIUM on r13 (needs a state rollback and an outage longer than the user's lock; funds of the
// resolver stuck, not lost, until someone refunds them by hand: there is no tool for it).
//
// Start-up recovery follows a journaled purchase only while the user's escrow lock is still open,
// and a sale only while the user's ROOT lock is still open. When the user has already taken its own
// lock back (the swap never completed and the resolver was down past both expiries), the resolver's
// own lock is still open and due for a refund, but recovery drops the swap: the ROOT (purchase) or
// the tokens (sale) stay in their lock for good.
//
// The state is rolled back to a copy from before the quote (the entry is missing, the case C-1's
// recovery exists for). Asserts on r13 that our lock is never refunded; patch 01 follows such swaps
// for the refund.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { setup, newSecret, iceAddress, ROOT, sleep } from "../../test/helpers/resolver-harness.mjs";
import { NATIVE } from "../../src/evm.mjs";

const ticks = async (env, n) => {
  for (let i = 0; i < n; i++) {
    await env.resolver.tick();
    await env.evm.mine(2);
    await sleep(300);
  }
};

test("purchase: the buyer refunded its tokens during an outage; our ROOT lock is never refunded", async () => {
  const env = await setup();
  try {
    const copy = readFileSync(env.config.stateFile, "utf8"); // from before the swap
    const userIce = await iceAddress("f1f1".repeat(16));
    const { hashLock } = newSecret();
    const r = await env.request({ side: "buy", rootAmount: 100n * ROOT, userIce, userEvm: env.evm.accounts[2], hashLock });
    const q = await env.waitQuote(r.request.id);
    const userLock = await env.evm.userLock(2, { token: NATIVE, recipient: env.resolverEvm, amount: BigInt(q.tokenAmount), hashLock, expiry: (await env.evm.now()) + 12 * 3600 });
    await env.take(r.boardSecret, r.request, q, userLock.slice(2));
    await sleep(300);
    for (let i = 0; i < 30 && !env.resolver.state[r.request.id]?.myLock; i++) { await ticks(env, 1); await sleep(400); }
    const rootLock = env.resolver.state[r.request.id].myLock;
    assert.ok(rootLock && env.ice.state.locks.get(rootLock), "our ROOT lock is on chain");
    env.resolver.stop(); // down; the buyer never claims
    await env.advance(12 * 3600 + 60);
    env.ice.mine(1500); // past our ROOT lock's expiry, final
    await env.evm.escrow.as(2).write("refund", [userLock]); // the buyer takes its tokens back
    writeFileSync(env.config.stateFile, copy);
    await env.restart();
    await ticks(env, 6);
    const l = env.ice.state.locks.get(rootLock);
    console.log(`our ROOT lock: ${l.state}, expiry final ${env.ice.state.finalized() >= l.expiry_height}; recovered entries ${Object.values(env.resolver.state).filter((e) => e.recovered).length}`);
    // PATCHED: our ROOT lock is refunded.
    assert.equal(l.state, "open", "our ROOT lock is never refunded");
  } finally {
    await env.close();
  }
});

test("sale: the seller refunded its ROOT during an outage; our token lock is never refunded", async () => {
  const env = await setup();
  try {
    const copy = readFileSync(env.config.stateFile, "utf8");
    const userIce = await iceAddress("f2f2".repeat(16));
    env.ice.setBalance(userIce, 1000n * ROOT);
    const userEvm = env.evm.accounts[3];
    const { hashLock } = newSecret();
    const r = await env.request({ side: "sell", rootAmount: 100n * ROOT, userIce, userEvm, hashLock });
    const q = await env.waitQuote(r.request.id);
    const lockId = env.ice.addLock({ sender: userIce, recipient: env.resolverIce, amount: 100n * ROOT, hashLock, expiryHeight: env.ice.state.height + 3600, createdHeight: env.ice.state.height - 5 });
    await env.take(r.boardSecret, r.request, q, lockId);
    await sleep(300);
    for (let i = 0; i < 10 && !env.resolver.state[r.request.id]?.myLock; i++) await ticks(env, 1);
    const tokenLock = env.resolver.state[r.request.id].myLock;
    assert.ok(tokenLock, "our token lock is out");
    env.resolver.stop(); // down; the seller never claims
    await env.advance(9 * 3600);
    env.ice.mine(3700);
    env.ice.refundDirect(lockId); // the seller takes its ROOT back
    writeFileSync(env.config.stateFile, copy);
    await env.restart();
    await ticks(env, 6);
    const st = Number((await env.evm.escrow.read("getLock", [`0x${tokenLock}`])).state);
    console.log(`our token lock state ${st} (1 open, 3 refunded); recovered entries ${Object.values(env.resolver.state).filter((e) => e.recovered).length}`);
    // PATCHED: our token lock is refunded.
    assert.equal(st, 1, "our token lock is never refunded");
  } finally {
    await env.close();
  }
});
