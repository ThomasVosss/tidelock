// PoC: readLockAgreed makes several relays agree on a lock's terms, but every input that decides
// time and finality comes from ONE relay: the tip and finalized height (`ice.status()`, apis[0] /
// m.ice), and the lock's state and created height (reads[0] only; not in the agreement key).
// One stale or lying first relay therefore beats the multi-relay agreement the README promises.
//
// No devnet needed: three in-process relays answer like the node API.
// Run: node --test audit/iceroot/poc-single-relay-tip-and-state.test.mjs
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { IceRootApi, readLockAgreed } from "../../src/iceroot/api.mjs";
import { DEFAULT_TIMING, resolverChecksUserEvmLock, resolverChecksUserIceLock, userChecksResolverIceLock } from "../../src/protocol.mjs";
import { ADDR, fakeRelay, hex32, lockAnswer, statusAnswer } from "./_lib.mjs";

const timing = DEFAULT_TIMING;
const closers = [];
after(() => Promise.all(closers.map((c) => c())));

async function relays(lock, statuses, lockOverride = []) {
  const urls = [];
  for (let i = 0; i < statuses.length; i++) {
    const r = await fakeRelay((route) => {
      if (route === "/lock") return lockAnswer({ ...lock, ...(lockOverride[i] ?? {}) });
      if (route === "/network/status") return statuses[i];
    });
    closers.push(r.close);
    urls.push(r.url);
  }
  return urls.map((u) => new IceRootApi(u));
}

test("SELL: a stale first relay makes the resolver lock tokens against a ROOT lock that expires too soon", async () => {
  const TRUE_TIP = 8_700;
  const lock = { lockId: hex32(), sender: ADDR.user, recipient: ADDR.resolver, amount: 10n ** 20n, hashLock: hex32(), expiryHeight: 10_000, createdHeight: 5_000 };
  const order = { resolverIce: ADDR.resolver, userIce: ADDR.user, rootAmount: lock.amount.toString(), hashLock: lock.hashLock };
  // The user made its lock at 5 000 and takes the quote hours later. Relay 0 stopped following the chain 3 200 blocks (7 h) ago; it even says so (synced: false,
  // a block time hours old). Relays 1 and 2 are current. All three report the same lock terms.
  const stale = statusAnswer({ tip: 5_500, finalized: 5_490, synced: false, timestampMs: Date.now() - 3_200 * 8_000 });
  const current = statusAnswer({ tip: TRUE_TIP, finalized: TRUE_TIP - 10 });
  const apis = await relays(lock, [stale, current, current]);

  // Exactly the resolver's sequence in src/resolver/bot.mjs handleSell:
  const agreed = await readLockAgreed(apis, lock.lockId);
  const tip = await apis[0].status();
  const nowSeconds = Math.floor(Date.now() / 1000);
  const decision = resolverChecksUserIceLock({ order, lock: agreed, tip, timing, nowSeconds });

  const honest = resolverChecksUserIceLock({ order, lock: agreed, tip: await apis[1].status(), timing, nowSeconds });
  assert.equal(honest.ok, false, "with the real tip the resolver must refuse");
  assert.match(honest.reason, /expires too soon/);
  assert.equal(tip.synced, false, "status() reported synced:false and nobody looked");
  assert.equal(decision.ok, true, "the resolver locks tokens anyway");
  const realSecondsLeft = (lock.expiryHeight - TRUE_TIP) * timing.blockSeconds;
  const resolverNeeds = timing.evmShortSeconds + timing.safetySeconds;
  console.log(`  ROOT lock really has ${realSecondsLeft / 3600} h left; the resolver needs ${resolverNeeds / 3600} h; token lock expires in ${timing.evmShortSeconds / 3600} h`);
  // The user claims the tokens late (just before the token lock expiry): by then the ROOT lock is
  // past its expiry, and the user refunds the ROOT too.
  assert.ok(realSecondsLeft < timing.evmShortSeconds, "the ROOT lock expires before the token lock: user keeps both");
});

