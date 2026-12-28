// The EVM side: the escrow contract through viem. Shared by the resolver, the user's client (in Node
// and in the browser) and the scripts.
import { createPublicClient, createWalletClient, decodeEventLog, http, parseAbi } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import escrowArtifact from "../build/contracts/SwapEscrow.json" with { type: "json" };

export const ESCROW_ABI = escrowArtifact.abi;
export const ERC20_ABI = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address,address) view returns (uint256)",
  "function approve(address,uint256) returns (bool)",
  "function decimals() view returns (uint8)",
  "function symbol() view returns (string)",
]);

/** The token address that stands for the chain's native coin (ETH), as the escrow defines it. */
export const NATIVE = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE";
export const isNative = (token) => String(token).toLowerCase() === NATIVE.toLowerCase();

/** Balance of `owner` in `token` (native ETH or an ERC-20). */
export function tokenBalance(pub, token, owner) {
  return isNative(token) ? pub.getBalance({ address: owner }) : pub.readContract({ address: token, abi: ERC20_ABI, functionName: "balanceOf", args: [owner] });
}

/** Decimals and symbol of `token`; native ETH has 18 and "ETH". */
export async function tokenInfo(pub, token, symbolOverride) {
  if (isNative(token)) return { decimals: 18, symbol: symbolOverride ?? "ETH" };
  const decimals = Number(await pub.readContract({ address: token, abi: ERC20_ABI, functionName: "decimals" }));
  const symbol = symbolOverride ?? (await pub.readContract({ address: token, abi: ERC20_ABI, functionName: "symbol" }));
  return { decimals, symbol };
}

export function evmChain({ chainId, rpcUrl, name = `chain-${chainId}` }) {
  return { id: chainId, name, nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [rpcUrl] } } };
}

/** Public nodes keep only recent event history, or answer event queries over a few blocks at a time.
 *  This wraps a client so that every event query looks back at most `lookback` blocks from the tip (a swap
 *  lives for hours, so recent history is all the protocol needs) and, if `chunk` is set, is split into ranges of
 *  that many blocks. Nothing else about the client changes. */
export function withLogWindow(pub, { lookback = 0, chunk = 0 } = {}) {
  if (!lookback && !chunk) return pub;
  const back = BigInt(lookback || 0), step = BigInt(chunk || 0);
  const orig = pub.getContractEvents.bind(pub);
  const getContractEvents = async (args = {}) => {
    const tip = await pub.getBlockNumber();
    const open = args.toBlock === undefined || args.toBlock === "latest";
    const to = open ? tip : BigInt(args.toBlock);
    let from = args.fromBlock === undefined || args.fromBlock === "earliest" ? 0n : BigInt(args.fromBlock);
    if (back && to - from > back) from = to - back;
    if (from > to) return orig(args);
    if (!step || to - from < step) return orig({ ...args, fromBlock: from });
    const out = [];
    for (let a = from; a <= to; a += step) {
      const b = a + step - 1n;
      out.push(...(await orig({ ...args, fromBlock: a, toBlock: b >= to ? (open ? undefined : to) : b })));
    }
    return out;
  };
  return new Proxy(pub, { get: (t, k) => (k === "getContractEvents" ? getContractEvents : Reflect.get(t, k)) });
}

/** A read and write client for one key. The key never leaves this object. */
export function evmClients({ chainId, rpcUrl, privateKey, logLookbackBlocks = 0, logChunkBlocks = 0 }) {
  const chain = evmChain({ chainId, rpcUrl });
  const transport = http(rpcUrl, { timeout: 20_000, retryCount: 2 });
  const pub = withLogWindow(createPublicClient({ chain, transport, pollingInterval: 1_000 }), { lookback: logLookbackBlocks, chunk: logChunkBlocks });
  const account = privateKey ? privateKeyToAccount(privateKey) : null;
  const wallet = account ? createWalletClient({ chain, transport, account }) : null;
  return { chain, pub, wallet, account };
}

export async function readEvmLock(pub, escrow, lockId) {
  const l = await pub.readContract({ address: escrow, abi: ESCROW_ABI, functionName: "getLock", args: [lockId] });
  if (Number(l.state) === 0) return null;
  return { ...l, state: Number(l.state), expiry: Number(l.expiry) };
}

/** Finds the Locked event of a transaction (the lock id lives only there). */
export async function lockIdOf(pub, txHash) {
  const receipt = await pub.waitForTransactionReceipt({ hash: txHash, timeout: 120_000 });
  if (receipt.status !== "success") throw new Error(`transaction ${txHash} reverted`);
  for (const log of receipt.logs) {
    try {
      const ev = decodeEventLog({ abi: ESCROW_ABI, data: log.data, topics: log.topics });
      if (ev.eventName === "Locked") return { lockId: ev.args.lockId, blockNumber: receipt.blockNumber };
    } catch {
      /* another contract's event */
    }
  }
  throw new Error(`no Locked event in ${txHash}`);
}

