// The user's side of a swap, the same code in the browser (web/app.mjs) and in Node (the end-to-end
// run). It makes the secret, asks the board for quotes, verifies them, makes the first lock with the
// user's own signer, and then follows both chains: it reveals the secret only after the other lock
// passes every check, and takes its own lock back if the swap does not complete.
//
// A swap is a plain JSON record (strings only), so the caller can store it and resume it after a
// reload or a restart. The secret is in the record: whoever stores it must keep it safe until the
// swap is over (the web app keeps it in this browser and offers a backup file).
import { sha256 } from "viem";
import { KIND, makeRequest, makeTake, marketTag, readAnnounce, readLocked, readQuote } from "../board/events.mjs";
import { newBoardKey } from "../board/nostr.mjs";
import { ESCROW_ABI, claimBlock, refundBlock, confirmationsOf, ensureAllowance, evmNow, isNative, lockBlock, lockIdOf, readEvmLock, revealedSecret } from "../evm.mjs";
import { readLockAgreed, readLockAny, statusAgreed, statusAny, submitAll } from "../iceroot/api.mjs";
import { DEFAULT_TIMING, ROOT_ASSET_ID, orderOf, sameEvm, strip0x, userChecksResolverEvmLock, userChecksResolverIceLock, userIceExpiryHeight, with0x } from "../protocol.mjs";

const nowS = () => Math.floor(Date.now() / 1000);
const randomHex = (n) => Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => b.toString(16).padStart(2, "0")).join("");
export const hashLockOf = (secretHex) => strip0x(sha256(with0x(secretHex)));

/**
 * One market's view of the board and the chains.
 * cfg: { ice: { genesisHash, hrp }, evm: { chainId, escrow, fromBlock, minConfirmations }, timing }
 * deps: { pool (RelayPool), evmPub (viem public client), ice (IceRootApi), risk (optional checker) }
 */
export function createMarket(cfg, { pool, evmPub, ice, iceAll = null, risk = null, log = () => {} }) {
  const market = { iceGenesis: cfg.ice.genesisHash, evmChainId: cfg.evm.chainId, escrow: cfg.evm.escrow };
  const hrp = cfg.ice.hrp;
  const timing = { ...DEFAULT_TIMING, ...(cfg.timing ?? {}) };
  // The safety margin must count the same staleness the status check accepts (cfg.ice.maxStaleSeconds).
  if (cfg.timing?.maxStaleSeconds == null) timing.maxStaleSeconds = cfg.ice?.maxStaleSeconds ?? 120;
  const announces = new Map(); // lower-case resolver EVM address -> verified announcement
  const listeners = new Set();
  const trusted = new Set((cfg.resolvers?.trusted ?? []).map((a) => a.toLowerCase()));

  const close = pool.subscribe([{ kinds: [KIND.ANNOUNCE], "#t": [marketTag(market)] }], async (ev) => {
    const a = await readAnnounce(ev, market, hrp).catch(() => null); // a malformed entry is ignored, never fatal
    if (!a) return;
    const key = a.evm.toLowerCase();
    const prev = announces.get(key);
    if (prev && prev.at > a.at) return;
    announces.set(key, a);
    for (const f of listeners) f();
  });

  /** The resolvers announced right now (expired announcements are dropped). */
  function resolvers() {
    const t = nowS();
    for (const [k, a] of announces) if (a.validUntil < t) announces.delete(k);
    // With a list of trusted resolvers and allowUnlisted false, only those are shown.
    return [...announces.values()].filter((a) => !trusted.size || cfg.resolvers?.allowUnlisted !== false || trusted.has(a.evm.toLowerCase()));
  }

  /** The best indicative price per whole ROOT for a side and token, from the registry. */
  function indicative(side, token, rootAmount = null) {
    let best = null;
    for (const a of resolvers()) {
      const m = a.markets.find((x) => sameEvm(x.token, token));
      const s = m?.[side];
      if (!s) continue;
      if (rootAmount != null && (BigInt(rootAmount) < BigInt(s.minRoot) || BigInt(rootAmount) > BigInt(s.maxRoot))) continue;
      const p = BigInt(s.pricePerRoot);
      if (!best || (side === "sell" ? p > best.price : p < best.price)) best = { price: p, resolver: a, range: s };
    }
    return best;
  }

  // iceAll: every IceRoot relay to read a lock from before the secret is revealed on IceRoot; they
  // must all agree, so one relay that lies cannot make the user reveal the secret to it.
  const all = iceAll?.length ? iceAll : [ice];
  // A network can require several independent IceRoot relays (mainnet: ice.minRelays 2): with fewer,
  // the swap never reveals a secret or acts on IceRoot state.
  const minRelays = cfg.ice.minRelays ?? 1;
  const enough = () => {
    if (all.length < minRelays) throw new Error(`this network needs at least ${minRelays} independent IceRoot relays in its configuration`);
  };
  return {
    market, hrp, timing, pool, evmPub, ice, iceAll: all, risk, log, announces, fromBlock: cfg.evm.fromBlock ?? 0, minConfirmations: cfg.evm.minConfirmations ?? 3,
    // A quote may be at most this far (basis points) worse than the price the same resolver announced.
    maxQuoteDeviationBps: cfg.maxQuoteDeviationBps ?? 100,
    requestPowBits: cfg.board?.requestPowBits,
    // IceRoot state as every relay sees it: no single relay decides the tip, finality or a lock.
    iceStatus: async () => (enough(), statusAgreed(all, { maxSpread: cfg.ice.maxTipSpread ?? 30 })),
    iceLock: async (id) => (enough(), readLockAgreed(all, id)),
    // Once the secret is out, claims and refunds need only one relay that answers (the chain guards them).
    iceLockAny: async (id) => (enough(), readLockAny(all, id)),
    iceStatusAny: async () => (enough(), statusAny(all)),
    // Mainnet requires a second, independent view of Ethereum (the wallet's own node) before a sale
    // reveals the secret: one RPC that lies must not be able to show a lock that does not exist.
    requireSecondView: cfg.evm.requireSecondView ?? false,
    resolvers, indicative, onChange: (f) => (listeners.add(f), () => listeners.delete(f)), close,
  };
}

// ---------------------------------------------------------------- 1. request and quotes

