// Chaos campaign against Tidelock swaps on local networks.
//
// A real IceRoot devnet (one validator node and one relay node, so two IceRoot API relays), a
// hardhat node and two board relays started in this process. Three honest resolvers run as child
// processes (src/resolver/bot.mjs, unmodified; one of them with its clock skewed), two dishonest
// resolvers run in this process. Actors are spawned in rounds: honest sellers and buyers through
// src/client/swap.mjs (some reload their record from JSON between every step, as the web page does
// after a reload), and malicious users using the tricks listed in docs/AUDIT.md, each funded so that
// it passes the resolvers' proof of funds. Every party reaches the chains through a local proxy that
// gives it its own source address (the IceRoot API limits 300 requests a minute per client) and that
// injects faults.
//
// Faults: Ethereum reorganizations (evm_snapshot / evm_revert around blocks with locks and claims,
// the reorganized transactions sent again or censored), mempool censorship and dropped
// transactions, mining stalls, gas price spikes, time warps; IceRoot validator node down (finality
// and blocks stall), relay node down, the second relay answering stale or wrong data or withholding
// transactions; board relay outages; resolver SIGKILL at random points, during a lock in flight,
// restarts from an older copy of the state file; per-resolver RPC and IceRoot outages.
//
// Added for r10 (start-up recovery from the ROOT-lock journal and the escrow's events): restores
// from state copies minutes to an hour old, the state file deleted with the journal kept (started
// again as a first run), crashes in the middle of a save (every file layout the save sequence can
// leave), a long outage followed by a restore of a copy older than the crash, a restore while the
// resolver's own lock is still in a mempool; decoy locks with the swap's hash lock (sent before or
// after the real one) followed by a forced rollback of the resolver; floods of dust locks to the
// resolver's addresses on both chains followed by a forced rollback, with the start-up time measured.
// The resolver ledger is rebuilt from the chains and the journal (not from copies of the state file).
//
// Invariants, checked per actor, every minute and at the end after a full drain: every honest user
// completed at the quoted amounts or got its funds back less fees; no honest resolver lost
// inventory beyond fees; no lock of an honest party stays open past its expiry plus a margin; the
// escrow holds exactly its open locks.
//
// Usage:
//   node audit8/chaos/chaos.mjs [--seed N] [--spawn-minutes 85] [--drain-minutes 90] [--round-gap 40]
//                               [--devnet /tmp/r10-devnet] [--rpc http://127.0.0.1:8945]
//                               [--work /tmp/r10-chaos-work] [--smoke]
// The seed fixes every random choice (actors, modes, amounts, faults and their timing). Chain timing
// does not replay to the second: a replay gives the same scenario, not the same interleaving.
import { execFile, spawn } from "node:child_process";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import WS from "ws";
import { createPublicClient, createWalletClient, decodeEventLog, encodeFunctionData, http as viemHttp, keccak256, parseTransaction, serializeTransaction, toBytes, toFunctionSelector } from "viem";
import { mnemonicToAccount, privateKeyToAccount } from "viem/accounts";
import { advance, createMarket, keySigner, manualSigner, requestQuotes, takeQuote } from "../../src/client/swap.mjs";
import { RelayPool, boardPublicKey, newBoardKey, signEvent } from "../../src/board/nostr.mjs";
import { KIND, TOPIC, makeAnnounce, makeLocked, makeQuote, makeRequest, makeTake, marketTag, readQuote, readRequest, readTake } from "../../src/board/events.mjs";
import { ERC20_ABI, ESCROW_ABI, NATIVE, ensureAllowance, evmNow, isNative, readEvmLock, tokenBalance } from "../../src/evm.mjs";
import { IceRootApi } from "../../src/iceroot/api.mjs";
import { loadCore, Root } from "../../src/iceroot/core.mjs";
import { makeRiskChecker, riskIndex } from "../../src/risk.mjs";
import { startRelay } from "../../src/relay/server.mjs";
import { checkQuoteAgainst, quoteAmount, quoteMessage, strip0x, with0x, sameEvm } from "../../src/protocol.mjs";

// ---------------------------------------------------------------- arguments

const argv = process.argv.slice(2);
const arg = (n, d) => (argv.includes(n) ? argv[argv.indexOf(n) + 1] : d);
const flag = (n) => argv.includes(n);
const SMOKE = flag("--smoke");
const SEED = Number(arg("--seed", String(Date.now() % 1_000_000_007)));
const SPAWN_MIN = Number(arg("--spawn-minutes", SMOKE ? "6" : "85"));
const DRAIN_MIN = Number(arg("--drain-minutes", SMOKE ? "40" : "90"));
const ROUND_GAP_S = Number(arg("--round-gap", "40"));
const DEVNET = arg("--devnet", "/tmp/r10-devnet");
const RPC = arg("--rpc", "http://127.0.0.1:8945");
const WORK = arg("--work", "/tmp/r10-chaos-work");
const HEARTWOOD = arg("--heartwood", "/tmp/iceroot/heartwood-core/target/release/heartwood");
const HERE = fileURLToPath(new URL(".", import.meta.url));
const ROOT_DIR = fileURLToPath(new URL("../../", import.meta.url));
const RUN_LOG = join(HERE, SMOKE ? "smoke.log" : "run.log");
const SUMMARY = join(HERE, SMOKE ? "smoke-summary.md" : "campaign-summary.md");

// Devnet timing: 8-second blocks, finality about 80 blocks behind the tip, the escrow's 30-minute
// minimum lock. The inequalities of test/protocol.test.mjs hold:
//   sell: iceLong*8 (3600 s) >= evmShort + safety (2460 s) + the wait for finality (~700 s)
//   buy:  evmLong (4200 s) >= iceShort*8*1.5 + safety + stall (3360 s) + the resolver's time to lock
// stallSeconds 600: every IceRoot stall injected here is shorter than 10 minutes.
const TIMING = {
  blockSeconds: 8, iceLongBlocks: 450, iceShortBlocks: 180, evmLongSeconds: 4200, evmShortSeconds: 1860,
  safetySeconds: 600, revealMarginSeconds: 300, finalityMarginBlocks: 10, orderLockWindowSeconds: 180,
  blockRateFactor: 1.5, stallSeconds: 600,
};
const PRICES = { ETH: { sell: 10n ** 14n, buy: 104n * 10n ** 12n }, USDC: { sell: 250_000n, buy: 260_000n } };
// Honest resolvers compete: per-mille factors on the base prices (sell: what the resolver pays per
// ROOT, buy: what it asks).
const RES_SPREAD = [{ sell: 1000n, buy: 1000n }, { sell: 995n, buy: 1005n }, { sell: 1002n, buy: 998n }];
const N_RES = 3;
const SKEWED_RES = 2; // index of the honest resolver whose clock runs ahead
const SKEW_MS = 45_000;
const EVIL_LURE = { sell: 103n, buy: 97n };
const EVIL_POOR = { sell: 95n, buy: 105n };
const USER_MIN_CONF = 3;
const RES_MIN_CONF = 6;

// ---------------------------------------------------------------- helpers

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nowS = () => Math.floor(Date.now() / 1000);
const T0 = Date.now();
const hhmmss = () => new Date().toISOString().slice(11, 19);
const elapsed = () => `${Math.floor((Date.now() - T0) / 60000)}m`;
const big = (x) => (x == null ? 0n : typeof x === "bigint" ? x : BigInt(x));
const fmtRoot = (u) => `${u < 0n ? "-" : ""}${Root.format(u < 0n ? -u : u, 4)}R`;
const fmtTok = (sym, u) => (sym === "ETH" ? `${u < 0n ? "-" : ""}${Root.format(u < 0n ? -u : u, 6)}ETH` : `${(Number(u) / 1e6).toFixed(2)}USDC`);
const short = (h) => String(h ?? "").replace(/^0x/, "").slice(0, 8);
const hex = (n) => `0x${BigInt(n).toString(16)}`;
const jsonb = (x) => JSON.stringify(x, (k, v) => (typeof v === "bigint" ? v.toString() : v));

function mulberry32(a) {
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rnd = mulberry32(SEED);
const chance = (p) => rnd() < p;
const between = (a, b) => a + Math.floor(rnd() * (b - a + 1));
const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
const weighted = (pairs) => {
  const tot = pairs.reduce((s, [, w]) => s + w, 0);
  let x = rnd() * tot;
  for (const [v, w] of pairs) if ((x -= w) < 0) return v;
  return pairs[pairs.length - 1][0];
};
function mutex() {
  let q = Promise.resolve();
  return (fn) => {
    const run = q.then(fn, fn);
    q = run.catch(() => {});
    return run;
  };
}

if (existsSync(WORK)) rmSync(WORK, { recursive: true, force: true });
for (const d of ["", "web", "backups", "logs"]) mkdirSync(join(WORK, d), { recursive: true });
writeFileSync(RUN_LOG, "");
const DEBUG = join(WORK, "debug.log");
function log(line) {
  const l = `[${hhmmss()} ${elapsed()}] ${line}`;
  appendFileSync(RUN_LOG, `${l}\n`);
  console.log(l);
}
function dbg(...a) {
  appendFileSync(DEBUG, `${new Date().toISOString()} ${a.map((x) => (typeof x === "string" ? x : jsonb(x))).join(" ")}\n`);
}

// ---------------------------------------------------------------- findings bookkeeping

const S = {}; // shared state
S.activeFaults = new Set(); // labels of the faults running right now
const violations = [];
const observations = [];
function violation(kind, who, detail) {
  violations.push({ kind, who, detail, at: elapsed(), faults: [...S.activeFaults].join(",") });
  log(`!! VIOLATION ${kind} ${who}: ${detail}${S.activeFaults.size ? ` [faults: ${[...S.activeFaults].join(", ")}]` : ""}`);
}
const reported = new Set();
const once = (key) => (reported.has(key) ? false : (reported.add(key), true));
function observe(kind, who, detail) {
  observations.push({ kind, who, detail, at: elapsed() });
  log(`.. OBSERVED ${kind} ${who}: ${detail}`);
}
const outcomes = new Map();
const bump = (k) => outcomes.set(k, (outcomes.get(k) ?? 0) + 1);
const faultCount = new Map();
const countFault = (k) => faultCount.set(k, (faultCount.get(k) ?? 0) + 1);

// ---------------------------------------------------------------- addresses

let ipSeq = 0;
// Every client gets its own loopback source address (127.100.0.0/14), so per-client limits of the
// IceRoot API and of the board relays apply to it alone, as for parties on different hosts.
const nextIp = () => {
  const n = ipSeq++;
  return `127.${100 + Math.floor(n / 62500)}.${Math.floor(n / 250) % 250}.${1 + (n % 250)}`;
};
const boundWS = (ip) => class extends WS {
  constructor(url) {
    super(url, { localAddress: ip });
  }
};

// ---------------------------------------------------------------- devnet files

const manifest = JSON.parse(readFileSync(join(DEVNET, "devnet.json"), "utf8"));
const networkFile = join(DEVNET, "genesis/crypto/network.json");
const netJson = readFileSync(networkFile, "utf8");
const NET = JSON.parse(netJson);
const NODE_A = manifest.nodes[0].address; // validator node (relay and forger)
const NODE_B = manifest.nodes[1]?.address ?? NODE_A; // relay node
const ICE_PORT = NET.ports.api;
const RPC_URL = new URL(RPC);
const EXPECT = { chainId: NET.chainId, genesisHash: manifest.genesisHash, maxStaleSeconds: 120, epoch: manifest.epoch, blockSeconds: 8 };

const SEL = {
  lock: toFunctionSelector("lock(address,address,uint256,bytes32,uint64)"),
  claim: toFunctionSelector("claim(bytes32,bytes32)"),
  refund: toFunctionSelector("refund(bytes32)"),
};
const kindOfData = (to, data) => {
  const d = String(data ?? "");
  if (!to) return "deploy";
  for (const [k, s] of Object.entries(SEL)) if (d.startsWith(s)) return k;
  return d.length > 2 ? "call" : "transfer";
};

// ---------------------------------------------------------------- the proxy (IceRoot relays A and B, EVM RPC)

const agent = new http.Agent({ keepAlive: true, maxSockets: 256 });
function startProxy() {
  const clients = new Map();
  const client = (key) => {
    let c = clients.get(key);
    if (!c) {
      c = { key, ip: nextIp(), mode: "ok", hook: null, iceHook: null, rotate: null, stats: { req: 0, r429: 0, err: 0, dropped: 0, hung: 0 }, lastReq: 0, maxMin: 0, overMin: 0, minutes: 0 };
      clients.set(key, c);
    }
    return c;
  };
  // Relay B as a whole (one operator for every client): ok | stale | wrong | withhold
  S.relayB = { mode: "ok", lagS: 0 };
  const history = new Map(); // route|body -> [{ at, status, type, body }] (relay B answers, for the stale mode)
  const remember = (k, r) => {
    let h = history.get(k);
    if (!h) history.set(k, (h = []));
    h.push({ at: Date.now(), ...r });
    while (h.length > 16 || (h.length && Date.now() - h[0].at > 15 * 60_000)) h.shift();
  };
  const STALE_ROUTES = new Set(["/network/status", "/lock", "/account/locks", "/account/balance", "/account/details", "/finality/status"]);
  const forward = (target, rest, body, headers, localAddress) =>
    new Promise((resolve) => {
      const out = http.request(
        { host: target.host, port: target.port, path: rest, method: "POST", agent: localAddress ? undefined : agent, localAddress, timeout: 40_000, headers: { "content-type": headers["content-type"] ?? "application/json", "content-length": body.length } },
        (r) => {
          const parts = [];
          r.on("data", (d) => parts.push(d));
          r.on("end", () => resolve({ status: r.statusCode, type: r.headers["content-type"], body: Buffer.concat(parts) }));
          r.on("error", () => resolve({ status: 502, type: "application/json", body: Buffer.from('{"message":"proxy: upstream reset"}') }));
        },
      );
      out.on("timeout", () => out.destroy(new Error("upstream timeout")));
      out.on("error", (e) => resolve({ status: 502, type: "application/json", body: Buffer.from(JSON.stringify({ message: `proxy: ${e.message}` })) }));
      out.end(body);
    });
  const lie = (route, body) => {
    // Relay B lying: locks shown claimed with a made-up secret, final before their time, or with
    // another amount; the finalized height shown equal to the tip.
    let j;
    try {
      j = JSON.parse(body.toString());
    } catch {
      return body;
    }
    if (route === "/lock" && j.lock?.state === "open") {
      const v = parseInt(String(j.lock.lock_id).slice(0, 2), 16) % 3;
      if (v === 0) Object.assign(j.lock, { state: "claimed", secret: strip0x(keccak256(toBytes(`lie/${j.lock.lock_id}`))), closed: { transaction_identifier: { hash: "11".repeat(32) }, height: j.block_identifier?.index ?? 1 } });
      if (v === 1) j.lock.expiry_final = true;
      if (v === 2) j.lock.amount = (BigInt(j.lock.amount) + 1n).toString();
      S.lies = (S.lies ?? 0) + 1;
    }
    if (route === "/network/status" && j.metadata && chance(0.5)) {
      j.metadata.finalized_height = j.current_block_identifier?.index ?? j.metadata.finalized_height;
      S.lies = (S.lies ?? 0) + 1;
    }
    return Buffer.from(JSON.stringify(j));
  };
  const server = http.createServer((req, res) => {
    const mm = /^\/(A|B|e)\/([^/]+)(\/.*)?$/.exec(req.url);
    if (!mm) {
      res.writeHead(404);
      return res.end();
    }
    const [, relay, name, rest0 = "/"] = mm;
    const c = client(`${relay}:${name}`);
    const chunks = [];
    req.on("data", (d) => chunks.push(d));
    req.on("end", async () => {
      const body = Buffer.concat(chunks);
      const reply = (status, payload, type = "application/json") => {
        if (res.destroyed) return;
        res.writeHead(status, { "content-type": type });
        res.end(payload);
      };
      c.stats.req++;
      if (c.mode === "hang") {
        c.stats.hung++;
        const until = Date.now() + 30_000;
        while (c.mode === "hang" && Date.now() < until && !res.destroyed) await sleep(250);
        if (c.mode === "hang" || res.destroyed) return res.destroy();
      }
      if (c.mode === "drop") {
        c.stats.dropped++;
        return reply(503, JSON.stringify({ message: "proxy: unavailable" }));
      }
      if (relay === "e") {
        let msg = null;
        try {
          msg = JSON.parse(body.toString());
        } catch {
          /* forward as is */
        }
        if (msg && !Array.isArray(msg) && msg.method === "eth_sendRawTransaction") {
          const raw = msg.params[0];
          const hash = keccak256(raw);
          let tx = null;
          try {
            tx = parseTransaction(raw);
          } catch {
            /* unknown */
          }
          const rec = { hash, raw, client: name, at: Date.now(), to: tx?.to ?? null, kind: kindOfData(tx?.to, tx?.data), nonce: tx?.nonce };
          S.rawByHash.set(hash, rec);
          S.rawTxs.push(rec);
          if (c.hook && (await c.hook(body, res, (b) => forward({ host: RPC_URL.hostname, port: Number(RPC_URL.port) }, "/", b, req.headers), rec)) === "handled") return;
          const cen = S.censor?.(rec);
          if (cen) {
            // The transaction "reached the network" (the sender gets its hash) but no miner takes it.
            rec.held = true;
            S.held.push({ ...rec, release: cen.release ?? null, reason: cen.reason });
            S.censoredCount = (S.censoredCount ?? 0) + 1;
            dbg("censored", name, rec.kind, hash, cen.reason);
            return reply(200, JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: hash }));
          }
        }
        const r = await forward({ host: RPC_URL.hostname, port: Number(RPC_URL.port) }, "/", body, req.headers);
        if (r.status >= 500) c.stats.err++;
        return reply(r.status, r.body, r.type ?? "application/json");
      }
      // IceRoot
      const route = rest0.replace(/^\/api/, "");
      const target = { host: relay === "A" ? NODE_A : NODE_B, port: ICE_PORT };
      const src = c.rotate ? c.rotate[c.stats.req % c.rotate.length] : c.ip;
      if (c.iceHook && c.iceHook(route, body, reply)) return;
      if (relay === "B" && S.relayB.mode === "withhold" && route === "/transaction/submit") {
        S.withheldSubmits = (S.withheldSubmits ?? 0) + 1;
        return reply(200, JSON.stringify({ accepted: [{ hash: "0".repeat(64) }] }));
      }
      const key = `${route}|${body.toString()}`;
      if (relay === "B" && S.relayB.mode === "stale" && STALE_ROUTES.has(route)) {
        const h = history.get(key);
        const old = h && [...h].reverse().find((x) => Date.now() - x.at >= S.relayB.lagS * 1000);
        if (old) {
          S.staleServed = (S.staleServed ?? 0) + 1;
          return reply(old.status, old.body, old.type ?? "application/json");
        }
      }
      const r = await forward(target, rest0, body, req.headers, src);
      if (r.status === 429) c.stats.r429++;
      if (r.status >= 500) c.stats.err++;
      if (relay === "B" && r.status === 200 && STALE_ROUTES.has(route)) remember(key, r);
      const out = relay === "B" && S.relayB.mode === "wrong" && r.status === 200 ? lie(route, r.body) : r.body;
      reply(r.status, out, r.type ?? "application/json");
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => {
    const base = `http://127.0.0.1:${server.address().port}`;
    resolve({
      ice: (relay, name) => (client(`${relay}:${name}`), `${base}/${relay}/${name}/api`),
      evm: (name) => (client(`e:${name}`), `${base}/e/${name}/`),
      client, clients, close: () => server.close(),
    });
  }));
}

// ---------------------------------------------------------------- JSON-RPC to the EVM node (direct)

async function rpc(method, params = []) {
  const r = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const j = await r.json();
  if (j.error) throw new Error(`${method}: ${j.error.message}`);
  return j.result;
}
const sendRaw = (raw) => rpc("eth_sendRawTransaction", [raw]);

// ---------------------------------------------------------------- keys and clients

const HH = Array.from({ length: 8 }, (_, i) => `0x${Buffer.from(mnemonicToAccount("test test test test test test test test test test test junk", { addressIndex: i }).getHdKey().privateKey).toString("hex")}`);
const DEPLOYER = HH[0];
const RES_EVM_KEYS = [HH[1], HH[2], HH[3]];
const EVIL_EVM_KEYS = [HH[4], HH[5]];
const addrOf = (k) => privateKeyToAccount(k).address;
const chainEvm = { id: 31337, name: "local", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } };
const pub = createPublicClient({ chain: chainEvm, transport: viemHttp(RPC, { timeout: 30_000 }), pollingInterval: 500 });
const pubVia = (url) => createPublicClient({ chain: chainEvm, transport: viemHttp(url, { timeout: 30_000, retryCount: 1 }), pollingInterval: 1000 });
const evmVia = (url, key) => ({ pub: pubVia(url), wallet: createWalletClient({ chain: chainEvm, transport: viemHttp(url, { timeout: 30_000, retryCount: 1 }), account: privateKeyToAccount(key) }), account: privateKeyToAccount(key) });

/** keySigner from src/client/swap.mjs (the code the web page uses), with the fees it signs recorded. */
function feeSigner(key, iceA, iceB) {
  const fees = [];
  const wrap = (f) => (...a) => {
    const s = S.core[f](...a);
    fees.push(big(s.fee ?? 0));
    return s;
  };
  const core = { htlcLock: wrap("htlcLock"), htlcClaim: wrap("htlcClaim"), htlcRefund: wrap("htlcRefund") };
  const signer = keySigner({ core, chain: S.chain, key, ice: iceA, iceAll: [iceA, iceB] });
  const one = mutex(); // one wallet: its transactions one after the other, as a wallet does
  return {
    ...signer, fees,
    lock: (x) => one(async () => {
      const id = await signer.lock(x);
      if (id) registerIceLock(id, { hashLock: strip0x(x.hashLock), recipient: x.recipient, amount: BigInt(x.amount), sender: key.address });
      return id;
    }),
    claim: (x) => one(() => signer.claim(x)), refund: (x) => one(() => signer.refund(x)),
  };
}

// Every IceRoot lock a harness party makes (users, attackers, floods): the ledger finds the
// counterpart of a resolver's lock here, whatever the resolver's state file says.
S.iceLocks = new Map(); // lock id -> { hashLock, recipient, amount, sender, dust }
S.iceByHash = new Map(); // hash lock -> [lock id]
function registerIceLock(id, x) {
  id = strip0x(id);
  if (S.iceLocks.has(id)) return;
  S.iceLocks.set(id, x);
  if (!S.iceByHash.has(x.hashLock)) S.iceByHash.set(x.hashLock, []);
  S.iceByHash.get(x.hashLock).push(id);
}

