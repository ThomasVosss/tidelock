// Targeted reproductions of the campaign's findings, on the same IceRoot devnet and a second hardhat
// node, with two honest resolvers (src/resolver/bot.mjs, unmodified) and the user code of
// src/client/swap.mjs. Each scenario is one swap; the parties play it honestly except where said.
//
//   S1  sale: as the user claims, the resolver's first IceRoot relay is down and the second reports
//       the user's ROOT lock as claimed. The resolver records "already claimed" and never claims;
//       the user takes the tokens and, at expiry, its ROOT back.
//   S2  purchase: the resolver stops between the two renames of its state file (state file gone,
//       the previous copy in .bak). It starts again with no state, never claims the user's tokens
//       after the user claims the ROOT; the user takes its tokens back at expiry.
//   S3  purchase: a reorganization drops the resolver's Ethereum claim one block after it landed.
//       The resolver has marked the swap done and never claims again; the user refunds at expiry.
//   S4  sale: a reorganization drops the user's Ethereum claim after the client reported
//       "completed". The client never claims again; the resolver keeps the ROOT and its token lock
//       stays open past expiry.
//
//   S6  purchase (r10): the resolver's state is restored from a copy made after the user's lock and
//       before the resolver's ROOT lock, once the user's token lock no longer has the time a NEW
//       ROOT lock needs. The journal names the ROOT lock, but the check of the time left comes
//       first: the resolver waits on "expires too soon" for good and never claims the tokens.
//   S7  sale (r10): the same on the sale side; the stale entry is "released" and closed before the
//       search for the resolver's earlier escrow lock, so the user's ROOT is never claimed.
//   S8  sale (r10): the resolver's escrow lock is still in a mempool when its state is restored from
//       a copy from before the swap; the start-up recovery runs, finds nothing, and never runs
//       again; the lock lands, the user claims the tokens, the ROOT is never claimed.
//   S9  purchase (r10): the same with the resolver's ROOT lock in a mempool.
//   S10 sale (r10): more than 5 000 dust ROOT locks to the resolver (the listing is sorted by lock
//       id and read up to 5 000), then a rollback: the start-up recovery cannot see the user's
//       lock (its id sorts after the dust), and the start-up reads every dust lock on every relay.
//
// Usage: node audit8/final/scenario.mjs [--devnet /tmp/r14-devnet] [--rpc http://127.0.0.1:8946]
//        [--work /tmp/r14-scn] [--only S6,S7] [--wait-expiry] [--bank 1]
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createPublicClient, createWalletClient, decodeEventLog, http as viemHttp, keccak256, serializeTransaction, toBytes } from "viem";
import { mnemonicToAccount, privateKeyToAccount } from "viem/accounts";
import { advance, createMarket, keySigner, requestQuotes, takeQuote } from "../../src/client/swap.mjs";
import { makeTake } from "../../src/board/events.mjs";
import { RelayPool } from "../../src/board/nostr.mjs";
import { ESCROW_ABI, NATIVE, readEvmLock, tokenBalance, evmNow } from "../../src/evm.mjs";
import { IceRootApi } from "../../src/iceroot/api.mjs";
import { loadCore, Root } from "../../src/iceroot/core.mjs";
import { startRelay } from "../../src/relay/server.mjs";
import { sameEvm, strip0x, with0x } from "../../src/protocol.mjs";

const argv = process.argv.slice(2);
const arg = (n, d) => (argv.includes(n) ? argv[argv.indexOf(n) + 1] : d);
const DEVNET = arg("--devnet", "/tmp/r14-devnet");
const RPC = arg("--rpc", "http://127.0.0.1:8946");
const WORK = arg("--work", "/tmp/r14-scn");
const BANK = Number(arg("--bank", "1"));
const NRES = 5;
const IPB = Number(arg("--ip-base", BANK === 1 ? "120" : "121")); // second byte of the clients' source addresses
const ONLY = new Set(arg("--only", "S1,S2,S3,S4").split(","));
// S5  sale: the resolver's first IceRoot relay is down, its second relay works and tells the truth.
//     The user claims the tokens: the resolver sees the secret but cannot sign its ROOT claim (the
//     nonce and fee context come from the first relay only) until the first relay is back.
const WAIT_EXPIRY = argv.includes("--wait-expiry");
const HERE = fileURLToPath(new URL(".", import.meta.url));
const ROOT_DIR = fileURLToPath(new URL("../../", import.meta.url));
const LOG = join(HERE, argv.includes("--only") ? `scenario-${[...ONLY].join("-")}.log` : "scenario.log");
const TIMING = {
  blockSeconds: 8, iceLongBlocks: 450, iceShortBlocks: 180, evmLongSeconds: 4200, evmShortSeconds: 1860,
  safetySeconds: 600, revealMarginSeconds: 300, finalityMarginBlocks: 10, orderLockWindowSeconds: 180,
  blockRateFactor: 1.5, stallSeconds: 600,
};
const MIN_CONF = 6; // resolvers and users: 6 confirmations (12 s of 2 s blocks)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nowS = () => Math.floor(Date.now() / 1000);
const short = (h) => String(h ?? "").replace(/^0x/, "").slice(0, 10);
const T0 = Date.now();
if (existsSync(WORK)) rmSync(WORK, { recursive: true, force: true });
mkdirSync(WORK, { recursive: true });
writeFileSync(LOG, "");
const log = (s) => {
  const l = `[${new Date().toISOString().slice(11, 19)} ${Math.floor((Date.now() - T0) / 60000)}m] ${s}`;
  appendFileSync(LOG, `${l}\n`);
  console.log(l);
};

const manifest = JSON.parse(readFileSync(join(DEVNET, "devnet.json"), "utf8"));
const networkFile = join(DEVNET, "genesis/crypto/network.json");
const netJson = readFileSync(networkFile, "utf8");
const NET = JSON.parse(netJson);
const EXPECT = { chainId: NET.chainId, genesisHash: manifest.genesisHash, maxStaleSeconds: 120, epoch: manifest.epoch, blockSeconds: 8 };
const NODES = { A: manifest.nodes[0].address, B: manifest.nodes[1]?.address ?? manifest.nodes[0].address };

