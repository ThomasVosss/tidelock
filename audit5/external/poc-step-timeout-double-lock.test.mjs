// PoC: a resolver step that outlives stepTimeoutMs keeps running while the next tick starts the same
// swap again. Both runs pass the "already locked?" search before either lock is mined, and the
// resolver locks its tokens twice for one hash lock. The user claims both locks with one secret and
// is paid twice for one ROOT lock.
//
// The slow call here is eth_getLogs (the search for an earlier lock of the resolver, run over the
// escrow's whole history from fromBlock): on a public RPC a getLogs over a long range is the call
// most likely to take longer than the step budget. The RPC answers from the chain as it is when the
// call arrives, and the answer reaches the resolver later, as with any slow node.
import { test } from "node:test";
import assert from "node:assert/strict";
import { setup, newSecret, iceAddress, ROOT, sleep } from "../../test/helpers/resolver-harness.mjs";

test("a step past stepTimeoutMs runs again concurrently and locks the resolver's tokens twice", async () => {
  const env = await setup({ config: { stepTimeoutMs: 400 } });
  try {
    const userIce = await iceAddress("5a11".repeat(16));
    env.ice.setBalance(userIce, 1000n * ROOT);
    const userEvm = env.evm.accounts[2];
    const { secret, hashLock } = newSecret();
    const rootAmount = 100n * ROOT;
    const r = await env.request({ side: "sell", rootAmount, userIce, userEvm, hashLock });
    const q = await env.waitQuote(r.request.id);
    assert.ok(q, "quoted");
    const lockId = env.ice.addLock({ sender: userIce, recipient: env.resolverIce, amount: rootAmount, hashLock, expiryHeight: env.ice.state.height + 3600, createdHeight: env.ice.state.height - 5 });
    await env.take(r.boardSecret, r.request, q, lockId);
    await sleep(300);

    // From now on eth_getLogs is answered 1.5 s late (the query itself runs at once).
    env.evm.rpc.hook = async (method, params, forward) => {
      const out = await forward(method, params);
      if (method === "eth_getLogs") await sleep(1500);
      return out;
    };
    await env.resolver.tick(); // the step is cut off after 400 ms and keeps running
    await env.resolver.tick(); // the same swap is started again while the first run is in flight
    await sleep(6000); // both runs finish
    env.evm.rpc.hook = null;

    const locks = (await env.evm.locks({ sender: env.resolverEvm, recipient: userEvm })).filter((l) => l.hashLock.slice(2) === hashLock);
    console.log(`token locks of the resolver for one hash lock: ${locks.length}`);
    assert.ok(locks.length >= 2, "expected two locks for one swap (the race)");

    // The user claims every one of them with the one secret.
    const before = await env.evm.balance(userEvm);
    for (const l of locks) await env.evm.escrow.as(3).write("claim", [l.lockId, `0x${secret}`]);
    const gained = (await env.evm.balance(userEvm)) - before;
    console.log(`the user received ${gained} wei for one ROOT lock quoted at ${q.tokenAmount}`);
    assert.equal(gained, BigInt(q.tokenAmount) * BigInt(locks.length));
  } finally {
    await env.close();
  }
});
