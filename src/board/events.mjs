// The board's messages: five event kinds on the relays, each a signed Nostr event with a JSON body.
//
//   ANNOUNCE  a resolver's entry in the public registry: its EVM and IceRoot addresses, the board key
//             it speaks with (bound to its EVM key by an EIP-191 signature), and indicative prices.
//             Addressable: a newer announcement replaces the older one.
//   REQUEST   a user asks for a swap: side, ROOT amount, its two addresses, the hash lock of a secret
//             only it holds. The request's event id is the swap's id.
//   QUOTE     a resolver's firm answer to one request: every term of both locks, signed with its EVM
//             key. The user locks first only against a quote it verified.
//   TAKE      the user took a quote and made the first lock: the lock id.
//   LOCKED    the resolver made the second lock: the lock id.
//
// The board carries messages only. It never decides anything about money: every party checks the
// chains itself before it moves funds (src/protocol.mjs), and a missing or false message can at
// worst delay a swap, after which every lock goes back to its owner.
import { verifyMessage } from "viem";
import { signEvent, tagValue, verifyEvent } from "./nostr.mjs";
import {
  announceMessage, checkQuoteAgainst, checkRequestShape, isEvmAddress, isHex32, isIceAddress, isUintText, quoteMessage, sameEvm,
} from "../protocol.mjs";

export const KIND = Object.freeze({ ANNOUNCE: 38171, REQUEST: 8171, QUOTE: 8172, TAKE: 8173, LOCKED: 8174 });
export const BOARD_KINDS = new Set(Object.values(KIND));
export const TOPIC = "tidelock";
const MAX_CONTENT = 8 * 1024;
const nowS = () => Math.floor(Date.now() / 1000);

/** The tag that names one market: an IceRoot network, an EVM chain, one escrow. */
export function marketTag({ iceGenesis, evmChainId, escrow }) {
  return `${TOPIC}:${iceGenesis.slice(0, 16)}:${evmChainId}:${escrow.toLowerCase()}`;
}

