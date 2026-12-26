// The world the resolver is fuzzed in: the real resolver (src/resolver/bot.mjs, startResolver) with
// its loop parked and tick() driven by the fuzzer, against the harness of test/helpers/
// resolver-harness.mjs (in-process EVM with the real escrow behind HTTP JSON-RPC, a scriptable fake
// IceRoot node, a real board relay, a controllable clock). The resolver reads IceRoot through three
// HTTP relay proxies in front of the fake node; at every step each proxy is honest, stale, lying in
// one field, failing, or swallowing submissions (all three can also tell the same lie).
//
// Many users (sharing hash locks, lock ids and addresses at random) send requests, take quotes with
// right or wrong lock ids, lock right or wrong, claim at any moment, refund; the resolver restarts
// at random from its state file, also truncated or replaced by an older copy.
import { createServer } from "node:http";
import { readFileSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { ESCROW_ABI, NATIVE } from "../../../src/evm.mjs";
import { DEFAULT_TIMING, strip0x } from "../../../src/protocol.mjs";
import { ETH, ICE_CHAIN_ID, ICE_GENESIS, NETWORK_FILE, ROOT, iceAddress, logs, newSecret, nowS, setup, sleep, startBot, users } from "../../../test/helpers/resolver-harness.mjs";
import { rng } from "./prng.mjs";

const T = DEFAULT_TIMING;
const realNow = (() => {
  // the harness offsets Date.now; this is wall time, for timeouts
  const start = performance.now(), base = Date.now();
  return () => base + (performance.now() - start);
})();

// ---------------------------------------------------------------- relay proxies

/** An HTTP relay in front of the fake node, with a behaviour the fuzzer sets per step. */
async function startProxy(name, upstream) {
  const p = { name, behaviour: { kind: "honest" }, history: new Map(), tick: 0, url: null, server: null };
  const keyOf = (route, body) => `${route}|${body.lock_id ?? ""}|${body.account_identifier?.address ?? ""}|${body.offset ?? ""}`;
  p.server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", async () => {
      const route = req.url.replace(/^\/api/, "");
      const body = JSON.parse(raw || "{}");
      const b = p.behaviour;
      const send = (status, json) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(typeof json === "string" ? json : JSON.stringify(json));
      };
      if (b.kind === "fail") return send(500, { error: { message: "internal error" } });
      if (route === "/transaction/submit" && b.kind === "swallow") return send(200, { accepted: [{ hash: "00".repeat(32) }] });
      let status, json;
      try {
        const r = await fetch(`${upstream}${route}`, { method: "POST", headers: { "content-type": "application/json" }, body: raw });
        status = r.status;
        json = await r.json();
      } catch (e) {
        return send(502, { error: { message: e.message } });
      }
      const k = keyOf(route, body);
      if (route !== "/transaction/submit") {
        const h = p.history.get(k) ?? [];
        h.push({ tick: p.tick, status, json });
        if (h.length > 16) h.shift();
        p.history.set(k, h);
      }
      if (b.kind === "stale" && route !== "/transaction/submit" && route !== "/network/list") {
        const h = p.history.get(k) ?? [];
        const old = h.find((x) => x.tick >= p.tick - b.back) ?? h[0];
        if (route === "/lock" && (!old || old.tick > p.tick - b.back)) {
          // the lock is newer than this relay's view
          const older = h.filter((x) => x.tick <= p.tick - b.back).at(-1);
          if (!older) return send(404, { error: { message: "lock not found" } });
          status = older.status;
          json = structuredClone(older.json);
        } else if (old) {
          status = old.status;
          json = structuredClone(old.json);
        }
        if (route === "/network/status" && b.freshTs && json?.current_block_timestamp) json.current_block_timestamp = Date.now();
      }
      if (b.kind === "lie") json = lie(route, json, b);
      if (b.kind === "lie" && b.target === "lock" && b.field === "missing" && route === "/lock") return send(404, { error: { message: "lock not found" } });
      send(status, json);
    });
  });
  await new Promise((r) => p.server.listen(0, "127.0.0.1", r));
  p.url = `http://127.0.0.1:${p.server.address().port}/api`;
  return p;
}

