// Shared tools for the operational review: IceRoot relay proxies with faults and rate limits, a
// hostile board relay, event-loop measurements and the two swap flows up to the resolver's lock.
import { createServer } from "node:http";
import { monitorEventLoopDelay } from "node:perf_hooks";
import ws from "ws";
import { newSecret, iceAddress, ROOT, sleep, nowS } from "../../test/helpers/resolver-harness.mjs";
import { NATIVE } from "../../src/evm.mjs";

const WSS = ws.WebSocketServer ?? ws.Server;

/**
 * An IceRoot API relay in front of `target` (another relay's /api base). Modes:
 *   honest      forwards everything
 *   down        answers 503 at once
 *   hang        never answers (the client's own timeout ends the request)
 *   ratelimit   forwards up to `limitPerMinute` requests in any sliding 60 s; above that answers
 *               429 rate_limited. With `countRefused` (default true) refused requests count against
 *               the window too, as many gateways do.
 * `hideUnmined`: /account/locks leaves out locks created at the current height (in the mempool, not
 * in a block yet).
 */
export async function iceProxy(target, { mode = "honest", limitPerMinute = 300, countRefused = true } = {}) {
  const p = { mode, limitPerMinute, countRefused, requests: 0, refused: 0, byRoute: {}, window: [], perMinute: new Map(), hideUnmined: null, hangs: new Set() };
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", async () => {
      const route = req.url.replace(/^\/api/, "");
      p.requests++;
      p.byRoute[route] = (p.byRoute[route] ?? 0) + 1;
      const minute = Math.floor(Date.now() / 60_000);
      p.perMinute.set(minute, (p.perMinute.get(minute) ?? 0) + 1);
      if (p.mode === "down") {
        res.writeHead(503, { "content-type": "application/json" });
        return res.end(JSON.stringify({ error: { message: "unavailable" } }));
      }
      if (p.mode === "hang") {
        p.hangs.add(res);
        res.on("close", () => p.hangs.delete(res));
        return; // never answers
      }
      if (p.mode === "ratelimit") {
        const t = Date.now();
        p.window = p.window.filter((x) => x > t - 60_000);
        if (p.window.length >= p.limitPerMinute) {
          p.refused++;
          if (p.countRefused) p.window.push(t);
          res.writeHead(429, { "content-type": "application/json" });
          return res.end(JSON.stringify({ error: { message: "rate_limited" } }));
        }
        p.window.push(t);
      }
      try {
        const up = await fetch(`${target}${route}`, { method: "POST", headers: { "content-type": "application/json" }, body });
        let text = await up.text();
        if (p.hideUnmined != null && route === "/account/locks") {
          const j = JSON.parse(text);
          j.locks = (j.locks ?? []).filter((l) => !p.hideUnmined(l));
          text = JSON.stringify(j);
        }
        res.writeHead(up.status, { "content-type": "application/json" });
        res.end(text);
      } catch (e) {
        res.writeHead(502, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: e.message } }));
      }
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  p.url = `http://127.0.0.1:${server.address().port}/api`;
  p.close = () => {
    for (const r of p.hangs) r.destroy();
    server.closeAllConnections?.();
    server.close();
  };
  return p;
}

/**
 * A board relay run by an attacker (or a public relay that misbehaves): it accepts REQs, answers
 * EOSE, and can push any frames to every subscription it was given.
 */
export async function hostileRelay() {
  const h = { subs: [], sockets: new Set(), received: [] };
  const wss = new WSS({ port: 0, host: "127.0.0.1", maxPayload: 256 * 1024 * 1024 });
  await new Promise((r) => wss.on("listening", r));
  wss.on("connection", (s) => {
    h.sockets.add(s);
    s.on("close", () => h.sockets.delete(s));
    s.on("message", (raw) => {
      let m;
      try {
        m = JSON.parse(raw.toString());
      } catch {
        return;
      }
      h.received.push(m[0]);
      if (m[0] === "REQ") {
        h.subs.push({ s, id: m[1], filters: m.slice(2) });
        s.send(JSON.stringify(["EOSE", m[1]]));
      } else if (m[0] === "EVENT") s.send(JSON.stringify(["OK", m[1]?.id ?? "", true, ""]));
    });
  });
  h.url = `ws://127.0.0.1:${wss.address().port}`;
  /** Subscriptions whose filters ask for `kind`. */
  h.subsFor = (kind) => h.subs.filter((x) => x.filters.some((f) => f.kinds?.includes(kind)) && x.s.readyState === 1);
  /** Sends one raw frame to each subscription for `kind`. */
  h.push = (kind, event) => {
    for (const x of h.subsFor(kind)) x.s.send(JSON.stringify(["EVENT", x.id, event]));
  };
  /** Sends many events, in batches, yielding between batches. Resolves the number sent. */
  h.flood = async (kind, events, { batch = 500 } = {}) => {
    let n = 0;
    const subs = h.subsFor(kind);
    for (let i = 0; i < events.length; i += batch) {
      for (const e of events.slice(i, i + batch)) for (const x of subs) x.s.send(JSON.stringify(["EVENT", x.id, e])), n++;
      await new Promise((r) => setImmediate(r));
    }
    return n;
  };
  h.notice = (text) => {
    for (const s of h.sockets) s.send(JSON.stringify(["NOTICE", text]));
  };
  h.close = () => {
    for (const s of h.sockets) s.terminate();
    wss.close();
  };
  return h;
}

