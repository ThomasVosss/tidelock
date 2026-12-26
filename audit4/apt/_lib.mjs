// Stubs for the round-4 client PoCs: drive the real src/client/swap.mjs advance() against
// in-process stubs of the EVM RPC, the wallet and the IceRoot relay reads.
import { sha256 } from "viem";
import { DEFAULT_TIMING, strip0x, with0x } from "../../src/protocol.mjs";

export const hashLockOf = (secretHex) => strip0x(sha256(with0x(secretHex)));
export const evmAddr = (b) => `0x${b.repeat(20)}`;
export const nowS = () => Math.floor(Date.now() / 1000);
export const DEFAULT = DEFAULT_TIMING;

export function sellRecord({ secret }) {
  const request = {
    id: "req1", side: "sell", rootAmount: (100n * 10n ** 18n).toString(),
    token: evmAddr("cc"), escrow: evmAddr("ee"), evmChainId: 31337,
    hashLock: hashLockOf(secret), userIce: "tice1user", userEvm: evmAddr("b0"),
  };
  const quote = {
    requestId: "req1", side: "sell", tokenAmount: (10n ** 16n).toString(),
    resolverIce: "tice1resolver", resolverEvm: evmAddr("a0"),
    userIce: request.userIce, userEvm: request.userEvm, token: request.token,
    escrow: request.escrow, evmChainId: 31337, rootAmount: request.rootAmount,
    hashLock: request.hashLock, validUntil: nowS() + 300,
  };
  return {
    v: 1, id: "req1", side: "sell", state: "resolver_locked", secret,
    request, quote, userLock: "11".repeat(32),
    resolverLock: "22".repeat(32), resolverLockChecked: true,
    claimTx: null, notes: [], secretOut: false,
  };
}

/** A fabricated open "resolver token lock for you" as the escrow's getLock view, never funded. */
export function fabricatedEvmLock(rec) {
  return {
    state: 1n, sender: rec.quote.resolverEvm, recipient: rec.quote.userEvm,
    token: rec.request.token, amount: BigInt(rec.quote.tokenAmount),
    hashLock: with0x(rec.request.hashLock), expiry: BigInt(nowS() + DEFAULT_TIMING.evmShortSeconds),
  };
}

/** A stub viem public client that answers for ONE lock view. */
export function stubPub(lockView, { txCount = 7 } = {}) {
  return {
    _lockView: lockView,
    async readContract({ functionName }) {
      if (functionName === "getLock") return this._lockView ?? { state: 0n };
      if (functionName === "secretOf") return `0x${"0".repeat(64)}`;
      throw new Error(`stubPub: unexpected readContract ${functionName}`);
    },
    async getContractEvents() { return [{ blockNumber: 5n, args: {} }]; },
    async getBlockNumber() { return 100n; },
    async getBlock() { return { timestamp: BigInt(nowS()), baseFeePerGas: 1n }; },
    async estimateFeesPerGas() { return { maxPriorityFeePerGas: 1n, maxFeePerGas: 2n }; },
    async getTransactionCount() { return txCount; },
    async waitForTransactionReceipt({ hash }) { return { status: "success", transactionHash: hash }; },
    async getTransactionReceipt() { return null; },
  };
}

export function capturingWallet() {
  const calls = [];
  return {
    calls,
    account: { address: evmAddr("b0") },
    async writeContract(call) { calls.push(call); return `0x${"fe".repeat(32)}`; },
  };
}

/** A market whose IceRoot side is honest (the user's ROOT lock is really open). */
export function sellMarket(pub, { requireSecondView = false } = {}) {
  const userRoot = { kind: "htlc", state: "open", assetId: "0".repeat(64), expiryFinal: false, expiryHeight: 999999, createdHeight: 1 };
  const tip = { height: 1000, lowHeight: 1000, finalizedHeight: 500 };
  return {
    market: { escrow: evmAddr("ee") },
    timing: DEFAULT_TIMING, minConfirmations: 1, fromBlock: 0, evmPub: pub,
    requireSecondView,
    iceLock: async () => userRoot, iceStatus: async () => tip,
    iceLockAny: async () => userRoot, iceStatusAny: async () => tip,
    iceAll: [{ lock: async () => userRoot }],
  };
}

// ---- resolver-flow helpers (ported, so this folder does not reach into another tree) ----
import { iceAddress, newSecret, ROOT, sleep } from "../../test/helpers/resolver-harness.mjs";
import { NATIVE } from "../../src/evm.mjs";

export async function ticks(env, n = 1, gap = 50) {
  for (let i = 0; i < n; i++) { await env.resolver.tick(); await sleep(gap); }
}

/** SELL up to the resolver's token lock (adapted from the round-3 ops helper). */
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