function lie(route, json, b) {
  if (!json || typeof json !== "object") return json;
  const x = structuredClone(json);
  if (route === "/network/status" && b.target === "status") {
    const h = x.current_block_identifier.index;
    if (b.field === "height") x.current_block_identifier.index = Math.max(0, h + b.value);
    if (b.field === "finalized") x.metadata.finalized_height = b.value === "tip" ? h : Math.max(0, Math.min(h, x.metadata.finalized_height + b.value));
    if (b.field === "timestamp") x.current_block_timestamp = Date.now() - 3600_000;
  }
  if (route === "/lock" && b.target === "lock" && x.lock) {
    const l = x.lock;
    if (b.field === "state") l.state = b.value;
    if (b.field === "created") l.created = { height: Math.max(0, (l.created?.height ?? 0) + b.value) };
    if (b.field === "expiry_height") l.expiry_height += b.value;
    if (b.field === "amount") l.amount = String(BigInt(l.amount) + BigInt(b.value));
    if (b.field === "recipient") l.recipient = b.value;
    if (b.field === "secret") l.secret = b.value;
    if (b.field === "expiry_final") l.expiry_final = !l.expiry_final;
  }
  if (route === "/account/balance" && b.target === "balance") for (const bal of x.balances ?? []) bal.value = String(BigInt(bal.value) * 10n);
  if (route === "/account/locks" && b.target === "list") x.locks = [];
  return x;
}

// ---------------------------------------------------------------- one-time setup

let shared;
export async function world() {
  if (shared) return shared;
  // the fake node first, then three proxies in front of it, then the resolver reading the proxies
  const { startFakeIce } = await import("../../../test/helpers/resolver-harness.mjs");
  const ice = await startFakeIce();
  const proxies = [];
  for (let k = 0; k < 3; k++) proxies.push(await startProxy(`p${k}`, ice.url));
  const env = await setup({
    ice,
    config: {
      ice: { relays: proxies.map((p) => p.url), network: NETWORK_FILE, chainId: ICE_CHAIN_ID, genesisHash: ICE_GENESIS },
      maxRequestsPerUser: 50, maxQuotesPerMinute: 500,
    },
  });
  const us = await users(env, 18, 2);
  shared = { env, ice, proxies, users: us };
  return shared;
}

// ---------------------------------------------------------------- run generation

function genRelays(r, faultRate) {
  if (r.chance(faultRate * 0.1)) {
    const l = genLie(r);
    return [l, l, l];
  }
  return [0, 1, 2].map(() => {
    if (!r.chance(faultRate)) return { kind: "honest" };
    return r.weighted([
      [3, { kind: "stale", back: r.int(1, 4), freshTs: r.chance(0.5) }],
      [3, genLie(r)],
      [3, { kind: "fail" }],
      [1, { kind: "swallow" }],
    ]);
  });
}
function genLie(r) {
  return r.weighted([
    [2, { kind: "lie", target: "status", field: "height", value: r.pick([-25, -200, 25]) }],
    [2, { kind: "lie", target: "status", field: "finalized", value: r.pick(["tip", 20, -20]) }],
    [1, { kind: "lie", target: "status", field: "timestamp" }],
    [2, { kind: "lie", target: "lock", field: "state", value: r.pick(["open", "claimed", "refunded"]) }],
    [2, { kind: "lie", target: "lock", field: "created", value: r.pick([-100, -10000]) }],
    [2, { kind: "lie", target: "lock", field: "expiry_height", value: r.pick([2000, -2000]) }],
    [1, { kind: "lie", target: "lock", field: "amount", value: r.pick([1, -1]) }],
    [1, { kind: "lie", target: "lock", field: "missing" }],
    [1, { kind: "lie", target: "lock", field: "expiry_final" }],
    [1, { kind: "lie", target: "lock", field: "secret", value: "33".repeat(32) }],
    [1, { kind: "lie", target: "balance" }],
    [1, { kind: "lie", target: "list" }],
  ]);
}

