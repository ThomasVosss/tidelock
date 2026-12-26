// Restoring a swap or a test key from a backup file.
//
// A backup file is untrusted input: anyone can write one and send it to a user ("load this to
// recover your swap"). So a restore never lets a file decide anything that moves funds:
//  - a swap is restored only once the user's own lock is found ON CHAIN with exactly the file's
//    terms (sender = the user, recipient = the resolver, amount, token, hash lock). Claims then pay
//    the lock's recipient and refunds its sender, as fixed on chain, so a file cannot redirect them;
//  - a swap with no lock yet is refused: restoring it could only lead to a new lock;
//  - the secret must hash to the file's hash lock, and the swap must be for this market;
//  - nothing already on this device is overwritten (a swap with the same id, or another test key);
//  - only known fields are copied, each checked for its type, and the swap starts again from "your lock exists": every later
//    step is read back from the chains, never taken from the file.
// Text from the file is only ever shown as text (see `el` in the web app).

import { hashLockOf } from "./swap.mjs";
import { isIceAddress, quoteMessage } from "../protocol.mjs";
import { verifyMessage } from "viem";
import { readEvmLock } from "../evm.mjs";

const HEX64 = /^[0-9a-f]{64}$/;
const DIGITS = /^[0-9]{1,78}$/;
const EVM = /^0x[0-9a-fA-F]{40}$/;
const strip0x = (h) => String(h ?? "").replace(/^0x/, "").toLowerCase();
const sameEvm = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

function fail(reason) {
  throw new Error(`This backup cannot be restored: ${reason}.`);
}

/** Parses the text of a backup file and says what it is: { kind: "swap" | "key", data }. */
export function readBackup(text) {
  if (typeof text !== "string" || text.length > 200_000) fail("the file is not a Tidelock backup");
  let j;
  try { j = JSON.parse(text); } catch { fail("the file is not valid JSON"); }
  if (!j || typeof j !== "object" || Array.isArray(j)) fail("the file is not a Tidelock backup");
  if (j.swap && typeof j.swap === "object") return { kind: "swap", data: j };
  if (typeof j.seed === "string" && typeof j.address === "string") return { kind: "key", data: j };
  fail("the file is neither a swap backup nor a test key backup");
}

/**
 * Checks a test key backup. `derive(seed)` returns the address of a seed; `current` is the seed
 * already in this browser, if any. Returns the seed to keep, or throws.
 */
export function checkKeyBackup(data, { network, hrp, derive, current = null }) {
  if (data.network !== network) fail(`it is for the network "${String(data.network).slice(0, 60)}", this page is "${network}"`);
  const seed = strip0x(data.seed);
  if (!HEX64.test(seed)) fail("the key in it is malformed");
  if (!isIceAddress(String(data.address), hrp)) fail("the address in it is not an address of this network");
  if (derive(seed) !== data.address) fail("the key in it does not match its address");
  if (current && strip0x(current) !== seed) fail("this browser already has another test key; a restore never replaces it (open the page in another browser profile to use this one)");
  return seed;
}

/**
 * Checks a swap backup against this market and the chains, and returns a clean swap record that
 * starts again from the user's lock, plus a summary to show before saving.
 *  m: the market (createMarket), tokens: cfg.evm.tokens, network: cfg.name,
 *  existing: the swaps on this device by id, testKeyAddress: the test key in this browser (or null).
 */
