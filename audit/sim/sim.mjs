// Live adversarial simulation of Tidelock swaps on local networks.
//
// A real IceRoot devnet, a local EVM node (hardhat) and an in-process board relay. One honest
// resolver runs as a child process (src/resolver/bot.mjs, so it can be killed with SIGKILL and
// restarted from its state file), one malicious resolver runs in this process, and actors are
// spawned in rounds: honest sellers and buyers (ETH and USDC, through src/client/swap.mjs, the code
// the web app uses) and malicious users. Faults are injected between and during rounds: resolver
// kills (including one aimed at a lock transaction in flight on a congested chain), board relay
// restarts, EVM time warps, IceRoot API hangs and EVM RPC outages for the resolver, users that go
// offline. Invariants are checked per actor, per round and every minute.
//
// Usage:
//   node audit/sim/sim.mjs [--seed N] [--spawn-minutes 35] [--drain-minutes 85] [--round-gap 40]
//                          [--devnet /tmp/audit-sim-devnet] [--rpc http://127.0.0.1:8645]
//                          [--work /tmp/audit-sim-work] [--no-skew] [--smoke]
//
// The seed fixes every random choice the simulation makes (actors, modes, amounts, faults, their
// delays). Chain timing is not reproducible to the second, so a replay with the same seed gives the
// same scenario, not the same interleaving.
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createPublicClient, createWalletClient, decodeEventLog, http as viemHttp, keccak256, parseTransaction, toBytes, toFunctionSelector } from "viem";
import { mnemonicToAccount, privateKeyToAccount } from "viem/accounts";
import { advance, createMarket, manualSigner, requestQuotes, takeQuote, hashLockOf } from "../../src/client/swap.mjs";
import { RelayPool, boardPublicKey, newBoardKey, signEvent } from "../../src/board/nostr.mjs";
import { KIND, TOPIC, makeAnnounce, makeLocked, makeQuote, makeRequest, makeTake, marketTag, readQuote, readRequest, readTake } from "../../src/board/events.mjs";
import { ERC20_ABI, ESCROW_ABI, NATIVE, ensureAllowance, evmNow, isNative, readEvmLock, tokenBalance } from "../../src/evm.mjs";
import { IceRootApi, readLockAgreed, statusAgreed } from "../../src/iceroot/api.mjs";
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
const SPAWN_MIN = Number(arg("--spawn-minutes", SMOKE ? "1" : "35"));
const DRAIN_MIN = Number(arg("--drain-minutes", SMOKE ? "30" : "75"));
const ROUND_GAP_S = Number(arg("--round-gap", "40"));
const DEVNET = arg("--devnet", "/tmp/audit-sim-r3-devnet");
const RPC = arg("--rpc", "http://127.0.0.1:8646");
const WORK = arg("--work", "/tmp/audit-sim-r3-work");
const SKEW = !flag("--no-skew") && !SMOKE;
const HERE = fileURLToPath(new URL(".", import.meta.url));
const ROOT_DIR = fileURLToPath(new URL("../../", import.meta.url));
const RUN_LOG = join(HERE, SMOKE ? "smoke.log" : "run.log");

// Timing for the devnet: 8-second blocks, finality about 90 blocks behind the tip, the escrow's
// 30-minute minimum lock. The same inequalities as DEFAULT_TIMING hold (see test/protocol.test.mjs):
//   sell: iceLong*8 (3600 s) >= evmShort + safety (2460 s) + the wait for finality
//   buy:  evmLong (2700 s) >= iceShort*8 + safety (2040 s) + the resolver's time to lock
const TIMING = {
  blockSeconds: 8, iceLongBlocks: 450, iceShortBlocks: 180, evmLongSeconds: 2700, evmShortSeconds: 1860,
  safetySeconds: 600, revealMarginSeconds: 300, finalityMarginBlocks: 10, orderLockWindowSeconds: 300,
};
const PRICES = { ETH: { sell: 10n ** 14n, buy: 104n * 10n ** 12n }, USDC: { sell: 250_000n, buy: 260_000n } };
const EVIL_LURE = { sell: 103n, buy: 97n }; // percent of the honest price when the malicious resolver wants the trade
const EVIL_POOR = { sell: 95n, buy: 105n };

// ---------------------------------------------------------------- small helpers

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nowS = () => Math.floor(Date.now() / 1000);
const T0 = Date.now();
const hhmmss = () => new Date().toISOString().slice(11, 19);
const elapsed = () => `${Math.floor((Date.now() - T0) / 60000)}m`;
const big = (x) => (x == null ? 0n : typeof x === "bigint" ? x : typeof x === "object" ? BigInt(x.value ?? x.amount ?? 0) : BigInt(x));
const fmtRoot = (u) => `${u < 0n ? "-" : ""}${Root.format(u < 0n ? -u : u, 4)}R`;
const fmtTok = (sym, u) => (sym === "ETH" ? `${u < 0n ? "-" : ""}${Root.format(u < 0n ? -u : u, 6)}ETH` : `${(Number(u) / 1e6).toFixed(2)}USDC`);
const short = (h) => String(h ?? "").replace(/^0x/, "").slice(0, 8);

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
mkdirSync(WORK, { recursive: true });
writeFileSync(RUN_LOG, "");
const DEBUG = join(WORK, "debug.log");
function log(line) {
  const l = `[${hhmmss()} ${elapsed()}] ${line}`;
  appendFileSync(RUN_LOG, `${l}\n`);
  console.log(l);
}
function dbg(...a) {
  appendFileSync(DEBUG, `${new Date().toISOString()} ${a.map((x) => (typeof x === "string" ? x : JSON.stringify(x, (k, v) => (typeof v === "bigint" ? v.toString() : v)))).join(" ")}\n`);
}

// ---------------------------------------------------------------- findings bookkeeping

const violations = []; // { kind, who, detail }
const observations = []; // weaker: not an invariant break, worth a finding
function violation(kind, who, detail) {
  violations.push({ kind, who, detail, at: elapsed() });
  log(`!! VIOLATION ${kind} ${who}: ${detail}`);
}
const seen = new Set();
const once = (key) => (seen.has(key) ? false : (seen.add(key), true));
function observe(kind, who, detail) {
  observations.push({ kind, who, detail, at: elapsed() });
  log(`.. OBSERVED ${kind} ${who}: ${detail}`);
}
const outcomes = new Map(); // outcome label -> count
const bump = (k) => outcomes.set(k, (outcomes.get(k) ?? 0) + 1);

// ---------------------------------------------------------------- the network proxy (per-client source address, faults)

const manifest = JSON.parse(readFileSync(join(DEVNET, "devnet.json"), "utf8"));
const networkFile = join(DEVNET, "genesis/crypto/network.json");
const netJson = readFileSync(networkFile, "utf8");
const NET = JSON.parse(netJson);
const ICE_HOST = manifest.nodes[0].address;
const ICE_PORT = NET.ports.api;
const ICE_API = `http://${ICE_HOST}:${ICE_PORT}/api`;
const RPC_URL = new URL(RPC);

const LOCK_SELECTOR = toFunctionSelector("lock(address,address,uint256,bytes32,uint64)");