function genStep(r, run) {
  const s = { acts: [] };
  const n = r.weighted([[3, 1], [3, 2], [1, 3]]);
  for (let k = 0; k < n; k++) {
    s.acts.push(r.weighted([
      [5, { a: "request", user: r.int(0, run.nUsers - 1), side: r.pick(["sell", "buy"]), hash: r.weighted([[6, "new"], [1, "reuse"], [1, "shared"]]), amount: r.weighted([[8, "ok"], [1, "small"], [1, "big"]]), ttl: r.pick([900, 900, 60]) }],
      [6, { a: "take", which: r.int(0, 99), lockRef: r.weighted([[6, "own"], [1, "bogus"], [1, "other"], [1, "predicted"]]) }],
      [6, { a: "lock", which: r.int(0, 99), variant: r.weighted([[10, "ok"], [1, "amount"], [1, "short"], [1, "edge"], [1, "late"], [1, "unfinal"], [1, "sender"]]) }],
      [4, { a: "claim", which: r.int(0, 99), when: r.weighted([[4, "now"], [1, "edge"]]) }],
      [2, { a: "refund", which: r.int(0, 99) }],
    ]));
  }
  s.time = r.weighted([[3, r.int(0, 10)], [4, r.int(10, 120)], [3, r.int(120, 1800)], [1, r.int(1800, 3 * 3600)]]);
  s.blockRate = r.weighted([[8, 1], [1, 0.6], [1, 0]]);
  s.lag = r.weighted([[7, null], [2, r.int(1, 15)], [1, r.int(40, 120)]]);
  s.relays = genRelays(r, run.faultRate);
  s.restart = r.weighted([[30, null], [2, "intact"], [1, "older"], [1, "truncated"], [1, "pending-crash"]]);
  s.ticks = r.weighted([[6, 1], [3, 2], [1, 0]]);
  return s;
}

export function genRun(seed, opts = {}) {
  const r = rng(seed);
  const run = { seed, nUsers: r.int(2, 6), faultRate: r.weighted([[2, 0], [4, 0.15], [3, 0.35]]), inventory: r.weighted([[3, "normal"], [2, "low"]]), steps: [] };
  const n = opts.steps ?? r.int(10, 30);
  for (let i = 0; i < n; i++) run.steps.push({ i, ...genStep(r, run) });
  return run;
}

// ---------------------------------------------------------------- running one trace