// ------------------------------------------------ IceRoot proxy: per client, relay A can be down, relay B can lie about chosen locks
const clients = new Map();
const cl = (k) => clients.get(k) ?? (clients.set(k, { drop: false, lie: new Map(), req: 0, routes: {} }), clients.get(k));
let ipn = 0;
const ips = new Map();
const proxy = http.createServer((req, res) => {
  const m = /^\/(A|B)\/([^/]+)(\/.*)$/.exec(req.url);
  const c = cl(`${m[1]}:${m[2]}`);
  const ip = ips.get(m[2]) ?? (ips.set(m[2], `127.${IPB}.${Math.floor(++ipn / 250)}.${(ipn % 250) + 1}`), ips.get(m[2]));
  c.req++;
  c.routes[m[3]] = (c.routes[m[3]] ?? 0) + 1;
  const chunks = [];
  req.on("data", (d) => chunks.push(d));
  req.on("end", () => {
    const body = Buffer.concat(chunks);
    if (c.drop) {
      res.writeHead(503, { "content-type": "application/json" });
      return res.end('{"message":"proxy: unavailable"}');
    }
    const hold = iceHold.get(m[2]);
    const held = hold && hold(m[3].replace(/^\/api/, ""), body);
    if (held) {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(held);
    }
    const out = http.request({ host: NODES[m[1]], port: NET.ports.api, path: m[3], method: "POST", localAddress: ip, headers: { "content-type": "application/json", "content-length": body.length } }, (r) => {
      const parts = [];
      r.on("data", (d) => parts.push(d));
      r.on("end", () => {
        let b = Buffer.concat(parts);
        if (m[3] === "/api/lock" && c.lie.size) {
          try {
            const j = JSON.parse(b.toString());
            const lie = c.lie.get(j.lock?.lock_id);
            if (lie && j.lock.state === "open") {
              Object.assign(j.lock, lie);
              b = Buffer.from(JSON.stringify(j));
            }
          } catch {
            /* as is */
          }
        }
        res.writeHead(r.statusCode, { "content-type": "application/json" });
        res.end(b);
      });
    });
    out.on("error", (e) => {
      res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({ message: e.message }));
    });
    out.end(body);
  });
});
await new Promise((r) => proxy.listen(0, "127.0.0.1", r));
const PX = `http://127.0.0.1:${proxy.address().port}`;
const iceUrl = (relay, name) => `${PX}/${relay}/${name}/api`;
// IceRoot submissions held for one client (a transaction "in a mempool"): fn(body) -> reply or null
const iceHold = new Map(); // client name -> (route, body) => answer JSON string | null

// ------------------------------------------------ EVM proxy for the resolvers: their transactions can be held
const evmHold = new Map(); // resolver name -> { on, held: [raw] }
const evmProxy = http.createServer((req, res) => {
  const name = req.url.split("/")[1];
  const chunks = [];
  req.on("data", (d) => chunks.push(d));
  req.on("end", async () => {
    const body = Buffer.concat(chunks);
    const h = evmHold.get(name);
    try {
      const msg = JSON.parse(body.toString());
      if (h?.on && !Array.isArray(msg) && msg.method === "eth_sendRawTransaction") {
        h.held.push(msg.params[0]);
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: keccak256(msg.params[0]) }));
      }
    } catch {
      /* forward as is */
    }
    const r = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body }).catch((e) => null);
    res.writeHead(r ? r.status : 502, { "content-type": "application/json" });
    res.end(r ? Buffer.from(await r.arrayBuffer()) : '{"error":"proxy"}');
  });
});
await new Promise((r) => evmProxy.listen(0, "127.0.0.1", r));
const EPX = `http://127.0.0.1:${evmProxy.address().port}`;

// ------------------------------------------------ EVM
const rpc = async (method, params = []) => {
  const j = await (await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json();
  if (j.error) throw new Error(`${method}: ${j.error.message}`);
  return j.result;
};
const chain = { id: 31337, name: "local", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } };
const pub = createPublicClient({ chain, transport: viemHttp(RPC), pollingInterval: 500 });
const HH = Array.from({ length: 10 }, (_, i) => `0x${Buffer.from(mnemonicToAccount("test test test test test test test test test test test junk", { addressIndex: i }).getHdKey().privateKey).toString("hex")}`);
const wal = (k) => createWalletClient({ chain, transport: viemHttp(RPC), account: privateKeyToAccount(k) });
const evmOf = (k) => ({ pub, wallet: wal(k), account: privateKeyToAccount(k) });
await rpc("evm_setAutomine", [false]);
await rpc("evm_setIntervalMining", [2000]);
const art = (n) => JSON.parse(readFileSync(join(ROOT_DIR, `build/contracts/${n}.json`), "utf8"));
const dep = wal(HH[0]);
const deploy = async (n, args) => (await pub.waitForTransactionReceipt({ hash: await dep.deployContract({ abi: art(n).abi, bytecode: art(n).bytecode, args }) })).contractAddress;
const usdc = await deploy("MockToken", ["USD Coin", "USDC", 6]);
const oracle = await deploy("MockSanctions", []);
const escrow = await deploy("SwapEscrow", [oracle, [NATIVE, usdc], [5n * 10n ** 18n, 50_000n * 10n ** 6n]]);
let mintQ = Promise.resolve();
const mint = (to, a) => (mintQ = mintQ.catch(() => {}).then(() => mint1(to, a)));
const mint1 = async (to, a) => pub.waitForTransactionReceipt({ hash: await dep.writeContract({ address: usdc, abi: art("MockToken").abi, functionName: "mint", args: [to, a] }) });
const fromBlock = Number(await pub.getBlockNumber());
log(`second EVM node ${RPC}: escrow ${escrow}, USDC ${usdc}`);

// ------------------------------------------------ IceRoot keys and funding
const core = await loadCore();
const ichain = core.loadChain({ network: netJson, chainId: NET.chainId, genesisHash: manifest.genesisHash });
// The harness's own reads wait out a stopped validator node (the campaign on the same devnet stops
// it): retried for up to 10 minutes, a 404 answered at once.
const retrying = (api) => new Proxy(api, {
  get(t, k) {
    const v = t[k];
    if (typeof v !== "function") return v;
    return async (...a) => {
      for (let i = 0; ; i++) {
        try {
          return await v.apply(t, a);
        } catch (e) {
          if (i >= 60 || e.status === 404) throw e;
          await sleep(10_000);
        }
      }
    };
  },
});
const mon = retrying(new IceRootApi(iceUrl("A", "mon"), { expect: { ...EXPECT, cacheMs: 0, lockCacheMs: 0 } }));
const wallets = JSON.parse(readFileSync(join(DEVNET, "genesis/wallets.json"), "utf8"));
const bank = core.keyFromSeed(ichain, wallets.accounts[BANK].seed);
const phrases = Array.from({ length: NRES }, () => core.call("phraseGenerate"));
const resKeys = phrases.map((p) => core.keyFromPhrase(ichain, p));
const up = core.call("phraseGenerate");
const userKeys = Array.from({ length: 10 }, (_, i) => core.keyFromPhrase(ichain, up, { index: i + 1 }));
{
  const acc = await mon.account(bank.address);
  const t = core.transfer(ichain, bank, acc.nextNonce, await mon.buildContext(), [...resKeys.map((k) => ({ address: k.address, amount: Root.parse("4000") })), ...userKeys.map((k) => ({ address: k.address, amount: Root.parse("200") }))]);
  await mon.submit(t.bytes);
  while ((await mon.balance(userKeys[9].address)) === 0n || (await mon.balance(resKeys[NRES - 1].address)) === 0n) await sleep(4000);
  log("IceRoot accounts funded");
}

