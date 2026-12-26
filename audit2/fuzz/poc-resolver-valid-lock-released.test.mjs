// PoC (F-15, r3 only): a take is released ("the taken lock never appeared") when lockSeen is still
// false 720 s after the quote's validUntil. lockSeen is set only inside handleSell after an agreed
// read of every relay (readLockAgreed + statusAgreed). If the resolver cannot make such a read in
// that window (one relay down or behind, or the resolver itself restarting), a correct, final user
// lock is released and never funded: the user's ROOT stays locked until its 8 h expiry.
import { test } from "node:test";
import assert from "node:assert/strict";
import { sellSwap } from "./lib/poc-resolver.mjs";

test("a valid lock is released when no agreed read happened within the grace", async () => {
  const { env, request, resolverLocks } = await sellSwap();
  try {
    // no agreed read for 20 minutes: here the resolver was down; one relay down or behind for that
    // long has the same effect, since every tick then fails before lockSeen is set
    await env.advance(20 * 60);
    env.ice.mine(150);
    await env.resolver.tick();
    const e = env.resolver.state[request.id];
    assert.equal(e.released, true, "released");
    await env.advance(60);
    await env.resolver.tick();
    assert.equal((await resolverLocks()).length, 0, "the valid lock is never funded");
  } finally {
    await env.close();
    setTimeout(() => process.exit(process.exitCode ?? 0), 500);
  }
});
