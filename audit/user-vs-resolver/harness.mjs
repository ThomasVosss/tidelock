// Test harness for attacking the resolver bot (src/resolver/bot.mjs) in one process:
//   - an in-process EVM (Hardhat, test/helpers/evm.mjs) behind a small HTTP JSON-RPC endpoint, with
//     a hook to inject faults into any RPC method;
//   - a fake IceRoot node API (HTTP, the routes src/iceroot/api.mjs calls) whose chain state, height,
//     finality, latency and transaction admission are fully scriptable; transactions the resolver
//     signs are decoded with the real IceRoot core and applied with fees;
//   - a board relay (src/relay/server.mjs) on a free port;
//   - a controllable clock (Date.now offset, mirrored into the EVM with evm_increaseTime);
//   - a resolver started with startResolver against all of the above, whose loop is parked so the
//     test drives tick() itself;
//   - user helpers: requests, quotes, takes, locks on both chains.
import { createServer } from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeAbiParameters, keccak256 } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { localEvm } from "../../test/helpers/evm.mjs";
import { loadCore } from "../../src/iceroot/core.mjs";
import { startRelay } from "../../src/relay/server.mjs";
import { startResolver } from "../../src/resolver/bot.mjs";
import { RelayPool, newBoardKey, signEvent } from "../../src/board/nostr.mjs";
import { KIND, makeRequest, makeTake, marketTag, TOPIC } from "../../src/board/events.mjs";
import { NATIVE } from "../../src/evm.mjs";

export const ROOT = 10n ** 18n;
export const ETH = 10n ** 18n;
export const ZERO_ASSET = "0".repeat(64);
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const sha256hex = (hex) => createHash("sha256").update(Buffer.from(hex, "hex")).digest("hex");
export const newSecret = () => {
  const s = randomBytes(32).toString("hex");
  return { secret: s, hashLock: sha256hex(s) };
};

export const NETWORK_FILE = new URL("../../config/iceroot-testnet.network.json", import.meta.url).pathname;
const NETWORK = JSON.parse(readFileSync(NETWORK_FILE, "utf8"));
export const HRP = NETWORK.hrp;
export const ICE_CHAIN_ID = NETWORK.chainId;
export const ICE_GENESIS = NETWORK.genesisHash;
const MNEMONIC = "test test test test test test test test test test test junk";
export const hardhatKey = (i) => `0x${Buffer.from(mnemonicToAccount(MNEMONIC, { addressIndex: i }).getHdKey().privateKey).toString("hex")}`;

// ------------------------------------------------------------------ timers and logs

// The resolver's loop waits config.pollMs between ticks. The harness parks it with a very long
// pollMs and drives tick() itself; long timers are unref'd so the test process can exit.
const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms, ...a) => {
  const t = realSetTimeout(fn, ms, ...a);
  if (ms >= 60_000) t.unref?.();
  return t;
};

export const logs = [];
const realLog = console.log;
console.log = (...a) => {
  const line = a.map(String).join(" ");
  if (line.includes("[resolver]")) {
    logs.push(line);
    if (process.env.VERBOSE) realLog(line);
  } else realLog(...a);
};
export const logged = (re) => logs.some((l) => re.test(l));

// ------------------------------------------------------------------ clock

const realNow = Date.now.bind(Date);
let offsetMs = 0;
Date.now = () => realNow() + offsetMs;
export const nowS = () => Math.floor(Date.now() / 1000);

// ------------------------------------------------------------------ core (decoding and user keys)

let corePromise;
export async function iceCore() {
  corePromise ??= (async () => {
    const core = await loadCore();
    const chain = core.loadChain({ network: readFileSync(NETWORK_FILE, "utf8"), chainId: ICE_CHAIN_ID, genesisHash: ICE_GENESIS });
    return { core, chain };
  })();
  return corePromise;
}
export async function iceAddress(seedHex) {
  const { core, chain } = await iceCore();
  return core.keyFromSeed(chain, seedHex).address;
}

// ------------------------------------------------------------------ EVM over HTTP

