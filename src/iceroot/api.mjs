// A small client of the IceRoot node API (POST JSON under /api). It reads what a swap needs: the
// tip and finalized height, an account's nonce and balance, a hash lock, and it submits signed
// transactions. Answers are inputs to decisions about money: a resolver must point this at a relay
// it runs itself, or at several relays it trusts (see readLockAgreed).

export class NodeApiError extends Error {
  constructor(route, status, body) {
    const e = body?.error ?? body ?? {};
    super(`${route}: ${e.message ?? `HTTP ${status}`}${e.details?.refusal ? ` (${e.details.refusal})` : ""}`);
    this.route = route;
    this.status = status;
    this.code = e.message ?? e.code;
    this.refusal = e.details?.refusal;
    this.body = body;
  }
}

const isSafe = (n) => Number.isSafeInteger(n) && n >= 0;
const HEX32 = /^[0-9a-f]{64}$/;

export class IceRootApi {
  #url;
  #network;
  #timeoutMs;
  #expect;
  #statusCache = null;
  #statusInflight = null;
  // A relay that answered rate_limited: every request to it waits until this time, instead of
  // each caller retrying on its own (which keeps the client over the limit for good).
  #coolUntil = 0;
  #lockCache = new Map();

  /**
   * @param url the relay's API base, such as https://api-testnet.iceroot.com/api
   * @param expect what every status must show: { chainId, genesisHash, maxStaleSeconds, epoch,
   *        blockSeconds }. A relay on another chain, one that is not synced, one whose tip is older
   *        than maxStaleSeconds (default 120), or one whose tip is higher than the slots since the
   *        network's epoch allow, is refused instead of being believed.
   */
  constructor(url, { timeoutMs = 6_000, expect = {} } = {}) {
    this.#url = url.replace(/\/+$/, "");
    this.#timeoutMs = timeoutMs;
    this.#expect = expect;
  }

  get url() {
    return this.#url;
  }

  async #post(route, body) {
    // A relay that limits its clients answers rate_limited: the whole client backs off once (no
    // per-call retries), and callers that need an answer now use another relay.
    if (Date.now() < this.#coolUntil) throw Object.assign(new Error(`${this.#url}: cooling down after rate_limited`), { status: 429, code: "rate_limited" });
    try {
      return await this.#postOnce(route, body);
    } catch (e) {
      if (e.status === 429 || e.code === "rate_limited") this.#coolUntil = Date.now() + Math.min(60_000, Math.max(5_000, (this.#coolUntil ? 2 : 1) * 5_000));
      throw e;
    }
  }

