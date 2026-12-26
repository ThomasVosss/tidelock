// PoC: IceRootApi.status() and normalizeLock() pass relay values through unchecked, and the finality
// test `lock.createdHeight > tip.finalizedHeight` in src/protocol.mjs is a JavaScript comparison that
// is false (= "final") for NaN, strings and null. A relay (or a broken one) makes a non-final lock
// look final with: a finalized height above the tip, a non-numeric finalized height (directly or
// through the /finality/status fallback), or a lock whose `created` member is missing.
//
// No devnet needed. Run: node --test audit/iceroot/poc-status-finality-unvalidated.test.mjs
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { IceRootApi } from "../../src/iceroot/api.mjs";
import { DEFAULT_TIMING, resolverChecksUserIceLock, userChecksResolverIceLock } from "../../src/protocol.mjs";
import { ADDR, fakeRelay, hex32, lockAnswer, statusAnswer } from "./_lib.mjs";

const closers = [];
after(() => Promise.all(closers.map((c) => c())));

const TIP = 1_000;
const base = { lockId: hex32(), sender: ADDR.user, recipient: ADDR.resolver, amount: 10n ** 20n, hashLock: hex32(), expiryHeight: TIP + 3_600, createdHeight: TIP - 1 };
const order = { resolverIce: ADDR.resolver, userIce: ADDR.user, rootAmount: base.amount.toString(), hashLock: base.hashLock };
const buyOrder = { resolverIce: ADDR.user, userIce: ADDR.resolver, rootAmount: base.amount.toString(), hashLock: base.hashLock };

async function api({ status, finality, lock = {} }) {
  const r = await fakeRelay((route) => {
    if (route === "/network/status") return status;
    if (route === "/finality/status") return finality;
    if (route === "/lock") return lockAnswer({ ...base, ...lock });
  });
  closers.push(r.close);
  return new IceRootApi(r.url);
}

async function decide(a) {
  const lock = await a.lock(base.lockId);
  const tip = await a.status();
  return { tip, lock, sell: resolverChecksUserIceLock({ order, lock, tip, timing: DEFAULT_TIMING, nowSeconds: 0 }), buy: userChecksResolverIceLock({ order: buyOrder, lock, tip, timing: DEFAULT_TIMING }) };
}

test("control: an honest relay with finality 10 blocks behind the lock refuses", async () => {
  const d = await decide(await api({ status: statusAnswer({ tip: TIP, finalized: TIP - 10 }) }));
  assert.equal(d.sell.ok, false);
  assert.match(d.sell.reason, /not final/);
  assert.equal(d.buy.ok, false);
});

test("finalized height above the tip is accepted", async () => {
  const d = await decide(await api({ status: statusAnswer({ tip: TIP, finalized: 2 ** 32 }) }));
  assert.ok(d.tip.finalizedHeight > d.tip.height, "status() returns finalized > tip without complaint");
  assert.equal(d.sell.ok, true, "resolver: non-final lock treated as final");
  assert.equal(d.buy.ok, true, "user: non-final lock treated as final");
});

test("a non-numeric finalized height counts as final", async () => {
  const d = await decide(await api({ status: statusAnswer({ tip: TIP, finalized: "final" }) }));
  assert.equal(d.tip.finalizedHeight, "final");
  assert.equal(d.sell.ok, true);
});

test("the /finality/status fallback is trusted the same way", async () => {
  const d = await decide(await api({ status: statusAnswer({ tip: TIP, dropFinalized: true }), finality: { finalized_height: { height: 1 } } }));
  assert.deepEqual(d.tip.finalizedHeight, { height: 1 });
  assert.equal(d.sell.ok, true, "an object compared with > is NaN: 'final'");
});

test("a lock without a created height counts as final", async () => {
  const d = await decide(await api({ status: statusAnswer({ tip: TIP, finalized: TIP - 500 }), lock: { createdHeight: null } }));
  assert.equal(d.lock.createdHeight, null);
  assert.equal(d.sell.ok, true, "null > number is false: 'final'");
  assert.equal(d.buy.ok, true);
});

test("status() reports another chain and an unsynced node; nothing checks either", async () => {
  const d = await decide(await api({ status: statusAnswer({ tip: TIP, finalized: TIP - 1, synced: false, chainId: 17668, genesis: "35".repeat(32) }) }));
  assert.equal(d.tip.synced, false);
  assert.equal(d.tip.chainId, 17668);
  assert.equal(d.sell.ok, true, "the decision is made on a node of another chain that says it is not synced");
});