function startProxy() {
  const clients = new Map();
  let n = 0;
  const client = (name) => {
    let c = clients.get(name);
    if (!c) {
      n++;
      c = { name, ip: `127.0.${20 + Math.floor(n / 250)}.${1 + (n % 250)}`, mode: "ok", hook: null, rotate: null, stats: { req: 0, r429: 0, err: 0, dropped: 0, hung: 0 } };
      clients.set(name, c);
    }
    return c;
  };
  const forward = (kind, c, rest, body, headers) =>
    new Promise((resolve) => {
      const target = kind === "c" ? { host: ICE_HOST, port: ICE_PORT } : { host: RPC_URL.hostname, port: Number(RPC_URL.port) };
      const out = http.request(
        { host: target.host, port: target.port, path: rest, method: "POST", localAddress: kind === "c" ? (c.rotate ? c.rotate[c.stats.req % c.rotate.length] : c.ip) : undefined, headers: { "content-type": headers["content-type"] ?? "application/json", "content-length": body.length } },
        (r) => {
          const parts = [];
          r.on("data", (d) => parts.push(d));
          r.on("end", () => resolve({ status: r.statusCode, type: r.headers["content-type"], body: Buffer.concat(parts) }));
        },
      );
      out.on("error", (e) => resolve({ status: 502, type: "application/json", body: Buffer.from(JSON.stringify({ message: `proxy: ${e.message}` })) }));
      out.end(body);
    });
  const server = http.createServer((req, res) => {
    const mm = /^\/(c|e)\/([^/]+)(\/.*)?$/.exec(req.url);
    if (!mm) {
      res.writeHead(404);
      return res.end();
    }
    const [, kind, name, rest = "/"] = mm;
    const c = client(`${kind}:${name}`);
    const chunks = [];
    req.on("data", (d) => chunks.push(d));
    req.on("end", async () => {
      const body = Buffer.concat(chunks);
      c.stats.req++;
      if (c.mode === "hang") {
        c.stats.hung++;
        const until = Date.now() + 30_000;
        while (c.mode === "hang" && Date.now() < until && !res.destroyed) await sleep(250);
        if (c.mode === "hang" || res.destroyed) return res.destroy();
      }
      if (c.mode === "drop") {
        c.stats.dropped++;
        res.writeHead(503, { "content-type": "application/json" });
        return res.end(JSON.stringify({ message: "proxy: unavailable" }));
      }
      if (c.hook && (await c.hook(body, res, (b) => forward(kind, c, rest, b, req.headers))) === "handled") return;
      const r = await forward(kind, c, rest, body, req.headers);
      if (r.status === 429) c.stats.r429++;
      if (r.status >= 500) c.stats.err++;
      if (res.destroyed) return;
      res.writeHead(r.status, { "content-type": r.type ?? "application/json" });
      res.end(r.body);
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => {
    const base = `http://127.0.0.1:${server.address().port}`;
    resolve({ ice: (name) => (client(`c:${name}`), `${base}/c/${name}/api`), evm: (name) => (client(`e:${name}`), `${base}/e/${name}/`), client, clients, close: () => server.close() });
  }));
}

// ---------------------------------------------------------------- JSON-RPC to the EVM node

async function rpc(method, params = []) {
  const r = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const j = await r.json();
  if (j.error) throw new Error(`${method}: ${j.error.message}`);
  return j.result;
}

// ---------------------------------------------------------------- main

const HH = [0, 1, 2].map((i) => `0x${Buffer.from(mnemonicToAccount("test test test test test test test test test test test junk", { addressIndex: i }).getHdKey().privateKey).toString("hex")}`);
const [DEPLOYER, RES_EVM_KEY, EVIL_EVM_KEY] = HH;
const addrOf = (k) => privateKeyToAccount(k).address;
const chainEvm = { id: 31337, name: "local", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } };
const pub = createPublicClient({ chain: chainEvm, transport: viemHttp(RPC, { timeout: 30_000 }), pollingInterval: 500 });
const walletOf = (k) => createWalletClient({ chain: chainEvm, transport: viemHttp(RPC, { timeout: 30_000 }), account: privateKeyToAccount(k) });
const evmOf = (k) => ({ pub, wallet: walletOf(k), account: privateKeyToAccount(k) });

const S = {}; // shared state

// Node's WebSocket fires "error" but no "close" when a connection cannot be established, and
// RelayPool only reconnects on "close": after one failed attempt it never tries again (see
// findings). The simulation's own board connections get this shim so the run can go on; the
// honest resolver (a separate process, unmodified) is restarted after each relay restart instead.
class ShimWebSocket extends WebSocket {
  constructor(url) {
    super(url);
    let opened = false;
    let closed = false;
    this.addEventListener("open", () => (opened = true));
    this.addEventListener("close", () => (closed = true));
    this.addEventListener("error", () => {
      if (opened) return;
      setTimeout(() => {
        if (closed) return;
        closed = true;
        const f = this.onclose;
        this.onclose = null;
        f?.({ code: 1006 });
      }, 100);
    });
  }
}
const newPool = (urls) => new RelayPool(urls, { WebSocketImpl: ShimWebSocket });

async function main() {
  log(`seed ${SEED}; spawn ${SPAWN_MIN} min, drain up to ${DRAIN_MIN} min, a round every ~${ROUND_GAP_S} s; devnet ${DEVNET} (${ICE_API}), EVM ${RPC}, work dir ${WORK}`);
  log(`timing ${JSON.stringify(TIMING)}`);
  S.proxy = await startProxy();
  const core = await loadCore();
  S.core = core;
  const chain = core.loadChain({ network: netJson, chainId: NET.chainId, genesisHash: manifest.genesisHash });
  S.chain = chain;
  S.hrp = NET.hrp;
  const mon = new IceRootApi(S.proxy.ice("monitor"));
  S.mon = mon;

  // -------- wait for IceRoot finality to run steadily
  for (;;) {
    const t = await mon.status();
    if (t.finalizedHeight != null && t.finalizedHeight > 1 && t.height - t.finalizedHeight < 200) {
      log(`IceRoot at height ${t.height}, finalized ${t.finalizedHeight} (lag ${t.height - t.finalizedHeight} blocks)`);
      break;
    }
    log(`waiting for IceRoot finality (height ${t.height}, finalized ${t.finalizedHeight})`);
    await sleep(30_000);
  }

  // -------- keys
  const wallets = JSON.parse(readFileSync(join(DEVNET, "genesis/wallets.json"), "utf8"));
  const bank = core.keyFromSeed(chain, wallets.accounts[0].seed);
  const phrase = core.call("phraseGenerate");
  const key = (i) => core.keyFromPhrase(chain, phrase, { index: i });
  S.keys = { resolver: key(0), evil: key(1), evilAlt: key(2) };
  const N_USERS = SMOKE ? 12 : 230;
  S.userKeys = Array.from({ length: N_USERS }, (_, i) => key(10 + i));
  S.nextUser = 0;

  // -------- EVM: contracts and balances
  await rpc("evm_setAutomine", [false]);
  await rpc("evm_setIntervalMining", [2000]);
  S.evmOffset0 = Number((await pub.getBlock()).timestamp) - nowS();
  const art = (n) => JSON.parse(readFileSync(join(ROOT_DIR, `build/contracts/${n}.json`), "utf8"));
  S.art = art;
  const dep = walletOf(DEPLOYER);
  S.deployerTx = mutex();
  const deploy = async (n, args) => (await pub.waitForTransactionReceipt({ hash: await dep.deployContract({ abi: art(n).abi, bytecode: art(n).bytecode, args }) })).contractAddress;
  S.usdc = await deploy("MockToken", ["USD Coin", "USDC", 6]);
  S.oracle = await deploy("MockSanctions", []);
  S.escrow = await deploy("SwapEscrow", [S.oracle, [NATIVE, S.usdc], [5n * 10n ** 18n, 50_000n * 10n ** 6n]]);
  S.escrow2 = await deploy("SwapEscrow", [S.oracle, [NATIVE, S.usdc], [5n * 10n ** 18n, 50_000n * 10n ** 6n]]); // "a different contract"
  S.mint = (to, amount) => S.deployerTx(async () => pub.waitForTransactionReceipt({ hash: await dep.writeContract({ address: S.usdc, abi: art("MockToken").abi, functionName: "mint", args: [to, amount] }) }));
  S.resEvm = addrOf(RES_EVM_KEY);
  S.evilEvm = addrOf(EVIL_EVM_KEY);
  await S.mint(S.resEvm, 1_000_000n * 10n ** 6n);
  await S.mint(S.evilEvm, 500_000n * 10n ** 6n);
  S.fromBlock = Number(await pub.getBlockNumber());
  S.tokens = { ETH: NATIVE, USDC: S.usdc };
  S.symOf = (t) => (isNative(t) ? "ETH" : "USDC");
  log(`escrow ${S.escrow}, second escrow ${S.escrow2}, USDC ${S.usdc}`);

  // -------- IceRoot funding
  {
    const outs = [
      { address: S.keys.resolver.address, amount: Root.parse("60000") },
      { address: S.keys.evil.address, amount: Root.parse("20000") },
      { address: S.keys.evilAlt.address, amount: Root.parse("10") },
      ...S.userKeys.map((k) => ({ address: k.address, amount: Root.parse("150") })),
    ];
    let fee = null;
    for (let i = 0; i < outs.length; i += 30) {
      const acc = await mon.account(bank.address);
      const t = core.transfer(chain, bank, acc.nextNonce, await mon.buildContext(), outs.slice(i, i + 30));
      fee ??= t.fee;
      await mon.submit(t.bytes);
    }
    log(`funding ${outs.length} IceRoot accounts (one transfer's fee: ${JSON.stringify(fee)})`);
    const last = outs[outs.length - 1].address;
    for (let i = 0; ; i++) {
      if ((await mon.balance(last)) > 0n && (await mon.balance(S.keys.resolver.address)) > 0n) break;
      if (i > 60) throw new Error("funding never landed");
      await sleep(8000);
    }
  }

  // -------- the EVM follower: gas per address, and every escrow lock
  S.gas = new Map();
  S.locks = new Map(); // lockId -> {escrow, sender, recipient, token, amount, hashLock, expiry, state, block}
  S.scanned = S.fromBlock;
  S.follow = mutex();
  S.resInit = {
    eth: await pub.getBalance({ address: S.resEvm }), usdc: await tokenBalance(pub, S.usdc, S.resEvm), root: await mon.balance(S.keys.resolver.address),
  };
  S.scanned = Number(await pub.getBlockNumber());
  setInterval(() => followEvm().catch((e) => dbg("follower", e.message)), 2000);

  // -------- board relay
  S.board = await startRelay({ port: 0 });
  S.boardPort = S.board.port;
  S.market = { iceGenesis: manifest.genesisHash, evmChainId: 31337, escrow: S.escrow };

  // -------- honest resolver (child process)
  S.resCfgFile = join(WORK, "resolver-config.json");
  S.resState = join(WORK, "resolver.json");
  const resolverCfg = {
    name: "sim resolver", stateFile: S.resState, pollMs: 4000, quoteTtlSeconds: 90, announceEverySeconds: 60, announceTtlSeconds: 600,
    board: { relays: [S.board.url] },
    ice: { relays: [S.proxy.ice("resA"), S.proxy.ice("resB")], network: networkFile, chainId: NET.chainId, genesisHash: manifest.genesisHash },
    evm: { chainId: 31337, rpcUrl: S.proxy.evm("res"), escrow: S.escrow, fromBlock: S.fromBlock, minConfirmations: 2 },
    markets: [
      { token: NATIVE, symbol: "ETH", decimals: 18, gasReserve: (10n ** 17n).toString(), pricing: { source: "fixed", sellPricePerRoot: PRICES.ETH.sell.toString(), buyPricePerRoot: PRICES.ETH.buy.toString() }, limits: { minRoot: Root.parse("1").toString(), maxRoot: Root.parse("10000").toString() } },
      { token: S.usdc, symbol: "USDC", decimals: 6, pricing: { source: "fixed", sellPricePerRoot: PRICES.USDC.sell.toString(), buyPricePerRoot: PRICES.USDC.buy.toString() }, limits: { minRoot: Root.parse("1").toString(), maxRoot: Root.parse("10000").toString() } },
    ],
    rootReserve: Root.parse("10").toString(), risk: { failClosed: true }, timing: TIMING,
  };
  writeFileSync(S.resCfgFile, JSON.stringify(resolverCfg, null, 1));
  // The resolver's first IceRoot relay stands for a node it runs itself (as config/resolver.sepolia.example.json
  // lists one): no per-client limit, modelled by spreading its requests over 32 source addresses. The second
  // stands for a public relay with the devnet's limit of 300 requests a minute per client.
  S.proxy.client("c:resA").rotate = Array.from({ length: 32 }, (_, i) => `127.0.9.${10 + i}`);
  // r3 asks every relay for the tip and for locks before acting, so the second relay carries as much as
  // the first: it gets 4 source addresses here, and its requests per minute are reported against the
  // 300-a-minute budget a public relay gives one client.
  S.proxy.client("c:resB").rotate = Array.from({ length: 4 }, (_, i) => `127.0.8.${10 + i}`);
  S.resEnv = { ...process.env, RESOLVER_EVM_KEY: RES_EVM_KEY, RESOLVER_ICE_PHRASE: phrase };
  S.resLog = openSync(join(WORK, "resolver.log"), "a");
  startHonestResolver();

  // -------- users' view of the market
  const cfg = { ice: { genesisHash: manifest.genesisHash, hrp: S.hrp }, evm: { chainId: 31337, escrow: S.escrow, fromBlock: S.fromBlock, minConfirmations: 2 }, timing: TIMING };
  S.honestPool = newPool([S.board.url]);
  S.evilUserPool = newPool([S.board.url]);
  await S.honestPool.ready();
  await S.evilUserPool.ready();
  const userRisk = makeRiskChecker({ pub, escrow: S.escrow, listed: riskIndex(JSON.parse(readFileSync(join(ROOT_DIR, "data/risk-list.json"), "utf8")).entries) });
  S.marketH = createMarket(cfg, { pool: S.honestPool, evmPub: pub, ice: mon, risk: userRisk });
  S.marketM = createMarket(cfg, { pool: S.evilUserPool, evmPub: pub, ice: mon, risk: null });

  // -------- malicious resolver (in process)
  S.evil = await startEvilResolver();

  for (let i = 0; ; i++) {
    const rs = S.marketH.resolvers().map((a) => a.evm.toLowerCase());
    if (rs.includes(S.resEvm.toLowerCase()) && rs.includes(S.evilEvm.toLowerCase())) break;
    if (i > 60) throw new Error("the resolvers never showed up in the registry");
    await sleep(2000);
  }
  log(`both resolvers in the registry: honest ${S.resEvm}, malicious ${S.evilEvm}`);
  setInterval(() => monitor().catch((e) => dbg("monitor", e.stack)), 60_000);

  // -------- rounds
  const spawnUntil = Date.now() + SPAWN_MIN * 60_000;
  let r = 0;
  const rounds = [];
  while (Date.now() < spawnUntil) {
    r++;
    rounds.push(runRound(r));
    await sleep((ROUND_GAP_S + between(-10, 10)) * 1000);
  }
  log(`spawn phase over after ${r} rounds; draining`);
  const drainUntil = Date.now() + DRAIN_MIN * 60_000;
  while (Date.now() < drainUntil && S.liveActors.size) {
    await sleep(30_000);
    if (Date.now() % 300_000 < 30_000) log(`draining: ${S.liveActors.size} actors still running: ${[...S.liveActors].slice(0, 12).join(" ")}`);
  }
  if (S.liveActors.size) violation("TIMEOUT", "drain", `${S.liveActors.size} actors did not finish: ${[...S.liveActors].join(" ")}`);
  await Promise.race([Promise.all(rounds), sleep(5000)]);

  if (SKEW) await skewScenario();

  await finalChecks();
  summary(r);
  stopAll();
  process.exit(0);
}

// ---------------------------------------------------------------- the EVM follower

async function followEvm() {
  return S.follow(async () => {
    const tip = Number(await pub.getBlockNumber());
    for (let b = S.scanned + 1; b <= tip; b++) {
      const blk = await pub.getBlock({ blockNumber: BigInt(b), includeTransactions: true });
      for (const tx of blk.transactions) {
        const rc = await pub.getTransactionReceipt({ hash: tx.hash });
        const k = tx.from.toLowerCase();
        S.gas.set(k, (S.gas.get(k) ?? 0n) + rc.gasUsed * rc.effectiveGasPrice);
        for (const lg of rc.logs) {
          const esc = lg.address.toLowerCase();
          if (esc !== S.escrow.toLowerCase() && esc !== S.escrow2.toLowerCase()) continue;
          let ev;
          try {
            ev = decodeEventLog({ abi: ESCROW_ABI, data: lg.data, topics: lg.topics });
          } catch {
            continue;
          }
          const id = ev.args.lockId;
          if (ev.eventName === "Locked") S.locks.set(id, { escrow: esc, ...ev.args, expiry: Number(ev.args.expiry), state: 1, block: b, lockTx: tx.hash });
          else if (ev.eventName === "Claimed") Object.assign(S.locks.get(id) ?? {}, { state: 2, secret: ev.args.secret, closedBy: tx.from });
          else if (ev.eventName === "Refunded") Object.assign(S.locks.get(id) ?? {}, { state: 3, closedBy: tx.from });
        }
      }
      S.scanned = b;
    }
  });
}
const gasOf = (a) => S.gas.get(a.toLowerCase()) ?? 0n;

// ---------------------------------------------------------------- the honest resolver process

function startHonestResolver() {
  if (S.resProc && S.resProc.exitCode === null && !S.resProc.killed) throw new Error("the honest resolver is already running");
  const p = spawn(process.execPath, [join(ROOT_DIR, "src/resolver/bot.mjs"), S.resCfgFile], { cwd: ROOT_DIR, env: S.resEnv, stdio: ["ignore", S.resLog, S.resLog] });
  S.resProc = p;
  S.resUp = true;
  p.on("exit", (code, sig) => {
    if (S.resProc === p) S.resUp = false;
    dbg("resolver exit", code, sig);
  });
}
function killHonestResolver() {
  if (S.resProc) {
    S.resProc.kill("SIGKILL");
    S.resProc = null;
    S.resUp = false;
  }
}
const resolverState = () => {
  try {
    return JSON.parse(readFileSync(S.resState, "utf8"));
  } catch {
    return {};
  }
};

// ---------------------------------------------------------------- accounts

const N_FUNDED = () => S.userKeys.length;
async function newAccount(kind) {
  const i = S.nextUser++;
  if (i >= N_FUNDED()) throw new Error("out of funded IceRoot keys");
  const iceKey = S.userKeys[i];
  const evmKey = keccak256(toBytes(`tidelock-sim/${SEED}/${kind}/${i}`));
  const evmAddr = addrOf(evmKey);
  await rpc("hardhat_setBalance", [evmAddr, "0x" + (20n * 10n ** 18n).toString(16)]);
  await S.mint(evmAddr, 5000n * 10n ** 6n);
  const ice = new IceRootApi(S.proxy.ice(`${kind}${i}`));
  return { i, iceKey, iceAddr: iceKey.address, evmKey, evmAddr, evm: evmOf(evmKey), ice, signer: mySigner(iceKey, ice) };
}

/** keySigner from src/client/swap.mjs, with the fees of what it signs kept for the balance checks. */
function mySigner(key, ice) {
  const one = mutex();
  const fees = [];
  const send = (build, checkFee = false) => one(async () => {
    const acc = await ice.account(key.address);
    const signed = build(acc.nextNonce, await ice.buildContext());
    if (checkFee && signed.fee != null && (acc.rootBalance ?? 0n) < BigInt(signed.fee)) throw new Error("not enough ROOT for the claim fee");
    await ice.submit(signed.bytes);
    fees.push(big(signed.fee));
    return signed;
  });
  const { core, chain } = S;
  return {
    address: key.address, manual: false, fees,
    lock: async ({ recipient, amount, hashLock, expiryHeight }) => (await send((n, ctx) => core.htlcLock(chain, key, n, ctx, { recipient, amount, hashLock, expiryHeight }))).lockId,
    claim: async ({ lockId, secret }) => (await send((n, ctx) => core.htlcClaim(chain, key, n, ctx, { lockId, secret }), true)).id,
    refund: async ({ lockId }) => (await send((n, ctx) => core.htlcRefund(chain, key, n, ctx, { lockId }))).id,
  };
}

async function balances(a) {
  await followEvm();
  return { root: await a.ice.balance(a.iceAddr), eth: await pub.getBalance({ address: a.evmAddr }), usdc: await tokenBalance(pub, S.usdc, a.evmAddr), gas: gasOf(a.evmAddr) };
}

// The market's iceStatus and iceLock close over the relays it was made with: rebind them to the
// actor's own client, or every actor shares one client's rate budget (as happened in the run in
// run.log, see findings.md).
const marketFor = (base, ice) => ({ ...base, ice, iceAll: [ice], iceStatus: () => statusAgreed([ice], { maxSpread: 30 }), iceLock: (id) => readLockAgreed([ice], id) });

// ---------------------------------------------------------------- rounds

S.liveActors = new Set();
let actorSeq = 0;

const HONEST_KINDS = [["sell-ETH", 3], ["sell-USDC", 3], ["buy-ETH", 3], ["buy-USDC", 3]];
const EVIL_USER_MODES = [
  ["lock_never_claim", 3], ["claim_last_moment", 3], ["reuse_hash", 1], ["wrong_amount", 1], ["wrong_recipient", 1], ["wrong_hash", 1],
  ["short_expiry", 1], ["spam", 1], ["take_never_lock", 1], ["fake_take", 1.5], ["double_lock", 1], ["disappear", 1.5],
];
const FAULTS = [["none", 6], ["kill_resolver", 2.5], ["relay_restart", 1.5], ["evm_warp", 1.5], ["ice_hang_resolver", 1.5], ["evm_outage_resolver", 1], ["kill_inflight_lock", 0.6]];

async function runRound(r) {
  const tag = `R${String(r).padStart(2, "0")}`;
  const specs = [];
  const nHonest = SMOKE ? 2 : between(1, 3);
  const nEvil = SMOKE ? 0 : between(0, 2);
  for (let i = 0; i < nHonest; i++) {
    const [side, sym] = weighted(HONEST_KINDS).split("-");
    const amount = chance(0.2) ? Root.parse(`${between(1, 30)}.${between(1, 9)}`) : Root.parse(String(between(1, 40)));
    const offline = chance(0.07) ? between(33, 40) * 60 : chance(0.2) ? between(60, 900) : 0;
    specs.push({ honest: true, side, sym, amount, manual: side === "sell" && chance(0.2), offline, offlineAfter: between(0, 600) });
  }
  for (let i = 0; i < nEvil; i++) {
    const mode = weighted(EVIL_USER_MODES);
    const [side, sym] = weighted(HONEST_KINDS).split("-");
    specs.push({ honest: false, mode, side, sym, amount: Root.parse(String(between(1, 40))) });
  }
  let fault = SMOKE ? "none" : weighted(FAULTS);
  if ([8, 22, 36].includes(r)) fault = "kill_inflight_lock"; // a few sure attempts at the in-flight window
  if (fault === "evm_warp" && S.drift >= 300) fault = "none";
  if (["kill_resolver", "kill_inflight_lock", "relay_restart"].includes(fault) && S.resBusy) fault = "none"; // never two faults on the resolver at once
  if (fault === "kill_inflight_lock" && S.inflightArmed) fault = "none";
  const desc = specs.map((s) => (s.honest ? `H:${s.side}-${s.sym} ${fmtRoot(s.amount)}${s.manual ? " wallet" : ""}${s.offline ? ` offline${s.offline}s` : ""}` : `M:${s.mode} ${s.side}-${s.sym} ${fmtRoot(s.amount)}`)).join(" | ");
  log(`${tag} spawn ${desc} | fault ${fault}`);
  const runs = specs.map((s) => {
    const id = `${s.honest ? "H" : "M"}${++actorSeq}`;
    S.liveActors.add(id);
    const p = (s.honest ? honestActor(tag, id, s) : evilUserActor(tag, id, s)).catch((e) => ({ id, outcome: "crashed", detail: e.stack?.split("\n").slice(0, 3).join(" / ") }));
    return p.then((res) => {
      S.liveActors.delete(id);
      log(`${tag} ${id} done: ${res.outcome}${res.detail ? ` (${res.detail})` : ""}`);
      return { ...res, id };
    });
  });
  const f = injectFault(tag, fault).catch((e) => log(`${tag} fault ${fault} failed: ${e.message}`));
  const results = await Promise.all(runs);
  await f;
  const vBefore = violations.length;
  for (const x of results) {
    if (x.outcome === "crashed") observe("ACTOR-ERROR", `${tag} ${x.id}`, x.detail);
  }
  log(`${tag} close ${results.map((x) => `${x.id} ${x.outcome}${x.detail ? ` (${x.detail})` : ""}`).join(" | ")}${violations.length > vBefore ? ` | ${violations.length - vBefore} violation(s)` : ""}`);
}

// ---------------------------------------------------------------- faults

S.drift = 0;
async function injectFault(tag, fault) {
  if (fault === "none") return;
  const onResolver = ["kill_resolver", "kill_inflight_lock", "relay_restart"].includes(fault);
  if (onResolver) S.resBusy = true;
  try {
    await sleep(between(5, 120) * 1000);
    S.faultsActive = (S.faultsActive ?? 0) + 1;
    await injectFault2(tag, fault);
  } finally {
    S.faultsActive--;
    if (onResolver) S.resBusy = false;
  }
}
async function injectFault2(tag, fault) {
  if (fault === "kill_resolver") {
    const down = between(3, 45);
    killHonestResolver();
    log(`${tag} FAULT resolver killed (SIGKILL), back in ${down}s`);
    await sleep(down * 1000);
    startHonestResolver();
  } else if (fault === "relay_restart") {
    const down = between(1, 15);
    S.board.close();
    log(`${tag} FAULT board relay stopped (in-memory events lost), back in ${down}s`);
    await sleep(down * 1000);
    S.board = await startRelay({ port: S.boardPort });
    await sleep(20_000);
    if (S.resUp) {
      killHonestResolver();
      startHonestResolver();
      log(`${tag} the honest resolver is restarted by its operator: its board connection does not come back by itself`);
    }
  } else if (fault === "evm_warp") {
    const w = Math.min(between(15, 90), 360 - S.drift);
    if (w <= 0) return;
    await rpc("evm_increaseTime", [w]);
    await rpc("evm_mine", []);
    S.drift += w;
    log(`${tag} FAULT EVM time warped +${w}s (EVM now ${S.drift}s ahead of the wall clock)`);
  } else if (fault === "ice_hang_resolver") {
    const d = between(20, 120);
    const both = chance(0.4);
    S.proxy.client("c:resA").mode = "hang";
    if (both) S.proxy.client("c:resB").mode = "hang";
    log(`${tag} FAULT the resolver's IceRoot API ${both ? "(both relays)" : "(first relay)"} hangs for ${d}s`);
    await sleep(d * 1000);
    S.proxy.client("c:resA").mode = "ok";
    S.proxy.client("c:resB").mode = "ok";
  } else if (fault === "evm_outage_resolver") {
    const d = between(10, 60);
    S.proxy.client("e:res").mode = "drop";
    log(`${tag} FAULT the resolver's EVM RPC answers 503 for ${d}s`);
    await sleep(d * 1000);
    S.proxy.client("e:res").mode = "ok";
  } else if (fault === "kill_inflight_lock") {
    await killInflightLock(tag);
  }
}

// The resolver is killed right after it hands an escrow lock to the RPC, on a chain that is not
// including transactions at that moment (congestion), and restarted before the chain moves on.
S.inflightArmed = false;
async function killInflightLock(tag) {
  const c = S.proxy.client("e:res");
  S.inflightArmed = true;
  log(`${tag} FAULT armed: kill the resolver as its next escrow lock is in flight on a congested chain`);
  let fired = false;
  c.hook = async (body, res, fwd) => {
    if (fired) return;
    let msg;
    try {
      msg = JSON.parse(body.toString());
    } catch {
      return;
    }
    if (msg.method !== "eth_sendRawTransaction") return;
    let tx;
    try {
      tx = parseTransaction(msg.params[0]);
    } catch {
      return;
    }
    if (!tx.to || tx.to.toLowerCase() !== S.escrow.toLowerCase() || !String(tx.data).startsWith(LOCK_SELECTOR)) return;
    fired = true;
    await rpc("evm_setIntervalMining", [0]);
    const r = await fwd(body); // the node has the transaction in its pool; nothing is mined
    killHonestResolver();
    res.destroy();
    log(`${tag} FAULT fired: lock tx ${short(JSON.parse(r.body.toString()).result)} pending, resolver killed; restarting while the chain is stalled`);
    return "handled";
  };
  const until = Date.now() + 10 * 60_000;
  while (!fired && Date.now() < until) await sleep(500);
  c.hook = null;
  S.inflightArmed = false;
  if (!fired) return log(`${tag} FAULT kill_inflight_lock: no escrow lock in 10 min, disarmed`);
  await sleep(2000);
  startHonestResolver();
  await sleep(40_000); // the resolver's first ticks happen while the lock is still pending
  await rpc("evm_setIntervalMining", [2000]);
  await rpc("evm_mine", []);
  log(`${tag} FAULT chain moving again`);
}

// ---------------------------------------------------------------- honest users

async function honestActor(tag, id, spec) {
  const { side, sym, amount } = spec;
  const token = S.tokens[sym];
  const a = await newAccount("h");
  const before = await balances(a);
  const m = marketFor(S.marketH, a.ice);
  const who = `${tag} ${id}`;
  let rec;
  try {
    rec = await requestQuotes(m, { side, token, rootAmount: amount.toString(), userIce: a.iceAddr, userEvm: a.evmAddr, waitMs: 10_000 });
  } catch (e) {
    bump("honest:error");
    return { outcome: "request failed", detail: e.message };
  }
  if (rec.problems.length) dbg(who, "quote problems", rec.problems);
  S.honestHashes.push({ hashLock: rec.request.hashLock, at: nowS(), side, token, quotedByHonest: rec.quotes.some((x) => sameEvm(x.resolverEvm, S.resEvm)) });
  if (rec.state === "no_quote") {
    bump("honest:no_quote");
    return { outcome: "no_quote", detail: rec.problems.length ? `${rec.problems.length} rejected` : undefined };
  }
  const q = rec.quotes[0];
  const probs = checkQuoteAgainst(q, rec.request, S.hrp);
  if (probs.length) violation("BAD-QUOTE-TAKEN", who, `terms ${probs.join(",")}`);
  const cp = sameEvm(q.resolverEvm, S.resEvm) ? "R" : sameEvm(q.resolverEvm, S.evilEvm) ? `E:${S.evil.modeOf(rec.id)}` : "?";
  if (cp === "?") violation("UNKNOWN-RESOLVER", who, q.resolverEvm);
  const quoted = BigInt(q.tokenAmount);
  const expectPrice = quoteAmount(amount, PRICES[sym][side]);
  if (cp === "R" && quoted !== expectPrice) violation("PRICE", who, `honest resolver quoted ${quoted}, its price gives ${expectPrice}`);
  const signer = a.signer;
  const act = { evm: a.evm, iceSigner: spec.manual ? manualSigner(a.iceAddr) : signer };
  try {
    await takeQuote(m, rec, q, side === "sell" ? { iceSigner: act.iceSigner } : { evm: a.evm });
    if (spec.manual) {
      // the desktop wallet: the values the app shows, signed outside the app
      await signer.lock({ recipient: q.resolverIce, amount, hashLock: rec.request.hashLock, expiryHeight: rec.iceExpiryHeight });
    }
  } catch (e) {
    bump("honest:take_failed");
    return { outcome: "take failed", detail: `${cp} ${e.shortMessage ?? e.message}` };
  }
  dbg(who, "took", { cp, side, sym, amount, quoted, request: rec.id });
  const t0 = nowS();
  let offlineFrom = spec.offline ? t0 + spec.offlineAfter : Infinity;
  let stuck = null;
  let errors = 0;
  let lastState = "";
  for (;;) {
    const t = nowS();
    if (t >= offlineFrom && t < offlineFrom + spec.offline) {
      await sleep(10_000);
      continue;
    }
    try {
      await advance(m, rec, act);
      if (spec.manual && rec.state === "refund_due" && !rec.refundTx) rec.refundTx = await signer.refund({ lockId: rec.userLock });
      if (spec.manual && rec.refundTx && rec.state === "refund_due") rec.state = "refunding";
    } catch (e) {
      errors++;
      dbg(who, "advance error", e.shortMessage ?? e.message);
    }
    if (rec.state !== lastState) {
      dbg(who, rec.state, rec.next);
      lastState = rec.state;
    }
    if (["completed", "refunded"].includes(rec.state)) break;
    // The user claimed, the other side never claimed, and the user's own lock has expired: the
    // client keeps showing "claimed" and never offers the refund.
    if (rec.state === "claimed") {
      const s = await ownLockExpired(rec).catch(() => false);
      if (s) {
        stuck = s;
        break;
      }
    }
    const late = await pastDeadline(rec).catch(() => false);
    if (late) {
      violation("STUCK", who, `${rec.state} long after the user's own lock expired: ${rec.next}`);
      bump("honest:stuck");
      return { outcome: `stuck ${rec.state}`, detail: cp };
    }
    await sleep(between(8, 12) * 1000);
  }
  let outcome = rec.state;
  if (stuck) {
    observe("CLIENT-NO-REFUND", who, `${side}: the user claimed, ${cp} never claimed the user's lock; it expired and the client still shows "claimed" with no refund offered (${stuck})`);
    // recover by hand, as a user would with a wallet
    try {
      if (side === "sell") {
        await signer.refund({ lockId: rec.userLock });
        await waitFor(async () => (await a.ice.lock(rec.userLock))?.state === "refunded", 600);
      } else {
        const h = await a.evm.wallet.writeContract({ address: S.escrow, abi: ESCROW_ABI, functionName: "refund", args: [with0x(rec.userLock)] });
        await pub.waitForTransactionReceipt({ hash: h });
      }
      outcome = "claimed+self-refund";
    } catch (e) {
      outcome = "claimed, refund failed";
      violation("STUCK", who, `manual refund failed: ${e.message}`);
    }
  }
  bump(`honest:${outcome}@${cp[0]}`);
  const after = await balances(a);
  const detail = await checkHonestOutcome(who, side, sym, amount, quoted, rec, before, after, signer.fees, outcome);
  return { outcome: `${outcome}@${cp}`, detail: `${detail}${errors ? `, ${errors} errors` : ""}, ${Math.round((nowS() - t0) / 60)}min` };
}

async function ownLockExpired(rec) {
  if (rec.side === "sell") {
    const l = await S.mon.lock(rec.userLock);
    return l?.state === "open" && l.expiryFinal ? `ROOT lock ${short(rec.userLock)} expiry final` : false;
  }
  const l = await readEvmLock(pub, S.escrow, with0x(rec.userLock));
  return l?.state === 1 && (await evmNow(pub)) >= l.expiry ? `token lock ${short(rec.userLock)} expired` : false;
}

async function pastDeadline(rec) {
  if (!rec.userLock) return nowS() - rec.createdAt > 3600;
  if (rec.side === "sell") {
    const l = await S.mon.lock(rec.userLock);
    const tip = await S.mon.status();
    return l && tip.height > l.expiryHeight + 260; // finality (~110) and the refund's own inclusion, with slack
  }
  const l = await readEvmLock(pub, S.escrow, with0x(rec.userLock));
  return l && (await evmNow(pub)) > l.expiry + 1200;
}

async function checkHonestOutcome(who, side, sym, amount, quoted, rec, b, a, fees, outcome) {
  const dRoot = a.root - b.root;
  const gas = a.gas - b.gas;
  const dEth = a.eth - b.eth + gas; // what the swap moved, gas put back
  const dUsdc = a.usdc - b.usdc;
  const feeSum = fees.reduce((s, x) => s + x, 0n);
  const dTok = sym === "ETH" ? dEth : dUsdc;
  const other = sym === "ETH" ? dUsdc : dEth;
  let lockAmount = quoted;
  if (side === "sell" && rec.resolverLock) lockAmount = (await readEvmLock(pub, S.escrow, with0x(rec.resolverLock)))?.amount ?? quoted;
  const bad = [];
  const rootIs = (want) => {
    if (dRoot > want || dRoot < want - feeSum) bad.push(`ROOT moved ${fmtRoot(dRoot)}, expected ${fmtRoot(want)} less fees (signed fees ${fmtRoot(feeSum)})`);
  };
  if (other !== 0n) bad.push(`the other token moved ${other}`);
  if (outcome === "completed") {
    if (side === "sell") {
      rootIs(-amount);
      if (dTok < quoted) bad.push(`received ${fmtTok(sym, dTok)}, quoted ${fmtTok(sym, quoted)}`);
      if (dTok !== lockAmount) bad.push(`received ${dTok}, the resolver's lock held ${lockAmount}`);
    } else {
      rootIs(amount);
      if (dTok !== -quoted) bad.push(`paid ${fmtTok(sym, -dTok)}, quoted ${fmtTok(sym, quoted)}`);
    }
  } else if (outcome === "refunded") {
    rootIs(0n);
    if (dTok !== 0n) bad.push(`token balance moved ${dTok} on a refund`);
  } else if (outcome === "claimed+self-refund") {
    // the user ended with both sides: not a loss for the user
    if (side === "sell") rootIs(0n);
    else rootIs(amount);
    if (side === "sell" ? dTok < quoted : dTok !== 0n) bad.push(`token moved ${dTok}`);
  } else bad.push(`ended ${outcome}`);
  if (bad.length) violation("HONEST-USER-WORSE-OFF", who, `${side}-${sym} ${fmtRoot(amount)} ${outcome}: ${bad.join("; ")}`);
  const tokTxt = fmtTok(sym, dTok);
  return `ROOT ${dRoot >= 0n ? "+" : ""}${fmtRoot(dRoot)} ${dTok >= 0n ? "+" : ""}${tokTxt}${bad.length ? " BAD" : " ok"}`;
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

// ---------------------------------------------------------------- malicious users (against the honest resolver)

S.honestHashes = [];
S.evilUserNotes = []; // locks the resolver must never answer: { who, requestId, why }

async function honestQuoteFor(m, a, side, token, amount, waitMs = 10_000) {
  const rec = await requestQuotes(m, { side, token, rootAmount: amount.toString(), userIce: a.iceAddr, userEvm: a.evmAddr, waitMs });
  const q = rec.quotes.find((x) => sameEvm(x.resolverEvm, S.resEvm));
  return { rec, q };
}

async function evilUserActor(tag, id, spec) {
  const { mode, side, sym, amount } = spec;
  const token = S.tokens[sym];
  const who = `${tag} ${id}`;
  const a = await newAccount("m");
  const m = marketFor(S.marketM, a.ice);
  const done = (outcome, detail) => {
    bump(`evil:${mode}:${outcome}`);
    return { outcome: `${mode} ${outcome}`, detail };
  };

  if (mode === "spam") return spamRequests(who, a, done);
  if (mode === "reuse_hash") return reuseHash(who, a, m, done);

  const { rec, q } = await honestQuoteFor(m, a, side, token, amount);
  if (!q) return done("no honest quote");
  rec.quote = null;
  const o = { recipientIce: q.resolverIce, recipientEvm: q.resolverEvm };

  if (mode === "take_never_lock") return done("quoted, never locked");
  if (mode === "fake_take") {
    const fake = strip0x(keccak256(toBytes(`fake/${id}/${SEED}`)));
    rec.quote = q;
    await m.pool.publish(makeTake(rec.boardSecret, { request: rec.request, quote: q, lockId: fake }));
    S.fakeTakes.push({ who, requestId: rec.id, side, amount, quoted: q.tokenAmount, token });
    S.evilUserNotes.push({ who, requestId: rec.id, why: "fake take" });
    return done("TAKE with a lock id that does not exist");
  }

  const wrong = { wrong_amount: 1, wrong_recipient: 1, wrong_hash: 1, short_expiry: 1 }[mode];
  if (wrong) {
    rec.quote = q;
    let lockId;
    if (side === "sell") {
      const tip = await a.ice.status();
      lockId = await a.signer.lock({
        recipient: mode === "wrong_recipient" ? S.keys.evilAlt.address : q.resolverIce,
        amount: mode === "wrong_amount" ? amount - 10n ** 17n : amount,
        hashLock: mode === "wrong_hash" ? strip0x(keccak256(toBytes(`h/${id}`))) : rec.request.hashLock,
        expiryHeight: tip.height + (mode === "short_expiry" ? 200 : TIMING.iceLongBlocks),
      });
    } else {
      const expiry = (await evmNow(pub)) + (mode === "short_expiry" ? 1900 : TIMING.evmLongSeconds);
      const amt = mode === "wrong_amount" ? BigInt(q.tokenAmount) - 1n : BigInt(q.tokenAmount);
      await ensureAllowance(a.evm, token, S.escrow, amt);
      const h = await a.evm.wallet.writeContract({
        address: S.escrow, abi: ESCROW_ABI, functionName: "lock",
        args: [token, mode === "wrong_recipient" ? S.evilEvm : q.resolverEvm, amt, with0x(mode === "wrong_hash" ? strip0x(keccak256(toBytes(`h/${id}`))) : rec.request.hashLock), BigInt(expiry)],
        ...(isNative(token) ? { value: amt } : {}),
      });
      const rc = await pub.waitForTransactionReceipt({ hash: h });
      lockId = strip0x(decodeEventLog({ abi: ESCROW_ABI, ...rc.logs.find((l) => l.address.toLowerCase() === S.escrow.toLowerCase()) }).args.lockId);
    }
    await m.pool.publish(makeTake(rec.boardSecret, { request: rec.request, quote: q, lockId })).catch(() => {});
    S.evilUserNotes.push({ who, requestId: rec.id, why: mode });
    // wait 15 minutes: the honest resolver must not lock against this
    await sleep(15 * 60_000);
    const e = resolverState()[rec.id];
    if (e?.myLock) violation("RESOLVER-LOCKED-AGAINST-BAD-LOCK", who, `${mode}: the honest resolver locked ${short(e.myLock)}`);
    return done(e?.myLock ? "resolver LOCKED" : "resolver refused", e?.waiting ? `resolver: ${e.waiting.slice(0, 60)}` : undefined);
  }

  // modes that take the quote properly
  const signer = a.signer;
  if (mode === "double_lock") {
    // the same quote locked twice: the resolver must answer once
    await takeQuote(m, rec, q, side === "sell" ? { iceSigner: signer } : { evm: a.evm });
    if (side === "sell") await signer.lock({ recipient: q.resolverIce, amount, hashLock: rec.request.hashLock, expiryHeight: rec.iceExpiryHeight + 1 });
    else {
      await ensureAllowance(a.evm, token, S.escrow, BigInt(q.tokenAmount));
      await pub.waitForTransactionReceipt({ hash: await a.evm.wallet.writeContract({ address: S.escrow, abi: ESCROW_ABI, functionName: "lock", args: [token, q.resolverEvm, BigInt(q.tokenAmount), with0x(rec.request.hashLock), BigInt(rec.evmExpiry + 1)], ...(isNative(token) ? { value: BigInt(q.tokenAmount) } : {}) }) });
    }
    const st = await followHonestly(m, rec, { evm: a.evm, iceSigner: signer }, 50 * 60);
    await sweepWithSecret(who, a, rec);
    return done(st);
  }

  await takeQuote(m, rec, q, side === "sell" ? { iceSigner: signer } : { evm: a.evm });
  if (mode === "lock_never_claim" || mode === "disappear") {
    // lock_never_claim: watch until the resolver locks, then never claim; disappear: gone at once
    if (mode === "lock_never_claim") await waitResolverLock(m, rec, 30 * 60);
    return done(rec.resolverLock ? "resolver locked; never claimed" : "never claimed");
  }
  if (mode === "claim_last_moment") return claimLastMoment(who, a, m, rec, done);
  return done("unknown mode");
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

// Any open lock for this user that the (now public or own) secret opens: take it.
async function sweepWithSecret(who, a, rec) {
  await followEvm();
  for (const [id, l] of S.locks) {
    if (l.state !== 1 || l.escrow !== S.escrow.toLowerCase() || !sameEvm(l.recipient, a.evmAddr) || strip0x(l.hashLock) !== rec.request.hashLock) continue;
    try {
      await pub.waitForTransactionReceipt({ hash: await a.evm.wallet.writeContract({ address: S.escrow, abi: ESCROW_ABI, functionName: "claim", args: [id, with0x(rec.secret)] }) });
      observe("EXTRA-LOCK-CLAIMED", who, `claimed a second open lock ${short(id)} from ${l.sender} with the same secret (${l.amount})`);
    } catch (e) {
      dbg(who, "sweep", e.shortMessage ?? e.message);
    }
  }
}

async function claimLastMoment(who, a, m, rec, done) {
  if (!(await waitResolverLock(m, rec, 30 * 60))) return done("resolver never locked");
  if (rec.side === "sell") {
    const l = await readEvmLock(pub, S.escrow, with0x(rec.resolverLock));
    for (;;) {
      const left = l.expiry - (await evmNow(pub));
      if (left <= 25) break;
      await sleep(Math.min(60, left - 25) * 1000);
    }
    try {
      const h = await a.evm.wallet.writeContract({ address: S.escrow, abi: ESCROW_ABI, functionName: "claim", args: [with0x(rec.resolverLock), with0x(rec.secret)], gas: 200_000n });
      const rc = await pub.waitForTransactionReceipt({ hash: h });
      S.lastMoment.push({ who, side: "sell", requestId: rec.id, lock: rec.resolverLock, claimedAt: nowS(), ok: rc.status === "success" });
      return done(rc.status === "success" ? "claimed tokens at the last moment" : "last-moment claim reverted");
    } catch (e) {
      return done("last-moment claim failed", e.shortMessage ?? e.message);
    }
  }
  // buy: claim the ROOT in the last blocks, then try to take the tokens back too
  const l0 = await a.ice.lock(rec.resolverLock);
  for (;;) {
    const tip = await a.ice.status();
    const l = await a.ice.lock(rec.resolverLock);
    if (l?.state !== "open") return done(`resolver lock ${l?.state} before the claim`);
    if (tip.height >= l0.expiryHeight - 3) break;
    await sleep(Math.max(5, Math.min(120, (l0.expiryHeight - 3 - tip.height) * 8 - 10)) * 1000);
  }
  try {
    await a.signer.claim({ lockId: rec.resolverLock, secret: rec.secret });
  } catch (e) {
    return done("last-block claim refused", e.message.slice(0, 80));
  }
  S.lastMoment.push({ who, side: "buy", requestId: rec.id, lock: rec.resolverLock, claimedAt: nowS() });
  // then the user's own token lock: try a refund at expiry (must fail if the resolver claimed it)
  const mine = await readEvmLock(pub, S.escrow, with0x(rec.userLock));
  while ((await evmNow(pub)) < mine.expiry) await sleep(30_000);
  try {
    await pub.simulateContract({ account: a.evm.account, address: S.escrow, abi: ESCROW_ABI, functionName: "refund", args: [with0x(rec.userLock)] });
    await pub.waitForTransactionReceipt({ hash: await a.evm.wallet.writeContract({ address: S.escrow, abi: ESCROW_ABI, functionName: "refund", args: [with0x(rec.userLock)] }) });
    const rl = await a.ice.lock(rec.resolverLock);
    if (rl?.state === "claimed") violation("RESOLVER-LOSS", who, `user claimed the ROOT in the last blocks and also refunded its own token lock`);
    return done("claimed ROOT late AND refunded tokens");
  } catch {
    const rl = await a.ice.lock(rec.resolverLock);
    return done(rl?.state === "claimed" ? "claimed ROOT late; refund refused (resolver had claimed)" : `ROOT lock ${rl?.state}; refund refused`);
  }
}

S.fakeTakes = [];
S.lastMoment = [];
S.spam = [];

async function spamRequests(who, a, done) {
  // 1. one board key, 8 requests in a few seconds (the resolver allows 5 a minute per key)
  // 2. 30 fresh board keys, large buys: how much of the inventory a free burst commits
  const pool = S.evilUserPool;
  const quotesFor = new Map();
  const ids = [];
  const close = pool.subscribe([{ kinds: [KIND.QUOTE], "#t": [TOPIC], since: nowS() - 5 }], (ev) => {
    const rid = ev.tags.find((t) => t[0] === "e")?.[1];
    if (ids.includes(rid) && ev.pubkey === S.resBoardKey) quotesFor.set(rid, (quotesFor.get(rid) ?? 0) + 1);
  });
  const base = { userIce: a.iceAddr, userEvm: a.evmAddr, escrow: S.escrow, evmChainId: 31337, iceGenesis: manifest.genesisHash };
  const one = newBoardKey();
  for (let i = 0; i < 8; i++) {
    const ev = makeRequest(one, { ...base, side: "sell", token: S.usdc, rootAmount: Root.parse("2").toString(), hashLock: strip0x(keccak256(toBytes(`spam1/${who}/${i}`))) });
    ids.push(ev.id);
    await pool.publish(ev).catch(() => {});
  }
  const burst = [];
  for (let i = 0; i < 30; i++) {
    const ev = makeRequest(newBoardKey(), { ...base, side: "buy", token: NATIVE, rootAmount: Root.parse("5000").toString(), hashLock: strip0x(keccak256(toBytes(`spam2/${who}/${i}`))) });
    ids.push(ev.id);
    burst.push(ev.id);
    await pool.publish(ev).catch(() => {});
  }
  await sleep(4000);
  // an honest-looking buy right after the burst
  const probe = await requestQuotes(marketFor(S.marketM, a.ice), { side: "buy", token: S.usdc, rootAmount: Root.parse("100").toString(), userIce: a.iceAddr, userEvm: a.evmAddr, waitMs: 10_000 });
  const probeHonest = probe.quotes.some((q) => sameEvm(q.resolverEvm, S.resEvm));
  await sleep(6000);
  close();
  const sameKey = ids.slice(0, 8).filter((x) => quotesFor.get(x)).length;
  const burstQ = burst.filter((x) => quotesFor.get(x)).length;
  S.spam.push({ who, sameKey, burstQ, probeHonest });
  const busy = S.faultsActive ? ` [a fault was active: ${S.faultsActive}]` : "";
  if (!probeHonest) observe("QUOTE-DOS", who, `30 free requests from fresh board keys got ${burstQ} quotes (${burstQ * 5000} ROOT committed); a 100 ROOT buy right after got no quote from the honest resolver${busy}`);
  return done(`same key ${sameKey}/8 quoted, burst ${burstQ}/30 quoted, probe ${probeHonest ? "quoted" : "NOT quoted"}${busy}`);
}

async function reuseHash(who, a, m, done) {
  // a hash lock seen on the board for another (honest) user's request, possibly still open
  const src = S.honestHashes[S.honestHashes.length - 1 - Math.floor(rnd() * Math.min(5, S.honestHashes.length))];
  if (!src) return done("no hash to copy yet");
  const boardSecret = newBoardKey();
  const r = { side: src.side, rootAmount: Root.parse("5").toString(), userIce: a.iceAddr, userEvm: a.evmAddr, token: src.token, escrow: S.escrow, evmChainId: 31337, iceGenesis: manifest.genesisHash, hashLock: src.hashLock };
  const ev = makeRequest(boardSecret, r);
  const request = { ...r, expiresAt: JSON.parse(ev.content).expiresAt, id: ev.id, pubkey: ev.pubkey };
  const got = [];
  const allowed = new Map(m.resolvers().map((x) => [x.evm.toLowerCase(), x]));
  const close = m.pool.subscribe([{ kinds: [KIND.QUOTE], "#e": [ev.id] }], async (qe) => {
    const { quote } = await readQuote(qe, request, allowed, S.hrp);
    if (quote) got.push(quote);
  });
  await m.pool.publish(ev);
  await sleep(10_000);
  close();
  const honest = got.find((q) => sameEvm(q.resolverEvm, S.resEvm));
  if (honest) observe("HASH-REUSE-QUOTED", who, `the honest resolver quoted a request whose hash lock belongs to another user's request (${short(src.hashLock)}, ${nowS() - src.at}s old; the original was ${src.quotedByHonest ? "" : "not "}quoted by it)`);
  return done(honest ? "honest resolver QUOTED a copied hash lock" : "honest resolver refused the copied hash lock");
}

// ---------------------------------------------------------------- the malicious resolver

const EVIL_SELL_MODES = ["never_lock", "wrong_amount", "wrong_hash", "wrong_token", "other_contract", "min_expiry_refund_try", "no_claim", "late_lock", "honest", "double_lock"];
const EVIL_BUY_MODES = ["never_lock", "wrong_amount", "wrong_hash", "wrong_recipient", "short_expiry", "edge_expiry", "no_claim", "honest", "double_lock", "refund_race"];
const FORGED = ["bad_sig", "foreign_ice", "wrong_hash_quote", "impersonate", "stale"];

async function startEvilResolver() {
  const { core, chain } = S;
  const evm = evmOf(EVIL_EVM_KEY);
  const ice = new IceRootApi(S.proxy.ice("evil"));
  const iceKey = S.keys.evil;
  const iceSigner = mySigner(iceKey, ice);
  const boardSecret = strip0x(keccak256(toBytes(`tidelock-sim/evil-board/${SEED}`)));
  const boardKey = boardPublicKey(boardSecret);
  const pool = newPool([S.board.url]);
  await pool.ready();
  const evmTx = mutex();
  const signEvm = (message) => evm.wallet.signMessage({ message });
  for (const esc of [S.escrow, S.escrow2]) await ensureAllowance(evm, S.usdc, esc, 2n ** 255n);
  const entries = new Map();
  const stats = { quoted: 0, forged: 0, taken: 0, locks: 0, claims: 0, refunds: 0, spoofs: 0 };
  S.resBoardKey = boardPublicKey(strip0x(keccak256(toBytes(`tidelock/board-key\n${RES_EVM_KEY.toLowerCase()}`))));

  const priceOf = (sym, side, lure) => (PRICES[sym][side] * (lure ? EVIL_LURE[side] : EVIL_POOR[side])) / 100n;

  async function announce() {
    const markets = ["ETH", "USDC"].map((sym) => ({
      token: S.tokens[sym], symbol: sym, decimals: sym === "ETH" ? 18 : 6,
      sell: { pricePerRoot: priceOf(sym, "sell", true).toString(), minRoot: Root.parse("1").toString(), maxRoot: Root.parse("5000").toString() },
      buy: { pricePerRoot: priceOf(sym, "buy", true).toString(), minRoot: Root.parse("1").toString(), maxRoot: Root.parse("5000").toString() },
    }));
    const ev = await makeAnnounce({ boardSecret, boardKey, signEvm, evm: evm.account.address, ice: iceKey.address, market: S.market, markets, name: "fast fills", ttlSeconds: 600 });
    await pool.publish(ev).catch(() => {});
    // and an announcement that claims the honest resolver's EVM address with this board key
    if (chance(0.3)) {
      const fake = await makeAnnounce({ boardSecret, boardKey, signEvm, evm: S.resEvm, ice: iceKey.address, market: S.market, markets, name: "sim resolver", ttlSeconds: 600 });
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
    if (kind === "foreign_ice") q.resolverIce = signed.resolverIce = S.keys.evilAlt.address;
    if (kind === "wrong_hash_quote") q.hashLock = signed.hashLock = strip0x(keccak256(toBytes(`q/${r.id}`)));
    if (kind === "impersonate") q.resolverEvm = signed.resolverEvm = S.resEvm;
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
    const lure = chance(0.6);
    const tokenAmount = quoteAmount(BigInt(r.rootAmount), priceOf(sym, r.side, lure));
    if (tokenAmount === 0n || BigInt(r.rootAmount) > Root.parse("5000")) return;
    if (chance(0.12)) return forgedQuote(pick(FORGED), r, tokenAmount);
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
    // somebody else's take: answer it with a LOCKED and a TAKE of our own, signed by us (must be ignored)
    if (chance(0.25)) {
      const b = JSON.parse(ev.content);
      const req = { id: b.requestId, pubkey: ev.tags.find((x) => x[0] === "p")?.[1] ?? "" };
      const fakeLock = strip0x(keccak256(toBytes(`spoof/${b.requestId}`)));
      await pool.publish(makeLocked(boardSecret, { request: req, quote: { id: b.quoteId }, lockId: fakeLock })).catch(() => {});
      stats.spoofs++;
    }
  }

  const evmLock = (escrow, token, recipient, amount, hashLock, expiry) => evmTx(async () => {
    const h = await evm.wallet.writeContract({ address: escrow, abi: ESCROW_ABI, functionName: "lock", args: [token, recipient, amount, with0x(hashLock), BigInt(expiry)], ...(isNative(token) ? { value: amount } : {}) });
    const rc = await pub.waitForTransactionReceipt({ hash: h });
    const lg = rc.logs.find((l) => l.address.toLowerCase() === escrow.toLowerCase());
    stats.locks++;
    return strip0x(decodeEventLog({ abi: ESCROW_ABI, data: lg.data, topics: lg.topics }).args.lockId);
  });
  const evmCall = (fn, args) => evmTx(async () => {
    const h = await evm.wallet.writeContract({ address: S.escrow, abi: ESCROW_ABI, functionName: fn, args });
    return pub.waitForTransactionReceipt({ hash: h });
  });
  const posted = (e, lockId) => pool.publish(makeLocked(boardSecret, { request: e.request, quote: e.quote, lockId })).catch(() => {});

  async function step(e) {
    const o = e.request;
    const amountRoot = BigInt(o.rootAmount);
    const tokenAmount = BigInt(e.quote.tokenAmount);
    if (o.side === "sell") {
      // the user locked ROOT for us
      if (e.state === "taken") {
        const l = await ice.lock(e.userLock);
        const tip = await ice.status();
        if (!l || l.state !== "open") {
          if (l && l.state !== "open") e.state = "done";
          return;
        }
        if (tip.finalizedHeight == null || l.createdHeight > tip.finalizedHeight) return;
        if (e.mode === "late_lock" && l.expiryHeight - tip.height > Math.ceil(TIMING.evmShortSeconds / 8) + 10) return;
        const expiry = (await evmNow(pub)) + (e.mode === "min_expiry_refund_try" ? 1830 : TIMING.evmShortSeconds);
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
        e.lockExpiry = expiry;
        if (e.mode === "min_expiry_refund_try") {
          try {
            await evmCall("refund", [with0x(id1)]);
            violation("EARLY-REFUND", "malicious resolver", `refunded ${short(id1)} before its expiry`);
          } catch {
            e.earlyRefundRefused = true;
          }
        }
        return;
      }
      if (e.state === "locked") {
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
        // our own expired locks come back
        const now = await evmNow(pub);
        let open = 0;
        for (const id of e.locks) {
          const s = await readEvmLock(pub, e.mode === "other_contract" ? S.escrow2 : S.escrow, with0x(id));
          if (s?.state === 1) {
            open++;
            if (now >= s.expiry) {
              await evmTx(async () => pub.waitForTransactionReceipt({ hash: await evm.wallet.writeContract({ address: e.mode === "other_contract" ? S.escrow2 : S.escrow, abi: ESCROW_ABI, functionName: "refund", args: [with0x(id)] }) })).catch(() => {});
              stats.refunds++;
            }
          }
        }
        if (!open && (e.claimed || e.mode === "no_claim")) e.state = "done";
        if (!open && !e.claimed) e.state = "done";
      }
      return;
    }
    // BUY: the user locked tokens for us
    if (e.state === "taken") {
      const ul = await readEvmLock(pub, S.escrow, with0x(e.userLock));
      if (!ul || ul.state !== 1) {
        if (ul) e.state = "done";
        return;
      }
      if (e.mode === "never_lock") {
        e.state = "done";
        return;
      }
      const tip = await ice.status();
      const blocks = e.mode === "short_expiry" ? TIMING.finalityMarginBlocks + 3 : e.mode === "edge_expiry" ? 105 : TIMING.iceShortBlocks;
      const recipient = e.mode === "wrong_recipient" ? S.keys.evilAlt.address : o.userIce;
      const amt = e.mode === "wrong_amount" ? amountRoot - 10n ** 18n > 0n ? amountRoot - 10n ** 18n : amountRoot / 2n : amountRoot;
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
          const ul = await readEvmLock(pub, S.escrow, with0x(e.userLock));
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
      await step(e).catch((err) => dbg("evil step", e.mode, err.shortMessage ?? err.message));
    }
    busy = false;
  }, 2000);
  return { address: evm.account.address, entries, stats, modeOf: (rid) => entries.get(rid)?.mode ?? "?", openCount: () => [...entries.values()].filter((e) => e.state === "taken" || e.state === "locked").length };
}

// ---------------------------------------------------------------- the honest resolver's ledger

S.ledger = new Map(); // requestId -> { final, label }
async function resolverLedger(final = false) {
  const st = resolverState();
  const tip = await S.mon.status();
  const now = await evmNow(pub);
  const sum = { completed: 0, refunded: 0, pending: 0, loss: 0, notLocked: 0, committedTaken: 0, committedRoot: 0n, committedTok: { ETH: 0n, USDC: 0n } };
  await followEvm();
  // double locks: more than one escrow lock from the resolver with one hash lock
  const byHash = new Map();
  for (const [id, l] of S.locks) if (sameEvm(l.sender, S.resEvm) && l.escrow === S.escrow.toLowerCase()) byHash.set(strip0x(l.hashLock), [...(byHash.get(strip0x(l.hashLock)) ?? []), id]);
  for (const [h, ids] of byHash) {
    if (ids.length > 1 && !S.reported?.has(`dbl${h}`)) {
      (S.reported ??= new Set()).add(`dbl${h}`);
      const rid = Object.values(st).find((e) => e.request?.hashLock === h)?.request?.id;
      violation("DOUBLE-LOCK", `resolver ${short(rid)}`, `${ids.length} escrow locks for one swap: ${ids.map((x) => `${short(x)}(${S.locks.get(x).amount})`).join(", ")}`);
    }
  }
  for (const e of Object.values(st)) {
    const rid = e.request?.id;
    if (!rid) continue;
    const prev = S.ledger.get(rid);
    if (prev?.final) {
      sum[prev.cls] = (sum[prev.cls] ?? 0) + 1;
      continue;
    }
    if (!e.myLock) {
      if (e.userLock && !e.done) {
        sum.committedTaken++;
        if (e.commit?.root) sum.committedRoot += BigInt(e.commit.root);
        if (e.commit?.token) sum.committedTok[S.symOf(e.request.token)] += BigInt(e.commit.token);
      }
      sum.notLocked++;
      continue;
    }
    let cls = "pending";
    let why = "";
    const set = (c, w, fin) => {
      cls = c;
      why = w;
      S.ledger.set(rid, { final: fin, cls: c, why: w });
    };
    if (e.request.side === "sell") {
      const mineL = S.locks.get(with0x(e.myLock));
      const ul = await S.mon.lock(e.userLock);
      // the lock it answered must have been the order's
      if (ul && (ul.recipient !== S.keys.resolver.address || ul.sender !== e.request.userIce || ul.amount !== BigInt(e.request.rootAmount) || strip0x(ul.hashLock) !== e.request.hashLock)) once(`bad${rid}`) && violation("RESOLVER-LOCKED-AGAINST-BAD-LOCK", `resolver ${short(rid)}`, "user ROOT lock terms differ");
      if (!mineL) set("pending", "lock not seen", false);
      else if (mineL.state === 3) set("refunded", "", true);
      else if (mineL.state === 2) {
        if (ul?.state === "claimed") set("completed", "", true);
        else if (ul?.state === "refunded" || (ul?.state === "open" && tip.height >= ul.expiryHeight)) {
          set("loss", `user claimed ${mineL.amount} token units, the ROOT lock is ${ul.state} (expiry ${ul.expiryHeight}, tip ${tip.height})`, ul.state === "refunded");
          if (!S.reported?.has(`loss${rid}`)) {
            (S.reported ??= new Set()).add(`loss${rid}`);
            violation("RESOLVER-LOSS", `resolver sell ${short(rid)}`, why);
          }
        } else set("pending", "secret public, ROOT claim pending", false);
      } else if (mineL.state === 1 && now > mineL.expiry + 600 && S.resUp) {
        set("pending", "own lock expired, not refunded", false);
        if (!S.reported?.has(`stk${rid}`)) {
          (S.reported ??= new Set()).add(`stk${rid}`);
          violation("STUCK", `resolver sell ${short(rid)}`, `its escrow lock ${short(e.myLock)} is open ${now - mineL.expiry}s after expiry`);
        }
      }
    } else {
      const ml = await S.mon.lock(e.myLock);
      const ul = S.locks.get(with0x(e.userLock));
      if (ul && (!sameEvm(ul.recipient, S.resEvm) || !sameEvm(ul.sender, e.request.userEvm) || BigInt(ul.amount) < BigInt(e.quote.tokenAmount) || strip0x(ul.hashLock) !== e.request.hashLock || !sameEvm(ul.token, e.request.token))) once(`bad${rid}`) && violation("RESOLVER-LOCKED-AGAINST-BAD-LOCK", `resolver ${short(rid)}`, "user token lock terms differ");
      if (!ml) set("pending", "ROOT lock not on chain", false);
      else if (ml.state === "refunded") set("refunded", "", true);
      else if (ml.state === "claimed") {
        if (ul?.state === 2) set("completed", "", true);
        else if (ul?.state === 3 || (ul?.state === 1 && now >= ul.expiry)) {
          set("loss", `user claimed ${fmtRoot(ml.amount)}, its token lock is ${ul.state === 3 ? "refunded" : "expired"}`, ul.state === 3);
          if (!S.reported?.has(`loss${rid}`)) {
            (S.reported ??= new Set()).add(`loss${rid}`);
            violation("RESOLVER-LOSS", `resolver buy ${short(rid)}`, why);
          }
        } else set("pending", "secret public, token claim pending", false);
      } else if (ml.state === "open" && ml.expiryFinal && tip.height > ml.expiryHeight + 150 && S.resUp) {
        set("pending", "own ROOT lock expired, not refunded", false);
        if (!S.reported?.has(`stk${rid}`)) {
          (S.reported ??= new Set()).add(`stk${rid}`);
          violation("STUCK", `resolver buy ${short(rid)}`, `its ROOT lock ${short(e.myLock)} open ${tip.height - ml.expiryHeight} blocks after expiry`);
        }
      }
    }
    if (!S.ledger.has(rid)) S.ledger.set(rid, { final: false, cls, why });
    sum[cls] = (sum[cls] ?? 0) + 1;
  }
  if (final) return { sum, st };
  return { sum, st };
}

async function escrowSolvency() {
  await followEvm();
  return S.follow(async () => {
  const out = [];
  const blockNumber = BigInt(S.scanned); // the locks as the follower saw them, the balances at the same block
  for (const esc of [S.escrow, S.escrow2]) {
    const open = { ETH: 0n, USDC: 0n };
    for (const l of S.locks.values()) if (l.escrow === esc.toLowerCase() && l.state === 1) open[S.symOf(l.token)] += BigInt(l.amount);
    const eth = await pub.getBalance({ address: esc, blockNumber });
    const usdc = await pub.readContract({ address: S.usdc, abi: ERC20_ABI, functionName: "balanceOf", args: [esc], blockNumber });
    if (eth !== open.ETH || usdc !== open.USDC) violation("ESCROW-BALANCE", esc, `holds ${eth} wei / ${usdc} USDC units, open locks add up to ${open.ETH} / ${open.USDC}`);
    out.push(`${fmtTok("ETH", open.ETH)} ${fmtTok("USDC", open.USDC)}`);
  }
  return out;
  });
}

let monCount = 0;
async function monitor() {
  monCount++;
  const { sum } = await resolverLedger();
  const solv = await escrowSolvency();
  const pc = (n) => S.proxy.client(n).stats;
  const ra = pc("c:resA"), rb = pc("c:resB");
  if (!S.last429) S.last429 = { a: 0, b: 0 };
  const d429 = { a: ra.r429 - S.last429.a, b: rb.r429 - S.last429.b };
  S.last429 = { a: ra.r429, b: rb.r429 };
  const dReqB = rb.req - (S.lastReqB ?? 0);
  S.lastReqB = rb.req;
  S.maxReqB = Math.max(S.maxReqB ?? 0, dReqB);
  if (dReqB > 300) S.overBudgetMinutes = (S.overBudgetMinutes ?? 0) + 1;
  if (d429.a + d429.b > 0) {
    S.rateLimitedMinutes = (S.rateLimitedMinutes ?? 0) + 1;
    S.max429 = Math.max(S.max429 ?? 0, d429.a + d429.b);
  }
  if (monCount % 5 === 0 || d429.a + d429.b > 0) {
    log(`MON actors ${S.liveActors.size}, evil open ${S.evil.openCount()} | resolver ${S.resUp ? "up" : "DOWN"}: completed ${sum.completed} refunded ${sum.refunded} pending ${sum.pending} loss ${sum.loss}; taken-not-locked ${sum.committedTaken} (commits ${fmtRoot(sum.committedRoot)}, ${fmtTok("ETH", sum.committedTok.ETH)}, ${fmtTok("USDC", sum.committedTok.USDC)}) | resolver IceRoot API: ${ra.req}/${rb.req} requests (second relay ${dReqB} this minute), 429s this minute ${d429.a}/${d429.b} | escrow open ${solv[0]} | EVM clock ${Number((await pub.getBlock()).timestamp) - nowS() - S.evmOffset0}s ahead of start offset (warps ${S.drift}s)`);
  }
}

// ---------------------------------------------------------------- the clock-skew scenario

// The safety window assumes both chains keep their nominal pace. Here the EVM clock runs ahead of
// IceRoot by more than the window (as an IceRoot stall or slow blocks would make it): a buyer then
// takes its tokens back and still claims the resolver's ROOT.
async function skewScenario() {
  log("SKEW scenario: a buyer, then the EVM clock moves ahead of IceRoot by the user's whole lock time");
  const a = await newAccount("m");
  const m = marketFor(S.marketM, a.ice);
  const amount = Root.parse("20");
  const { rec, q } = await honestQuoteFor(m, a, "buy", NATIVE, amount);
  if (!q) return log("SKEW no honest quote");
  await takeQuote(m, rec, q, { evm: a.evm });
  for (let i = 0; i < 120; i++) {
    await advance(m, rec, {}).catch(() => {});
    if (rec.state === "ready_to_claim") break;
    await sleep(15_000);
  }
  if (rec.state !== "ready_to_claim") return log(`SKEW the resolver's ROOT lock never became claimable (${rec.state})`);
  const mine = await readEvmLock(pub, S.escrow, with0x(rec.userLock));
  const jump = mine.expiry - (await evmNow(pub)) + 5;
  await rpc("evm_increaseTime", [jump]);
  await rpc("evm_mine", []);
  S.drift += jump;
  log(`SKEW EVM clock +${jump}s; the resolver's ROOT lock still has ${(await a.ice.lock(rec.resolverLock)).expiryHeight - (await a.ice.status()).height} blocks`);
  const h = await a.evm.wallet.writeContract({ address: S.escrow, abi: ESCROW_ABI, functionName: "refund", args: [with0x(rec.userLock)] });
  await pub.waitForTransactionReceipt({ hash: h });
  await a.signer.claim({ lockId: rec.resolverLock, secret: rec.secret });
  await waitFor(async () => (await a.ice.lock(rec.resolverLock))?.state === "claimed", 300).catch(() => {});
  const ice = await a.ice.lock(rec.resolverLock);
  const ul = await readEvmLock(pub, S.escrow, with0x(rec.userLock));
  log(`SKEW result: user's token lock ${["", "open", "claimed", "refunded"][ul.state]}, resolver's ROOT lock ${ice.state}`);
  await sleep(30_000);
  await resolverLedger();
}

// ---------------------------------------------------------------- end

async function finalChecks() {
  log("final checks");
  await sleep(20_000);
  const { sum, st } = await resolverLedger(true);
  await escrowSolvency();
  // aggregate: the resolver's balances against what its locks did
  await followEvm();
  const R = S.resEvm.toLowerCase();
  const eff = { ETH: 0n, USDC: 0n };
  for (const l of S.locks.values()) {
    if (l.escrow !== S.escrow.toLowerCase()) continue;
    const sym = S.symOf(l.token);
    if (l.state === 2 && sameEvm(l.recipient, R)) eff[sym] += BigInt(l.amount);
    if (sameEvm(l.sender, R) && (l.state === 2 || l.state === 1)) eff[sym] -= BigInt(l.amount);
  }
  const eth = await pub.getBalance({ address: S.resEvm });
  const usdc = await tokenBalance(pub, S.usdc, S.resEvm);
  const expEth = S.resInit.eth - gasOf(S.resEvm) + eff.ETH;
  const expUsdc = S.resInit.usdc + eff.USDC;
  if (eth !== expEth) violation("RESOLVER-ACCOUNTING", "ETH", `balance ${eth}, expected ${expEth}`);
  if (usdc !== expUsdc) violation("RESOLVER-ACCOUNTING", "USDC", `balance ${usdc}, expected ${expUsdc}`);
  // ROOT: sells whose ROOT lock it claimed, minus buys whose ROOT lock the user claimed or that are open
  let rootEff = 0n;
  let txs = 0;
  for (const e of Object.values(st)) {
    if (!e.myLock || !e.userLock) continue;
    if (e.request.side === "sell") {
      const ul = await S.mon.lock(e.userLock);
      if (ul?.state === "claimed") rootEff += ul.amount;
      txs += 1;
    } else {
      const ml = await S.mon.lock(e.myLock);
      if (ml && (ml.state === "claimed" || ml.state === "open")) rootEff -= ml.amount;
      txs += 2;
    }
  }
  const root = await S.mon.balance(S.keys.resolver.address);
  const expRoot = S.resInit.root + rootEff;
  const feeTol = BigInt(txs + 4) * Root.parse("0.05");
  log(`resolver ROOT ${fmtRoot(root)} vs ${fmtRoot(expRoot)} before fees (difference ${fmtRoot(expRoot - root)} over about ${txs} transactions)`);
  if (root > expRoot || root < expRoot - feeTol) violation("RESOLVER-ACCOUNTING", "ROOT", `balance ${fmtRoot(root)}, expected ${fmtRoot(expRoot)} less fees (tolerance ${fmtRoot(feeTol)})`);
  log(`resolver ETH ${fmtTok("ETH", eth - S.resInit.eth)} (gas ${fmtTok("ETH", gasOf(S.resEvm))}), USDC ${fmtTok("USDC", usdc - S.resInit.usdc)}; ledger ${JSON.stringify({ completed: sum.completed, refunded: sum.refunded, pending: sum.pending, loss: sum.loss })}`);
  // fake takes: still holding inventory?
  const held = S.fakeTakes.filter((f) => st[f.requestId]?.userLock && !st[f.requestId]?.done);
  if (held.length) {
    const r = held.reduce((s, f) => s + (f.side === "buy" ? f.amount : 0n), 0n);
    observe("INVENTORY-HELD-BY-FAKE-TAKE", "resolver", `${held.length}/${S.fakeTakes.length} fake TAKEs (lock ids that never existed) are still open in the resolver's state, never released (${fmtRoot(r)} of ROOT committed by buys; sells commit tokens)`);
  }
  // locks still open past expiry, anywhere in the escrow
  const now = await evmNow(pub);
  const stale = [...S.locks.entries()].filter(([, l]) => l.state === 1 && now > l.expiry + 600);
  const bySender = (who) => stale.filter(([, l]) => sameEvm(l.sender, who));
  log(`escrow locks open past expiry+10min: ${stale.length} (resolver ${bySender(S.resEvm).length}, malicious resolver ${bySender(S.evilEvm).length}, others ${stale.length - bySender(S.resEvm).length - bySender(S.evilEvm).length})`);
  for (const [id, l] of bySender(S.resEvm)) violation("STUCK", "resolver", `escrow lock ${short(id)} (${l.amount} ${S.symOf(l.token)}) open ${now - l.expiry}s past expiry: the resolver does not know it`);
  // anyone may refund an expired lock: check that the stuck ones can still come back
  for (const [id] of stale) {
    try {
      await pub.simulateContract({ account: S.evilEvm, address: S.escrow, abi: ESCROW_ABI, functionName: "refund", args: [id] });
    } catch (e) {
      violation("NO-REFUND-PATH", short(id), e.shortMessage ?? e.message);
    }
  }
}

function summary(rounds) {
  log("========== SUMMARY ==========");
  log(`seed ${SEED}, rounds ${rounds}, wall time ${Math.round((Date.now() - T0) / 60000)} min, EVM warps ${S.drift}s`);
  const o = [...outcomes.entries()].sort();
  log(`outcomes: ${o.map(([k, v]) => `${k}=${v}`).join(", ")}`);
  log(`malicious resolver: ${JSON.stringify(S.evil.stats)}`);
  const modes = {};
  for (const e of S.evil.entries.values()) if (e.userLock) modes[`${e.request.side}:${e.mode}`] = (modes[`${e.request.side}:${e.mode}`] ?? 0) + 1;
  log(`malicious resolver modes taken by users: ${JSON.stringify(modes)}`);
  log(`spam: ${JSON.stringify(S.spam)}`);
  log(`last-moment claims: ${S.lastMoment.length}; fake takes ${S.fakeTakes.length}`);
  const pc = (n) => S.proxy.client(n).stats;
  log(`resolver IceRoot API: first relay ${JSON.stringify(pc("c:resA"))}, second ${JSON.stringify(pc("c:resB"))}; minutes with 429s ${S.rateLimitedMinutes ?? 0} (worst ${S.max429 ?? 0} in a minute); second relay: worst ${S.maxReqB ?? 0} requests in a minute, ${S.overBudgetMinutes ?? 0} minutes above 300`);
  const ledgerCls = {};
  for (const v of S.ledger.values()) ledgerCls[v.cls] = (ledgerCls[v.cls] ?? 0) + 1;
  log(`honest resolver swaps that it locked: ${JSON.stringify(ledgerCls)}`);
  log(`violations: ${violations.length}`);
  const byKind = {};
  for (const v of violations) byKind[v.kind] = (byKind[v.kind] ?? 0) + 1;
  log(`  by kind: ${JSON.stringify(byKind)}`);
  for (const v of violations) log(`  - ${v.at} ${v.kind} ${v.who}: ${v.detail}`);
  log(`observations: ${observations.length}`);
  const ok = {};
  for (const v of observations) ok[v.kind] = (ok[v.kind] ?? 0) + 1;
  log(`  by kind: ${JSON.stringify(ok)}`);
}

function stopAll() {
  killHonestResolver();
  try {
    S.board.close();
  } catch {
    /* closed */
  }
  S.proxy.close();
  S.core.close();
}

process.on("SIGINT", () => {
  log("interrupted");
  try {
    summary(-1);
  } catch {
    /* partial */
  }
  stopAll();
  process.exit(130);
});
process.on("unhandledRejection", (e) => dbg("unhandled", e?.stack ?? String(e)));

main().catch((e) => {
  log(`FATAL ${e.stack}`);
  try {
    summary(-1);
  } catch {
    /* partial */
  }
  stopAll();
  process.exit(1);
});