/**
 * Publishes a request and collects firm quotes for `waitMs`. Returns a new swap record with the
 * verified quotes, best first. Nothing is locked yet: an unanswered request costs nothing.
 */
export async function requestQuotes(m, { side, token, rootAmount, userIce, userEvm, waitMs = 12_000, limitTokenAmount = null }) {
  const secret = randomHex(32);
  const boardSecret = newBoardKey();
  const r = { side, rootAmount: String(rootAmount), userIce, userEvm, token, escrow: m.market.escrow, evmChainId: m.market.evmChainId, iceGenesis: m.market.iceGenesis, hashLock: hashLockOf(secret) };
  const ev = makeRequest(boardSecret, r, m.requestPowBits != null ? { pow: m.requestPowBits } : {});
  const request = { ...r, expiresAt: JSON.parse(ev.content).expiresAt, id: ev.id, pubkey: ev.pubkey };
  const quotes = [];
  const problems = [];
  // At most 20 problems are kept (they are saved with the swap); the rest are only counted.
  let more = 0;
  const note = (p) => (problems.length < 20 ? problems.push(String(p).slice(0, 200)) : more++);
  const allowed = new Map(m.resolvers().map((a) => [a.evm.toLowerCase(), a]));
  const close = m.pool.subscribe([{ kinds: [KIND.QUOTE], "#e": [ev.id] }], async (qe) => {
    const { quote, problem } = await readQuote(qe, request, allowed, m.hrp).catch((e) => ({ problem: e.message }));
    if (!quote) return note(problem);
    // A firm quote far worse than the price its own resolver announced (the estimate the user saw)
    // is dropped, and so is one outside the user's own limit.
    const a = allowed.get(String(quote.resolverEvm).toLowerCase());
    const s = a?.markets.find((x) => sameEvm(x.token, token))?.[side];
    const amt = BigInt(quote.tokenAmount);
    if (!s) return note(`resolver ${quote.resolverEvm}: quotes a side it does not announce`);
    {
      const ann = (BigInt(rootAmount) * BigInt(s.pricePerRoot)) / 10n ** 18n;
      const dev = BigInt(m.maxQuoteDeviationBps);
      if (side === "sell" ? amt * 10_000n < ann * (10_000n - dev) : amt * 10_000n > ann * (10_000n + dev)) return note(`resolver ${quote.resolverEvm}: quote far from its announced price`);
    }
    if (limitTokenAmount != null && (side === "sell" ? amt < BigInt(limitTokenAmount) : amt > BigInt(limitTokenAmount))) return note(`resolver ${quote.resolverEvm}: outside your limit`);
    quotes.push(quote);
  });
  await m.pool.publish(ev);
  await new Promise((res) => setTimeout(res, waitMs));
  close();
  if (more) problems.push(`and ${more} more answers that were not usable quotes`);
  // Best for the user: the most tokens when selling ROOT, the fewest when buying it.
  quotes.sort((a, b) => {
    const d = BigInt(a.tokenAmount) - BigInt(b.tokenAmount);
    return side === "sell" ? (d > 0n ? -1 : d < 0n ? 1 : 0) : d < 0n ? -1 : d > 0n ? 1 : 0;
  });
  // Screen the resolvers whose quotes came back: the user will receive or send tokens through them.
  const screened = [];
  for (const q of quotes) {
    if (!m.risk) {
      screened.push({ ...q, risk: null });
      continue;
    }
    const r2 = await m.risk.check(q.resolverEvm);
    if (r2.ok) screened.push({ ...q, risk: { ...r2, at: new Date().toISOString() } });
    else problems.push(`resolver ${q.resolverEvm}: ${r2.reason}`);
  }
  return {
    v: 1, id: request.id, side, createdAt: nowS(), state: screened.length ? "quoted" : "no_quote",
    secret, boardSecret, request, quotes: screened, problems, quote: null,
    userLock: null, resolverLock: null, claimTx: null, refundTx: null, notes: [],
  };
}

// ---------------------------------------------------------------- 2. the first lock

/**
 * Takes `quote` (one of rec.quotes) and makes the user's lock.
 * SELL: `iceSigner.lock(...)` locks ROOT on IceRoot. A manual signer (the desktop wallet) returns
 * null: the lock is then found on chain by its hash lock (see advance).
 * BUY: locks the token on the EVM chain with `evm` = { pub, wallet, account }.
 */
