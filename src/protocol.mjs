// The swap protocol: what each party signs and the checks it makes before it moves money, shared
// by the resolver, the user's client and the web app. Pure functions, no I/O, no dependencies: everything here is tested
// on its own (test/protocol.test.mjs).
//
// Two legs, one secret. The party that locks first holds the secret and locks for longer; the
// party that locks second locks for less time and can only be paid by revealing nothing, because
// the first party's claim reveals the secret to it.
//
//   SELL ROOT (the user gives ROOT, receives tokens):
//     1. user locks ROOT on IceRoot for the resolver, long expiry (blocks)
//     2. resolver checks it, locks tokens on the EVM chain for the user, short expiry (seconds)
//     3. user checks it, claims the tokens with the secret
//     4. resolver reads the secret from the EVM claim and claims the ROOT
//   BUY ROOT (the user gives tokens, receives ROOT):
//     1. user locks tokens on the EVM chain for the resolver, long expiry
//     2. resolver checks it, locks ROOT on IceRoot for the user, short expiry
//     3. user checks it, claims the ROOT with the secret
//     4. resolver reads the secret from the IceRoot lock and claims the tokens

export const PROTOCOL = "tidelock/1";
export const ROOT_ASSET_ID = "0".repeat(64);
export const ROOT_DECIMALS = 18n;

/** Default timing, for the public test network (8-second blocks, 900-block minimum lock). */
export const DEFAULT_TIMING = Object.freeze({
  blockSeconds: 8,
  iceLongBlocks: 3600, // 8 h: the user's ROOT lock when selling
  iceShortBlocks: 1350, // 3 h: the resolver's ROOT lock when the user buys
  evmLongSeconds: 12 * 3600, // the user's token lock when buying (covers a slow or stalled IceRoot, see below)
  evmShortSeconds: 3 * 3600, // the resolver's token lock when the user sells
  safetySeconds: 2 * 3600, // what the second locker keeps between the two expiries
  revealMarginSeconds: 60 * 60, // the user reveals the secret only with this much time left
  finalityMarginBlocks: 450, // about 1 h: a claim on IceRoot is made only with this many blocks left
  // A BUY's ROOT lock ends at a block height and the token lock at a clock time: the token lock
  // must outlast the ROOT lock even if IceRoot runs 1.5x slower than its slot time and stalls
  // for up to 4 h on top.
  blockRateFactor: 1.5,
  stallSeconds: 4 * 3600,
  orderLockWindowSeconds: 120, // after a quote's validUntil: the last moment the user's first lock is honoured
});

// ---------------------------------------------------------------- amounts

const isUint = (s) => typeof s === "string" && /^(0|[1-9]\d{0,77})$/.test(s);

/** Token amount for `rootUnits` of ROOT at `pricePerRoot` token units per whole ROOT, rounded down. */
export function quoteAmount(rootUnits, pricePerRoot) {
  return (BigInt(rootUnits) * BigInt(pricePerRoot)) / 10n ** ROOT_DECIMALS;
}

/** Parses a decimal text into base units with `decimals` places. */
export function parseUnits(text, decimals) {
  const m = /^(\d+)(?:\.(\d+))?$/.exec(String(text).trim());
  if (!m) throw new Error(`not an amount: ${text}`);
  const frac = m[2] ?? "";
  if (frac.length > decimals) throw new Error(`at most ${decimals} decimals`);
  return BigInt(m[1]) * 10n ** BigInt(decimals) + BigInt(frac.padEnd(decimals, "0") || "0");
}

export function formatUnits(units, decimals, maxFraction = decimals) {
  const u = BigInt(units);
  const base = 10n ** BigInt(decimals);
  const whole = u / base;
  const frac = (u % base).toString().padStart(decimals, "0").slice(0, maxFraction).replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : `${whole}`;
}

// ---------------------------------------------------------------- hex and hashes

