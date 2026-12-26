// Shared stubs for the round-3 APT PoCs. No devnet / Hardhat needed: these drive the real
// client logic in src/client/swap.mjs against in-process stubs of the EVM RPC, the EVM wallet and
// the IceRoot relay reads, so one PoC pins one concrete weakness in the code under test.
import { sha256 } from "viem";
import { DEFAULT_TIMING, strip0x, with0x } from "../../src/protocol.mjs";

export const hashLockOf = (secretHex) => strip0x(sha256(with0x(secretHex)));
export const hex = (n, fill = "ab") => fill.repeat(n);
export const evmAddr = (b) => `0x${b.repeat(20)}`;
export const nowS = () => Math.floor(Date.now() / 1000);

/** A swap record + order fields shared by the SELL and BUY stubs. */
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

/**
 * A fabricated "resolver has locked tokens for you" EVM lock view, as the escrow's getLock returns
 * it. The attacker that controls the RPC invents it; no such lock was ever funded on chain.
 */
export function fabricatedEvmLock(rec, { amountFactor = 1n } = {}) {
  return {
    state: 1n, // Open
    sender: rec.quote.resolverEvm,
    recipient: rec.quote.userEvm,
    token: rec.request.token,
    amount: BigInt(rec.quote.tokenAmount) * amountFactor,
    hashLock: with0x(rec.request.hashLock),
    expiry: BigInt(nowS() + DEFAULT_TIMING.evmShortSeconds), // plenty of time left
  };
}

/**
 * A stub viem public client that answers for ONE lock view, and records every write.
 * `lockView` is what getLock returns (null => state 0). `onWrite(call)` sees each writeContract.
 */
export function stubPub(lockView, { txCount = 7, receiptStatus = "reverted" } = {}) {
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
    async waitForTransactionReceipt() { return { status: receiptStatus }; },
    async getTransactionReceipt() { return null; },
  };
}

/** A wallet whose writeContract captures what it was asked to sign/broadcast (the leak point). */
export function capturingWallet() {
  const calls = [];
  return {
    calls,
    account: { address: evmAddr("b0") },
    async writeContract(call) { calls.push(call); return `0x${"fe".repeat(32)}`; },
  };
}

export const DEFAULT = DEFAULT_TIMING;