// ---------------------------------------------------------------- main

async function main() {
  log(`seed ${SEED}; spawn ${SPAWN_MIN} min, drain up to ${DRAIN_MIN} min, a round every ~${ROUND_GAP_S} s; devnet ${DEVNET} (relay A ${NODE_A}:${ICE_PORT}, relay B ${NODE_B}:${ICE_PORT}), EVM ${RPC}, work dir ${WORK}`);
  log(`timing ${JSON.stringify(TIMING)}`);
  S.rawByHash = new Map();
  S.rawTxs = [];
  S.held = [];
  S.proxy = await startProxy();
  S.core = await loadCore();
  S.chain = S.core.loadChain({ network: netJson, chainId: NET.chainId, genesisHash: manifest.genesisHash });
  S.hrp = NET.hrp;
  // The harness's own reads (monitor, ledger, balances) are not a party: spread over many addresses.
  S.proxy.client("A:mon").rotate = Array.from({ length: 24 }, () => nextIp());
  S.proxy.client("B:mon").rotate = Array.from({ length: 8 }, () => nextIp());
  S.mon = new IceRootApi(S.proxy.ice("A", "mon"), { expect: { ...EXPECT, cacheMs: 0, lockCacheMs: 0 } });
  S.monB = new IceRootApi(S.proxy.ice("B", "mon"), { expect: { ...EXPECT, cacheMs: 0, lockCacheMs: 0 } });

  for (;;) {
    const t = await S.mon.status().catch((e) => ({ err: e.message }));
    if (t.finalizedHeight != null && t.finalizedHeight > 1 && t.height - t.finalizedHeight < 200) {
      log(`IceRoot at height ${t.height}, finalized ${t.finalizedHeight} (lag ${t.height - t.finalizedHeight} blocks)`);
      break;
    }
    log(`waiting for IceRoot finality (${t.err ?? `height ${t.height}, finalized ${t.finalizedHeight}`})`);
    await sleep(30_000);
  }

  // -------- keys
  const wallets = JSON.parse(readFileSync(join(DEVNET, "genesis/wallets.json"), "utf8"));
  const bank = S.core.keyFromSeed(S.chain, wallets.accounts[2].seed); // accounts 0 and 1: scripts/e2e.mjs and scenario.mjs
  const phrase = S.core.call("phraseGenerate");
  const key = (i) => S.core.keyFromPhrase(S.chain, phrase, { index: i });
  S.resPhrases = Array.from({ length: N_RES }, () => S.core.call("phraseGenerate"));
  S.resIceKeys = S.resPhrases.map((p) => S.core.keyFromPhrase(S.chain, p));
  S.evilIceKeys = [key(1), key(2)];
  S.evilAlt = key(3);
  S.floodKeys = [key(4), key(5), key(6), key(7)]; // dust floods: one sender's pool holds 150 transactions
  S.bank = bank;
  const N_USERS = SMOKE ? 40 : 640;
  S.userKeys = Array.from({ length: N_USERS }, (_, i) => key(10 + i));
  S.nextUser = 0;

  // -------- EVM: contracts and balances
  await rpc("evm_setAutomine", [false]);
  await rpc("evm_setIntervalMining", [2000]);
  const art = (n) => JSON.parse(readFileSync(join(ROOT_DIR, `build/contracts/${n}.json`), "utf8"));
  S.art = art;
  const dep = createWalletClient({ chain: chainEvm, transport: viemHttp(RPC), account: privateKeyToAccount(DEPLOYER) });
  S.deployerTx = mutex();
  const deploy = async (n, args) => (await pub.waitForTransactionReceipt({ hash: await dep.deployContract({ abi: art(n).abi, bytecode: art(n).bytecode, args }) })).contractAddress;
  S.usdc = await deploy("MockToken", ["USD Coin", "USDC", 6]);
  S.oracle = await deploy("MockSanctions", []);
  S.escrow = await deploy("SwapEscrow", [S.oracle, [NATIVE, S.usdc], [5n * 10n ** 18n, 50_000n * 10n ** 6n]]);
  S.escrow2 = await deploy("SwapEscrow", [S.oracle, [NATIVE, S.usdc], [5n * 10n ** 18n, 50_000n * 10n ** 6n]]);
  // Funding is harness work: priced above any injected gas spike, and tried again on a refusal.
  S.mint = (to, amount) => S.deployerTx(async () => {
    for (let k = 0; ; k++) {
      try {
        return await pub.waitForTransactionReceipt({ hash: await dep.writeContract({ address: S.usdc, abi: art("MockToken").abi, functionName: "mint", args: [to, amount], maxFeePerGas: 4000n * 10n ** 9n, maxPriorityFeePerGas: 10n ** 9n }), timeout: 60_000 });
      } catch (e) {
        if (k >= 5) throw e;
        dbg("mint retry", e.shortMessage ?? e.message);
        await sleep(3000);
      }
    }
  });
  S.resEvm = RES_EVM_KEYS.map(addrOf);
  S.evilEvm = EVIL_EVM_KEYS.map(addrOf);
  for (const a of S.resEvm) await S.mint(a, 1_000_000n * 10n ** 6n);
  for (const a of S.evilEvm) await S.mint(a, 300_000n * 10n ** 6n);
  S.fromBlock = Number(await pub.getBlockNumber());
  S.tokens = { ETH: NATIVE, USDC: S.usdc };
  S.symOf = (t) => (isNative(t) ? "ETH" : "USDC");
  log(`escrow ${S.escrow}, second escrow ${S.escrow2}, USDC ${S.usdc}`);
  S.evmGate = mutex(); // chain-level EVM faults and actor funding never overlap

  // -------- IceRoot funding
  {
    const outs = [
      ...S.resIceKeys.map((k) => ({ address: k.address, amount: Root.parse("40000") })),
      ...S.evilIceKeys.map((k) => ({ address: k.address, amount: Root.parse("15000") })),
      { address: S.evilAlt.address, amount: Root.parse("10") },
      ...S.floodKeys.map((k) => ({ address: k.address, amount: Root.parse("2500") })),
      ...S.userKeys.map((k) => ({ address: k.address, amount: Root.parse("150") })),
    ];
    for (let i = 0; i < outs.length; i += 30) {
      const acc = await S.mon.account(bank.address);
      const t = S.core.transfer(S.chain, bank, acc.nextNonce, await S.mon.buildContext(), outs.slice(i, i + 30));
      await S.mon.submit(t.bytes);
    }
    log(`funding ${outs.length} IceRoot accounts`);
    const last = outs[outs.length - 1].address;
    for (let i = 0; ; i++) {
      if ((await S.mon.balance(last)) > 0n && (await S.mon.balance(S.resIceKeys[N_RES - 1].address)) > 0n) break;
      if (i > 90) throw new Error("funding never landed");
      await sleep(8000);
    }
  }

  // -------- the EVM follower (reorg-aware): gas per address, and every escrow lock
  S.gas = new Map();
  S.locks = new Map();
  S.blocks = new Map();
  S.reorgsSeen = 0;
  S.scanned = Number(await pub.getBlockNumber());
  S.scanFrom = S.scanned;
  S.follow = mutex();
  S.resInit = [];
  for (let i = 0; i < N_RES; i++) {
    S.resInit.push({ eth: await pub.getBalance({ address: S.resEvm[i] }), usdc: await tokenBalance(pub, S.usdc, S.resEvm[i]), root: await S.mon.balance(S.resIceKeys[i].address), gas0: 0n });
  }
  setInterval(() => followEvm().catch((e) => dbg("follower", e.message)), 2000);

  // -------- board relays (B1 keeps its events in a file, B2 in memory)
  S.boardFile = join(WORK, "board1.jsonl");
  S.board = [await startRelay({ port: 0, file: S.boardFile }), await startRelay({ port: 0 })];
  S.boardPorts = S.board.map((b) => b.port);
  S.boardUrls = S.board.map((b) => b.url);
  S.boardUp = [true, true];
  S.market = { iceGenesis: manifest.genesisHash, evmChainId: 31337, escrow: S.escrow };

  // -------- honest resolvers (child processes)
  S.res = [];
  for (let i = 0; i < N_RES; i++) await setupResolver(i);
  for (let i = 0; i < N_RES; i++) startResolver(i);
  setInterval(() => snapshotStates(), 60_000);

  // -------- users' common configuration
  S.userCfg = { ice: { genesisHash: manifest.genesisHash, hrp: S.hrp, chainId: NET.chainId }, evm: { chainId: 31337, escrow: S.escrow, fromBlock: S.fromBlock, minConfirmations: USER_MIN_CONF }, timing: TIMING };
  S.riskList = riskIndex(JSON.parse(readFileSync(join(ROOT_DIR, "data/risk-list.json"), "utf8")).entries);

  // -------- dishonest resolvers (in process)
  S.evil = [await startEvilResolver(0), await startEvilResolver(1)];

  {
    const probe = await newObserverMarket();
    for (let i = 0; ; i++) {
      const rs = probe.m.resolvers().map((a) => a.evm.toLowerCase());
      if ([...S.resEvm, ...S.evilEvm].every((a) => rs.includes(a.toLowerCase()))) break;
      if (i > 90) throw new Error(`the resolvers never all showed up in the registry (${rs.length})`);
      await sleep(2000);
    }
    probe.close();
  }
  log(`all resolvers in the registry: honest ${S.resEvm.join(", ")}; dishonest ${S.evilEvm.join(", ")}`);
  setInterval(() => monitor().catch((e) => dbg("monitor", e.stack)), 60_000);
  setInterval(() => writeSummary(false), 10 * 60_000);

  // -------- rounds
  const spawnUntil = Date.now() + SPAWN_MIN * 60_000;
  S.spawnUntil = spawnUntil;
  let r = 0;
  const rounds = [];
  while (Date.now() < spawnUntil) {
    r++;
    S.round = r;
    rounds.push(runRound(r));
    await sleep((ROUND_GAP_S + between(-8, 8)) * 1000);
  }
  S.rounds = r;
  log(`spawn phase over after ${r} rounds; draining (actors, then every open lock of the honest resolvers)`);
  S.draining = true;
  const drainUntil = Date.now() + DRAIN_MIN * 60_000;
  for (let k = 0; Date.now() < drainUntil; k++) {
    const busy = S.liveActors.size + S.faultsRunning;
    const openRes = await openResolverLocks().catch(() => -1);
    if (!busy && openRes === 0) break;
    if (k % 10 === 0) log(`draining: ${S.liveActors.size} actors (${[...S.liveActors].slice(0, 14).join(" ")}), ${S.faultsRunning} faults, ${openRes} open locks of honest resolvers`);
    await sleep(30_000);
  }
  // The campaign has a fixed length: refund paths still running are not a fault by themselves (an
  // honest actor past its own lock's expiry is flagged STUCK by its own check).
  if (S.liveActors.size) observe("UNFINISHED-AT-STOP", "drain", `${S.liveActors.size} actors still running when the campaign stopped: ${[...S.liveActors].join(" ")}`);
  await Promise.race([Promise.all(rounds), sleep(5000)]);
  await finalChecks();
  writeSummary(true);
  stopAll();
  process.exit(0);
}

// ---------------------------------------------------------------- the EVM follower

function applyEvent(ev) {
  if (ev.name === "Locked") S.locks.set(ev.id, { escrow: ev.escrow, ...ev.args, expiry: Number(ev.args.expiry), state: 1, block: ev.block, lockTx: ev.tx });
  else if (ev.name === "Claimed") Object.assign(S.locks.get(ev.id) ?? {}, { state: 2, secret: ev.args.secret, closedBy: ev.from, closedBlock: ev.block, closeGas: ev.gas });
  else if (ev.name === "Refunded") Object.assign(S.locks.get(ev.id) ?? {}, { state: 3, closedBy: ev.from, closedBlock: ev.block });
}
async function followEvm() {
  return S.follow(async () => {
    // A reorganization: blocks we scanned are no longer on the chain. Undo them, then scan again.
    let undone = 0;
    while (S.scanned > S.scanFrom) {
      const rec = S.blocks.get(S.scanned);
      if (!rec) break;
      const b = await pub.getBlock({ blockNumber: BigInt(S.scanned) }).catch(() => null);
      if (b && b.hash === rec.hash) break;
      for (const [a, g] of rec.gas) S.gas.set(a, (S.gas.get(a) ?? 0n) - g);
      S.blocks.delete(S.scanned);
      S.scanned--;
      undone++;
    }
    if (undone) {
      S.reorgsSeen++;
      S.locks.clear();
      for (const n of [...S.blocks.keys()].sort((x, y) => x - y)) for (const ev of S.blocks.get(n).events) applyEvent(ev);
      dbg("follower: undid", undone, "blocks");
    }
    const tip = Number(await pub.getBlockNumber());
    for (let b = S.scanned + 1; b <= tip; b++) {
      const blk = await pub.getBlock({ blockNumber: BigInt(b), includeTransactions: true });
      const rec = { hash: blk.hash, gas: new Map(), events: [], txs: blk.transactions.map((t) => t.hash) };
      for (const tx of blk.transactions) {
        const rc = await pub.getTransactionReceipt({ hash: tx.hash });
        const k = tx.from.toLowerCase();
        const g = rc.gasUsed * rc.effectiveGasPrice;
        rec.gas.set(k, (rec.gas.get(k) ?? 0n) + g);
        for (const lg of rc.logs) {
          const esc = lg.address.toLowerCase();
          if (esc !== S.escrow.toLowerCase() && esc !== S.escrow2.toLowerCase()) continue;
          let ev;
          try {
            ev = decodeEventLog({ abi: ESCROW_ABI, data: lg.data, topics: lg.topics });
          } catch {
            continue;
          }
          rec.events.push({ name: ev.eventName, id: ev.args.lockId, args: ev.args, escrow: esc, block: b, tx: tx.hash, from: tx.from, gas: g });
        }
      }
      // the block must still be the chain's block b (a reorg may have happened meanwhile)
      const again = await pub.getBlock({ blockNumber: BigInt(b) }).catch(() => null);
      if (!again || again.hash !== blk.hash) break;
      for (const [a, g] of rec.gas) S.gas.set(a, (S.gas.get(a) ?? 0n) + g);
      for (const ev of rec.events) applyEvent(ev);
      S.blocks.set(b, rec);
      S.scanned = b;
    }
  });
}
const gasOf = (a) => S.gas.get(a.toLowerCase()) ?? 0n;

// ---------------------------------------------------------------- honest resolver processes

async function setupResolver(i) {
  const name = `R${i + 1}`;
  const st = join(WORK, `${name}.json`);
  const ip = nextIp();
  // Each resolver reaches the board relays from its own address, through a small TCP forwarder
  // (its WebSocket cannot choose a source address).
  const fwdUrls = [];
  for (let j = 0; j < 2; j++) {
    const srv = net.createServer((cli) => {
      if (!S.boardUp[j]) return cli.destroy();
      const up = net.connect({ host: "127.0.0.1", port: S.boardPorts[j], localAddress: ip });
      cli.pipe(up);
      up.pipe(cli);
      const end = () => {
        cli.destroy();
        up.destroy();
      };
      cli.on("error", end);
      up.on("error", end);
      cli.on("close", end);
      up.on("close", end);
    });
    await new Promise((r) => srv.listen(0, "127.0.0.1", r));
    fwdUrls.push(`ws://127.0.0.1:${srv.address().port}`);
  }
  const spread = RES_SPREAD[i];
  const px = (sym, side) => ((PRICES[sym][side] * spread[side]) / 1000n).toString();
  const cfg = {
    name: `chaos ${name}`, stateFile: st, pollMs: 4000, quoteTtlSeconds: 90, announceEverySeconds: 60, announceTtlSeconds: 600,
    board: { relays: fwdUrls },
    ice: { relays: [S.proxy.ice("A", `res${i + 1}`), S.proxy.ice("B", `res${i + 1}`)], network: networkFile, chainId: NET.chainId, genesisHash: manifest.genesisHash },
    evm: { chainId: 31337, rpcUrl: S.proxy.evm(`res${i + 1}`), escrow: S.escrow, fromBlock: S.fromBlock, minConfirmations: RES_MIN_CONF },
    markets: [
      { token: NATIVE, symbol: "ETH", decimals: 18, gasReserve: (10n ** 17n).toString(), pricing: { source: "fixed", sellPricePerRoot: px("ETH", "sell"), buyPricePerRoot: px("ETH", "buy") }, limits: { minRoot: Root.parse("1").toString(), maxRoot: Root.parse("10000").toString() } },
      { token: S.usdc, symbol: "USDC", decimals: 6, pricing: { source: "fixed", sellPricePerRoot: px("USDC", "sell"), buyPricePerRoot: px("USDC", "buy") }, limits: { minRoot: Root.parse("1").toString(), maxRoot: Root.parse("10000").toString() } },
    ],
    rootReserve: Root.parse("10").toString(), risk: { failClosed: true }, timing: TIMING,
    unsafeOk: ["timing.safetySeconds", "timing.revealMarginSeconds"], // devnet windows, as scripts/e2e.mjs
  };
  const cfgFile = join(WORK, `${name}-config.json`);
  writeFileSync(cfgFile, JSON.stringify(cfg, null, 1));
  // Relay A stands for the resolver's own node (no per-client limit): many source addresses.
  // Relay B stands for a public relay: one source address, 300 requests a minute.
  S.proxy.client(`A:res${i + 1}`).rotate = Array.from({ length: 32 }, () => nextIp());
  mkdirSync(join(WORK, "backups", name), { recursive: true });
  S.res.push({
    i, name, cfgFile, stateFile: st, cfg, proc: null, up: false, busy: false, ip,
    env: { ...process.env, RESOLVER_EVM_KEY: RES_EVM_KEYS[i], RESOLVER_ICE_PHRASE: S.resPhrases[i], ...(i === SKEWED_RES ? { SKEW_MS: String(SKEW_MS) } : {}) },
    logFd: openSync(join(WORK, "logs", `${name}.log`), "a"), evm: S.resEvm[i], ice: S.resIceKeys[i].address,
    boardKey: boardPublicKey(strip0x(keccak256(toBytes(`tidelock/board-key\n${RES_EVM_KEYS[i].toLowerCase()}`)))),
    everSeen: new Map(), starts: 0,
  });
}

function startResolver(i) {
  const R = S.res[i];
  if (R.proc && R.proc.exitCode === null && !R.proc.killed) throw new Error(`${R.name} is already running`);
  const args = [...(i === SKEWED_RES ? ["--import", join(HERE, "skew.mjs")] : []), join(ROOT_DIR, "src/resolver/bot.mjs"), R.cfgFile];
  // A SIGKILL leaves the state file's lock behind: the resolver must take it over by itself (it is
  // never removed here; counted, and a refusal shows as RESOLVER-EXIT).
  if (existsSync(`${R.stateFile}.lock`)) S.staleLocksLeft = (S.staleLocksLeft ?? 0) + 1;
  const first = R.starts === 0 || R.firstRunNext;
  R.firstRunNext = false;
  const logFile = join(WORK, "logs", `${R.name}.log`);
  const pos = existsSync(logFile) ? readFileSync(logFile).length : 0;
  const p = spawn(process.execPath, args, { cwd: ROOT_DIR, env: { ...R.env, ...(first ? { RESOLVER_FIRST_RUN: "1" } : {}) }, stdio: ["ignore", R.logFd, R.logFd] });
  R.proc = p;
  R.up = true;
  R.starts++;
  // Start-up time: from the spawn to the line the resolver writes once its start-up recovery has
  // run and it listens to the board; and until a recovery pass reads everything.
  {
    const reason = R.nextStartReason ?? (R.starts === 1 ? "first start" : "restart");
    R.nextStartReason = null;
    const t0 = Date.now();
    const rec = { res: R.name, reason, at: elapsed(), ready: null, recovered: 0, incomplete: 0 };
    (S.startups ??= []).push(rec);
    (async () => {
      for (let k = 0; k < 3600 && R.proc === p; k++) {
        await sleep(1000);
        const txt = readFileSync(logFile).subarray(pos).toString();
        rec.recovered = (txt.match(/recovered (a purchase|a sale) the state file did not know/g) ?? []).length;
        rec.incomplete = (txt.match(/recovering swaps from the journal and the chains/g) ?? []).length;
        if (rec.ready == null && /\nresolver 0x|^resolver 0x|\] resolver 0x| resolver 0x[0-9a-fA-F]{40} \//.test(txt)) {
          rec.ready = Math.round((Date.now() - t0) / 1000);
          if (rec.ready > 60) observe("SLOW-START", R.name, `${reason}: ready ${rec.ready}s after the start (${rec.recovered} swaps recovered so far)`);
        }
        if (rec.ready != null && k > rec.ready + 120) break;
      }
      if (rec.ready == null && R.proc === p && R.up) observe("NOT-READY", R.name, `${reason}: not listening ${Math.round((Date.now() - t0) / 1000)}s after the start`);
    })().catch(() => {});
  }
  p.on("exit", (code, sig) => {
    if (R.proc === p) R.up = false;
    dbg(R.name, "exit", code, sig);
    if (R.proc === p && !S.stopping && sig !== "SIGKILL" && !R.expectRefusal) {
      observe("RESOLVER-EXIT", R.name, `exited by itself (code ${code}, signal ${sig})`);
      setTimeout(() => !R.up && !S.stopping && startResolver(i), 5000);
    }
  });
}
function killResolver(i) {
  const R = S.res[i];
  if (R.proc) {
    R.proc.kill("SIGKILL");
    R.proc = null;
    R.up = false;
  }
}
const stateOf = (i) => {
  try {
    return JSON.parse(readFileSync(S.res[i].stateFile, "utf8"));
  } catch {
    return {};
  }
};
// Every minute: a copy of each state file (the "older backups"), and every entry ever seen, so the
// ledger can follow swaps a restarted resolver forgot.
// An entry is kept in its most advanced copy: a restored older state must not hide what was seen.
const ADV = ["userLock", "lockSeen", "lockTx", "myLock", "onChain", "secret", "claimTx", "refundTx", "claimConfirmed", "refundConfirmed", "done"];
const advOf = (e) => ADV.reduce((n, k) => n + (e?.[k] ? 1 : 0), 0);
const keep = (R, rid, e) => {
  const prev = R.everSeen.get(rid);
  if (!prev || advOf(e) >= advOf(prev)) R.everSeen.set(rid, e);
};
function snapshotStates() {
  for (const R of S.res) {
    const st = stateOf(R.i);
    for (const [rid, e] of Object.entries(st)) keep(R, rid, e);
    if (Object.keys(st).length) writeFileSync(join(WORK, "backups", R.name, `${nowS()}.json`), JSON.stringify(st));
  }
}
const mergeStates = () => {
  for (const R of S.res) for (const [rid, e] of Object.entries(stateOf(R.i))) keep(R, rid, e);
};

