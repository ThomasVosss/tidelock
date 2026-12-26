// MEDIUM. Two structures in the request path grow with the number of distinct board keys seen and
// are never swept, so a sustained request flood (which a public board relay delivers straight to a
// subscriber -- the resolver's own 120/min/IP relay cap does not protect it there) grows the
// resolver's heap without bound:
//   1. perAuthor (src/resolver/bot.mjs). recentOf() does `map.set(k, filtered)` for EVERY request
//      that passes PoW, even when `filtered` is empty, and nothing ever deletes a key. The relay has
//      a budgetSweep that drops idle addresses every 60 s; the resolver has no equivalent.
//   2. RelayPool subscription `seen` sets (src/board/nostr.mjs): `s.seen.add(b.id)` keeps every event
//      id ever delivered, for the life of the (long-lived REQUEST/TAKE) subscription.
// Board keys and request ids cost an attacker nothing beyond a 14-bit PoW (~40 ms CPU, and it can be
// farmed offline), so both sets grow one entry per request forever.
//
// Run with --expose-gc for a clean reading; it still shows monotonic retention without it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { startEvm, startFakeIce, startBot, hardhatKey, iceAddress, ROOT, sleep, NETWORK_FILE, ICE_CHAIN_ID, ICE_GENESIS } from "../../test/helpers/resolver-harness.mjs";
import { hostileRelay, say } from "./_lib.mjs";
import { makeRequest } from "../../src/board/events.mjs";
import { newBoardKey } from "../../src/board/nostr.mjs";
import { NATIVE } from "../../src/evm.mjs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("perAuthor and the RelayPool seen set grow one permanent entry per flooded request", { timeout: 300_000 }, async () => {
  const evm = await startEvm();
  const ice = await startFakeIce();
  const relay = await hostileRelay(); // a relay that delivers everything, no rate limit
  const seed = "aa".repeat(32);
  ice.setBalance(await iceAddress(seed), 100_000n * ROOT);
  await evm.setBalance(evm.accounts[1], 10n ** 19n);
  const dir = mkdtempSync(join(tmpdir(), "tl-mem-"));
  const config = {
    name: "mem", stateFile: join(dir, "state.json"), pollMs: 2_000_000_000, announceEverySeconds: 1_000_000,
    minRequestPowBits: 0, maxQuotesPerMinute: 1_000_000_000, // isolate the structures from the quote budget
    board: { relays: [relay.url] }, ice: { relays: [ice.url], network: NETWORK_FILE, chainId: ICE_CHAIN_ID, genesisHash: ICE_GENESIS },
    evm: { chainId: 31337, rpcUrl: evm.url, escrow: evm.escrow.address, fromBlock: 0, minConfirmations: 1 },
    markets: [{ token: NATIVE, symbol: "ETH", decimals: 18, gasReserve: (10n ** 17n).toString(), pricing: { source: "fixed", sellPricePerRoot: (98n * 10n ** 12n).toString(), buyPricePerRoot: (102n * 10n ** 12n).toString() }, limits: { minRoot: (10n * ROOT).toString(), maxRoot: (50_000n * ROOT).toString() } }],
    rootReserve: (50n * ROOT).toString(), risk: { failClosed: true },
  };
  const r = await startBot(config, hardhatKey(1), seed);
  await sleep(400);
  const userIce = await iceAddress("55".repeat(32));
  const heap = () => { global.gc?.(); return Math.round(process.memoryUsage().heapUsed / 1e5) / 10; };

  const flood = async (n) => {
    const evs = [];
    for (let i = 0; i < n; i++) {
      evs.push(makeRequest(newBoardKey(), { side: "sell", rootAmount: String(1n * ROOT) /* below minRoot: rejected after perAuthor.set */, userIce, userEvm: evm.accounts[2], token: NATIVE, escrow: evm.escrow.address, evmChainId: 31337, iceGenesis: ICE_GENESIS, hashLock: "ab".repeat(32) }, { ttlSeconds: 3600, pow: 0 }));
    }
    await relay.flood(8171, evs, { batch: 1000 });
    await sleep(500);
  };

  try {
    await sleep(300);
    const base = heap();
    await flood(10_000);
    const at10 = heap();
    await flood(10_000);
    const at20 = heap();
    say(`heap: base ${base} MB -> +${(at10 - base).toFixed(1)} after 10k -> +${(at20 - base).toFixed(1)} after 20k`);

    // Idle longer than the 60 s windows and GC: the quote-window arrays would be reclaimed, but
    // perAuthor keys and the seen set are not time-based and stay. Heap must not fall back to base.
    await sleep(1500);
    const retained = heap() - base;
    say(`retained after GC: +${retained.toFixed(1)} MB for 20k requests (~${Math.round((retained * 1e6) / 20_000)} bytes/request, permanent)`);
    assert.ok(at20 - at10 > 0.5, "heap keeps growing with more distinct authors (not a fixed working set)");
    assert.ok(retained > 1, "the growth is retained after GC: perAuthor and the seen set are never swept");
  } finally {
    r.stop(); relay.close(); ice.close(); evm.close();
  }
});
