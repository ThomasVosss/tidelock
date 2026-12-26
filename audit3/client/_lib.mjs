// Shared helpers for the client-side PoCs of round 3: the in-process Hardhat network with the real
// escrow, viem clients whose JSON-RPC traffic is recorded (and can be changed by a hook), a sale
// record at the moment the resolver's token lock is on chain, and a stand-in for the page's
// localStorage persistence (a JSON copy, as app.mjs `save` writes it).
import { createHash, randomBytes } from "node:crypto";
import { createPublicClient, createWalletClient, custom } from "viem";
import { localEvm } from "../../test/helpers/evm.mjs";
import { NATIVE } from "../../src/evm.mjs";
import { DEFAULT_TIMING } from "../../src/protocol.mjs";

export const ZERO = "0x0000000000000000000000000000000000000000";
export const ICE_USER = `tice1${"q".repeat(58)}`;
export const ICE_RESOLVER = `tice1${"p".repeat(58)}`;
export const ROOT_ASSET_ID = "0".repeat(64);
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const newSecret = () => {
  const secret = randomBytes(32).toString("hex");
  return { secret, hashLock: createHash("sha256").update(Buffer.from(secret, "hex")).digest("hex") };
};
export const chain = { id: 31337, name: "local", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [] } } };

/** A viem transport over the in-process node that records every request; `hook` may answer or throw. */
export function recordingTransport(provider, log, hook = null) {
  return custom({
    async request(args) {
      log.push(args);
      if (hook) {
        const r = await hook(args, provider);
        if (r !== undefined) return r;
      }
      return provider.request(args);
    },
  });
}

/** What app.mjs does with a record: JSON in localStorage. `save` keeps a copy, `reload` reads it back. */
export function pageStore() {
  let saved = null;
  return {
    persist: async (r) => { saved = JSON.stringify(r); },
    reload: () => (saved ? JSON.parse(saved) : null),
    get raw() { return saved; },
  };
}

/** Waits until `f()` is truthy (polling), or throws after `ms`. */
export async function until(f, ms = 20_000, what = "condition") {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await f();
    if (v) return v;
    await sleep(20);
  }
  throw new Error(`timed out waiting for ${what}`);
}

/**
 * Deploys the escrow, has the resolver lock 1 ETH for the user with the swap's hash lock, and
 * returns the sale record as the page holds it just before the claim.
 */
export async function sellAtClaim({ evmLockSeconds = 3 * 3600 } = {}) {
  const evm = await localEvm();
  const [, resolver, user, other] = evm.accounts;
  const escrow = await evm.deploy("SwapEscrow", [ZERO, [NATIVE], [5n * 10n ** 18n]]);
  const { secret, hashLock } = newSecret();
  const amount = 10n ** 18n;
  await escrow.as(1).write("lock", [NATIVE, user, amount, `0x${hashLock}`, BigInt((await evm.now()) + evmLockSeconds)], amount);
  await evm.provider.request({ method: "evm_mine", params: [] });
  const requestId = randomBytes(32).toString("hex");
  const rec = {
    v: 1, id: requestId, side: "sell", createdAt: 0, state: "user_locked", secret, boardSecret: "11".repeat(32),
    request: { id: requestId, side: "sell", rootAmount: (10n ** 19n).toString(), userIce: ICE_USER, userEvm: user, token: NATIVE, escrow: escrow.address, evmChainId: 31337, iceGenesis: "ab".repeat(32), hashLock, expiresAt: 0, pubkey: "22".repeat(32) },
    quote: { requestId, resolverEvm: resolver, resolverIce: ICE_RESOLVER, tokenAmount: amount.toString(), validUntil: Math.floor(Date.now() / 1000) + 600, id: "33".repeat(32), pubkey: "44".repeat(32), risk: null },
    quotes: [], problems: [], userLock: "55".repeat(32), resolverLock: null, claimTx: null, refundTx: null, notes: [],
  };
  function mkClients({ rpcHook = null, walletNodeHook = null, walletSendHook = null } = {}) {
    const rpcLog = [], walletNodeLog = [], walletLog = [];
    const evmPub = createPublicClient({ chain, transport: recordingTransport(evm.provider, rpcLog, rpcHook), pollingInterval: 20 });
    const checkPub = createPublicClient({ chain, transport: recordingTransport(evm.provider, walletNodeLog, walletNodeHook), pollingInterval: 20 });
    const wallet = createWalletClient({ chain, transport: recordingTransport(evm.provider, walletLog, walletSendHook), account: user });
    return { evmPub, checkPub, wallet, rpcLog, walletNodeLog, walletLog, act: { evm: { pub: evmPub, wallet, account: wallet.account, checkPub } } };
  }
  const market = (evmPub, extra = {}) => ({
    market: { escrow: escrow.address, evmChainId: 31337, iceGenesis: "ab".repeat(32) },
    timing: DEFAULT_TIMING, evmPub, fromBlock: 0, minConfirmations: 1,
    pool: { query: async () => [], publish: async () => [] },
    // The user's ROOT lock: open, hours before its expiry, as every IceRoot relay reports it.
    iceLock: async () => ({ state: "open", expiryHeight: 100_000, expiryFinal: false }),
    iceStatus: async () => ({ height: 99_000, finalizedHeight: 99_000 }),
    ...extra,
  });
  return { evm, escrow, rec, secret, hashLock, user, resolver, other, amount, mkClients, market };
}

/** The claim transactions the wallet was asked to send (eth_sendTransaction), with their nonces. */
export const sends = (walletLog) => walletLog.filter((r) => r.method === "eth_sendTransaction").map((r) => r.params[0]);
export const carries = (log, hex) => log.some((r) => JSON.stringify(r.params ?? []).toLowerCase().includes(hex.toLowerCase()));
