// PoC: readLockAgreed is meant to stop one lying IceRoot relay from making the user reveal the
// secret, but only the lock TERMS are compared across relays. The tip height, the finalized height,
// the lock's state and createdHeight, and the claim submission itself all come from relays[0]
// (m.ice; the web app also builds keySigner with ice = relays[0]). A resolver that runs (or
// controls) that relay makes the user broadcast the secret to it for a ROOT lock that every honest
// relay says is expired / not final, or makes the app show a false "claimed" / "Done".
import { test } from "node:test";
import assert from "node:assert/strict";
import { advance, keySigner, secretStillPrivate } from "../../src/client/swap.mjs";
import { readLockAgreed } from "../../src/iceroot/api.mjs";
import { DEFAULT_TIMING, orderOf, userChecksResolverIceLock } from "../../src/protocol.mjs";
import { FakeRelay, RESOLVER_ICE, USER_ICE, fakePool, iceLock, market, nowS, randHex, swapRecord } from "./helpers.mjs";

const TOKEN = "0x1111111111111111111111111111111111111111";
const ESCROW = "0x2222222222222222222222222222222222222222";
const USER_EVM = "0x3333333333333333333333333333333333333333";
const RES_EVM = "0x4444444444444444444444444444444444444444";

// A chain view where the user's token lock is open with hours left.
const fakeEvm = (state = 1) => ({
  readContract: async () => ({ sender: USER_EVM, recipient: RES_EVM, token: TOKEN, expiry: BigInt(nowS() + 8 * 3600), state, amount: 25_000_000n, hashLock: `0x${"00".repeat(32)}` }),
  getBlock: async () => ({ timestamp: BigInt(nowS()) }),
});

// The IceRoot core, as far as keySigner uses it: the signed claim carries the secret.
const fakeCore = { htlcClaim: (_c, _k, _n, _ctx, { lockId, secret }) => ({ bytes: `htlc_claim:${lockId}:${secret}`, id: "claim-tx" }) };

function setup() {
  const { rec, quote, lockedMsg } = swapRecord({ side: "buy", token: TOKEN, escrow: ESCROW, userEvm: USER_EVM, resolverEvm: RES_EVM });
  rec.quote = quote;
  rec.userLock = randHex();
  rec.state = "user_locked";
  const lock = iceLock({ hashLock: rec.request.hashLock, amount: BigInt(rec.request.rootAmount), createdHeight: 4000, expiryHeight: 5350 });
  const honestTip = { height: 5345, finalizedHeight: 5340 }; // 5 blocks left: honest check refuses
  const evil = new FakeRelay("evil", { tip: honestTip, locks: { [lock.lockId]: lock } });
  const h1 = new FakeRelay("h1", { tip: honestTip, locks: { [lock.lockId]: lock } });
  const h2 = new FakeRelay("h2", { tip: honestTip, locks: { [lock.lockId]: lock } });
  const pool = fakePool();
  pool.locked = [lockedMsg(lock.lockId)];
  const m = market({ pool, evmPub: fakeEvm(), escrow: ESCROW, relays: [evil, h1, h2] });
  const signer = keySigner({ core: fakeCore, chain: {}, key: { address: USER_ICE }, ice: m.ice });
  return { rec, lock, evil, h1, h2, m, signer, honestTip };
}

test("BUY: relays[0] lies about the tip; user reveals the secret for a lock that is about to expire", async () => {
  const { rec, lock, evil, h1, h2, m, signer, honestTip } = setup();
  // What an honest relay's tip says: too late to claim.
  assert.match(userChecksResolverIceLock({ order: orderOf(rec.request, rec.quote), lock, tip: honestTip, timing: DEFAULT_TIMING }).reason, /too little time/);
  evil.tipOverride = { height: 4100, finalizedHeight: 4090 }; // the lie: 1250 blocks left
  await readLockAgreed([evil, h1, h2], lock.lockId); // agreed: the terms are the same on every relay
  await advance(m, rec, { iceSigner: signer });
  assert.equal(rec.state, "claiming");
  assert.equal(evil.submitted.length, 1);
  assert.ok(evil.submitted[0].includes(rec.secret), "the secret went to the lying relay");
  assert.equal(h1.submitted.length + h2.submitted.length, 0, "no honest relay even received the claim");
});

test("BUY: relays[0] lies about finality (createdHeight and finalizedHeight are not compared)", async () => {
  const { rec, lock, evil, h1, h2, m, signer } = setup();
  const notFinal = { height: 4010, finalizedHeight: 3900 }; // honest: the lock (4000) is not final
  h1.tip = notFinal; h2.tip = notFinal;
  evil.tipOverride = { height: 4010, finalizedHeight: 4010 };
  evil.lockOverride[lock.lockId] = { createdHeight: 3000 };
  await advance(m, rec, { iceSigner: signer });
  assert.equal(rec.state, "claiming", rec.next);
  assert.ok(evil.submitted[0].includes(rec.secret));
});

test("BUY: relays[0] says 'claimed' (state is not compared): fake claimed, no claim, no refund", async () => {
  const { rec, lock, evil, m, signer } = setup();
  evil.tipOverride = { height: 4100, finalizedHeight: 4090 };
  evil.lockOverride[lock.lockId] = { state: "claimed" };
  await advance(m, rec, { iceSigner: signer });
  assert.equal(rec.state, "claimed");
  assert.match(rec.next, /You claimed the ROOT/);
  assert.equal(secretStillPrivate(rec), false);
  assert.equal(evil.submitted.length, 0, "the user never actually claimed");
});

test("SELL: relays[0] says the user's ROOT lock was claimed: 'Done' with no token lock at all", async () => {
  const { rec, quote } = swapRecord({ side: "sell", token: TOKEN, escrow: ESCROW, userEvm: USER_EVM, resolverEvm: RES_EVM });
  rec.quote = quote;
  const mine = iceLock({ sender: USER_ICE, recipient: RESOLVER_ICE, hashLock: rec.request.hashLock, state: "open" });
  rec.userLock = mine.lockId;
  rec.state = "user_locked";
  const evil = new FakeRelay("evil", { tip: { height: 1100, finalizedHeight: 1090 }, locks: { [mine.lockId]: mine } });
  const honest = new FakeRelay("h1", { tip: { height: 1100, finalizedHeight: 1090 }, locks: { [mine.lockId]: mine } });
  evil.lockOverride[mine.lockId] = { state: "claimed" };
  const m = market({ pool: fakePool(), evmPub: fakeEvm(0), escrow: ESCROW, relays: [evil, honest] });
  await advance(m, rec, {});
  assert.equal(rec.state, "completed");
  assert.match(rec.next, /Done: you received the tokens/);
  assert.equal((await honest.lock(mine.lockId)).state, "open", "honest relay: nothing was claimed; the user got nothing");
  await advance(m, rec, {});
  assert.equal(rec.state, "completed", "terminal: the app will never refund this ROOT lock");
});
