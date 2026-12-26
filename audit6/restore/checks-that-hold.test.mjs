// Not findings: attacks on the restore and on Send that were tried and are refused today. These
// pass before and after the patches in ./patches.
import { test } from "node:test";
import assert from "node:assert/strict";
import { checkKeyBackup, checkSwapBackup, readBackup } from "../../src/client/restore.mjs";
import { ROOT_ASSET_ID, parseUnits } from "../../src/protocol.mjs";
import { HASH, ICE, ID, NETWORK, RES_ICE, ROOT, USER_ICE, fakeMarket, swapFile, tokens } from "./lib.mjs";

const lock = { kind: "htlc", state: "open", assetId: ROOT_ASSET_ID, sender: USER_ICE, recipient: RES_ICE, amount: 5n * ROOT, hashLock: HASH, expiryHeight: 5000, createdHeight: 1000, expiryFinal: false };
const m = () => fakeMarket({ userIceLock: lock, tip: { height: 2000, finalizedHeight: 1990 } });
const opts = (mm, extra = {}) => ({ m: mm, tokens, network: NETWORK, existing: {}, testKeyAddress: USER_ICE, ...extra });

test("__proto__ keys in a backup stay plain data: no prototype is changed", async () => {
  const text = JSON.stringify(swapFile()).replace('"request":{', '"request":{"__proto__":{"secretOut":true,"claimed":true},').replace('"quote":{', '"quote":{"__proto__":{"tokenAmount":"1"},');
  const { data } = readBackup(text.replace(/^\{/, '{"__proto__":{"polluted":1},'));
  const { rec } = await checkSwapBackup(data, opts(m()));
  assert.equal({}.polluted, undefined);
  assert.equal(Object.getPrototypeOf(rec.request), Object.prototype);
  assert.equal(rec.quote.tokenAmount, "490000000000000");
  assert.equal(rec.secretOut, false);
});

test("a file cannot name another user's lock, a lock with other terms, or no lock", async () => {
  // the attacker's own lock in key mode: the sender must be this browser's test key
  await assert.rejects(checkSwapBackup(swapFile({ request: { userIce: ICE("x") } }), opts(m())), /test key that is not in this browser/);
  await assert.rejects(checkSwapBackup(swapFile({ swap: { userLock: null } }), opts(m())), /no lock of yours/);
  await assert.rejects(checkSwapBackup(swapFile({ quote: { resolverIce: ICE("x") } }), opts(m())), /does not match/);
  await assert.rejects(checkSwapBackup(swapFile({ swap: { secret: "22".repeat(32) } }), opts(m())), /secret does not match/);
  await assert.rejects(checkSwapBackup(swapFile(), opts(m(), { existing: { [ID]: {} } })), /already on this device/);
});

test("markup, huge and malformed values in the checked fields are refused", async () => {
  for (const over of [{ request: { userIce: "<img src=x onerror=alert(1)>" } }, { request: { rootAmount: "1".repeat(79) } }, { request: { rootAmount: "-1" } }, { quote: { tokenAmount: "1e18" } }, { request: { userEvm: "javascript:alert(1)" } }, { swap: { id: "__proto__" } }]) {
    await assert.rejects(checkSwapBackup(swapFile(over), opts(m())), /cannot be restored/);
  }
});

test("a key backup never replaces the key already in this browser", () => {
  const derive = () => ICE("k");
  assert.throws(() => checkKeyBackup({ network: NETWORK, address: ICE("k"), seed: "ab".repeat(32) }, { network: NETWORK, hrp: "tice", derive, current: "cd".repeat(32) }), /already has another test key/);
});

test("Send amounts: exponents, signs, separators and over-precision are refused", () => {
  for (const bad of ["1e18", "-1", "1,5", "0x10", "1.0000000000000000001", " ", "Infinity"]) assert.throws(() => parseUnits(bad.trim() || "x", 18));
  assert.equal(parseUnits("12.5", 18), 125n * 10n ** 17n);
});
