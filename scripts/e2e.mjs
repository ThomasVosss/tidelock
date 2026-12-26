// End-to-end run on local networks: a real IceRoot devnet (heartwood devnet, asset release on), a
// local EVM node (npx hardhat node) and a board relay started here. It deploys the escrow (ETH and
// a test USDC accepted, a test sanctions oracle), starts a resolver, and plays users through the
// client the web app uses (src/client/swap.mjs):
//   0. the registry and the screening: the resolver announces itself; a sanctioned address gets no
//      quote, and the escrow itself refuses its lock
//   1. sell ROOT for ETH, the user's in-app key signs on IceRoot
//   2. buy ROOT with USDC, the user claims the ROOT with its key
//   3. sell ROOT for USDC with the desktop wallet flow: the lock is made outside the app and found
//      on chain by its hash lock
//   4. buy ROOT with ETH where the resolver disappears: the user takes the ETH back after expiry
//   5. sell ROOT for ETH where the user never claims: the resolver takes its ETH back
//   6. an IceRoot lock refunded by its sender once its expiry is final (the refund path of a sell)
// Swaps 1 to 3 run at the same time. Every key here is a public test fixture (Hardhat's accounts,
// the devnet's genesis wallets).
//
// Usage: node scripts/e2e.mjs <devnet dir> [IceRoot relay url] [EVM rpc]
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPublicClient, createWalletClient, http } from "viem";
import { mnemonicToAccount, privateKeyToAccount } from "viem/accounts";
import { advance, createMarket, keySigner, manualSigner, requestQuotes, takeQuote } from "../src/client/swap.mjs";
import { RelayPool } from "../src/board/nostr.mjs";
import { ESCROW_ABI, NATIVE, evmClients, evmNow, readEvmLock, tokenBalance } from "../src/evm.mjs";
import { IceRootApi } from "../src/iceroot/api.mjs";
import { loadCore, Root } from "../src/iceroot/core.mjs";
import { makeRiskChecker, riskIndex } from "../src/risk.mjs";
import { startRelay } from "../src/relay/server.mjs";
import { startResolver } from "../src/resolver/bot.mjs";

const DEVNET = process.argv[2] ?? "/tmp/devnet";
const RELAY = process.argv[3] ?? "http://127.49.0.11:27669/api";
const RPC = process.argv[4] ?? "http://127.0.0.1:8545";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const step = (...a) => console.log(`\n=== ${a.join(" ")}`);
const check = (cond, what) => {
  if (!cond) throw new Error(`FAILED: ${what}`);
  console.log(`  ok: ${what}`);
};

const HH = [0, 1, 2, 3, 4, 5].map((i) => {
  const a = mnemonicToAccount("test test test test test test test test test test test junk", { addressIndex: i });
  return `0x${Buffer.from(a.getHdKey().privateKey).toString("hex")}`;
});
const [DEPLOYER, RESOLVER_EVM, USER_A, USER_B, USER_C, FLAGGED] = HH;
const addr = (k) => privateKeyToAccount(k).address;

// Short windows for the devnet (8-second blocks, 10-block minimum lock); the escrow's 30-minute
// minimum stays. The same inequalities hold as with the defaults (test/protocol.test.mjs).
const timing = {
  blockSeconds: 8, iceLongBlocks: 900, iceShortBlocks: 300, evmLongSeconds: 4 * 3600, evmShortSeconds: 2400, stallSeconds: 0,
  safetySeconds: 1800, revealMarginSeconds: 600, finalityMarginBlocks: 5, orderLockWindowSeconds: 600,
};
const SELL_ETH = 10n ** 14n, BUY_ETH = 104n * 10n ** 12n; // per ROOT: 0.0001 / 0.000104 ETH
const SELL_USDC = 250_000n, BUY_USDC = 260_000n; // per ROOT: 0.25 / 0.26 USDC