export async function startEvm() {
  const evm = await localEvm();
  const rpc = { hook: null, calls: [] };
  const forward = (method, params) => evm.provider.request({ method, params });
  const one = async (req) => {
    rpc.calls.push(req.method);
    try {
      const result = rpc.hook ? await rpc.hook(req.method, req.params ?? [], forward) : await forward(req.method, req.params ?? []);
      return { jsonrpc: "2.0", id: req.id, result };
    } catch (e) {
      return { jsonrpc: "2.0", id: req.id, error: { code: e.code ?? -32000, message: e.message, data: e.data } };
    }
  };
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", async () => {
      const msg = JSON.parse(body);
      const out = Array.isArray(msg) ? await Promise.all(msg.map(one)) : await one(msg);
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(out, (k, v) => (typeof v === "bigint" ? `0x${v.toString(16)}` : v)));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${server.address().port}`;

  const usdc = await evm.deploy("MockToken", ["USD Coin", "USDC", 6]);
  const escrow = await evm.deploy("SwapEscrow", ["0x0000000000000000000000000000000000000000", [NATIVE, usdc.address], [100n * ETH, 1_000_000n * 10n ** 6n]]);

  return {
    ...evm, url, rpc, usdc, escrow,
    close: () => server.close(),
    setBalance: (address, wei) => evm.provider.request({ method: "hardhat_setBalance", params: [address, `0x${BigInt(wei).toString(16)}`] }),
    balance: (address) => evm.pub.getBalance({ address }),
    mine: (n = 1) => evm.provider.request({ method: "hardhat_mine", params: [`0x${n.toString(16)}`] }),
    automine: (on) => evm.provider.request({ method: "evm_setAutomine", params: [on] }),
    snapshot: () => evm.provider.request({ method: "evm_snapshot", params: [] }),
    revert: (id) => evm.provider.request({ method: "evm_revert", params: [id] }),
    /** The escrow's Locked events, optionally filtered. */
    async locks(filter = {}) {
      const ls = await evm.pub.getContractEvents({ address: escrow.address, abi: escrow.abi, eventName: "Locked", args: filter, fromBlock: 0n });
      return ls.map((l) => ({ ...l.args, blockNumber: l.blockNumber }));
    },
    /** A user lock made from Hardhat account `i` (unlocked), returning its id. */
    async userLock(i, { token = NATIVE, recipient, amount, hashLock, expiry }) {
      const r = await escrow.as(i).write("lock", [token, recipient, amount, `0x${hashLock}`, BigInt(expiry)], token === NATIVE ? amount : undefined);
      const ev = (await this.locks({ sender: evm.accounts[i] })).find((x) => x.blockNumber === r.blockNumber);
      return ev.lockId;
    },
    /** The id the escrow will give the next lock of `sender` with these terms (it is deterministic). */
    async predictLockId(sender, { token = NATIVE, recipient, amount, hashLock, expiry }) {
      const nonce = await escrow.read("lockNonce", [sender]);
      return keccak256(encodeAbiParameters(
        [{ type: "uint256" }, { type: "address" }, { type: "address" }, { type: "uint256" }, { type: "address" }, { type: "address" }, { type: "uint256" }, { type: "bytes32" }, { type: "uint64" }],
        [31337n, escrow.address, sender, nonce, recipient, token, amount, `0x${hashLock}`, BigInt(expiry)],
      ));
    },
  };
}

// ------------------------------------------------------------------ fake IceRoot node API

export async function startFakeIce() {
  const { core, chain } = await iceCore();
  const s = {
    height: 10_000, finalityLag: 2, latencyMs: 0,
    locks: new Map(), // lock id -> API view (lock_id, kind, currency, amount, sender, recipient, state, created, ...)
    balances: new Map(), // address -> bigint ROOT
    extraBalances: new Map(), // address -> [{ value, currency }] listed BEFORE ROOT in /account/balance
    nonces: new Map(),
    submitted: [], // decoded transactions, in order, with their outcome
    beforeSubmit: null, // (tx) => undefined | { refuse: reason } | { excess: reason }
    lockLimit: 100,
    requests: 0,
  };
  s.finalized = () => s.height - s.finalityLag;
  const bal = (a) => s.balances.get(a) ?? 0n;
  const view = (l) => ({ ...l, expiry_final: s.finalized() >= l.expiry_height });

  function apply(tx) {
    const op = tx.operation;
    const fee = BigInt(tx.fee);
    if (bal(tx.sender) < fee) return "insufficient_balance";
    if (tx.kind === "htlc-lock") {
      if (bal(tx.sender) < fee + BigInt(op.amount)) return "insufficient_balance";
      s.balances.set(tx.sender, bal(tx.sender) - fee - BigInt(op.amount));
      s.locks.set(tx.id, {
        lock_id: tx.id, kind: "htlc", currency: { symbol: "ROOT", metadata: { asset_id: op.asset } }, amount: op.amount,
        sender: tx.sender, recipient: op.recipient, state: "open", created: { height: s.height }, hash_lock: op.hashLock, expiry_height: op.expiryHeight,
      });
    } else if (tx.kind === "htlc-claim") {
      const l = s.locks.get(op.lockId);
      if (!l || l.state !== "open") return "lock_not_open";
      if (s.height >= l.expiry_height) return "lock_expired";
      if (sha256hex(op.secret) !== l.hash_lock) return "wrong_secret";
      s.balances.set(tx.sender, bal(tx.sender) - fee);
      s.balances.set(l.recipient, bal(l.recipient) + BigInt(l.amount));
      Object.assign(l, { state: "claimed", secret: op.secret, closed: { height: s.height } });
    } else if (tx.kind === "htlc-refund") {
      const l = s.locks.get(op.lockId);
      if (!l || l.state !== "open") return "lock_not_open";
      if (l.sender !== tx.sender) return "not_sender";
      if (s.finalized() < l.expiry_height) return "expiry_not_final";
      s.balances.set(tx.sender, bal(tx.sender) - fee);
      s.balances.set(l.sender, bal(l.sender) + BigInt(l.amount));
      Object.assign(l, { state: "refunded", closed: { height: s.height } });
    } else return "unsupported";
    s.nonces.set(tx.sender, (s.nonces.get(tx.sender) ?? 0n) + 1n);
    return null;
  }

  const routes = {
    "/network/list": () => ({ network_identifiers: [{ blockchain: "iceroot", network: "testnet" }] }),
    "/network/status": () => ({
      current_block_identifier: { index: s.height }, current_block_timestamp: Date.now(),
      genesis_block_identifier: { hash: ICE_GENESIS }, metadata: { finalized_height: s.finalized(), chain_id: String(ICE_CHAIN_ID) }, sync_status: { synced: true },
    }),
    "/network/configuration": () => null, // the resolver then signs with the core's offline defaults
    "/network/fees": () => null,
    "/account/details": (b) => {
      const a = b.account_identifier.address;
      const n = String(s.nonces.get(a) ?? 0n);
      return { exists: true, nonce: n, mempool_nonce: n, balances: [{ value: String(bal(a)), currency: { symbol: "ROOT", metadata: { asset_id: ZERO_ASSET } } }] };
    },
    "/account/balance": (b) => {
      const a = b.account_identifier.address;
      return { balances: [...(s.extraBalances.get(a) ?? []), { value: String(bal(a)), currency: { symbol: "ROOT", decimals: 18 } }] };
    },
    "/lock": (b) => {
      const l = s.locks.get(b.lock_id);
      if (!l) return [404, { error: { message: "lock not found" } }];
      return { lock: view(l), block_identifier: { index: s.height } };
    },
    "/account/locks": (b) => {
      const a = b.account_identifier.address;
      const ls = [...s.locks.values()].filter((l) => l.recipient === a && l.kind === "htlc" && l.state === "open");
      return { locks: ls.slice(0, Math.min(b.limit ?? 100, s.lockLimit)).map(view) };
    },
    "/transaction/submit": (b) => {
      const bytes = b.transactions[0].signed_transaction;
      const tx = core.decode(chain, bytes);
      const hook = s.beforeSubmit?.(tx);
      if (hook?.excess) { s.submitted.push({ ...tx, outcome: `excess: ${hook.excess}` }); return { accepted: [], invalid: [], excess: [{ reason: hook.excess }] }; }
      const why = hook?.refuse ?? apply(tx);
      s.submitted.push({ ...tx, outcome: why ?? "accepted" });
      if (why) return [422, { accepted: [], invalid: [{ transaction_identifier: { hash: tx.id }, error: { message: "refused", details: { refusal: why } } }] }];
      return { accepted: [{ hash: tx.id }] };
    },
  };

  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", async () => {
      s.requests++;
      if (s.latencyMs) await sleep(s.latencyMs);
      const route = req.url.replace(/^\/api/, "");
      const fn = routes[route];
      let out = fn ? fn(JSON.parse(body || "{}")) : [404, { error: { message: `no route ${route}` } }];
      let status = 200;
      if (Array.isArray(out)) [status, out] = out;
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(out));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${server.address().port}/api`;

  return {
    url, state: s, close: () => server.close(),
    mine(n = 1) { s.height += n; },
    balance: bal,
    setBalance: (a, v) => s.balances.set(a, BigInt(v)),
    /** A user's ROOT lock, inserted as if mined at `createdHeight` (default: now). */
    addLock({ id = randomBytes(32).toString("hex"), sender, recipient, amount, hashLock, expiryHeight, createdHeight = s.height, assetId = ZERO_ASSET, created = true }) {
      s.locks.set(id, {
        lock_id: id, kind: "htlc", currency: { symbol: "ROOT", metadata: { asset_id: assetId } }, amount: String(amount),
        sender, recipient, state: "open", ...(created ? { created: { height: createdHeight } } : {}), hash_lock: hashLock, expiry_height: expiryHeight,
      });
      return id;
    },
    claimDirect(id, secret) {
      const l = s.locks.get(id);
      if (!l || l.state !== "open" || s.height >= l.expiry_height || sha256hex(secret) !== l.hash_lock) throw new Error("claim refused");
      s.balances.set(l.recipient, bal(l.recipient) + BigInt(l.amount));
      Object.assign(l, { state: "claimed", secret, closed: { height: s.height } });
    },
    refundDirect(id) {
      const l = s.locks.get(id);
      if (!l || l.state !== "open" || s.finalized() < l.expiry_height) throw new Error("refund refused");
      s.balances.set(l.sender, bal(l.sender) + BigInt(l.amount));
      Object.assign(l, { state: "refunded", closed: { height: s.height } });
    },
  };
}

