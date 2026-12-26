// PoC: the purchase path's "already locked ROOT for this hash lock?" search (bot.mjs handleBuy) asks
// /account/locks with no state, expecting every state ("after a restore from an older copy, the
// earlier lock may already be claimed by the user"). The node lists OPEN locks only, whatever the
// request says (heartwood api_views.rs account_lock_rows: `state: Some(ESCROW_OPEN)`; a `state`
// other than "open" is refused with bad_flag). A resolver whose state file falls back to an older
// copy (the .bak the bot itself keeps for that) after the buyer has claimed the first ROOT lock
// locks ROOT a second time; the buyer claims it with the same secret.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { setup, newSecret, iceAddress, ROOT, sleep } from "../../test/helpers/resolver-harness.mjs";
import { NATIVE } from "../../src/evm.mjs";

test("after a state rollback the resolver locks ROOT again for a purchase whose first lock was claimed", async () => {
  const env = await setup();
  try {
    const userIce = await iceAddress("b0b1".repeat(16));
    const userEvm = env.evm.accounts[2];
    const { secret, hashLock } = newSecret();
    const rootAmount = 100n * ROOT;
    const r = await env.request({ side: "buy", rootAmount, userIce, userEvm, hashLock });
    const q = await env.waitQuote(r.request.id);
    assert.ok(q);
    const lockId = await env.evm.userLock(2, { token: NATIVE, recipient: env.resolverEvm, amount: BigInt(q.tokenAmount), hashLock, expiry: (await env.evm.now()) + 12 * 3600 });
    await env.take(r.boardSecret, r.request, q, lockId.slice(2));
    await sleep(300);
    // The take is recorded (and saved) as soon as it arrives: an older copy, from before the ROOT lock.
    const older = readFileSync(env.config.stateFile, "utf8");
    assert.ok(JSON.parse(older)[r.request.id]?.userLock, "the older copy knows the take");
    for (let i = 0; i < 3 && !env.resolver.state[r.request.id].myLock; i++) await env.resolver.tick();
    const first = env.resolver.state[r.request.id].myLock;
    assert.ok(first, "the resolver locked ROOT");

    // The buyer claims at once (its secret is now public on IceRoot).
    env.ice.claimDirect(first, secret);

    // The state file is rolled back to the older copy (a restore, or the .bak fallback).
    env.resolver.stop();
    writeFileSync(env.config.stateFile, older);
    await env.restart();
    for (let i = 0; i < 3; i++) {
      await env.resolver.tick();
      await sleep(200);
    }
    const ours = [...env.ice.state.locks.values()].filter((l) => l.sender === env.resolverIce && l.hash_lock === hashLock);
    console.log(`ROOT locks of the resolver for one purchase: ${ours.length} (${ours.map((l) => l.state).join(", ")})`);
    assert.equal(ours.length, 2, "a second ROOT lock for the same swap");
    const second = ours.find((l) => l.state === "open");
    const before = env.ice.balance(userIce);
    env.ice.claimDirect(second.lock_id, secret);
    assert.equal(env.ice.balance(userIce) - before, rootAmount, "the buyer takes the second ROOT lock as well");
  } finally {
    await env.close();
  }
});
