// LOW (UI; no unsafe action is offered by the page itself). On a purchase whose ROOT lock is final
// but has too little time left to claim safely, advanceBuy drops the reason ("too little time" sets
// no `why`) and says only "Checking the resolver's ROOT lock."; the waiting step built from
// rec.resolverLockHeight then reads "Nothing is wrong ... The resolver's lock is final on IceRoot:
// claim below." The right message is the sale's: "Not claiming: too little time left to claim
// safely: wait for the refund". A desktop-wallet user who kept the backup (it holds the secret) is
// told to claim, by hand, a lock the page has judged too late to claim: a claim that misses the
// expiry still reveals the secret, and the resolver then takes the tokens and refunds its ROOT.
import { test } from "node:test";
import assert from "node:assert/strict";
import { advance } from "../../src/client/swap.mjs";
import { ROOT_ASSET_ID } from "../../src/protocol.mjs";
import { ETH, HASH, RES_EVM, RES_ICE, RES_LOCK, ROOT, USER_EVM, USER_ICE, USER_LOCK, fakeMarket, loadAppMore, nowS, swapFile, testCfg, tokens } from "./lib-app.mjs";

test("buy: a final ROOT lock with too little time left is captioned 'nothing is wrong, claim below'", async () => {
  const rec = { ...swapFile({}, "buy").swap, iceMode: "wallet", notes: [] };
  const chain = {
    userEvmLock: { state: 1, sender: USER_EVM, recipient: RES_EVM, token: ETH, amount: BigInt(rec.quote.tokenAmount), hashLock: "0x" + HASH, expiry: BigInt(nowS() + 10 * 3600) },
    resIceLock: { lockId: RES_LOCK, kind: "htlc", assetId: ROOT_ASSET_ID, amount: 5n * ROOT, sender: RES_ICE, recipient: USER_ICE, hashLock: HASH, state: "open", createdHeight: 1000, closedHeight: null, expiryHeight: 1400, expiryFinal: false },
    tip: { height: 1010, finalizedHeight: 1005, lowHeight: 1010 },
  };
  const m = fakeMarket(chain);
  await advance(m, rec, {});
  console.log(`state ${rec.state}; next: ${rec.next}`);
  assert.equal(rec.state, "resolver_locked");
  assert.doesNotMatch(rec.next, /too little time|refund/, "the reason is not shown");

  const { app, set } = await loadAppMore({ more: ["buyWait"] });
  set.cfg(testCfg());
  set.m(m);
  set.finality({ height: 1010, finalizedHeight: 1005 });
  const text = app.buyWait(rec, tokens[0]).text;
  console.log(text);
  assert.match(text, /Nothing is wrong/);
  assert.match(text, /final on IceRoot: claim below/, "the caption says to claim");
});

test("buy: the claim never landed, the ROOT lock expired and the resolver took the tokens: still 'nothing is wrong'", async () => {
  const rec = { ...swapFile({}, "buy").swap, iceMode: "key", notes: [], state: "claiming", secretOut: true, secretSentBefore: true, resolverLock: RES_LOCK, resolverLockChecked: true, resolverLockHeight: 1000, claimTx: "claim-1", claimSentAt: nowS() - 600 };
  const chain = {
    userEvmLock: { state: 2, sender: USER_EVM, recipient: RES_EVM, token: ETH, amount: BigInt(rec.quote.tokenAmount), hashLock: "0x" + HASH, expiry: BigInt(nowS() + 6 * 3600) },
    resIceLock: { lockId: RES_LOCK, kind: "htlc", assetId: ROOT_ASSET_ID, amount: 5n * ROOT, sender: RES_ICE, recipient: USER_ICE, hashLock: HASH, state: "open", createdHeight: 1000, closedHeight: null, expiryHeight: 2350, expiryFinal: true },
    tip: { height: 2400, finalizedHeight: 2395, lowHeight: 2400 },
  };
  const m = fakeMarket(chain);
  await advance(m, rec, {});
  console.log(`state ${rec.state}; next: ${rec.next}`);
  const { app, set } = await loadAppMore({ more: ["buyWait"] });
  set.cfg(testCfg());
  set.m(m);
  set.finality({ height: 2400, finalizedHeight: 2395 });
  const text = app.buyWait(rec, tokens[0]).text;
  console.log(text);
  assert.notEqual(rec.state, "refund_due");
  assert.match(text, /Nothing is wrong/, "a lost swap is captioned as a normal wait");
});