function body(e, kind) {
  if (!verifyEvent(e) || e.kind !== kind || e.content.length > MAX_CONTENT) return null;
  try {
    const b = JSON.parse(e.content);
    return b && typeof b === "object" && b.v === 1 ? b : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- ANNOUNCE (the registry)

/**
 * A resolver's announcement. `signEvm(text)` signs with the resolver's EVM key (EIP-191).
 * `markets`: one entry per token: { token, symbol, decimals, sell: {pricePerRoot,minRoot,maxRoot}|null, buy: … }.
 */
export async function makeAnnounce({ boardSecret, boardKey, signEvm, evm, ice, market, markets, name = "", ttlSeconds = 600 }) {
  const a = { evm, ice, boardKey, evmChainId: market.evmChainId, escrow: market.escrow, iceGenesis: market.iceGenesis, validUntil: nowS() + ttlSeconds };
  const sig = await signEvm(announceMessage(a));
  const content = JSON.stringify({ v: 1, ...a, sig, name: String(name).slice(0, 60), markets });
  return signEvent(boardSecret, {
    kind: KIND.ANNOUNCE,
    tags: [["d", `${market.evmChainId}:${evm.toLowerCase()}`], ["t", TOPIC], ["t", marketTag(market)], ["expiration", String(a.validUntil)]],
    content,
  });
}

/** A verified announcement for `market`, or null. Checks the board signature and the EVM binding.
 *  Never throws: anything malformed is null. */
export async function readAnnounce(e, market, hrp) {
  try {
    return await readAnnounceInner(e, market, hrp);
  } catch {
    return null;
  }
}

// Control and bidirectional-override characters, which could make one resolver's name look like
// another's line in a list.
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;

async function readAnnounceInner(e, market, hrp) {
  const b = body(e, KIND.ANNOUNCE);
  if (!b) return null;
  if (b.boardKey !== e.pubkey) return null;
  if (!isEvmAddress(b.evm) || !isIceAddress(b.ice, hrp)) return null;
  if (b.evmChainId !== market.evmChainId || !sameEvm(b.escrow, market.escrow) || b.iceGenesis !== market.iceGenesis) return null;
  if (!Number.isSafeInteger(b.validUntil) || b.validUntil < nowS()) return null;
  if (!Array.isArray(b.markets) || b.markets.length > 8) return null;
  if (b.name != null && typeof b.name !== "string") return null;
  for (const m of b.markets) {
    if (!m || typeof m !== "object" || !isEvmAddress(m.token) || !Number.isSafeInteger(m.decimals)) return null;
    for (const side of ["sell", "buy"]) {
      const s = m[side];
      if (s == null) continue;
      if (typeof s !== "object") return null;
      if (![s.pricePerRoot, s.minRoot, s.maxRoot].every(isUintText) || BigInt(s.minRoot) > BigInt(s.maxRoot) || BigInt(s.pricePerRoot) === 0n) return null;
    }
  }
  const ok = await verifyMessage({ address: b.evm, message: announceMessage(b), signature: b.sig }).catch(() => false);
  if (!ok) return null;
  // A name is letters, digits, spaces and a few marks only: nothing that can imitate an address,
  // a separator or a badge in a list.
  const name = String(b.name ?? "").normalize("NFKC").replace(CONTROL, "").replace(/[^\p{L}\p{N} _.\-]/gu, "").replace(/0x[0-9a-f]+/gi, "").trim().slice(0, 32);
  return { ...b, name, eventId: e.id, at: e.created_at };
}

// ---------------------------------------------------------------- REQUEST

export function makeRequest(boardSecret, r, { ttlSeconds = 15 * 60, pow = REQUEST_POW_BITS } = {}) {
  const expiresAt = nowS() + ttlSeconds;
  const content = JSON.stringify({
    v: 1, side: r.side, rootAmount: r.rootAmount, userIce: r.userIce, userEvm: r.userEvm, token: r.token, escrow: r.escrow,
    evmChainId: r.evmChainId, iceGenesis: r.iceGenesis, hashLock: r.hashLock, expiresAt,
  });
  return signEvent(boardSecret, {
    kind: KIND.REQUEST,
    tags: [["t", TOPIC], ["t", marketTag(r)], ["expiration", String(expiresAt)]],
    content,
  }, { pow });
}

/** The proof of work a request carries by default (leading zero bits of its id): a fraction of a
 *  second for one user, a real cost for thousands of fake ones. */
export const REQUEST_POW_BITS = 14;

/** A request for `market` with well-formed terms, or null. `id` is the event id. */
export function readRequest(e, market, hrp) {
  const b = body(e, KIND.REQUEST);
  if (!b) return null;
  if (b.evmChainId !== market.evmChainId || !sameEvm(b.escrow, market.escrow) || b.iceGenesis !== market.iceGenesis) return null;
  if (checkRequestShape(b, hrp).length) return null;
  if (b.expiresAt < nowS()) return null;
  return { ...b, id: e.id, pubkey: e.pubkey, at: e.created_at };
}

// ---------------------------------------------------------------- QUOTE

export async function makeQuote({ boardSecret, signEvm, request, resolverEvm, resolverIce, tokenAmount, ttlSeconds = 180 }) {
  const q = {
    requestId: request.id, side: request.side, resolverEvm, resolverIce, userEvm: request.userEvm, userIce: request.userIce,
    evmChainId: request.evmChainId, escrow: request.escrow, token: request.token, rootAmount: request.rootAmount,
    tokenAmount: String(tokenAmount), hashLock: request.hashLock, validUntil: nowS() + ttlSeconds,
  };
  const sig = await signEvm(quoteMessage(q));
  return signEvent(boardSecret, {
    kind: KIND.QUOTE,
    tags: [["t", TOPIC], ["e", request.id], ["p", request.pubkey], ["expiration", String(q.validUntil)]],
    content: JSON.stringify({ v: 1, ...q, sig }),
  });
}

/**
 * A quote that answers `request` with matching terms, still valid, signed by the EVM key of its
 * resolver, and published with the board key that resolver announced. `announces` maps a lower-case
 * EVM address to its verified announcement. Returns { quote, problem } with quote null on failure.
 */
export async function readQuote(e, request, announces, hrp) {
  const b = body(e, KIND.QUOTE);
  if (!b) return { quote: null, problem: "not a quote" };
  const problems = checkQuoteAgainst(b, request, hrp);
  if (problems.length) return { quote: null, problem: `terms: ${problems.join(", ")}` };
  if (b.validUntil < nowS()) return { quote: null, problem: "expired" };
  const a = announces.get(b.resolverEvm.toLowerCase());
  if (!a) return { quote: null, problem: "resolver not in the registry" };
  if (a.boardKey !== e.pubkey) return { quote: null, problem: "not published by the resolver's board key" };
  if (a.ice !== b.resolverIce) return { quote: null, problem: "IceRoot address differs from the registry" };
  const ok = await verifyMessage({ address: b.resolverEvm, message: quoteMessage(b), signature: b.sig }).catch(() => false);
  if (!ok) return { quote: null, problem: "bad signature" };
  return { quote: { ...b, id: e.id, pubkey: e.pubkey }, problem: null };
}

// ---------------------------------------------------------------- TAKE and LOCKED

export function makeTake(boardSecret, { request, quote, lockId }) {
  return signEvent(boardSecret, {
    kind: KIND.TAKE,
    tags: [["t", TOPIC], ["e", request.id], ["e", quote.id], ["p", quote.pubkey]],
    content: JSON.stringify({ v: 1, requestId: request.id, quoteId: quote.id, lockId }),
  });
}

/** A take of `quote` by the author of `request`, or null. */
export function readTake(e, request, quote) {
  const b = body(e, KIND.TAKE);
  if (!b || e.pubkey !== request.pubkey) return null;
  if (b.requestId !== request.id || b.quoteId !== quote.id) return null;
  const id = String(b.lockId ?? "").replace(/^0x/, "").toLowerCase();
  if (!isHex32(id)) return null;
  return { ...b, lockId: id };
}

export function makeLocked(boardSecret, { request, quote, lockId }) {
  return signEvent(boardSecret, {
    kind: KIND.LOCKED,
    tags: [["t", TOPIC], ["e", request.id], ["p", request.pubkey]],
    content: JSON.stringify({ v: 1, requestId: request.id, quoteId: quote.id, lockId }),
  });
}

/** The resolver's LOCKED message for `quote`, or null. */
export function readLocked(e, request, quote) {
  const b = body(e, KIND.LOCKED);
  if (!b || e.pubkey !== quote.pubkey) return null;
  if (b.requestId !== request.id || b.quoteId !== quote.id) return null;
  const id = String(b.lockId ?? "").replace(/^0x/, "").toLowerCase();
  if (!isHex32(id)) return null;
  return { ...b, lockId: id };
}

export { tagValue };