// ------------------------------------------------ board relay and resolvers
const board = await startRelay({ port: 0 });
const market = { iceGenesis: manifest.genesisHash, evmChainId: 31337, escrow };
const RES = Array.from({ length: NRES }, (_, i) => i).map((i) => {
  const name = `RS${i + 1}`;
  const stateFile = join(WORK, `${name}.json`);
  const cfg = {
    name: `scenario ${name}`, stateFile, pollMs: 3000, quoteTtlSeconds: 90, announceEverySeconds: 30, announceTtlSeconds: 600,
    board: { relays: [board.url] },
    ice: { relays: [iceUrl("A", `rs${i + 1}`), iceUrl("B", `rs${i + 1}`)], network: networkFile, chainId: NET.chainId, genesisHash: manifest.genesisHash },
    evm: { chainId: 31337, rpcUrl: `${EPX}/RS${i + 1}`, escrow, fromBlock, minConfirmations: MIN_CONF },
    markets: [
      { token: NATIVE, symbol: "ETH", decimals: 18, pricing: { source: "fixed", sellPricePerRoot: (10n ** 14n + BigInt(i)).toString(), buyPricePerRoot: (104n * 10n ** 12n - BigInt(i)).toString() }, limits: { minRoot: Root.parse("1").toString(), maxRoot: Root.parse("1000").toString() } },
      { token: usdc, symbol: "USDC", decimals: 6, pricing: { source: "fixed", sellPricePerRoot: String(250_000 + i), buyPricePerRoot: String(260_000 - i) }, limits: { minRoot: Root.parse("1").toString(), maxRoot: Root.parse("1000").toString() } },
    ],
    risk: { failClosed: true }, timing: TIMING,
    unsafeOk: ["timing.safetySeconds", "timing.revealMarginSeconds"], // devnet windows, as scripts/e2e.mjs
  };
  const cfgFile = join(WORK, `${name}-config.json`);
  writeFileSync(cfgFile, JSON.stringify(cfg, null, 1));
  return { i, name, stateFile, cfgFile, evm: privateKeyToAccount(HH[1 + i]).address, ice: resKeys[i].address, key: HH[1 + i], logFd: openSync(join(WORK, `${name}.log`), "a"), proc: null };
});
for (const R of RES) await mint(R.evm, 100_000n * 10n ** 6n);
// first: a new resolver (RESOLVER_FIRST_RUN). removeLock: the operator removes the lock file a
// SIGKILL left behind; never used on r7, which must take over a lock whose process is gone.
const startRes = (R, { first = false, removeLock = false } = {}) => {
  if (removeLock) rmSync(`${R.stateFile}.lock`, { force: true });
  const p = spawn(process.execPath, [join(ROOT_DIR, "src/resolver/bot.mjs"), R.cfgFile], { cwd: ROOT_DIR, env: { ...process.env, RESOLVER_EVM_KEY: R.key, RESOLVER_ICE_PHRASE: phrases[R.i], ...(first ? { RESOLVER_FIRST_RUN: "1" } : {}) }, stdio: ["ignore", R.logFd, R.logFd] });
  R.proc = p;
  R.exited = null;
  p.on("exit", (code) => (R.exited = code));
  return p;
};
const logTail = (R, n = 400) => readFileSync(join(WORK, `${R.name}.log`), "utf8").slice(-n).replace(/\s+/g, " ");
const stateOf = (R) => {
  try {
    return JSON.parse(readFileSync(R.stateFile, "utf8"));
  } catch {
    return null;
  }
};
for (const R of RES) startRes(R, { first: true });

// ------------------------------------------------ users
async function user(n, resolverIndex) {
  const key = userKeys[n - 1];
  const evmKey = keccak256(toBytes(`scenario-user/${n}/${T0}`));
  const evm = evmOf(evmKey);
  await rpc("hardhat_setBalance", [evm.account.address, "0x56bc75e2d63100000"]); // 100 ETH
  await mint(evm.account.address, 5000n * 10n ** 6n);
  const a = new IceRootApi(iceUrl("A", `u${n}`), { expect: EXPECT });
  const b = new IceRootApi(iceUrl("B", `u${n}`), { expect: EXPECT });
  const pool = new RelayPool([board.url]);
  await pool.ready();
  const m = createMarket({ ice: { genesisHash: manifest.genesisHash, hrp: NET.hrp }, evm: { chainId: 31337, escrow, fromBlock, minConfirmations: MIN_CONF }, timing: TIMING }, { pool, evmPub: pub, ice: a, iceAll: [a, b] });
  for (let k = 0; k < 120 && m.resolvers().length < NRES; k++) await sleep(500);
  const signer = keySigner({ core, chain: ichain, key, ice: a, iceAll: [a, b] });
  return { n, key, evm, m, signer, ice: key.address, evmAddr: evm.account.address, R: RES[resolverIndex], act: { evm, iceSigner: signer } };
}
async function swapWith(u, side, token, amount) {
  for (let k = 0; k < 60; k++) {
    const rec = await requestQuotes(u.m, { side, token, rootAmount: amount.toString(), userIce: u.ice, userEvm: u.evmAddr, waitMs: 10_000 });
    const q = rec.quotes.find((x) => sameEvm(x.resolverEvm, u.R.evm));
    if (q) {
      try {
        await takeQuote(u.m, rec, q, side === "sell" ? { iceSigner: u.signer } : { evm: u.evm });
        return rec;
      } catch (e) {
        if (rec.userLock || rec.userLockTx) throw e;
        log(`U${u.n} take: ${e.message.slice(0, 100)}; asking again`);
      }
    }
    await sleep(5000);
  }
  throw new Error(`no quote from ${u.R.name}`);
}
async function until(u, rec, states, act = {}, seconds = 3600) {
  const end = Date.now() + seconds * 1000;
  while (Date.now() < end) {
    await advance(u.m, rec, act).catch((e) => log(`U${u.n} advance: ${e.shortMessage ?? e.message}`));
    if (states.includes(rec.state)) return rec.state;
    await sleep(5000);
  }
  throw new Error(`U${u.n}: still ${rec.state} after ${seconds}s`);
}
const entryOf = (R, rec) => stateOf(R)?.[rec.id];

const reorgWindow = (() => {
  let q = Promise.resolve();
  return (fn) => {
    const run = q.then(fn, fn);
    q = run.catch(() => {});
    return run;
  };
})();
// A snapshot at every block from now on, to go back to the one before a given block.
function blockSnapshots() {
  const snaps = new Map();
  let stop = false;
  (async () => {
    let last = -1;
    while (!stop) {
      const n = Number(await pub.getBlockNumber());
      if (n !== last) {
        snaps.set(n, await rpc("evm_snapshot"));
        last = n;
      }
      await sleep(300);
    }
  })();
  return { snaps, stop: () => (stop = true) };
}
const rawOf = (t) => serializeTransaction({ chainId: 31337, nonce: t.nonce, to: t.to, value: t.value, data: t.input, gas: t.gas, type: t.type, maxFeePerGas: t.maxFeePerGas, maxPriorityFeePerGas: t.maxPriorityFeePerGas, accessList: t.accessList ?? [] }, { r: t.r, s: t.s, yParity: t.yParity });
// Revert to the state before block `n` and send again every transaction of the dropped blocks except `drop`.
async function reorgBefore(snaps, n, drop) {
  const tip = Number(await pub.getBlockNumber());
  const txs = [];
  for (let b = n; b <= tip; b++) txs.push(...(await pub.getBlock({ blockNumber: BigInt(b), includeTransactions: true })).transactions);
  await rpc("evm_revert", [snaps.get(n - 1)]);
  await rpc("evm_setIntervalMining", [2000]);
  let sent = 0;
  for (const t of txs) if (t.hash !== drop) await rpc("eth_sendRawTransaction", [rawOf(t)]).then(() => sent++).catch(() => {});
  return { depth: tip - n + 1, txs: txs.length, sent };
}

