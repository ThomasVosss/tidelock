// Load/stress measurements for the resolver and the board relay. No assertions: it prints numbers.
//   node --expose-gc audit3/ops/load/stress.mjs       (writes audit3/ops/load/run.log too)
// Scenarios:
//   A. Board relay flood: valid + invalid events as fast as one client can send; accepted/s, CPU,
//      store size (the 50k cap), heap, and the effect of the per-IP 120/min cap.
//   B. Resolver -> IceRoot request rate: IceRoot requests generated per tick as open swaps grow,
//      projected to requests/minute at the default pollMs, against a public relay's 300/min limit.
//   C. Resolver tick latency vs open swaps (healthy), and with one relay hung.
import { setup, startFakeIce, newSecret, iceAddress, ROOT, sleep, NETWORK_FILE, ICE_CHAIN_ID, ICE_GENESIS } from "../../../test/helpers/resolver-harness.mjs";
import { startRelay } from "../../../src/relay/server.mjs";
import { RelayPool, newBoardKey, signEvent } from "../../../src/board/nostr.mjs";
import { makeRequest, KIND, marketTag, TOPIC } from "../../../src/board/events.mjs";
import { iceProxy, ticks, say } from "../_lib.mjs";
import { appendFileSync, writeFileSync } from "node:fs";

const LOG = new URL("./run.log", import.meta.url).pathname;
writeFileSync(LOG, `tidelock resolver/relay stress run ${new Date().toISOString()}\n\n`);
const out = (...a) => { const l = a.join(" "); say(l); appendFileSync(LOG, l + "\n"); };
const heap = () => { global.gc?.(); return Math.round(process.memoryUsage().heapUsed / 1e5) / 10; };

// ---------------------------------------------------------------- A. relay flood
async function relayFlood() {
  out("== A. Board relay flood ==");
  const relay = await startRelay({ port: 0 });
  const pool = new RelayPool([relay.url]);
  await pool.ready();
  const market = { iceGenesis: ICE_GENESIS, evmChainId: 31337, escrow: "0x" + "11".repeat(20) };
  // Pre-sign a batch of valid REQUEST events (pow 0; the relay does not require pow, only signatures).
  out("pre-signing 20000 valid events…");
  const valid = [];
  for (let i = 0; i < 20_000; i++) valid.push(makeRequest(newBoardKey(), { side: "sell", rootAmount: String(100n * ROOT), userIce: "tice1" + "q".repeat(58), userEvm: "0x" + "22".repeat(20), token: "0x" + "33".repeat(20), escrow: market.escrow, evmChainId: 31337, iceGenesis: ICE_GENESIS, hashLock: "ab".repeat(32) }, { ttlSeconds: 3600, pow: 0 }));
  // Fire them as fast as the socket takes them; count OKs by reading nothing (publish resolves on OK).
  const t0 = Date.now();
  let accepted = 0;
  const CONC = 200;
  for (let i = 0; i < valid.length; i += CONC) {
    await Promise.all(valid.slice(i, i + CONC).map((e) => pool.publish(e, { timeoutMs: 8000 }).then(() => accepted++).catch(() => {})));
  }
  const secs = (Date.now() - t0) / 1000;
  out(`sent 20000 valid events in ${secs.toFixed(1)} s => ${Math.round(20000 / secs)} events/s offered; relay accepted (OK=true) ${accepted}; store ${relay.size()} events; heap ${heap()} MB`);
  out(`  (the per-IP cap is 120 valid events/min, so one client is throttled to ~2/s regardless of offer rate)`);

  // Junk: non-JSON and bad-signature frames, to show they are cheap to reject and do not grow the store.
  const ws = new (await import("ws")).default(relay.url);
  await new Promise((r) => (ws.onopen = r));
  const beforeJunk = relay.size();
  const tj = Date.now();
  const N = 50_000;
  for (let i = 0; i < N; i++) {
    ws.send(JSON.stringify(["EVENT", { id: "00".repeat(32), pubkey: "00".repeat(32), created_at: Math.floor(Date.now() / 1000), kind: 8171, tags: [], content: "x", sig: "00".repeat(64) }]));
    if (i % 2000 === 0) await sleep(1);
  }
  await sleep(500);
  out(`sent ${N} bad-signature events in ${((Date.now() - tj) / 1000).toFixed(1)} s; store grew by ${relay.size() - beforeJunk} (rejected before storage); heap ${heap()} MB`);
  ws.close();
  pool.close();
  relay.close();
}