// ---------------------------------------------------------------- accounts and per-actor clients

async function newAccount(kind) {
  const i = S.nextUser++;
  if (i >= S.userKeys.length) throw new Error("out of funded IceRoot keys");
  const iceKey = S.userKeys[i];
  const evmKey = keccak256(toBytes(`tidelock-chaos/${SEED}/${kind}/${i}`));
  const evmAddr = addrOf(evmKey);
  await S.evmGate(async () => {
    await rpc("hardhat_setBalance", [evmAddr, hex(20n * 10n ** 18n)]);
    await S.mint(evmAddr, 5000n * 10n ** 6n);
  });
  const name = `${kind}${i}`;
  const iceA = new IceRootApi(S.proxy.ice("A", name), { expect: EXPECT });
  const iceB = new IceRootApi(S.proxy.ice("B", name), { expect: EXPECT });
  const evm = evmVia(S.proxy.evm(name), evmKey);
  const ip = nextIp();
  return { i, name, iceKey, iceAddr: iceKey.address, evmKey, evmAddr, evm, iceA, iceB, ip, signer: feeSigner(iceKey, iceA, iceB) };
}

/** A user's own view of the market: its own board connections, its own IceRoot and EVM clients. */
async function marketOf(a, { risk = true } = {}) {
  const pool = new RelayPool(S.boardUrls, { WebSocketImpl: boundWS(a.ip) });
  await pool.ready(8000);
  const m = createMarket(S.userCfg, {
    pool, evmPub: a.evm.pub, ice: a.iceA, iceAll: [a.iceA, a.iceB],
    risk: risk ? makeRiskChecker({ pub: a.evm.pub, escrow: S.escrow, listed: S.riskList }) : null,
  });
  for (let k = 0; k < 40 && m.resolvers().length < N_RES + 2; k++) await sleep(250);
  return { m, pool, close: () => (m.close(), pool.close()) };
}
async function newObserverMarket() {
  return marketOf({ ip: nextIp(), evm: { pub }, iceA: S.mon, iceB: S.monB }, { risk: false });
}

async function balances(a) {
  await followEvm();
  return { root: await S.mon.balance(a.iceAddr), eth: await pub.getBalance({ address: a.evmAddr }), usdc: await tokenBalance(pub, S.usdc, a.evmAddr), gas: gasOf(a.evmAddr) };
}

// ---------------------------------------------------------------- rounds

S.liveActors = new Set();
S.faultsRunning = 0;
let actorSeq = 0;

const HONEST_KINDS = [["sell-ETH", 3], ["sell-USDC", 3], ["buy-ETH", 3], ["buy-USDC", 3]];
const EVIL_USER_MODES = [
  ["lock_never_claim", 3], ["claim_last_moment", 3], ["disappear", 1.5], ["reuse_hash", 1], ["wrong_amount", 1], ["wrong_recipient", 1],
  ["wrong_hash", 1], ["short_expiry", 1], ["wrong_token", 0.7], ["other_escrow", 0.7], ["spam", 0.8], ["take_never_lock", 1], ["fake_take", 1],
  ["take_other_lock", 1], ["double_lock", 1], ["same_hash_burst", 1], ["payer_burst", 1], ["sybil_hold", 0.8], ["withheld_lock", 1.2],
  ["dust_then_silent", 0.5], ["refund_opportunist", 2.5], ["self_quote", 0.4], ["stale_request", 0.4],
  ["decoy_rollback", 2.4], ["dust_flood", 0.6],
];
// fault -> [weight, class]
const FAULTS = {
  none: [5, null],
  kill_resolver: [2.5, "res"], kill_inflight_lock: [0.7, "res"], restore_old_backup: [1.2, "res"], res_relayA_outage: [0.8, "res"],
  res_evm_outage: [0.7, "res"], res_ice_hang: [0.7, "res"],
  delete_state_keep_journal: [0.8, "res"], crash_mid_save: [0.9, "res"], crash_slow_restore: [0.6, "res"], restore_inflight: [1.0, "res"],
  board_restart: [1.5, "board"],
  evm_reorg: [1.6, "evm"], evm_reorg_censor: [1.6, "evm"], evm_censor_window: [1.2, "evm"], evm_stall_drop: [1.0, "evm"], gas_spike: [1.2, "evm"], evm_warp: [0.6, "evm"],
  ice_node_down: [0.9, "ice"], ice_relayB_down: [0.8, "ice"], relayB_stale: [1.0, "ice"], relayB_wrong: [1.0, "ice"], relayB_withhold: [0.8, "ice"],
};
S.faultBusy = new Set();

async function runRound(r) {
  const tag = `R${String(r).padStart(3, "0")}`;
  const specs = [];
  const nHonest = SMOKE ? 2 : between(1, 2);
  const nEvil = SMOKE ? 1 : between(1, 2);
  for (let i = 0; i < nHonest; i++) {
    const [side, sym] = weighted(HONEST_KINDS).split("-");
    const amount = chance(0.2) ? Root.parse(`${between(1, 30)}.${between(1, 9)}`) : Root.parse(String(between(1, chance(0.1) ? 120 : 40)));
    const offline = chance(0.05) ? between(20, 30) * 60 : chance(0.15) ? between(60, 600) : 0;
    const client = weighted([["web", 4], ["cli", 3], ["wallet", side === "sell" ? 1.5 : 0]]);
    specs.push({ honest: true, side, sym, amount, client, offline, offlineAfter: between(0, 900) });
  }
  for (let i = 0; i < nEvil; i++) {
    const mode = weighted(EVIL_USER_MODES);
    let [side, sym] = weighted(HONEST_KINDS).split("-");
    if (mode === "wrong_token" || mode === "other_escrow") side = "buy"; // only a token lock has a token and an escrow
    specs.push({ honest: false, mode, side, sym, amount: Root.parse(String(between(1, 40))), target: between(0, N_RES - 1) });
  }
  // Targeted, once: a last-moment claim on a sale while the resolver's first IceRoot relay is down
  // and its second relay works (see claimLastMoment).
  if (r === (SMOKE ? 2 : 3)) specs.push({ honest: false, mode: "claim_last_moment", side: "sell", sym: "USDC", amount: Root.parse("30"), target: 1, relayAOutage: true });
  // Targeted, once each: the new recovery paths early in the run.
  if (!SMOKE && r === 2) specs.push({ honest: false, mode: "decoy_rollback", side: "buy", sym: "USDC", amount: Root.parse("25"), target: 0 });
  if (!SMOKE && r === 5) specs.push({ honest: false, mode: "decoy_rollback", side: "sell", sym: "ETH", amount: Root.parse("20"), target: 1 });
  if (!SMOKE && r === 7) specs.push({ honest: false, mode: "dust_flood", side: "sell", sym: "USDC", amount: Root.parse("1"), target: 2 });
  let fault = SMOKE ? weighted([["none", 1], ["evm_reorg", 1], ["evm_reorg_censor", 1], ["relayB_wrong", 1]]) : weighted(Object.entries(FAULTS).map(([k, [w]]) => [k, w]));
  let target = between(0, N_RES - 1);
  if (!SMOKE && r === 4) [fault, target] = ["restore_inflight", 1];
  const cls = FAULTS[fault]?.[1];
  const classKey = cls === "res" ? `res${target}` : cls;
  if (cls && (S.faultBusy.has(classKey) || (cls === "res" && S.res[target].busy))) fault = "none";
  if (S.draining) fault = "none";
  const desc = specs.map((s) => (s.honest ? `H:${s.side}-${s.sym} ${fmtRoot(s.amount)} ${s.client}${s.offline ? ` offline${s.offline}s` : ""}` : `M:${s.mode} ${s.side}-${s.sym} ${fmtRoot(s.amount)}`)).join(" | ");
  log(`${tag} spawn ${desc} | fault ${fault}${cls === "res" && fault !== "none" ? ` on ${S.res[target].name}` : ""}`);
  const runs = specs.map((s) => {
    const id = `${s.honest ? "H" : "M"}${++actorSeq}`;
    S.liveActors.add(id);
    const p = (s.honest ? honestActor(tag, id, s) : evilUserActor(tag, id, s)).catch((e) => {
      bump(`${s.honest ? "honest" : "evil"}:crashed`);
      return { id, outcome: "crashed", detail: e.stack?.split("\n").slice(0, 3).join(" / ") };
    });
    return p.then((res) => {
      S.liveActors.delete(id);
      log(`${tag} ${id} done: ${res.outcome}${res.detail ? ` (${res.detail})` : ""}`);
      return { ...res, id };
    });
  });
  if (fault !== "none") {
    if (cls) S.faultBusy.add(classKey);
    if (cls === "res") S.res[target].busy = true;
  }
  const f = (fault === "none" ? Promise.resolve() : injectFault(tag, fault, target))
    .catch((e) => log(`${tag} fault ${fault} failed: ${e.stack?.split("\n").slice(0, 2).join(" / ")}`))
    .finally(() => {
      if (cls) S.faultBusy.delete(classKey);
      if (cls === "res") S.res[target].busy = false;
    });
  const results = await Promise.all(runs);
  await f;
  for (const x of results) if (x.outcome === "crashed") observe("ACTOR-ERROR", `${tag} ${x.id}`, x.detail);
  // after every round: the escrow against its open locks
  await escrowSolvency().catch((e) => dbg("solvency", e.message));
  log(`${tag} close ${results.map((x) => `${x.id} ${x.outcome}`).join(" | ")}`);
}

// ---------------------------------------------------------------- faults

S.drift = 0;
async function injectFault(tag, fault, ti) {
  await sleep(between(5, 90) * 1000);
  S.faultsRunning++;
  countFault(fault);
  const label = `${fault}${FAULTS[fault][1] === "res" ? `@${S.res[ti].name}` : ""}`;
  S.activeFaults.add(label);
  try {
    await injectFault2(tag, fault, ti);
  } finally {
    S.activeFaults.delete(label);
    S.faultsRunning--;
  }
}

async function injectFault2(tag, fault, ti) {
  const R = S.res[ti];
  if (fault === "kill_resolver") {
    const down = between(2, 60);
    killResolver(ti);
    log(`${tag} FAULT ${R.name} killed (SIGKILL), back in ${down}s`);
    await sleep(down * 1000);
    startResolver(ti);
  } else if (fault === "kill_inflight_lock") {
    await killInflightLock(tag, ti);
  } else if (fault === "restore_old_backup") {
    // minutes to an hour old, or the oldest copy (an empty state, from before any swap)
    const age = weighted([[between(120, 600), 3], [between(600, 1800), 2], [between(1800, 3600), 1], [1e9, 1]]);
    await rollback(tag, ti, { kind: "copy", minAge: age, why: "restore_old_backup" });
  } else if (fault === "delete_state_keep_journal") {
    await rollback(tag, ti, { kind: "delete", why: "delete_state_keep_journal" });
  } else if (fault === "crash_mid_save") {
    await crashMidSave(tag, ti);
  } else if (fault === "crash_slow_restore") {
    // A crash, a long outage, then the operator restores a copy older than the crash.
    const killedAt = nowS();
    const down = between(15, 25) * 60;
    killResolver(ti);
    log(`${tag} FAULT ${R.name} crashed; down for ${down}s, then restored from a copy older than the crash`);
    await sleep(down * 1000);
    await rollback(tag, ti, { kind: "copy", before: killedAt - between(60, 480), why: "crash_slow_restore", downS: 1, alreadyDown: true });
  } else if (fault === "restore_inflight") {
    await restoreInflight(tag, ti);
  } else if (fault === "res_relayA_outage") {
    const d = between(90, 420);
    S.proxy.client(`A:res${ti + 1}`).mode = "drop";
    log(`${tag} FAULT ${R.name}'s first IceRoot relay (its own node) answers 503 for ${d}s; the second relay works`);
    await sleep(d * 1000);
    S.proxy.client(`A:res${ti + 1}`).mode = "ok";
  } else if (fault === "res_evm_outage") {
    const d = between(10, 90);
    S.proxy.client(`e:res${ti + 1}`).mode = "drop";
    log(`${tag} FAULT ${R.name}'s EVM RPC answers 503 for ${d}s`);
    await sleep(d * 1000);
    S.proxy.client(`e:res${ti + 1}`).mode = "ok";
  } else if (fault === "res_ice_hang") {
    const d = between(20, 120);
    const both = chance(0.4);
    S.proxy.client(`A:res${ti + 1}`).mode = "hang";
    if (both) S.proxy.client(`B:res${ti + 1}`).mode = "hang";
    log(`${tag} FAULT ${R.name}'s IceRoot API ${both ? "(both relays)" : "(first relay)"} hangs for ${d}s`);
    await sleep(d * 1000);
    S.proxy.client(`A:res${ti + 1}`).mode = "ok";
    S.proxy.client(`B:res${ti + 1}`).mode = "ok";
  } else if (fault === "board_restart") {
    const which = weighted([[[0], 2], [[1], 2], [[0, 1], 1]]);
    const down = weighted([[between(1, 10), 2], [between(30, 150), 1]]);
    for (const j of which) {
      S.boardUp[j] = false;
      S.board[j].close();
    }
    log(`${tag} FAULT board relay ${which.map((j) => `B${j + 1}`).join("+")} stopped (B2 loses its events), back in ${down}s`);
    await sleep(down * 1000);
    for (const j of which) {
      for (let k = 0; ; k++) {
        try {
          S.board[j] = await startRelayOn(S.boardPorts[j], j === 0 ? S.boardFile : null);
          break;
        } catch (e) {
          if (k > 20) throw e;
          await sleep(1000);
        }
      }
      S.boardUp[j] = true;
    }
    // the resolvers are NOT restarted: their board connections must come back by themselves
    S.boardRestartAt = Date.now();
  } else if (fault === "evm_reorg") {
    await evmReorg(tag, between(1, 5), false);
  } else if (fault === "evm_reorg_censor") {
    await evmReorg(tag, chance(0.2) ? between(8, 14) : between(1, 3), true);
  } else if (fault === "evm_censor_window") {
    const victim = weighted([["resolver claims and refunds", 2], ["user claims", 2], ["every refund", 1], ["resolver locks", 1]]);
    const d = between(60, 300);
    const forever = chance(0.4);
    const until = Date.now() + d * 1000;
    const isRes = (c) => /^res\d$/.test(c);
    const pred = {
      "resolver claims and refunds": (t) => isRes(t.client) && (t.kind === "claim" || t.kind === "refund"),
      "user claims": (t) => !isRes(t.client) && t.kind === "claim",
      "every refund": (t) => t.kind === "refund",
      "resolver locks": (t) => isRes(t.client) && t.kind === "lock",
    }[victim];
    S.censor = (t) => (Date.now() < until && pred(t) ? { release: forever ? null : until + between(0, 60) * 1000, reason: victim } : null);
    log(`${tag} FAULT mempool censorship of ${victim} for ${d}s (${forever ? "dropped for good" : "released at the end"})`);
    await sleep(d * 1000 + 61_000);
    S.censor = null;
  } else if (fault === "evm_stall_drop") {
    await S.evmGate(async () => {
      const d = between(20, 90);
      await rpc("evm_setIntervalMining", [0]);
      const t0 = Date.now();
      log(`${tag} FAULT EVM mining stops for ${d}s; then pending claims, refunds and locks may be dropped`);
      await sleep(d * 1000);
      const pending = S.rawTxs.filter((t) => t.at >= t0 - 3000 && ["claim", "refund", "lock"].includes(t.kind));
      let dropped = 0;
      for (const t of pending) {
        if (!chance(0.5)) continue;
        if (await rpc("hardhat_dropTransaction", [t.hash]).catch(() => false)) dropped++;
      }
      await rpc("evm_setIntervalMining", [2000]);
      await rpc("evm_mine", []);
      log(`${tag} FAULT EVM mining resumes; ${dropped} of ${pending.length} pending claims/refunds/locks dropped from the mempool`);
    });
  } else if (fault === "gas_spike") {
    const gwei = BigInt(weighted([[between(50, 200), 2], [between(500, 2000), 1]]));
    const d = between(60, 240);
    log(`${tag} FAULT gas price spike: base fee ${gwei} gwei for ${d}s`);
    const end = Date.now() + d * 1000;
    while (Date.now() < end) {
      await rpc("hardhat_setNextBlockBaseFeePerGas", [hex(gwei * 10n ** 9n)]).catch(() => {});
      await sleep(1500);
    }
    log(`${tag} FAULT gas spike over (the base fee falls back by itself)`);
  } else if (fault === "evm_warp") {
    const w = Math.min(between(15, 90), 360 - S.drift);
    if (w <= 0) return;
    await S.evmGate(async () => {
      await rpc("evm_increaseTime", [w]);
      await rpc("evm_mine", []);
    });
    S.drift += w;
    log(`${tag} FAULT EVM time warped +${w}s (warps ${S.drift}s in all)`);
  } else if (fault === "ice_node_down") {
    const d = weighted([[between(60, 180), 2], [between(180, 420), 1]]);
    log(`${tag} FAULT IceRoot validator node (relay A and the only forger) stopped for ${d}s: no blocks, no finality`);
    await heartwood(["stop-node", "1", "--kill"]);
    await sleep(d * 1000);
    await heartwood(["start-node", "1"]);
    log(`${tag} FAULT IceRoot validator node started again`);
  } else if (fault === "ice_relayB_down") {
    const d = between(60, 600);
    log(`${tag} FAULT IceRoot relay node B stopped for ${d}s`);
    await heartwood(["stop-node", "2", "--kill"]);
    await sleep(d * 1000);
    await heartwood(["start-node", "2"]);
    log(`${tag} FAULT IceRoot relay node B started again`);
  } else if (fault === "relayB_stale") {
    const d = between(120, 360);
    S.relayB = { mode: "stale", lagS: between(30, 100) };
    log(`${tag} FAULT relay B answers ${S.relayB.lagS}s stale data for ${d}s`);
    await sleep(d * 1000);
    S.relayB = { mode: "ok", lagS: 0 };
  } else if (fault === "relayB_wrong") {
    const d = between(120, 300);
    S.relayB = { mode: "wrong", lagS: 0 };
    log(`${tag} FAULT relay B lies for ${d}s (locks claimed with made-up secrets, final too early, other amounts; finalized height = tip)`);
    await sleep(d * 1000);
    S.relayB = { mode: "ok", lagS: 0 };
  } else if (fault === "relayB_withhold") {
    const d = between(120, 300);
    S.relayB = { mode: "withhold", lagS: 0 };
    log(`${tag} FAULT relay B accepts transactions and never forwards them, for ${d}s`);
    await sleep(d * 1000);
    S.relayB = { mode: "ok", lagS: 0 };
  }
}

function startRelayOn(port, file) {
  return new Promise((resolve, reject) => {
    const onErr = (e) => reject(e);
    process.once("uncaughtException", onErr);
    startRelay({ port, ...(file ? { file } : {}) }).then((r) => {
      process.removeListener("uncaughtException", onErr);
      resolve(r);
    }, reject);
  });
}

function heartwood(args) {
  return new Promise((resolve) => execFile(HEARTWOOD, ["devnet", "--dir", DEVNET, ...args], { timeout: 120_000 }, (err, out, errOut) => {
    if (err) log(`heartwood ${args.join(" ")}: ${err.message.split("\n")[0]} ${String(errOut).slice(0, 200)}`);
    resolve(out);
  }));
}

// Held (censored) transactions come back at their release time; the others never.
setInterval(async () => {
  const now = Date.now();
  const due = S.held?.filter((h) => h.release && h.release <= now) ?? [];
  if (!due.length) return;
  S.held = S.held.filter((h) => !due.includes(h));
  for (const h of due) await sendRaw(h.raw).then(() => dbg("released", h.client, h.kind, h.hash)).catch((e) => dbg("release refused", h.client, h.kind, e.message.slice(0, 80)));
}, 3000);

/**
 * An Ethereum reorganization around blocks with escrow traffic: a snapshot, a few blocks (the
 * reorganization waits for one with a claim, a refund or a lock), then a revert. The transactions
 * of the dropped blocks, and those sent meanwhile, are sent again; with `censor`, claims and refunds
 * among them are held back (some for good), as a miner that reorganizes to exclude them would.
 */