export async function takeQuote(m, rec, quote, { iceSigner = null, evm = null, persist = null } = {}) {
  if (rec.quote) throw new Error("this swap already took a quote");
  if (quote.validUntil < nowS()) throw new Error("the quote expired: ask again");
  // A first attempt may have gone out even if it ended in an error (a wallet or RPC failure after
  // broadcasting). The secret of this swap must never back two locks: look first, and if the first
  // lock exists, the swap continues with the quote that lock was made for.
  if (rec.attemptQuote) {
    // A purchase lock is sent with a nonce recorded first (below). Until that nonce is used up on
    // chain the earlier lock may still land, whatever the nodes show as pending: a wallet keeps its
    // own queue of signed transactions, gives the next one the next nonce and re-broadcasts what a
    // node dropped. Once it is used, the earlier lock is on chain (found below) or can never land.
    if (rec.side === "buy" && rec.lockNonce != null && evm) {
      const address = evm.account?.address ?? evm.account;
      const mined = await (evm.walletPub ?? evm.pub ?? m.evmPub).getTransactionCount({ address, blockTag: "latest" });
      if (mined <= rec.lockNonce) {
        throw new Error("an earlier lock with this secret may still be sent by your wallet (its nonce is not used yet): wait until it appears (this page finds it), or cancel it in the wallet, then try again");
      }
    }
    // The earlier attempt may also still be waiting in a mempool, where findOwnLock cannot see it
    // (a wallet or relay that broadcast and then reported an error). A second lock is sent only
    // once nothing from this account is pending: then a lock that was dropped and the new one
    // share one nonce, and at most one of them can land. Asked first, before the search, so a lock
    // mined in between is found by it.
    if (await lockMayBePending(m, rec, { iceSigner, evm })) {
      throw new Error("an earlier lock with this secret may still be pending: wait until it appears (this page finds it) or until the next block, then try again");
    }
    const prior = await findOwnLock(m, rec, orderOf(rec.request, rec.attemptQuote));
    if (prior) {
      rec.quote = rec.attemptQuote;
      await recordUserLock(m, rec, prior);
      return rec;
    }
  }
  const o = orderOf(rec.request, quote);
  rec.quote = quote;
  rec.attemptQuote = quote;
  if (rec.side === "sell") {
    const tip = await m.iceStatus();
    rec.iceExpiryHeight = userIceExpiryHeight(tip, m.timing);
    rec.state = "locking";
    if (!iceSigner) throw new Error("an IceRoot signer is needed to sell ROOT");
    await persist?.(rec); // the quote and the attempt are saved before any lock can leave
    const lockId = await iceSigner.lock({ recipient: o.resolverIce, amount: BigInt(o.rootAmount), hashLock: o.hashLock, expiryHeight: rec.iceExpiryHeight });
    if (lockId) await recordUserLock(m, rec, lockId);
  } else {
    if (!evm) throw new Error("an EVM wallet is needed to buy ROOT");
    rec.evmExpiry = (await evmNow(m.evmPub)) + m.timing.evmLongSeconds;
    rec.state = "locking";
    await persist?.(rec); // the quote and the attempt are saved before any lock can leave
    await ensureAllowance(evm, o.token, m.market.escrow, BigInt(o.tokenAmount));
    // The nonce is chosen here and saved before the wallet is asked (see the retry above).
    const address = evm.account?.address ?? evm.account;
    rec.lockNonce = await (evm.walletPub ?? evm.pub ?? m.evmPub).getTransactionCount({ address, blockTag: "pending" });
    await persist?.(rec);
    let hash;
    try {
      hash = await evm.wallet.writeContract({
        address: m.market.escrow, abi: ESCROW_ABI, functionName: "lock", account: evm.account, nonce: rec.lockNonce,
        args: [o.token, o.resolverEvm, BigInt(o.tokenAmount), with0x(o.hashLock), BigInt(rec.evmExpiry)],
        ...(isNative(o.token) ? { value: BigInt(o.tokenAmount) } : {}),
      });
    } catch (e) {
      // Refused in the wallet: nothing was signed, so nothing can land later.
      if (e?.code === 4001 || e?.name === "UserRejectedRequestError" || e?.cause?.code === 4001 || /rejected|denied/i.test(e?.shortMessage ?? e?.message ?? "")) {
        rec.lockNonce = null;
        await persist?.(rec);
      }
      throw e;
    }
    rec.userLockTx = hash;
    await persist?.(rec);
    const { lockId } = await lockIdOf(m.evmPub, hash);
    await recordUserLock(m, rec, strip0x(lockId));
  }
  return rec;
}

/** True if a transaction from the account that makes this swap's first lock may still be pending. */
async function lockMayBePending(m, rec, { iceSigner, evm }) {
  if (rec.side === "buy") {
    if (!evm) return false;
    const address = evm.account?.address ?? evm.account;
    const views = [...new Set([m.evmPub, evm.pub, evm.walletPub].filter(Boolean))];
    const counts = await Promise.all(views.map(async (v) => {
      const [pending, latest] = await Promise.all(["pending", "latest"].map((blockTag) => v.getTransactionCount({ address, blockTag })));
      return pending > latest;
    }));
    return counts.some(Boolean);
  }
  if (!iceSigner?.address || iceSigner.manual) return false;
  const reads = await Promise.allSettled((m.iceAll ?? [m.ice]).map((a) => a.account(iceSigner.address)));
  const ok = reads.filter((r) => r.status === "fulfilled").map((r) => r.value);
  // No relay answered: nothing can be known, so nothing is sent.
  if (!ok.length) return true;
  return ok.some((a) => a.nextNonce > a.nonce + 1n);
}

/** The user's own lock for this hash lock, if one was already made (see takeQuote). */
async function findOwnLock(m, rec, o) {
  if (rec.side === "buy") {
    const logs = await m.evmPub.getContractEvents({ address: m.market.escrow, abi: ESCROW_ABI, eventName: "Locked", args: { sender: o.userEvm }, fromBlock: BigInt(m.fromBlock ?? 0) });
    const hit = logs.find((x) => strip0x(x.args.hashLock) === o.hashLock);
    return hit ? strip0x(hit.args.lockId) : null;
  }
  const locks = await m.ice.incomingHashLocks(o.resolverIce);
  for (const l of locks) {
    if (l.sender !== o.userIce) continue;
    const full = await m.ice.lock(l.lock_id).catch(() => null);
    if (full && strip0x(full.hashLock) === o.hashLock) return l.lock_id;
  }
  return null;
}

async function recordUserLock(m, rec, lockId) {
  rec.userLock = strip0x(lockId);
  rec.state = "user_locked";
  rec.lockedAt = nowS();
  await m.pool.publish(makeTake(rec.boardSecret, { request: rec.request, quote: rec.quote, lockId: rec.userLock })).catch((e) => rec.notes.push(`take message: ${e.message}`));
}

/** SELL with a manual wallet: finds the user's ROOT lock on chain by its terms and hash lock. */
async function findUserIceLock(m, rec) {
  const o = orderOf(rec.request, rec.quote);
  const locks = await m.ice.incomingHashLocks(o.resolverIce);
  for (const l of locks) {
    if (l.sender !== o.userIce || BigInt(l.amount) !== BigInt(o.rootAmount)) continue;
    const full = await m.ice.lock(l.lock_id);
    if (full && full.assetId === ROOT_ASSET_ID && strip0x(full.hashLock) === o.hashLock) return l.lock_id;
  }
  return null;
}

// ---------------------------------------------------------------- 3. following both chains

/**
 * The resolver's lock for this swap. The resolver's LOCKED message only says where to look: a lock
 * is accepted only if it carries this swap's hash lock, from the resolver, for the user (and, on
 * Ethereum, the quoted token). The chains are searched when no message names a fitting lock.
 */
