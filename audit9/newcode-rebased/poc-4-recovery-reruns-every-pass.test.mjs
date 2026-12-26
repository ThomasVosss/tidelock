// MEDIUM (real: no rollback needed; grows with the resolver's history; liveness of every swap).
//
// N-1 removed the (old sales) x (incoming locks) product, but the start-up recovery still reads the
// resolver's whole history at every pass: the state file drops finished swaps after 30 days, so every
// ROOT lock in the journal and every escrow lock of ours from before then is "unknown" again and is
// read again (one /lock per relay per journal line, one getLock per old sale). And a pass is
// repeated, inside tick() and BEFORE any swap is stepped, until one pass reads everything: one relay
// down (the case R-2 says must never stop a claim), or one relay rate-limiting the burst the pass
// itself causes, keeps every pass incomplete, so every tick re-reads the whole history first and
// every claim and refund waits behind it. The public test relays allow 300 requests a minute; one
// pass over a few hundred old purchases is over that by itself.
//
// Asserts on r11 that, with 600 finished purchases from more than a month ago and one of two relays
// answering 503, every tick re-reads the whole journal before stepping, and a pending sale claim is
// sent only after that. Patch 04 runs the recovery beside the loop (never before the steps), at most
// once a minute, and skips locks it has seen closed for good.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { appendFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { setup, newSecret, iceAddress, ROOT, sleep, logs } from "../../test/helpers/resolver-harness.mjs";

/** A proxy that answers 429 rate_limited past `max` requests per `windowMs`, as a public relay does. */
async function startLimited(target, max, windowMs) {
  let times = [], refused = 0;
  const srv = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", async () => {
      const t = Date.now();
      times = times.filter((x) => x > t - windowMs);
      if (times.length >= max) {
        refused++;
        res.writeHead(429, { "content-type": "application/json" });
        return res.end('{"error":{"message":"rate_limited"}}');
      }
      times.push(t);
      const up = await fetch(`${target}${req.url.replace(/^\/api/, "")}`, { method: "POST", headers: { "content-type": "application/json" }, body });
      res.writeHead(up.status, { "content-type": "application/json" });
      res.end(await up.text());
    });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${srv.address().port}/api`, limited: () => refused, close: () => srv.close() };
}

test("every tick re-reads the whole journal before any swap is stepped while one relay is down", async () => {
  const env = await setup();
  const down = createServer((req, res) => { res.writeHead(503, { "content-type": "application/json" }); res.end('{"error":{"message":"unavailable"}}'); });
  await new Promise((r) => down.listen(0, "127.0.0.1", r));
  try {
    const N = 600;
    // Finished purchases from long ago: ROOT locks of ours, closed for good, in the journal,
    // no longer in the state file (pruned after 30 days).
    const lines = [];
    for (let i = 0; i < N; i++) {
      const h = randomBytes(32).toString("hex");
      const id = env.ice.addLock({ sender: env.resolverIce, recipient: env.resolverIce, amount: 10n * ROOT, hashLock: h, expiryHeight: env.ice.state.height - 100, createdHeight: env.ice.state.height - 2000 });
      // most were claimed by their buyers, one in ten ran out and was refunded to us
      Object.assign(env.ice.state.locks.get(id), { state: i % 10 ? "claimed" : "refunded", closed: { height: env.ice.state.height - 1500 } });
      lines.push(`${h} ${id}\n`);
    }
    appendFileSync(`${env.config.stateFile}.locks`, lines.join(""));

    // Two live sales, locked by the resolver; their users claim the tokens later, so each ROOT claim
    // becomes due during one part of the test.
    const sale = async (seed, idx) => {
      const userIce = await iceAddress(seed.repeat(16));
      env.ice.setBalance(userIce, 1000n * ROOT);
      const { secret, hashLock } = newSecret();
      const r = await env.request({ side: "sell", rootAmount: 100n * ROOT, userIce, userEvm: env.evm.accounts[idx], hashLock });
      const q = await env.waitQuote(r.request.id);
      const lockId = env.ice.addLock({ sender: userIce, recipient: env.resolverIce, amount: 100n * ROOT, hashLock, expiryHeight: env.ice.state.height + 3600, createdHeight: env.ice.state.height - 5 });
      await env.take(r.boardSecret, r.request, q, lockId);
      await sleep(300);
      for (let i = 0; i < 10 && !env.resolver.state[r.request.id]?.myLock; i++) { await env.resolver.tick(); await sleep(300); }
      const tokenLock = env.resolver.state[r.request.id].myLock;
      assert.ok(tokenLock);
      return { idx, secret, lockId, tokenLock };
    };
    const A = await sale("c1c1", 4), B = await sale("c2c2", 5);

    // Restart with a second relay that is down (the first one answers everything).
    env.config.ice.relays = [env.ice.url, `http://127.0.0.1:${down.address().port}/api`];
    env.ice.state.latencyMs = 5;
    await env.restart();
    await env.evm.escrow.as(A.idx).write("claim", [`0x${A.tokenLock}`, `0x${A.secret}`]);

    const per = [];
    for (let i = 0; i < 3; i++) {
      const before = env.ice.state.requests, t0 = Date.now(), logs0 = logs.length;
      await env.resolver.tick();
      per.push({ requests: env.ice.state.requests - before, ms: Date.now() - t0, again: logs.slice(logs0).some((l) => /a read failed, trying again/.test(l)) });
    }
    const claimed = env.ice.state.submitted.some((t) => t.kind === "htlc-claim" && t.operation?.lockId === A.lockId);
    console.log(`journal of ${N} finished purchases, one relay down: ${per.map((p) => `${p.requests} requests / ${p.ms} ms${p.again ? " (incomplete, again next tick)" : ""}`).join("; ")}; sale claim sent: ${claimed}`);
    // PATCHED: a tick no longer re-reads the journal, and the recovery is not before the steps.
    assert.ok(per.every((p) => p.requests >= N && p.again), "every tick re-reads the whole journal and stays incomplete");

    // The same with the live relay behind a request limit like the public test relays' (300 a
    // minute, scaled here to 50 per 10 s): the burst of each pass uses the budget up before the steps
    // run, the client backs off, and the sale's ROOT claim never goes out.
    const sub = await startLimited(env.ice.url, 50, 10_000);
    try {
      env.config.ice.relays = [sub.url, `http://127.0.0.1:${down.address().port}/api`];
      await env.restart();
      await env.evm.escrow.as(B.idx).write("claim", [`0x${B.tokenLock}`, `0x${B.secret}`]);
      const submittedBefore = env.ice.state.submitted.length;
      const sentNow = () => env.ice.state.submitted.slice(submittedBefore).some((t) => t.kind === "htlc-claim" && t.operation?.lockId === B.lockId);
      let firstSent = null;
      for (let n = 1; n <= 8 && firstSent == null; n++) {
        await env.resolver.tick();
        if (sentNow()) firstSent = n;
        else await sleep(4000);
      }
      console.log(`behind a limit of 50 requests per 10 s: ${sub.limited()} requests refused for the limit; the due sale claim went out at tick ${firstSent ?? "never (8 ticks)"}`);
      // PATCHED: the claim goes out on the first tick. On r13 the recovery burst and the client's
      // back-off push it back by several ticks, or past the end of the run (timing-dependent).
      assert.ok(firstSent == null || firstSent > 2, "the due ROOT claim waits behind the recovery");
    } finally {
      sub.close();
    }
  } finally {
    env.ice.state.latencyMs = 0;
    down.close();
    await env.close();
  }
});