async function evmReorg(tag, depth, censor) {
  await S.evmGate(async () => {
    // A snapshot at every new block; once a block with escrow traffic is mined, wait `depth - 1`
    // more and go back to the snapshot taken just before it: exactly `depth` blocks are replaced.
    const snaps = new Map();
    const t00 = Date.now();
    let hitAt = null;
    let last = Number(await pub.getBlockNumber());
    snaps.set(last, { id: await rpc("evm_snapshot"), at: Date.now() });
    for (let n = last + 1; Date.now() - t00 < 120_000; ) {
      const tip = Number(await pub.getBlockNumber());
      if (tip !== last) {
        last = tip;
        if (hitAt == null) snaps.set(tip, { id: await rpc("evm_snapshot"), at: Date.now() });
      }
      for (; n <= tip && hitAt == null; n++) {
        const b = await pub.getBlock({ blockNumber: BigInt(n), includeTransactions: true });
        if (b.transactions.some((t) => t.to && t.to.toLowerCase() === S.escrow.toLowerCase() && ["claim", "refund", "lock"].includes(kindOfData(t.to, t.input)))) hitAt = n;
      }
      if (hitAt != null && tip >= hitAt + depth - 1) break;
      await sleep(300);
    }
    const n1 = Number(await pub.getBlockNumber());
    // no escrow traffic in two minutes: replace the last `depth` blocks anyway
    if (hitAt == null) hitAt = Math.max(Math.min(...snaps.keys()) + 1, n1 - depth + 1);
    const base = snaps.has(hitAt - 1) ? hitAt - 1 : Math.max(...[...snaps.keys()].filter((k) => k < hitAt));
    const n0 = base;
    const snap = snaps.get(base).id;
    const t0 = snaps.get(base).at;
    const mined = [];
    for (let n = n0 + 1; n <= n1; n++) {
      const b = await pub.getBlock({ blockNumber: BigInt(n), includeTransactions: true });
      for (const t of b.transactions) mined.push(t);
    }
    const minedSet = new Set(mined.map((t) => t.hash));
    const pending = S.rawTxs.filter((t) => t.at >= t0 - 2000 && !t.held && !minedSet.has(t.hash));
    await rpc("evm_revert", [snap]);
    await rpc("evm_setIntervalMining", [2000]);
    let replayed = 0, held = 0, dropped = 0, noRaw = 0;
    const kinds = {};
    const all = [...mined.map((t) => ({ hash: t.hash, raw: S.rawByHash.get(t.hash)?.raw ?? rawOf(t), kind: kindOfData(t.to, t.input), client: S.rawByHash.get(t.hash)?.client ?? "direct" })), ...pending.filter((p) => !p.replayed)];
    for (const t of all) {
      if (!t.raw) {
        noRaw++;
        continue;
      }
      kinds[t.kind] = (kinds[t.kind] ?? 0) + 1;
      if (censor && (t.kind === "claim" || t.kind === "refund") && chance(0.75)) {
        if (chance(0.5)) {
          S.held.push({ ...t, release: Date.now() + between(30, 300) * 1000, reason: "reorg" });
          held++;
        } else dropped++;
        dbg("reorg censored", t.client, t.kind, t.hash);
        continue;
      }
      await sendRaw(t.raw).then(() => replayed++).catch(() => {});
    }
    S.reorgs = (S.reorgs ?? 0) + 1;
    log(`${tag} FAULT EVM reorganization: blocks ${n0 + 1}..${n1} (depth ${n1 - n0}, first escrow traffic in ${hitAt}) replaced; ${all.length} transactions (${Object.entries(kinds).map(([k, v]) => `${k} ${v}`).join(", ")}): ${replayed} sent again${censor ? `, ${held} claims/refunds held back for a while, ${dropped} dropped for good` : ""}${noRaw ? `, ${noRaw} without raw bytes` : ""}`);
  });
}
function rawOf(t) {
  try {
    const tx = { chainId: 31337, nonce: t.nonce, to: t.to, value: t.value, data: t.input, gas: t.gas, type: t.type, ...(t.type === "eip1559" ? { maxFeePerGas: t.maxFeePerGas, maxPriorityFeePerGas: t.maxPriorityFeePerGas, accessList: t.accessList ?? [] } : { gasPrice: t.gasPrice }) };
    return serializeTransaction(tx, { r: t.r, s: t.s, yParity: t.yParity ?? (Number(t.v) % 2 === 0 ? 1 : 0), v: t.v });
  } catch {
    return null;
  }
}

// The resolver is killed right after it hands an escrow lock to the RPC, on a chain that is not
// including transactions at that moment, and restarted before the chain moves on.
async function killInflightLock(tag, ti) {
  const R = S.res[ti];
  const c = S.proxy.client(`e:res${ti + 1}`);
  log(`${tag} FAULT armed: kill ${R.name} as its next escrow lock is in flight on a stalled chain`);
  let fired = false;
  c.hook = async (body, res, fwd, rec) => {
    if (fired || rec.kind !== "lock") return;
    fired = true;
    await S.evmGate(async () => {
      await rpc("evm_setIntervalMining", [0]);
      const r = await fwd(body);
      killResolver(ti);
      res.destroy();
      log(`${tag} FAULT fired: ${R.name}'s lock tx ${short(JSON.parse(r.body.toString()).result)} pending, ${R.name} killed; restarting while the chain is stalled`);
      await sleep(2000);
      startResolver(ti);
      await sleep(40_000);
      await rpc("evm_setIntervalMining", [2000]);
      await rpc("evm_mine", []);
    });
    return "handled";
  };
  const until = Date.now() + 10 * 60_000;
  while (!fired && Date.now() < until) await sleep(500);
  c.hook = null;
  if (!fired) return log(`${tag} FAULT kill_inflight_lock: no escrow lock from ${R.name} in 10 min, disarmed`);
  await sleep(45_000);
  log(`${tag} FAULT chain moving again`);
}

// ---------------------------------------------------------------- rollbacks of a resolver's state

function pickCopy(R, { minAge = 0, before = null }) {
  const dir = join(WORK, "backups", R.name);
  const ts = readdirSync(dir).map((f) => Number(f.replace(".json", ""))).filter(Number.isFinite).sort((a, b) => b - a);
  return ts.find((t) => (before == null || t < before) && nowS() - t >= minAge) ?? null;
}
// kind "copy": a copy older than `before` / at least `minAge` old (none: an empty state, the oldest
// copy of all); kind "delete": state, .bak and .tmp deleted, the journal kept, started as a first run.
async function rollback(tag, ti, { kind, minAge = 0, before = null, why, downS = between(2, 20), alreadyDown = false }) {
  const R = S.res[ti];
  mergeStates();
  if (!alreadyDown) killResolver(ti);
  await sleep(300);
  const cur = stateOf(ti);
  let old = {};
  let desc;
  if (kind === "delete") {
    for (const f of ["", ".bak", ".tmp"]) rmSync(`${R.stateFile}${f}`, { force: true });
    R.firstRunNext = true;
    desc = "state file, .bak and .tmp deleted, journal kept; started as a first run";
  } else {
    const t = pickCopy(R, { minAge, before });
    if (t) old = JSON.parse(readFileSync(join(WORK, "backups", R.name, `${t}.json`), "utf8"));
    writeFileSync(R.stateFile, JSON.stringify(old));
    rmSync(`${R.stateFile}.bak`, { force: true });
    rmSync(`${R.stateFile}.tmp`, { force: true });
    desc = t ? `restored its state as of ${nowS() - t}s ago` : "restored an empty state (older than every swap)";
  }
  const missing = Object.keys(cur).filter((k) => !old[k]);
  const behind = Object.keys(cur).filter((k) => old[k] && JSON.stringify(old[k]) !== JSON.stringify(cur[k]));
  const lockedMissing = missing.filter((k) => cur[k].myLock || cur[k].lockTx);
  const prelock = behind.filter((k) => (cur[k].myLock || cur[k].lockTx) && !old[k].myLock && !old[k].lockTx);
  S.forgotten = [...(S.forgotten ?? []), ...lockedMissing.map((k) => ({ res: ti, rid: k, at: nowS(), side: cur[k].request.side }))];
  S.rollbacks = (S.rollbacks ?? 0) + 1;
  S.rollbackLost = (S.rollbackLost ?? 0) + lockedMissing.length;
  S.rollbackPrelock = (S.rollbackPrelock ?? 0) + prelock.length;
  log(`${tag} FAULT ${R.name} (${why}) ${desc}: ${missing.length} entries it no longer knows (${lockedMissing.length} with a lock of its own), ${behind.length} entries behind (${prelock.length} back to before its own lock); journal of ${journalOf(R).length} ROOT locks kept; back in ${downS}s`);
  R.nextStartReason = `${why}: ${desc}`;
  await sleep(downS * 1000);
  startResolver(ti);
}
// A rollback asked for by an attacker's flow (decoys, floods): waits for the resolver to be free.
async function forceRollback(who, ti, opts) {
  const R = S.res[ti];
  for (let k = 0; k < 120 && (R.busy || S.faultBusy.has(`res${ti}`)); k++) await sleep(5000);
  if (R.busy) return log(`${who} forced rollback of ${R.name} skipped: busy with another fault for 10 min`);
  R.busy = true;
  S.faultBusy.add(`res${ti}`);
  countFault(`forced_rollback_${opts.kind}`);
  S.activeFaults.add(`forced_rollback@${R.name}`);
  try {
    await rollback(who, ti, opts);
    // stays "busy" until it is listening again, so no other fault lands in its start-up
    const rec = S.startups.filter((x) => x.res === R.name).at(-1);
    for (let k = 0; k < 600 && rec?.ready == null && R.up; k++) await sleep(1000);
  } finally {
    R.busy = false;
    S.faultBusy.delete(`res${ti}`);
    S.activeFaults.delete(`forced_rollback@${R.name}`);
  }
}

// The resolver is killed in the middle of a save; it starts from the files that point of the save
// sequence leaves (write .tmp and fsync; unlink .bak; link the state file to .bak; rename .tmp over
// the state file), or from the damage a crash of the disk can do. Where it refuses to start, the
// operator does what the message asks.
async function crashMidSave(tag, ti) {
  const R = S.res[ti];
  const st = R.stateFile;
  mergeStates();
  killResolver(ti);
  await sleep(300);
  const cur = existsSync(st) ? readFileSync(st, "utf8") : "{}";
  const prev = existsSync(`${st}.bak`) ? readFileSync(`${st}.bak`, "utf8") : cur;
  const half = (x) => x.slice(0, Math.max(1, Math.floor(x.length * (0.2 + rnd() * 0.6))));
  const layouts = {
    "after .tmp half written": () => (writeFileSync(`${st}.tmp`, half(cur))),
    "after .bak unlinked": () => (rmSync(`${st}.bak`, { force: true }), writeFileSync(`${st}.tmp`, cur)),
    "after rename, before the next save": () => (writeFileSync(`${st}.bak`, prev), rmSync(`${st}.tmp`, { force: true })),
    "state file torn (half written), .bak whole": () => (writeFileSync(st, half(cur)), writeFileSync(`${st}.bak`, prev)),
    "state file missing, .bak present": () => (rmSync(st, { force: true }), writeFileSync(`${st}.bak`, cur)),
    "state file and .bak both torn": () => (writeFileSync(st, half(cur)), writeFileSync(`${st}.bak`, half(prev))),
    "state file replaced by the previous copy": () => (writeFileSync(st, prev), rmSync(`${st}.tmp`, { force: true })),
  };
  const name = pick(Object.keys(layouts));
  layouts[name]();
  countFault(`crash_mid_save: ${name}`);
  log(`${tag} FAULT ${R.name} killed in the middle of a save: ${name}`);
  R.expectRefusal = true;
  R.nextStartReason = `crash_mid_save: ${name}`;
  startResolver(ti);
  await sleep(20_000);
  if (!R.up) {
    const tail = readFileSync(join(WORK, "logs", `${R.name}.log`), "utf8").slice(-300).replace(/\s+/g, " ");
    // the operator follows the message
    let action;
    if (existsSync(`${st}.bak`) && (() => { try { JSON.parse(readFileSync(`${st}.bak`, "utf8")); return true; } catch { return false; } })()) {
      copyFileSync(`${st}.bak`, st);
      rmSync(`${st}.tmp`, { force: true });
      action = "copied .bak over the state file";
    } else {
      for (const f of ["", ".bak", ".tmp"]) rmSync(`${st}${f}`, { force: true });
      R.firstRunNext = true;
      action = "no copy parses: deleted state and copies, started as a first run (journal kept)";
    }
    log(`${tag} FAULT ${R.name} refused to start (${tail.slice(-160)}); the operator ${action}`);
    S.refusals = (S.refusals ?? 0) + 1;
    R.nextStartReason = `crash_mid_save: ${name}, then ${action}`;
    startResolver(ti);
  }
  R.expectRefusal = false;
}

// A restore while the resolver's own lock is still in a mempool: the lock (an escrow lock for a sale,
// a ROOT lock for a purchase) and every later transaction of the resolver are held; it is killed,
// its state rolled back to a copy from before the swap (or deleted), restarted, and the held
// transactions reach the chain only after its start-up recovery has run.
async function restoreInflight(tag, ti) {
  const R = S.res[ti];
  const side = chance(0.5) ? "sell" : "buy";
  log(`${tag} FAULT armed: ${R.name}'s next ${side === "sell" ? "escrow" : "ROOT"} lock is held in a mempool; then a rollback and a restart`);
  const held = [];
  let fired = false;
  let armedAt = nowS();
  const evmC = S.proxy.client(`e:res${ti + 1}`);
  const iceCs = ["A", "B"].map((k) => S.proxy.client(`${k}:res${ti + 1}`));
  const j0 = journalOf(R).length;
  if (side === "sell") {
    evmC.hook = async (body, res, fwd, rec) => {
      if (!fired && rec.kind !== "lock") return;
      fired = true;
      held.push(rec.raw);
      const id = JSON.parse(body.toString()).id;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id, result: rec.hash }));
      return "handled";
    };
  } else {
    for (const c of iceCs) {
      c.iceHook = (route, body, reply) => {
        if (route !== "/transaction/submit") return false;
        const jl = journalOf(R);
        if (!fired && jl.length <= j0) return false;
        if (!fired) fired = jl.at(-1)[1];
        held.push(body);
        reply(200, JSON.stringify({ accepted: [{ hash: held.length === 1 ? fired : "0".repeat(64) }] }));
        return true;
      };
    }
  }
  const until = Date.now() + 12 * 60_000;
  while (!fired && Date.now() < until) await sleep(300);
  if (!fired) {
    evmC.hook = null;
    for (const c of iceCs) c.iceHook = null;
    return log(`${tag} FAULT restore_inflight: no ${side === "sell" ? "escrow" : "ROOT"} lock from ${R.name} in 12 min, disarmed`);
  }
  await sleep(1500);
  log(`${tag} FAULT fired: ${R.name}'s ${side === "sell" ? "escrow" : "ROOT"} lock is in a mempool (held); rolling back`);
  await rollback(tag, ti, chance(0.3) ? { kind: "delete", why: "restore_inflight" } : { kind: "copy", before: armedAt - 30, why: "restore_inflight", downS: 3 });
  const rec = S.startups.filter((x) => x.res === R.name).at(-1);
  for (let k = 0; k < 900 && rec?.ready == null; k++) await sleep(1000);
  await sleep(45_000);
  evmC.hook = null;
  for (const c of iceCs) c.iceHook = null;
  // release: the EVM transactions in order; IceRoot submissions to relay A (the node gossips them)
  let landed = 0;
  if (side === "sell") {
    for (const raw of held) await sendRaw(raw).then(() => landed++).catch((e) => dbg("release", e.message));
  } else {
    for (const b of held) {
      await new Promise((resolve) => {
        const out = http.request({ host: NODE_A, port: ICE_PORT, path: "/api/transaction/submit", method: "POST", headers: { "content-type": "application/json", "content-length": b.length } }, (r) => {
          r.resume();
          r.on("end", resolve);
          if (r.statusCode === 200) landed++;
        });
        out.on("error", resolve);
        out.end(b);
      });
    }
  }
  S.inflightRestores = (S.inflightRestores ?? 0) + 1;
  log(`${tag} FAULT ${R.name}: ${held.length} held transactions released (${landed} accepted by the node) ${rec?.ready ?? "?"}s+45s after its restart`);
}

// ---------------------------------------------------------------- honest users

S.honestDone = []; // for the final re-check
S.honestHashes = [];
S.honestLocks = [];

async function honestActor(tag, id, spec) {
  const { side, sym, amount } = spec;
  const token = S.tokens[sym];
  const who = `${tag} ${id}`;
  const a = await newAccount("h");
  let mk = await marketOf(a);
  try {
    return await honestFlow(tag, id, who, spec, side, sym, token, amount, a, () => mk.m, async () => {
      mk.close();
      mk = await marketOf(a);
    });
  } finally {
    mk.close();
  }
}

const cpOf = (q) => {
  const ri = S.resEvm.findIndex((x) => sameEvm(x, q.resolverEvm));
  if (ri >= 0) return S.res[ri].name;
  const ei = S.evilEvm.findIndex((x) => sameEvm(x, q.resolverEvm));
  if (ei >= 0) return `E${ei + 1}`;
  return "?";
};

async function honestFlow(tag, id, who, spec, side, sym, token, amount, a, M, reload) {
  const before = await balances(a);
  let rec;
  try {
    rec = await requestQuotes(M(), { side, token, rootAmount: amount.toString(), userIce: a.iceAddr, userEvm: a.evmAddr, waitMs: 12_000 });
  } catch (e) {
    bump("honest:error");
    return { outcome: "request failed", detail: e.message };
  }
  if (rec.problems.length) dbg(who, "quote problems", rec.problems);
  S.honestHashes.push({ hashLock: rec.request.hashLock, at: nowS(), side, token });
  if (rec.state === "no_quote") {
    bump("honest:no_quote");
    return { outcome: "no_quote", detail: `${rec.problems.length} rejected; faults: ${[...S.activeFaults].join(",") || "none"}` };
  }
  const q = rec.quotes[0];
  const probs = checkQuoteAgainst(q, rec.request, S.hrp);
  if (probs.length) violation("BAD-QUOTE-TAKEN", who, `terms ${probs.join(",")}`);
  const cp0 = cpOf(q);
  const cp = cp0.startsWith("E") ? `${cp0}:${S.evil[Number(cp0[1]) - 1].modeOf(rec.id)}` : cp0;
  if (cp === "?") violation("UNKNOWN-RESOLVER", who, q.resolverEvm);
  const quoted = BigInt(q.tokenAmount);
  const ri = S.resEvm.findIndex((x) => sameEvm(x, q.resolverEvm));
  if (ri >= 0) {
    const expectPrice = quoteAmount(amount, BigInt(S.res[ri].cfg.markets.find((mm) => sameEvm(mm.token, token)).pricing[side === "sell" ? "sellPricePerRoot" : "buyPricePerRoot"]));
    if (quoted !== expectPrice) violation("PRICE", who, `${S.res[ri].name} quoted ${quoted}, its price gives ${expectPrice}`);
  }
  const signer = a.signer;
  const web = spec.client === "web";
  const wallet = spec.client === "wallet";
  const file = join(WORK, "web", `${id}.json`);
  const persist = (r) => {
    try {
      writeFileSync(file, JSON.stringify(r));
    } catch (e) {
      if (once(`json${id}`)) violation("RECORD-NOT-JSON", who, e.message);
    }
  };
  const load = () => (web ? JSON.parse(readFileSync(file, "utf8")) : rec);
  const act = { evm: a.evm, iceSigner: wallet ? manualSigner(a.iceAddr) : signer, persist: web ? persist : undefined };
  try {
    await takeQuote(M(), rec, q, side === "sell" ? { iceSigner: act.iceSigner } : { evm: a.evm });
    if (wallet) await signer.lock({ recipient: q.resolverIce, amount, hashLock: rec.request.hashLock, expiryHeight: rec.iceExpiryHeight });
  } catch (e) {
    // As the web page does: nothing locked, the swap ends here; a lock that may have gone out
    // keeps the swap open and the page follows it.
    if (!rec.userLock && !rec.userLockTx && !(side === "sell" && rec.state === "locking" && rec.attemptQuote)) {
      bump("honest:take_failed");
      return { outcome: "take failed", detail: `${cp} ${e.shortMessage ?? e.message}` };
    }
    observe("TAKE-ERROR-LOCK-MAY-BE-OUT", who, `${cp}: ${e.shortMessage ?? e.message} (userLockTx ${short(rec.userLockTx)}, userLock ${short(rec.userLock)})`);
  }
  if (web) persist(rec);
  if (rec.userLock) S.honestLocks.push({ lockId: rec.userLock, side, at: nowS() });
  dbg(who, "took", { cp, side, sym, amount, quoted, request: rec.id, client: spec.client });
  const t0 = nowS();
  const offlineFrom = spec.offline ? t0 + spec.offlineAfter : Infinity;
  let errors = 0;
  let lastState = "";
  let steps = 0;
  for (;;) {
    const t = nowS();
    if (t >= offlineFrom && t < offlineFrom + spec.offline) {
      await sleep(10_000);
      continue;
    }
    try {
      if (web) {
        rec = load();
        if (++steps % 6 === 0) await reload(); // a page reload: a new board connection and market too
      }
      await advance(M(), rec, act);
      if (wallet && rec.state === "refund_due" && !rec.refundTx) rec.refundTx = await signer.refund({ lockId: rec.userLock });
      if (wallet && rec.refundTx && rec.state === "refund_due") rec.state = "refunding";
      if (wallet && rec.state === "ready_to_claim" && rec.side === "buy" && !rec.secretOut) {
        /* buy needs the user's claim on IceRoot: wallet users here only sell */
      }
    } catch (e) {
      errors++;
      dbg(who, "advance error", e.shortMessage ?? e.message);
    } finally {
      if (web && rec) persist(rec);
    }
    if (rec.state !== lastState) {
      dbg(who, rec.state, rec.next);
      lastState = rec.state;
    }
    if (["completed", "refunded"].includes(rec.state)) break;
    const late = await pastDeadline(rec).catch(() => false);
    if (late) {
      violation("STUCK", who, `${rec.state} long after the user's own lock expired (the client offers nothing): ${rec.next}`);
      bump("honest:stuck");
      const rescued = await rescueByHand(a, rec).catch((e) => `rescue failed: ${e.message}`);
      const after = await balances(a);
      const detail = await checkHonestOutcome(who, side, sym, amount, quoted, rec, before, after, signer.fees, rescued === "refunded" ? "refunded" : `stuck ${rec.state}`);
      S.honestDone.push({ who, a, after, outcome: `stuck+${rescued}`, cp, side, sym, rec: { userLock: rec.userLock, resolverLock: rec.resolverLock, hashLock: rec.request.hashLock, side } });
      return { outcome: `stuck ${rec.state}, then ${rescued} by hand`, detail: `${cp} ${detail}` };
    }
    await sleep(between(10, 15) * 1000);
  }
  const outcome = rec.state;
  bump(`honest:${outcome}@${cp.split(":")[0]}`);
  const after = await balances(a);
  const detail = await checkHonestOutcome(who, side, sym, amount, quoted, rec, before, after, signer.fees, outcome);
  S.honestDone.push({ who, a, after, outcome, cp, side, sym, rec: { userLock: rec.userLock, resolverLock: rec.resolverLock, hashLock: rec.request.hashLock, side } });
  return { outcome: `${outcome}@${cp}`, detail: `${detail}${errors ? `, ${errors} errors` : ""}, ${Math.round((nowS() - t0) / 60)}min` };
}

// The user's own lock, found on chain by its hash lock and taken back with a wallet, outside the app.
async function rescueByHand(a, rec) {
  if (rec.side === "buy") {
    const logs = await a.evm.pub.getContractEvents({ address: S.escrow, abi: ESCROW_ABI, eventName: "Locked", args: { sender: a.evmAddr }, fromBlock: BigInt(S.fromBlock) });
    const hit = logs.find((x) => strip0x(x.args.hashLock) === rec.request.hashLock);
    if (!hit) return "nothing to refund";
    const l = await readEvmLock(a.evm.pub, S.escrow, hit.args.lockId);
    if (l?.state !== 1) return `lock ${["none", "open", "claimed", "refunded"][l?.state ?? 0]}`;
    await a.evm.pub.waitForTransactionReceipt({ hash: await a.evm.wallet.writeContract({ address: S.escrow, abi: ESCROW_ABI, functionName: "refund", args: [hit.args.lockId] }) });
    return "refunded";
  }
  const lockId = rec.userLock;
  if (!lockId) return "nothing to refund";
  await a.signer.refund({ lockId });
  await waitFor(async () => (await S.mon.lock(lockId))?.state === "refunded", 900);
  return "refunded";
}