/** Event-loop delay and wall time over `fn`. */
export async function measureLoop(fn) {
  const h = monitorEventLoopDelay({ resolution: 10 });
  h.enable();
  const t0 = performance.now();
  const out = await fn();
  const wall = performance.now() - t0;
  h.disable();
  return { out, wallMs: Math.round(wall), loopMaxMs: Math.round(h.max / 1e6), loopP99Ms: Math.round(h.percentile(99) / 1e6), loopMeanMs: Math.round(h.mean / 1e6) };
}

/** Prints past the harness's log capture (it keeps every line that names the resolver). */
export const say = (...a) => process.stdout.write(`${a.join(" ")}\n`);

export const mb = (n) => Math.round(n / 1e5) / 10;
export const heapMb = () => {
  global.gc?.();
  return mb(process.memoryUsage().heapUsed);
};

export async function ticks(env, n = 1, gap = 50) {
  for (let i = 0; i < n; i++) {
    await env.resolver.tick();
    await sleep(gap);
  }
}

/**
 * SELL up to the resolver's token lock: the user requests, takes the quote with a final ROOT lock,
 * and the resolver locks ETH for the user. Returns what the rest of a test needs.
 */
export async function sellToResolverLock(env, { seed = "5e".repeat(32), userIdx = 6, rootAmount = 1_000n * ROOT, tickCount = 3 } = {}) {
  const userIce = await iceAddress(seed);
  env.ice.setBalance(userIce, rootAmount * 2n);
  const userEvm = env.evm.accounts[userIdx];
  const { secret, hashLock } = newSecret();
  const r = await env.request({ side: "sell", rootAmount, userIce, userEvm, hashLock });
  const q = await env.waitQuote(r.request.id);
  if (!q) throw new Error("no quote");
  const h = env.ice.state.height;
  const userLock = env.ice.addLock({ sender: userIce, recipient: env.resolverIce, amount: rootAmount, hashLock, expiryHeight: h + 3600, createdHeight: h - 5 });
  await env.take(r.boardSecret, r.request, q, userLock);
  await sleep(300);
  let tokLock;
  for (let i = 0; i < tickCount && !tokLock; i++) {
    await ticks(env, 1);
    [tokLock] = await env.evm.locks({ sender: env.resolverEvm, recipient: userEvm });
  }
  return { r, q, userLock, tokLock, secret, hashLock, userIce, userEvm, userIdx, rootAmount };
}

/**
 * BUY up to the resolver's ROOT lock: the user locks ETH for the resolver for 12 h, takes the quote,
 * and the resolver locks ROOT for the user. Returns what the rest of a test needs.
 */
export async function buyToResolverLock(env, { seed = "6f".repeat(32), userIdx = 7, rootAmount = 1_000n * ROOT, tickCount = 8 } = {}) {
  const userIce = await iceAddress(seed);
  const userEvm = env.evm.accounts[userIdx];
  const { secret, hashLock } = newSecret();
  const r = await env.request({ side: "buy", rootAmount, userIce, userEvm, hashLock });
  const q = await env.waitQuote(r.request.id);
  if (!q) throw new Error("no quote");
  // Max of chain and harness clock: an earlier test in the same process may have moved Date.now.
  const now = Math.max(await env.evm.now(), nowS());
  const userLock = await env.evm.userLock(userIdx, { token: NATIVE, recipient: env.resolverEvm, amount: BigInt(q.tokenAmount), hashLock, expiry: now + 12 * 3600 });
  await env.take(r.boardSecret, r.request, q, userLock);
  await sleep(300);
  await env.evm.mine(2);
  const mine = () => [...env.ice.state.locks.values()].filter((l) => l.sender === env.resolverIce && l.recipient === userIce && l.hash_lock === hashLock);
  for (let i = 0; i < tickCount && !mine().length; i++) await ticks(env, 1);
  return { r, q, userLock, secret, hashLock, userIce, userEvm, userIdx, rootAmount, rootLocks: mine };
}
