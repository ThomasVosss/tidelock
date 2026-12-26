// The provenance report and the receipt pages: totals by origin, period filter, HTML escaping.
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildProvenance, provenanceHtml, receiptHtml } from "../src/client/report.mjs";

const ADDR = `tice1${"a".repeat(58)}`;
const ROOT = (n) => ({ value: (BigInt(n) * 10n ** 18n).toString(), currency: { symbol: "ROOT", decimals: 18, metadata: { asset_id: "0".repeat(64) } } });
const rows = [
  { block_identifier: { index: 900 }, timestamp: Date.parse("2027-02-01T10:00:00Z"), transaction_identifier: { hash: "c".repeat(64) }, kind: "htlc_claim", sender: `tice1${"r".repeat(58)}`, amount: ROOT(50) },
  { block_identifier: { index: 500 }, timestamp: Date.parse("2027-01-15T10:00:00Z"), transaction_identifier: { hash: "b".repeat(64) }, kind: "reward", amount: ROOT(2) },
  { block_identifier: { index: 400 }, timestamp: Date.parse("2027-01-15T09:00:00Z"), transaction_identifier: { hash: "d".repeat(64) }, kind: "reward", amount: ROOT(2) },
  { block_identifier: { index: 1 }, timestamp: Date.parse("2027-01-01T00:00:00Z"), transaction_identifier: { hash: "a".repeat(64) }, kind: "issue", amount: ROOT(365000) },
  { block_identifier: { index: 600 }, timestamp: Date.parse("2027-01-20T00:00:00Z"), transaction_identifier: { hash: "e".repeat(64) }, kind: "transfer", sender: "tice1x", amount: { value: "5", currency: { symbol: "OTHER", decimals: 0, metadata: { asset_id: "1".repeat(64) } } } },
];
const indexer = { received: async (a, { kinds }) => { assert.equal(a, ADDR); assert.ok(kinds.includes("issue") && kinds.includes("reward")); return rows; } };

test("provenance: totals per origin, ROOT only, within the period", async () => {
  const all = await buildProvenance({ indexer, address: ADDR, links: { iceTx: "https://scan.example/tx/{id}" } });
  assert.deepEqual(all.totals, { htlc_claim: "50", reward: "4", issue: "365000" });
  assert.equal(all.credits.length, 4); // the other asset is left out
  assert.equal(all.credits[0].link, `https://scan.example/tx/${"c".repeat(64)}`);
  const jan = await buildProvenance({ indexer, address: ADDR, from: Date.parse("2027-01-10T00:00:00Z"), to: Date.parse("2027-01-31T23:59:59Z") });
  assert.deepEqual(jan.totals, { reward: "4" });
  const html = provenanceHtml(all);
  assert.match(html, /Genesis allocation/);
  assert.match(html, /365000 ROOT/);
});

test("pages escape everything they show", () => {
  const html = receiptHtml({
    swapId: "x".repeat(64), generatedAt: "now", software: "<script>alert(1)</script>", outcome: "completed", side: "sold ROOT", hashLock: "h", secret: "s",
    networks: { iceroot: "IceRoot", evm: "Ethereum", evmChainId: 1, escrow: "0xE" }, amounts: { root: "1", token: "1", tokenSymbol: "ETH", pricePerRoot: "1" },
    you: { iceroot: "a", evm: "b" }, counterparty: { iceroot: "c", evm: "d" }, iceLeg: null, evmLeg: null, proof: "p", valuation: "v",
  });
  assert.ok(!html.includes("<script>alert(1)</script>"));
  assert.ok(html.includes("&lt;script&gt;"));
});

test("the printable receipt is a valid PDF with the plain-words summary", async () => {
  const { receiptPdf } = await import("../src/client/report.mjs");
  const bytes = await receiptPdf({
    swapId: "a".repeat(64), generatedAt: "2026-12-24T13:59:58Z", software: "Tidelock (open source)", outcome: "completed", side: "sold ROOT", hashLock: "b".repeat(64), secret: "c".repeat(64),
    networks: { iceroot: "IceRoot testnet", evm: "Ethereum Sepolia", evmChainId: 11155111, escrow: "0xE" }, amounts: { root: "10", token: "0.00098", tokenSymbol: "ETH", pricePerRoot: "0.000098" },
    you: { iceroot: "tice1x", evm: "0xU" }, counterparty: { iceroot: "tice1y", evm: "0xR" }, iceLeg: null,
    evmLeg: { lockId: "d", from: "0xR", to: "0xU", amount: "0.00098", tokenSymbol: "ETH", hashLock: "b", state: "claimed", lockTx: "0x1", lockTxLink: "https://x/tx/0x1", lockedAt: "2026-12-24T13:57:24Z", closeTx: "0x2", closeTxLink: "https://x/tx/0x2", closedAt: "2026-12-24T13:58:24Z" },
    counterpartyChecks: { result: "passed", sources: ["lists"], at: "2026-12-24T13:46:50Z" }, quote: { signedBy: "0xR", validUntil: "2026-12-24T13:51:38Z", takenAt: "2026-12-24T13:47:18Z" }, valuation: "v (x) \\\\",
  });
  const s = Buffer.from(bytes).toString("latin1");
  assert.ok(s.startsWith("%PDF-1.4"));
  assert.ok(s.trimEnd().endsWith("%%EOF"));
  const xref = Number(s.match(/startxref\n(\d+)/)[1]);
  assert.equal(s.slice(xref, xref + 4), "xref");
  assert.match(s, /\(Swap receipt\) Tj/);
  assert.match(s, /Sale of 10 ROOT for 0\.00098 ETH/);
  assert.match(s, /about 11 minutes/);
  assert.match(s, /\/URI \(https:\/\/x\/tx\/0x2\)/);
  assert.match(s, /v \\\(x\\\)/); // parentheses escaped
});
