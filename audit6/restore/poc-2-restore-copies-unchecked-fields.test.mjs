// LOW. The restore copies every field of the file's request and quote ({ ...r }, { ...q }), though
// its own header says "only known fields are copied". What survives into the saved record:
//  - quote.risk: the receipt then states, as a fact, that the counterparty passed sanctions
//    screening by sources that never ran ("Counterparty checks: passed (chainalysis, ...)"), in a
//    document that says it is built "from public blockchain data only";
//  - quote.validUntil of any type or size: the receipt of that swap can no longer be made
//    (new Date(1e300 * 1000).toISOString() throws);
//  - odd types that pass the String() based checks (an amount as ["5000..."]) and arbitrary extra
//    keys, stored for good in this browser's swap list;
//  - createdAt far in the future (a safe integer): the swap stays first in the 20-entry history;
//  - iceMode "wallet" for a swap made with the test key in this browser: the page then has no
//    signer for it (desktop-wallet instructions for a key the desktop wallet does not hold), so the
//    refund of the user's ROOT is never offered as a button.
// None of these moves funds by itself (a file with a matching secret is needed), but they are
// exactly the "fields copied from the file" the restore promises not to keep.
import { test } from "node:test";
import assert from "node:assert/strict";
import { checkSwapBackup } from "../../src/client/restore.mjs";
import { buildReceipt } from "../../src/client/report.mjs";
import { ROOT_ASSET_ID } from "../../src/protocol.mjs";
import { HASH, NETWORK, RES_ICE, ROOT, USER_ICE, fakeMarket, swapFile, tokens } from "./lib.mjs";

const openSale = () => fakeMarket({
  userIceLock: { kind: "htlc", state: "open", assetId: ROOT_ASSET_ID, sender: USER_ICE, recipient: RES_ICE, amount: 5n * ROOT, hashLock: HASH, expiryHeight: 5000, createdHeight: 1000, expiryFinal: false },
  tip: { height: 2000, finalizedHeight: 1990 },
});
const opts = (m, extra = {}) => ({ m, tokens, network: NETWORK, existing: {}, testKeyAddress: USER_ICE, ...extra });
const forgedRisk = { ok: true, checked: ["chainalysis", "oracle", "lists"], at: "2026-01-01T00:00:00Z" };

test("a forged risk result is kept and printed in the receipt as a screening that passed", async () => {
  const m = openSale();
  const { rec } = await checkSwapBackup(swapFile({ quote: { risk: forgedRisk, note: "<b>x</b>" }, request: { extra: { deep: 1 } } }), opts(m));
  assert.deepEqual(rec.quote.risk, forgedRisk, "the file's risk result is kept");
  assert.equal(rec.quote.note, "<b>x</b>", "unknown quote fields are kept");
  assert.deepEqual(rec.request.extra, { deep: 1 }, "unknown request fields are kept");
  const r = await buildReceipt(m, rec, { token: tokens[0] });
  assert.equal(r.counterpartyChecks.result, "passed");
  assert.deepEqual(r.counterpartyChecks.sources, ["chainalysis", "oracle", "lists"]);
});

test("a quote.validUntil out of range makes the receipt of the restored swap impossible", async () => {
  const m = openSale();
  const { rec } = await checkSwapBackup(swapFile({ quote: { validUntil: 1e300 } }), opts(m));
  await assert.rejects(buildReceipt(m, rec, { token: tokens[0] }), RangeError);
});

test("odd types and a far-future createdAt pass and are stored as they are", async () => {
  const m = openSale();
  const { rec } = await checkSwapBackup(swapFile({ request: { rootAmount: [(5n * ROOT).toString()] }, swap: { createdAt: 9_000_000_000_000 } }), opts(m));
  assert.ok(Array.isArray(rec.request.rootAmount), "the amount is stored as an array");
  assert.equal(rec.createdAt, 9_000_000_000_000, "a creation time 285 000 years ahead is kept");
});

test("iceMode is taken from the file: a test-key swap can come back as a desktop-wallet swap", async () => {
  const m = openSale();
  const { rec } = await checkSwapBackup(swapFile({ swap: { iceMode: "wallet" } }), opts(m)); // userIce IS this browser's test key
  assert.equal(rec.iceMode, "wallet", "the page will show desktop-wallet steps and offer no refund button for a key it holds");
});
