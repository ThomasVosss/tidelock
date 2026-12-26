// HIGH (configuration foot-gun). The whole IceRoot-side safety model is "state is what every
// configured relay reports, and they must agree" (README; H-3, M-1). That protection is only as
// strong as there being >= 2 *independent* relays. The web client enforces this: src/client/swap.mjs
// throws when `all.length < cfg.ice.minRelays` (mainnet 2). The resolver bot enforces nothing:
//   - startResolver never reads ice.minRelays;
//   - apis = [...new Set(config.ice.relays)] silently collapses duplicates to one.
// So an operator who writes ice.relays:["https://same", "https://same"] (a copy-paste), or one relay
// plus "minRelays": 2 believing it is protected, runs with a single relay. statusAgreed([a]) and
// readLockAgreed([a]) then "agree" with themselves and a single lying/standalone relay decides when a
// lock is final, how much time is left, and the fee -- exactly what H-3 was supposed to prevent.
//
// This test shows: (1) the bot starts and operates with ice.minRelays:2 but one relay; (2) the two
// configured-but-identical relays collapse to a single upstream (one source of truth); (3) that
// single relay alone makes the resolver lock real tokens against a ROOT lock no second relay ever
// confirmed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { setup, startFakeIce, newSecret, iceAddress, ROOT, sleep, NETWORK_FILE, ICE_CHAIN_ID, ICE_GENESIS } from "../../test/helpers/resolver-harness.mjs";
import { iceProxy, ticks } from "./_lib.mjs";

test("duplicate relay URLs collapse to one source, and ice.minRelays is ignored by the bot", async () => {
  const ice = await startFakeIce();
  const upstream = await iceProxy(ice.url); // the single real source behind both configured entries
  const env = await setup({
    ice,
    config: { ice: { relays: [upstream.url, upstream.url], network: NETWORK_FILE, chainId: ICE_CHAIN_ID, genesisHash: ICE_GENESIS, minRelays: 2 } },
  });
  try {
    // A whole sale runs against what is really one relay, with minRelays:2 set.
    const userIce = await iceAddress("7a".repeat(32));
    const userIdx = 6;
    const userEvm = env.evm.accounts[userIdx];
    const { hashLock } = newSecret();
    const rootAmount = 1_000n * ROOT;
    env.ice.setBalance(userIce, rootAmount * 2n);
    const r = await env.request({ side: "sell", rootAmount, userIce, userEvm, hashLock });
    const q = await env.waitQuote(r.request.id);
    assert.ok(q, "quoted while running on a single relay with minRelays:2 set");
    const h = env.ice.state.height;
    const userLock = env.ice.addLock({ sender: userIce, recipient: env.resolverIce, amount: rootAmount, hashLock, expiryHeight: h + 3600, createdHeight: h - 5 });
    await env.take(r.boardSecret, r.request, q, userLock);
    await sleep(300);
    await ticks(env, 2);
    const [tokLock] = await env.evm.locks({ sender: env.resolverEvm, recipient: userEvm });
    assert.ok(tokLock, "the resolver locked real tokens, with no second independent relay to agree");

    // The deduplication is observable: the one upstream saw far more than half of the traffic that
    // two independent relays would have split. (If two independent relays were really queried, each
    // of statusAgreed/readLockAgreed would fan out to both; here everything hit one process.)
    assert.ok(upstream.requests > 0);
    console.log(`single-relay sale: one upstream served ${upstream.requests} IceRoot requests; minRelays:2 had no effect`);
  } finally {
    upstream.close();
    await env.close();
  }
});

test("a single configured relay that lies decides finality alone (no agreement is possible)", async () => {
  // One relay in front of the node that shifts the finalized height up: it claims a not-yet-final
  // lock is final. With one relay there is nothing to contradict it.
  const ice = await startFakeIce();
  ice.state.finalityLag = 2000; // nothing is final for a long time on the honest node
  const liar = await iceProxy(ice.url);
  const server = liar;
  // Patch the proxy to raise finalized_height in /network/status so the lock reads final.
  // (iceProxy forwards verbatim; we re-wrap status here.)
  const { createServer } = await import("node:http");
  const raw = createServer((req, res) => {
    let body = ""; req.on("data", (c) => (body += c));
    req.on("end", async () => {
      const route = req.url.replace(/^\/api/, "");
      const up = await fetch(`${ice.url}${route}`, { method: "POST", headers: { "content-type": "application/json" }, body });
      let text = await up.text();
      if (route === "/network/status") {
        const s = JSON.parse(text);
        s.metadata.finalized_height = s.current_block_identifier.index; // lie: tip == finalized
        text = JSON.stringify(s);
      }
      res.writeHead(up.status, { "content-type": "application/json" }); res.end(text);
    });
  });
  await new Promise((r) => raw.listen(0, "127.0.0.1", r));
  const liarUrl = `http://127.0.0.1:${raw.address().port}/api`;
  const env = await setup({ ice, config: { ice: { relays: [liarUrl], network: NETWORK_FILE, chainId: ICE_CHAIN_ID, genesisHash: ICE_GENESIS } } });
  try {
    const userIce = await iceAddress("7b".repeat(32));
    const userIdx = 7;
    const userEvm = env.evm.accounts[userIdx];
    const { hashLock } = newSecret();
    const rootAmount = 1_000n * ROOT;
    env.ice.setBalance(userIce, rootAmount * 2n);
    const r = await env.request({ side: "sell", rootAmount, userIce, userEvm, hashLock });
    const q = await env.waitQuote(r.request.id);
    const h = env.ice.state.height;
    // created only 1 block ago: NOT final on the honest node (finalityLag 2000), but the liar says final.
    const userLock = env.ice.addLock({ sender: userIce, recipient: env.resolverIce, amount: rootAmount, hashLock, expiryHeight: h + 3600, createdHeight: h - 1 });
    await env.take(r.boardSecret, r.request, q, userLock);
    await sleep(300);
    await ticks(env, 2);
    const [tokLock] = await env.evm.locks({ sender: env.resolverEvm, recipient: userEvm });
    assert.ok(tokLock, "resolver locked tokens against a lock a single relay falsely called final");
    console.log("single lying relay: resolver treated a non-final ROOT lock as final and locked tokens");
    void server;
  } finally {
    raw.close();
    liar.close();
    await env.close();
  }
});