export const isHex32 = (s) => typeof s === "string" && /^[0-9a-f]{64}$/.test(s);
export const strip0x = (s) => (typeof s === "string" && s.startsWith("0x") ? s.slice(2) : s).toLowerCase();
export const with0x = (s) => (s.startsWith("0x") ? s : `0x${s}`).toLowerCase();
export const isEvmAddress = (s) => typeof s === "string" && /^0x[0-9a-fA-F]{40}$/.test(s);
export const isIceAddress = (s, hrp) => typeof s === "string" && new RegExp(`^${hrp}1[02-9ac-hj-np-z]{58}$`).test(s);
// The bech32m checksum of an IceRoot address (BIP-350): what the IceRoot core verifies before it
// signs anything to it. isIceAddress checks the shape only (enough for data a party signed); an
// address a person typed or pasted is checked with this too, so one wrong character is caught here
// and not after a lock is made.
const BECH32 = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const BECH32M_CONST = 0x2bc830a3;
function bech32Polymod(values) {
  const G = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  let chk = 1;
  for (const v of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) if ((top >>> i) & 1) chk ^= G[i];
  }
  return chk >>> 0;
}
export const isIceAddressChecked = (s, hrp) => {
  if (!isIceAddress(s, hrp)) return false;
  const data = [...s.slice(hrp.length + 1)].map((c) => BECH32.indexOf(c));
  const h = [...hrp].map((c) => c.charCodeAt(0));
  return bech32Polymod([...h.map((c) => c >> 5), 0, ...h.map((c) => c & 31), ...data]) === BECH32M_CONST;
};
export const sameEvm = (a, b) => typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase();

// ---------------------------------------------------------------- what parties sign

const lc = (s) => String(s).toLowerCase();
export const isUintText = isUint;

/**
 * The text a resolver signs (EIP-191) when it announces itself on the board: its two addresses,
 * the board key it speaks with, and the market it serves. Binding the board key to the EVM key
 * means a quote that carries the board key was made by the holder of the EVM key.
 */
export function announceMessage(a) {
  return [
    PROTOCOL, "announce",
    `evm:${lc(a.evm)}`, `ice:${a.ice}`, `board:${a.boardKey}`,
    `chain:${a.evmChainId}`, `escrow:${lc(a.escrow)}`, `iceGenesis:${a.iceGenesis}`,
    `validUntil:${a.validUntil}`,
  ].join("\n");
}

/**
 * The text a resolver signs (EIP-191) for a firm quote on one request: every term the two locks must
 * match. The user locks first only against a quote whose signature recovers `resolverEvm`.
 */
export function quoteMessage(q) {
  return [
    PROTOCOL, "quote",
    `request:${q.requestId}`, `side:${q.side}`,
    `resolverEvm:${lc(q.resolverEvm)}`, `resolverIce:${q.resolverIce}`,
    `userEvm:${lc(q.userEvm)}`, `userIce:${q.userIce}`,
    `chain:${q.evmChainId}`, `escrow:${lc(q.escrow)}`, `token:${lc(q.token)}`,
    `root:${q.rootAmount}`, `tokenAmount:${q.tokenAmount}`, `hash:${q.hashLock}`,
    `validUntil:${q.validUntil}`,
  ].join("\n");
}

const SIDES = new Set(["sell", "buy"]);

/** Problems with a request's terms, as a list (empty: well formed). `hrp` is the IceRoot prefix. */
export function checkRequestShape(r, hrp) {
  const p = [];
  if (!SIDES.has(r.side)) p.push("side");
  if (!isUint(r.rootAmount) || BigInt(r.rootAmount) === 0n) p.push("rootAmount");
  if (!isIceAddress(r.userIce, hrp)) p.push("userIce");
  if (!isEvmAddress(r.userEvm)) p.push("userEvm");
  if (!isEvmAddress(r.token)) p.push("token");
  if (!isEvmAddress(r.escrow)) p.push("escrow");
  if (!Number.isSafeInteger(r.evmChainId)) p.push("evmChainId");
  // sha256 of 32 zero bytes: its secret would read as "not revealed" on the escrow (secretOf == 0).
  if (!isHex32(r.hashLock) || r.hashLock === "66687aadf862bd776c8fc18b8e9f8e20089714856ee233b3902a591d0d5f2925") p.push("hashLock");
  if (!Number.isSafeInteger(r.expiresAt)) p.push("expiresAt");
  return p;
}

