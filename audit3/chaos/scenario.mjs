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
// Usage: node audit3/chaos/scenario.mjs [--devnet /tmp/r3-chaos] [--rpc http://127.0.0.1:8946]
//        [--work /tmp/r3-chaos-scn] [--only S1,S2,S3,S4] [--wait-expiry]
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createPublicClient, createWalletClient, decodeEventLog, http as viemHttp, keccak256, serializeTransaction, toBytes } from "viem";
import { mnemonicToAccount, privateKeyToAccount } from "viem/accounts";
import { advance, createMarket, keySigner, requestQuotes, takeQuote } from "../../src/client/swap.mjs";
import { RelayPool } from "../../src/board/nostr.mjs";
import { ESCROW_ABI, NATIVE, readEvmLock, tokenBalance, evmNow } from "../../src/evm.mjs";
import { IceRootApi } from "../../src/iceroot/api.mjs";
import { loadCore, Root } from "../../src/iceroot/core.mjs";
import { startRelay } from "../../src/relay/server.mjs";
import { sameEvm, strip0x, with0x } from "../../src/protocol.mjs";

const argv = process.argv.slice(2);
const arg = (n, d) => (argv.includes(n) ? argv[argv.indexOf(n) + 1] : d);
const DEVNET = arg("--devnet", "/tmp/r3-chaos");
const RPC = arg("--rpc", "http://127.0.0.1:8946");
const WORK = arg("--work", "/tmp/r3-chaos-scn");
const ONLY = new Set(arg("--only", "S1,S2,S3,S4").split(","));
const WAIT_EXPIRY = argv.includes("--wait-expiry");
const HERE = fileURLToPath(new URL(".", import.meta.url));
const ROOT_DIR = fileURLToPath(new URL("../../", import.meta.url));
const LOG = join(HERE, "scenario.log");
const TIMING = {
  blockSeconds: 8, iceLongBlocks: 450, iceShortBlocks: 180, evmLongSeconds: 4200, evmShortSeconds: 1860,
  safetySeconds: 600, revealMarginSeconds: 300, finalityMarginBlocks: 10, orderLockWindowSeconds: 180,
  blockRateFactor: 1.5, stallSeconds: 600,
};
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
const cl = (k) => clients.get(k) ?? (clients.set(k, { drop: false, lie: new Map() }), clients.get(k));
let ipn = 0;
const ips = new Map();
const proxy = http.createServer((req, res) => {
  const m = /^\/(A|B)\/([^/]+)(\/.*)$/.exec(req.url);
  const c = cl(`${m[1]}:${m[2]}`);
  const ip = ips.get(m[2]) ?? (ips.set(m[2], `127.120.0.${++ipn}`), ips.get(m[2]));
  const chunks = [];
  req.on("data", (d) => chunks.push(d));
  req.on("end", () => {
    const body = Buffer.concat(chunks);
    if (c.drop) {
      res.writeHead(503, { "content-type": "application/json" });
      return res.end('{"message":"proxy: unavailable"}');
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
const mon = new IceRootApi(iceUrl("A", "mon"), { expect: { ...EXPECT, cacheMs: 0, lockCacheMs: 0 } });
const wallets = JSON.parse(readFileSync(join(DEVNET, "genesis/wallets.json"), "utf8"));
const bank = core.keyFromSeed(ichain, wallets.accounts[1]?.seed ?? wallets.accounts[0].seed);
const phrases = [core.call("phraseGenerate"), core.call("phraseGenerate")];
const resKeys = phrases.map((p) => core.keyFromPhrase(ichain, p));
const up = core.call("phraseGenerate");
const userKeys = [1, 2, 3, 4].map((i) => core.keyFromPhrase(ichain, up, { index: i }));
{
  const acc = await mon.account(bank.address);
  const t = core.transfer(ichain, bank, acc.nextNonce, await mon.buildContext(), [...resKeys.map((k) => ({ address: k.address, amount: Root.parse("4000") })), ...userKeys.map((k) => ({ address: k.address, amount: Root.parse("200") }))]);
  await mon.submit(t.bytes);
  while ((await mon.balance(userKeys[3].address)) === 0n) await sleep(4000);
  log("IceRoot accounts funded");
}

// ------------------------------------------------ board relay and resolvers
const board = await startRelay({ port: 0 });
const market = { iceGenesis: manifest.genesisHash, evmChainId: 31337, escrow };
const RES = [0, 1].map((i) => {
  const name = `RS${i + 1}`;
  const stateFile = join(WORK, `${name}.json`);
  const cfg = {
    name: `scenario ${name}`, stateFile, pollMs: 3000, quoteTtlSeconds: 90, announceEverySeconds: 30, announceTtlSeconds: 600,
    board: { relays: [board.url] },
    ice: { relays: [iceUrl("A", `rs${i + 1}`), iceUrl("B", `rs${i + 1}`)], network: networkFile, chainId: NET.chainId, genesisHash: manifest.genesisHash },
    evm: { chainId: 31337, rpcUrl: RPC, escrow, fromBlock, minConfirmations: 2 },
    markets: [
      { token: NATIVE, symbol: "ETH", decimals: 18, pricing: { source: "fixed", sellPricePerRoot: (10n ** 14n + BigInt(i)).toString(), buyPricePerRoot: (104n * 10n ** 12n - BigInt(i)).toString() }, limits: { minRoot: Root.parse("1").toString(), maxRoot: Root.parse("1000").toString() } },
      { token: usdc, symbol: "USDC", decimals: 6, pricing: { source: "fixed", sellPricePerRoot: String(250_000 + i), buyPricePerRoot: String(260_000 - i) }, limits: { minRoot: Root.parse("1").toString(), maxRoot: Root.parse("1000").toString() } },
    ],
    risk: { failClosed: true }, timing: TIMING,
  };
  const cfgFile = join(WORK, `${name}-config.json`);
  writeFileSync(cfgFile, JSON.stringify(cfg, null, 1));
  return { i, name, stateFile, cfgFile, evm: privateKeyToAccount(HH[1 + i]).address, ice: resKeys[i].address, key: HH[1 + i], logFd: openSync(join(WORK, `${name}.log`), "a"), proc: null };
});
for (const R of RES) await mint(R.evm, 100_000n * 10n ** 6n);
const startRes = (R) => {
  R.proc = spawn(process.execPath, [join(ROOT_DIR, "src/resolver/bot.mjs"), R.cfgFile], { cwd: ROOT_DIR, env: { ...process.env, RESOLVER_EVM_KEY: R.key, RESOLVER_ICE_PHRASE: phrases[R.i] }, stdio: ["ignore", R.logFd, R.logFd] });
};
const stateOf = (R) => {
  try {
    return JSON.parse(readFileSync(R.stateFile, "utf8"));
  } catch {
    return null;
  }
};
for (const R of RES) startRes(R);

// ------------------------------------------------ users
async function user(n, resolverIndex) {
  const key = userKeys[n - 1];
  const evmKey = HH[4 + n];
  const evm = evmOf(evmKey);
  await mint(evm.account.address, 5000n * 10n ** 6n);
  const a = new IceRootApi(iceUrl("A", `u${n}`), { expect: EXPECT });
  const b = new IceRootApi(iceUrl("B", `u${n}`), { expect: EXPECT });
  const pool = new RelayPool([board.url]);
  await pool.ready();
  const m = createMarket({ ice: { genesisHash: manifest.genesisHash, hrp: NET.hrp }, evm: { chainId: 31337, escrow, fromBlock, minConfirmations: 2 }, timing: TIMING }, { pool, evmPub: pub, ice: a, iceAll: [a, b] });
  for (let k = 0; k < 120 && m.resolvers().length < 2; k++) await sleep(500);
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
  results.S1 = { reproduced: l.state === "open" && String(e?.claimTx).startsWith("already"), lock: rec.userLock };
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
  const u = await user(2, 1);
  const amount = Root.parse("20");
  const rec = await swapWith(u, "buy", usdc, amount);
  log(`S2 U2 buys ${Root.format(amount)} ROOT from ${u.R.name}: token lock ${short(rec.userLock)}; waiting for the resolver's ROOT lock`);
  await until(u, rec, ["ready_to_claim"], {}, 1800);
  const R = u.R;
  const before = Object.keys(stateOf(R) ?? {}).length;
  R.proc.kill("SIGKILL");
  await sleep(500);
  // save() renames the state file to .bak, then the new copy into place: a stop between the two
  // renames leaves no state file and the previous copy in .bak.
  renameSync(R.stateFile, `${R.stateFile}.bak`);
  startRes(R);
  await sleep(20_000);
  const after = stateOf(R);
  log(`S2 RS2 stopped between the two renames (state file gone, .bak present with ${before} entries) and started again: its state file now has ${after ? Object.keys(after).length : "no"} entries`);
  await until(u, rec, ["claimed", "completed"], u.act, 900);
  log("S2 U2 claimed the ROOT (the secret is public on IceRoot); watching RS2 for 4 minutes");
  await sleep(240_000);
  const l = await readEvmLock(pub, escrow, with0x(rec.userLock));
  log(`S2 after 4 min: U2's token lock is ${["none", "open", "claimed", "refunded"][l?.state ?? 0]}, expiry in ${l.expiry - (await evmNow(pub))}s; RS2 knows the swap: ${!!stateOf(R)?.[rec.id]}`);
  results.S2 = { reproduced: l?.state === 1 && !stateOf(R)?.[rec.id] && Object.keys(after ?? {}).length === 0 };
  if (WAIT_EXPIRY && results.S2.reproduced) {
    for (;;) {
      const x = await readEvmLock(pub, escrow, with0x(rec.userLock));
      if (x.state !== 1) break;
      if ((await evmNow(pub)) >= x.expiry) await pub.waitForTransactionReceipt({ hash: await u.evm.wallet.writeContract({ address: escrow, abi: ESCROW_ABI, functionName: "refund", args: [with0x(rec.userLock)] }) }).catch(() => {});
      await sleep(30_000);
    }
    const x = await readEvmLock(pub, escrow, with0x(rec.userLock));
    log(`S2 end: U2's token lock ${["none", "open", "claimed", "refunded"][x.state]}: U2 has the ROOT and its tokens back; RS2 gave ${Root.format(amount)} ROOT for nothing`);
    results.S2.loss = x.state === 3;
  }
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
  results.S3 = { reproduced: l?.state === 1 && e?.done === true };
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
  const u = await user(4, 0);
  const amount = Root.parse("20");
  const rec = await swapWith(u, "sell", NATIVE, amount);
  log(`S4 U4 sells ${Root.format(amount)} ROOT for ETH to ${u.R.name}: ROOT lock ${short(rec.userLock)}; waiting for the resolver's token lock`);
  await until(u, rec, ["ready_to_claim"], {}, 1800);
  let rc;
  await reorgWindow(async () => {
  const bs = blockSnapshots();
  await sleep(2500);
  await until(u, rec, ["completed"], u.act, 900);
  rc = await pub.getTransactionReceipt({ hash: rec.claimTx });
  log(`S4 the client says "${rec.state}": U4's claim ${short(rec.claimTx)} in block ${rc.blockNumber}, now block ${await pub.getBlockNumber()}`);
  bs.stop();
  const r = await reorgBefore(bs.snaps, Number(rc.blockNumber), rec.claimTx);
  log(`S4 reorganization from block ${rc.blockNumber} (depth ${r.depth}): U4's claim dropped, ${r.sent} of ${r.txs - 1} other transactions sent again`);
  });
  const st0 = rec.state;
  await advance(u.m, rec, u.act);
  await sleep(60_000);
  await advance(u.m, rec, u.act);
  const l = await readEvmLock(pub, escrow, with0x(rec.resolverLock));
  const ul = await mon.lock(rec.userLock);
  log(`S4 after the reorganization the client still says "${rec.state}" (was "${st0}"); RS1's token lock for U4 is ${["none", "open", "claimed", "refunded"][l?.state ?? 0]}, U4's ROOT lock is ${ul.state}`);
  results.S4 = { reproduced: rec.state === "completed" && l?.state === 1 && ul.state === "claimed" };
  if (WAIT_EXPIRY && results.S4.reproduced) {
    while ((await evmNow(pub)) < l.expiry + 60) await sleep(30_000);
    await sleep(120_000);
    const x = await readEvmLock(pub, escrow, with0x(rec.resolverLock));
    const e = entryOf(u.R, rec);
    log(`S4 end: past the token lock's expiry it is ${["none", "open", "claimed", "refunded"][x.state]} (RS1's record: claimTx ${short(e?.claimTx)}, refundTx ${short(e?.refundTx)}, done ${e?.done}); U4 gave its ROOT and received nothing`);
  }
}

const jobs = [];
for (const [k, f] of Object.entries({ S1, S2, S3, S4 })) if (ONLY.has(k)) jobs.push(f().catch((e) => log(`${k} failed: ${e.stack?.split("\n").slice(0, 3).join(" / ")}`)));
await Promise.all(jobs);
log(`results: ${JSON.stringify(results)}`);
for (const R of RES) R.proc?.kill("SIGKILL");
board.close();
proxy.close();
core.close();
process.exit(0);
