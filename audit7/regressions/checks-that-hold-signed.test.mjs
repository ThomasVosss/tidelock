// Not findings: audit6/restore/checks-that-hold.test.mjs tests 1 and 2, re-run with backups whose
// quote carries a valid resolver signature (r9 verifies it first, so the audit6 fixtures, which have
// none, are now refused before the check each test aims at). These pass on r9: the checks hold.
import { test } from "node:test";
import assert from "node:assert/strict";
import { privateKeyToAccount } from "viem/accounts";
import { checkSwapBackup, readBackup } from "../../src/client/restore.mjs";
import { ROOT_ASSET_ID, quoteMessage } from "../../src/protocol.mjs";
import { HASH, ICE, ID, NETWORK, RES_ICE, ROOT, USER_ICE, fakeMarket, swapFile, tokens } from "../../audit6/restore/lib.mjs";

const resolver = privateKeyToAccount(`0x${"5a".repeat(32)}`);
const signed = async (over = {}) => {
  const f = swapFile({ ...over, quote: { resolverEvm: resolver.address, ...(over.quote ?? {}) } });
  const r = f.swap.request, q = f.swap.quote;
  q.sig = await resolver.signMessage({ message: quoteMessage({ requestId: r.id, side: f.swap.side, resolverEvm: q.resolverEvm, resolverIce: q.resolverIce, userEvm: r.userEvm, userIce: r.userIce, evmChainId: r.evmChainId, escrow: r.escrow, token: r.token, rootAmount: r.rootAmount, tokenAmount: q.tokenAmount, hashLock: r.hashLock, validUntil: q.validUntil }) });
  return f;
};
const lock = { kind: "htlc", state: "open", assetId: ROOT_ASSET_ID, sender: USER_ICE, recipient: RES_ICE, amount: 5n * ROOT, hashLock: HASH, expiryHeight: 5000, createdHeight: 1000, expiryFinal: false };
const m = () => fakeMarket({ userIceLock: lock, tip: { height: 2000, finalizedHeight: 1990 } });
const opts = (mm, extra = {}) => ({ m: mm, tokens, network: NETWORK, existing: {}, testKeyAddress: USER_ICE, ...extra });

test("signed fixture: restored as such", async () => {
  const { rec } = await checkSwapBackup(await signed(), opts(m()));
  assert.equal(rec.userLock, (await signed()).swap.userLock);
});

test("signed fixture: __proto__ keys stay plain data", async () => {
  const text = JSON.stringify(await signed()).replace('"request":{', '"request":{"__proto__":{"secretOut":true,"claimed":true},').replace('"quote":{', '"quote":{"__proto__":{"tokenAmount":"1"},');
  const { data } = readBackup(text.replace(/^\{/, '{"__proto__":{"polluted":1},'));
  const { rec } = await checkSwapBackup(data, opts(m()));
  assert.equal({}.polluted, undefined);
  assert.equal(Object.getPrototypeOf(rec.request), Object.prototype);
  assert.equal(rec.quote.tokenAmount, "490000000000000");
  assert.equal(rec.secretOut, false);
});

test("signed fixture: another user's lock, a lock with other terms, or no lock are refused", async () => {
  await assert.rejects(checkSwapBackup(await signed({ request: { userIce: ICE("x") } }), opts(m())), /test key that is not in this browser/);
  await assert.rejects(checkSwapBackup(await signed({ swap: { userLock: null } }), opts(m())), /no lock of yours/);
  await assert.rejects(checkSwapBackup(await signed({ quote: { resolverIce: ICE("x") } }), opts(m())), /does not match/);
  await assert.rejects(checkSwapBackup(await signed({ swap: { secret: "22".repeat(32) } }), opts(m())), /secret does not match/);
  await assert.rejects(checkSwapBackup(await signed(), opts(m(), { existing: { [ID]: {} } })), /already on this device/);
  // a signature over other terms (the amount changed after signing) is refused
  const f = await signed();
  f.swap.quote.tokenAmount = "1";
  await assert.rejects(checkSwapBackup(f, opts(m())), /not signed by its resolver/);
});