test("BUY: an inflated tip on the first relay makes the resolver's ROOT lock outlive the user's token lock", async () => {
  const TRUE_TIP = 8_000;
  const now = Math.floor(Date.now() / 1000);
  const order = { resolverEvm: "0x" + "aa".repeat(20), userEvm: "0x" + "bb".repeat(20), token: "0x" + "cc".repeat(20), hashLock: hex32(), tokenAmount: "1000", userIce: ADDR.user, resolverIce: ADDR.resolver, rootAmount: (10n ** 20n).toString() };
  const evmLock = { state: 1, sender: order.userEvm, recipient: order.resolverEvm, token: order.token, hashLock: "0x" + order.hashLock, amount: 1000n, expiry: now + timing.evmLongSeconds };
  const [api0] = await relays({ lockId: hex32(), sender: ADDR.resolver, recipient: ADDR.user, amount: 1n, hashLock: order.hashLock, expiryHeight: 1 }, [statusAnswer({ tip: TRUE_TIP + 4_000, finalized: TRUE_TIP + 3_990 })]);
  // bot.mjs handleBuy: iceTip = await ice.status(); check = resolverChecksUserEvmLock(...)
  const check = resolverChecksUserEvmLock({ order, evmLock, nowSeconds: now, confirmations: 10, timing, minConfirmations: 3, iceTip: await api0.status() });
  assert.equal(check.ok, true);
  const rootLockEndsAt = now + (check.iceExpiryHeight - TRUE_TIP) * timing.blockSeconds;
  console.log(`  token lock refundable after ${(evmLock.expiry - now) / 3600} h; resolver's ROOT lock claimable for ${(rootLockEndsAt - now) / 3600} h`);
  assert.ok(rootLockEndsAt > evmLock.expiry, "the user refunds the token lock, then claims the ROOT");
  // The user's own check has no upper bound on the expiry either.
  const l = { kind: "htlc", state: "open", assetId: "0".repeat(64), recipient: ADDR.user, sender: ADDR.resolver, amount: 10n ** 20n, hashLock: order.hashLock, createdHeight: TRUE_TIP + 1, expiryHeight: check.iceExpiryHeight };
  assert.equal(userChecksResolverIceLock({ order, lock: l, tip: { height: TRUE_TIP + 10, finalizedHeight: TRUE_TIP + 5 }, timing }).ok, true);
});

test("readLockAgreed: relays that disagree on state and created height still 'agree'", async () => {
  const lock = { lockId: hex32(), sender: ADDR.user, recipient: ADDR.resolver, amount: 10n ** 20n, hashLock: hex32(), expiryHeight: 10_000, createdHeight: 7_000 };
  const st = statusAnswer({ tip: 7_100, finalized: 7_050 });
  // relay 0: created long ago (so "final"), or already claimed. Relays 1 and 2: the truth.
  const apis = await relays(lock, [st, st, st], [{ createdHeight: 100 }, {}, {}]);
  const agreed = await readLockAgreed(apis, lock.lockId);
  assert.equal(agreed.createdHeight, 100, "relay 0's created height is the one used for finality");
  const order = { resolverIce: ADDR.resolver, userIce: ADDR.user, rootAmount: lock.amount.toString(), hashLock: lock.hashLock };
  // The other relays say finalized 7 050 < created 7 000? No: say finalized 6 900 (lock not final).
  const notFinal = { height: 7_100, finalizedHeight: 6_900 };
  assert.equal(resolverChecksUserIceLock({ order, lock: agreed, tip: notFinal, timing, nowSeconds: 0 }).ok, true, "a non-final lock passes the finality check");

  const apis2 = await relays(lock, [st, st, st], [{ state: "claimed", secret: "00".repeat(32) }, {}, {}]);
  const agreed2 = await readLockAgreed(apis2, lock.lockId);
  assert.equal(agreed2.state, "claimed", "no disagreement raised: state is not compared");
  // bot.mjs handleSell: `if (lock && lock.state !== "open") e.done = true` -- and in the claim path
  // `ice.lock(e.userLock)` alone decides `e.claimTx = "already claimed"`: the resolver stops claiming.
});