async function findResolverLock(m, rec) {
  const o = orderOf(rec.request, rec.quote);
  const fits = async (id) => {
    if (rec.side === "sell") {
      const l = await readEvmLock(m.evmPub, m.market.escrow, with0x(id)).catch(() => null);
      return !!l && l.state !== 0 && sameEvm(l.sender, o.resolverEvm) && sameEvm(l.recipient, o.userEvm) && sameEvm(l.token, o.token) && strip0x(l.hashLock) === o.hashLock;
    }
    const l = await m.ice.lock(id).catch(() => null);
    return !!l && l.kind === "htlc" && l.assetId === ROOT_ASSET_ID && l.sender === o.resolverIce && l.recipient === o.userIce && strip0x(l.hashLock) === o.hashLock;
  };
  const msgs = await m.pool.query([{ kinds: [KIND.LOCKED], "#e": [rec.id] }], { timeoutMs: 4000 });
  for (const ev of msgs) {
    const l = readLocked(ev, rec.request, rec.quote);
    if (l && (await fits(l.lockId))) return strip0x(l.lockId);
  }
  if (rec.side === "sell") {
    const logs = await m.evmPub.getContractEvents({ address: m.market.escrow, abi: ESCROW_ABI, eventName: "Locked", args: { recipient: o.userEvm, sender: o.resolverEvm }, fromBlock: BigInt(m.fromBlock ?? 0) });
    for (const x of logs) if (strip0x(x.args.hashLock) === o.hashLock && (await fits(strip0x(x.args.lockId)))) return strip0x(x.args.lockId);
    return null;
  }
  const locks = await m.ice.incomingHashLocks(o.userIce);
  for (const l of locks) {
    if (l.sender !== o.resolverIce) continue;
    if (await fits(l.lock_id)) return l.lock_id;
  }
  return null;
}

const CLAIM_RESEND_SECONDS = 120; // an Ethereum claim not in a block by then is replaced with a higher fee
const ICE_CLAIM_RESEND_SECONDS = 30; // an IceRoot claim is sent again this often until it lands
const MIN_PRIORITY_FEE = 10n ** 8n; // 0.1 gwei: a claim is never priced at a few wei

/**
 * Moves the swap forward as far as the chains allow, and says what is next. Safe to call again and
 * again (every step re-reads the chains). `act`: { evm, iceSigner } to claim or refund when due;
 * without it, advance only reports. Returns the record, with `state` and `next` (a sentence).
 *
 * The rules that keep the user safe:
 * - the user's own lock decides the refund, whatever the other lock looks like;
 * - "completed" means the user's own claim paid the user, read from the chain, never inferred
 *   from what the resolver did;
 * - once the secret has left the device (rec.secretOut), the claim is sent again until it lands
 *   or the lock can no longer be claimed;
 * - IceRoot state is what every configured relay reports (m.iceStatus, m.iceLock).
 */
export async function advance(m, rec, act = {}) {
  if (!rec.quote || ["completed", "refunded", "no_quote"].includes(rec.state)) return rec;
  const o = orderOf(rec.request, rec.quote);
  const minConfirmations = m.minConfirmations ?? 3;

  if (!rec.userLock) {
    if (rec.side === "sell") {
      const found = await findUserIceLock(m, rec);
      if (found) await recordUserLock(m, rec, found);
      else return say(rec, "locking", "Waiting for your ROOT lock to appear on IceRoot.");
    } else {
      // A purchase lock sent before a reload: found on chain by its hash lock.
      const found = await findOwnLock(m, rec, o).catch(() => null);
      if (found) await recordUserLock(m, rec, found);
      else return say(rec, "locking", "Waiting for your lock.");
    }
  }

  if (rec.side === "sell") return advanceSell(m, rec, act, o, minConfirmations);
  return advanceBuy(m, rec, act, o, minConfirmations);
}

