// Shared pieces for the restore / send PoCs. Everything is in-process: no network, no devnet.
//  - fakeMarket(): the market object advance() and checkSwapBackup() read, over two fake chains;
//  - loadApp(): web/app.mjs evaluated with a fake DOM and storage, so its internal functions
//    (restoreFromFile, sendFromTestKey, sendMax, ...) can be driven from a test;
//  - fakeRelay() / fakeCore(): an IceRoot relay with a mempool, and a core that "signs" transfers.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = resolve(here, "../..");
export const ROOT = 10n ** 18n;
export const nowS = () => Math.floor(Date.now() / 1000);
export const sha = (hex) => createHash("sha256").update(Buffer.from(hex, "hex")).digest("hex");

export const ICE = (c) => `tice1${c.repeat(58)}`;
export const SECRET = "11".repeat(32);
export const HASH = sha(SECRET);
export const ESCROW = "0x" + "e1".repeat(20);
export const ETH = "0x0000000000000000000000000000000000000000";
export const USER_EVM = "0x" + "a1".repeat(20);
export const RES_EVM = "0x" + "b2".repeat(20);
export const USER_ICE = ICE("q");
export const RES_ICE = ICE("p");
export const GEN = "c3".repeat(32);
export const USER_LOCK = "d4".repeat(32);
export const RES_LOCK = "ee".repeat(32);
export const ID = "0f".repeat(32);
export const NETWORK = "Test · Sepolia";
export const tokens = [{ address: ETH, symbol: "ETH", decimals: 18 }];

/** A swap backup as the web app writes it ("Download backup"): the secret is still private. */
export function swapFile(over = {}, side = "sell") {
  const request = { id: ID, side, rootAmount: (5n * ROOT).toString(), userIce: USER_ICE, userEvm: USER_EVM, token: ETH, escrow: ESCROW, evmChainId: 11155111, iceGenesis: GEN, hashLock: HASH, expiresAt: nowS() + 60, pubkey: "aa".repeat(32), ...(over.request ?? {}) };
  const quote = { id: "ab".repeat(32), pubkey: "ac".repeat(32), requestId: ID, side, tokenAmount: "490000000000000", resolverIce: RES_ICE, resolverEvm: RES_EVM, validUntil: nowS() + 60, ...(over.quote ?? {}) };
  const swap = { v: 1, id: ID, side, secret: SECRET, request, quote, userLock: USER_LOCK, iceMode: "key", state: "user_locked", resolverLock: null, claimTx: null, secretOut: false, ...(over.swap ?? {}) };
  return { warning: "keep private", network: over.network ?? NETWORK, swap };
}

/**
 * A market over two fake chains. `chain` holds what is on chain:
 *  userIceLock / resIceLock: IceRoot locks (as the node API shows them), userEvmLock / resEvmLock:
 *  escrow getLock views, tip: IceRoot status, evmTime: the EVM clock, evmBlock: its tip.
 */
export function fakeMarket(chain, extra = {}) {
  const iceLocks = () => ({ [USER_LOCK]: chain.userIceLock, [RES_LOCK]: chain.resIceLock });
  const evmLocks = () => ({ [USER_LOCK]: chain.userEvmLock, [RES_LOCK]: chain.resEvmLock });
  const lockOf = async (id) => iceLocks()[id] ?? null;
  const evmPub = {
    readContract: async ({ functionName, args }) => {
      if (functionName !== "getLock") throw new Error(`no ${functionName}`);
      const l = evmLocks()[String(args[0]).replace(/^0x/, "")];
      return l ?? { state: 0, sender: ETH, recipient: ETH, token: ETH, amount: 0n, hashLock: "0x" + "00".repeat(32), expiry: 0n };
    },
    getContractEvents: async ({ eventName, args }) => {
      if (eventName !== "Locked") return [];
      if (args?.lockId) return [{ blockNumber: 10n, args: {} }];
      if (chain.resEvmLock && args?.sender && args.sender.toLowerCase() === RES_EVM.toLowerCase()) return [{ blockNumber: 10n, args: { lockId: "0x" + RES_LOCK, hashLock: "0x" + HASH } }];
      return [];
    },
    getBlock: async () => ({ timestamp: BigInt(chain.evmTime ?? nowS()), number: chain.evmBlock ?? 100n, baseFeePerGas: 10n ** 9n }),
    getBlockNumber: async () => chain.evmBlock ?? 100n,
    estimateFeesPerGas: async () => ({ maxFeePerGas: 3n * 10n ** 9n, maxPriorityFeePerGas: 10n ** 9n }),
    getTransactionCount: async () => 7,
    getTransactionReceipt: async () => null,
    waitForTransactionReceipt: async ({ hash }) => ({ status: "success", transactionHash: hash }),
  };
  const iceApi = {
    lock: lockOf,
    incomingHashLocks: async (addr) => {
      const out = [];
      for (const [id, l] of Object.entries(iceLocks())) if (l && l.recipient === addr) out.push({ lock_id: id, sender: l.sender, amount: String(l.amount) });
      return out;
    },
  };
  return {
    hrp: "tice",
    market: { escrow: ESCROW, evmChainId: 11155111, iceGenesis: GEN },
    timing: DEFAULTS(),
    minConfirmations: 3, fromBlock: 0,
    pool: { query: async () => [], publish: async () => {} },
    evmPub, ice: iceApi, iceAll: [iceApi],
    iceLock: lockOf, iceLockAny: lockOf,
    iceStatus: async () => chain.tip, iceStatusAny: async () => chain.tip,
    requireSecondView: false,
    ...extra,
  };
}
// DEFAULT_TIMING plus the market's maxStaleSeconds (as createMarket sets it).
import { DEFAULT_TIMING } from "../../src/protocol.mjs";
const DEFAULTS = () => ({ ...DEFAULT_TIMING, maxStaleSeconds: 120 });

