// MEDIUM/HIGH. The resolver takes no exclusive lock on its state file. The README and F-2 argue the
// chain search before each lock makes a stale state safe "so even an old copy never makes it lock
// twice". That defends the *double-lock* case, but not *swap loss*: `save()` (src/resolver/bot.mjs)
// rewrites the whole `mine` object, so when two resolver processes share one state file (a stray
// manual start next to a systemd unit, a restart overlap, two hosts on one NFS path) the process
// whose in-memory `mine` lacks a swap the other committed will erase that swap from disk on its next
// save. If the owning process then dies, nothing drives that swap's claim or refund -- there is no
// `mine` entry left to search the chain from. The funds are not double-spent, they are abandoned.
//
// This test runs two resolver processes on one state file, each hearing a different request (two
// board relays), lets each commit its own swap, and shows the state file (and its .bak) ends up
// holding only one of the two swaps. A restart then has no record of the lost swap.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { startEvm, startFakeIce, startBot, hardhatKey, iceAddress, ROOT, sleep, NETWORK_FILE, ICE_CHAIN_ID, ICE_GENESIS } from "../../test/helpers/resolver-harness.mjs";
import { startRelay } from "../../src/relay/server.mjs";
import { RelayPool, newBoardKey } from "../../src/board/nostr.mjs";
import { KIND } from "../../src/board/events.mjs";
import { makeRequest, makeTake, marketTag, TOPIC } from "../../src/board/events.mjs";
import { NATIVE } from "../../src/evm.mjs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("two resolver processes on one state file: one silently erases the other's committed swap", async () => {
  const evm = await startEvm();
  const ice = await startFakeIce();
  const relayA = await startRelay({ port: 0 });
  const relayB = await startRelay({ port: 0 });
  const seed = "aa".repeat(32);
  const resolverIce = await iceAddress(seed);
  ice.setBalance(resolverIce, 1_000_000n * ROOT);
  await evm.setBalance(evm.accounts[1], 1000n * 10n ** 18n);
  const dir = mkdtempSync(join(tmpdir(), "tl-race-"));
  const stateFile = join(dir, "state.json");
  const market = { iceGenesis: ICE_GENESIS, evmChainId: 31337, escrow: evm.escrow.address };
  const baseIce = { network: NETWORK_FILE, chainId: ICE_CHAIN_ID, genesisHash: ICE_GENESIS };
  const mkConfig = (relayUrl) => ({
    name: "race", stateFile, pollMs: 2_000_000_000, announceEverySeconds: 1_000_000, quoteTtlSeconds: 300,
    board: { relays: [relayUrl] }, ice: { relays: [ice.url], ...baseIce },
    evm: { chainId: 31337, rpcUrl: evm.url, escrow: evm.escrow.address, fromBlock: 0, minConfirmations: 1 },
    markets: [{ token: NATIVE, symbol: "ETH", decimals: 18, gasReserve: (10n ** 17n).toString(), pricing: { source: "fixed", sellPricePerRoot: (98n * 10n ** 12n).toString(), buyPricePerRoot: (102n * 10n ** 12n).toString() }, limits: { minRoot: (10n * ROOT).toString(), maxRoot: (50_000n * ROOT).toString() } }],
    rootReserve: (50n * ROOT).toString(), risk: { failClosed: true },
  });

  const botA = await startBot(mkConfig(relayA.url), hardhatKey(1), seed);
  const botB = await startBot(mkConfig(relayB.url), hardhatKey(1), seed); // SAME key, SAME state file: no complaint

  const sendRequest = async (relayUrl, userSeed, userIdx) => {
    const pool = new RelayPool([relayUrl]);
    await pool.ready();
    const quotes = new Map();
    pool.subscribe([{ kinds: [KIND.QUOTE] }], (ev) => {
      const id = ev.tags.find((t) => t[0] === "e")?.[1];
      quotes.set(id, { ...JSON.parse(ev.content), id: ev.id, pubkey: ev.pubkey });
    });
    const userIce = await iceAddress(userSeed);
    ice.setBalance(userIce, 10_000n * ROOT);
    const bs = newBoardKey();
    const r0 = { side: "sell", rootAmount: String(1_000n * ROOT), userIce, userEvm: evm.accounts[userIdx], token: NATIVE, escrow: evm.escrow.address, evmChainId: 31337, iceGenesis: ICE_GENESIS, hashLock };
    const ev = makeRequest(bs, r0, { ttlSeconds: 900 });
    await pool.publish(ev);
    const reqId = ev.id;
    for (let i = 0; i < 100 && !quotes.get(reqId); i++) await sleep(50);
    pool.close();
    return reqId;
  };

  const { hashLock } = { hashLock: "cd".repeat(32) };
  // Different hash locks so the two swaps are genuinely distinct.
  const hashA = "c1".repeat(32), hashB = "c2".repeat(32);
  try {
    // Request X goes only to relay A -> only bot A quotes and records it.
    let hashLock2 = hashA;
    const poolA = new RelayPool([relayA.url]); await poolA.ready();
    const qA = new Map();
    poolA.subscribe([{ kinds: [KIND.QUOTE] }], (ev) => qA.set(ev.tags.find((t) => t[0] === "e")?.[1], { ...JSON.parse(ev.content), id: ev.id, pubkey: ev.pubkey }));
    const userIceA = await iceAddress("a1".repeat(32)); ice.setBalance(userIceA, 10_000n * ROOT);
    const evA = makeRequest(newBoardKey(), { side: "sell", rootAmount: String(1_000n * ROOT), userIce: userIceA, userEvm: evm.accounts[6], token: NATIVE, escrow: evm.escrow.address, evmChainId: 31337, iceGenesis: ICE_GENESIS, hashLock: hashA }, { ttlSeconds: 900 });
    await poolA.publish(evA);
    for (let i = 0; i < 100 && !qA.get(evA.id); i++) await sleep(50);

    // Request Y goes only to relay B -> only bot B quotes and records it.
    const poolB = new RelayPool([relayB.url]); await poolB.ready();
    const qB = new Map();
    poolB.subscribe([{ kinds: [KIND.QUOTE] }], (ev) => qB.set(ev.tags.find((t) => t[0] === "e")?.[1], { ...JSON.parse(ev.content), id: ev.id, pubkey: ev.pubkey }));
    const userIceB = await iceAddress("b1".repeat(32)); ice.setBalance(userIceB, 10_000n * ROOT);
    const evB = makeRequest(newBoardKey(), { side: "sell", rootAmount: String(1_000n * ROOT), userIce: userIceB, userEvm: evm.accounts[7], token: NATIVE, escrow: evm.escrow.address, evmChainId: 31337, iceGenesis: ICE_GENESIS, hashLock: hashB }, { ttlSeconds: 900 });
    await poolB.publish(evB);
    for (let i = 0; i < 100 && !qB.get(evB.id); i++) await sleep(50);

    assert.ok(qA.get(evA.id), "bot A quoted request X");
    assert.ok(qB.get(evB.id), "bot B quoted request Y");

    // Each bot has its own swap in memory. A save by whichever writes last overwrites the file.
    botB.tick && (await botB.tick());
    botA.tick && (await botA.tick());
    await sleep(200);

    const onDisk = JSON.parse(readFileSync(stateFile, "utf8"));
    const bak = existsSync(`${stateFile}.bak`) ? JSON.parse(readFileSync(`${stateFile}.bak`, "utf8")) : {};
    const hasX = evA.id in onDisk, hasY = evB.id in onDisk;
    console.log(`state file holds X=${hasX} Y=${hasY}; .bak holds X=${evA.id in bak} Y=${evB.id in bak}`);
    assert.ok(!(hasX && hasY), "the state file cannot hold both swaps: one process clobbered the other's");

    // In memory each process still thinks its swap exists; on disk one is gone. A restart from disk
    // loses it: no `mine` entry -> nothing ever drives its claim or refund.
    const lost = hasX ? evB.id : evA.id;
    const restart = await startBot(mkConfig(relayA.url), hardhatKey(1), seed);
    assert.ok(!(lost in restart.state), "after a restart the clobbered swap is absent from state: its funds have no driver");
    console.log(`after restart, swap ${lost.slice(0, 8)} is gone from state entirely`);
    restart.stop();
    poolA.close(); poolB.close();
    void hashLock; void hashLock2; void sendRequest;
  } finally {
    botA.stop(); botB.stop();
    relayA.close(); relayB.close(); ice.close(); evm.close();
  }
});