async function advanceSell(m, rec, act, o, minConfirmations) {
  let mine, tip;
  rec.iceDegraded = false;
  try {
    [mine, tip] = await Promise.all([m.iceLock(rec.userLock), m.iceStatus()]);
  } catch (e) {
    // Relays that disagree or are down never stop what is already the user's: a claim once the
    // secret is out, or the refund of the user's own lock (the chain guards both). Anything else waits.
    try {
      [mine, tip] = await Promise.all([m.iceLockAny(rec.userLock), m.iceStatusAny()]);
    } catch {
      return say(rec, rec.state, `Not acting yet: ${e.message}.`);
    }
    rec.iceDegraded = true;
  }
  if (!mine) {
    // readLockAgreed returns null as soon as one relay answers 404: the user's own lock must still
    // come back. Any relay that shows it is enough for the refund (the chain judges it).
    const any = await m.iceLockAny(rec.userLock).catch(() => null);
    if (any) {
      [mine, tip] = [any, tip ?? (await m.iceStatusAny().catch(() => null))];
      rec.iceDegraded = true; // one relay's view: enough for a refund, never for a terminal state
    }
  }
  // The user's own lock claimed with this swap's secret: the secret is public, whatever the record
  // says (a restore from a backup made before a claim that did not land, the counterparty using it
  // later). Checked by the secret itself, which no relay can invent; from then on the claim is sent
  // while the token lock is open, without the reveal margin, which protects only a private secret.
  if (!rec.secretOut && mine?.state === "claimed" && /^(0x)?[0-9a-fA-F]{64}$/.test(String(mine.secret ?? "")) && hashLockOf(strip0x(mine.secret)) === strip0x(o.hashLock)) {
    rec.secretOut = true;
    rec.notes.push("your ROOT lock was claimed with this swap's secret: the secret is public, so the tokens are claimed while they can be");
  }
  if (rec.resolverLock && !rec.resolverLockChecked) rec.resolverLock = null; // records from before: look again
  if (!rec.resolverLock) {
    rec.resolverLock = await findResolverLock(m, rec).catch(() => null);
    rec.resolverLockChecked = !!rec.resolverLock;
  }
  const l = rec.resolverLock ? await readEvmLock(m.evmPub, m.market.escrow, with0x(rec.resolverLock)) : null;

  // Paid: the resolver's lock for the user is claimed (the escrow pays only its recipient).
  if (l?.state === 2) {
    rec.claimed = true;
    rec.secretOut = true;
    // "completed" is final (never looked at again), so the claim must be deep enough that a
    // reorganization cannot drop it; until then the swap stays "claimed" and is watched.
    const at = await claimBlock(m.evmPub, m.market.escrow, with0x(rec.resolverLock), BigInt(m.fromBlock ?? 0)).catch(() => null);
    const deep = at != null && (await confirmationsOf(m.evmPub, at)) > minConfirmations;
    if (mine?.state === "claimed" && !rec.iceDegraded && deep) return say(rec, "completed", "Done: you received the tokens and the resolver took the ROOT.");
    // Paid, and the resolver never took the ROOT before the user's lock expired: it comes back too.
    if (mine?.state === "open" && mine.expiryFinal) return refundStep(m, rec, mine, tip, act, "You received the tokens.");
    return say(rec, "claimed", "You received the tokens. The resolver now claims the ROOT with the revealed secret.");
  }
  // A terminal state is taken only from every relay's agreed read, never from the degraded one.
  if (mine?.state === "refunded") {
    if (rec.iceDegraded) return say(rec, rec.state, "One relay says your ROOT lock was refunded; waiting for every relay to agree.");
    return say(rec, "refunded", "Your ROOT came back to you.");
  }

  if (l?.state === 1 && rec.claimTx) {
    // A claim was sent: wait for it. If it was reverted or dropped, the secret may be public: claim again.
    const r = await m.evmPub.getTransactionReceipt({ hash: rec.claimTx }).catch(() => null);
    if (!r && nowS() - (rec.claimSentAt ?? 0) < CLAIM_RESEND_SECONDS) return say(rec, "claiming", "Claim sent. Waiting for Ethereum to include it.");
    if (!r || r.status !== "success") {
      rec.notes.push(`claim ${rec.claimTx} ${r ? "was reverted" : "is not in a block"}: sending it again`);
      rec.claimTx = null;
    }
  }
  // The lock is still open, so no claim of ours was mined: if the claim's nonce has been used by
  // another transaction (a cancel in the wallet, a replacement), the next claim needs a new one.
  if (l?.state === 1 && !rec.claimTx && rec.claimNonce != null && act.evm) {
    const view = act.evm.walletPub ?? act.evm.checkPub ?? m.evmPub;
    const used = await view.getTransactionCount({ address: act.evm.account.address ?? act.evm.account, blockTag: "latest" }).catch(() => null);
    if (used != null && used > rec.claimNonce) {
      rec.notes.push(`nonce ${rec.claimNonce} was used by another transaction: the claim gets a new one`);
      rec.claimNonce = null;
      rec.claimFees = null;
    }
  }
  if (l?.state === 1 && !rec.claimTx) {
    const now = await evmNow(m.evmPub);
    let ready;
    if (rec.secretOut) {
      // The secret has been sent once: claim again while the lock is still open and unexpired.
      ready = Number(l.expiry) - now > 60 ? { ok: true } : { ok: false, reason: "the token lock is about to expire" };
    } else {
      const block = await lockBlock(m.evmPub, m.market.escrow, with0x(rec.resolverLock), BigInt(m.fromBlock ?? 0));
      // minConfirmations is the reorganization depth tolerated: reveal one block deeper than that.
      ready = userChecksResolverEvmLock({ order: o, evmLock: l, nowSeconds: now, confirmations: (await confirmationsOf(m.evmPub, block)) - 1, timing: m.timing, minConfirmations });
    }
    if (ready.ok) {
      if (act.evm) {
        // No simulation: an eth_call of claim would hand the secret to the RPC node before anything
        // is safe, and a node that then answers "revert" (lying, or just rate-limited) would leave
        // the secret with it and the claim unsent. Every condition the contract checks is checked
        // here instead, from chain state that holds no secret: the lock is open, for the user, with
        // the hash of this secret and enough time left (userChecksResolverEvmLock above). With a
        // second view of the chain (the wallet's own node), the lock must look the same there too.
        const call = { address: m.market.escrow, abi: ESCROW_ABI, functionName: "claim", account: act.evm.account, args: [with0x(rec.resolverLock), with0x(rec.secret)], gas: 200_000n };
        // A claim that did not land is replaced, same nonce, with fees 25 % higher each time (and the
        // max fee at least twice the base fee), so a rise in gas prices cannot keep it out until expiry.
        // Fee data and the nonce are read from the configured RPC and the wallet's node, and the higher
        // of each is used: one node can neither price the claim out of every block nor give it the
        // nonce of another pending transaction. The nonce is read again once it is used up on chain.
        try {
          const views = [m.evmPub, act.evm.checkPub].filter(Boolean);
          const fees = await Promise.all(views.map((v) => v.estimateFeesPerGas().catch(() => ({}))));
          const bases = await Promise.all(views.map((v) => v.getBlock().then((b) => b.baseFeePerGas ?? 0n, () => 0n)));
          const big = (xs) => xs.filter((x) => typeof x === "bigint").reduce((a, b) => (a > b ? a : b), 0n);
          const bump = (x) => (x * 125n + 99n) / 100n + 1n; // at least 25 % and at least 1 wei more
          const base = big(bases);
          let tip = big(fees.map((f) => f.maxPriorityFeePerGas));
          if (tip < MIN_PRIORITY_FEE) tip = MIN_PRIORITY_FEE;
          let max = big(fees.map((f) => f.maxFeePerGas));
          if (rec.claimFees) {
            tip = [tip, bump(BigInt(rec.claimFees.tip))].reduce((a, b) => (a > b ? a : b));
            max = [max, bump(BigInt(rec.claimFees.max))].reduce((a, b) => (a > b ? a : b));
          }
          if (max < 2n * base + tip) max = 2n * base + tip;
          const me = act.evm.account.address ?? act.evm.account;
          // The nonce comes from ONE trusted node -- the wallet's own node, which will include the
          // transaction -- never from max(both): a higher value from any node is an unminable gap,
          // not a safer choice (unlike the fee, where higher is safe). The configured RPC is used
          // only when there is no wallet node. Re-read once the account has moved past it.
          // walletPub: the wallet's own provider. checkPub may be a pinned third-party endpoint (mainnet),
          // which does not see the wallet's other pending transactions.
          const nonceView = act.evm.walletPub ?? act.evm.checkPub ?? m.evmPub;
          const mined = await nonceView.getTransactionCount({ address: me, blockTag: "latest" }).catch(() => null);
          if (rec.claimNonce == null || (mined != null && rec.claimNonce < mined)) {
            rec.claimNonce = await nonceView.getTransactionCount({ address: me, blockTag: "pending" }).catch(() => null);
          }
          Object.assign(call, { maxFeePerGas: max, maxPriorityFeePerGas: tip }, rec.claimNonce != null ? { nonce: rec.claimNonce } : {});
          rec.claimFees = { tip: tip.toString(), max: max.toString() };
        } catch {
          /* a node without fee data: the wallet chooses */
        }
        if (hashLockOf(rec.secret) !== strip0x(l.hashLock)) return say(rec, "resolver_locked", "Not claiming: this secret does not open that lock. Your secret stays private.");
        if (m.requireSecondView && !act.evm.checkPub && !rec.secretOut) return say(rec, "resolver_locked", "Not claiming: this network needs a second view of Ethereum (your wallet's node) before the secret is revealed.");
        if (act.evm.checkPub) {
          const again = await readEvmLock(act.evm.checkPub, m.market.escrow, with0x(rec.resolverLock)).catch(() => null);
          const k = (x) => x && [x.state, x.sender, x.recipient, x.token, x.amount, x.hashLock, x.expiry].join("|").toLowerCase();
          if (k(again) !== k(l)) return say(rec, "resolver_locked", "Not claiming: your wallet's node sees this lock differently. Your secret stays private.");
        }
        // Saved as out before the wallet is asked, so a reload while the wallet is open never forgets
        // that the secret may be public. Every ask is counted and saved first: only when every ask so
        // far ended in a refusal in the wallet can the secret still be private.
        rec.secretOut = true;
        rec.claimSentAt = nowS();
        rec.claimAsks = (rec.claimAsks ?? 0) + 1;
        await act.persist?.(rec); // throws if the record cannot be saved: then nothing is sent
        let hash;
        try {
          hash = await act.evm.wallet.writeContract(call);
        } catch (e) {
          const refused = e?.code === 4001 || e?.name === "UserRejectedRequestError" || e?.cause?.code === 4001 || /rejected|denied/i.test(e?.shortMessage ?? e?.message ?? "");
          if (refused) rec.claimRefusals = (rec.claimRefusals ?? 0) + 1;
          if (refused && !rec.claimTx && !rec.claimed && !rec.secretSentBefore && rec.claimRefusals === rec.claimAsks) rec.secretOut = false;
          if (!refused) rec.claimNonce = null; // read the nonce again next time
          await act.persist?.(rec);
          return say(rec, "ready_to_claim", `The claim was not sent (${e.shortMessage ?? e.message}).`);
        }
        rec.secretSentBefore = true;
        rec.claimTx = hash;
        rec.claimHashes = [...(rec.claimHashes ?? []), hash];
        rec.state = "claiming";
        await act.persist?.(rec); // the claim is out: saved before the (long) wait for its receipt
        let replaced = null;
        const receipt = await m.evmPub.waitForTransactionReceipt({ hash, onReplaced: (x) => (replaced = x) });
        // A transaction that took the claim's nonce is a claim only if it was the same call repriced
        // (the wallet's "speed up"); a cancel or any other transaction paid nothing.
        if (receipt.status !== "success" || (replaced && replaced.reason !== "repriced") || (receipt.transactionHash.toLowerCase() !== hash.toLowerCase() && !replaced)) {
          rec.claimTx = null;
          rec.claimNonce = null;
          return say(rec, "ready_to_claim", "The claim did not go through. Claim again now: your secret is already public.");
        }
        if (replaced) rec.claimTx = receipt.transactionHash;
        rec.claimed = true;
        return say(rec, "claimed", "You received the tokens. The resolver now claims the ROOT with the revealed secret.");
      }
      return say(rec, "ready_to_claim", rec.secretOut ? "Your claim did not land. Claim again now: your secret is already public." : "The resolver locked the tokens for you and every check passed: claim them now.");
    }
    if (!/too little time|about to expire/.test(ready.reason)) return refundStep(m, rec, mine, tip, act, `Checking the resolver's lock: ${ready.reason}.`);
    return refundStep(m, rec, mine, tip, act, `Not claiming: ${ready.reason}.`);
  }
  return refundStep(m, rec, mine, tip, act, "Waiting for the resolver to lock the tokens for you.");
}

