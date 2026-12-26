// PoC (model R1, finding F1): BUY. After the resolver sends its ROOT lock, handleBuy waits for
// `iceLock(e.myLock)` (readLockAgreed) to return the lock before it ever looks for the user's
// claim. readLockAgreed returns null as soon as ONE relay answers 404 for the lock id. A user who
// runs one of the resolver's IceRoot relays answers 404 for that lock forever: the resolver stays in
// the "not on chain yet" branch, never reads the secret the user's ROOT claim publishes, and the
// user refunds its tokens after expiry. The user ends with the ROOT and its tokens.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ESCROW_ABI } from "../../src/evm.mjs";
import { T, buySwap, ticks, twoRelaySetup } from "./poc-lib.mjs";

test("control: with both relays honest the same swap is claimed by the resolver", async () => {
  const { env, liar } = await twoRelaySetup();
  try {
    const s = await buySwap(env);
    await env.evm.mine(2);
    await ticks(env, 3);
    const mine = [...env.ice.state.locks.values()].find((l) => l.sender === env.resolverIce && l.hash_lock === s.sec.hashLock);
    env.ice.claimDirect(mine.lock_id, s.sec.secret);
    for (let i = 0; i < 3; i++) {
      await env.advance(600); // past the client's 1.5 s lock cache
      await ticks(env, 1);
    }
    assert.equal((await env.evm.escrow.read("getLock", [s.userLock])).state, 2, "the resolver claimed the tokens");
  } finally {
    await env.close();
  }
});

// (The harness clock offset is process-wide: the control runs first.)
test("BUY: one relay answering 404 for the resolver's own lock hides the user's claim; the resolver loses the ROOT", async () => {
  const { env, liar } = await twoRelaySetup();
  try {
    const s = await buySwap(env);
    await env.evm.mine(2);
    // The user's relay: honest about everything except the resolver's ROOT lock, which it "never saw".
    liar.rule = (route, body, json) => (route === "/lock" && json?.lock?.sender === env.resolverIce ? [404, { error: { message: "lock not found" } }] : undefined);
    await ticks(env, 3);
    const mine = [...env.ice.state.locks.values()].find((l) => l.sender === env.resolverIce && l.hash_lock === s.sec.hashLock);
    assert.ok(mine && mine.state === "open", "the resolver locked ROOT for the user");

    // The user claims the ROOT: the secret is on IceRoot, readable from the honest relay.
    env.ice.claimDirect(mine.lock_id, s.sec.secret);
    for (let i = 0; i < 20; i++) {
      await ticks(env, 1);
      await env.advance(600);
    }
    const st = Object.values(env.resolver.state).find((e) => e.request.hashLock === s.sec.hashLock);
    assert.ok(!st.onChain && !st.secret && !st.claimTx, "the resolver never left the on-chain gate, never read the secret");
    assert.equal((await env.evm.escrow.read("getLock", [s.userLock])).state, 1, "the user's tokens are still unclaimed");

    // Past the token lock's expiry the user takes its tokens back.
    await env.advance(T.evmLongSeconds);
    await env.evm.escrow.as(s.u.evmIndex).write("refund", [s.userLock]);
    assert.equal((await env.evm.escrow.read("getLock", [s.userLock])).state, 3, "tokens refunded to the user");
    assert.equal(mine.state, "claimed", "and the ROOT went to the user: the resolver lost the swap");
    await ticks(env, 2);
    assert.ok(!Object.values(env.resolver.state).find((e) => e.request.hashLock === s.sec.hashLock).claimTx, "no claim was ever sent");
  } finally {
    await env.close();
  }
});
