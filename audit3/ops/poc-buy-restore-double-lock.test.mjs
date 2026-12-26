// HIGH. F-2's fix searches the chain for an earlier lock before locking, so that a state file
// restored from an older copy "never makes it lock twice for one hash lock" (README). On a
// purchase the search is ice.incomingHashLocks(o.userIce), which asks the node for OPEN locks only
// (src/iceroot/api.mjs: state "open"). Once the user has claimed the resolver's first ROOT lock
// (which is the normal next step, minutes after the lock), that lock is no longer open, the search
// misses it, and the resolver locks the ROOT a second time. The secret is already public, so the
// second lock is claimable at once by anyone on the user's behalf. And the resolver, which no
// longer knows its first lock, never reads the secret from it: it waits on the second lock.
//
// Steps: a purchase up to the resolver's ROOT lock; a copy of the state as it was before the lock
// (the entry without myLock / onChain / posted); the user claims the ROOT; the resolver is
// restarted from the older copy; one tick: a second ROOT lock with the same hash lock.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { setup, ROOT } from "../../test/helpers/resolver-harness.mjs";
import { buyToResolverLock, ticks, say } from "./_lib.mjs";

test("BUY: restart from an older state after the user claimed -> the resolver locks the ROOT again", { timeout: 300_000 }, async () => {
  const env = await setup();
  try {
    const b = await buyToResolverLock(env);
    assert.equal(b.rootLocks().length, 1, "first ROOT lock");
    await ticks(env, 1);
    env.resolver.stop();
    const f = env.config.stateFile;
    const st = JSON.parse(readFileSync(f, "utf8"));
    const e = st[b.r.request.id];
    for (const k of ["myLock", "myLockBytes", "onChain", "posted", "waiting"]) delete e[k];
    // The user claims its ROOT: the secret is now public on IceRoot.
    env.ice.claimDirect(b.rootLocks()[0].lock_id, b.secret);
    writeFileSync(f, JSON.stringify(st)); // the older copy, as a backup restore puts it back
    await env.restart();
    await ticks(env, 2);
    const locks = b.rootLocks();
    say(`ROOT locks from the resolver for this hash lock: ${locks.length} (${locks.map((l) => l.state).join(", ")})`);
    assert.equal(locks.length, 2, "a second ROOT lock for the same hash lock");
    env.ice.claimDirect(locks.find((l) => l.state === "open").lock_id, b.secret);
    const paid = locks.reduce((a, l) => a + BigInt(l.amount), 0n);
    assert.equal(paid, 2n * b.rootAmount, "the user received the ROOT twice");
    say(`user received ${paid / ROOT} ROOT for one ${b.rootAmount / ROOT} ROOT order`);
  } finally {
    await env.close();
  }
});