// ------------------------------------------------------------------ the whole setup

export const DEFAULT_PRICES = { sellPricePerRoot: (98n * 10n ** 12n).toString(), buyPricePerRoot: (102n * 10n ** 12n).toString() }; // ETH units per ROOT

/**
 * Starts EVM, fake IceRoot, relay and a resolver. Returns everything plus helpers.
 * `over` is merged into the resolver config (markets, timing, risk, rootReserve, ...).
 */
export async function setup(over = {}) {
  const evm = over.evm ?? (await startEvm());
  const ice = over.ice ?? (await startFakeIce());
  const relay = over.relay ?? (await startRelay({ port: 0 }));
  const resolverEvmKey = hardhatKey(1);
  const resolverIceSeed = "aa".repeat(32);
  const resolverIce = await iceAddress(resolverIceSeed);
  const resolverEvm = evm.accounts[1];
  if (!over.keepBalances) {
    ice.setBalance(resolverIce, 100_000n * ROOT);
    await evm.setBalance(resolverEvm, over.resolverEth ?? 10n * ETH);
  }
  const dir = over.dir ?? mkdtempSync(join(tmpdir(), "tidelock-audit-"));
  const config = {
    name: "audit resolver", stateFile: join(dir, "state.json"), pollMs: 2_000_000_000, quoteTtlSeconds: 300, announceEverySeconds: 1_000_000,
    board: { relays: [relay.url] },
    ice: { relays: [ice.url, ice.url], network: NETWORK_FILE, chainId: ICE_CHAIN_ID, genesisHash: ICE_GENESIS },
    evm: { chainId: 31337, rpcUrl: evm.url, escrow: evm.escrow.address, fromBlock: 0, minConfirmations: 1 },
    markets: [
      { token: NATIVE, symbol: "ETH", decimals: 18, gasReserve: (over.gasReserve ?? 10n ** 17n).toString(), pricing: { source: "fixed", ...DEFAULT_PRICES }, limits: { minRoot: (10n * ROOT).toString(), maxRoot: (50_000n * ROOT).toString() } },
    ],
    rootReserve: (50n * ROOT).toString(),
    risk: { failClosed: true },
    ...over.config,
  };
  const r = await startBot(config, resolverEvmKey, resolverIceSeed);
  const market = { iceGenesis: ICE_GENESIS, evmChainId: 31337, escrow: evm.escrow.address };
  const userPool = new RelayPool([relay.url]);
  await userPool.ready();
  const quotes = new Map(); // request id -> [quote]
  userPool.subscribe([{ kinds: [KIND.QUOTE] }], (ev) => {
    const req = ev.tags.find((t) => t[0] === "e")?.[1];
    quotes.set(req, [...(quotes.get(req) ?? []), { ...JSON.parse(ev.content), id: ev.id, pubkey: ev.pubkey }]);
  });
  const locked = [];
  userPool.subscribe([{ kinds: [KIND.LOCKED] }], (ev) => locked.push(JSON.parse(ev.content)));

  const env = {
    evm, ice, relay, config, dir, market, resolver: r, resolverIce, resolverEvm, resolverEvmKey, resolverIceSeed, userPool, quotes, locked,
    /** Publishes a request; returns { event, request } (the request object as the user keeps it). */
    async request({ boardSecret = newBoardKey(), side, rootAmount, userIce, userEvm, token = NATIVE, hashLock, ttlSeconds = 900, publish = true }) {
      const r0 = { side, rootAmount: String(rootAmount), userIce, userEvm, token, escrow: evm.escrow.address, evmChainId: 31337, iceGenesis: ICE_GENESIS, hashLock };
      const event = makeRequest(boardSecret, r0, { ttlSeconds });
      if (publish) await userPool.publish(event);
      return { event, boardSecret, request: { ...r0, id: event.id, pubkey: event.pubkey } };
    },
    /** A raw request event with arbitrary content (for malformed or padded requests). */
    rawRequest(boardSecret, content) {
      return signEvent(boardSecret, { kind: KIND.REQUEST, tags: [["t", TOPIC], ["t", marketTag(market)]], content: JSON.stringify(content) });
    },
    async waitQuote(requestId, ms = 8000) {
      const until = Date.now() + ms;
      while (!quotes.get(requestId)?.length && Date.now() < until) await sleep(50);
      return quotes.get(requestId)?.[0] ?? null;
    },
    async take(boardSecret, request, quote, lockId) {
      await userPool.publish(makeTake(boardSecret, { request, quote, lockId }));
    },
    /** Moves the clock: Date.now (resolver, relay) and the EVM's time, by `seconds`. */
    async advance(seconds) {
      offsetMs += seconds * 1000;
      await evm.provider.request({ method: "evm_increaseTime", params: [seconds] });
      await evm.provider.request({ method: "evm_mine", params: [] });
    },
    async restart() {
      env.resolver.stop();
      env.resolver = await startBot(config, resolverEvmKey, resolverIceSeed);
      return env.resolver;
    },
    async close() {
      env.resolver.stop();
      userPool.close();
      relay.close();
      ice.close();
      evm.close();
    },
  };
  return env;
}

