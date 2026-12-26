// PoC (finding A4, r6): BUY. r6 counts the resolver's claim of the user's tokens as final once it is
// evm.minConfirmations deep (12), and before that re-sends it if a reorganization reopens the lock.
// The decision is taken at exactly 12 confirmations, so a reorganization of 12 blocks, the depth
// the resolver is configured to tolerate, can still drop the claim after the swap was closed: the
// lock is open again, the resolver never looks at it, and the user refunds its tokens at expiry
// while keeping the ROOT it claimed. The control (11 blocks) shows the r6 re-send working.
// The reorganization is emulated with evm_snapshot / evm_revert on the in-process chain, which also
// evicts the claim from the pool (the worst case: a dropped transaction that is not re-included).
import { test } from "node:test";
import assert from "node:assert/strict";
import { T, buySwap, entry, relaySetup, sleep, ticks } from "./poc-lib.mjs";

async function run(depth) {
  const { env } = await relaySetup({ liarFirst: false });
  env.config.evm.minConfirmations = 12; // the resolver's default
  try {
    const s = await buySwap(env);
    await env.evm.mine(12);
    await ticks(env, 2);
    const root = [...env.ice.state.locks.values()].find((l) => l.sender === env.resolverIce && l.hash_lock === s.sec.hashLock);
    assert.ok(root, "the resolver locked ROOT");
    env.ice.claimDirect(root.lock_id, s.sec.secret); // the user claims the ROOT
    const snap = await env.evm.snapshot();
    await ticks(env, 1); // the resolver claims the tokens (one block)
    assert.equal((await env.evm.escrow.read("getLock", [s.userLock])).state, 2, "claimed");
    await env.evm.mine(depth - 1); // the claim is now exactly `depth` blocks deep
    await sleep(1600); // past the read caches, without mining another block
    await env.resolver.tick();
    const closedBefore = !!entry(env, s.sec.hashLock).done;
    await env.evm.revert(snap); // a reorganization of `depth` blocks drops the claim
    for (let i = 0; i < 4; i++) await ticks(env, 1, 30);
    const claimedAgain = (await env.evm.escrow.read("getLock", [s.userLock])).state === 2;
    return { env, s, closedBefore, claimedAgain };
  } catch (e) {
    await env.close();
    throw e;
  }
}

test("control: an 11-block reorganization reopens the lock before the swap is closed; the resolver claims again", async () => {
  const { env, closedBefore, claimedAgain } = await run(11);
  try {
    assert.equal(closedBefore, false);
    assert.equal(claimedAgain, true);
  } finally {
    await env.close();
  }
});

test("BUY: a 12-block reorganization drops a claim taken as final at 12; the user keeps ROOT and tokens", async () => {
  const { env, s, closedBefore, claimedAgain } = await run(12);
  try {
    assert.equal(closedBefore, true, "the swap was closed at exactly 12 confirmations");
    assert.equal(claimedAgain, false, "the dropped claim is never sent again");
    await env.advance(T.evmLongSeconds);
    await env.evm.escrow.as(s.u.evmIndex).write("refund", [s.userLock]);
    assert.equal((await env.evm.escrow.read("getLock", [s.userLock])).state, 3, "the user refunds its tokens");
  } finally {
    await env.close();
  }
});
