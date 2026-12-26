// PoC (model R4, finding F2): BUY. After its ROOT lock is on chain the resolver reads it from every
// relay; when no answer shows a claim with the secret, it takes the first "open" answer, else the
// first answer, and `lock.state === "refunded"` sets refundConfirmed, which ends the swap. During one
// read in which the honest relay fails, the user's relay answers "refunded": the resolver stops
// watching. The user then claims the ROOT and, after expiry, refunds its tokens.
import { test } from "node:test";
import assert from "node:assert/strict";
import { T, buySwap, ticks, twoRelaySetup } from "./poc-lib.mjs";

test("BUY: one 'refunded' answer while the honest relay is down ends the resolver's watch; the user takes both", async () => {
  const { env, liar, honest } = await twoRelaySetup();
  try {
    const s = await buySwap(env);
    await env.evm.mine(2);
    await ticks(env, 2);
    await env.advance(5);
    await ticks(env, 1);
    const mine = [...env.ice.state.locks.values()].find((l) => l.sender === env.resolverIce && l.hash_lock === s.sec.hashLock);
    const e = () => Object.values(env.resolver.state).find((x) => x.request.hashLock === s.sec.hashLock);
    assert.ok(mine && e().onChain, "the resolver's ROOT lock is on chain");

    honest.rule = (route) => (route === "/lock" ? "down" : undefined);
    liar.rule = (route, body, json) => (route === "/lock" && json?.lock ? { ...json, lock: { ...json.lock, state: "refunded", closed: { height: json.lock.created.height + 1 } } } : undefined);
    await env.advance(5);
    await ticks(env, 1);
    honest.rule = liar.rule = null;
    assert.equal(e().refundConfirmed, true);
    assert.equal(e().done, true, "the swap is done in the resolver's state");

    env.ice.claimDirect(mine.lock_id, s.sec.secret); // the user claims the ROOT: the secret is public
    for (let i = 0; i < 10; i++) {
      await env.advance(600);
      await ticks(env, 1);
    }
    assert.ok(!e().claimTx, "the resolver never claimed the tokens");
    await env.advance(T.evmLongSeconds);
    await env.evm.escrow.as(s.u.evmIndex).write("refund", [s.userLock]);
    assert.equal((await env.evm.escrow.read("getLock", [s.userLock])).state, 3, "tokens refunded to the user");
    assert.equal(mine.state, "claimed", "and the ROOT is the user's");
  } finally {
    await env.close();
  }
});