// ------------------------------------------------ the scenarios
const results = {};
async function S1() {
  const u = await user(1, 0);
  const amount = Root.parse("30");
  const rec = await swapWith(u, "sell", usdc, amount);
  log(`S1 U1 sells ${Root.format(amount)} ROOT to ${u.R.name}: ROOT lock ${short(rec.userLock)}; waiting for the resolver's token lock`);
  await until(u, rec, ["ready_to_claim"], {}, 1800);
  // the resolver's own node goes down; the public relay reports this lock as claimed
  cl("A:rs1").drop = true;
  cl("B:rs1").lie.set(rec.userLock, { state: "claimed", secret: strip0x(keccak256(toBytes("made up"))), closed: { transaction_identifier: { hash: "11".repeat(32) }, height: 1 } });
  log("S1 relay A of RS1 down, relay B tells RS1 the ROOT lock is claimed; U1 claims the tokens");
  await until(u, rec, ["claimed", "completed"], u.act, 600);
  let e;
  for (let k = 0; k < 40 && !(e = entryOf(u.R, rec))?.claimTx; k++) await sleep(3000);
  log(`S1 RS1's record of the swap: claimTx ${JSON.stringify(e?.claimTx)}, done ${e?.done}`);
  await sleep(30_000);
  cl("A:rs1").drop = false;
  cl("B:rs1").lie.clear();
  log("S1 both relays honest again; watching for 3 minutes");
  await sleep(180_000);
  const l = await mon.lock(rec.userLock);
  e = entryOf(u.R, rec);
  log(`S1 after 3 min: U1's ROOT lock is ${l.state} (expiry ${l.expiryHeight}); RS1 claimTx ${JSON.stringify(e?.claimTx)}, done ${e?.done}`);
  let l2 = l;
  for (let k = 0; k < 60 && l2.state === "open"; k++) {
    await sleep(5000);
    l2 = await mon.lock(rec.userLock);
  }
  log(`S1 later: U1's ROOT lock is ${l2.state}${l2.state === "claimed" ? " (by RS1: no loss)" : ""}; RS1 claimTx ${JSON.stringify(entryOf(u.R, rec)?.claimTx)}`);
  results.S1 = { reproduced: l2.state === "open" && String(e?.claimTx).startsWith("already"), claimed: l2.state === "claimed", lock: rec.userLock };
  if (WAIT_EXPIRY && results.S1.reproduced) {
    for (;;) {
      const x = await mon.lock(rec.userLock);
      if (x.state !== "open") break;
      if (x.expiryFinal) await u.signer.refund({ lockId: rec.userLock }).catch(() => {});
      await sleep(30_000);
    }
    const x = await mon.lock(rec.userLock);
    const tok = await tokenBalance(pub, usdc, u.evmAddr);
    log(`S1 end: U1's ROOT lock ${x.state}; U1 holds ${tok - 5000n * 10n ** 6n} USDC units from the swap and its ROOT back: RS1 paid ${rec.quote.tokenAmount} USDC units for nothing`);
    results.S1.loss = x.state === "refunded";
  }
}

async function S2() {
  // The new save sequence: write .tmp and fsync; unlink .bak; link the state file to .bak; rename
  // .tmp over the state file. The resolver is killed once it has locked ROOT for the user, and
  // started again from the files a crash at each point of that sequence leaves.
  const u = await user(2, 1);
  const amount = Root.parse("20");
  const rec = await swapWith(u, "buy", usdc, amount);
  log(`S2 U2 buys ${Root.format(amount)} ROOT from ${u.R.name}: token lock ${short(rec.userLock)}; waiting for the resolver's ROOT lock`);
  await until(u, rec, ["ready_to_claim"], {}, 1800);
  const R = u.R;
  const st = R.stateFile;
  const knows = () => !!stateOf(R)?.[rec.id]?.myLock;
  R.proc.kill("SIGKILL");
  await sleep(1000);
  const cur = readFileSync(st, "utf8");
  const prev = existsSync(`${st}.bak`) ? readFileSync(`${st}.bak`, "utf8") : cur;
  const newer = JSON.stringify({ ...JSON.parse(cur) }); // the write in progress (same content: nothing acted on it yet)
  const outcome = [];
  // 0. the lock file a SIGKILL leaves behind
  {
    startRes(R, { removeLock: false });
    await sleep(15_000);
    outcome.push(`stale .lock, nothing removed by hand: ${R.exited != null ? `refused to start (exit ${R.exited}): "${logTail(R, 220).trim().slice(-160)}"` : knows() ? "started (lock taken over), knows the swap" : "started WITHOUT the swap"}`);
    if (R.exited == null) R.proc.kill("SIGKILL");
  }
  const layouts = {
    "after .tmp written": () => (writeFileSync(st, cur), writeFileSync(`${st}.bak`, prev), writeFileSync(`${st}.tmp`, newer)),
    "after .bak unlinked": () => (writeFileSync(st, cur), rmSync(`${st}.bak`, { force: true }), writeFileSync(`${st}.tmp`, newer)),
    "after .bak linked": () => (writeFileSync(st, cur), writeFileSync(`${st}.bak`, cur), writeFileSync(`${st}.tmp`, newer)),
    "after rename": () => (writeFileSync(st, newer), writeFileSync(`${st}.bak`, cur), rmSync(`${st}.tmp`, { force: true })),
    "state file missing, .bak present (the r4 window)": () => (rmSync(st, { force: true }), writeFileSync(`${st}.bak`, cur), rmSync(`${st}.tmp`, { force: true })),
  };
  for (const [name, make] of Object.entries(layouts)) {
    make();
    startRes(R);
    await sleep(15_000);
    const ok = R.exited == null && knows();
    outcome.push(`${name}: ${R.exited != null ? `refused to start (exit ${R.exited})` : ok ? "started, knows the swap" : "started WITHOUT the swap"}`);
    if (R.exited == null) R.proc.kill("SIGKILL");
    await sleep(1000);
  }
  // the operator restores the copy, as the refusal asks
  writeFileSync(st, cur);
  rmSync(`${st}.tmp`, { force: true });
  startRes(R);
  await sleep(15_000);
  outcome.push(`restored by hand: ${R.exited != null ? "refused" : knows() ? "started, knows the swap" : "started WITHOUT the swap"}`);
  for (const o of outcome) log(`S2 ${o}`);
  await until(u, rec, ["claimed", "completed"], u.act, 900);
  log("S2 U2 claimed the ROOT (the secret is public on IceRoot); waiting for RS2's claim of the tokens");
  let l;
  for (let k = 0; k < 60; k++) {
    l = await readEvmLock(pub, escrow, with0x(rec.userLock));
    if (l?.state !== 1) break;
    await sleep(5000);
  }
  log(`S2 U2's token lock is ${["none", "open", "claimed", "refunded"][l?.state ?? 0]}${l?.state === 2 ? " (claimed by RS2: no loss)" : ""}`);
  results.S2 = { outcome, loss: l?.state !== 2 };
}

