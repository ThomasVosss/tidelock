// The resolver bot against an in-process EVM, a scriptable IceRoot node and a board relay: the
// rules that keep a market maker's inventory safe from requests that cost nothing to send.
import { test } from "node:test";
import assert from "node:assert/strict";
import { setup, newSecret, iceAddress, ROOT, until, sleep } from "./helpers/resolver-harness.mjs";

test("the resolver quotes an ordinary request, and only one of two requests that share a hash lock", async () => {
  const env = await setup();
  try {
    const userIce = await iceAddress("cc11".repeat(16));
    env.ice.setBalance(userIce, 1000n * ROOT);
    const userEvm = env.evm.accounts[2];
    const plain = await env.request({ side: "sell", rootAmount: 100n * ROOT, userIce, userEvm, hashLock: newSecret().hashLock });
    assert.ok(await env.waitQuote(plain.request.id), "an ordinary request is quoted");

    // Two requests sent together, same hash lock, different board keys: the reservation is made
    // before any await, so the second one finds the hash lock taken.
    env.ice.state.latencyMs = 60;
    const { hashLock } = newSecret();
    const other = await iceAddress("cc22".repeat(16));
    const third = await iceAddress("cc33".repeat(16));
    env.ice.setBalance(other, 1000n * ROOT);
    env.ice.setBalance(third, 1000n * ROOT);
    const a = await env.request({ side: "sell", rootAmount: 100n * ROOT, userIce: other, userEvm: env.evm.accounts[3], hashLock });
    const b = await env.request({ side: "sell", rootAmount: 100n * ROOT, userIce: third, userEvm: env.evm.accounts[4], hashLock });
    await until(() => env.quotes.get(a.request.id)?.length || env.quotes.get(b.request.id)?.length, 8000);
    await sleep(1500);
    const quoted = [a, b].filter((x) => env.quotes.get(x.request.id)?.length).length;
    assert.equal(quoted, 1, "exactly one of the two requests is quoted");
  } finally {
    await env.close();
  }
});

test("no quote for an address that does not hold what it would lock", async () => {
  const env = await setup();
  try {
    const empty = await iceAddress("ff11".repeat(16));
    const r = await env.request({ side: "sell", rootAmount: 100n * ROOT, userIce: empty, userEvm: env.evm.accounts[2], hashLock: newSecret().hashLock });
    assert.equal(await env.waitQuote(r.request.id, 3000), null);
  } finally {
    await env.close();
  }
});

test("a take naming a lock that never appears frees its inventory", async () => {
  const env = await setup();
  try {
    const userIce = await iceAddress("ab11".repeat(16));
    env.ice.setBalance(userIce, 1000n * ROOT);
    const r = await env.request({ side: "sell", rootAmount: 100n * ROOT, userIce, userEvm: env.evm.accounts[2], hashLock: newSecret().hashLock });
    const q = await env.waitQuote(r.request.id);
    await env.take(r.boardSecret, r.request, q, "ab".repeat(32));
    await sleep(300);
    await env.resolver.tick();
    const e = env.resolver.state[r.request.id];
    assert.equal(e.userLock, "ab".repeat(32));
    await env.advance(300 + 120 + 700);
    await env.resolver.tick();
    assert.equal(env.resolver.state[r.request.id].released, true);
  } finally {
    await env.close();
  }
});

test("quotes nobody took can hold at most half the inventory", async () => {
  const env = await setup();
  try {
    const userIce = await iceAddress("dd11".repeat(16));
    env.ice.setBalance(userIce, 60_000n * ROOT);
    // About 9.9 ETH of inventory at 0.000098 ETH per ROOT: 49 000 ROOT need 4.8 ETH, just under half.
    const big = await env.request({ side: "sell", rootAmount: 49_000n * ROOT, userIce, userEvm: env.evm.accounts[2], hashLock: newSecret().hashLock });
    assert.ok(await env.waitQuote(big.request.id), "a quote within half the inventory is made");
    const userIce2 = await iceAddress("dd22".repeat(16));
    env.ice.setBalance(userIce2, 60_000n * ROOT);
    const second = await env.request({ side: "sell", rootAmount: 49_000n * ROOT, userIce: userIce2, userEvm: env.evm.accounts[3], hashLock: newSecret().hashLock });
    assert.equal(await env.waitQuote(second.request.id, 3000), null, "a second one that would pass half is refused");
  } finally {
    await env.close();
  }
});

test("a quote is not honoured after its validity plus the short lock grace", async () => {
  const env = await setup();
  try {
    const userIce = await iceAddress("ee11".repeat(16));
    env.ice.setBalance(userIce, 1000n * ROOT);
    const userEvm = env.evm.accounts[2];
    const { hashLock } = newSecret();
    const rootAmount = 100n * ROOT;
    const r = await env.request({ side: "sell", rootAmount, userIce, userEvm, hashLock });
    const q = await env.waitQuote(r.request.id);
    assert.ok(q);
    await env.advance(300 + 300); // past validUntil + 120 s
    const lockId = env.ice.addLock({ sender: userIce, recipient: env.resolverIce, amount: rootAmount, hashLock, expiryHeight: env.ice.state.height + 4000, createdHeight: env.ice.state.height - 5 });
    await env.take(r.boardSecret, r.request, q, lockId);
    for (let i = 0; i < 4; i++) {
      await env.resolver.tick();
      await sleep(150);
    }
    const locks = await env.evm.locks({ sender: env.resolverEvm, recipient: userEvm });
    assert.equal(locks.length, 0, "no token lock for a late taker");
  } finally {
    await env.close();
  }
});
