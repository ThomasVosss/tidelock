// The receipt (JSON and PDF) takes its IceRoot leg from m.ice, the first configured relay alone,
// and copies the lock's fields into the document without comparing them with the order or
// bounding them (normalizeLock checks the id, amount, heights and hash lock, not sender,
// recipient or state). The round-2 note W-11 is still open, and the PDF writer makes it a freeze:
// `wrap` splits a long word by shortening it one character at a time and measuring each candidate
// from the start, which is cubic in the word's length (8 000 characters take tens of seconds,
// 16 000 several minutes), on the page's only thread.
//
// Run: node --test audit3/client/poc-receipt-one-relay.test.mjs
// This PoC asserts the bad behaviour; it fails once the fix is in place.
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildReceipt, receiptPdf } from "../../src/client/report.mjs";
import { ICE_RESOLVER, ICE_USER, newSecret } from "./_lib.mjs";

function setup(iceLock) {
  const { secret, hashLock } = newSecret();
  const id = "ab".repeat(32);
  const rec = {
    id, side: "sell", state: "completed", secret, claimed: true,
    request: { id, side: "sell", rootAmount: (10n ** 21n).toString(), userIce: ICE_USER, userEvm: "0x" + "1".repeat(40), token: "0x" + "e".repeat(40), escrow: "0x" + "2".repeat(40), evmChainId: 1, iceGenesis: "cd".repeat(32), hashLock },
    quote: { resolverEvm: "0x" + "3".repeat(40), resolverIce: ICE_RESOLVER, tokenAmount: "1000000000", validUntil: 1_800_000_000, risk: null },
    userLock: "55".repeat(32), resolverLock: "66".repeat(32), lockedAt: 1_799_999_000,
  };
  const m = {
    market: { escrow: rec.request.escrow }, fromBlock: 0,
    evmPub: {
      readContract: async () => ({ state: 2, sender: rec.quote.resolverEvm, recipient: rec.request.userEvm, token: rec.request.token, amount: 1_000_000_000n, hashLock: `0x${hashLock}`, expiry: 1_800_010_000n }),
      getContractEvents: async ({ eventName }) => (eventName === "Refunded" ? [] : [{ transactionHash: "0x" + "7".repeat(64), blockNumber: 10n, args: { secret: `0x${secret}` } }]),
      getBlock: async () => ({ timestamp: 1_800_000_000n }),
    },
    ice: { lock: async () => iceLock(hashLock) },
  };
  return { rec, m };
}

test("one relay writes the IceRoot leg of the receipt", async () => {
  const { rec, m } = setup((hashLock) => ({ lockId: "55".repeat(32), kind: "htlc", amount: 5n * 10n ** 18n, sender: `${ICE_USER.slice(0, 20)}someone-else`, recipient: "tice1notthecounterparty", hashLock, state: "claimed", createdHeight: 1, closedHeight: 2, expiryHeight: 9 }));
  const r = await buildReceipt(m, rec, { token: { symbol: "USDC", decimals: 6 } });
  assert.equal(r.outcome, "completed");
  assert.equal(r.iceLeg.amount, "5", "the receipt's IceRoot leg shows 5 ROOT, the order was 1000");
  assert.equal(r.amounts.root, "1000");
  assert.equal(r.iceLeg.to, "tice1notthecounterparty", "and a recipient that is not the counterparty");
});

test("a long field from that relay freezes the PDF writer", { timeout: 120_000 }, async () => {
  const { rec, m } = setup((hashLock) => ({ lockId: "55".repeat(32), kind: "htlc", amount: 10n ** 21n, sender: `tice1${"x".repeat(5000)}`, recipient: ICE_RESOLVER, hashLock, state: "claimed", createdHeight: 1, closedHeight: 2, expiryHeight: 9 }));
  const r = await buildReceipt(m, rec, { token: { symbol: "USDC", decimals: 6 } });
  const t0 = Date.now();
  await receiptPdf(r);
  const ms = Date.now() - t0;
  console.log(`PDF receipt with a 5 005-character sender: ${ms} ms on one thread`);
  assert.ok(ms > 3000, `the writer spent ${ms} ms on one field`);
});