export async function confirmationsOf(pub, blockNumber) {
  const tip = await pub.getBlockNumber();
  return blockNumber == null ? 0 : Number(tip - BigInt(blockNumber) + 1n);
}

/** The block a lock was opened in, from its Locked event. */
export async function lockBlock(pub, escrow, lockId, fromBlock = 0n) {
  const logs = await pub.getContractEvents({ address: escrow, abi: ESCROW_ABI, eventName: "Locked", args: { lockId }, fromBlock });
  return logs[0]?.blockNumber ?? null;
}

/** The block a lock was claimed in, from its Claimed event (null while not claimed). */
export async function claimBlock(pub, escrow, lockId, fromBlock = 0n) {
  const logs = await pub.getContractEvents({ address: escrow, abi: ESCROW_ABI, eventName: "Claimed", args: { lockId }, fromBlock });
  return logs.at(-1)?.blockNumber ?? null;
}

/** The block a lock was refunded in, from its Refunded event (null while not refunded). */
export async function refundBlock(pub, escrow, lockId, fromBlock = 0n) {
  const logs = await pub.getContractEvents({ address: escrow, abi: ESCROW_ABI, eventName: "Refunded", args: { lockId }, fromBlock });
  return logs.at(-1)?.blockNumber ?? null;
}

/** The secret a claim revealed, or null while the lock is not claimed. Keyed on the lock's state,
 *  never on the secret's value: an all-zero secret is a valid preimage on an escrow that accepts it. */
export async function revealedSecret(pub, escrow, lockId) {
  const [l, s] = await Promise.all([
    pub.readContract({ address: escrow, abi: ESCROW_ABI, functionName: "getLock", args: [lockId] }),
    pub.readContract({ address: escrow, abi: ESCROW_ABI, functionName: "secretOf", args: [lockId] }),
  ]);
  return Number(l.state) === 2 ? s : null;
}

export async function ensureAllowance({ pub, wallet, account }, token, spender, amount) {
  if (isNative(token)) return null; // native coin is sent with the call, nothing to approve
  const current = await pub.readContract({ address: token, abi: ERC20_ABI, functionName: "allowance", args: [account.address, spender] });
  if (current >= amount) return null;
  const hash = await wallet.writeContract({ address: token, abi: ERC20_ABI, functionName: "approve", args: [spender, amount] });
  await pub.waitForTransactionReceipt({ hash });
  return hash;
}

export async function evmLock(clients, escrow, { token, recipient, amount, hashLock, expiry }) {
  await ensureAllowance(clients, token, escrow, amount);
  const hash = await clients.wallet.writeContract({
    address: escrow, abi: ESCROW_ABI, functionName: "lock",
    args: [token, recipient, BigInt(amount), hashLock, BigInt(expiry)],
    ...(isNative(token) ? { value: BigInt(amount) } : {}),
  });
  return { hash, ...(await lockIdOf(clients.pub, hash)) };
}

export async function evmClaim(clients, escrow, lockId, secret) {
  const hash = await clients.wallet.writeContract({ address: escrow, abi: ESCROW_ABI, functionName: "claim", args: [lockId, secret] });
  const receipt = await clients.pub.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") throw new Error(`claim ${hash} reverted`);
  return hash;
}

export async function evmRefund(clients, escrow, lockId) {
  const hash = await clients.wallet.writeContract({ address: escrow, abi: ESCROW_ABI, functionName: "refund", args: [lockId] });
  const receipt = await clients.pub.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") throw new Error(`refund ${hash} reverted`);
  return hash;
}

/**
 * The chain's "now" for deadlines: the later of the latest block's time and this machine's clock.
 * On a quiet chain the latest block can be minutes old, while the next block (the one a lock lands
 * in) carries the current time; taking the later of the pending block's time and the clock never
 * makes a deadline look further away than it is.
 */
/** The chain's own time (the pending block, else the latest): the base of a new expiry, never the
 *  local clock, which could run fast and lengthen it. */
export async function evmChainNow(pub) {
  const b = await pub.getBlock({ blockTag: "pending" }).catch(() => pub.getBlock());
  return Number(b.timestamp);
}

export async function evmNow(pub) {
  // The pending block is the one a transaction sent now lands in; not every node serves it.
  const b = await pub.getBlock({ blockTag: "pending" }).catch(() => pub.getBlock());
  return Math.max(Number(b.timestamp), Math.floor(Date.now() / 1000));
}
