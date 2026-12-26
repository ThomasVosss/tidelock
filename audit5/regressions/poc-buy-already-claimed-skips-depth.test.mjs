// MEDIUM (incomplete fix in r6: the purchase claim is confirmed at depth only when it is the
// resolver's own transaction). Anyone may submit claim(lockId, secret): the escrow pays the
// recipient whoever sends it. When the user's token lock is already claimed by someone else (a
// watcher, a bot, the user's own client) when the resolver looks, handleBuy records
// claimTx = "already 2" and the swap is done at once, with no depth check. If a reorganization drops
// that claim, the user's lock is open again, nobody claims it, and the user refunds it after expiry:
// the resolver gave the ROOT for nothing. The new depth logic (claimBlock, confirmationsOf) never runs
// for this path.
import { test } from "node:test";
import assert from "node:assert/strict";
import { setup, ETH } from "../../test/helpers/resolver-harness.mjs";
import { buyToResolverLock, ticks } from "../../audit3/ops/_lib.mjs";

test("purchase: a claim by a third party ends the swap without depth; after a reorg nobody claims", { timeout: 180_000 }, async () => {
  const env = await setup();
  try {
    const b = await buyToResolverLock(env);
    const [rootLock] = b.rootLocks();
    assert.ok(rootLock, "the resolver locked ROOT for the user");
    env.ice.claimDirect(rootLock.lock_id, b.secret); // the user takes the ROOT: the secret is public

    const snap = await env.evm.snapshot(); // the chain before the third party's claim
    const stranger = 15;
    await env.evm.setBalance(env.evm.accounts[stranger], ETH);
    await env.evm.escrow.as(stranger).write("claim", [b.userLock, `0x${b.secret}`]); // pays the resolver, 1 confirmation
    await env.advance(5); // past the relay clients' 1.5 s lock cache
    await ticks(env, 2);
    const e = env.resolver.state[b.r.request.id];
    assert.equal(e.claimTx, "already 2");
    assert.equal(e.done, true, "the swap is done on a claim one block deep");

    await env.evm.revert(snap); // the block with that claim is reorganized away
    await env.evm.mine(20);
    await ticks(env, 3);
    const l = await env.evm.escrow.read("getLock", [b.userLock]);
    assert.equal(Number(l.state), 1, "the user's token lock is open again");
    assert.equal(env.resolver.state[b.r.request.id].done, true, "and the resolver never looks at it again: the user refunds it after expiry");
  } finally {
    await env.close();
  }
});