/** Problems with a quote's terms against the request it answers. */
export function checkQuoteAgainst(q, r, hrp) {
  const p = [];
  if (q.requestId !== r.id) p.push("requestId");
  for (const k of ["side", "rootAmount", "userIce", "hashLock"]) if (q[k] !== r[k]) p.push(k);
  for (const k of ["userEvm", "token", "escrow"]) if (!sameEvm(q[k], r[k])) p.push(k);
  if (q.evmChainId !== r.evmChainId) p.push("evmChainId");
  if (!isEvmAddress(q.resolverEvm)) p.push("resolverEvm");
  if (!isIceAddress(q.resolverIce, hrp)) p.push("resolverIce");
  if (q.resolverIce === r.userIce || sameEvm(q.resolverEvm, r.userEvm)) p.push("self");
  if (!isUint(q.tokenAmount) || BigInt(q.tokenAmount) === 0n) p.push("tokenAmount");
  if (!Number.isSafeInteger(q.validUntil)) p.push("validUntil");
  return p;
}

/** The order both locks follow: a request and the quote the user took, in one object. */
export function orderOf(request, quote) {
  return {
    id: request.id, side: request.side, rootAmount: request.rootAmount, tokenAmount: quote.tokenAmount,
    token: request.token, escrow: request.escrow, evmChainId: request.evmChainId, hashLock: request.hashLock,
    userIce: request.userIce, userEvm: request.userEvm, resolverIce: quote.resolverIce, resolverEvm: quote.resolverEvm,
  };
}

// ---------------------------------------------------------------- the checks before each lock

const fail = (reason) => ({ ok: false, reason });

/** Fail-closed finality: both heights are whole numbers and the lock's block is at or below the
 *  finalized height. Anything missing or malformed counts as not final. */
export const isFinalAt = (createdHeight, tip) =>
  Number.isSafeInteger(createdHeight) && createdHeight >= 0 && Number.isSafeInteger(tip?.finalizedHeight) && createdHeight <= tip.finalizedHeight;

/** The base height of a new IceRoot expiry: the lowest tip the relays report (see statusAgreed). */
const baseHeight = (tip) => tip.lowHeight ?? tip.height;
const ok = (extra = {}) => ({ ok: true, ...extra });

/**
 * SELL, step 2: the resolver's check of the user's ROOT lock before it locks tokens.
 * `lock` is the IceRoot lock as the node API shows it, `tip` the node status.
 */
export function resolverChecksUserIceLock({ order, lock, tip, timing = DEFAULT_TIMING, nowSeconds }) {
  if (!lock) return fail("the ROOT lock is not on chain");
  if (lock.kind !== "htlc") return fail("not a hash lock");
  if (lock.state !== "open") return fail(`the ROOT lock is ${lock.state}`);
  if (lock.assetId !== ROOT_ASSET_ID) return fail("not ROOT");
  if (lock.recipient !== order.resolverIce) return fail("the ROOT lock is not for this resolver");
  if (lock.sender !== order.userIce) return fail("the ROOT lock is not from the order's address");
  if (lock.amount !== BigInt(order.rootAmount)) return fail("wrong ROOT amount");
  if (strip0x(lock.hashLock) !== strip0x(order.hashLock)) return fail("wrong hash lock");
  if (!isFinalAt(lock.createdHeight, tip)) return fail("the ROOT lock is not final yet");
  // A relay's tip may be up to maxStaleSeconds old (accepted by the status check): count it as that
  // many blocks higher, so the safety window is never shorter than configured.
  const staleBlocks = Math.ceil((timing.maxStaleSeconds ?? 120) / timing.blockSeconds);
  const remaining = (lock.expiryHeight - tip.height - staleBlocks) * timing.blockSeconds;
  const needed = timing.evmShortSeconds + timing.safetySeconds;
  // Written so that a value that is not a number (NaN, undefined) fails instead of passing.
  if (!Number.isSafeInteger(lock.expiryHeight) || !(remaining >= needed)) return fail(`the ROOT lock expires too soon (${remaining}s left, ${needed}s needed)`);
  return ok({ evmExpiry: nowSeconds + timing.evmShortSeconds });
}

/**
 * SELL, step 3: the user's check of the resolver's token lock before revealing the secret.
 * `evmLock` is the escrow's getLock view; `confirmations` how deep its block is.
 */