async function advanceBuy(m, rec, act, o, minConfirmations) {
  const mine = await readEvmLock(m.evmPub, m.market.escrow, with0x(rec.userLock));
  // The user's own token lock claimed: by its secret, which is then public on chain whatever the
  // record says (see advanceSell). Checked by the secret itself: a node cannot invent the preimage.
  if (!rec.secretOut && mine?.state === 2) {
    const s = await revealedSecret(m.evmPub, m.market.escrow, with0x(rec.userLock)).catch(() => null);
    if (s && hashLockOf(s) === strip0x(o.hashLock)) {
      rec.secretOut = true;
      rec.notes.push("your token lock was claimed with this swap's secret: the secret is public, so the ROOT is claimed while it can be");
    }
  }
  if (rec.resolverLock && !rec.resolverLockChecked) rec.resolverLock = null; // records from before: look again
  if (!rec.resolverLock) {
    rec.resolverLock = await findResolverLock(m, rec).catch(() => null);
    rec.resolverLockChecked = !!rec.resolverLock;
  }
  let l = null, tip = null, why = null;
  if (rec.resolverLock) {
    try {
      // Before the reveal every relay must agree; after it, any relay that answers is enough to
      // keep claiming (one relay down must never stop the user from taking the ROOT).
      [l, tip] = rec.secretOut
        ? await Promise.all([m.iceLockAny(rec.resolverLock), m.iceStatusAny()])
        : await Promise.all([m.iceLock(rec.resolverLock), m.iceStatus()]);
    } catch (e) {
      why = e.message;
    }
  }
  // Done only when the ROOT lock for the user is claimed, on every relay, in a final block. A
  // degraded read (any relay) may say "claimed": the claim is then sent again, never taken as done.
  // Once the user's own token lock has expired, its refund goes first whatever a relay says about the
  // ROOT lock (the same rule as the "open" branch below).
  const tokenExpired = mine?.state === 1 && (await evmNow(m.evmPub)) >= mine.expiry;
  if (l?.state === "claimed" && !tokenExpired) {
    const [agreed, all] = await Promise.all([m.iceLock(rec.resolverLock), m.iceStatus()]).catch(() => [null, null]);
    if (agreed?.state === "claimed") {
      rec.claimed = true;
      rec.secretOut = true;
      const final = Number.isSafeInteger(agreed.closedHeight) && Number.isSafeInteger(all?.finalizedHeight) && agreed.closedHeight <= all.finalizedHeight;
      if (final) return say(rec, "completed", "Done: you received the ROOT and the resolver took the tokens.");
      return say(rec, "claimed", "You claimed the ROOT. Waiting for IceRoot to make the claim final.");
    }
    const tokenExpired = mine?.state === 1 && (await evmNow(m.evmPub)) >= mine.expiry;
    if (!tokenExpired) {
      if (rec.secretOut && !l.expiryFinal && (!rec.claimTx || nowS() - (rec.claimSentAt ?? 0) >= ICE_CLAIM_RESEND_SECONDS)) return iceClaim(m, rec, act, "One relay says the ROOT is claimed, the others do not agree yet: claim again now (your secret is already public).");
      return say(rec, "claiming", "One relay says the ROOT is claimed; waiting for every relay to agree.");
    }
    // the token lock has expired unclaimed: its refund (below) goes first
  }
  if (l?.state === "open" && tip) {
    if (!rec.secretOut) {
      if (Number.isSafeInteger(l.createdHeight)) rec.resolverLockHeight = l.createdHeight; // shown as a countdown while IceRoot finalizes it
      const check = userChecksResolverIceLock({ order: o, lock: l, tip, timing: m.timing });
      // Said in words, and kept for the waiting step: a lock too close to its expiry is never to be
      // claimed, by this page or by hand.
      rec.claimBlocked = !check.ok && /too little time/.test(check.reason);
      if (check.ok) return iceClaim(m, rec, act, "The resolver locked the ROOT for you and every check passed: claim it now.");
      if (/not final yet/.test(check.reason)) why = "the resolver has locked your ROOT, and IceRoot is making that lock final (usually about 10 minutes); then you can claim";
      else if (rec.claimBlocked) why = "too little time is left on the resolver's ROOT lock to claim it safely. Do not claim it, here or in a wallet: your tokens come back to you after your own lock expires";
      else why = `Checking the resolver's lock: ${check.reason}`;
    } else if (!l.expiryFinal && !(mine?.state === 1 && (await evmNow(m.evmPub)) >= mine.expiry)) {
      // (Once the token lock has expired the resolver can no longer take it: the refund below goes
      // first, whatever a relay says about the ROOT lock.)
      // The secret is out: send the claim again (to every relay) until it lands, whatever happens
      // on the other chain, for as long as the chain still accepts it.
      if (rec.claimTx && nowS() - (rec.claimSentAt ?? 0) < ICE_CLAIM_RESEND_SECONDS) {
        return say(rec, "claiming", mine?.state === 2 ? "The resolver has taken your tokens and your ROOT claim is not in a block yet: it is being sent again." : "Claim sent. Waiting for IceRoot to include it.");
      }
      return iceClaim(m, rec, act, "Your ROOT claim did not land yet: claim again now (your secret is already public).");
    }
  }
  // The secret is out, the resolver has taken the tokens and the ROOT can no longer be claimed (the
  // lock is refunded, or its expiry is final): the swap failed for good. Said so, on every relay's
  // agreed read only, instead of a wait that never ends.
  if (rec.secretOut && mine?.state === 2 && rec.resolverLock && (l?.state === "refunded" || (l?.state === "open" && l.expiryFinal))) {
    const agreed = await m.iceLock(rec.resolverLock).catch(() => null);
    if (agreed && (agreed.state === "refunded" || (agreed.state === "open" && agreed.expiryFinal))) {
      return say(rec, "failed", "Your ROOT claim did not land before the resolver's lock expired, and the resolver has taken your tokens with the revealed secret. This swap cannot complete: nothing more can be claimed or refunded.");
    }
  }
  // Nothing to claim: the user's own lock comes back after its expiry.
  if (mine?.state === 3) {
    // final only deeper than the tolerated reorganization depth: until then the refund is watched
    const at = await refundBlock(m.evmPub, m.market.escrow, with0x(rec.userLock), BigInt(m.fromBlock ?? 0)).catch(() => null);
    if (at != null && (await confirmationsOf(m.evmPub, at)) > minConfirmations) return say(rec, "refunded", "Your tokens came back to you.");
    return say(rec, "refunding", "Your tokens are coming back: waiting for the refund to be deep enough.");
  }
  if (mine?.state === 1 && (await evmNow(m.evmPub)) >= mine.expiry) {
    if (act.evm && (!rec.refundTx || nowS() - (rec.refundSentAt ?? 0) > CLAIM_RESEND_SECONDS)) {
      const hash = await act.evm.wallet.writeContract({ address: m.market.escrow, abi: ESCROW_ABI, functionName: "refund", account: act.evm.account, args: [with0x(rec.userLock)] });
      rec.refundTx = hash;
      rec.refundSentAt = nowS();
      const r = await m.evmPub.waitForTransactionReceipt({ hash });
      if (r.status !== "success") return say(rec, "refund_due", "The refund was reverted: try again.");
      return say(rec, "refunded", "Your tokens came back to you.");
    }
    if (rec.refundTx) return say(rec, "refunding", "Refund sent. Waiting for Ethereum to include it.");
    return say(rec, "refund_due", "The swap did not complete: take your tokens back.");
  }
  if (why) return say(rec, "resolver_locked", `Not claiming yet: ${why}.`);
  return say(rec, rec.resolverLock ? "resolver_locked" : "user_locked", rec.resolverLock ? "Checking the resolver's ROOT lock." : `Waiting for the resolver to lock the ROOT for you. If it does not, your tokens come back after ${new Date((mine?.expiry ?? 0) * 1000).toLocaleString()}.`);
}