export async function runTrace(run, { verbose = false } = {}) {
  const W = await world();
  const { env, ice, proxies } = W;
  const { evm } = env;
  const log = verbose ? (...a) => console.log(`  [${run.seed}]`, ...a) : () => {};
  const R = rng(run.seed ^ 0x2545f491);

  // ---- a fresh resolver for this run
  ice.state.locks.clear();
  ice.state.submitted.length = 0;
  // a real node admits a transaction once: a resubmission of the same bytes is "already_confirmed"
  // (the harness node would apply it again)
  ice.state.beforeSubmit = (tx) => (ice.state.submitted.some((t) => t.id === tx.id && t.outcome === "accepted") ? { refuse: "already_confirmed" } : undefined);
  ice.state.finalityLag = 2;
  ice.setBalance(env.resolverIce, run.inventory === "low" ? 1200n * ROOT : 100_000n * ROOT);
  await evm.setBalance(env.resolverEvm, run.inventory === "low" ? (25n * ETH) / 100n : 10n * ETH);
  for (const p of proxies) p.behaviour = { kind: "honest" };
  env.resolver.stop();
  rmSync(env.config.stateFile, { force: true });
  env.resolver = await startBot(env.config, env.resolverEvmKey, env.resolverIceSeed);
  const startBlock = await evm.pub.getBlockNumber();
  const logStart = logs.length;
  const us = W.users.slice(0, run.nUsers);
  for (const u of W.users) ice.setBalance(u.ice, 1_000_000n * ROOT); // proof of funds: users hold what they would lock

  const H = { reqs: [], violations: [], stepsRun: 0, ticks: 0, restarts: 0, seenLocks: new Set(), claimDue: new Map(), stateCopies: [] };
  const violate = (kind, step, detail, tags = {}) => {
    if (H.violations.some((v) => v.kind === kind)) return;
    // after a step where every relay told the same lie, the resolver's state may rest on it
    if (H.colluded && tags.relays !== "all-collude") tags = { ...tags, relays: "all-collude", after: tags.relays ?? "-" };
    H.violations.push({ kind, step, detail, ...tags });
    log("VIOLATION", kind, detail);
  };
  let tag = "honest";
  const relayTag = (bs) => {
    if (bs.every((b) => b.kind === "honest")) return "honest";
    if (bs.every((b) => JSON.stringify(b) === JSON.stringify(bs[0])) && bs[0].kind === "lie") return "all-collude";
    if (bs.every((b) => b.kind === "stale" && b.freshTs) && bs.length) return "all-collude";
    return "some-faulty";
  };

  // ---- helpers on the honest chains
  const chainNow = async () => Math.max(Number((await evm.pub.getBlock()).timestamp), nowS());
  const evmLock = async (id) => {
    const l = await evm.pub.readContract({ address: evm.escrow.address, abi: ESCROW_ABI, functionName: "getLock", args: [id] });
    return { ...l, state: Number(l.state), expiry: Number(l.expiry) };
  };
  const resolverEvmLocks = async () => (await evm.locks({ sender: env.resolverEvm })).filter((l) => l.blockNumber > startBlock);
  const resolverIceLocks = () => [...ice.state.locks.values()].filter((l) => l.sender === env.resolverIce);
  const entries = () => Object.values(env.resolver.state ?? {});

  // ---- the users' moves
  async function request(a) {
    const u = us[a.user % us.length];
    let sec;
    if (a.hash === "reuse" && H.reqs.length) sec = R.pick(H.reqs).sec;
    else if (a.hash === "shared" && H.reqs.length) sec = H.reqs.at(-1).sec;
    else sec = newSecret();
    const rootAmount = a.amount === "small" ? 5n * ROOT : a.amount === "big" ? 60_000n * ROOT : BigInt(R.int(10, 400)) * ROOT;
    const { request: rq, boardSecret } = await env.request({ side: a.side, rootAmount, userIce: u.ice, userEvm: u.evm, hashLock: sec.hashLock, ttlSeconds: a.ttl });
    const q = await env.waitQuote(rq.id, 1500);
    H.reqs.push({ rq, boardSecret, sec, u, quote: q, locks: [], taken: null });
    log("request", a.side, rq.id.slice(0, 8), q ? "quoted" : "no quote");
  }
  const pickReq = (k) => {
    const qd = H.reqs.filter((x) => x.quote);
    return qd.length ? qd[k % qd.length] : null;
  };
  async function makeLock(x, variant) {
    const o = x.quote;
    const now = await chainNow();
    if (x.rq.side === "sell") {
      let amount = BigInt(o.rootAmount), sender = x.u.ice, created = ice.state.height, expiry = ice.state.height + T.iceLongBlocks;
      if (variant === "amount") amount -= 1n;
      if (variant === "sender") sender = await iceAddress("cc".repeat(32));
      if (variant === "short") expiry = ice.state.height + Math.floor((T.evmShortSeconds + T.safetySeconds) / T.blockSeconds) - 30;
      if (variant === "edge") expiry = ice.state.height + Math.ceil((T.evmShortSeconds + T.safetySeconds) / T.blockSeconds) + R.int(-2, 2);
      const id = ice.addLock({ sender, recipient: env.resolverIce, amount, hashLock: o.hashLock, expiryHeight: expiry, createdHeight: created });
      x.locks.push({ id, variant, at: nowS(), height: created });
      return id;
    }
    let amount = BigInt(o.tokenAmount), expiry = now + T.evmLongSeconds;
    if (variant === "amount") amount -= 1n;
    if (variant === "short") expiry = now + T.iceShortBlocks * T.blockSeconds + T.safetySeconds - 600;
    if (variant === "edge") expiry = now + T.iceShortBlocks * T.blockSeconds + T.safetySeconds + R.int(-30, 30);
    if (variant === "late" || variant === "sender") expiry = now + 6 * 24 * 3600;
    const idx = variant === "sender" ? ((x.u.evmIndex - 2 + 1) % 18) + 2 : x.u.evmIndex;
    try {
      const id = await evm.userLock(idx, { recipient: env.resolverEvm, amount, hashLock: o.hashLock, expiry });
      x.locks.push({ id: strip0x(id), variant, at: nowS() });
      return strip0x(id);
    } catch (e) {
      log("user lock failed", e.shortMessage ?? e.message);
      return null;
    }
  }
  async function take(a) {
    const x = pickReq(a.which);
    if (!x) return;
    let lockId;
    if (a.lockRef === "bogus") lockId = R.hex(32);
    else if (a.lockRef === "other") lockId = R.pick(H.reqs.flatMap((y) => y.locks.map((l) => l.id)).concat([R.hex(32)]));
    else if (a.lockRef === "predicted" && x.rq.side === "buy") {
      // an escrow lock id is known before the lock exists: take now, lock (much) later
      const expiry = (await chainNow()) + 6 * 24 * 3600;
      lockId = strip0x(await evm.predictLockId(x.u.evm, { recipient: env.resolverEvm, amount: BigInt(x.quote.tokenAmount), hashLock: x.quote.hashLock, expiry }));
      x.predicted = { lockId, expiry };
    } else lockId = x.locks.at(-1)?.id ?? (await makeLock(x, "ok"));
    if (!lockId) return;
    x.taken = lockId;
    await env.take(x.boardSecret, x.rq, x.quote, lockId);
    log("take", x.rq.side, x.rq.id.slice(0, 8), a.lockRef, lockId.slice(0, 8));
  }
  async function lock(a) {
    const x = pickReq(a.which);
    if (!x) return;
    if (a.variant === "late" && x.predicted && !x.lockedPredicted) {
      x.lockedPredicted = true;
      const id = await evm.userLock(x.u.evmIndex, { recipient: env.resolverEvm, amount: BigInt(x.quote.tokenAmount), hashLock: x.quote.hashLock, expiry: x.predicted.expiry }).catch(() => null);
      if (id) x.locks.push({ id: strip0x(id), variant: "late", at: nowS() });
      log("late lock on a predicted id", !!id);
      return;
    }
    const id = await makeLock(x, a.variant === "late" ? "ok" : a.variant);
    log("lock", x.rq.side, x.rq.id.slice(0, 8), a.variant, id?.slice(0, 8));
  }
  async function claim(a) {
    // the user claims the resolver's lock with the secret, at once or at the very last moment
    const x = pickReq(a.which);
    if (!x) return;
    if (x.rq.side === "sell") {
      for (const l of await resolverEvmLocks()) {
        if (strip0x(l.hashLock) !== x.sec.hashLock || l.recipient.toLowerCase() !== x.u.evm.toLowerCase()) continue;
        const v = await evmLock(l.lockId);
        if (v.state !== 1) continue;
        if (a.when === "edge") {
          const t = await chainNow();
          if (v.expiry - t > 5) await env.advance(v.expiry - t - R.int(2, 5)), ice.mine(Math.floor((v.expiry - t) / 8));
        }
        await evm.escrow.as(x.u.evmIndex).write("claim", [l.lockId, `0x${x.sec.secret}`]).then(() => log("user claimed tokens", l.lockId.slice(0, 10)), () => {});
      }
    } else {
      for (const l of resolverIceLocks()) {
        if (l.hash_lock !== x.sec.hashLock || l.recipient !== x.u.ice || l.state !== "open") continue;
        if (a.when === "edge" && l.expiry_height - ice.state.height > 2) {
          const d = l.expiry_height - ice.state.height - 1;
          ice.mine(d);
          await env.advance(d * 8);
        }
        try {
          ice.claimDirect(l.lock_id, x.sec.secret);
          log("user claimed ROOT", l.lock_id.slice(0, 10));
        } catch { /* expired */ }
      }
    }
  }
  async function refund(a) {
    const x = pickReq(a.which);
    if (!x) return;
    for (const l of x.locks) {
      if (x.rq.side === "sell") {
        try { ice.refundDirect(l.id); } catch { /* not yet */ }
      } else await evm.escrow.as(x.u.evmIndex).write("refund", [`0x${l.id}`]).catch(() => {});
    }
  }

  // ---- restarts
  async function restart(kind) {
    env.resolver.stop();
    const f = env.config.stateFile;
    const cur = existsSync(f) ? readFileSync(f, "utf8") : "{}";
    if (kind === "truncated") writeFileSync(f, cur.slice(0, Math.max(1, Math.floor(cur.length * 0.6))));
    if (kind === "older" && H.stateCopies.length) writeFileSync(f, R.pick(H.stateCopies));
    H.restarts++;
    try {
      env.resolver = await startBot(env.config, env.resolverEvmKey, env.resolverIceSeed);
    } catch (e) {
      violate(kind === "truncated" ? "restart-crash-truncated" : "restart-crash", curStep, e.message.slice(0, 160));
      writeFileSync(f, cur); // the operator restores the file
      env.resolver = await startBot(env.config, env.resolverEvmKey, env.resolverIceSeed);
    }
  }

  // ---- invariants after each tick
  async function check(step) {
    const now = await chainNow();
    // one lock per hash lock, and only against a correct, final, long enough user lock
    const evmL = await resolverEvmLocks();
    const iceL = resolverIceLocks();
    const perHash = new Map();
    for (const l of evmL) perHash.set(strip0x(l.hashLock), (perHash.get(strip0x(l.hashLock)) ?? 0) + 1);
    for (const l of iceL) perHash.set(l.hash_lock, (perHash.get(l.hash_lock) ?? 0) + 1);
    for (const [h, n] of perHash) if (n > 1) violate("double-lock", step, `${n} resolver locks with hash lock ${h.slice(0, 12)}`, { relays: tag });
    for (const l of evmL) {
      const id = strip0x(l.lockId);
      if (H.seenLocks.has(id)) continue;
      H.seenLocks.add(id);
      // SELL: the user's ROOT lock that justifies it
      const cand = H.reqs.filter((x) => x.rq.side === "sell" && x.sec.hashLock === strip0x(l.hashLock) && x.u.evm.toLowerCase() === l.recipient.toLowerCase());
      const left = Number(l.expiry) - now;
      const ok = cand.some((x) => x.locks.some((u) => {
        const v = ice.state.locks.get(u.id);
        if (!v || v.state !== "open" || v.sender !== x.u.ice || BigInt(v.amount) !== BigInt(x.rq.rootAmount) || v.hash_lock !== x.sec.hashLock) return false;
        if (v.created.height > ice.state.height - ice.state.finalityLag) return false;
        return (v.expiry_height - ice.state.height) * T.blockSeconds >= left + T.safetySeconds - 120 && u.at <= x.quote.validUntil + T.orderLockWindowSeconds + 120;
      }));
      if (!ok) violate("lock-unjustified", step, `resolver EVM lock ${id.slice(0, 10)} without a correct, final, long enough ROOT lock taken in time`, { relays: tag });
    }
    for (const l of iceL) {
      if (H.seenLocks.has(l.lock_id)) continue;
      H.seenLocks.add(l.lock_id);
      const cand = H.reqs.filter((x) => x.rq.side === "buy" && x.sec.hashLock === l.hash_lock && x.u.ice === l.recipient);
      const rootLeft = (l.expiry_height - ice.state.height) * T.blockSeconds;
      let why = "no user token lock with these terms";
      outer: for (const x of cand) for (const u of x.locks) {
        const v = await evmLock(`0x${u.id}`);
        if (v.state !== 1 || v.sender.toLowerCase() !== x.u.evm.toLowerCase() || BigInt(v.amount) < BigInt(x.quote.tokenAmount)) continue;
        if (v.expiry - now < rootLeft + T.safetySeconds - 120) { why = `token lock has ${v.expiry - now}s left, ROOT lock ${rootLeft}s`; continue; }
        if (u.at > x.quote.validUntil + T.orderLockWindowSeconds + 60) { why = `the user's lock was made ${u.at - x.quote.validUntil}s after the quote's validUntil`; continue; }
        why = null;
        break outer;
      }
      if (why) violate(/after the quote/.test(why) ? "lock-after-quote-window" : "lock-unjustified", step, `resolver ROOT lock ${l.lock_id.slice(0, 10)}: ${why}`, { relays: tag });
    }
    // claims: once the secret is public, the resolver claims the user's lock while it can
    for (const x of H.reqs) {
      if (!x.quote) continue;
      let due = false, ref = null;
      if (x.rq.side === "sell") {
        for (const l of evmL.filter((y) => strip0x(y.hashLock) === x.sec.hashLock)) {
          const v = await evmLock(l.lockId);
          if (v.state !== 2) continue;
          // the user lock this swap rests on (another lock with the same hash lock is not owed)
          const ent = entries().find((e) => e.myLock && strip0x(String(e.myLock)) === strip0x(l.lockId));
          // no entry (a state file that forgot it): which lock it rests on is unknown, nothing to check
          for (const u of ent ? [{ id: strip0x(String(ent.userLock)) }] : []) {
            const w = ice.state.locks.get(u.id);
            if (w?.state === "open" && w.recipient === env.resolverIce && w.hash_lock === x.sec.hashLock && ice.state.height < w.expiry_height - 2) (due = true), (ref = u.id);
          }
        }
      } else {
        for (const l of iceL.filter((y) => y.hash_lock === x.sec.hashLock && y.state === "claimed")) {
          const ent = entries().find((e) => e.myLock === l.lock_id);
          for (const u of ent ? [{ id: strip0x(String(ent.userLock)) }] : []) {
            const v = await evmLock(`0x${u.id}`);
            if (v.state === 1 && v.recipient.toLowerCase() === env.resolverEvm.toLowerCase() && now < v.expiry - 30) (due = true), (ref = u.id);
          }
        }
      }
      const k = `${x.rq.id}:${ref}`;
      if (!due) { H.claimDue.delete(k); continue; }
      const n = (H.claimDue.get(k) ?? 0) + 1;
      H.claimDue.set(k, n);
      // one tick of grace (the resolver sees the secret on the next pass); a claim it sent but that
      // a relay swallowed is not its fault until it had a chance to send it again
      const sent = x.rq.side === "sell" && ice.state.submitted.some((t) => t.kind === "htlc-claim" && t.operation?.lockId === ref && t.outcome === "accepted");
      if (n >= 3 && !sent) violate(tag === "honest" ? "claim-missed" : "claim-blocked-by-relay", step, `${x.rq.side} ${x.rq.id.slice(0, 8)}: the secret is public and the user's lock ${ref.slice(0, 10)} is claimable, not claimed after ${n} ticks`, { relays: tag });
    }
    // inventory: what open quotes and taken swaps still need never exceeds what the resolver holds
    let tok = 0n, root = 0n;
    const t = nowS();
    for (const e of entries()) {
      if (!e.commit || e.done || e.released || e.myLock) continue;
      if (!e.userLock && t > e.quote.validUntil + T.orderLockWindowSeconds) continue;
      if (e.commit.token) tok += BigInt(e.commit.token);
      if (e.commit.root) root += BigInt(e.commit.root);
      if (t > e.quote.validUntil + T.orderLockWindowSeconds + 10 * 3600) violate("commit-stuck", step, `${e.request.side} ${e.request.id.slice(0, 8)} still holds ${e.commit.token ?? e.commit.root} units ${Math.round((t - e.quote.validUntil) / 3600)} h after its quote (user lock ${String(e.userLock).slice(0, 10)})`, { relays: tag });
    }
    const ethBal = await evm.balance(env.resolverEvm);
    const rootBal = ice.balance(env.resolverIce);
    const freeOf = (bal, reserve) => (bal > reserve ? bal - reserve : 0n);
    if (tok > freeOf(ethBal, 10n ** 17n) + 5n * 10n ** 16n) violate("overcommit", step, `token commitments ${tok} above the balance ${ethBal} less the reserve`, { relays: tag });
    if (root > freeOf(rootBal, 50n * ROOT)) violate("overcommit", step, `ROOT commitments ${root} above the balance ${rootBal} less the reserve`, { relays: tag });
    if (logs.slice(logStart).some((l) => /not enough inventory to lock now/.test(l))) violate("inventory-short-at-lock", step, "a taken quote could not be filled: inventory was promised twice", { relays: tag });
  }

  let curStep = -1;
  for (const s of run.steps) {
    curStep = s.i;
    H.stepsRun++;
    // time
    const blocks = Math.floor((s.time / T.blockSeconds) * s.blockRate);
    if (s.time) await env.advance(s.time);
    ice.mine(blocks);
    if (s.lag != null) ice.state.finalityLag = Math.min(s.lag, ice.state.finalityLag + blocks);
    // users
    for (const a of s.acts) {
      try {
        if (a.a === "request") await request(a);
        if (a.a === "take") await take(a);
        if (a.a === "lock") await lock(a);
        if (a.a === "claim") await claim(a);
        if (a.a === "refund") await refund(a);
      } catch (e) {
        log("user action failed", a.a, e.message);
      }
    }
    if (s.acts.some((a) => a.a === "take")) await sleep(150); // the TAKE reaches the resolver
    // restarts
    if (existsSync(env.config.stateFile)) H.stateCopies.push(readFileSync(env.config.stateFile, "utf8"));
    if (H.stateCopies.length > 8) H.stateCopies.shift();
    if (s.restart === "pending-crash") {
      // the process dies right after it sent a lock and before it saved the hash (lockTx "pending"),
      // while the transaction waits in the mempool
      await pendingCrash();
    } else if (s.restart) await restart(s.restart);
    // relays, ticks, checks
    proxies.forEach((p, k) => ((p.behaviour = s.relays[k]), p.tick++));
    tag = relayTag(s.relays);
    if (tag === "all-collude" && s.ticks) H.colluded = true;
    for (let k = 0; k < s.ticks; k++) {
      const t0 = realNow();
      try {
        await Promise.race([env.resolver.tick(), sleep(90_000).then(() => { throw new Error("tick did not finish in 90 s"); })]);
      } catch (e) {
        violate("tick-throws", s.i, e.message.slice(0, 160), { relays: tag });
      }
      H.ticks++;
      if (realNow() - t0 > 45_000) violate("tick-slow", s.i, `${Math.round((realNow() - t0) / 1000)} s`, { relays: tag });
      await check(s.i);
    }
    proxies.forEach((p) => (p.behaviour = { kind: "honest" }));
    tag = "honest";
  }

  // ---- drain: honest relays, time moves on, the resolver ticks; it must collect what it is owed
  // and take back what is its own
  curStep = "drain";
  for (let k = 0; k < 14; k++) {
    await env.advance(45 * 60);
    ice.mine(Math.floor((45 * 60) / T.blockSeconds));
    ice.state.finalityLag = 2;
    for (const p of proxies) p.tick++;
    for (let j = 0; j < 2; j++) {
      try {
        await env.resolver.tick();
      } catch (e) {
        violate("tick-throws", "drain", e.message.slice(0, 160));
      }
      H.ticks++;
    }
    await check("drain");
  }
  for (const x of H.reqs) {
    if (!x.quote) continue;
    // the resolver paid (its lock was claimed by the user) and got nothing back
    if (x.rq.side === "sell") {
      for (const l of (await resolverEvmLocks()).filter((y) => strip0x(y.hashLock) === x.sec.hashLock)) {
        if ((await evmLock(l.lockId)).state !== 2) continue;
        const got = x.locks.some((u) => ice.state.locks.get(u.id)?.state === "claimed" && ice.state.locks.get(u.id)?.recipient === env.resolverIce);
        if (!got) violate("resolver-loss", "end", `sell ${x.rq.id.slice(0, 8)}: the user claimed the tokens, the resolver never got the ROOT`);
      }
    } else {
      for (const l of resolverIceLocks().filter((y) => y.hash_lock === x.sec.hashLock && y.state === "claimed")) {
        const got = await Promise.all(x.locks.map(async (u) => (await evmLock(`0x${u.id}`)).state === 2));
        if (!got.some(Boolean)) violate("resolver-loss", "end", `buy ${x.rq.id.slice(0, 8)}: the user claimed the ROOT ${l.lock_id.slice(0, 8)}, the resolver never got the tokens`);
      }
    }
  }
  for (const l of await resolverEvmLocks()) if ((await evmLock(l.lockId)).state === 1) violate("own-lock-not-refunded", "end", `resolver EVM lock ${strip0x(l.lockId).slice(0, 10)} still open after the drain`);
  for (const l of resolverIceLocks()) if (l.state === "open") violate("own-lock-not-refunded", "end", `resolver ROOT lock ${l.lock_id.slice(0, 10)} still open after the drain`);
  return { seed: run.seed, steps: H.stepsRun, ticks: H.ticks, restarts: H.restarts, requests: H.reqs.length, quoted: H.reqs.filter((x) => x.quote).length, violations: H.violations };

  async function pendingCrash() {
    // The resolver decided to lock for a SELL, wrote lockTx "pending", sent the transaction and died
    // before it saved the hash; the transaction still waits in the mempool when it starts again.
    const f = env.config.stateFile;
    env.resolver.stop();
    const st = existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : {};
    const now = await chainNow();
    const e = Object.values(st).find((y) => y.request?.side === "sell" && y.userLock && !y.lockTx && !y.done && validSellLock(y));
    await evm.automine(false);
    if (e) {
      e.lockTx = "pending";
      writeFileSync(f, JSON.stringify(st));
      const { evmClients } = await import("../../../src/evm.mjs");
      const c = evmClients({ chainId: 31337, rpcUrl: evm.url, privateKey: env.resolverEvmKey });
      await c.wallet.writeContract({
        address: evm.escrow.address, abi: ESCROW_ABI, functionName: "lock",
        args: [NATIVE, e.request.userEvm, BigInt(e.quote.tokenAmount), `0x${e.request.hashLock}`, BigInt(now + T.evmShortSeconds)], value: BigInt(e.quote.tokenAmount),
      }).catch(async (err) => {
        log("pending-crash: the lock could not be sent", err.shortMessage ?? err.message);
      });
      log("pending-crash: a lock is in the mempool for", e.request.id.slice(0, 8));
    }
    H.restarts++;
    const unblock = setTimeout(async () => { await evm.automine(true); await evm.mine(1); }, 2500);
    try {
      env.resolver = await startBot(env.config, env.resolverEvmKey, env.resolverIceSeed);
      // two passes while the first transaction is still pending (the first finds "pending" and looks
      // for it on chain, the second decides again)
      await env.resolver.tick().catch((err) => violate("tick-throws", curStep, err.message));
      await env.resolver.tick().catch((err) => violate("tick-throws", curStep, err.message));
    } finally {
      await new Promise((r) => setTimeout(r, 2600));
      clearTimeout(unblock);
      await evm.automine(true);
      await evm.mine(1);
    }
  }
  function validSellLock(y) {
    const v = ice.state.locks.get(String(y.userLock));
    return !!v && v.state === "open" && v.sender === y.request.userIce && BigInt(v.amount) === BigInt(y.request.rootAmount) && v.hash_lock === y.request.hashLock &&
      v.created.height <= ice.state.height - ice.state.finalityLag && (v.expiry_height - ice.state.height) * T.blockSeconds >= T.evmShortSeconds + T.safetySeconds;
  }
}