// ---------------------------------------------------------------- B. IceRoot request rate
async function iceRequestRate() {
  out("\n== B. Resolver -> IceRoot request rate (ban risk: public relays allow 300/min) ==");
  const ice = await startFakeIce();
  ice.state.finalityLag = 5000; // keep user locks un-final so each swap re-reads every tick
  const env = await setup({ ice });
  const pollMs = 5000; // the example config's pollMs; the harness parks the loop, we compute from this
  const ticksPerMin = 60_000 / pollMs;
  for (const k of [1, 5, 10, 20]) {
    // top up to k open "taken, waiting" sell swaps
    const have = Object.values(env.resolver.state).filter((e) => !e.done && e.userLock).length;
    for (let i = have; i < k; i++) {
      const userIce = await iceAddress(((0x70 + i) % 256).toString(16).padStart(2, "0").repeat(32));
      env.ice.setBalance(userIce, 5_000n * ROOT);
      const userEvm = env.evm.accounts[2 + (i % 18)];
      const { hashLock } = newSecret();
      try {
        const r = await env.request({ side: "sell", rootAmount: 50n * ROOT, userIce, userEvm, hashLock });
        const q = await env.waitQuote(r.request.id, 4000);
        if (!q) continue;
        const h = env.ice.state.height;
        const lock = env.ice.addLock({ sender: userIce, recipient: env.resolverIce, amount: 50n * ROOT, hashLock, expiryHeight: h + 3600, createdHeight: h });
        await env.take(r.boardSecret, r.request, q, lock);
      } catch { /* relay per-IP cap during setup; enough swaps already open */ }
      await sleep(600); // stay under the relay's 120 events/min on shared localhost
    }
    await sleep(200);
    await env.advance(5); // expire caches so the tick does real reads
    const before = ice.state.requests;
    await env.resolver.tick();
    const perTick = ice.state.requests - before;
    out(`  ${String(k).padStart(2)} open swaps: ${String(perTick).padStart(3)} IceRoot requests/tick  ->  ~${Math.round(perTick * ticksPerMin)}/min at pollMs ${pollMs}  ${perTick * ticksPerMin > 300 ? "(OVER the 300/min public-relay limit)" : ""}`);
  }
  await env.close();
}

// ---------------------------------------------------------------- C. tick latency
async function tickLatency() {
  out("\n== C. Resolver tick latency vs open swaps ==");
  const ice = await startFakeIce();
  ice.state.finalityLag = 5000;
  const relay0 = await iceProxy(ice.url);
  const relay1 = await iceProxy(ice.url);
  const env = await setup({ ice, config: { ice: { relays: [relay0.url, relay1.url], network: NETWORK_FILE, chainId: ICE_CHAIN_ID, genesisHash: ICE_GENESIS, maxStaleSeconds: 10_000_000 } } });
  const add = async (k) => {
    const have = Object.values(env.resolver.state).filter((e) => !e.done && e.userLock).length;
    for (let i = have; i < k; i++) {
      const userIce = await iceAddress(((0x10 + i) % 256).toString(16).padStart(2, "0").repeat(32));
      env.ice.setBalance(userIce, 5_000n * ROOT);
      const { hashLock } = newSecret();
      try {
        const r = await env.request({ side: "sell", rootAmount: 50n * ROOT, userIce, userEvm: env.evm.accounts[2 + (i % 18)], hashLock });
        const q = await env.waitQuote(r.request.id, 4000);
        if (!q) continue;
        const h = env.ice.state.height;
        const lock = env.ice.addLock({ sender: userIce, recipient: env.resolverIce, amount: 50n * ROOT, hashLock, expiryHeight: h + 3600, createdHeight: h });
        await env.take(r.boardSecret, r.request, q, lock);
      } catch { /* relay per-IP cap during setup */ }
      await sleep(600);
    }
    await sleep(200);
  };
  for (const k of [5, 10, 20]) {
    await add(k);
    await env.advance(5);
    let t = Date.now();
    await env.resolver.tick();
    out(`  ${String(k).padStart(2)} open swaps, both relays healthy: ${Date.now() - t} ms/tick`);
  }
  // one relay hung
  relay1.mode = "hang";
  await env.advance(5);
  const t = Date.now();
  await env.resolver.tick();
  out(`  20 open swaps, one relay HUNG: ${Math.round((Date.now() - t) / 1000)} s/tick (15 s timeout x serialized swaps)`);
  relay1.close();
  relay0.close();
  await env.close();
}

await relayFlood();
await iceRequestRate();
await tickLatency();
out("\ndone.");
void signEvent; void KIND; void marketTag; void TOPIC;
process.exit(0);
