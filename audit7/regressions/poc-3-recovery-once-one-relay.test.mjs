// MEDIUM (needs a state rollback). recoverFromChain runs once, at start, and its errors are only
// logged: one failed Ethereum log query (an RPC hiccup at the moment of the restart) or one IceRoot
// relay answering 404 for the journaled ROOT lock (firstOk takes the first relay that does not
// throw, and a 404 is a null answer, not a throw) drops the purchase for good. The buyer claims the
// ROOT and the resolver never claims the tokens: the loss C-1 was fixed for.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { setup, startFakeIce, newSecret, iceAddress, ROOT, sleep } from "../../test/helpers/resolver-harness.mjs";
import { NATIVE } from "../../src/evm.mjs";

async function boughtThenRolledBack(env) {
  const older = readFileSync(env.config.stateFile, "utf8");
  const userIce = await iceAddress("d3d3".repeat(16));
  const { secret, hashLock } = newSecret();
  const r = await env.request({ side: "buy", rootAmount: 100n * ROOT, userIce, userEvm: env.evm.accounts[2], hashLock });
  const q = await env.waitQuote(r.request.id);
  const real = await env.evm.userLock(2, { token: NATIVE, recipient: env.resolverEvm, amount: BigInt(q.tokenAmount), hashLock, expiry: (await env.evm.now()) + 12 * 3600 });
  await env.take(r.boardSecret, r.request, q, real.slice(2));
  await sleep(300);
  await env.evm.mine(3);
  for (let i = 0; i < 4 && !env.resolver.state[r.request.id]?.myLock; i++) await env.resolver.tick();
  const rootLock = env.resolver.state[r.request.id].myLock;
  assert.ok(rootLock);
  await env.advance(200); // the copy is minutes old: a restart no longer replays the request (since = now - 120)
  return { older, real, rootLock, secret };
}

test("one failed log query at start: the purchase is never recovered", async () => {
  const env = await setup();
  try {
    const { older, real, rootLock, secret } = await boughtThenRolledBack(env);
    env.ice.mine(5);
    env.ice.claimDirect(rootLock, secret);
    env.resolver.stop();
    writeFileSync(env.config.stateFile, older);
    let failed = 0;
    env.evm.rpc.hook = async (method, params, forward) => {
      if (method === "eth_getLogs" && failed++ === 0) throw new Error("upstream timeout");
      return forward(method, params);
    };
    await env.restart();
    env.evm.rpc.hook = null;
    for (let i = 0; i < 8; i++) {
      await env.resolver.tick();
      await env.evm.mine(3);
      await sleep(50);
    }
    assert.ok(!Object.values(env.resolver.state).some((e) => e.recovered), "nothing recovered, and nothing tries again");
    assert.equal(Number((await env.evm.escrow.read("getLock", [real])).state), 1, "the buyer's tokens are never claimed");
  } finally {
    await env.close();
  }
});

test("the first relay answers 404 for the journaled ROOT lock at start: the purchase is never recovered", async () => {
  const lagging = await startFakeIce(); // a second relay that has not seen the lock (or lies)
  const env = await setup();
  try {
    lagging.state.height = env.ice.state.height;
    const { older, real, rootLock, secret } = await boughtThenRolledBack(env);
    env.ice.mine(5);
    env.ice.claimDirect(rootLock, secret);
    lagging.state.height = env.ice.state.height;
    env.resolver.stop();
    writeFileSync(env.config.stateFile, older);
    env.config.ice.relays = [lagging.url, env.ice.url]; // the lagging relay is listed first
    await env.restart();
    for (let i = 0; i < 6; i++) {
      await env.resolver.tick();
      await env.evm.mine(3);
      await sleep(50);
    }
    assert.ok(!Object.values(env.resolver.state).some((e) => e.recovered), "one relay's 404 hid the purchase");
    assert.equal(Number((await env.evm.escrow.read("getLock", [real])).state), 1, "the buyer's tokens are never claimed");
  } finally {
    await env.close();
    lagging.close();
  }
});
