// HIGH. Worst-case time for one resolver tick grows without bound when an IceRoot relay hangs,
// because (a) every IceRootApi request waits the full 15 s timeout (src/iceroot/api.mjs #postOnce),
// (b) statusAgreed/readLockAgreed fan out with Promise.all, so one hung relay stalls the whole read
// for 15 s, and (c) tickInner processes open swaps in a sequential for-await loop, so the stalls add
// up: one tick takes about (open swaps) x (agreed reads per swap) x 15 s. During that single tick the
// loop makes no progress on any OTHER swap, so a swap whose secret has just become public can miss
// its IceRoot claim window while the resolver is blocked on an unrelated, hung read.
//
// It also measures the 429 retry storm: a relay that answers rate_limited makes each request take
// 1+2+4+8 s of back-off before it throws, multiplying tick time further and (with the real retry
// built into #post) turning a brief limit into a multi-minute stall at scale.
import { test } from "node:test";
import assert from "node:assert/strict";
import { setup, startFakeIce, newSecret, iceAddress, ROOT, sleep, NETWORK_FILE, ICE_CHAIN_ID, ICE_GENESIS } from "../../test/helpers/resolver-harness.mjs";
import { iceProxy, say } from "./_lib.mjs";

// Build K sell swaps that are "taken, waiting" (user lock present, resolver about to check it).
async function openSwaps(env, k) {
  const ids = [];
  for (let i = 0; i < k; i++) {
    const userIce = await iceAddress((`${(0x40 + i).toString(16)}`).padStart(2, "0").repeat(32));
    env.ice.setBalance(userIce, 5_000n * ROOT);
    const userEvm = env.evm.accounts[2 + (i % 18)];
    const { hashLock } = newSecret();
    const r = await env.request({ side: "sell", rootAmount: 100n * ROOT, userIce, userEvm, hashLock });
    const q = await env.waitQuote(r.request.id);
    if (!q) continue;
    const h = env.ice.state.height;
    // Not final yet (created now, finalityLag) so the swap stays in the agreed-read path each tick.
    const lock = env.ice.addLock({ sender: userIce, recipient: env.resolverIce, amount: 100n * ROOT, hashLock, expiryHeight: h + 3600, createdHeight: h });
    await env.take(r.boardSecret, r.request, q, lock);
    ids.push(r.request.id);
  }
  await sleep(200);
  return ids;
}

test("a hung second IceRoot relay makes tick latency scale with open swaps (claim window at risk)", { timeout: 300_000 }, async () => {
  const ice = await startFakeIce();
  ice.state.finalityLag = 5000; // keep the user locks not-final, so each tick re-reads them
  const relay0 = await iceProxy(ice.url);
  const relay1 = await iceProxy(ice.url);
  const env = await setup({ ice, config: { ice: { relays: [relay0.url, relay1.url], network: NETWORK_FILE, chainId: ICE_CHAIN_ID, genesisHash: ICE_GENESIS, maxStaleSeconds: 10_000_000 } } });
  try {
    const k = 6;
    await openSwaps(env, k);

    let t = Date.now();
    await env.resolver.tick();
    const healthy = Date.now() - t;
    say(`healthy tick with ${k} open swaps: ${healthy} ms`);

    relay1.mode = "hang"; // the second relay stops answering
    await env.advance(5); // expire the 3 s status / 1.5 s lock caches so the tick really reads
    t = Date.now();
    await env.resolver.tick();
    const hung = Date.now() - t;
    say(`tick with one relay hung, ${k} open swaps: ${Math.round(hung / 1000)} s (${hung} ms)`);

    // Each swap's agreed read (iceLock + iceStatus) blocks ~15 s; serialized over k swaps.
    assert.ok(hung > k * 10_000, `tick stalled ~${Math.round(hung / 1000)}s; one hung relay serializes 15s timeouts across swaps`);
    say(`per-swap stall ~${Math.round(hung / k / 1000)} s; with ${env.config.pollMs === 2_000_000_000 ? "the default pollMs" : "config pollMs"} this is the whole loop frozen`);
    // During this frozen tick, a swap whose secret just appeared waits the full stall before the
    // resolver even looks at it. The IceRoot claim window default is finalityMarginBlocks 450 ~ 1 h,
    // but at scale (dozens of swaps, several hung reads each) the stall reaches that order.
    relay1.close(); // let the process exit promptly
  } finally {
    relay0.close();
    try { relay1.close(); } catch {}
    await env.close();
  }
});

test("a rate-limited relay turns each request into ~15 s of back-off (429 retry storm)", { timeout: 120_000 }, async () => {
  const ice = await startFakeIce();
  // A relay that always answers 429: the IceRootApi back-off waits 1+2+4+8 s (four retries) then throws.
  const limited = await iceProxy(ice.url); // honest while the swap is set up
  const env = await setup({ ice, config: { ice: { relays: [ice.url, limited.url], network: NETWORK_FILE, chainId: ICE_CHAIN_ID, genesisHash: ICE_GENESIS } } });
  try {
    await openSwaps(env, 1); // a waiting swap forces statusAgreed/readLockAgreed each tick
    limited.mode = "ratelimit"; limited.limitPerMinute = 0; // now every request gets 429
    await env.advance(5);    // expire caches
    const t = Date.now();
    // statusAgreed/readLockAgreed hit the limited relay, which exhausts its back-off before throwing.
    await env.resolver.tick().catch(() => {});
    const dt = Date.now() - t;
    say(`tick with an always-429 relay: ${Math.round(dt / 1000)} s (back-off 1+2+4+8 s per rate-limited request, before it even throws)`);
    assert.ok(dt > 12_000, `a single always-limited relay stalled the tick ${Math.round(dt / 1000)}s via retry back-off; each of statusAgreed and readLockAgreed pays this, per swap, every tick`);
  } finally {
    limited.close();
    await env.close();
  }
});
