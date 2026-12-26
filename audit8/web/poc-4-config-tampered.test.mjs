// Headless Chrome. config.json is a separate file next to the page and decides where the money
// goes: the escrow every lock is sent to, the tokens, the chain ids, the relays and the RPC. The
// build lists its SHA-256 in SHA256SUMS, but the page never compares: an edited config.json (a
// copy of the page re-hosted with "only" another config, a host or gateway that serves a changed
// file, an operator's mistake) is taken as it is. The only check of the escrow is that its address
// has code: any contract passes, a token contract or a contract that keeps what it is sent.
//
// 1. The served config.json names another escrow: the page starts as usual, SHA256SUMS disagrees.
// 2. The escrow address holds a contract that is not an escrow (every call to it reverts): the
//    page starts as usual.
//
// Run: node --test audit8/web/poc-4-config-tampered.test.mjs   (needs google-chrome)
// This PoC asserts the bad behaviour; it fails once patch 04 is in place.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startSite, startChrome, hasChrome, startHint, sleep } from "./lib.mjs";

const OTHER = "0x000000000000000000000000000000000000dEaD";

test("an edited config.json is used as it is", { skip: !hasChrome(), timeout: 120_000 }, async (t) => {
  const site = await startSite();
  t.after(site.close);
  site.build();
  const file = join(site.dist, "config.json");
  const cfg = JSON.parse(readFileSync(file, "utf8"));
  cfg.evm.escrow = OTHER;
  writeFileSync(file, JSON.stringify(cfg, null, 2));
  const listed = readFileSync(join(site.dist, "SHA256SUMS"), "utf8").split("\n").find((l) => l.endsWith("  config.json")).split(" ")[0];
  assert.notEqual(createHash("sha256").update(readFileSync(file)).digest("hex"), listed, "SHA256SUMS no longer matches");
  const c = await startChrome();
  t.after(c.close);
  await c.tab.goto(`${site.origin}/`);
  await sleep(2500);
  assert.equal(await c.tab.evaluate(startHint), "Connect your Ethereum wallet to continue.", "the page started normally");
  assert.ok(site.rpcLog.some((x) => x.method === "eth_getCode" && String(x.params?.[0]).toLowerCase() === OTHER.toLowerCase()), "with the edited escrow");
});

test("a contract that is not an escrow passes the escrow check", { skip: !hasChrome(), timeout: 120_000 }, async (t) => {
  // Code at the address, but every call reverts (a token, a wallet, anything but the escrow).
  const site = await startSite({ rpc: (method) => (method === "eth_call" ? Promise.reject(new Error("execution reverted")) : undefined) });
  t.after(site.close);
  site.build();
  const c = await startChrome();
  t.after(c.close);
  await c.tab.goto(`${site.origin}/`);
  await sleep(2500);
  assert.equal(await c.tab.evaluate(startHint), "Connect your Ethereum wallet to continue.", "the page started normally");
});