async function iceClaim(m, rec, act, readyText) {
  if (!act.iceSigner?.claim) return say(rec, "ready_to_claim", readyText);
  rec.claimSentAt = nowS();
  // Saved as out before the signer submits anything (a reload during the submission must not
  // forget it); only a signer that says nothing left this device puts it back.
  const wasOut = !!rec.secretOut;
  rec.secretOut = true;
  await act.persist?.(rec);
  try {
    rec.claimTx = await act.iceSigner.claim({ lockId: rec.resolverLock, secret: rec.secret });
  } catch (e) {
    rec.claimTx = null;
    if (e.secretNotSent && !wasOut) rec.secretOut = false;
    await act.persist?.(rec);
    return say(rec, "ready_to_claim", `The claim was not sent (${e.message}). Claim again now.`);
  }
  await act.persist?.(rec);
  return say(rec, "claiming", "Claim sent. Waiting for IceRoot to include it.");
}

async function refundStep(m, rec, mine, tip, act, otherwise) {
  // SELL: the user's ROOT lock comes back once its expiry height is final. Every relay is asked
  // whether one shows the expiry final (a relay that says "not yet" or "not found" must not hold the
  // refund back; the chain refuses an early refund).
  if ((!mine || (mine.state === "open" && !mine.expiryFinal)) && rec.userLock) {
    const reads = await Promise.allSettled(m.iceAll.map((a) => a.lock(rec.userLock)));
    const fin = reads.find((r) => r.status === "fulfilled" && r.value?.state === "open" && r.value.expiryFinal);
    if (fin) mine = fin.value;
  }
  if (mine?.state === "open" && mine.expiryFinal) {
    if (act.iceSigner?.refund && (!rec.refundTx || nowS() - (rec.refundSentAt ?? 0) > 120)) {
      rec.refundTx = await act.iceSigner.refund({ lockId: rec.userLock });
      rec.refundSentAt = nowS();
      return say(rec, "refunding", "Refund sent. Waiting for IceRoot to include it.");
    }
    if (rec.refundTx) return say(rec, "refunding", "Refund sent. Waiting for IceRoot to include it.");
    return say(rec, "refund_due", "The swap did not complete: take your ROOT back. Never reveal your secret now.");
  }
  if (mine?.state === "open" && tip) {
    const left = mine.expiryHeight - tip.height;
    return say(rec, rec.resolverLock ? "resolver_locked" : "user_locked", `${otherwise} If nothing happens, your ROOT comes back after block ${mine.expiryHeight} (about ${Math.max(0, Math.round((left * m.timing.blockSeconds) / 60))} min).`);
  }
  return say(rec, rec.state, otherwise);
}