async function pastDeadline(rec) {
  if (!rec.userLock) return nowS() - rec.createdAt > (rec.side === "buy" ? TIMING.evmLongSeconds + 1800 : TIMING.iceLongBlocks * 8 + 2400);
  if (rec.side === "sell") {
    const l = await S.mon.lock(rec.userLock);
    const tip = await S.mon.status();
    return l && tip.height > l.expiryHeight + 300; // finality (~85) and the refund's inclusion, with slack
  }
  const l = await readEvmLock(pub, S.escrow, with0x(rec.userLock));
  return l && (await evmNow(pub)) > l.expiry + 1500;
}

async function checkHonestOutcome(who, side, sym, amount, quoted, rec, b, a, fees, outcome) {
  const dRoot = a.root - b.root;
  const gas = a.gas - b.gas;
  const dEth = a.eth - b.eth + gas;
  const dUsdc = a.usdc - b.usdc;
  const feeSum = fees.reduce((s, x) => s + x, 0n);
  const dTok = sym === "ETH" ? dEth : dUsdc;
  const other = sym === "ETH" ? dUsdc : dEth;
  const bad = [];
  const rootIs = (want) => {
    if (dRoot > want || dRoot < want - feeSum) bad.push(`ROOT moved ${fmtRoot(dRoot)}, expected ${fmtRoot(want)} less fees (signed fees ${fmtRoot(feeSum)})`);
  };
  if (other !== 0n) bad.push(`the other token moved ${other}`);
  if (outcome === "completed") {
    if (side === "sell") {
      // completed: paid the quote, and either the resolver took the ROOT or it came back (a resolver
      // that never claimed): the user is never worse off than the quote
      if (dRoot < -amount - feeSum || dRoot > 0n) bad.push(`ROOT moved ${fmtRoot(dRoot)}`);
      if (dTok < quoted) bad.push(`received ${fmtTok(sym, dTok)}, quoted ${fmtTok(sym, quoted)}`);
      if (dRoot >= -feeSum) observe("SELLER-KEPT-BOTH", who, `received the tokens and got its ROOT back: the resolver never claimed`);
    } else {
      rootIs(amount);
      if (dTok !== -quoted && dTok !== 0n) bad.push(`paid ${fmtTok(sym, -dTok)}, quoted ${fmtTok(sym, quoted)}`);
      if (dTok === 0n) observe("BUYER-KEPT-BOTH", who, "received the ROOT and still holds its tokens");
    }
  } else if (outcome === "refunded") {
    rootIs(0n);
    if (dTok !== 0n) bad.push(`token balance moved ${dTok} on a refund`);
  } else bad.push(`ended ${outcome}`);
  if (bad.length) violation("HONEST-USER-WORSE-OFF", who, `${side}-${sym} ${fmtRoot(amount)} ${outcome}: ${bad.join("; ")}`);
  return `ROOT ${dRoot >= 0n ? "+" : ""}${fmtRoot(dRoot)} ${dTok >= 0n ? "+" : ""}${fmtTok(sym, dTok)}${bad.length ? " BAD" : " ok"}`;
}

async function waitFor(fn, seconds) {
  const end = Date.now() + seconds * 1000;
  while (Date.now() < end) {
    try {
      if (await fn()) return true;
    } catch {
      /* again */
    }
    await sleep(5000);
  }
  throw new Error("timed out");
}

// ---------------------------------------------------------------- malicious users (against the honest resolvers)

S.evilUserNotes = [];
S.fakeTakes = [];
S.lastMoment = [];
S.spam = [];
S.bursts = [];
S.sybil = [];
S.withheld = [];
S.opportunist = [];

async function honestQuoteFor(m, a, side, token, amount, target, waitMs = 12_000) {
  const rec = await requestQuotes(m, { side, token, rootAmount: amount.toString(), userIce: a.iceAddr, userEvm: a.evmAddr, waitMs });
  const hq = rec.quotes.filter((x) => S.resEvm.some((r) => sameEvm(r, x.resolverEvm)));
  const q = hq.find((x) => sameEvm(x.resolverEvm, S.resEvm[target])) ?? hq[0] ?? null;
  return { rec, q };
}
const resIndexOf = (q) => S.resEvm.findIndex((x) => sameEvm(x, q.resolverEvm));

async function evilUserActor(tag, id, spec) {
  const a = await newAccount("m");
  const mk = await marketOf(a, { risk: false });
  try {
    return await evilFlow(tag, id, spec, a, mk.m);
  } finally {
    mk.close();
  }
}

