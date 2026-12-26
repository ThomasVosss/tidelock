// HIGH: the H-3 fix (every relay must agree) is applied to the resolver's CLAIM path too, where it
// turns one relay that is down, lagging, or lying into a loss for the resolver. A claim is safe to
// send whenever the resolver holds a secret that matches the hash lock: the chain itself refuses a
// wrong one, and a second claim of a claimed lock is harmless. But handleSell() only claims after
// readLockAgreed() (every relay returns the same lock) and statusAgreed() (every relay answers, tips
// within maxTipSpread) succeed. If one of the configured relays answers 503, or reports a tip 31
// blocks off, or omits the lock, the claim is never sent. The user, who already took the tokens
// with the secret, waits for its ROOT lock to expire and refunds it with any wallet: it keeps both.
//
// Triggers that need no breach of the honest relay: an outage of the second relay, a relay that is
// 31+ blocks behind, a resolver host clock more than 10 min fast (status refused as "stale") or
// about 8 min slow (status refused as "ahead of the clock"), or a relay run by the counterparty.
//
// src/resolver/bot.mjs handleSell (lines ~366-383); the same shape in handleBuy (~452-463): the
// secret is read only through readLockAgreed, so one relay can also hide it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { setup, startFakeIce, newSecret, iceAddress, ROOT, sleep, NETWORK_FILE, ICE_CHAIN_ID, ICE_GENESIS } from "../../test/helpers/resolver-harness.mjs";

/** A second relay in front of the fake node: honest until `mode` is set. */
async function proxyRelay(target) {
  const p = { mode: "honest", requests: 0 };
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", async () => {
      p.requests++;
      if (p.mode === "down") { res.writeHead(503, { "content-type": "application/json" }); return res.end(JSON.stringify({ error: { message: "unavailable" } })); }
      const route = req.url.replace(/^\/api/, "");
      const up = await fetch(`${target}${route}`, { method: "POST", headers: { "content-type": "application/json" }, body });
      let text = await up.text();
      if (p.mode === "tip+31" && route === "/network/status") {
        const s = JSON.parse(text);
        s.current_block_identifier.index += 31; // within the epoch bound, just past maxTipSpread
        text = JSON.stringify(s);
      }
      res.writeHead(up.status, { "content-type": "application/json" });
      res.end(text);
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  p.url = `http://127.0.0.1:${server.address().port}/api`;
  p.close = () => server.close();
  return p;
}

for (const mode of ["down", "tip+31"]) {
  test(`SELL: second relay ${mode} after the user's token claim -> resolver never claims the ROOT, user keeps both`, async () => {
    const ice = await startFakeIce();
    const relayB = await proxyRelay(ice.url);
    const env = await setup({ ice, config: { ice: { relays: [ice.url, relayB.url], network: NETWORK_FILE, chainId: ICE_CHAIN_ID, genesisHash: ICE_GENESIS } } });
    try {
      const tick = async (n = 1) => { for (let i = 0; i < n; i++) { await env.resolver.tick(); await sleep(50); } };
      const userIce = await iceAddress("5e".repeat(32));
      const userIdx = 6;
      const userEvm = env.evm.accounts[userIdx];
      const { secret, hashLock } = newSecret();
      const rootAmount = 1_000n * ROOT;
      const r = await env.request({ side: "sell", rootAmount, userIce, userEvm, hashLock });
      const q = await env.waitQuote(r.request.id);
      assert.ok(q);
      const h = ice.state.height;
      const userLock = ice.addLock({ sender: userIce, recipient: env.resolverIce, amount: rootAmount, hashLock, expiryHeight: h + 3600, createdHeight: h - 5 });
      await env.take(r.boardSecret, r.request, q, userLock);
      await sleep(300);
      await tick(2);
      const [tokLock] = await env.evm.locks({ sender: env.resolverEvm, recipient: userEvm });
      assert.ok(tokLock, "the resolver locked tokens for the user (both relays were fine then)");

      // The user claims the tokens: the secret is now public on Ethereum.
      const before = await env.evm.balance(userEvm);
      await env.evm.escrow.as(userIdx).write("claim", [tokLock.lockId, `0x${secret}`]);
      assert.ok((await env.evm.balance(userEvm)) > before, "the user has the tokens");

      relayB.mode = mode;
      const resolverRootBefore = ice.balance(env.resolverIce);
      // Hours of ticks while the ROOT lock is open and claimable on the honest node.
      for (let hour = 0; hour < 8; hour++) {
        ice.mine(450);
        await env.advance(3600);
        await tick(2);
      }
      const e = env.resolver.state[r.request.id];
      assert.equal(e.secret, secret, "the resolver knew the secret all along");
      assert.ok(!e.claimTx, "but it never sent the claim");
      assert.equal(ice.state.submitted.filter((t) => t.kind === "htlc-claim").length, 0, "no claim reached the honest node");

      // The ROOT lock expires; the user refunds it with its own wallet (no relay of the resolver needed).
      ice.mine(Math.max(0, ice.state.locks.get(userLock).expiry_height - ice.state.height + 5));
      ice.refundDirect(userLock);
      assert.equal(ice.state.locks.get(userLock).state, "refunded");
      assert.equal(ice.balance(env.resolverIce), resolverRootBefore, "the resolver received no ROOT");
      console.log(`relay ${mode}: user kept ${tokLock.amount} wei and its ${rootAmount / ROOT} ROOT`);
    } finally {
      await env.close();
      relayB.close();
    }
  });
}