function say(rec, state, next) {
  rec.state = state;
  rec.next = next;
  rec.updatedAt = nowS();
  return rec;
}

// ---------------------------------------------------------------- signers for IceRoot

/** Signs and submits with a key held by the IceRoot core (the in-browser test key, or a Node key). */
export function keySigner({ core, chain, key, ice, iceAll = null }) {
  const all = iceAll?.length ? iceAll : [ice];
  // A claim or a refund is signed once per relay context (each relay's own nonce and fee schedule)
  // and every copy goes to every relay: one relay that lies about the nonce or the fee then costs a
  // refused copy, never the claim (IceRoot takes only nonce = current + 1; a lock closes once). A
  // lock is signed once, from a nonce every answering relay agrees on.
  async function contexts(single) {
    const rs = await Promise.allSettled(all.map(async (a) => ({ acc: await a.account(key.address), ctx: await a.buildContext() })));
    const ok = rs.filter((r) => r.status === "fulfilled").map((r) => r.value);
    if (!ok.length) throw rs[0].reason;
    if (single) {
      if (new Set(ok.map((x) => String(x.acc.nextNonce))).size > 1) throw new Error("the IceRoot relays disagree about this account's nonce");
      return [ok[0]];
    }
    const seen = new Set();
    return ok.filter(({ acc, ctx }) => {
      const k = `${acc.nextNonce}|${JSON.stringify(ctx)}`;
      return !seen.has(k) && seen.add(k);
    });
  }
  async function send(build, { checkFee = false, single = false } = {}) {
    let acc, signed, copies;
    try {
      const cs = await contexts(single);
      copies = cs.map((x) => ({ acc: x.acc, signed: build(x.acc.nextNonce, x.ctx) }));
      ({ acc, signed } = copies[0]);
    } catch (e) {
      throw Object.assign(e, { secretNotSent: true }); // nothing was submitted
    }
    // A claim carries the secret: never hand it to a relay that will refuse it for the fee.
    if (checkFee && signed.fee != null && (acc.rootBalance ?? 0n) < BigInt(signed.fee)) {
      throw Object.assign(new Error(`this IceRoot address needs ${signed.fee} ROOT units for the claim fee: fund it first`), { secretNotSent: true });
    }
    const rs = await Promise.allSettled(copies.map((x) => submitAll(all, x.signed.bytes)));
    if (rs.every((r) => r.status === "rejected")) {
      const e = rs[0].reason;
      e.secretSent = true; // the bytes reached at least one relay before it refused them
      throw e;
    }
    return signed;
  }
  return {
    address: key.address,
    manual: false,
    lock: async ({ recipient, amount, hashLock, expiryHeight }) => (await send((n, ctx) => core.htlcLock(chain, key, n, ctx, { recipient, amount, hashLock, expiryHeight }), { single: true })).lockId,
    claim: async ({ lockId, secret }) => (await send((n, ctx) => core.htlcClaim(chain, key, n, ctx, { lockId, secret }), { checkFee: true })).id,
    refund: async ({ lockId }) => (await send((n, ctx) => core.htlcRefund(chain, key, n, ctx, { lockId }))).id,
    // A plain transfer, signed once from a nonce every relay agrees on (two copies with different
    // nonces could both land and pay twice).
    // Never while another transaction of this key is pending: nextNonce counts the mempool, so a
    // second transfer (a double click, a retry after an unclear answer) would take the next nonce
    // and both would land.
    transfer: async ({ to, amount }) => {
      const rs = await Promise.allSettled(all.map((a) => a.account(key.address)));
      if (rs.some((r) => r.status === "fulfilled" && r.value.nextNonce > r.value.nonce + 1n)) {
        throw new Error("a transaction from this key is still pending: wait until it is in a block, check the balance, then send again if needed");
      }
      return (await send((n, ctx) => core.transfer(chain, key, n, ctx, [{ address: to, amount }]), { single: true })).id;
    },
    /** The fee a transfer would pay now, in ROOT base units (null when the core does not say). */
    transferFee: async ({ to, amount }) => {
      const [{ acc, ctx }] = await contexts(true);
      const f = core.transfer(chain, key, acc.nextNonce, ctx, [{ address: to, amount }]).fee;
      return f == null ? null : BigInt(f);
    },
  };
}

/** The IceRoot desktop wallet: the user makes the lock, claim or refund there; nothing is signed here. */
export function manualSigner(address) {
  return { address, manual: true, lock: async () => null, claim: null, refund: null };
}

/** Whether a record still needs the secret kept secret (true until the user has claimed). */
export const secretStillPrivate = (rec) => !rec.claimed && !rec.secretOut && !["completed", "claimed"].includes(rec.state);