/** An EVM wallet that records every transaction it is asked to send. */
export function fakeEvmAct(m) {
  const sent = [];
  return {
    sent,
    act: {
      account: { address: USER_EVM },
      wallet: { writeContract: async (call) => (sent.push(call), "0x" + "12".repeat(32)) },
      checkPub: m.evmPub, walletPub: m.evmPub,
    },
  };
}

// ---------------------------------------------------------------- IceRoot relay and core fakes

/**
 * A relay with a mempool: a submitted transaction enters the mempool at once (mempool_nonce moves),
 * is mined only by mine(), and the HTTP answer to the submit may be delayed (`submitDelayMs`).
 * balance() is the confirmed balance, as /account/balance reports it.
 */
export function fakeRelay({ address, balance = 0n, submitDelayMs = 0 } = {}) {
  const r = {
    nonce: 0n, mempool: [], balances: new Map([[address, balance]]), submitted: [],
    async account(a) {
      const pending = this.mempool.filter((t) => t.sender === a).length;
      const n = this.nonce;
      return { exists: true, nonce: n, nextNonce: n + BigInt(pending) + 1n, rootBalance: this.balances.get(a) ?? 0n, raw: { nonce: String(n), mempool_nonce: String(n + BigInt(pending)) } };
    },
    async buildContext() { return { configuration: "{}", networkFees: "{}" }; },
    async balance(a) { return this.balances.get(a) ?? 0n; },
    async submit(bytes) {
      const tx = JSON.parse(bytes);
      if (BigInt(tx.nonce) !== this.nonce + BigInt(this.mempool.length) + 1n) throw new Error("bad_nonce");
      this.mempool.push(tx);
      this.submitted.push(tx);
      if (submitDelayMs) await new Promise((ok) => setTimeout(ok, submitDelayMs));
      return { id: tx.id };
    },
    mine() {
      for (const tx of this.mempool) {
        const bal = this.balances.get(tx.sender) ?? 0n;
        const cost = BigInt(tx.fee) + (tx.outputs ?? []).reduce((s, o) => s + BigInt(o.amount), 0n);
        if (bal < cost) continue; // refused at inclusion: not enough ROOT
        this.balances.set(tx.sender, bal - cost);
        for (const o of tx.outputs ?? []) this.balances.set(o.address, (this.balances.get(o.address) ?? 0n) + BigInt(o.amount));
        this.nonce += 1n;
      }
      this.mempool = [];
    },
  };
  return r;
}

export const FEE = 40_375_000_000_000_000n; // the core's transfer fee on the test network

/** A core that "signs" a transaction as JSON: what keySigner needs, nothing else. */
export function fakeCore(fee = FEE) {
  const tx = (kind, key, nonce, extra) => {
    const t = { kind, sender: key.address, nonce: String(nonce), fee: String(fee), ...extra, id: `${kind}-${nonce}` };
    return { id: t.id, bytes: JSON.stringify(t), fee: String(fee) };
  };
  return {
    transfer: (chain, key, nonce, ctx, outputs) => tx("transfer", key, nonce, { outputs: outputs.map((o) => ({ address: o.address, amount: String(o.amount) })) }),
    htlcClaim: (chain, key, nonce, ctx, { lockId, secret }) => tx("claim", key, nonce, { lockId, secret }),
    htlcRefund: (chain, key, nonce, ctx, { lockId }) => tx("refund", key, nonce, { lockId }),
    htlcLock: (chain, key, nonce, ctx, a) => ({ ...tx("lock", key, nonce, { ...a, amount: String(a.amount) }), lockId: `lock-${nonce}` }),
  };
}

// ---------------------------------------------------------------- web/app.mjs in a fake page