  async #postOnce(route, body) {
    const res = await fetch(`${this.#url}${route}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(this.#timeoutMs),
    });
    const text = await res.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      throw new NodeApiError(route, res.status, { message: `not JSON: ${text.slice(0, 120)}` });
    }
    if (!res.ok && !(route === "/transaction/submit" && res.status === 422)) throw new NodeApiError(route, res.status, json);
    return json;
  }

  async network() {
    if (!this.#network) {
      const out = await this.#post("/network/list", {});
      this.#network = out.network_identifiers[0];
    }
    return this.#network;
  }

  async #call(route, fields = {}) {
    return this.#post(route, { network_identifier: await this.network(), ...fields });
  }

  /**
   * The tip, its time and the finalized height, checked: whole numbers, finalized at most the tip,
   * synced, on the expected chain, and recent. Throws otherwise: a decision about money never rests
   * on a status that does not make sense.
   */
  async status() {
    // One answer is reused for a few seconds: every check in one step reads the same status, and
    // public relays limit how often a client may ask (300 requests a minute on the test network).
    const t = Date.now();
    if (this.#statusCache && t - this.#statusCache.at < (this.#expect.cacheMs ?? 3000)) return this.#statusCache.value;
    // Callers at the same moment share one request.
    this.#statusInflight ??= this.#statusFresh().finally(() => (this.#statusInflight = null));
    const value = await this.#statusInflight;
    this.#statusCache = { at: t, value };
    return value;
  }

  async #statusFresh() {
    const s = await this.#call("/network/status");
    let finalized = s.metadata?.finalized_height;
    if (finalized === undefined) {
      try {
        finalized = (await this.#call("/finality/status")).finalized_height;
      } catch {
        finalized = null;
      }
    }
    const out = {
      height: s.current_block_identifier?.index,
      timestampMs: s.current_block_timestamp,
      finalizedHeight: finalized ?? null,
      chainId: s.metadata?.chain_id,
      synced: s.sync_status?.synced !== false,
      genesisHash: s.genesis_block_identifier?.hash,
    };
    const e = this.#expect;
    const bad = (why) => {
      throw new Error(`${this.#url}: unusable status (${why})`);
    };
    if (!isSafe(out.height)) bad("tip height");
    if (out.finalizedHeight !== null && (!isSafe(out.finalizedHeight) || out.finalizedHeight > out.height)) bad("finalized height");
    if (!out.synced) bad("not synced");
    if (e.chainId != null && out.chainId != null && Number(out.chainId) !== Number(e.chainId)) bad(`chain ${out.chainId}`);
    if (e.genesisHash && out.genesisHash && String(out.genesisHash).replace(/^0x/, "").toLowerCase() !== e.genesisHash.toLowerCase()) bad("another genesis");
    if (typeof out.timestampMs === "number" && Date.now() - out.timestampMs > (e.maxStaleSeconds ?? 120) * 1000) bad("its tip is stale");
    // At most one block per slot since the network's epoch: a tip above that is invented. (A tip
    // set too high would make every expiry counted from it later than it should be.)
    if (e.epoch && e.blockSeconds) {
      const slots = Math.floor((Date.now() - Date.parse(e.epoch)) / 1000 / e.blockSeconds);
      if (Number.isFinite(slots) && out.height > slots + (e.slotSlack ?? 60)) bad("its tip is ahead of the clock");
    }
    return out;
  }