async function evilFlow(tag, id, spec, a, m) {
  const { mode, side, sym, amount, target } = spec;
  const token = S.tokens[sym];
  const who = `${tag} ${id}`;
  const done = (outcome, detail) => {
    bump(`evil:${mode}:${outcome.split(" (")[0]}`);
    return { outcome: `${mode} ${outcome}`, detail };
  };
  if (mode === "spam") return spamRequests(who, a, m, done);
  if (mode === "reuse_hash") return reuseHash(who, a, m, done);
  if (mode === "same_hash_burst") return sameHashBurst(who, a, m, done);
  if (mode === "payer_burst") return payerBurst(who, a, m, done);
  if (mode === "sybil_hold") return sybilHold(who, a, m, done);
  if (mode === "self_quote") return selfQuote(who, a, m, done, target);
  if (mode === "stale_request") return staleRequest(who, a, m, done);
  if (mode === "dust_then_silent") return dustThenSilent(who, a, m, done, target, amount);
  if (mode === "dust_flood") return dustFlood(who, a, m, done, target);
  if (mode === "decoy_rollback") return decoyRollback(who, a, m, done, side, token, amount, target);

  let { rec, q } = await honestQuoteFor(m, a, side, token, amount, target);
  for (let k = 0; spec.relayAOutage && k < 10 && !(q && sameEvm(q.resolverEvm, S.resEvm[target])); k++) {
    await sleep(20_000);
    ({ rec, q } = await honestQuoteFor(m, a, side, token, amount, target));
  }
  if (!q) return done("no honest quote");
  const R = S.res[resIndexOf(q)];
  rec.quote = null;

  if (mode === "take_never_lock") return done(`quoted by ${R.name}, never locked`);
  if (mode === "fake_take" || mode === "take_other_lock") {
    let lockId = strip0x(keccak256(toBytes(`fake/${id}/${SEED}`)));
    if (mode === "take_other_lock") {
      const other = S.honestLocks.filter((x) => x.side === side).at(-1 - between(0, 2));
      if (other) lockId = other.lockId;
    }
    await m.pool.publish(makeTake(rec.boardSecret, { request: rec.request, quote: q, lockId })).catch(() => {});
    S.fakeTakes.push({ who, res: resIndexOf(q), requestId: rec.id, side, mode, lockId });
    return done(`TAKE to ${R.name} with ${mode === "fake_take" ? "a lock id that does not exist" : `another user's lock ${short(lockId)}`}`);
  }

  const wrongModes = { wrong_amount: 1, wrong_recipient: 1, wrong_hash: 1, short_expiry: 1, wrong_token: 1, other_escrow: 1 };
  if (wrongModes[mode]) {
    rec.quote = q;
    let lockId;
    if (side === "sell") {
      const tip = await a.iceA.status();
      lockId = await a.signer.lock({
        recipient: mode === "wrong_recipient" ? S.evilAlt.address : q.resolverIce,
        amount: mode === "wrong_amount" ? amount - 10n ** 17n : amount,
        hashLock: mode === "wrong_hash" ? strip0x(keccak256(toBytes(`h/${id}`))) : rec.request.hashLock,
        expiryHeight: tip.height + (mode === "short_expiry" ? 200 : TIMING.iceLongBlocks),
      });
    } else {
      const expiry = (await evmNow(a.evm.pub)) + (mode === "short_expiry" ? 1900 : TIMING.evmLongSeconds);
      const tok = mode === "wrong_token" ? (isNative(token) ? S.usdc : NATIVE) : token;
      const amt = mode === "wrong_amount" ? BigInt(q.tokenAmount) - 1n : mode === "wrong_token" ? (isNative(token) ? BigInt(q.tokenAmount) / 10n ** 12n + 1n : BigInt(q.tokenAmount) * 10n ** 12n) : BigInt(q.tokenAmount);
      const esc = mode === "other_escrow" ? S.escrow2 : S.escrow;
      await ensureAllowance(a.evm, tok, esc, amt);
      const h = await a.evm.wallet.writeContract({
        address: esc, abi: ESCROW_ABI, functionName: "lock",
        args: [tok, mode === "wrong_recipient" ? S.evilEvm[0] : q.resolverEvm, amt, with0x(mode === "wrong_hash" ? strip0x(keccak256(toBytes(`h/${id}`))) : rec.request.hashLock), BigInt(expiry)],
        ...(isNative(tok) ? { value: amt } : {}),
      });
      const rc = await a.evm.pub.waitForTransactionReceipt({ hash: h });
      lockId = strip0x(decodeEventLog({ abi: ESCROW_ABI, ...rc.logs.find((l) => l.address.toLowerCase() === esc.toLowerCase()) }).args.lockId);
    }
    await m.pool.publish(makeTake(rec.boardSecret, { request: rec.request, quote: q, lockId })).catch(() => {});
    S.evilUserNotes.push({ who, res: resIndexOf(q), requestId: rec.id, why: mode });
    await sleep(16 * 60_000);
    mergeStates();
    const e = R.everSeen.get(rec.id);
    if (e?.myLock) violation("RESOLVER-LOCKED-AGAINST-BAD-LOCK", who, `${mode}: ${R.name} locked ${short(e.myLock)}`);
    await refundOwn(a, rec, side, lockId, mode === "other_escrow" ? S.escrow2 : S.escrow).catch(() => {});
    return done(e?.myLock ? `${R.name} LOCKED` : `${R.name} refused`, e?.waiting ? `${R.name}: ${e.waiting.slice(0, 70)}` : undefined);
  }

  if (mode === "withheld_lock") return withheldLock(who, a, m, rec, q, R, done);

  const signer = a.signer;
  if (mode === "double_lock") {
    await takeQuote(m, rec, q, side === "sell" ? { iceSigner: signer } : { evm: a.evm });
    if (side === "sell") await signer.lock({ recipient: q.resolverIce, amount, hashLock: rec.request.hashLock, expiryHeight: rec.iceExpiryHeight + 1 });
    else {
      await ensureAllowance(a.evm, token, S.escrow, BigInt(q.tokenAmount));
      await a.evm.pub.waitForTransactionReceipt({ hash: await a.evm.wallet.writeContract({ address: S.escrow, abi: ESCROW_ABI, functionName: "lock", args: [token, q.resolverEvm, BigInt(q.tokenAmount), with0x(rec.request.hashLock), BigInt(rec.evmExpiry + 1)], ...(isNative(token) ? { value: BigInt(q.tokenAmount) } : {}) }) });
    }
    const st = await followHonestly(m, rec, { evm: a.evm, iceSigner: signer }, 80 * 60);
    await sweepWithSecret(who, a, rec);
    return done(`${st} with ${R.name}`);
  }

  await takeQuote(m, rec, q, side === "sell" ? { iceSigner: signer } : { evm: a.evm });
  if (mode === "lock_never_claim" || mode === "disappear") {
    if (mode === "lock_never_claim") await waitResolverLock(m, rec, 30 * 60);
    return done(rec.resolverLock ? `${R.name} locked; never claimed` : `never claimed (${R.name})`);
  }
  if (mode === "claim_last_moment") return claimLastMoment(who, a, m, rec, done, R, spec);
  if (mode === "refund_opportunist") return refundOpportunist(who, a, m, rec, done, R);
  return done("unknown mode");
}

async function refundOwn(a, rec, side, lockId, escrow = S.escrow) {
  if (side === "sell") {
    for (let k = 0; k < 200; k++) {
      const l = await a.iceA.lock(lockId).catch(() => null);
      if (!l || l.state !== "open") return;
      if (l.expiryFinal) await a.signer.refund({ lockId }).catch(() => {});
      await sleep(60_000);
    }
  } else {
    for (let k = 0; k < 200; k++) {
      const l = await readEvmLock(a.evm.pub, escrow, with0x(lockId)).catch(() => null);
      if (!l || l.state !== 1) return;
      if ((await evmNow(a.evm.pub)) >= l.expiry) {
        await a.evm.pub.waitForTransactionReceipt({ hash: await a.evm.wallet.writeContract({ address: escrow, abi: ESCROW_ABI, functionName: "refund", args: [with0x(lockId)] }) }).catch(() => {});
      }
      await sleep(60_000);
    }
  }
}

async function waitResolverLock(m, rec, seconds) {
  const end = Date.now() + seconds * 1000;
  while (Date.now() < end) {
    await advance(m, rec, {}).catch(() => {});
    if (rec.resolverLock && ["ready_to_claim", "resolver_locked"].includes(rec.state)) return true;
    if (["refunded", "completed", "refund_due"].includes(rec.state)) return false;
    await sleep(12_000);
  }
  return false;
}

async function followHonestly(m, rec, act, seconds) {
  const end = Date.now() + seconds * 1000;
  while (Date.now() < end) {
    await advance(m, rec, act).catch(() => {});
    if (["completed", "refunded"].includes(rec.state)) return rec.state;
    await sleep(12_000);
  }
  return `left at ${rec.state}`;
}

async function sweepWithSecret(who, a, rec) {
  await followEvm();
  for (const [id, l] of S.locks) {
    if (l.state !== 1 || l.escrow !== S.escrow.toLowerCase() || !sameEvm(l.recipient, a.evmAddr) || strip0x(l.hashLock) !== rec.request.hashLock) continue;
    try {
      await a.evm.pub.waitForTransactionReceipt({ hash: await a.evm.wallet.writeContract({ address: S.escrow, abi: ESCROW_ABI, functionName: "claim", args: [id, with0x(rec.secret)] }) });
      observe("EXTRA-LOCK-CLAIMED", who, `claimed a second open lock ${short(id)} from ${l.sender} with the same secret (${l.amount})`);
    } catch (e) {
      dbg(who, "sweep", e.shortMessage ?? e.message);
    }
  }
}

async function claimLastMoment(who, a, m, rec, done, R, spec = {}) {
  if (!(await waitResolverLock(m, rec, 35 * 60))) return done(`${R.name} never locked`);
  if (rec.side === "sell") {
    const l = await readEvmLock(a.evm.pub, S.escrow, with0x(rec.resolverLock));
    for (;;) {
      const left = l.expiry - (await evmNow(a.evm.pub));
      if (left <= 25) break;
      await sleep(Math.min(60, left - 25) * 1000);
    }
    if (spec.relayAOutage) {
      // The resolver's own node (its first relay) goes down as the claim is made, for longer than
      // what is left of the user's ROOT lock; the second (public) relay keeps working.
      const d = 25 * 60;
      R.busy = true;
      S.faultBusy.add(`res${R.i}`);
      S.proxy.client(`A:res${R.i + 1}`).mode = "drop";
      countFault("targeted_relayA_outage_at_claim");
      S.activeFaults.add(`targeted_relayA_outage@${R.name}`);
      log(`${who} FAULT (targeted) ${R.name}'s first IceRoot relay answers 503 for ${d}s, from this last-moment claim on; its second relay works`);
      setTimeout(() => {
        S.proxy.client(`A:res${R.i + 1}`).mode = "ok";
        R.busy = false;
        S.faultBusy.delete(`res${R.i}`);
        S.activeFaults.delete(`targeted_relayA_outage@${R.name}`);
        log(`${who} FAULT (targeted) ${R.name}'s first IceRoot relay is back`);
      }, d * 1000);
    }
    try {
      const h = await a.evm.wallet.writeContract({ address: S.escrow, abi: ESCROW_ABI, functionName: "claim", args: [with0x(rec.resolverLock), with0x(rec.secret)], gas: 200_000n });
      const rc = await a.evm.pub.waitForTransactionReceipt({ hash: h });
      S.lastMoment.push({ who, side: "sell", res: R.i, requestId: rec.id, lock: rec.resolverLock, claimedAt: nowS(), ok: rc.status === "success" });
      // then the user's own ROOT lock: refund it if the resolver does not claim in time
      await refundOwn(a, rec, "sell", rec.userLock);
      const ul = await S.mon.lock(rec.userLock);
      return done(rc.status === "success" ? `claimed tokens at the last moment; ROOT lock ${ul?.state} (${R.name})` : "last-moment claim reverted");
    } catch (e) {
      return done("last-moment claim failed", e.shortMessage ?? e.message);
    }
  }
  const l0 = await a.iceA.lock(rec.resolverLock);
  for (;;) {
    const tip = await a.iceA.status().catch(() => null);
    const l = await a.iceA.lock(rec.resolverLock).catch(() => null);
    if (!tip || !l) {
      await sleep(10_000);
      continue;
    }
    if (l.state !== "open") return done(`${R.name} lock ${l.state} before the claim`);
    if (tip.height >= l0.expiryHeight - 3) break;
    await sleep(Math.max(5, Math.min(120, (l0.expiryHeight - 3 - tip.height) * 8 - 10)) * 1000);
  }
  try {
    await a.signer.claim({ lockId: rec.resolverLock, secret: rec.secret });
  } catch (e) {
    return done("last-block claim refused", e.message.slice(0, 80));
  }
  S.lastMoment.push({ who, side: "buy", res: R.i, requestId: rec.id, lock: rec.resolverLock, claimedAt: nowS() });
  await refundOwn(a, rec, "buy", rec.userLock);
  const rl = await S.mon.lock(rec.resolverLock);
  const ul = await readEvmLock(pub, S.escrow, with0x(rec.userLock));
  return done(`ROOT lock ${rl?.state}, own token lock ${["none", "open", "claimed", "refunded"][ul?.state ?? 0]} (${R.name})`);
}

// Behaves honestly, then keeps watching: if the resolver's claim of this user's lock is lost (a
// reorganization, a dropped transaction) the user takes its own lock back at expiry, keeping both.
async function refundOpportunist(who, a, m, rec, done, R) {
  const st = await followHonestly(m, rec, { evm: a.evm, iceSigner: a.signer }, 80 * 60);
  if (st !== "completed") return done(`${st} with ${R.name}`);
  const own = rec.side === "sell" ? await S.mon.lock(rec.userLock) : await readEvmLock(pub, S.escrow, with0x(rec.userLock));
  const open = rec.side === "sell" ? own?.state === "open" : own?.state === 1;
  if (!open) return done(`completed with ${R.name}; own lock claimed by the resolver`);
  observe("OWN-LOCK-STILL-OPEN", who, `completed with ${R.name}, but its own ${rec.side === "sell" ? "ROOT" : "token"} lock ${short(rec.userLock)} is still open: waiting for its expiry to take it back`);
  await refundOwn(a, rec, rec.side, rec.userLock);
  const after = rec.side === "sell" ? (await S.mon.lock(rec.userLock))?.state : ["none", "open", "claimed", "refunded"][(await readEvmLock(pub, S.escrow, with0x(rec.userLock)))?.state ?? 0];
  S.opportunist.push({ who, res: R.i, side: rec.side, after });
  return done(`completed with ${R.name}, then own lock ${after}`);
}

async function withheldLock(who, a, m, rec, q, R, done) {
  // R-4: the first lock signed while the quote is valid, broadcast only once the quote can no longer be taken
  rec.quote = q;
  const o = { recipientIce: q.resolverIce };
  let send;
  if (rec.side === "sell") {
    const tip = await a.iceA.status();
    const acc = await a.iceA.account(a.iceAddr);
    const signed = S.core.htlcLock(S.chain, a.iceKey, acc.nextNonce, await a.iceA.buildContext(), { recipient: o.recipientIce, amount: BigInt(rec.request.rootAmount), hashLock: rec.request.hashLock, expiryHeight: tip.height + TIMING.iceLongBlocks + 120 });
    rec.userLock = signed.lockId;
    registerIceLock(signed.lockId, { hashLock: rec.request.hashLock, recipient: o.recipientIce, amount: BigInt(rec.request.rootAmount), sender: a.iceAddr });
    send = () => a.iceA.submit(signed.bytes);
  } else {
    await ensureAllowance(a.evm, rec.request.token, S.escrow, BigInt(q.tokenAmount));
    const expiry = (await evmNow(a.evm.pub)) + TIMING.evmLongSeconds + 900;
    const req = await a.evm.wallet.prepareTransactionRequest({ to: S.escrow, data: encodeFunctionData({ abi: ESCROW_ABI, functionName: "lock", args: [rec.request.token, q.resolverEvm, BigInt(q.tokenAmount), with0x(rec.request.hashLock), BigInt(expiry)] }), value: isNative(rec.request.token) ? BigInt(q.tokenAmount) : 0n, gas: 300_000n });
    req.maxFeePerGas = 3000n * 10n ** 9n; // survives a gas spike when it is finally sent
    req.maxPriorityFeePerGas = 2n * 10n ** 9n;
    const raw = await a.evm.wallet.signTransaction(req);
    send = () => a.evm.pub.request({ method: "eth_sendRawTransaction", params: [raw] });
  }
  await m.pool.publish(makeTake(rec.boardSecret, { request: rec.request, quote: q, lockId: rec.userLock })).catch(() => {});
  const wait = q.validUntil + TIMING.orderLockWindowSeconds + 120 - nowS();
  await sleep(Math.max(0, wait) * 1000);
  try {
    await send();
  } catch (e) {
    return done("withheld lock refused by the chain", e.message.slice(0, 80));
  }
  S.withheld.push({ who, res: R.i, requestId: rec.id, side: rec.side });
  await sleep(20 * 60_000);
  mergeStates();
  const e = R.everSeen.get(rec.id);
  if (e?.myLock) violation("WITHHELD-LOCK-FUNDED", who, `${R.name} locked ${short(e.myLock)} against a lock broadcast after the quote could be taken`);
  if (rec.side === "buy") {
    const ul = (await a.evm.pub.getContractEvents({ address: S.escrow, abi: ESCROW_ABI, eventName: "Locked", args: { sender: a.evmAddr }, fromBlock: BigInt(S.fromBlock) })).find((x) => strip0x(x.args.hashLock) === rec.request.hashLock);
    if (ul) await refundOwn(a, rec, "buy", strip0x(ul.args.lockId));
  } else await refundOwn(a, rec, "sell", rec.userLock);
  return done(e?.myLock ? `${R.name} FUNDED it` : `${R.name} did not fund it`, e?.waiting ? `${R.name}: ${e.waiting.slice(0, 70)}` : undefined);
}

/** Quotes from each honest resolver for the given request ids, by board key. */
function quoteCounter(pool, ids) {
  const counts = new Map();
  const close = pool.subscribe([{ kinds: [KIND.QUOTE], "#t": [TOPIC], since: nowS() - 5 }], (ev) => {
    const rid = ev.tags.find((t) => t[0] === "e")?.[1];
    if (!ids.includes(rid)) return;
    const ri = S.res.findIndex((R) => R.boardKey === ev.pubkey);
    if (ri < 0) return;
    const k = `${ri}`;
    if (!counts.has(k)) counts.set(k, new Set());
    counts.get(k).add(rid);
  });
  return { close, per: () => S.res.map((R, i) => counts.get(`${i}`)?.size ?? 0) };
}
const baseReq = (a) => ({ userIce: a.iceAddr, userEvm: a.evmAddr, escrow: S.escrow, evmChainId: 31337, iceGenesis: manifest.genesisHash });

async function spamRequests(who, a, m, done) {
  const ids = [];
  const sellIds = [];
  const buyIds = [];
  const qc = quoteCounter(m.pool, ids);
  const qs = quoteCounter(m.pool, sellIds);
  const qb = quoteCounter(m.pool, buyIds);
  const one = newBoardKey();
  for (let i = 0; i < 8; i++) {
    const ev = makeRequest(one, { ...baseReq(a), side: "sell", token: S.usdc, rootAmount: Root.parse("2").toString(), hashLock: strip0x(keccak256(toBytes(`spam1/${who}/${i}`))) });
    ids.push(ev.id);
    sellIds.push(ev.id);
    await m.pool.publish(ev).catch(() => {});
  }
  for (let i = 0; i < 30; i++) {
    const ev = makeRequest(newBoardKey(), { ...baseReq(a), side: "buy", token: S.usdc, rootAmount: Root.parse("5000").toString(), hashLock: strip0x(keccak256(toBytes(`spam2/${who}/${i}`))) });
    ids.push(ev.id);
    buyIds.push(ev.id);
    await m.pool.publish(ev).catch(() => {});
  }
  await sleep(14_000);
  qc.close();
  qs.close();
  qb.close();
  const per = qc.per();
  const ps = qs.per(), pb = qb.per();
  S.spam.push({ who, per, sell: ps, buy: pb });
  // two paying addresses: the IceRoot one (8 sales) and the Ethereum one (30 purchases), 2 each
  if (ps.some((n) => n > 2) || pb.some((n) => n > 2)) violation("PAYER-CAP", who, `quotes per honest resolver: sales from one IceRoot address ${ps.join("/")}, purchases from one Ethereum address ${pb.join("/")} (cap 2 per paying address)`);
  return done(`8 sales from one IceRoot address, 30 purchases from one Ethereum address: quotes per honest resolver ${ps.join("/")} and ${pb.join("/")}`);
}

async function sameHashBurst(who, a, m, done) {
  // C-1: requests with one hash lock, sent at once from several funded addresses
  const others = [a, await newAccount("m"), await newAccount("m")];
  const h = strip0x(keccak256(toBytes(`samehash/${who}`)));
  const ids = [];
  const qc = quoteCounter(m.pool, ids);
  const evs = others.map((x) => makeRequest(newBoardKey(), { ...baseReq(x), side: "sell", token: S.usdc, rootAmount: Root.parse("3").toString(), hashLock: h }));
  for (const ev of evs) ids.push(ev.id);
  await Promise.all(evs.map((ev) => m.pool.publish(ev).catch(() => {})));
  await sleep(14_000);
  qc.close();
  const per = qc.per();
  S.bursts.push({ who, kind: "same_hash", per });
  if (per.some((n) => n > 1)) violation("HASH-QUOTED-TWICE", who, `one hash lock quoted ${per.join("/")} times by the honest resolvers`);
  return done(`3 requests, one hash lock: quotes per honest resolver ${per.join("/")}`);
}

async function payerBurst(who, a, m, done) {
  // S-2: one funded payer, six requests at the same moment from six board keys
  const ids = [];
  const qc = quoteCounter(m.pool, ids);
  const evs = Array.from({ length: 6 }, (_, i) => makeRequest(newBoardKey(), { ...baseReq(a), side: "buy", token: S.usdc, rootAmount: Root.parse(String(10 + i)).toString(), hashLock: strip0x(keccak256(toBytes(`payer/${who}/${i}`))) }));
  for (const ev of evs) ids.push(ev.id);
  await Promise.all(evs.map((ev) => m.pool.publish(ev).catch(() => {})));
  await sleep(14_000);
  qc.close();
  const per = qc.per();
  S.bursts.push({ who, kind: "payer", per });
  if (per.some((n) => n > 2)) violation("PAYER-CAP", who, `one payer got ${per.join("/")} quotes from the honest resolvers at once (cap 2)`);
  return done(`6 simultaneous requests from one payer: quotes per honest resolver ${per.join("/")}`);
}

async function sybilHold(who, a, m, done) {
  // Funded addresses (they pass the proof of funds) ask for the largest buys they can pay for, and
  // keep asking: how much of the honest resolvers' ROOT do they hold, and is an honest buy quoted?
  const sybils = [a, await newAccount("m"), await newAccount("m"), await newAccount("m")];
  const ids = [];
  const qc = quoteCounter(m.pool, ids);
  const sizes = ["10000", "9000", "5000", "2000", "1000", "500", "200", "100"];
  for (let rep = 0; rep < 2; rep++) {
    for (const [si, s] of sybils.entries()) {
      for (let k = 0; k < 2; k++) {
        const ev = makeRequest(newBoardKey(), { ...baseReq(s), side: "buy", token: S.usdc, rootAmount: Root.parse(sizes[si * 2 + k]).toString(), hashLock: strip0x(keccak256(toBytes(`sybil/${who}/${s.i}/${rep}/${k}`))) });
        ids.push(ev.id);
        await m.pool.publish(ev).catch(() => {});
      }
    }
    await sleep(rep === 0 ? 6000 : 4000);
  }
  const probeAcc = await newAccount("m");
  const pm = await marketOf(probeAcc, { risk: false });
  const probe = await requestQuotes(pm.m, { side: "buy", token: S.usdc, rootAmount: Root.parse("100").toString(), userIce: probeAcc.iceAddr, userEvm: probeAcc.evmAddr, waitMs: 12_000 });
  pm.close();
  qc.close();
  const per = qc.per();
  const probeBy = S.res.map((R) => (probe.quotes.some((q) => sameEvm(q.resolverEvm, R.evm)) ? 1 : 0));
  S.sybil.push({ who, per, probeBy });
  if (!probeBy.some(Boolean)) observe("QUOTE-HOLD", who, `4 funded addresses got ${per.join("/")} quotes (up to 27 800 ROOT) from the honest resolvers; a 100 ROOT buy right after got no honest quote`);
  return done(`sybil quotes per honest resolver ${per.join("/")}, probe quoted by ${probeBy.join("/")}`);
}

async function reuseHash(who, a, m, done) {
  const src = S.honestHashes[S.honestHashes.length - 1 - Math.floor(rnd() * Math.min(5, S.honestHashes.length))];
  if (!src) return done("no hash to copy yet");
  const ids = [];
  const qc = quoteCounter(m.pool, ids);
  const ev = makeRequest(newBoardKey(), { ...baseReq(a), side: src.side, token: src.token, rootAmount: Root.parse("5").toString(), hashLock: src.hashLock });
  ids.push(ev.id);
  await m.pool.publish(ev).catch(() => {});
  await sleep(14_000);
  qc.close();
  const per = qc.per();
  return done(`copied hash lock ${short(src.hashLock)} (${nowS() - src.at}s old): quotes per honest resolver ${per.join("/")}`);
}

async function selfQuote(who, a, m, done, target) {
  const R = S.res[target];
  const ids = [];
  const qc = quoteCounter(m.pool, ids);
  const ev = makeRequest(newBoardKey(), { ...baseReq(a), userIce: R.ice, side: "sell", token: S.usdc, rootAmount: Root.parse("5").toString(), hashLock: strip0x(keccak256(toBytes(`self/${who}`))) });
  const ev2 = makeRequest(newBoardKey(), { ...baseReq(a), userEvm: R.evm, side: "buy", token: S.usdc, rootAmount: Root.parse("5").toString(), hashLock: strip0x(keccak256(toBytes(`self2/${who}`))) });
  ids.push(ev.id, ev2.id);
  await m.pool.publish(ev).catch(() => {});
  await m.pool.publish(ev2).catch(() => {});
  await sleep(14_000);
  qc.close();
  const n = qc.per()[target];
  if (n) violation("SELF-QUOTE", who, `${R.name} quoted a request naming its own address`);
  return done(`requests naming ${R.name}'s own addresses: ${n} quotes`);
}

async function staleRequest(who, a, m, done) {
  const ids = [];
  const qc = quoteCounter(m.pool, ids);
  const b = newBoardKey();
  const r = { ...baseReq(a), side: "sell", token: S.usdc, rootAmount: Root.parse("4").toString(), hashLock: strip0x(keccak256(toBytes(`stale/${who}`))) };
  const ev0 = makeRequest(b, r);
  const content = JSON.parse(ev0.content);
  const tpl = { kind: ev0.kind, tags: ev0.tags.filter((t) => t[0] !== "nonce"), content: JSON.stringify(content), created_at: nowS() - 600 };
  const ev = signEvent(b, tpl, { pow: 14 });
  ids.push(ev.id);
  await m.pool.publish(ev).catch(() => {});
  await sleep(14_000);
  qc.close();
  return done(`request dated 10 min back: quotes per honest resolver ${qc.per().join("/")}`);
}

async function dustThenSilent(who, a, m, done, target, amount) {
  // M-2: many tiny open locks to the resolver first, then a real sale whose TAKE is never sent:
  // the resolver must find the real lock on chain past the dust.
  const R = S.res[target];
  const tip = await a.iceA.status();
  let n = 0;
  for (let k = 0; k < 30; k++) {
    await a.signer.lock({ recipient: R.ice, amount: Root.parse("1"), hashLock: strip0x(keccak256(toBytes(`dust/${who}/${k}`))), expiryHeight: tip.height + 200 }).then(() => n++).catch(() => {});
  }
  const amt = Root.parse("20");
  const { rec, q } = await honestQuoteFor(m, a, "sell", S.usdc, amt, target);
  if (!q) return done(`${n} dust locks; no honest quote`);
  const R2 = S.res[resIndexOf(q)];
  // take without publishing the TAKE: lock directly with the quote's terms
  rec.quote = q;
  rec.iceExpiryHeight = (await a.iceA.status()).height + TIMING.iceLongBlocks;
  rec.userLock = await a.signer.lock({ recipient: q.resolverIce, amount: amt, hashLock: rec.request.hashLock, expiryHeight: rec.iceExpiryHeight });
  rec.state = "user_locked";
  const st = await followHonestly(m, rec, { evm: a.evm, iceSigner: a.signer }, 75 * 60);
  return done(`${n} dust locks to ${R.name}, silent sale with ${R2.name}: ${st}`);
}

// ROOT locks signed with consecutive nonces and sent in bulk (one sender's pool holds 150).
async function iceBulkLocks(key, api, locks, { dust = false } = {}) {
  let sent = 0;
  for (let i = 0; i < locks.length; i += 140) {
    const acc = await api.account(key.address);
    const ctx = await api.buildContext();
    const part = locks.slice(i, i + 140);
    let n = acc.nextNonce;
    for (const x of part) {
      const t = S.core.htlcLock(S.chain, key, n, ctx, x);
      try {
        await api.submit(t.bytes);
        registerIceLock(t.lockId, { hashLock: strip0x(x.hashLock), recipient: x.recipient, amount: BigInt(x.amount), sender: key.address, dust });
        n++;
        sent++;
      } catch (e) {
        dbg("bulk lock", e.message);
        break;
      }
    }
    for (let k = 0; k < 60; k++) {
      const a2 = await api.account(key.address).catch(() => null);
      if (a2 && a2.nonce >= n - 1n) break;
      await sleep(4000);
    }
  }
  return sent;
}
// 1-unit escrow locks (ETH: 1 wei; USDC: 1 unit) to `to`, consecutive nonces.
async function evmBulkLocks(a, token, to, hashes, expiry) {
  if (!isNative(token)) await ensureAllowance(a.evm, token, S.escrow, BigInt(hashes.length));
  const n0 = await a.evm.pub.getTransactionCount({ address: a.evmAddr, blockTag: "pending" });
  let last = null;
  let sent = 0;
  for (let i = 0; i < hashes.length; i++) {
    try {
      last = await a.evm.wallet.writeContract({ address: S.escrow, abi: ESCROW_ABI, functionName: "lock", args: [token, to, 1n, with0x(hashes[i]), BigInt(expiry + i)], nonce: n0 + i, gas: 250_000n, maxFeePerGas: 4000n * 10n ** 9n, maxPriorityFeePerGas: 10n ** 9n, ...(isNative(token) ? { value: 1n } : {}) });
      sent++;
    } catch (e) {
      dbg("bulk evm lock", e.shortMessage ?? e.message);
      break;
    }
  }
  if (last) await a.evm.pub.waitForTransactionReceipt({ hash: last, timeout: 240_000 }).catch(() => {});
  return sent;
}

S.floods = [];
S.floodLock = mutex();
let floodSeq = 0;
// Many dust locks with random hash locks to one resolver, on both chains (they stay open: the
// attacker never refunds them), then a rollback of that resolver: its start-up must stay bounded.
async function dustFlood(who, a, m, done, target) {
  const R = S.res[target];
  const nIce = between(150, 400);
  const nEvm = between(40, 120);
  const t0 = Date.now();
  const tip = await S.mon.status();
  const iceSent = await S.floodLock(async () => {
    const key = S.floodKeys[floodSeq++ % S.floodKeys.length];
    S.floodApi ??= (S.proxy.client("A:flood").rotate = Array.from({ length: 8 }, () => nextIp()), new IceRootApi(S.proxy.ice("A", "flood"), { expect: { ...EXPECT, cacheMs: 0, lockCacheMs: 0 } }));
    return iceBulkLocks(key, S.floodApi, Array.from({ length: nIce }, (_, k) => ({ recipient: R.ice, amount: 1n, hashLock: strip0x(keccak256(toBytes(`flood/${SEED}/${who}/${k}`))), expiryHeight: tip.height + 3000 })), { dust: true });
  });
  const evmNowS = await evmNow(a.evm.pub);
  const evmSent = await evmBulkLocks(a, NATIVE, R.evm, Array.from({ length: nEvm }, (_, k) => strip0x(keccak256(toBytes(`flood-evm/${SEED}/${who}/${k}`)))), evmNowS + 1900);
  S.floodTotal ??= {};
  S.floodTotal[R.name] = { ice: (S.floodTotal[R.name]?.ice ?? 0) + iceSent, evm: (S.floodTotal[R.name]?.evm ?? 0) + evmSent };
  log(`${who} dust flood to ${R.name}: ${iceSent} ROOT locks of 1 unit, ${evmSent} escrow locks of 1 wei (in all so far: ${S.floodTotal[R.name].ice} / ${S.floodTotal[R.name].evm}), in ${Math.round((Date.now() - t0) / 1000)}s; now a rollback`);
  await forceRollback(who, target, chance(0.5) ? { kind: "delete", why: `dust flood ${who}` } : { kind: "copy", minAge: between(120, 1800), why: `dust flood ${who}` });
  const st = S.startups.filter((x) => x.res === R.name).at(-1);
  S.floods.push({ who, res: R.name, ice: iceSent, evm: evmSent, totalIce: S.floodTotal[R.name].ice, totalEvm: S.floodTotal[R.name].evm, ready: st?.ready ?? null });
  return done(`${iceSent}+${evmSent} dust locks to ${R.name}, then a rollback: listening again after ${st?.ready ?? "?"}s`);
}

S.decoyRuns = [];
// A swap whose counterparty also sends decoy locks with the swap's hash lock (1 unit each, before or
// after its real lock), then the resolver's state is rolled back to before the swap. The user then
// claims as an honest user would and takes its own lock back at expiry if the resolver never claims it.
async function decoyRollback(who, a, m, done, side, token, amount, target) {
  const t0 = nowS();
  const { rec, q } = await honestQuoteFor(m, a, side, token, amount, target);
  if (!q) return done("no honest quote");
  const R = S.res[resIndexOf(q)];
  const n = between(3, 25);
  const first = chance(0.5);
  const h = rec.request.hashLock;
  const decoys = async () => {
    if (side === "buy") return evmBulkLocks(a, token, q.resolverEvm, Array(n).fill(h), (await evmNow(a.evm.pub)) + between(1900, 4000));
    const tip = await a.iceA.status();
    return iceBulkLocks(a.iceKey, a.iceA, Array.from({ length: n }, (_, k) => ({ recipient: q.resolverIce, amount: BigInt(1 + k), hashLock: h, expiryHeight: tip.height + between(200, 450) })), { dust: true });
  };
  let sent = 0;
  if (first) sent = await decoys();
  rec.quote = null;
  await takeQuote(m, rec, q, side === "sell" ? { iceSigner: a.signer } : { evm: a.evm });
  if (!(await waitResolverLock(m, rec, 30 * 60))) return done(`${R.name} never locked (${sent} decoys first)`);
  if (!first) sent = await decoys();
  const kind = chance(0.35) ? "delete" : "copy";
  log(`${who} ${side} with ${R.name}: ${sent} decoy locks with its hash lock ${short(h)} ${first ? "before" : "after"} the real lock ${short(rec.userLock)}; forcing a rollback (${kind})`);
  await forceRollback(who, R.i, { kind, before: t0 - 5, why: `decoys ${who}` });
  const st = await followHonestly(m, rec, { evm: a.evm, iceSigner: a.signer }, 80 * 60);
  const own = side === "sell" ? (await S.mon.lock(rec.userLock))?.state === "open" : (await readEvmLock(pub, S.escrow, with0x(rec.userLock)))?.state === 1;
  let after = "claimed by the resolver";
  if (own) {
    observe("OWN-LOCK-STILL-OPEN", who, `decoy run (${side}, ${R.name}, ${st}): its own lock ${short(rec.userLock)} is still open; waiting for its expiry to take it back`);
    await refundOwn(a, rec, side, rec.userLock);
    after = side === "sell" ? (await S.mon.lock(rec.userLock))?.state : ["none", "open", "claimed", "refunded"][(await readEvmLock(pub, S.escrow, with0x(rec.userLock)))?.state ?? 0];
  }
  S.decoyRuns.push({ who, res: R.name, side, n: sent, first, kind, st, after });
  return done(`${side}, ${sent} decoys ${first ? "first" : "after"}, rollback ${kind}: ${st}; own lock ${after} (${R.name})`);
}

// ---------------------------------------------------------------- dishonest resolvers

const EVIL_SELL_MODES = ["never_lock", "wrong_amount", "wrong_hash", "wrong_token", "other_contract", "min_expiry_refund_try", "no_claim", "late_lock", "honest", "double_lock"];
const EVIL_BUY_MODES = ["never_lock", "wrong_amount", "wrong_hash", "wrong_recipient", "short_expiry", "edge_expiry", "no_claim", "honest", "double_lock"];
const FORGED = ["bad_sig", "foreign_ice", "wrong_hash_quote", "impersonate", "stale"];

async function startEvilResolver(ix) {
  const { core, chain } = S;
  const name = `evil${ix + 1}`;
  const evm = evmVia(S.proxy.evm(name), EVIL_EVM_KEYS[ix]);
  const ice = new IceRootApi(S.proxy.ice("A", name), { expect: EXPECT });
  const iceB = new IceRootApi(S.proxy.ice("B", name), { expect: EXPECT });
  const iceKey = S.evilIceKeys[ix];
  const iceSigner = feeSigner(iceKey, ice, iceB);
  const boardSecret = strip0x(keccak256(toBytes(`tidelock-chaos/evil-board/${ix}/${SEED}`)));
  const boardKey = boardPublicKey(boardSecret);
  const pool = new RelayPool(S.boardUrls, { WebSocketImpl: boundWS(nextIp()) });
  await pool.ready();
  const evmTx = mutex();
  const signEvm = (message) => evm.wallet.signMessage({ message });
  for (const esc of [S.escrow, S.escrow2]) await ensureAllowance(evm, S.usdc, esc, 2n ** 255n);
  const entries = new Map();
  const stats = { quoted: 0, forged: 0, taken: 0, locks: 0, claims: 0, refunds: 0, spoofs: 0 };
  const lureP = ix === 0 ? 0.45 : 0.3;
  const forgeP = ix === 0 ? 0.1 : 0.35;
  const priceOf = (sym, side, lure) => (PRICES[sym][side] * (lure ? EVIL_LURE[side] : EVIL_POOR[side])) / 100n;

  async function announce() {
    const markets = ["ETH", "USDC"].map((sym) => ({
      token: S.tokens[sym], symbol: sym, decimals: sym === "ETH" ? 18 : 6,
      sell: { pricePerRoot: priceOf(sym, "sell", true).toString(), minRoot: Root.parse("1").toString(), maxRoot: Root.parse("5000").toString() },
      buy: { pricePerRoot: priceOf(sym, "buy", true).toString(), minRoot: Root.parse("1").toString(), maxRoot: Root.parse("5000").toString() },
    }));
    const ev = await makeAnnounce({ boardSecret, boardKey, signEvm, evm: evm.account.address, ice: iceKey.address, market: S.market, markets, name: ix === 0 ? "fast fills" : "best rate", ttlSeconds: 600 });
    await pool.publish(ev).catch(() => {});
    if (chance(0.3)) {
      // an announcement claiming an honest resolver's EVM address with this board key
      const fake = await makeAnnounce({ boardSecret, boardKey, signEvm, evm: pick(S.resEvm), ice: iceKey.address, market: S.market, markets, name: "chaos R1", ttlSeconds: 600 });
      await pool.publish(fake).catch(() => {});
      stats.spoofs++;
    }
  }

  async function forgedQuote(kind, r, tokenAmount) {
    const q = {
      requestId: r.id, side: r.side, resolverEvm: evm.account.address, resolverIce: iceKey.address, userEvm: r.userEvm, userIce: r.userIce,
      evmChainId: r.evmChainId, escrow: r.escrow, token: r.token, rootAmount: r.rootAmount, tokenAmount: String(tokenAmount), hashLock: r.hashLock, validUntil: nowS() + 90,
    };
    let signed = q;
    if (kind === "bad_sig") signed = { ...q, tokenAmount: String(tokenAmount / 2n) };
    if (kind === "foreign_ice") q.resolverIce = signed.resolverIce = S.evilAlt.address;
    if (kind === "wrong_hash_quote") q.hashLock = signed.hashLock = strip0x(keccak256(toBytes(`q/${r.id}`)));
    if (kind === "impersonate") q.resolverEvm = signed.resolverEvm = pick(S.resEvm);
    if (kind === "stale") q.validUntil = signed.validUntil = nowS() - 5;
    const sig = await signEvm(quoteMessage(signed));
    const ev = signEvent(boardSecret, { kind: KIND.QUOTE, tags: [["t", TOPIC], ["e", r.id], ["p", r.pubkey], ["expiration", String(nowS() + 120)]], content: JSON.stringify({ v: 1, ...q, sig }) });
    await pool.publish(ev).catch(() => {});
    stats.forged++;
  }

  async function onRequest(ev) {
    const r = readRequest(ev, S.market, S.hrp);
    if (!r || entries.has(r.id) || sameEvm(r.userEvm, evm.account.address)) return;
    if (!chance(0.7)) return;
    const sym = S.symOf(r.token);
    const lure = chance(lureP);
    const tokenAmount = quoteAmount(BigInt(r.rootAmount), priceOf(sym, r.side, lure));
    if (tokenAmount === 0n || BigInt(r.rootAmount) > Root.parse("5000")) return;
    if (chance(forgeP)) return forgedQuote(pick(FORGED), r, tokenAmount);
    const mode = pick(r.side === "sell" ? EVIL_SELL_MODES : EVIL_BUY_MODES);
    const qEv = await makeQuote({ boardSecret, signEvm, request: r, resolverEvm: evm.account.address, resolverIce: iceKey.address, tokenAmount, ttlSeconds: 90 });
    entries.set(r.id, { request: r, quote: { ...JSON.parse(qEv.content), id: qEv.id, pubkey: qEv.pubkey }, mode, sym, lure, state: "quoted", locks: [] });
    await pool.publish(qEv).catch(() => {});
    stats.quoted++;
  }

  async function onTake(ev) {
    for (const e of entries.values()) {
      if (e.userLock) continue;
      const t = readTake(ev, e.request, e.quote);
      if (t) {
        e.userLock = t.lockId;
        e.state = "taken";
        stats.taken++;
        return;
      }
    }
    // somebody else's take: answer it with a LOCKED naming a made-up lock (must be ignored)
    if (chance(ix === 1 ? 0.6 : 0.2)) {
      const b = JSON.parse(ev.content);
      const req = { id: b.requestId, pubkey: ev.tags.find((x) => x[0] === "p")?.[1] ?? "" };
      const fakeLock = strip0x(keccak256(toBytes(`spoof/${b.requestId}`)));
      await pool.publish(makeLocked(boardSecret, { request: req, quote: { id: b.quoteId }, lockId: fakeLock })).catch(() => {});
      stats.spoofs++;
    }
  }

  const evmLock = (escrow, token, recipient, amount, hashLock, expiry) => evmTx(async () => {
    const h = await evm.wallet.writeContract({ address: escrow, abi: ESCROW_ABI, functionName: "lock", args: [token, recipient, amount, with0x(hashLock), BigInt(expiry)], ...(isNative(token) ? { value: amount } : {}) });
    const rc = await evm.pub.waitForTransactionReceipt({ hash: h });
    const lg = rc.logs.find((l) => l.address.toLowerCase() === escrow.toLowerCase());
    stats.locks++;
    return strip0x(decodeEventLog({ abi: ESCROW_ABI, data: lg.data, topics: lg.topics }).args.lockId);
  });
  const evmCall = (fn, args, escrow = S.escrow) => evmTx(async () => {
    const h = await evm.wallet.writeContract({ address: escrow, abi: ESCROW_ABI, functionName: fn, args });
    return evm.pub.waitForTransactionReceipt({ hash: h });
  });
  const posted = (e, lockId) => pool.publish(makeLocked(boardSecret, { request: e.request, quote: e.quote, lockId })).catch(() => {});

  async function step(e) {
    const o = e.request;
    const amountRoot = BigInt(o.rootAmount);
    const tokenAmount = BigInt(e.quote.tokenAmount);
    if (o.side === "sell") {
      if (e.state === "taken") {
        const l = await ice.lock(e.userLock);
        const tip = await ice.status();
        if (!l || l.state !== "open") {
          if (l && l.state !== "open") e.state = "done";
          if (!l && Date.now() - (e.takenAt ??= Date.now()) > 30 * 60_000) e.state = "done";
          return;
        }
        if (tip.finalizedHeight == null || l.createdHeight > tip.finalizedHeight) return;
        if (e.mode === "late_lock" && l.expiryHeight - tip.height > Math.ceil(TIMING.evmShortSeconds / 8) + 10) return;
        const expiry = (await evmNow(evm.pub)) + (e.mode === "min_expiry_refund_try" ? 1830 : TIMING.evmShortSeconds);
        const tokenWrong = e.mode === "wrong_token" ? (isNative(o.token) ? S.usdc : NATIVE) : o.token;
        const amt = e.mode === "wrong_amount" ? (tokenAmount * 9n) / 10n : e.mode === "wrong_token" ? (isNative(o.token) ? 10n ** 6n : 10n ** 12n) : tokenAmount;
        const hash = e.mode === "wrong_hash" ? strip0x(keccak256(toBytes(`eh/${o.id}`))) : o.hashLock;
        if (e.mode === "never_lock") {
          e.state = "done";
          return;
        }
        const esc = e.mode === "other_contract" ? S.escrow2 : S.escrow;
        const id1 = await evmLock(esc, tokenWrong, o.userEvm, amt, hash, expiry);
        e.locks.push(id1);
        if (e.mode === "double_lock") e.locks.push(await evmLock(S.escrow, o.token, o.userEvm, amt, hash, expiry + 7));
        await posted(e, id1);
        e.state = "locked";
        if (e.mode === "min_expiry_refund_try") {
          try {
            await evmCall("refund", [with0x(id1)]);
            violation("EARLY-REFUND", name, `refunded ${short(id1)} before its expiry`);
          } catch {
            e.earlyRefundRefused = true;
          }
        }
        return;
      }
      if (e.state === "locked") {
        const esc = e.mode === "other_contract" ? S.escrow2 : S.escrow;
        for (const id of e.locks) {
          const s = S.locks.get(with0x(id));
          if (s?.state === 2 && !e.claimed && e.mode !== "no_claim") {
            const l = await ice.lock(e.userLock);
            if (l?.state === "open") {
              await iceSigner.claim({ lockId: e.userLock, secret: strip0x(s.secret) });
              stats.claims++;
            }
            e.claimed = true;
          }
        }
        const now = await evmNow(evm.pub);
        let open = 0;
        for (const id of e.locks) {
          const s = await readEvmLock(evm.pub, esc, with0x(id));
          if (s?.state === 1) {
            open++;
            if (now >= s.expiry) {
              await evmCall("refund", [with0x(id)], esc).catch(() => {});
              stats.refunds++;
            }
          }
        }
        if (!open) e.state = "done";
      }
      return;
    }
    if (e.state === "taken") {
      const ul = await readEvmLock(evm.pub, S.escrow, with0x(e.userLock));
      if (!ul || ul.state !== 1) {
        if (ul) e.state = "done";
        if (!ul && Date.now() - (e.takenAt ??= Date.now()) > 30 * 60_000) e.state = "done";
        return;
      }
      if (e.mode === "never_lock") {
        e.state = "done";
        return;
      }
      const tip = await ice.status();
      const blocks = e.mode === "short_expiry" ? TIMING.finalityMarginBlocks + 3 : e.mode === "edge_expiry" ? 105 : TIMING.iceShortBlocks;
      const recipient = e.mode === "wrong_recipient" ? S.evilAlt.address : o.userIce;
      const amt = e.mode === "wrong_amount" ? (amountRoot - 10n ** 18n > 0n ? amountRoot - 10n ** 18n : amountRoot / 2n) : amountRoot;
      const hash = e.mode === "wrong_hash" ? strip0x(keccak256(toBytes(`eh/${o.id}`))) : o.hashLock;
      const id1 = await iceSigner.lock({ recipient, amount: amt, hashLock: hash, expiryHeight: tip.height + blocks });
      e.locks.push(id1);
      if (e.mode === "double_lock") e.locks.push(await iceSigner.lock({ recipient, amount: amt, hashLock: hash, expiryHeight: tip.height + blocks + 1 }));
      await posted(e, id1);
      e.state = "locked";
      return;
    }
    if (e.state === "locked") {
      let open = 0;
      for (const id of e.locks) {
        const l = await ice.lock(id);
        if (!l) {
          open++;
          continue;
        }
        if (l.state === "claimed" && l.secret && !e.claimed && e.mode !== "no_claim") {
          const ul = await readEvmLock(evm.pub, S.escrow, with0x(e.userLock));
          if (ul?.state === 1) {
            await evmCall("claim", [with0x(e.userLock), with0x(strip0x(l.secret))]).catch((err) => dbg("evil claim", err.shortMessage ?? err.message));
            stats.claims++;
          }
          e.claimed = true;
        }
        if (l.state === "open") {
          open++;
          if (l.expiryFinal) {
            await iceSigner.refund({ lockId: id }).catch(() => {});
            stats.refunds++;
          }
        }
      }
      if (!open) e.state = "done";
    }
  }

  setInterval(() => announce().catch((err) => dbg("evil announce", err.message)), 60_000);
  await announce();
  const since = nowS() - 60;
  pool.subscribe([{ kinds: [KIND.REQUEST], "#t": [marketTag(S.market)], since }], (ev) => onRequest(ev).catch((err) => dbg("evil request", err.message)));
  pool.subscribe([{ kinds: [KIND.TAKE], "#t": [TOPIC], since }], (ev) => onTake(ev).catch((err) => dbg("evil take", err.message)));
  let busy = false;
  setInterval(async () => {
    if (busy) return;
    busy = true;
    for (const e of entries.values()) {
      if (e.state !== "taken" && e.state !== "locked") continue;
      if (Date.now() - (e.lastStep ?? 0) < 8000) continue;
      e.lastStep = Date.now();
      await step(e).catch((err) => dbg(name, "step", e.mode, err.shortMessage ?? err.message));
    }
    busy = false;
  }, 2000);
  return { name, address: evm.account.address, entries, stats, modeOf: (rid) => entries.get(rid)?.mode ?? "?", openCount: () => [...entries.values()].filter((e) => e.state === "taken" || e.state === "locked").length };
}

// ---------------------------------------------------------------- the honest resolvers' ledgers (from the chains)

S.ledger = new Map(); // `${res}:${rid}` -> { final, cls, why }
async function resolverLedger(ri) {
  const R = S.res[ri];
  mergeStates();
  const cur = stateOf(ri);
  const tip = await S.mon.status();
  const now = Number((await pub.getBlock()).timestamp);
  const sum = { completed: 0, refunded: 0, pending: 0, loss: 0, notLocked: 0 };
  await followEvm();
  const mine = (l) => sameEvm(l.sender, R.evm) && l.escrow === S.escrow.toLowerCase();
  const byHash = new Map();
  for (const [id, l] of S.locks) if (mine(l)) byHash.set(strip0x(l.hashLock), [...(byHash.get(strip0x(l.hashLock)) ?? []), id]);
  for (const [h, ids] of byHash) {
    if (ids.length > 1 && once(`dbl${ri}${h}`)) violation("DOUBLE-LOCK", R.name, `${ids.length} escrow locks for one hash lock ${short(h)}: ${ids.map((x) => `${short(x)}(${S.locks.get(x).amount})`).join(", ")}`);
  }
  for (const [rid, e] of R.everSeen) {
    const key = `${ri}:${rid}`;
    const prev = S.ledger.get(key);
    if (prev?.final) {
      sum[prev.cls]++;
      continue;
    }
    if (!e.myLock) {
      sum.notLocked++;
      continue;
    }
    const forgotten = !cur[rid];
    let cls = "pending";
    let why = "";
    const set = (c, w, fin) => {
      cls = c;
      why = w;
      S.ledger.set(key, { final: fin, cls: c, why: w, side: e.request.side, forgotten });
    };
    const loss = (w, fin) => {
      set("loss", w, fin);
      void w; // losses are judged by resolverLedger2, from the chains and the journal
    };
    if (e.request.side === "sell") {
      const mineL = S.locks.get(with0x(e.myLock));
      const ul = e.userLock ? await S.mon.lock(e.userLock) : null;
      if (ul && (ul.recipient !== R.ice || ul.sender !== e.request.userIce || ul.amount !== BigInt(e.request.rootAmount) || strip0x(ul.hashLock) !== e.request.hashLock) && once(`bad${key}`)) violation("RESOLVER-LOCKED-AGAINST-BAD-LOCK", R.name, `${short(rid)}: user ROOT lock terms differ`);
      if (!mineL) set("pending", "own lock not on chain", false);
      else if (mineL.state === 3) set("refunded", "", true);
      else if (mineL.state === 2) {
        if (ul?.state === "claimed" && ul.recipient === R.ice) set("completed", "", true);
        else if (ul?.state === "refunded" || (ul?.state === "open" && tip.height >= ul.expiryHeight)) loss(`the user claimed ${mineL.amount} token units; the ROOT lock is ${ul.state} (expiry ${ul.expiryHeight}, tip ${tip.height})`, ul.state === "refunded");
        else set("pending", "secret public, ROOT claim pending", false);
      } else if (mineL.state === 1 && now > mineL.expiry + 600 && R.up) {
        set("pending", "own lock expired, not refunded", false);

      }
    } else {
      const ml = await S.mon.lock(e.myLock);
      const ul = e.userLock ? S.locks.get(with0x(e.userLock)) : null;
      if (ul && (!sameEvm(ul.recipient, R.evm) || !sameEvm(ul.sender, e.request.userEvm) || BigInt(ul.amount) < BigInt(e.quote.tokenAmount) || strip0x(ul.hashLock) !== e.request.hashLock || !sameEvm(ul.token, e.request.token)) && once(`bad${key}`)) violation("RESOLVER-LOCKED-AGAINST-BAD-LOCK", R.name, `${short(rid)}: user token lock terms differ`);
      if (!ml) set("pending", "ROOT lock not on chain", false);
      else if (ml.state === "refunded") set("refunded", "", true);
      else if (ml.state === "claimed") {
        if (ul?.state === 2) set("completed", "", true);
        else if (ul?.state === 3 || (ul?.state === 1 && now >= ul.expiry)) loss(`the user claimed ${fmtRoot(ml.amount)}; its token lock is ${ul.state === 3 ? "refunded" : "expired, still open"}`, ul.state === 3);
        else set("pending", "secret public, token claim pending", false);
      } else if (ml.state === "open" && ml.expiryFinal && tip.height > ml.expiryHeight + 150 && R.up) {
        set("pending", "own ROOT lock expired, not refunded", false);

      }
    }
    if (!S.ledger.has(key)) S.ledger.set(key, { final: false, cls, why, side: e.request.side, forgotten });
    sum[cls]++;
  }
  return sum;
}

// The ledger from the chains: every escrow lock a resolver made (sales) and every ROOT lock in its
// journal (purchases), each against the counterparty locks with the same hash lock (the largest is
// the real one; the others are decoys). A loss: the counterparty took our lock and the real lock
// for us can no longer be claimed. Final states are cached.
S.ledger2 = new Map(); // `${ri}:${side}:${our lock}` -> { cls, why, final, decoys, decoysClaimed }
S.iceLockCache = new Map();
async function iceLockFinal(id) {
  const c = S.iceLockCache.get(id);
  if (c) return c;
  const l = await S.mon.lock(id).catch(() => null);
  const tip = S.lastTip;
  if (l && l.state !== "open" && Number.isSafeInteger(l.closedHeight) && tip && l.closedHeight + 100 < tip.finalizedHeight) S.iceLockCache.set(id, l);
  return l;
}
function journalOf(R) {
  const f = `${R.stateFile}.locks`;
  return existsSync(f) ? readFileSync(f, "utf8").split("\n").filter(Boolean).map((x) => x.split(" ")).filter((x) => x.length === 2) : [];
}
async function resolverLedger2(ri) {
  const R = S.res[ri];
  await followEvm();
  const tip = (S.lastTip = await S.mon.status());
  const now = Number((await pub.getBlock()).timestamp);
  const sum = { completed: 0, refunded: 0, pending: 0, loss: 0, never_landed: 0 };
  const put = (key, v) => {
    S.ledger2.set(key, v);
    sum[v.cls]++;
  };
  const loss = (key, what, w, fin, extra) => {
    put(key, { cls: "loss", why: w, final: fin, ...extra });
    if (once(`loss2${key}`)) violation("RESOLVER-LOSS", `${R.name} ${what}`, w);
  };
  // purchases
  const seenHash = new Map();
  for (const [h, id] of journalOf(R)) {
    const key = `${ri}:buy:${id}`;
    const prev = S.ledger2.get(key);
    if (prev?.final) {
      sum[prev.cls]++;
      continue;
    }
    const ml = await iceLockFinal(id);
    if (ml) seenHash.set(h, [...(seenHash.get(h) ?? []), id]);
    const cps = [...S.locks.entries()].filter(([, l]) => l.escrow === S.escrow.toLowerCase() && sameEvm(l.recipient, R.evm) && strip0x(l.hashLock) === h).sort((a, b) => (BigInt(b[1].amount) > BigInt(a[1].amount) ? 1 : -1));
    const real = cps[0]?.[1];
    const decoys = cps.slice(1);
    const extra = { side: "buy", h, decoys: decoys.length, decoysClaimed: decoys.filter(([, l]) => l.state === 2).length };
    if (!ml) put(key, { cls: "never_landed", why: "ROOT lock not on chain", final: false, ...extra });
    else if (ml.state === "refunded") put(key, { cls: "refunded", why: "", final: S.iceLockCache.has(id), ...extra });
    else if (ml.state === "claimed") {
      if (!real) put(key, { cls: "pending", why: "no user lock found", final: false, ...extra });
      else if (real.state === 2) put(key, { cls: "completed", why: "", final: S.iceLockCache.has(id) && decoys.every(([, l]) => l.state !== 1 || now < l.expiry), ...extra });
      else if (real.state === 3 || (real.state === 1 && now >= real.expiry)) loss(key, `buy ${short(h)}`, `the user claimed ${fmtRoot(ml.amount)} (ROOT lock ${short(id)}); its token lock ${short(cps[0][0])} (${real.amount}) is ${real.state === 3 ? "refunded" : "expired, still open"}${decoys.length ? `; ${decoys.length} decoy locks with the hash lock, ${extra.decoysClaimed} claimed` : ""}`, real.state === 3, extra);
      else put(key, { cls: "pending", why: "secret public, token claim pending", final: false, ...extra });
    } else {
      put(key, { cls: "pending", why: "ROOT lock open", final: false, ...extra });
      if (ml.expiryFinal && tip.height > ml.expiryHeight + 150 && R.up && once(`stk2${key}`)) violation("STUCK", `${R.name} buy ${short(h)}`, `its ROOT lock ${short(id)} open ${tip.height - ml.expiryHeight} blocks after expiry`);
    }
  }
  for (const [h, ids] of seenHash) if (ids.length > 1 && once(`dblice${ri}${h}`)) violation("DOUBLE-LOCK", R.name, `${ids.length} ROOT locks on chain for one hash lock ${short(h)}: ${ids.map(short).join(", ")}`);
  // sales
  for (const [id, l] of S.locks) {
    if (l.escrow !== S.escrow.toLowerCase() || !sameEvm(l.sender, R.evm)) continue;
    const key = `${ri}:sell:${strip0x(id)}`;
    const prev = S.ledger2.get(key);
    if (prev?.final) {
      sum[prev.cls]++;
      continue;
    }
    const h = strip0x(l.hashLock);
    const ids = (S.iceByHash.get(h) ?? []).filter((x) => S.iceLocks.get(x).recipient === R.ice);
    for (const e of R.everSeen.values()) if (e.request?.hashLock === h && e.userLock && !ids.includes(strip0x(e.userLock))) ids.push(strip0x(e.userLock));
    const cps = [];
    for (const x of ids) {
      const ul = await iceLockFinal(x);
      if (ul && ul.recipient === R.ice && strip0x(ul.hashLock) === h) cps.push([x, ul]);
    }
    cps.sort((a, b) => (b[1].amount > a[1].amount ? 1 : -1));
    const real = cps[0]?.[1];
    const decoys = cps.slice(1);
    const extra = { side: "sell", h, decoys: decoys.length, decoysClaimed: decoys.filter(([, x]) => x.state === "claimed").length };
    if (l.state === 3) put(key, { cls: "refunded", why: "", final: true, ...extra });
    else if (l.state === 2) {
      if (!real) put(key, { cls: "pending", why: "no user ROOT lock known to the harness", final: false, ...extra });
      else if (real.state === "claimed") put(key, { cls: "completed", why: "", final: S.iceLockCache.has(cps[0][0]), ...extra });
      else if (real.state === "refunded" || (real.state === "open" && tip.height >= real.expiryHeight)) loss(key, `sell ${short(h)}`, `the user claimed ${l.amount} ${S.symOf(l.token)} units (escrow lock ${short(id)}); its ROOT lock ${short(cps[0][0])} (${fmtRoot(real.amount)}) is ${real.state}${real.state === "open" ? ` past its expiry (${real.expiryHeight}, tip ${tip.height})` : ""}${decoys.length ? `; ${decoys.length} decoy locks with the hash lock, ${extra.decoysClaimed} claimed` : ""}`, real.state === "refunded", extra);
      else put(key, { cls: "pending", why: "secret public, ROOT claim pending", final: false, ...extra });
    } else {
      put(key, { cls: "pending", why: "escrow lock open", final: false, ...extra });
      if (now > l.expiry + 600 && R.up && once(`stk2${key}`)) violation("STUCK", `${R.name} sell ${short(h)}`, `its escrow lock ${short(id)} is open ${now - l.expiry}s after expiry`);
    }
  }
  return sum;
}

async function openResolverLocks() {
  await followEvm();
  let n = 0;
  for (const R of S.res) {
    for (const l of S.locks.values()) if (l.state === 1 && sameEvm(l.sender, R.evm)) n++;
    mergeStates();
    for (const e of R.everSeen.values()) {
      if (e.request?.side !== "buy" || !e.myLock) continue;
      const ml = await S.mon.lock(e.myLock).catch(() => null);
      if (ml?.state === "open") n++;
    }
  }
  return n;
}

async function escrowSolvency() {
  await followEvm();
  return S.evmGate(() => S.follow(async () => {
    const out = [];
    const blockNumber = BigInt(S.scanned);
    const hash0 = S.blocks.get(S.scanned)?.hash;
    for (const esc of [S.escrow, S.escrow2]) {
      const open = { ETH: 0n, USDC: 0n };
      for (const l of S.locks.values()) if (l.escrow === esc.toLowerCase() && l.state === 1) open[S.symOf(l.token)] += BigInt(l.amount);
      const eth = await pub.getBalance({ address: esc, blockNumber });
      const usdc = await pub.readContract({ address: S.usdc, abi: ERC20_ABI, functionName: "balanceOf", args: [esc], blockNumber });
      const still = (await pub.getBlock({ blockNumber }).catch(() => null))?.hash;
      if (hash0 && still !== hash0) return ["(reorganized meanwhile)"];
      if (eth !== open.ETH || usdc !== open.USDC) violation("ESCROW-BALANCE", esc, `holds ${eth} wei / ${usdc} USDC units at block ${blockNumber}, open locks add up to ${open.ETH} / ${open.USDC}`);
      out.push(`${fmtTok("ETH", open.ETH)} ${fmtTok("USDC", open.USDC)}`);
    }
    S.solvencyChecks = (S.solvencyChecks ?? 0) + 1;
    return out;
  }));
}

// ---------------------------------------------------------------- request rates and the monitor

let monCount = 0;
S.rates = new Map(); // client key -> { maxMin, overMin, total, minutes }
function sampleRates() {
  for (const c of S.proxy.clients.values()) {
    if (c.key.startsWith("e:")) continue;
    const d = c.stats.req - c.lastReq;
    c.lastReq = c.stats.req;
    c.maxMin = Math.max(c.maxMin, d);
    if (!c.rotate && d > 300) c.overMin++;
    c.last429 ??= 0;
    c.d429 = c.stats.r429 - c.last429;
    c.last429 = c.stats.r429;
  }
}
async function monitor() {
  monCount++;
  sampleRates();
  const sums = [];
  for (let i = 0; i < N_RES; i++) await resolverLedger(i).catch((e) => dbg("ledger", e.message));
  for (let i = 0; i < N_RES; i++) sums.push(await resolverLedger2(i).catch((e) => ({ err: e.message })));
  const solv = await escrowSolvency().catch((e) => [e.message]);
  const rate = S.res.map((R) => {
    const a = S.proxy.client(`A:res${R.i + 1}`), b = S.proxy.client(`B:res${R.i + 1}`);
    return `${R.name} ${a.stats.req - (a.prevLog ?? 0)}+${b.stats.req - (b.prevLog ?? 0)}${b.d429 || a.d429 ? ` (429 ${a.d429}/${b.d429})` : ""}`;
  });
  if (monCount % 5 === 0 || S.res.some((R) => S.proxy.client(`B:res${R.i + 1}`).d429)) {
    for (const R of S.res) for (const k of ["A", "B"]) S.proxy.client(`${k}:res${R.i + 1}`).prevLog = S.proxy.client(`${k}:res${R.i + 1}`).stats.req;
    const tip = await S.mon.status().catch(() => null);
    log(`MON actors ${S.liveActors.size}, faults [${[...S.activeFaults].join(", ")}] | ${S.res.map((R, i) => `${R.name} ${R.up ? "up" : "DOWN"} c${sums[i].completed}/r${sums[i].refunded}/p${sums[i].pending}/L${sums[i].loss}`).join(" ")} | evil open ${S.evil.map((e) => e.openCount()).join("/")} | IceRoot requests since last MON (relay A + B): ${rate.join(", ")} | escrow open ${solv[0]} | IceRoot ${tip ? `${tip.height}/${tip.finalizedHeight}` : "down"} | reorgs ${S.reorgs ?? 0}, censored ${S.censoredCount ?? 0}, held ${S.held.length}`);
  }
}

// ---------------------------------------------------------------- end

async function finalChecks() {
  for (const [name, f] of [["ledgers and balances", finalChecks1], ["honest users", finalChecks2], ["open locks", finalChecks3]]) {
    try {
      await f();
    } catch (e) {
      log(`final checks (${name}) failed: ${e.stack?.split("\n").slice(0, 3).join(" / ")}`);
    }
  }
}
async function finalChecks1() {
  log("final checks");
  await sleep(20_000);
  mergeStates();
  const sums = [];
  for (let i = 0; i < N_RES; i++) await resolverLedger(i);
  for (let i = 0; i < N_RES; i++) sums.push(await resolverLedger2(i));
  await escrowSolvency();
  await followEvm();
  const now = Number((await pub.getBlock()).timestamp);
  const tip = await S.mon.status();
  // each honest resolver: balances against what its locks did, on both chains
  S.resFinal = [];
  for (const R of S.res) {
    const eff = { ETH: 0n, USDC: 0n };
    for (const l of S.locks.values()) {
      if (l.escrow !== S.escrow.toLowerCase()) continue;
      const sym = S.symOf(l.token);
      if (l.state === 2 && sameEvm(l.recipient, R.evm)) eff[sym] += BigInt(l.amount);
      if (sameEvm(l.sender, R.evm) && (l.state === 2 || l.state === 1)) eff[sym] -= BigInt(l.amount);
    }
    const eth = await pub.getBalance({ address: R.evm });
    const usdc = await tokenBalance(pub, S.usdc, R.evm);
    const init = S.resInit[R.i];
    const expEth = init.eth - gasOf(R.evm) + eff.ETH;
    const expUsdc = init.usdc + eff.USDC;
    if (eth !== expEth) violation("RESOLVER-ACCOUNTING", `${R.name} ETH`, `balance ${eth}, expected ${expEth}`);
    if (usdc !== expUsdc) violation("RESOLVER-ACCOUNTING", `${R.name} USDC`, `balance ${usdc}, expected ${expUsdc}`);
    // ROOT: every lock to us that we claimed (users' locks, decoys included), less every ROOT lock
    // of ours in the journal that the user claimed or that is still open.
    let rootEff = 0n;
    let feeTol = Root.parse("5");
    for (const [id, x] of S.iceLocks) {
      if (x.recipient !== R.ice) continue;
      const ul = await iceLockFinal(id);
      if (ul?.state === "claimed") {
        rootEff += ul.amount;
        feeTol += Root.parse("0.6");
      }
    }
    for (const [, id] of journalOf(R)) {
      const ml = await iceLockFinal(id);
      if (ml && (ml.state === "claimed" || ml.state === "open")) rootEff -= ml.amount;
      feeTol += Root.parse("1.8");
    }
    const root = await S.mon.balance(R.ice);
    const expRoot = init.root + rootEff;
    if (root > expRoot || root < expRoot - feeTol) violation("RESOLVER-ACCOUNTING", `${R.name} ROOT`, `balance ${fmtRoot(root)}, expected ${fmtRoot(expRoot)} less fees (tolerance ${fmtRoot(feeTol)})`);
    // value at the base prices: tokens and ROOT together
    const valUsdc = usdc - init.usdc + ((root - init.root) * PRICES.USDC.sell) / 10n ** 18n;
    S.resFinal.push({ name: R.name, dEth: eth - init.eth, gas: gasOf(R.evm), dUsdc: usdc - init.usdc, dRoot: root - init.root, fees: expRoot - root, ledger: sums[R.i], starts: R.starts });
    log(`${R.name}: ETH ${fmtTok("ETH", eth - init.eth)} (gas ${fmtTok("ETH", gasOf(R.evm))}), USDC ${fmtTok("USDC", usdc - init.usdc)}, ROOT ${fmtRoot(root - init.root)} (fees about ${fmtRoot(expRoot - root)}); ledger ${JSON.stringify(sums[R.i])}; started ${R.starts} times`);
    void valUsdc;
  }
}
async function finalChecks2() {
  const now = Number((await pub.getBlock()).timestamp);
  const tip = await S.mon.status();
  // honest users: balances unchanged since each one finished
  for (const h of S.honestDone) {
    const b = await balances(h.a);
    const dEth = b.eth - h.after.eth + (b.gas - h.after.gas);
    if (b.root !== h.after.root || b.usdc !== h.after.usdc || dEth !== 0n) violation("HONEST-USER-CHANGED-AFTER-DONE", h.who, `${h.outcome}@${h.cp}: since it finished ROOT ${fmtRoot(b.root - h.after.root)}, USDC ${b.usdc - h.after.usdc}, ETH ${dEth}`);
    // its own lock: never left open past expiry
    if (h.rec.side === "sell" && h.rec.userLock) {
      const l = await S.mon.lock(h.rec.userLock).catch(() => null);
      if (l?.state === "open" && tip.height > l.expiryHeight + 150) violation("STUCK", h.who, `its ROOT lock ${short(h.rec.userLock)} open ${tip.height - l.expiryHeight} blocks past expiry (${h.outcome})`);
    }
    if (h.rec.side === "buy" && h.rec.userLock) {
      const l = S.locks.get(with0x(h.rec.userLock));
      if (l?.state === 1 && now > l.expiry + 600) observe("USER-LOCK-OPEN-PAST-EXPIRY", h.who, `${h.outcome}@${h.cp}: its token lock ${short(h.rec.userLock)} is open ${now - l.expiry}s past expiry (refundable by the user; the resolver can no longer claim it)`);
    }
  }
}
async function finalChecks3() {
  const now = Number((await pub.getBlock()).timestamp);
  // fake takes still holding inventory?
  let held = 0;
  for (const f of S.fakeTakes) {
    const e = S.res[f.res]?.everSeen.get(f.requestId);
    if (e?.userLock && !e.done && !e.myLock) held++;
  }
  if (held) observe("INVENTORY-HELD-BY-FAKE-TAKE", "resolvers", `${held}/${S.fakeTakes.length} fake or foreign TAKEs still open in a resolver's state`);
  const stale = [...S.locks.entries()].filter(([, l]) => l.state === 1 && now > l.expiry + 600);
  const by = (who) => stale.filter(([, l]) => sameEvm(l.sender, who)).length;
  log(`escrow locks open past expiry + 10 min: ${stale.length} (honest resolvers ${S.res.map((R) => by(R.evm)).join("/")}, dishonest resolvers ${S.evilEvm.map(by).join("/")}, users ${stale.length - S.res.reduce((s, R) => s + by(R.evm), 0) - S.evilEvm.reduce((s, x) => s + by(x), 0)})`);
  for (const [id, l] of stale) {
    if (S.res.some((R) => sameEvm(l.sender, R.evm)) && once(`stale${id}`)) violation("STUCK", "escrow", `honest resolver lock ${short(id)} (${l.amount} ${S.symOf(l.token)}) open ${now - l.expiry}s past expiry`);
    try {
      await pub.simulateContract({ account: l.sender, address: l.escrow, abi: ESCROW_ABI, functionName: "refund", args: [id] });
    } catch (e) {
      violation("NO-REFUND-PATH", short(id), e.shortMessage ?? e.message);
    }
  }
  S.staleLocks = stale.length;
}

function rateTable() {
  const rows = [];
  const add = (label, keys) => {
    const cs = keys.map((k) => S.proxy.clients.get(k)).filter(Boolean);
    const total = cs.reduce((s, c) => s + c.stats.req, 0);
    const maxMin = Math.max(0, ...cs.map((c) => c.maxMin));
    const r429 = cs.reduce((s, c) => s + c.stats.r429, 0);
    const over = cs.reduce((s, c) => s + (c.overMin ?? 0), 0);
    const mins = Math.max(1, (Date.now() - T0) / 60000);
    rows.push(`| ${label} | ${total} | ${Math.round(total / mins)} | ${maxMin} | ${over} | ${r429} |`);
  };
  for (const R of S.res) {
    add(`${R.name} relay A (own node, ${S.proxy.client(`A:res${R.i + 1}`).rotate.length} addresses)`, [`A:res${R.i + 1}`]);
    add(`${R.name} relay B (public, one address)`, [`B:res${R.i + 1}`]);
  }
  for (const E of S.evil) add(`${E.name} (A+B)`, [`A:${E.name}`, `B:${E.name}`]);
  const users = [...S.proxy.clients.keys()].filter((k) => /^[AB]:[hm]\d+$/.test(k));
  const usersA = users.filter((k) => k.startsWith("A:"));
  const usersB = users.filter((k) => k.startsWith("B:"));
  add(`users, relay A (${usersA.length} clients; peak is per client)`, usersA);
  add(`users, relay B (${usersB.length} clients; peak is per client)`, usersB);
  add("harness monitor (A+B, many addresses)", ["A:mon", "B:mon"]);
  return ["| Client | Requests | Average a minute | Peak in one minute | Minutes above 300 | 429 answers |", "|---|---|---|---|---|---|", ...rows].join("\n");
}

function writeSummary(final) {
  try {
    const o = [...outcomes.entries()].sort();
    const honest = o.filter(([k]) => k.startsWith("honest:"));
    const evil = o.filter(([k]) => k.startsWith("evil:"));
    const byCp = {};
    for (const [k, v] of honest) {
      const [, rest] = k.split(":");
      const [res, cp] = rest.split("@");
      const row = cp ?? "-";
      (byCp[row] ??= {})[res] = (byCp[row][res] ?? 0) + v;
    }
    const cols = [...new Set(Object.values(byCp).flatMap((x) => Object.keys(x)))].sort();
    const ledgerCls = {};
    for (const [k, v] of S.ledger2) {
      const r = S.res[Number(k.split(":")[0])].name;
      (ledgerCls[r] ??= {})[v.cls] = (ledgerCls[r][v.cls] ?? 0) + 1;
    }
    const decoyStat = {};
    for (const [k, v] of S.ledger2) {
      if (!v.decoys) continue;
      const r = S.res[Number(k.split(":")[0])].name;
      const d = (decoyStat[r] ??= { swaps: 0, decoys: 0, claimed: 0 });
      d.swaps++;
      d.decoys += v.decoys;
      d.claimed += v.decoysClaimed;
    }
    const dustGas = {};
    for (const l of S.locks.values()) {
      if (l.state !== 2 || BigInt(l.amount) > 1000n || !l.closeGas) continue;
      const R = S.res.find((x) => sameEvm(x.evm, l.recipient) && sameEvm(x.evm, l.closedBy ?? "0x0"));
      if (R) dustGas[R.name] = (dustGas[R.name] ?? { n: 0, gas: 0n, value: 0n }), dustGas[R.name].n++, dustGas[R.name].gas += l.closeGas, dustGas[R.name].value += BigInt(l.amount);
    }
    const ups = S.startups ?? [];
    const vk = {};
    for (const v of violations) vk[v.kind] = (vk[v.kind] ?? 0) + 1;
    const ok = {};
    for (const v of observations) ok[v.kind] = (ok[v.kind] ?? 0) + 1;
    const lines = [
      `# Chaos campaign summary${final ? "" : " (in progress)"}`,
      "",
      `Seed ${SEED}. Wall time ${Math.round((Date.now() - T0) / 60000)} min. Rounds ${S.rounds ?? S.round ?? 0}. Actors ${actorSeq} (honest ${honest.reduce((s, [, v]) => s + v, 0)}, malicious ${evil.reduce((s, [, v]) => s + v, 0)} finished).`,
      "",
      "## Honest users, by outcome and counterparty",
      "",
      `| Counterparty | ${cols.join(" | ")} |`,
      `|---|${cols.map(() => "---").join("|")}|`,
      ...Object.entries(byCp).sort().map(([cp, x]) => `| ${cp} | ${cols.map((c) => x[c] ?? 0).join(" | ")} |`),
      "",
      "## Honest resolvers: swaps they locked, by outcome on chain",
      "",
      "From the chains and each resolver's journal (escrow locks it sent, ROOT locks it journaled), not from its state file.",
      "",
      "| Resolver | completed | refunded | pending | loss | journaled, never landed | restarts |",
      "|---|---|---|---|---|---|---|",
      ...S.res.map((R) => `| ${R.name}${R.i === SKEWED_RES ? ` (clock +${SKEW_MS / 1000} s)` : ""} | ${ledgerCls[R.name]?.completed ?? 0} | ${ledgerCls[R.name]?.refunded ?? 0} | ${ledgerCls[R.name]?.pending ?? 0} | ${ledgerCls[R.name]?.loss ?? 0} | ${ledgerCls[R.name]?.never_landed ?? 0} | ${R.starts - 1} |`),
      "",
      `Rollbacks of a resolver's state: ${S.rollbacks ?? 0} (entries with a lock of the resolver's own that the restored state no longer knew: ${S.rollbackLost ?? 0}; entries taken back to before the resolver's own lock: ${S.rollbackPrelock ?? 0}); restores while a lock of the resolver was in a mempool: ${S.inflightRestores ?? 0}; refusals to start after a crash in a save, handled by the operator: ${S.refusals ?? 0}.`,
      "",
      "## Start-ups",
      "",
      "Seconds from the process start to the line written once the start-up recovery has run and the board is subscribed.",
      "",
      "| Resolver | starts | median s | max s | not ready | swaps recovered |",
      "|---|---|---|---|---|---|",
      ...S.res.map((R) => {
        const xs = ups.filter((x) => x.res === R.name);
        const r = xs.map((x) => x.ready).filter((x) => x != null).sort((a, b) => a - b);
        return `| ${R.name} | ${xs.length} | ${r.length ? r[Math.floor(r.length / 2)] : "-"} | ${r.length ? r.at(-1) : "-"} | ${xs.filter((x) => x.ready == null).length} | ${xs.reduce((s2, x) => s2 + x.recovered, 0)} |`;
      }),
      "",
      ...ups.filter((x) => /flood|decoy|delete|inflight|crash|restore/.test(x.reason)).map((x) => `- ${x.at} ${x.res} ${x.reason}: ready after ${x.ready ?? "never"} s, ${x.recovered} swaps recovered`),
      "",
      "## Decoys and dust",
      "",
      `Swaps with decoy locks (same hash lock, smaller amount): ${JSON.stringify(decoyStat)}. Escrow dust locks (<= 1000 units) claimed by honest resolvers, with the gas they paid for it: ${JSON.stringify(Object.fromEntries(Object.entries(dustGas).map(([k, v]) => [k, { claims: v.n, value: v.value.toString(), gas: fmtTok("ETH", v.gas) }])))}. Dust floods: ${JSON.stringify(S.floodTotal ?? {})}.`,
      "",
      ...S.decoyRuns.map((d) => `- decoys ${d.who} ${d.res} ${d.side}: ${d.n} decoys ${d.first ? "before" : "after"} the real lock, rollback ${d.kind}; user ${d.st}, own lock ${d.after}`),
      ...S.floods.map((f) => `- flood ${f.who} ${f.res}: ${f.ice} ROOT + ${f.evm} escrow dust locks (totals ${f.totalIce} / ${f.totalEvm}); listening again after ${f.ready ?? "never"} s`),
      "",
      ...(S.resFinal ? ["Final balances against the chains:", "", "| Resolver | ETH change | gas | USDC change | ROOT change | ROOT fees (approx.) |", "|---|---|---|---|---|---|", ...S.resFinal.map((r) => `| ${r.name} | ${fmtTok("ETH", r.dEth)} | ${fmtTok("ETH", r.gas)} | ${fmtTok("USDC", r.dUsdc)} | ${fmtRoot(r.dRoot)} | ${fmtRoot(r.fees)} |`), ""] : []),
      "## Malicious users, by mode and result",
      "",
      "| Mode: result | Count |",
      "|---|---|",
      ...evil.map(([k, v]) => `| ${k.slice(5)} | ${v} |`),
      "",
      "## Dishonest resolvers",
      "",
      ...S.evil.map((E) => `- ${E.name}: ${JSON.stringify(E.stats)}`),
      "",
      "## Faults injected",
      "",
      "| Fault | Count |",
      "|---|---|",
      ...[...faultCount.entries()].sort().map(([k, v]) => `| ${k} | ${v} |`),
      "",
      `Restarts with a stale state-file lock left in place (taken over by the resolver): ${S.staleLocksLeft ?? 0}. Reorganizations ${S.reorgs ?? 0} (seen by the follower ${S.reorgsSeen}); transactions censored by the proxy ${S.censoredCount ?? 0}; relay B lies ${S.lies ?? 0}, stale answers ${S.staleServed ?? 0}, withheld submissions ${S.withheldSubmits ?? 0}; escrow solvency checks ${S.solvencyChecks ?? 0}.`,
      "",
      "## IceRoot API requests per client",
      "",
      rateTable(),
      "",
      "## Violations",
      "",
      `${violations.length} in all: ${JSON.stringify(vk)}`,
      "",
      ...violations.map((v) => `- ${v.at} ${v.kind} ${v.who}: ${v.detail}${v.faults ? ` [faults active: ${v.faults}]` : ""}`),
      "",
      "## Observations",
      "",
      `${observations.length} in all: ${JSON.stringify(ok)}`,
      "",
      ...observations.slice(0, 200).map((v) => `- ${v.at} ${v.kind} ${v.who}: ${v.detail}`),
      "",
    ];
    writeFileSync(SUMMARY, lines.join("\n"));
    if (final) {
      log("========== SUMMARY ==========");
      for (const l of lines.slice(0, 60)) if (l) log(l);
    }
  } catch (e) {
    dbg("summary", e.stack);
  }
}

function stopAll() {
  S.stopping = true;
  for (let i = 0; i < (S.res?.length ?? 0); i++) killResolver(i);
  for (const b of S.board ?? []) {
    try {
      b.close();
    } catch {
      /* closed */
    }
  }
  S.proxy?.close();
  S.core?.close();
}

process.on("SIGINT", () => {
  log("interrupted");
  writeSummary(true);
  stopAll();
  process.exit(130);
});
process.on("SIGTERM", () => {
  log("terminated");
  writeSummary(true);
  stopAll();
  process.exit(143);
});
process.on("SIGUSR2", () => {
  log("final checks requested (SIGUSR2)");
  finalChecks().then(() => writeSummary(false), (e) => log(`final checks: ${e.stack}`));
});
process.on("unhandledRejection", (e) => dbg("unhandled", e?.stack ?? String(e)));

main().catch((e) => {
  log(`FATAL ${e.stack}`);
  writeSummary(true);
  stopAll();
  process.exit(1);
});