/** Starts the resolver and waits until its first tick has finished (it ends by writing the state file). */
export async function startBot(config, evmKey, iceSeed) {
  const before = existsSync(config.stateFile) ? readFileSync(config.stateFile, "utf8") : null;
  const marker = `${config.stateFile}`;
  const r = await startResolver(config, { RESOLVER_EVM_KEY: evmKey, RESOLVER_ICE_SEED: iceSeed });
  const until = Date.now() + 30_000;
  // First tick: announce, then save(). Wait for the save (file appears or is rewritten).
  while (Date.now() < until) {
    if (existsSync(marker) && (before === null || logs.length)) break;
    await sleep(50);
  }
  await sleep(300);
  return r;
}

/** n distinct user identities: a board key, an IceRoot address, a Hardhat account index. */
export async function users(env, n, firstAccount = 2) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const seed = createHash("sha256").update(`user-${i}-${randomBytes(4).toString("hex")}`).digest("hex");
    const idx = firstAccount + (i % 18);
    out.push({ boardSecret: newBoardKey(), ice: await iceAddress(seed), evmIndex: idx, evm: env.evm.accounts[idx] });
  }
  return out;
}

export async function until(cond, ms = 10_000, step = 50) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await cond()) return true;
    await sleep(step);
  }
  return false;
}