async function S3() {
  const u = await user(3, 0);
  const amount = Root.parse("25");
  const rec = await swapWith(u, "buy", usdc, amount);
  log(`S3 U3 buys ${Root.format(amount)} ROOT from ${u.R.name}: token lock ${short(rec.userLock)}; waiting for the resolver's ROOT lock`);
  await until(u, rec, ["ready_to_claim"], {}, 1800);
  await reorgWindow(async () => {
  const bs = blockSnapshots();
  await sleep(2500);
  await until(u, rec, ["claiming", "claimed", "completed"], u.act, 600);
  log("S3 U3 claimed the ROOT; waiting for RS1's claim of the tokens to land");
  let claimBlock = null, claimTx = null;
  for (let k = 0; k < 600 && claimBlock == null; k++) {
    const logs = await pub.getContractEvents({ address: escrow, abi: ESCROW_ABI, eventName: "Claimed", args: { lockId: with0x(rec.userLock) }, fromBlock: BigInt(fromBlock) });
    if (logs.length) [claimBlock, claimTx] = [Number(logs[0].blockNumber), logs[0].transactionHash];
    else await sleep(500);
  }
  if (claimBlock == null) throw new Error("S3: RS1 never claimed");
  while (Number(await pub.getBlockNumber()) < claimBlock + 1) await sleep(300);
  await sleep(3000); // RS1 has seen its receipt
  bs.stop();
  const r = await reorgBefore(bs.snaps, claimBlock, claimTx);
  log(`S3 reorganization from block ${claimBlock} (depth ${r.depth}): RS1's claim ${short(claimTx)} dropped, ${r.sent} of ${r.txs - 1} other transactions sent again`);
  });
  await sleep(120_000);
  const l = await readEvmLock(pub, escrow, with0x(rec.userLock));
  const e = entryOf(u.R, rec);
  log(`S3 after 2 min: U3's token lock is ${["none", "open", "claimed", "refunded"][l?.state ?? 0]}; RS1's record: claimTx ${short(e?.claimTx)}, done ${e?.done}`);
  let l2 = l;
  for (let k = 0; k < 60 && l2?.state === 1; k++) {
    await sleep(5000);
    l2 = await readEvmLock(pub, escrow, with0x(rec.userLock));
  }
  log(`S3 later: U3's token lock is ${["none", "open", "claimed", "refunded"][l2?.state ?? 0]}; RS1's record: claimTx ${short(entryOf(u.R, rec)?.claimTx)}, claimConfirmed ${entryOf(u.R, rec)?.claimConfirmed}`);
  results.S3 = { reproduced: l2?.state === 1 && e?.done === true, claimedAgain: l2?.state === 2 };
  if (WAIT_EXPIRY && results.S3.reproduced) {
    for (;;) {
      const x = await readEvmLock(pub, escrow, with0x(rec.userLock));
      if (x.state !== 1) break;
      if ((await evmNow(pub)) >= x.expiry) await pub.waitForTransactionReceipt({ hash: await u.evm.wallet.writeContract({ address: escrow, abi: ESCROW_ABI, functionName: "refund", args: [with0x(rec.userLock)] }) }).catch(() => {});
      await sleep(30_000);
    }
    const x = await readEvmLock(pub, escrow, with0x(rec.userLock));
    log(`S3 end: U3's token lock ${["none", "open", "claimed", "refunded"][x.state]}: RS1 gave ${Root.format(amount)} ROOT for nothing`);
    results.S3.loss = x.state === 3;
  }
}

async function S4() {
  // r6 reports "completed" only once the claim is MIN_CONF deep. A reorganization that drops the
  // claim before that depth must leave the client claiming again.
  const u = await user(4, 0);
  const amount = Root.parse("20");
  const rec = await swapWith(u, "sell", NATIVE, amount);
  const eth0 = await pub.getBalance({ address: u.evmAddr });
  log(`S4 U4 sells ${Root.format(amount)} ROOT for ETH to ${u.R.name}: ROOT lock ${short(rec.userLock)}; waiting for the resolver's token lock`);
  await until(u, rec, ["ready_to_claim"], {}, 1800);
  let r, stAt;
  await reorgWindow(async () => {
    const bs = blockSnapshots();
    await sleep(2500);
    // one call of advance sends the claim and waits for its receipt
    await advance(u.m, rec, u.act);
    const rc = await pub.getTransactionReceipt({ hash: rec.claimTx });
    stAt = rec.state;
    await sleep(2500);
    bs.stop();
    const depth = Number(await pub.getBlockNumber()) - Number(rc.blockNumber) + 1;
    r = await reorgBefore(bs.snaps, Number(rc.blockNumber), rec.claimTx);
    log(`S4 the client said "${stAt}" with its claim ${depth} block(s) deep (it needs ${MIN_CONF}); reorganization from block ${rc.blockNumber}: claim dropped, ${r.sent} of ${r.txs - 1} other transactions sent again`);
  });
  const st = await until(u, rec, ["completed"], u.act, 900).catch((e) => `not completed (${e.message})`);
  const l = await readEvmLock(pub, escrow, with0x(rec.resolverLock));
  const ul = await mon.lock(rec.userLock);
  const got = (await pub.getBalance({ address: u.evmAddr })) - eth0;
  log(`S4 then: the client says "${st}"; RS1's token lock for U4 is ${["none", "open", "claimed", "refunded"][l?.state ?? 0]}, U4's ROOT lock is ${ul.state}; U4's ETH balance moved ${got} wei (quote ${rec.quote.tokenAmount}, less gas)`);
  results.S4 = { reproduced: !(l?.state === 2), claimedAgain: l?.state === 2, notes: rec.notes };
}

async function S5() {
  const u = await user(5, 1);
  const amount = Root.parse("15");
  const rec = await swapWith(u, "sell", usdc, amount);
  log(`S5 U5 sells ${Root.format(amount)} ROOT to ${u.R.name}: ROOT lock ${short(rec.userLock)}; waiting for the resolver's token lock`);
  await until(u, rec, ["ready_to_claim"], {}, 1800);
  cl("A:rs2").drop = true;
  log("S5 relay A of RS2 down (relay B up and honest); U5 claims the tokens");
  await until(u, rec, ["claimed", "completed"], u.act, 600);
  const t = Date.now();
  await sleep(300_000);
  const l = await mon.lock(rec.userLock);
  const tip = await mon.status();
  const e = entryOf(u.R, rec);
  const errs = readFileSync(join(WORK, "RS2.log"), "utf8").split("\n").filter((x) => x.includes(rec.id.slice(0, 8)) && /account\/details|network\/configuration|network\/fees/.test(x));
  log(`S5 after ${Math.round((Date.now() - t) / 1000)}s with relay A down: U5's ROOT lock is ${l.state} (${l.expiryHeight - tip.height} blocks before expiry); RS2 has the secret: ${!!e?.secret}, claimTx ${short(e?.claimTx)}; ${errs.length} failed attempts in its log, e.g. "${errs[0]?.slice(25, 140)}"`);
  results.S5 = { reproduced: l.state === "open" && !!e?.secret && !e?.claimTx };
  cl("A:rs2").drop = false;
  for (let k = 0; k < 40; k++) {
    if ((await mon.lock(rec.userLock)).state === "claimed") break;
    await sleep(5000);
  }
  log(`S5 relay A back: U5's ROOT lock is ${(await mon.lock(rec.userLock)).state} ${Math.round((Date.now() - t) / 1000)}s after the user's claim`);
}