async function main() {
  // A local node makes a block only when a transaction arrives; Ethereum makes one every 12 s.
  // Without this, a step that waits for confirmations while nobody sends anything never ends.
  setInterval(() => rpc("evm_mine", []).catch(() => {}), 12_000).unref();
  const wallets = JSON.parse(readFileSync(join(DEVNET, "genesis/wallets.json"), "utf8"));
  const networkFile = join(DEVNET, "genesis/crypto/network.json");
  const manifest = JSON.parse(readFileSync(join(DEVNET, "devnet.json"), "utf8"));
  const netJson = readFileSync(networkFile, "utf8");
  const hrp = JSON.parse(netJson).hrp;
  const ice = new IceRootApi(RELAY);
  const core = await loadCore();
  const chain = core.loadChain({ network: netJson, chainId: JSON.parse(netJson).chainId, genesisHash: manifest.genesisHash });
  const bank = core.keyFromSeed(chain, wallets.accounts[0].seed);
  const phrase = core.call("phraseGenerate");
  const key = (i) => core.keyFromPhrase(chain, phrase, { index: i });
  const resolverIce = key(0), sellerA = key(1), buyerB = key(2), sellerC = key(3);

  step("fund IceRoot accounts from the devnet bank");
  {
    const acc = await ice.account(bank.address);
    const fund = core.transfer(chain, bank, acc.nextNonce, await ice.buildContext(), [
      { address: resolverIce.address, amount: Root.parse("50000") },
      { address: sellerA.address, amount: Root.parse("1000") },
      { address: buyerB.address, amount: Root.parse("5") }, // for the claim fee only
      { address: sellerC.address, amount: Root.parse("1000") },
    ]);
    await ice.submit(fund.bytes);
    await waitFor(async () => (await ice.balance(sellerC.address)) > 0n, "funding in a block", 180);
  }

  step("deploy the escrow (ETH and USDC, a test sanctions oracle) and start a board relay");
  const chainEvm = { id: 31337, name: "local", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } };
  const pub = createPublicClient({ chain: chainEvm, transport: http(RPC), pollingInterval: 500 });
  const as = (k) => createWalletClient({ chain: chainEvm, transport: http(RPC), account: privateKeyToAccount(k) });
  const art = (n) => JSON.parse(readFileSync(new URL(`../build/contracts/${n}.json`, import.meta.url), "utf8"));
  const deploy = async (n, args) => {
    const h = await as(DEPLOYER).deployContract({ abi: art(n).abi, bytecode: art(n).bytecode, args });
    return (await pub.waitForTransactionReceipt({ hash: h })).contractAddress;
  };
  const send = async (k, address, name, fn, args) => pub.waitForTransactionReceipt({ hash: await as(k).writeContract({ address, abi: art(name).abi, functionName: fn, args }) });
  const usdc = await deploy("MockToken", ["USD Coin", "USDC", 6]);
  const oracle = await deploy("MockSanctions", []);
  const escrow = await deploy("SwapEscrow", [oracle, [NATIVE, usdc], [5n * 10n ** 18n, 50_000n * 10n ** 6n]]);
  await send(DEPLOYER, usdc, "MockToken", "mint", [addr(RESOLVER_EVM), 1_000_000n * 10n ** 6n]);
  await send(DEPLOYER, usdc, "MockToken", "mint", [addr(USER_B), 10_000n * 10n ** 6n]);
  await send(DEPLOYER, oracle, "MockSanctions", "set", [addr(FLAGGED), true]);
  const fromBlock = Number(await pub.getBlockNumber());
  const board = await startRelay({ port: 0 });
  console.log(`  escrow ${escrow}, USDC ${usdc}, board ${board.url}`);

  const dir = mkdtempSync(join(tmpdir(), "tidelock-e2e-"));
  const resolverConfig = {
    name: "e2e resolver", stateFile: join(dir, "resolver.json"), pollMs: 1500, quoteTtlSeconds: 120, announceEverySeconds: 60,
    board: { relays: [board.url] },
    unsafeOk: ["timing.safetySeconds", "timing.revealMarginSeconds"], // short windows, devnet only
    ice: { relays: [RELAY], network: networkFile, chainId: chain.chainId * 1, genesisHash: manifest.genesisHash },
    evm: { chainId: 31337, rpcUrl: RPC, escrow, fromBlock, minConfirmations: 1 },
    markets: [
      { token: NATIVE, symbol: "ETH", decimals: 18, gasReserve: (10n ** 17n).toString(), pricing: { source: "fixed", sellPricePerRoot: SELL_ETH.toString(), buyPricePerRoot: BUY_ETH.toString() }, limits: { minRoot: Root.parse("1").toString(), maxRoot: Root.parse("10000").toString() } },
      { token: usdc, symbol: "USDC", decimals: 6, pricing: { source: "fixed", sellPricePerRoot: SELL_USDC.toString(), buyPricePerRoot: BUY_USDC.toString() }, limits: { minRoot: Root.parse("1").toString(), maxRoot: Root.parse("10000").toString() } },
    ],
    rootReserve: Root.parse("10").toString(),
    risk: { failClosed: true },
    timing,
  };
  const resolverEnv = { RESOLVER_EVM_KEY: RESOLVER_EVM, RESOLVER_ICE_PHRASE: phrase, RESOLVER_FIRST_RUN: "1" };
  let resolver = await startResolver(resolverConfig, resolverEnv);
  check(resolver.iceAddress === resolverIce.address, "the resolver derived its IceRoot address");

  // The user's side: the same market object the web app builds.
  const cfg = { ice: { genesisHash: manifest.genesisHash, hrp }, evm: { chainId: 31337, escrow, fromBlock, minConfirmations: 1 }, timing };
  const pool = new RelayPool([board.url]);
  await pool.ready();
  const userRisk = makeRiskChecker({ pub, escrow, listed: riskIndex(JSON.parse(readFileSync(new URL("../data/risk-list.json", import.meta.url), "utf8")).entries) });
  const m = createMarket(cfg, { pool, evmPub: pub, ice, risk: userRisk });
  await waitFor(() => m.resolvers().length === 1, "the resolver is in the registry", 60);
  const ind = m.indicative("sell", NATIVE);
  check(ind?.price === SELL_ETH, "the registry shows its indicative ETH price");
  const evmOf = (k) => {
    const c = evmClients({ chainId: 31337, rpcUrl: RPC, privateKey: k });
    return { pub, wallet: c.wallet, account: c.account };
  };

  // ------------------------------------------------------------ 0. SCREENING
  step("0. screening: a sanctioned address gets no quote, and the escrow refuses its lock");
  {
    const rec = await requestQuotes(m, { side: "buy", token: usdc, rootAmount: Root.parse("10").toString(), userIce: buyerB.address, userEvm: addr(FLAGGED), waitMs: 6000 });
    check(rec.state === "no_quote" && rec.quotes.length === 0, "no resolver quotes a sanctioned address");
    let reverted = false;
    try {
      await pub.simulateContract({ account: addr(FLAGGED), address: escrow, abi: ESCROW_ABI, functionName: "lock",
        args: [NATIVE, addr(RESOLVER_EVM), 10n ** 15n, `0x${"cd".repeat(32)}`, BigInt((await evmNow(pub)) + 7200)], value: 10n ** 15n });
    } catch (e) {
      reverted = /Screened/.test(`${e.shortMessage} ${e.message} ${JSON.stringify(e.cause?.data ?? "")}`);
    }
    check(reverted, "the escrow itself refuses a lock from a sanctioned address (Screened)");
  }

  // ------------------------------------------------------------ 1, 2, 3 at the same time
  step("1-3. three swaps at the same time: sell for ETH, buy with USDC, sell for USDC by desktop wallet");
  const run1 = (async () => {
    const amount = Root.parse("100");
    const signer = keySigner({ core, chain, key: sellerA, ice });
    const user = evmOf(USER_A);
    const rec = await requestQuotes(m, { side: "sell", token: NATIVE, rootAmount: amount.toString(), userIce: sellerA.address, userEvm: addr(USER_A), waitMs: 8000 });
    check(rec.quotes.length === 1 && rec.quotes[0].tokenAmount === (100n * SELL_ETH).toString(), "1: quoted 0.01 ETH for 100 ROOT, firm and signed");
    await takeQuote(m, rec, rec.quotes[0], { iceSigner: signer });
    check(rec.state === "user_locked" && rec.userLock, "1: the user locked 100 ROOT with its key");
    const before = await pub.getBalance({ address: addr(USER_A) });
    await follow(m, rec, { evm: user, iceSigner: signer }, ["claimed", "completed"], "1: the user claimed the ETH");
    const got = (await pub.getBalance({ address: addr(USER_A) })) - before;
    check(got <= 100n * SELL_ETH && 100n * SELL_ETH - got < 10n ** 15n, `1: the user received 0.01 ETH less only its claim's gas (${got} wei)`);
    await follow(m, rec, {}, ["completed"], "1: the resolver claimed the ROOT: completed");
    const l = await ice.lock(rec.userLock);
    check(l.state === "claimed" && l.secret === rec.secret, "1: the ROOT lock was claimed with the user's secret");
  })();

  const run2 = (async () => {
    const amount = Root.parse("200");
    const signer = keySigner({ core, chain, key: buyerB, ice });
    const user = evmOf(USER_B);
    const rec = await requestQuotes(m, { side: "buy", token: usdc, rootAmount: amount.toString(), userIce: buyerB.address, userEvm: addr(USER_B), waitMs: 8000 });
    check(rec.quotes[0]?.tokenAmount === (200n * BUY_USDC).toString(), "2: quoted 52 USDC for 200 ROOT");
    const usdcBefore = await tokenBalance(pub, usdc, addr(USER_B));
    const rootBefore = await ice.balance(buyerB.address);
    await takeQuote(m, rec, rec.quotes[0], { evm: user });
    check(usdcBefore - (await tokenBalance(pub, usdc, addr(USER_B))) === 200n * BUY_USDC, "2: the user locked exactly 52 USDC");
    await follow(m, rec, { evm: user, iceSigner: signer }, ["claiming", "claimed", "completed"], "2: the user sent its ROOT claim");
    await waitFor(async () => (await ice.balance(buyerB.address)) - rootBefore >= amount - Root.parse("1"), "2: the buyer holds the 200 ROOT (less its claim fee)", 1800);
    await follow(m, rec, {}, ["completed"], "2: the resolver claimed the USDC: completed");
    // (The resolver's balance also moves with swap 3 running at the same time: check the lock itself.)
    const l = await readEvmLock(pub, escrow, `0x${rec.userLock}`);
    check(l.state === 2 && l.recipient.toLowerCase() === addr(RESOLVER_EVM).toLowerCase() && l.amount === 200n * BUY_USDC, "2: the user's 52 USDC lock was claimed by and paid to the resolver");
  })();

  const run3 = (async () => {
    const amount = Root.parse("40");
    const user = evmOf(USER_C);
    const rec = await requestQuotes(m, { side: "sell", token: usdc, rootAmount: amount.toString(), userIce: sellerC.address, userEvm: addr(USER_C), waitMs: 8000 });
    check(rec.quotes[0]?.tokenAmount === (40n * SELL_USDC).toString(), "3: quoted 10 USDC for 40 ROOT");
    await takeQuote(m, rec, rec.quotes[0], { iceSigner: manualSigner(sellerC.address) });
    check(rec.state === "locking" && !rec.userLock, "3: nothing locked by the app: the user locks in its own wallet");
    // What the desktop wallet does with the values the app shows (More, Locks, Lock with a hash).
    const acc = await ice.account(sellerC.address);
    const lock = core.htlcLock(chain, sellerC, acc.nextNonce, await ice.buildContext(), { recipient: rec.quote.resolverIce, amount, hashLock: rec.request.hashLock, expiryHeight: rec.iceExpiryHeight });
    await ice.submit(lock.bytes);
    await follow(m, rec, {}, ["user_locked", "resolver_locked", "ready_to_claim"], "3: the app found the wallet's lock on chain by its hash lock");
    check(rec.userLock === lock.lockId, "3: it is the lock the wallet made");
    await follow(m, rec, { evm: user }, ["claimed", "completed"], "3: the user claimed the USDC");
    check((await tokenBalance(pub, usdc, addr(USER_C))) === 40n * SELL_USDC, "3: the user received exactly 10 USDC");
    await follow(m, rec, {}, ["completed"], "3: completed");
  })();
  await Promise.all([run1, run2, run3]);

  // ------------------------------------------------------------ 4. BUY, resolver gone
  step("4. buy with ETH where the resolver disappears after quoting: the user takes the ETH back");
  {
    const user = evmOf(USER_B);
    const rec = await requestQuotes(m, { side: "buy", token: NATIVE, rootAmount: Root.parse("10").toString(), userIce: buyerB.address, userEvm: addr(USER_B), waitMs: 6000 });
    check(rec.quotes.length === 1, "4: quoted");
    resolver.stop();
    await takeQuote(m, rec, rec.quotes[0], { evm: user });
    const locked = await readEvmLock(pub, escrow, `0x${rec.userLock}`);
    check(locked?.state === 1 && locked.amount === 10n * BUY_ETH, "4: the ETH is locked for the resolver");
    await advance(m, rec, {});
    check(rec.state === "user_locked", "4: the app waits, and says when the ETH comes back");
    await rpc("evm_increaseTime", [timing.evmLongSeconds + 60]);
    await rpc("evm_mine", []);
    await advance(m, rec, {});
    check(rec.state === "refund_due", "4: after the expiry the app offers the refund");
    const before = await pub.getBalance({ address: addr(USER_B) });
    await advance(m, rec, { evm: user });
    check(rec.state === "refunded", "4: refunded");
    const back = (await pub.getBalance({ address: addr(USER_B) })) - before;
    check(back <= 10n * BUY_ETH && 10n * BUY_ETH - back < 10n ** 15n, "4: the user has its ETH back (less the refund's gas)");
  }

  // ------------------------------------------------------------ 5. SELL, user never claims
  step("5. sell for ETH where the user never claims: the resolver takes its ETH back");
  {
    resolver = await startResolver(resolverConfig, resolverEnv);
    await sleep(3000);
    const signer = keySigner({ core, chain, key: sellerA, ice });
    const rec = await requestQuotes(m, { side: "sell", token: NATIVE, rootAmount: Root.parse("10").toString(), userIce: sellerA.address, userEvm: addr(USER_A), waitMs: 8000 });
    check(rec.quotes.length === 1, "5: quoted");
    await takeQuote(m, rec, rec.quotes[0], { iceSigner: signer });
    await follow(m, rec, {}, ["ready_to_claim"], "5: the resolver locked the ETH; the user does not claim", 1800);
    const resolverLock = rec.resolverLock;
    await rpc("evm_increaseTime", [timing.evmShortSeconds + 60]);
    await rpc("evm_mine", []);
    await waitFor(async () => (await readEvmLock(pub, escrow, `0x${resolverLock}`))?.state === 3, "5: the resolver refunded its ETH", 120);
    await advance(m, rec, {});
    check(rec.state !== "ready_to_claim" && rec.state !== "claiming", "5: the app no longer offers a claim");
    check((await ice.lock(rec.userLock)).state === "open", "5: the user's ROOT stays locked until its own expiry, then comes back (see 6)");
    resolver.stop();
  }

  // ------------------------------------------------------------ 6. IceRoot refund by the sender
  step("6. an IceRoot hash lock comes back to its sender once its expiry is final");
  {
    const signer = keySigner({ core, chain, key: sellerA, ice });
    const tip = await ice.status();
    const lockId = await signer.lock({ recipient: resolverIce.address, amount: Root.parse("3"), hashLock: core.hashLock(core.newSecret()), expiryHeight: tip.height + 12 });
    await waitFor(async () => (await ice.lock(lockId))?.expiryFinal === true, "6: the lock's expiry is final", 2400);
    await signer.refund({ lockId });
    await waitFor(async () => (await ice.lock(lockId))?.state === "refunded", "6: refunded to the sender", 600);
  }

  pool.close();
  board.close();
  core.close();
  console.log("\nALL END-TO-END CHECKS PASSED");
  process.exit(0);
}

async function rpc(method, params) {
  const r = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  return (await r.json()).result;
}

/** Calls advance until the swap reaches one of `states`. */
async function follow(m, rec, act, states, what, seconds = 2400) {
  let last = "";
  return waitFor(async () => {
    await sleep(4000); // with the 2 s of waitFor: one look every 6 s, well under the relay's rate limit
    await advance(m, rec, act);
    if (rec.next !== last) {
      last = rec.next;
      console.log(`    [${rec.id.slice(0, 8)}] ${rec.state}: ${rec.next}`);
    }
    return states.includes(rec.state) ? rec : null;
  }, what, seconds);
}

async function waitFor(fn, what, seconds) {
  const end = Date.now() + seconds * 1000;
  let last;
  while (Date.now() < end) {
    try {
      const v = await fn();
      if (v) {
        console.log(`  ok: ${what}`);
        return v;
      }
    } catch (e) {
      last = e;
    }
    await sleep(2000);
  }
  throw new Error(`timed out waiting for: ${what}${last ? ` (${last.message})` : ""}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
