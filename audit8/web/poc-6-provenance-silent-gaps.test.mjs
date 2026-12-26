// The provenance report ("Download the report") is meant for a bank or an accountant, but it says
// nothing about its own gaps and gives the reader no way to check it:
//  - IndexerApi.received stops at 2 000 rows; the report then shows totals for what it read, with
//    no word that the list is cut (an address with many validator rewards hits this quickly);
//  - one malformed row (a timestamp or an amount the indexer got wrong) and no report at all;
//  - neither the HTML nor the JSON says how a credit can be checked, and with the shipped configs
//    (no links.iceTx) no credit carries a link either.
// Round 2 (W-11) reported the first two; they are still there.
//
// Run: node --test audit8/web/poc-6-provenance-silent-gaps.test.mjs
// This PoC asserts the bad behaviour; it fails once patch 06 is in place.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ROOT } from "./lib.mjs";

const { buildProvenance, provenanceHtml } = await import(`${ROOT}src/client/report.mjs`);
const { IndexerApi } = await import(`${ROOT}src/iceroot/api.mjs`);
const ADDR = `tice1${"a".repeat(58)}`;
const ROOT1 = { value: (10n ** 18n).toString(), currency: { symbol: "ROOT", decimals: 18, metadata: { asset_id: "0".repeat(64) } } };
const row = (i) => ({ block_identifier: { index: 10_000 - i }, timestamp: Date.parse("2027-01-01T00:00:00Z") + i * 1000, transaction_identifier: { hash: i.toString(16).padStart(64, "0") }, kind: "reward", amount: ROOT1 });

test("an address with more than 2 000 credits: the report is cut and does not say so", async () => {
  // The indexer's real paging, over a stub of its HTTP API with 2 500 rewards.
  const all = Array.from({ length: 2500 }, (_, i) => row(i));
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    if (String(url).endsWith("/network/list")) return new Response(JSON.stringify({ network_identifiers: [{ network: "t" }] }));
    const rows = all.slice(body.offset, body.offset + body.limit);
    return new Response(JSON.stringify({ rows, next_offset: body.offset + rows.length < all.length ? body.offset + rows.length : null }));
  };
  try {
    const p = await buildProvenance({ indexer: new IndexerApi("http://indexer.invalid"), address: ADDR });
    assert.equal(p.credits.length, 2000);
    assert.equal(p.totals.reward, "2000", "500 ROOT of rewards are missing from the totals");
    const html = provenanceHtml(p);
    assert.ok(!/incomplete|truncated|first 2.?000|not all/i.test(html + JSON.stringify(p)), "and nothing says the list is cut");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("one malformed row: no report at all", async () => {
  const bad = { ...row(1), timestamp: "soon" };
  await assert.rejects(buildProvenance({ indexer: { received: async () => [row(0), bad] }, address: ADDR }), /Invalid time value/);
});

test("the report does not say how to check a credit", async () => {
  const cfg = JSON.parse(readFileSync(`${ROOT}web/config/mainnet-ethereum.json`, "utf8"));
  const p = await buildProvenance({ indexer: { received: async () => [row(0)] }, address: ADDR, links: cfg.links ?? {} });
  assert.equal(p.credits[0].link, null, "no link with the shipped config");
  assert.ok(!/verify|check (it|each|them)|can be checked/i.test(provenanceHtml(p)), "and no word on how to check it");
});