// ------------------------------------------------ r10: rollbacks against the start-up recovery

// The first state of R matching pred, as text (a copy an operator could restore).
function watchCopy(R, pred) {
  const w = { copy: null, stop: () => clearInterval(t) };
  const t = setInterval(() => {
    if (w.copy) return;
    try {
      const txt = readFileSync(R.stateFile, "utf8");
      if (pred(JSON.parse(txt))) w.copy = txt;
    } catch {
      /* mid-write */
    }
  }, 200);
  return w;
}
const journalOf = (R) => (existsSync(`${R.stateFile}.locks`) ? readFileSync(`${R.stateFile}.locks`, "utf8").split("\n").filter(Boolean).map((x) => x.split(" ")) : []);
// Kill R (if running), put `text` in place as its state file (null: delete it, first run), start it,
// and wait for the line it writes once the start-up recovery has run and the board is subscribed.
async function restart(R, text, { first = false } = {}) {
  if (R.proc && R.exited == null) {
    R.proc.kill("SIGKILL");
    await sleep(1000);
  }
  if (text == null) rmSync(R.stateFile, { force: true });
  else writeFileSync(R.stateFile, text);
  rmSync(`${R.stateFile}.bak`, { force: true });
  rmSync(`${R.stateFile}.tmp`, { force: true });
  const logFile = join(WORK, `${R.name}.log`);
  const pos = readFileSync(logFile).length;
  const t0 = Date.now();
  startRes(R, { first });
  for (let k = 0; k < 7200; k++) {
    await sleep(1000);
    const txt = readFileSync(logFile).subarray(pos).toString();
    if (/ resolver 0x[0-9a-fA-F]{40} \//.test(txt)) return { seconds: Math.round((Date.now() - t0) / 1000), text: txt };
    if (R.exited != null) throw new Error(`${R.name} exited: ${txt.slice(-300)}`);
  }
  return { seconds: null, text: readFileSync(logFile).subarray(pos).toString() };
}
const evmState = (l) => ["none", "open", "claimed", "refunded"][l?.state ?? 0];
async function warpEvmTo(t) {
  const now = await evmNow(pub);
  if (t > now) {
    await rpc("evm_increaseTime", [t - now]);
    await rpc("evm_mine", []);
  }
}
const NEED_BUY = Math.ceil(TIMING.iceShortBlocks * TIMING.blockSeconds * TIMING.blockRateFactor) + TIMING.safetySeconds + TIMING.stallSeconds;
const NEED_SELL_BLOCKS = Math.ceil((TIMING.evmShortSeconds + TIMING.safetySeconds) / TIMING.blockSeconds) + Math.ceil(120 / TIMING.blockSeconds);

async function S6() {
  const u = await user(6, 0);
  const R = u.R;
  const amount = Root.parse("20");
  const w = watchCopy(R, (st) => Object.values(st).some((e) => e.request?.side === "buy" && sameEvm(e.request.userEvm, u.evmAddr) && e.userLock && !e.myLock));
  const rec = await swapWith(u, "buy", usdc, amount);
  log(`S6 U6 buys ${Root.format(amount)} ROOT from ${R.name}: token lock ${short(rec.userLock)}; waiting for the resolver's ROOT lock`);
  await until(u, rec, ["ready_to_claim"], {}, 1800);
  w.stop();
  if (!w.copy) throw new Error("S6: no copy of the state between the user's lock and the resolver's lock");
  R.proc.kill("SIGKILL");
  log(`S6 ${R.name} killed after its ROOT lock ${short(rec.resolverLock)} (journal: ${journalOf(R).filter(([h]) => h === rec.request.hashLock).length} line(s) for this hash lock); U6 claims the ROOT`);
  await until(u, rec, ["claimed", "completed"], u.act, 900);
  const ul = await readEvmLock(pub, escrow, with0x(rec.userLock));
  const left0 = Number(ul.expiry) - (await evmNow(pub));
  if (left0 > NEED_BUY - 120) await warpEvmTo(Number(ul.expiry) - NEED_BUY + 120);
  const left = Number(ul.expiry) - (await evmNow(pub));
  log(`S6 the secret is public on IceRoot; Ethereum time moved on: U6's token lock has ${left}s left (a new ROOT lock would need ${NEED_BUY}s). The operator restores ${R.name} from the copy made after U6's lock and before ${R.name}'s ROOT lock`);
  const r = await restart(R, w.copy);
  log(`S6 ${R.name} listening again ${r.seconds}s after its start`);
  await sleep(180_000);
  const e = entryOf(R, rec);
  const l2 = await readEvmLock(pub, escrow, with0x(rec.userLock));
  log(`S6 3 min after the restart: U6's token lock is ${evmState(l2)}; ${R.name}'s record: myLock ${short(e?.myLock)}, waiting "${e?.waiting}", done ${e?.done}`);
  results.S6 = { reproduced: l2?.state === 1 && !e?.myLock, waiting: e?.waiting };
  if (WAIT_EXPIRY && results.S6.reproduced) {
    await warpEvmTo(Number(ul.expiry) + 5);
    await pub.waitForTransactionReceipt({ hash: await u.evm.wallet.writeContract({ address: escrow, abi: ESCROW_ABI, functionName: "refund", args: [with0x(rec.userLock)] }) });
    const x = await readEvmLock(pub, escrow, with0x(rec.userLock));
    const rl = await mon.lock(rec.resolverLock);
    log(`S6 end (Ethereum time moved to the expiry): U6's token lock ${evmState(x)}, ${R.name}'s ROOT lock ${rl.state}: U6 holds the ${Root.format(amount)} ROOT and its ${rec.quote.tokenAmount} USDC units back; ${R.name} lost the ROOT`);
    results.S6.loss = x.state === 3 && rl.state === "claimed";
  }
}

async function S7() {
  const u = await user(7, 1);
  const R = u.R;
  const amount = Root.parse("20");
  const w = watchCopy(R, (st) => Object.values(st).some((e) => e.request?.side === "sell" && e.request.userIce === u.ice && e.userLock && !e.lockTx));
  const rec = await swapWith(u, "sell", usdc, amount);
  log(`S7 U7 sells ${Root.format(amount)} ROOT to ${R.name}: ROOT lock ${short(rec.userLock)}; waiting for the resolver's token lock`);
  await until(u, rec, ["ready_to_claim"], {}, 1800);
  w.stop();
  if (!w.copy) throw new Error("S7: no copy of the state between the user's lock and the resolver's lock");
  R.proc.kill("SIGKILL");
  log(`S7 ${R.name} killed after its escrow lock ${short(rec.resolverLock)}; U7 claims the tokens`);
  await until(u, rec, ["claimed", "completed"], u.act, 900);
  const ul = await mon.lock(rec.userLock);
  for (;;) {
    const tip = await mon.status();
    if (tip.height > ul.expiryHeight - NEED_SELL_BLOCKS + 2 && nowS() > rec.quote.validUntil + TIMING.orderLockWindowSeconds + 600 + 5) break;
    await sleep(20_000);
  }
  log(`S7 the secret is public on Ethereum; U7's ROOT lock no longer has the time a new escrow lock needs. The operator restores ${R.name} from the copy made after U7's lock and before ${R.name}'s escrow lock`);
  const r = await restart(R, w.copy);
  log(`S7 ${R.name} listening again ${r.seconds}s after its start`);
  await sleep(120_000);
  const e = entryOf(R, rec);
  const l2 = await mon.lock(rec.userLock);
  log(`S7 2 min after the restart: U7's ROOT lock is ${l2.state}; ${R.name}'s record: lockTx ${short(e?.lockTx)}, released ${e?.released}, done ${e?.done}, waiting "${e?.waiting}"`);
  results.S7 = { reproduced: l2.state === "open" && e?.done === true && !e?.lockTx, waiting: e?.waiting };
  if (WAIT_EXPIRY && results.S7.reproduced) {
    for (;;) {
      const x = await mon.lock(rec.userLock);
      if (x.state !== "open") break;
      if (x.expiryFinal) await u.signer.refund({ lockId: rec.userLock }).catch(() => {});
      await sleep(30_000);
    }
    const x = await mon.lock(rec.userLock);
    const t = await readEvmLock(pub, escrow, with0x(rec.resolverLock));
    log(`S7 end: U7's ROOT lock ${x.state}; ${R.name}'s escrow lock ${evmState(t)}: U7 holds its ROOT and the ${rec.quote.tokenAmount} USDC units; ${R.name} paid for nothing`);
    results.S7.loss = x.state === "refunded" && t?.state === 2;
  }
}

async function S8() {
  const u = await user(8, 2);
  const R = u.R;
  const amount = Root.parse("20");
  await sleep(5000);
  const pre = readFileSync(R.stateFile, "utf8");
  const hold = { on: true, held: [] };
  evmHold.set(R.name, hold);
  const rec = await swapWith(u, "sell", NATIVE, amount);
  log(`S8 U8 sells ${Root.format(amount)} ROOT for ETH to ${R.name}: ROOT lock ${short(rec.userLock)}; ${R.name}'s next Ethereum transactions are held (a mempool that does not include them yet)`);
  for (let k = 0; k < 1800 && !hold.held.length; k++) await sleep(1000);
  if (!hold.held.length) throw new Error("S8: the resolver never sent its escrow lock");
  await sleep(1500);
  log(`S8 ${R.name}'s escrow lock is in the mempool; ${R.name} is stopped and its state restored from a copy from before the swap`);
  const r = await restart(R, pre);
  log(`S8 ${R.name} listening again ${r.seconds}s after its start (${(r.text.match(/recovered/g) ?? []).length} recovered swaps in its log)`);
  await sleep(30_000);
  hold.on = false;
  for (const raw of hold.held) await rpc("eth_sendRawTransaction", [raw]).catch((e) => log(`S8 release: ${e.message}`));
  log(`S8 ${hold.held.length} held transaction(s) of ${R.name} reach the chain`);
  await until(u, rec, ["claimed", "completed"], u.act, 1200);
  log(`S8 U8 claimed the ETH (the secret is public on Ethereum); watching ${R.name} for 3 minutes`);
  await sleep(180_000);
  const st = stateOf(R) ?? {};
  const known = Object.values(st).some((e) => e.request?.hashLock === rec.request.hashLock);
  const l = await mon.lock(rec.userLock);
  log(`S8 then: U8's ROOT lock is ${l.state}; ${R.name}'s state ${known ? "knows" : "does not know"} the swap`);
  results.S8 = { reproduced: l.state === "open" && !known };
  if (WAIT_EXPIRY && results.S8.reproduced) {
    for (;;) {
      const x = await mon.lock(rec.userLock);
      if (x.state !== "open") break;
      if (x.expiryFinal) await u.signer.refund({ lockId: rec.userLock }).catch(() => {});
      await sleep(30_000);
    }
    const x = await mon.lock(rec.userLock);
    log(`S8 end: U8's ROOT lock ${x.state}: U8 holds its ROOT and ${rec.quote.tokenAmount} wei; ${R.name} paid for nothing`);
    results.S8.loss = x.state === "refunded";
  }
}

async function S9() {
  const u = await user(9, 3);
  const R = u.R;
  const amount = Root.parse("20");
  await sleep(5000);
  const pre = readFileSync(R.stateFile, "utf8");
  const j0 = journalOf(R).length;
  const held = [];
  let lockId = null;
  iceHold.set(R.name.toLowerCase(), (route, body) => {
    if (route !== "/transaction/submit") return null;
    if (!lockId) {
      const jl = journalOf(R);
      if (jl.length <= j0) return null;
      lockId = jl.at(-1)[1];
    }
    held.push(body);
    return JSON.stringify({ accepted: [{ hash: lockId }] });
  });
  const rec = await swapWith(u, "buy", usdc, amount);
  log(`S9 U9 buys ${Root.format(amount)} ROOT from ${R.name}: token lock ${short(rec.userLock)}; ${R.name}'s next IceRoot transactions are held (a mempool that does not include them yet)`);
  for (let k = 0; k < 1800 && !held.length; k++) await sleep(1000);
  if (!held.length) throw new Error("S9: the resolver never sent its ROOT lock");
  await sleep(1500);
  log(`S9 ${R.name}'s ROOT lock ${short(lockId)} (journaled) is in the mempool; ${R.name} is stopped for 150 s (past the board's two-minute replay of requests and takes) and its state restored from a copy from before the swap`);
  R.proc.kill("SIGKILL");
  await sleep(150_000);
  const r = await restart(R, pre);
  log(`S9 ${R.name} listening again ${r.seconds}s after its start (${(r.text.match(/recovered/g) ?? []).length} recovered swaps in its log)`);
  await sleep(30_000);
  iceHold.delete(R.name.toLowerCase());
  for (const b of held) {
    await new Promise((resolve) => {
      const out = http.request({ host: NODES.A, port: NET.ports.api, path: "/api/transaction/submit", method: "POST", headers: { "content-type": "application/json", "content-length": b.length } }, (x) => (x.resume(), x.on("end", resolve)));
      out.on("error", resolve);
      out.end(b);
    });
  }
  log(`S9 ${held.length} held submission(s) of ${R.name} reach the node`);
  await until(u, rec, ["ready_to_claim"], {}, 1800);
  await until(u, rec, ["claimed", "completed"], u.act, 900);
  log(`S9 U9 claimed the ROOT (the secret is public on IceRoot); watching ${R.name} for 3 minutes`);
  await sleep(180_000);
  const known = Object.values(stateOf(R) ?? {}).some((e) => e.request?.hashLock === rec.request.hashLock);
  const ul = await readEvmLock(pub, escrow, with0x(rec.userLock));
  log(`S9 then: U9's token lock is ${evmState(ul)}; ${R.name}'s state ${known ? "knows" : "does not know"} the swap`);
  results.S9 = { reproduced: ul.state === 1 && !known };
  if (WAIT_EXPIRY && results.S9.reproduced) {
    await warpEvmTo(Number(ul.expiry) + 5);
    await pub.waitForTransactionReceipt({ hash: await u.evm.wallet.writeContract({ address: escrow, abi: ESCROW_ABI, functionName: "refund", args: [with0x(rec.userLock)] }) });
    const x = await readEvmLock(pub, escrow, with0x(rec.userLock));
    log(`S9 end (Ethereum time moved to the expiry): U9's token lock ${evmState(x)}: U9 holds ${Root.format(amount)} ROOT and its ${rec.quote.tokenAmount} USDC units back; ${R.name} lost the ROOT`);
    results.S9.loss = x.state === 3;
  }
}

async function S10() {
  const u = await user(10, 4);
  const R = u.R;
  const N = Number(arg("--flood", "5200"));
  const per = 130;
  const nk = Math.ceil(N / per);
  const fk = Array.from({ length: nk }, (_, i) => core.keyFromPhrase(ichain, up, { index: 100 + i }));
  {
    const acc = await mon.account(bank.address);
    const t = core.transfer(ichain, bank, acc.nextNonce, await mon.buildContext(), fk.map((k) => ({ address: k.address, amount: Root.parse(String(per * 1.2 + 10)) })));
    await mon.submit(t.bytes);
    while ((await mon.balance(fk.at(-1).address)) === 0n) await sleep(4000);
  }
  const tip0 = await mon.status();
  const t0 = Date.now();
  let sent = 0;
  await Promise.all(fk.map(async (k, i) => {
    const api = new IceRootApi(iceUrl("A", `f${i}`), { expect: { ...EXPECT, cacheMs: 0, lockCacheMs: 0 } });
    const acc = await api.account(k.address);
    const ctx = await api.buildContext();
    for (let j = 0; j < per && i * per + j < N; j++) {
      const t = core.htlcLock(ichain, k, acc.nextNonce + BigInt(j), ctx, { recipient: R.ice, amount: 1n, hashLock: strip0x(keccak256(toBytes(`s10/${T0}/${i}/${j}`))), expiryHeight: tip0.height + 3000 });
      await api.submit(t.bytes).then(() => sent++).catch((e) => log(`S10 flood f${i}: ${e.message.slice(0, 80)}`));
    }
  }));
  const reader = new IceRootApi(iceUrl("B", "s10reader"), { expect: { ...EXPECT, cacheMs: 0, lockCacheMs: 0 } });
  let listed = 0;
  for (let k = 0; k < 120; k++) {
    await sleep(15_000);
    listed = (await reader.incomingHashLocks(R.ice, { max: 100_000 }).catch(() => [])).length;
    if (listed >= sent) break;
  }
  log(`S10 ${sent} dust ROOT locks of 1 unit sent to ${R.name} from ${nk} addresses in ${Math.round((Date.now() - t0) / 1000)}s; ${listed} open locks listed for it`);
  // the sale: the seller's own lock id is chosen to sort after the dust (a few signatures)
  const pre = readFileSync(R.stateFile, "utf8");
  let rec, q;
  for (let k = 0; k < 30 && !q; k++) {
    rec = await requestQuotes(u.m, { side: "sell", token: usdc, rootAmount: Root.parse("20").toString(), userIce: u.ice, userEvm: u.evmAddr, waitMs: 10_000 });
    q = rec.quotes.find((x) => sameEvm(x.resolverEvm, R.evm));
  }
  if (!q) throw new Error("S10: no quote");
  rec.quote = q;
  const tip = await mon.status();
  const acc = await mon.account(u.ice);
  const ctx = await mon.buildContext();
  let t;
  let tries = 0;
  for (let k = 0; ; k++) {
    tries++;
    t = core.htlcLock(ichain, u.key, acc.nextNonce, ctx, { recipient: q.resolverIce, amount: Root.parse("20"), hashLock: rec.request.hashLock, expiryHeight: tip.height + TIMING.iceLongBlocks + k });
    if (t.lockId.startsWith("ff")) break;
  }
  rec.userLock = t.lockId;
  rec.iceExpiryHeight = tip.height + TIMING.iceLongBlocks + tries - 1;
  await mon.submit(t.bytes);
  await u.m.pool.publish(makeTake(rec.boardSecret, { request: rec.request, quote: q, lockId: t.lockId }));
  rec.state = "user_locked";
  log(`S10 U10 sells 20 ROOT to ${R.name}: its ROOT lock ${short(t.lockId)} (${tries} signatures to sort it after the dust), TAKE sent`);
  await until(u, rec, ["ready_to_claim"], {}, 2400);
  log(`S10 ${R.name} locked the tokens (${short(rec.resolverLock)}); it is stopped and its state restored from a copy from before the sale`);
  const c = [cl(`A:${R.name.toLowerCase()}`), cl(`B:${R.name.toLowerCase()}`)];
  const before = c.map((x) => ({ ...x.routes }));
  const r = await restart(R, pre);
  const reads = c.map((x, i) => (x.routes["/api/lock"] ?? 0) - (before[i]["/api/lock"] ?? 0));
  const recovered = (r.text.match(/recovered a sale/g) ?? []).length;
  log(`S10 ${R.name} listening again ${r.seconds}s after its start; /lock reads during the start-up: relay A ${reads[0]}, relay B ${reads[1]}; ${recovered} sale(s) recovered; recovery messages: ${(r.text.match(/recovering swaps[^\n]*/g) ?? []).slice(0, 2).join(" | ")}`);
  await until(u, rec, ["claimed", "completed"], u.act, 900);
  log(`S10 U10 claimed the tokens (the secret is public on Ethereum); watching ${R.name} for 3 minutes`);
  await sleep(180_000);
  const known = Object.values(stateOf(R) ?? {}).some((e) => e.request?.hashLock === rec.request.hashLock);
  const l = await mon.lock(rec.userLock);
  log(`S10 then: U10's ROOT lock is ${l.state}; ${R.name}'s state ${known ? "knows" : "does not know"} the swap`);
  results.S10 = { reproduced: l.state === "open" && !known, startSeconds: r.seconds, lockReads: reads, flood: sent };
  if (WAIT_EXPIRY && results.S10.reproduced) {
    for (;;) {
      const x = await mon.lock(rec.userLock);
      if (x.state !== "open") break;
      if (x.expiryFinal) await u.signer.refund({ lockId: rec.userLock }).catch(() => {});
      await sleep(30_000);
    }
    log(`S10 end: U10's ROOT lock ${(await mon.lock(rec.userLock)).state}: U10 holds its ROOT and the tokens`);
    results.S10.loss = (await mon.lock(rec.userLock)).state === "refunded";
  }
}

const jobs = [];
const ALL = { S1, S2, S3, S4, S5, S6, S7, S8, S9, S10 };
if (argv.includes("--serial")) {
  for (const k of Object.keys(ALL)) if (ONLY.has(k)) await ALL[k]().catch((e) => log(`${k} failed: ${e.stack?.split("\n").slice(0, 3).join(" / ")}`));
} else for (const [k, f] of Object.entries(ALL)) if (ONLY.has(k)) jobs.push(f().catch((e) => log(`${k} failed: ${e.stack?.split("\n").slice(0, 3).join(" / ")}`)));
await Promise.all(jobs);
log(`results: ${JSON.stringify(results)}`);
for (const R of RES) R.proc?.kill("SIGKILL");
board.close();
proxy.close();
evmProxy.close();
core.close();
process.exit(0);
