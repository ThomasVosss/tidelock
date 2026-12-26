// MEDIUM (real: no rollback needed; grows with the resolver's own history and with locks anyone can
// send it). At every start, recoverFromChain reads every escrow lock the resolver ever made that the
// state does not hold (finished swaps are dropped from the state after 30 days, so after a month
// that is every finished sale whose lock was claimed: state 2 passes the "not refunded" filter), and
// for EACH of them reads EVERY open ROOT lock sent to the resolver (one /lock request each, no
// filter by hash lock although the list carries it). Open ROOT locks to the resolver cost a
// stranger one fee each (and come back at expiry). The start waits for all of it before the loop
// runs, so no claim or refund of a live swap goes out meanwhile. Requests = old sales x incoming
// locks: 500 sales x 5 000 dust locks is 2.5 million relay requests per start.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { setup, newSecret, iceAddress, ROOT } from "../../test/helpers/resolver-harness.mjs";
import { NATIVE } from "../../src/evm.mjs";

test("start-up recovery reads (finished sales) x (incoming ROOT locks) locks before the loop starts", async () => {
  const env = await setup();
  try {
    const N = 8, K = 100;
    const userEvm = env.evm.accounts[2];
    for (let i = 0; i < N; i++) {
      // a finished sale of long ago: our lock, claimed by the user
      const { secret, hashLock } = newSecret();
      const id = await env.evm.userLock(1, { token: NATIVE, recipient: userEvm, amount: 10n ** 12n, hashLock, expiry: (await env.evm.now()) + 3600 });
      await env.evm.escrow.as(2).write("claim", [id, `0x${secret}`]);
    }
    const stranger = await iceAddress("d4d4".repeat(16));
    for (let i = 0; i < K; i++) env.ice.addLock({ sender: stranger, recipient: env.resolverIce, amount: 1n, hashLock: randomBytes(32).toString("hex"), expiryHeight: env.ice.state.height + 50_000 });
    env.ice.state.latencyMs = 20; // a public relay's round trip (rate limits make it far longer)
    const before = env.ice.state.requests;
    const t0 = Date.now();
    await env.restart();
    const secs = (Date.now() - t0) / 1000, reqs = env.ice.state.requests - before;
    console.log(`restart with ${N} old sales and ${K} incoming locks: ${reqs} IceRoot requests, ${secs.toFixed(1)} s before the loop could run`);
    assert.ok(reqs >= N * K * 0.9, "one request per (old sale, incoming lock)");
  } finally {
    env.ice.state.latencyMs = 0;
    await env.close();
  }
});