class FakeNode {
  constructor(tag) { this.tag = tag; this.children = []; this.attrs = {}; this.listeners = {}; this.value = ""; this.textContent = ""; this.hidden = false; this.className = ""; this.disabled = false; }
  append(...k) { this.children.push(...k); }
  replaceChildren(...k) { this.children = k; }
  setAttribute(k, v) { this.attrs[k] = v; if (k === "id") this.id = v; }
  addEventListener(k, f) { this.listeners[k] = f; }
  querySelectorAll() { return []; }
  click() {}
  remove() {}
  /** All text under this node (what the user reads). */
  get text() { return [this.textContent, ...this.children.map((c) => (c instanceof FakeNode ? c.text : String(c.data ?? c)))].join(" "); }
}

/**
 * Evaluates web/app.mjs (without its imports and without the final init()) with a fake page.
 * Imports are resolved from the file's own import lines, so a patched app with new imports loads too.
 * Returns { app (its internal functions), set (setters for its module state), page }.
 */
export async function loadApp({ storage = {}, confirm = () => true, coreWeb = null } = {}) {
  const file = resolve(ROOT_DIR, "web/app.mjs");
  let src = readFileSync(file, "utf8");
  const deps = {};
  const lines = src.split("\n");
  const body = [];
  for (const line of lines) {
    let mm;
    if ((mm = /^import\s+\{([^}]+)\}\s+from\s+"([^"]+)";\s*$/.exec(line))) {
      const mod = await import(pathToFileURL(resolve(dirname(file), mm[2])).href).catch(async () => import(mm[2]));
      for (const part of mm[1].split(",").map((s) => s.trim()).filter(Boolean)) {
        const [name, alias] = part.split(/\s+as\s+/);
        deps[alias ?? name] = mod[name];
      }
    } else if ((mm = /^import\s+(\w+)\s+from\s+"([^"]+)"\s+with\s+\{\s*type:\s*"json"\s*\};\s*$/.exec(line))) {
      deps[mm[1]] = JSON.parse(readFileSync(resolve(dirname(file), mm[2]), "utf8"));
    } else if (/^init\(\)\.catch/.test(line)) {
      // the page's start: not run here
    } else body.push(line);
  }
  src = body.join("\n").replace(/await import\("\.\.\/src\/iceroot\/core-web\.mjs"\)/g, "await __coreWeb()");

  const els = new Map();
  const page = {
    els, confirms: [], timers: [],
    $: (id) => { if (!els.has(id)) els.set(id, new FakeNode("div")); return els.get(id); },
  };
  const store = new Map(Object.entries(storage).map(([k, v]) => [`tidelock/v1/${k}`, JSON.stringify(v)]));
  const localStorage = { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };
  page.put = (k, v) => localStorage.setItem(`tidelock/v1/${k}`, JSON.stringify(v));
  page.stored = (k) => { const v = localStorage.getItem(`tidelock/v1/${k}`); return v == null ? null : JSON.parse(v); };
  const document = {
    getElementById: page.$,
    createElement: (t) => new FakeNode(t),
    createTextNode: (s) => Object.assign(new FakeNode("#text"), { textContent: s, data: s }),
    body: new FakeNode("body"),
  };
  const window = { confirm: (t) => (page.confirms.push(t), confirm(t)), top: null, self: null, ethereum: null };
  const navigator = { locks: { request: (n, o, cb) => cb(null) }, clipboard: { writeText: async () => {} } };
  const env = {
    document, window, localStorage, navigator, Node: FakeNode, location: { pathname: "/" },
    setTimeout: (f, ms) => (page.timers.push({ f, ms }), 0), setInterval: () => 0, clearInterval: () => {},
    __coreWeb: async () => ({ loadCoreWeb: async () => coreWeb }),
    URL, Blob: class {},
  };
  const names = [...Object.keys(deps), ...Object.keys(env)];
  const expose = ["restoreFromFile", "ensureTestKey", "renderTestKey", "sendTerms", "sendMax", "sendFromTestKey", "refreshStart", "save", "swaps", "setIceMode"];
  const tail = `
return {
  app: { ${expose.map((n) => `${n}: typeof ${n} === "undefined" ? undefined : ${n}`).join(", ")} },
  set: { cfg: (v) => (cfg = v), m: (v) => (m = v), ice: (v) => (ice = v), iceAll: (v) => (iceAll = v), testKey: (v) => (testKey = v), iceMode: (v) => (iceMode = v), account: (v) => (account = v) },
  get: { testKey: () => testKey, iceMode: () => iceMode },
};`;
  // eslint-disable-next-line no-new-func
  const make = new Function(...names, `"use strict";\n${src}\n${tail}`);
  const out = make(...names.map((n) => (n in deps ? deps[n] : env[n])));
  return { ...out, page };
}

/** A test network config, as web/config/testnet-sepolia.json shapes it. */
export const testCfg = () => ({
  name: NETWORK,
  ice: { hrp: "tice", allowTestKey: true, relays: ["r1"], network: {}, chainId: "x", genesisHash: GEN, blockSeconds: 8 },
  evm: { chainId: 11155111, escrow: ESCROW, tokens, name: "Sepolia", rpcUrl: "http://x" },
  board: {},
});
