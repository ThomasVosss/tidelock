// LOW (funds not lost, but stuck in the page). The B-6 fix refuses every Send and "max" from the test
// key while a purchase made with it has its secret out and is not completed/refunded. A purchase
// that can no longer end (its claim never landed, the ROOT lock expired and was refunded to the
// resolver, the resolver took the tokens) stays "resolver_locked" for ever (see PoC 5), so the key
// can never send its remaining ROOT out: the only way is to export the seed into another wallet,
// which the page tells a restored-key user not to rely on.
import { test } from "node:test";
import assert from "node:assert/strict";
import { advance } from "../../src/client/swap.mjs";
import { ROOT_ASSET_ID } from "../../src/protocol.mjs";
import { ETH, HASH, ICE, ID, RES_EVM, RES_ICE, RES_LOCK, ROOT, USER_EVM, fakeCore, fakeMarket, fakeRelay, loadApp, nowS, swapFile, testCfg } from "../../audit6/restore/lib.mjs";

const KEY = ICE("k");

test("a purchase that can no longer end blocks Send from its test key for good", async () => {
  const rec = { ...swapFile({ request: { userIce: KEY } }, "buy").swap, iceMode: "key", notes: [], state: "claiming", secretOut: true, secretSentBefore: true, resolverLock: RES_LOCK, resolverLockChecked: true, claimTx: "claim-1", claimSentAt: nowS() - 600 };
  const chain = {
    userEvmLock: { state: 2, sender: USER_EVM, recipient: RES_EVM, token: ETH, amount: BigInt(rec.quote.tokenAmount), hashLock: "0x" + HASH, expiry: BigInt(nowS() + 6 * 3600) },
    resIceLock: { lockId: RES_LOCK, kind: "htlc", assetId: ROOT_ASSET_ID, amount: 5n * ROOT, sender: RES_ICE, recipient: KEY, hashLock: HASH, state: "refunded", createdHeight: 1000, closedHeight: 2360, expiryHeight: 2350, expiryFinal: true },
    tip: { height: 2400, finalizedHeight: 2395, lowHeight: 2400 },
  };
  for (let i = 0; i < 3; i++) await advance(fakeMarket(chain), rec, {});
  console.log(`purchase state after the loss: ${rec.state} (${rec.next})`);
  assert.ok(!["completed", "refunded"].includes(rec.state), "never ends");

  const relay = fakeRelay({ address: KEY, balance: 3n * ROOT });
  const { app, set, page } = await loadApp({ storage: { swaps: { [ID]: rec } } });
  set.cfg(testCfg());
  set.ice(relay);
  set.iceAll([relay]);
  set.testKey({ core: fakeCore(), chain: {}, key: { address: KEY } });
  page.$("send-to").value = ICE("z");
  page.$("send-amount").value = "1";
  await assert.rejects(app.sendMax(), /finish that swap first/);
  await assert.rejects(app.sendFromTestKey(), /finish that swap first/);
});