export async function checkSwapBackup(data, { m, tokens, network, existing = {}, testKeyAddress = null }) {
  if (data.network !== network) fail(`it is for the network "${String(data.network).slice(0, 60)}", this page is "${network}"`);
  const s = data.swap;
  const r = s.request, q = s.quote;
  if (!r || typeof r !== "object" || !q || typeof q !== "object") fail("it has no quote taken");
  if (s.side !== "sell" && s.side !== "buy") fail("its side is unknown");
  if (r.side !== s.side) fail("its request and its swap disagree");
  const id = strip0x(r.id);
  if (!HEX64.test(id) || strip0x(s.id) !== id) fail("its id is malformed");
  if (existing[id]) fail("this swap is already on this device");
  const secret = strip0x(s.secret);
  if (!HEX64.test(secret)) fail("its secret is malformed");
  if (hashLockOf(secret) !== strip0x(r.hashLock)) fail("its secret does not match its hash lock");
  if (!sameEvm(r.escrow, m.market.escrow) || Number(r.evmChainId) !== Number(m.market.evmChainId) || strip0x(r.iceGenesis) !== strip0x(m.market.iceGenesis)) fail("it is for another escrow or network");
  const token = tokens.find((t) => sameEvm(t.address, r.token));
  if (!token) fail("its token is not one of this page's tokens");
  if (!DIGITS.test(String(r.rootAmount)) || !DIGITS.test(String(q.tokenAmount))) fail("its amounts are malformed");
  if (!isIceAddress(String(r.userIce), m.hrp) || !isIceAddress(String(q.resolverIce), m.hrp)) fail("its IceRoot addresses are malformed");
  if (!EVM.test(String(r.userEvm)) || !EVM.test(String(q.resolverEvm))) fail("its Ethereum addresses are malformed");
  const userLock = strip0x(s.userLock);
  if (!HEX64.test(userLock)) fail("it has no lock of yours yet (nothing to recover: just start a new swap)");
  // A swap of the test key in this browser is driven with that key, whatever the file says.
  const iceMode = s.iceMode === "key" || (testKeyAddress != null && testKeyAddress === String(r.userIce)) ? "key" : "wallet";
  if (iceMode === "key" && testKeyAddress !== String(r.userIce)) fail("it was made with a test key that is not in this browser: restore that key's backup first");
  if (BigInt(String(r.rootAmount)) === 0n || BigInt(String(q.tokenAmount)) === 0n) fail("its amounts are malformed");

  // The quote must carry its resolver's signature over every term, as when it was taken: this binds
  // the terms a lock alone does not prove (on a sale the tokens' amount and both Ethereum addresses,
  // on a purchase the ROOT amount and both IceRoot addresses).
  if (!Number.isSafeInteger(q.validUntil) || typeof q.sig !== "string" || !/^0x[0-9a-fA-F]{130}$/.test(q.sig)) fail("its quote has no valid signature");
  const signed = {
    requestId: id, side: s.side, resolverEvm: String(q.resolverEvm), resolverIce: String(q.resolverIce), userEvm: String(r.userEvm), userIce: String(r.userIce),
    evmChainId: r.evmChainId, escrow: String(r.escrow), token: String(r.token), rootAmount: String(r.rootAmount), tokenAmount: String(q.tokenAmount),
    hashLock: strip0x(r.hashLock), validUntil: q.validUntil,
  };
  const sigOk = await verifyMessage({ address: signed.resolverEvm, message: quoteMessage(signed), signature: q.sig }).catch(() => false);
  if (!sigOk) fail("its quote is not signed by its resolver");

  // Only known fields, each in its own type: nothing else of the file is kept (no risk result, no
  // extra keys, no odd types). The terms the order needs come from the checks above and the config.
  const now = Math.floor(Date.now() / 1000);
  const hex = (x) => (HEX64.test(strip0x(x)) ? strip0x(x) : null);
  const time = (x) => (Number.isSafeInteger(x) && x > 0 && x <= now + 366 * 86400 ? x : null);
  const request = {
    id, side: s.side, rootAmount: BigInt(String(r.rootAmount)).toString(), userIce: String(r.userIce), userEvm: String(r.userEvm),
    token: token.address, escrow: m.market.escrow, evmChainId: m.market.evmChainId, iceGenesis: m.market.iceGenesis,
    hashLock: strip0x(r.hashLock), expiresAt: time(r.expiresAt), pubkey: hex(r.pubkey),
  };
  const quote = {
    id: hex(q.id), pubkey: hex(q.pubkey), requestId: id, side: s.side, rootAmount: request.rootAmount, userIce: request.userIce, userEvm: request.userEvm,
    token: request.token, escrow: request.escrow, evmChainId: request.evmChainId, hashLock: request.hashLock,
    tokenAmount: BigInt(String(q.tokenAmount)).toString(), resolverIce: String(q.resolverIce), resolverEvm: String(q.resolverEvm),
    validUntil: time(q.validUntil) ?? 0, sig: typeof q.sig === "string" && /^0x[0-9a-fA-F]{130}$/.test(q.sig) ? q.sig : null,
  };

  // The user's own lock, read from the chain(s): it must carry exactly the file's terms.
  const rec = {
    v: 1, id, side: s.side, createdAt: Number.isSafeInteger(s.createdAt) && s.createdAt <= now ? s.createdAt : now,
    state: "user_locked", secret, boardSecret: hex(s.boardSecret),
    request, quotes: [], problems: [], quote,
    userLock, resolverLock: null, claimTx: null, refundTx: null, notes: ["restored from a backup file"], iceMode,
    tokenInfo: { address: token.address, symbol: token.symbol, decimals: token.decimals },
    // Once a secret may have left (a claim was sent), the swap treats it as public.
    secretOut: !!(s.secretOut || s.claimed || s.secretSentBefore || s.claimTx),
    restoredAt: Math.floor(Date.now() / 1000),
  };
  if (s.side === "sell") {
    const l = await m.iceLock(userLock).catch(() => null);
    if (!l) fail("your ROOT lock was not found on IceRoot (every relay must see it)");
    if (l.kind !== "htlc" || l.sender !== request.userIce || l.recipient !== quote.resolverIce || String(l.amount) !== request.rootAmount || strip0x(l.hashLock) !== rec.request.hashLock) fail("the ROOT lock on IceRoot does not match the file");
    rec.iceExpiryHeight = Number(l.expiryHeight);
    // Claimed on chain: the resolver used the secret, so it is public whatever the file says.
    if (l.state === "claimed") rec.secretOut = true;
  } else {
    const l = await readEvmLock(m.evmPub, m.market.escrow, `0x${userLock}`).catch(() => null);
    if (!l) fail(`your ${token.symbol} lock was not found on Ethereum`);
    if (!sameEvm(l.sender, request.userEvm) || !sameEvm(l.recipient, quote.resolverEvm) || !sameEvm(l.token, request.token) || String(l.amount) !== quote.tokenAmount || strip0x(l.hashLock) !== rec.request.hashLock) fail(`the ${token.symbol} lock on Ethereum does not match the file`);
    rec.evmExpiry = Number(l.expiry);
    if (l.state === 2) rec.secretOut = true; // claimed on chain: the secret is public
  }
  const summary = {
    side: s.side, rootAmount: request.rootAmount, tokenAmount: quote.tokenAmount, token,
    userIce: request.userIce, userEvm: request.userEvm, resolverIce: quote.resolverIce, resolverEvm: quote.resolverEvm, userLock,
  };
  return { rec, summary };
}
