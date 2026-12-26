// Shared fixtures for the resolver-vs-user PoCs: an in-process EVM with the real escrow, fake board
// pool, fake IceRoot relays (same interface as src/iceroot/api.mjs IceRootApi), and swap records.
import { localEvm } from "../../test/helpers/evm.mjs";
import { makeLocked } from "../../src/board/events.mjs";
import { boardPublicKey, newBoardKey } from "../../src/board/nostr.mjs";
import { createMarket, hashLockOf } from "../../src/client/swap.mjs";
import { ROOT_ASSET_ID } from "../../src/protocol.mjs";

export const NATIVE = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE";
export const ZERO = "0x0000000000000000000000000000000000000000";
const B32 = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
export const iceAddr = (seed) => `tice1${Array.from({ length: 58 }, (_, i) => B32[(seed * 7 + i * 3) % 32]).join("")}`;
export const USER_ICE = iceAddr(1);
export const RESOLVER_ICE = iceAddr(2);
export const STRANGER_ICE = iceAddr(3);
export const randHex = (n = 32) => Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => b.toString(16).padStart(2, "0")).join("");
export const nowS = () => Math.floor(Date.now() / 1000);

// accounts: 0 deployer, 2 resolver, 3 user, 5 stranger
export const DEPLOYER = 0, RESOLVER = 2, USER = 3, STRANGER = 5;

export async function evmSetup() {
  const evm = await localEvm();
  const A = evm.accounts;
  const usdc = await evm.deploy("MockToken", ["USD Coin", "USDC", 6]);
  const escrow = await evm.deploy("SwapEscrow", [ZERO, [NATIVE, usdc.address], [10n ** 19n, 10n ** 12n]]);
  for (const i of [RESOLVER, USER, STRANGER]) {
    await usdc.as(DEPLOYER).write("mint", [A[i], 1_000_000n * 10n ** 6n]);
    await usdc.as(i).write("approve", [escrow.address, 2n ** 256n - 1n]);
  }
  return { evm, A, usdc, escrow };
}

/** A fake IceRoot relay. `locks` maps lock id -> normalized lock (as IceRootApi.lock returns). */
export class FakeRelay {
  constructor(name, { tip, locks = {} } = {}) {
    this.name = name;
    this.tip = { ...tip };
    this.locks = locks; // shared object or own copy
    this.submitted = [];
    this.lockOverride = {}; // per-relay lies: id -> partial lock
    this.tipOverride = null;
  }
  get url() { return `fake://${this.name}`; }
  async status() { return { synced: true, ...(this.tipOverride ?? this.tip) }; }
  async lock(id) {
    const l = this.locks[id];
    if (!l) return null;
    return { ...l, ...(this.lockOverride[id] ?? {}) };
  }
  async incomingHashLocks(address) {
    return Object.values(this.locks).filter((l) => l.recipient === address && l.state === "open").map((l) => ({ lock_id: l.lockId, sender: l.sender, amount: String(l.amount) }));
  }
  async account() { return { exists: true, nonce: 1n, nextNonce: 2n }; }
  async buildContext() { return { configuration: {}, networkFees: {} }; }
  async submit(bytes) { this.submitted.push(bytes); return `tx-${this.submitted.length}`; }
}

export function iceLock(over = {}) {
  return {
    lockId: randHex(), kind: "htlc", assetId: ROOT_ASSET_ID, symbol: "ROOT", amount: 100n * 10n ** 18n,
    sender: RESOLVER_ICE, recipient: USER_ICE, state: "open", createdHeight: 1000, closedHeight: null, secret: null,
    hashLock: "00".repeat(32), expiryHeight: 1000 + 1350, expiryFinal: false, safeClaimUntilHeight: null, readAtHeight: 1010, ...over,
  };
}

/** A board pool whose query answers with `locked` (the resolver's LOCKED messages). */
export function fakePool() {
  const pool = { locked: [], published: [], subscribe: () => () => {}, publish: async (e) => (pool.published.push(e), ["fake"]), query: async () => pool.locked };
  return pool;
}

/** A swap record as requestQuotes returns it, with one quote taken by takeQuote/advance. */
export function swapRecord({ side, token, escrow, userEvm, resolverEvm, rootAmount = 100n * 10n ** 18n, tokenAmount = 25_000_000n }) {
  const secret = randHex();
  const resolverBoard = newBoardKey();
  const request = {
    side, rootAmount: String(rootAmount), userIce: USER_ICE, userEvm, token, escrow, evmChainId: 31337, iceGenesis: "aa".repeat(32),
    hashLock: hashLockOf(secret), expiresAt: nowS() + 900, id: randHex(), pubkey: boardPublicKey(newBoardKey()),
  };
  const quote = {
    requestId: request.id, side, resolverEvm, resolverIce: RESOLVER_ICE, userEvm, userIce: USER_ICE, evmChainId: 31337, escrow, token,
    rootAmount: request.rootAmount, tokenAmount: String(tokenAmount), hashLock: request.hashLock, validUntil: nowS() + 600, sig: "0x",
    id: randHex(), pubkey: boardPublicKey(resolverBoard), risk: null,
  };
  const rec = {
    v: 1, id: request.id, side, createdAt: nowS(), state: "quoted", secret, boardSecret: newBoardKey(), request, quotes: [quote], problems: [], quote: null,
    userLock: null, resolverLock: null, claimTx: null, refundTx: null, notes: [],
  };
  return { rec, quote, resolverBoard, lockedMsg: (lockId) => makeLocked(resolverBoard, { request, quote, lockId }) };
}

export function market({ pool, evmPub, escrow, relays, minConfirmations = 1 }) {
  const cfg = { ice: { genesisHash: "aa".repeat(32), hrp: "tice" }, evm: { chainId: 31337, escrow, fromBlock: 0, minConfirmations } };
  return createMarket(cfg, { pool, evmPub, ice: relays[0], iceAll: relays });
}

export const jsonRpcAccount = (address) => ({ address, type: "json-rpc" });
