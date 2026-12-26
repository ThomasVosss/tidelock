// HIGH (needs a state rollback, the case C-1, X-2 and F-2 exist for).
//
// The start-up recovery (C-1, N-2..N-4) rebuilds only swaps whose hash lock is NOT in the state
// file: `known` holds the hash lock of every entry, done or not. A state copy from between the quote
// and the lock (the usual window: the quote is saved at once, the take, the confirmations and the
// lock follow minutes later) still holds the entry, without the lock. After the restart:
//   - the entry has no take, its quote window is over, so stepOnce marks it released and done;
//   - recovery skips the hash lock because the entry "knows" it;
//   - the journal (purchases) and the escrow's Locked events (sales), which would have found the
//     lock, are only read further down handleBuy / handleSell, never reached.
// Purchase: the buyer claims the ROOT, the resolver never claims the buyer's tokens, and the buyer
// refunds them at expiry. Sale: the seller claims the resolver's tokens, the resolver never claims
// the ROOT, and the seller refunds the ROOT at expiry. Both sides of each swap end with the user.
//
// Asserts the loss on r11; fails at the marked step once patch 01 is applied.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { setup, newSecret, iceAddress, ROOT, sleep } from "../../test/helpers/resolver-harness.mjs";
import { NATIVE } from "../../src/evm.mjs";

const ticks = async (env, n = 6) => {
  for (let i = 0; i < n; i++) {
    await env.resolver.tick();
    await env.evm.mine(2);
    await sleep(50);
  }
};

test("purchase: a state copy taken after the quote forgets the ROOT lock; the buyer keeps both sides", async () => {
  const env = await setup();
  try {
    const userIce = await iceAddress("a1a1".repeat(16));
    const userEvm = env.evm.accounts[2];
    const { secret, hashLock } = newSecret();
    const r = await env.request({ side: "buy", rootAmount: 100n * ROOT, userIce, userEvm, hashLock });
    const q = await env.waitQuote(r.request.id);
    assert.ok(q, "quoted");
    const copy = readFileSync(env.config.stateFile, "utf8"); // the copy: quote saved, nothing else yet
    assert.ok(JSON.parse(copy)[r.request.id], "the copy holds the quoted entry");

    const expiry = (await env.evm.now()) + 12 * 3600;
    const userLock = await env.evm.userLock(2, { token: NATIVE, recipient: env.resolverEvm, amount: BigInt(q.tokenAmount), hashLock, expiry });
    await env.take(r.boardSecret, r.request, q, userLock.slice(2));
    await sleep(300);
    // (viem caches the block number for a few seconds: give the confirmations real time)
    for (let i = 0; i < 30 && !env.resolver.state[r.request.id]?.myLock; i++) { await ticks(env, 1); await sleep(400); }
    const rootLock = env.resolver.state[r.request.id].myLock;
    assert.ok(rootLock, "the resolver locked ROOT for the buyer");
    env.ice.mine(5);
    env.ice.claimDirect(rootLock, secret); // the buyer claims the ROOT: the secret is public on IceRoot

    env.resolver.stop();
    writeFileSync(env.config.stateFile, copy); // the operator restores the copy
    await env.advance(600); // ten minutes later
    await env.restart();
    await ticks(env, 8);

    const e = env.resolver.state[r.request.id];
    console.log(`after the restart: entry done=${e.done} released=${e.released} myLock=${e.myLock ?? "-"}; recovered entries: ${Object.values(env.resolver.state).filter((x) => x.recovered).length}`);
    // PATCHED: the ROOT lock is found again (journal) and the buyer's tokens are claimed.
    const st = Number((await env.evm.escrow.read("getLock", [userLock])).state);
    assert.equal(st, 1, "the buyer's token lock is never claimed by the resolver");
    await env.advance(12 * 3600 + 60);
    await env.evm.escrow.as(2).write("refund", [userLock]);
    assert.equal(Number((await env.evm.escrow.read("getLock", [userLock])).state), 3, "the buyer refunds the tokens and keeps the ROOT");
  } finally {
    await env.close();
  }
});

test("sale: a state copy taken after the quote forgets the token lock; the seller keeps both sides", async () => {
  const env = await setup();
  try {
    const userIce = await iceAddress("a2a2".repeat(16));
    env.ice.setBalance(userIce, 1000n * ROOT);
    const userEvm = env.evm.accounts[3];
    const { secret, hashLock } = newSecret();
    const r = await env.request({ side: "sell", rootAmount: 100n * ROOT, userIce, userEvm, hashLock });
    const q = await env.waitQuote(r.request.id);
    assert.ok(q, "quoted");
    const copy = readFileSync(env.config.stateFile, "utf8");

    const lockId = env.ice.addLock({ sender: userIce, recipient: env.resolverIce, amount: 100n * ROOT, hashLock, expiryHeight: env.ice.state.height + 3600, createdHeight: env.ice.state.height - 5 });
    await env.take(r.boardSecret, r.request, q, lockId);
    await sleep(300);
    for (let i = 0; i < 6 && !env.resolver.state[r.request.id]?.myLock; i++) await ticks(env, 1);
    const tokenLock = env.resolver.state[r.request.id].myLock;
    assert.ok(tokenLock, "the resolver locked ETH for the seller");
    await env.evm.mine(3);
    await env.evm.escrow.as(3).write("claim", [`0x${tokenLock}`, `0x${secret}`]); // the seller takes the ETH

    env.resolver.stop();
    writeFileSync(env.config.stateFile, copy);
    await env.advance(600);
    await env.restart();
    await ticks(env, 8);

    const e = env.resolver.state[r.request.id];
    console.log(`after the restart: entry done=${e.done} released=${e.released} claimTx=${e.claimTx ?? "-"}; ROOT lock ${env.ice.state.locks.get(lockId).state}`);
    // PATCHED: the token lock is found again (escrow events), its secret read, the ROOT claimed.
    assert.equal(env.ice.state.locks.get(lockId).state, "open", "the resolver never claims the seller's ROOT");
    env.ice.mine(3700);
    env.ice.refundDirect(lockId);
    assert.equal(env.ice.state.locks.get(lockId).state, "refunded", "the seller refunds the ROOT and keeps the ETH");
  } finally {
    await env.close();
  }
});
