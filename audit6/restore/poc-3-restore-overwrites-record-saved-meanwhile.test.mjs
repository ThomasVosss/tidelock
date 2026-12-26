// LOW. "Nothing already on this device is overwritten" is checked once, before the chain reads and
// the confirmation dialog, and not again when the record is saved. If the same swap is saved in the
// meantime (the same backup loaded in a second tab, or the file picked twice while the first restore
// is still reading the chains, then advanced there), the late restore's save() replaces it: merge()
// keeps only claimed / secretSentBefore / claimAsks / claimHashes / attemptQuote / userLockTx, so the
// resolver lock, the claim in flight (claimTx, claimNonce, claimFees, claimSentAt), the refund in
// flight (refundTx, refundSentAt) and a secretOut set by showing the secret are all lost, and the
// swap starts again from "your lock exists".
import { test } from "node:test";
import assert from "node:assert/strict";
import { ROOT_ASSET_ID } from "../../src/protocol.mjs";
import { HASH, ID, RES_ICE, RES_LOCK, ROOT, USER_ICE, fakeMarket, loadApp, swapFile, testCfg } from "./lib.mjs";

test("a restore saves over a record of the same swap saved while it was checking", async () => {
  const { app, set, page } = await loadApp();
  const lock = { kind: "htlc", state: "open", assetId: ROOT_ASSET_ID, sender: USER_ICE, recipient: RES_ICE, amount: 5n * ROOT, hashLock: HASH, expiryHeight: 5000, createdHeight: 1000, expiryFinal: false };
  const m = fakeMarket({ userIceLock: lock, tip: { height: 2000, finalizedHeight: 1990 } });
  const progressed = { ...swapFile({ swap: { iceMode: "wallet" } }).swap, state: "claiming", resolverLock: RES_LOCK, resolverLockChecked: true, claimTx: "0x" + "77".repeat(32), claimNonce: 5, claimSentAt: 1, refundTx: null, secretOut: true, notes: [], quotes: [], problems: [] };
  m.iceLock = async () => {
    // while this restore reads the chain, another tab restores the same swap and advances it
    page.put("swaps", { [ID]: progressed });
    return lock;
  };
  set.cfg(testCfg());
  set.m(m);
  const text = JSON.stringify(swapFile({ swap: { iceMode: "wallet" } }));
  await app.restoreFromFile({ size: text.length, text: async () => text });

  const saved = page.stored("swaps")[ID];
  assert.equal(saved.state, "user_locked", "the progressed record was replaced");
  assert.equal(saved.claimTx, null, "the claim in flight is forgotten");
  assert.equal(saved.resolverLock, null);
  assert.equal(saved.claimNonce, undefined);
  assert.equal(saved.secretOut, false, "and the secret, shown or sent there, counts as private again");
});
