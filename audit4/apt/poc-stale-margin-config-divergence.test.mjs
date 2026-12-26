// FINDING C (Medium): the round-3 stale-tip fix (F6) counts the staleness the status check accepts
// into the safety margin -- but it reads it from timing.maxStaleSeconds (src/protocol.mjs 182, 237),
// while the status check accepts tips up to config.ice.maxStaleSeconds old (bot.mjs 65). These are
// DIFFERENT config keys: maxStaleSeconds is not in DEFAULT_TIMING and the resolver builds timing from
// {...DEFAULT_TIMING, ...config.timing}, so timing.maxStaleSeconds is undefined -> the margin always
// uses 120 s, whatever ice.maxStaleSeconds is.
//
// An operator who raises ice.maxStaleSeconds to tolerate a laggy relay (a normal operational choice)
// therefore accepts tips far older than 120 s while the safety margin still assumes 120 s. A relay
// the attacker controls reports a tip that is old (but within ice.maxStaleSeconds): the resolver
// believes a ROOT lock has the full safety window and locks its tokens, when the real remaining time
// is up to (ice.maxStaleSeconds - 120) s shorter -- the exact erosion the fix claimed to remove.
//
// This PoC drives the real IceRootApi.status() (to prove the stale tip is accepted) and the real
// resolverChecksUserIceLock (to prove it approves) with the timing object the resolver actually
// passes.
//
// Run: node --test audit4/apt/poc-stale-margin-config-divergence.test.mjs
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { IceRootApi } from "../../src/iceroot/api.mjs";
import { DEFAULT_TIMING, resolverChecksUserIceLock } from "../../src/protocol.mjs";

const closers = [];
after(() => Promise.all(closers.map((c) => c())));

async function relay(status) {
  const server = createServer((req, res) => {
    let b = ""; req.on("data", (c) => (b += c));
    req.on("end", () => {
      const route = req.url.replace(/^\/api/, "");
      const out = route === "/network/list" ? { network_identifiers: [{ blockchain: "iceroot", network: "testnet" }] } : route === "/network/status" ? status : { message: "no" };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(out));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  closers.push(() => new Promise((r) => server.close(r)));
  return `http://127.0.0.1:${server.address().port}/api`;
}

test("ice.maxStaleSeconds is honoured by status() but not by the safety margin", async () => {
  const blockSeconds = 8;
  const ICE_MAX_STALE = 3600;      // operator tolerates a laggy relay: tips up to 1 h old
  const STALE_SECONDS = 3400;      // the attacker's relay tip is 3400 s old (within the budget)
  const REPORTED_TIP = 100_000;

  // 1. status() accepts the stale tip because ice.maxStaleSeconds allows it.
  const url = await relay({
    current_block_identifier: { index: REPORTED_TIP },
    current_block_timestamp: Date.now() - STALE_SECONDS * 1000,
    genesis_block_identifier: { hash: "c6".repeat(32) },
    metadata: { finalized_height: REPORTED_TIP - 5, chain_id: "17668" },
    sync_status: { synced: true },
  });
  const api = new IceRootApi(url, { expect: { maxStaleSeconds: ICE_MAX_STALE, blockSeconds } });
  const tip = await api.status();
  assert.equal(tip.height, REPORTED_TIP, "the 3400 s-stale tip was accepted (ice.maxStaleSeconds 3600)");

  // 2. The resolver checks a ROOT lock with the timing it actually builds (no maxStaleSeconds in it).
  const timing = { ...DEFAULT_TIMING }; // == {...DEFAULT_TIMING, ...config.timing} with no timing override
  assert.equal(timing.maxStaleSeconds, undefined, "timing has no maxStaleSeconds -> margin uses 120 s");
  const needed = timing.evmShortSeconds + timing.safetySeconds; // the safety window the resolver wants
  const marginBlocks = Math.ceil(120 / blockSeconds);           // what the margin actually subtracts
  // A lock sized so the check passes with exactly the 120 s-based margin.
  const expiryHeight = REPORTED_TIP + marginBlocks + needed / blockSeconds;
  const order = { resolverIce: "tice1resolver", userIce: "tice1user", rootAmount: (10n ** 20n).toString(), hashLock: "ab".repeat(32) };
  const lock = { kind: "htlc", state: "open", assetId: "0".repeat(64), recipient: order.resolverIce, sender: order.userIce, amount: 10n ** 20n, hashLock: order.hashLock, createdHeight: 1, expiryHeight };
  const check = resolverChecksUserIceLock({ order, lock, tip, timing, nowSeconds: Math.floor(Date.now() / 1000) });
  assert.equal(check.ok, true, "the resolver approves locking its tokens");

  // 3. But the tip is 3400 s stale: the real height is ~425 blocks higher, so the real remaining time
  //    is well below the safety window the resolver believes it has.
  const realHeight = REPORTED_TIP + Math.floor(STALE_SECONDS / blockSeconds);
  const realRemaining = (expiryHeight - realHeight) * blockSeconds;
  const shortfall = needed - realRemaining;
  console.log(`  needed safety window ${needed}s; real remaining only ${realRemaining}s; shortfall ${shortfall}s (~${Math.round(shortfall / 60)} min)`);
  assert.ok(realRemaining < needed, "the real remaining time is below the safety window the resolver assumed");
  assert.ok(shortfall >= STALE_SECONDS - 120, "the shortfall is about (accepted staleness - 120 s)");
});
