// PoC (F-10): a take whose lock matches the order (r3: lockSeen) but never passes the check, here a
// lock that expires too early, keeps its inventory committed for as long as the user leaves that
// lock open: handleSell waits for good ("expires too soon") and the swap is never released. On r2
// any made-up lock id did the same; on r3 the user needs a real lock, and gets its ROOT back after
// expiry whenever it likes while the hold goes on.
import { test } from "node:test";
import assert from "node:assert/strict";
import { T, sellSwap } from "./lib/poc-resolver.mjs";

test("a matching but too short lock holds the quote's inventory indefinitely", async () => {
  const short = Math.floor((T.evmShortSeconds + T.safetySeconds) / T.blockSeconds) - 50;
  const { env, request, resolverLocks } = await sellSwap({ expiryBlocks: short });
  await env.resolver.tick(); // the resolver sees the lock: it matches the order, but expires too soon
  for (let h = 0; h < 24; h++) {
    await env.advance(3600);
    env.ice.mine(450);
    await env.resolver.tick();
  }
  const e = env.resolver.state[request.id];
  assert.equal((await resolverLocks()).length, 0, "never funded (correct)");
  try {
  assert.ok(e && !e.done && !e.released && !e.myLock && e.commit?.token, "but still committed 24 h later");
  } finally {
    await env.close();
    setTimeout(() => process.exit(process.exitCode ?? 0), 500);
  }
});