export function userChecksResolverEvmLock({ order, evmLock, nowSeconds, confirmations, timing = DEFAULT_TIMING, minConfirmations = 2 }) {
  if (!evmLock || evmLock.state !== 1) return fail("the token lock is not open");
  if (!sameEvm(evmLock.recipient, order.userEvm)) return fail("the token lock is not for you");
  if (!sameEvm(evmLock.sender, order.resolverEvm)) return fail("the token lock is not from the resolver");
  if (!sameEvm(evmLock.token, order.token)) return fail("wrong token");
  if (strip0x(evmLock.hashLock) !== strip0x(order.hashLock)) return fail("wrong hash lock");
  if (BigInt(evmLock.amount) < BigInt(order.tokenAmount)) return fail("less than the quoted amount");
  if (!(confirmations >= minConfirmations)) return fail("waiting for confirmations");
  const left = Number(evmLock.expiry) - nowSeconds;
  if (!Number.isSafeInteger(Number(evmLock.expiry)) || !(left >= timing.revealMarginSeconds)) return fail("too little time left to claim safely: wait for the refund");
  return ok();
}

/**
 * BUY, step 2: the resolver's check of the user's token lock before it locks ROOT.
 */
export function resolverChecksUserEvmLock({ order, evmLock, nowSeconds, confirmations, timing = DEFAULT_TIMING, minConfirmations = 2, iceTip }) {
  if (!evmLock || evmLock.state !== 1) return fail("the token lock is not open");
  if (!sameEvm(evmLock.recipient, order.resolverEvm)) return fail("the token lock is not for this resolver");
  if (!sameEvm(evmLock.sender, order.userEvm)) return fail("the token lock is not from the order's address");
  if (!sameEvm(evmLock.token, order.token)) return fail("wrong token");
  if (strip0x(evmLock.hashLock) !== strip0x(order.hashLock)) return fail("wrong hash lock");
  if (BigInt(evmLock.amount) < BigInt(order.tokenAmount)) return fail("less than the quoted amount");
  if (!(confirmations >= minConfirmations)) return fail("waiting for confirmations");
  const left = Number(evmLock.expiry) - nowSeconds;
  const needed = Math.ceil(timing.iceShortBlocks * timing.blockSeconds * (timing.blockRateFactor ?? 1)) + timing.safetySeconds + (timing.stallSeconds ?? 0);
  if (!Number.isSafeInteger(Number(evmLock.expiry)) || !(left >= needed)) return fail(`the token lock expires too soon (${left}s left, ${needed}s needed)`);
  return ok({ iceExpiryHeight: baseHeight(iceTip) + timing.iceShortBlocks });
}

/**
 * BUY, step 3: the user's check of the resolver's ROOT lock before claiming it.
 */
export function userChecksResolverIceLock({ order, lock, tip, timing = DEFAULT_TIMING }) {
  if (!lock) return fail("the ROOT lock is not on chain");
  if (lock.kind !== "htlc" || lock.state !== "open") return fail("the ROOT lock is not open");
  if (lock.assetId !== ROOT_ASSET_ID) return fail("not ROOT");
  if (lock.recipient !== order.userIce) return fail("the ROOT lock is not for you");
  if (lock.sender !== order.resolverIce) return fail("the ROOT lock is not from the resolver");
  if (lock.amount !== BigInt(order.rootAmount)) return fail("wrong ROOT amount");
  if (strip0x(lock.hashLock) !== strip0x(order.hashLock)) return fail("wrong hash lock");
  if (!isFinalAt(lock.createdHeight, tip)) return fail("the ROOT lock is not final yet");
  // The claim must be in a block before the expiry height: count from the tip, not the finalized
  // height, so a finality lag never eats into the margin.
  const staleBlocks = Math.ceil((timing.maxStaleSeconds ?? 120) / timing.blockSeconds);
  if (!Number.isSafeInteger(lock.expiryHeight) || !(lock.expiryHeight - tip.height - staleBlocks >= timing.finalityMarginBlocks)) return fail("too little time left to claim safely: wait for the refund");
  return ok();
}

/** SELL, step 1: the expiry height of the user's ROOT lock, from the lowest tip the relays report. */
export function userIceExpiryHeight(tip, timing = DEFAULT_TIMING) {
  return baseHeight(tip) + timing.iceLongBlocks;
}

/** SELL, step 4 / BUY, step 2: the last height at which the resolver aims an IceRoot claim. */
export function iceClaimDeadline(lock, timing = DEFAULT_TIMING) {
  return lock.expiryHeight - timing.finalityMarginBlocks;
}
