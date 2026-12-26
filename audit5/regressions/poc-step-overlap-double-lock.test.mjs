// CRITICAL (regression from the tick deadline change, ops patch 08). tickInner now races every swap
// step against stepTimeoutMs and moves on, but the step keeps running. The next tick starts the
// same swap's step again while the first one is still inside handleSell's "decide and lock" block
// (guarded only by `if (!e.lockTx)` read at the top). Both steps pass every check, both read a
// pending nonce, and both send a token lock for the same hash lock: the user claims both with the
// one secret and the resolver pays the order twice.
//
// The slow step here is one eth_getLogs answer (the "prior lock" search) that the RPC returns late,
// with the logs as they were when it was asked. Any slow read before the lock does the same
// (a price feed, an IceRoot relay at its timeout, a slow RPC with viem's retries).
import { test } from "node:test";
import assert from "node:assert/strict";
import { setup, newSecret, iceAddress, ROOT, sleep } from "../../test/helpers/resolver-harness.mjs";

test("a step that outlives stepTimeoutMs runs again in the next tick: two token locks for one order", { timeout: 120_000 }, async () => {
  const env = await setup({ config: { stepTimeoutMs: 1500 } });
  try {
    const userIce = await iceAddress("5e".repeat(32));
    const rootAmount = 1_000n * ROOT;
    env.ice.setBalance(userIce, rootAmount * 2n);
    const userIdx = 6;
    const userEvm = env.evm.accounts[userIdx];
    const { secret, hashLock } = newSecret();
    const r = await env.request({ side: "sell", rootAmount, userIce, userEvm, hashLock });
    const q = await env.waitQuote(r.request.id);
    assert.ok(q, "quoted");
    const h = env.ice.state.height;
    const userLock = env.ice.addLock({ sender: userIce, recipient: env.resolverIce, amount: rootAmount, hashLock, expiryHeight: h + 3600, createdHeight: h - 5 });
    await env.take(r.boardSecret, r.request, q, userLock);
    await sleep(300);

    // The next eth_getLogs is answered 4 s late, with the logs of the moment it was asked.
    let slow = true;
    env.evm.rpc.hook = async (method, params, forward) => {
      const out = await forward(method, params);
      if (method === "eth_getLogs" && slow) {
        slow = false;
        await sleep(4000);
      }
      return out;
    };

    await env.resolver.tick(); // its step for this swap is still waiting on the slow answer when the tick ends
    await env.resolver.tick(); // the same swap's step again: it locks
    await sleep(6000); // the first step wakes up and goes on
    env.evm.rpc.hook = null;

    const locks = (await env.evm.locks({ sender: env.resolverEvm, recipient: userEvm })).filter((l) => l.hashLock.slice(2) === hashLock);
    assert.equal(locks.length, 2, `the resolver locked ${locks.length} time(s) for one order`);

    // Both open with the same secret: the user takes the order's amount twice.
    const before = await env.evm.balance(userEvm);
    for (const l of locks) await env.evm.escrow.as(userIdx).write("claim", [l.lockId, `0x${secret}`]);
    const gained = (await env.evm.balance(userEvm)) - before;
    assert.ok(gained > BigInt(q.tokenAmount) * 19n / 10n, `the user received ${gained} for an order of ${q.tokenAmount}`);
  } finally {
    await env.close();
  }
});