  /** The two answers a transaction is built against, as raw text for the core. */
  async buildContext() {
    const [configuration, networkFees] = await Promise.all([this.#call("/network/configuration"), this.#call("/network/fees")]);
    return { configuration, networkFees };
  }

  async account(address) {
    const a = await this.#call("/account/details", { account_identifier: { address } });
    const root = (a.balances ?? []).find((b) => b.currency?.symbol === "ROOT" || !b.currency?.metadata?.asset_id || /^0+$/.test(b.currency?.metadata?.asset_id ?? ""));
    return {
      exists: a.exists,
      nonce: BigInt(a.nonce ?? "0"),
      nextNonce: BigInt(a.mempool_nonce ?? a.nonce ?? "0") + 1n,
      rootBalance: root ? BigInt(root.value) : null,
      raw: a,
    };
  }

  async balance(address) {
    const b = await this.#call("/account/balance", { account_identifier: { address } });
    const root = b.balances.find((x) => x.currency.symbol === "ROOT");
    return root ? BigInt(root.value) : 0n;
  }

  /** A hash lock or time lock by id, or null when the node has never seen it. */
  async lock(lockId) {
    // Reused for a second or two, like the status: several checks in one step read the same lock.
    const hit = this.#lockCache.get(lockId);
    if (hit && Date.now() - hit.at < (this.#expect.lockCacheMs ?? 1500)) return hit.value;
    const value = await this.#lockFresh(lockId);
    this.#lockCache.set(lockId, { at: Date.now(), value });
    if (this.#lockCache.size > 500) this.#lockCache.delete(this.#lockCache.keys().next().value);
    return value;
  }

  async #lockFresh(lockId) {
    try {
      const out = await this.#call("/lock", { lock_id: lockId });
      return normalizeLock(out.lock, out.block_identifier?.index);
    } catch (e) {
      if (e.status === 404) return null;
      throw e;
    }
  }

  /**
   * Open hash locks where the account is the recipient, every page (the node lists them oldest
   * first, 100 a page: reading one page lets old dust locks hide new ones). Up to `max` locks.
   */
  async incomingHashLocks(address, { max = 5000, state = "open" } = {}) {
    const all = [];
    let offset = 0;
    while (all.length < max) {
      const out = await this.#call("/account/locks", { account_identifier: { address }, role: "recipient", kind: "htlc", ...(state ? { state } : {}), limit: 100, offset });
      all.push(...(out.locks ?? []));
      if (out.next_offset == null || !out.locks?.length || out.next_offset <= offset) break;
      offset = out.next_offset;
    }
    return all;
  }

  /** Submits signed transaction bytes. Resolves the id, or throws with the node's refusal. */
  async submit(bytesHex) {
    const out = await this.#call("/transaction/submit", { transactions: [{ signed_transaction: bytesHex }] });
    if (out.accepted?.length) return out.accepted[0].hash;
    const bad = out.invalid?.[0];
    if (bad?.error?.details?.refusal === "already_in_pool" || bad?.error?.details?.refusal === "already_confirmed") return bad.transaction_identifier?.hash;
    if (out.excess?.length) throw new NodeApiError("/transaction/submit", 503, { message: `not admitted: ${out.excess[0].reason}` });
    throw new NodeApiError("/transaction/submit", 422, bad?.error ?? out);
  }

  /** The transaction view by id, from the block it is in, or null while it is not in a block. */
  async transactionInBlock(blockIndex, hash) {
    try {
      return await this.#call("/block/transaction", { block_identifier: { index: blockIndex }, transaction_identifier: { hash } });
    } catch (e) {
      if (e.status === 404) return null;
      throw e;
    }
  }
}

function normalizeLock(l, tipHeight) {
  const bad = (what) => {
    throw new Error(`lock ${String(l?.lock_id).slice(0, 16)}: malformed ${what}`);
  };
  if (!l || typeof l !== "object") bad("answer");
  if (!HEX32.test(String(l.lock_id ?? "").replace(/^0x/, ""))) bad("lock id");
  if (typeof l.amount !== "string" || !/^\d{1,78}$/.test(l.amount)) bad("amount");
  if (l.kind === "htlc" && !isSafe(l.expiry_height)) bad("expiry height");
  if (l.created?.height != null && !isSafe(l.created.height)) bad("created height");
  if (l.kind === "htlc" && !HEX32.test(String(l.hash_lock ?? "").replace(/^0x/, "").toLowerCase())) bad("hash lock");
  const asset = l.currency?.metadata?.asset_id;
  return {
    lockId: String(l.lock_id).replace(/^0x/, ""),
    kind: l.kind,
    // No asset id: not assumed to be ROOT (the checks compare it with the ROOT id and refuse).
    assetId: typeof asset === "string" ? asset.replace(/^0x/, "").toLowerCase() : null,
    symbol: l.currency?.symbol,
    amount: BigInt(l.amount),
    sender: l.sender,
    recipient: l.recipient,
    state: l.state,
    createdHeight: l.created?.height ?? null,
    closedHeight: l.closed?.height ?? null,
    secret: l.secret ?? null,
    hashLock: l.hash_lock,
    expiryHeight: l.expiry_height,
    expiryFinal: l.expiry_final === true,
    safeClaimUntilHeight: l.safe_claim_until_height,
    readAtHeight: tipHeight,
  };
}

/**
 * Reads a lock from several relays and returns it only when every one of them reports the same
 * lock: terms, state, heights and secret. A decision that moves money against an IceRoot lock never
 * rests on one relay. Null when a relay has not seen it.
 */
export async function readLockAgreed(apis, lockId) {
  const reads = await Promise.all(apis.map((a) => a.lock(lockId)));
  if (reads.some((r) => r === null)) return null;
  const want = String(lockId).replace(/^0x/, "");
  const key = (l) => [l.lockId, l.kind, l.assetId, l.amount, l.sender, l.recipient, String(l.hashLock).toLowerCase(), l.expiryHeight, l.state, l.createdHeight, l.closedHeight, l.secret, l.expiryFinal].join("|");
  if (reads.some((r) => r.lockId !== want)) throw new Error(`a relay answered another lock than ${want}`);
  const first = key(reads[0]);
  if (!reads.every((r) => key(r) === first)) throw new Error(`relays disagree about lock ${want}`);
  return reads[0];
}

/**
 * The status of every relay, combined so that no single relay decides: `height` is the highest tip
 * (use it for "how much time is left"), `lowHeight` the lowest (use it as the base of a new expiry),
 * `finalizedHeight` the lowest finalized height. Throws when a relay fails its checks or when the
 * tips are further apart than `maxSpread` blocks.
 */
export async function statusAgreed(apis, { maxSpread = 30 } = {}) {
  const all = await Promise.all(apis.map((a) => a.status()));
  const heights = all.map((s) => s.height);
  const hi = Math.max(...heights), lo = Math.min(...heights);
  if (hi - lo > maxSpread) throw new Error(`IceRoot relays disagree about the tip (${lo} to ${hi})`);
  const fin = all.map((s) => s.finalizedHeight);
  return {
    height: hi,
    lowHeight: lo,
    finalizedHeight: fin.some((f) => f === null) ? null : Math.min(...fin),
    timestampMs: Math.min(...all.map((s) => (typeof s.timestampMs === "number" ? s.timestampMs : Date.now()))),
    relays: all.length,
  };
}

/**
 * For actions the chain itself guards (a claim with a known secret, a refund after expiry): the
 * lock as any relay that answers sees it, preferring one that still shows it open. One relay that
 * is down or behind must never stop a party from taking what is already its own.
 */
export async function readLockAny(apis, lockId) {
  const rs = await Promise.allSettled(apis.map((a) => a.lock(lockId)));
  const ok = rs.filter((r) => r.status === "fulfilled" && r.value).map((r) => r.value);
  if (!ok.length) return null;
  return ok.find((l) => l.state === "open") ?? ok[0];
}

/** The highest tip any relay reports that passes its checks (for the same guarded actions). */
export async function statusAny(apis) {
  const rs = (await Promise.allSettled(apis.map((a) => a.status()))).filter((r) => r.status === "fulfilled").map((r) => r.value);
  if (!rs.length) throw new Error("no IceRoot relay answered");
  return rs.reduce((a, b) => (b.height > a.height ? b : a));
}

/** Submits to every relay; resolves the id from the first that admits it, throws if none does. */
export async function submitAll(apis, bytesHex) {
  const results = await Promise.allSettled(apis.map((a) => a.submit(bytesHex)));
  const okr = results.find((r) => r.status === "fulfilled");
  if (okr) return okr.value;
  throw results[0].reason;
}

/**
 * A client of the IceRoot indexer (POST JSON under /api, the same request shape as the node API).
 * Used for the provenance report: what an address received, from whom, and when.
 */
export class IndexerApi {
  #url;
  #network;
  #timeoutMs;

  constructor(url, { timeoutMs = 20_000 } = {}) {
    this.#url = url.replace(/\/+$/, "");
    this.#timeoutMs = timeoutMs;
  }

  async #post(route, body) {
    const res = await fetch(`${this.#url}${route}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(this.#timeoutMs) });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new NodeApiError(route, res.status, json);
    return json;
  }

  async #network_() {
    this.#network ??= (await this.#post("/network/list", {})).network_identifiers[0];
    return this.#network;
  }

  /**
   * Every credit of `address`, newest first: genesis issues, transfers, rewards and donations,
   * hash-lock and time-lock claims, swaps. Pages through up to `max` rows.
   */
  async received(address, { kinds = null, max = 2000, pageSize = 200 } = {}) {
    const rows = [];
    let offset = 0;
    let more = false;
    while (rows.length < max) {
      const out = await this.#post("/account/received", {
        network_identifier: await this.#network_(), account_identifier: { address }, ...(kinds ? { kinds } : {}), offset, limit: Math.min(pageSize, max - rows.length),
      });
      rows.push(...(out.rows ?? []));
      more = out.next_offset != null && !!out.rows?.length;
      if (!more) break;
      offset = out.next_offset;
    }
    // Stopped at `max` with more to read: the caller must say the list is cut.
    rows.truncated = more;
    return rows;
  }
}
