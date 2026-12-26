// An honest IceRoot chain model and relays that serve it through the real node API routes, so the
// client under test reads it with the real IceRootApi (src/iceroot/api.mjs): every lie or fault a
// relay produces goes through the same parsing, validation and multi-relay agreement code as in
// production. Relays are reached through a stub of globalThis.fetch for hosts ending in ".fuzz".
import { createHash } from "node:crypto";

export const ROOT_ASSET = "0".repeat(64);
export const sha256hex = (hex) => createHash("sha256").update(Buffer.from(hex, "hex")).digest("hex");
const clone = (x) => JSON.parse(JSON.stringify(x));

/** The honest chain: what a correct, synced node would answer. */
export class IceChain {
  constructor({ height = 20_000, lag = 3 } = {}) {
    this.height = height;
    this.lag = lag;
    this.locks = new Map(); // id -> API view (as /lock returns it under `lock`, without expiry_final)
    this.snaps = []; // older views, for stale relays
    this.timeMs = () => Date.now();
  }
  /** Finality never goes back: a longer lag only slows it down. */
  get finalized() {
    this.fin = Math.max(this.fin ?? 0, Math.min(this.height, Math.max(0, this.height - this.lag)));
    return this.fin;
  }
  snapshot() {
    this.snaps.push({ height: this.height, finalized: this.finalized, timeMs: this.timeMs(), locks: clone([...this.locks]) });
    if (this.snaps.length > 12) this.snaps.shift();
  }
  addLock({ id, sender, recipient, amount, hashLock, expiryHeight, createdHeight = this.height, assetId = ROOT_ASSET, kind = "htlc" }) {
    this.locks.set(id, {
      lock_id: id, kind, currency: { symbol: "ROOT", metadata: { asset_id: assetId } }, amount: String(amount),
      sender, recipient, state: "open", created: { height: createdHeight }, hash_lock: hashLock, expiry_height: expiryHeight,
    });
    return id;
  }
  /** Applies a claim as the chain would. Returns null when it lands, or the refusal. */
  claim(id, secret) {
    const l = this.locks.get(id);
    if (!l || l.kind !== "htlc") return "no_lock";
    if (l.state !== "open") return "lock_not_open";
    if (this.height >= l.expiry_height) return "lock_expired";
    if (sha256hex(secret) !== l.hash_lock) return "wrong_secret";
    Object.assign(l, { state: "claimed", secret, closed: { height: this.height } });
    return null;
  }
  refund(id, by) {
    const l = this.locks.get(id);
    if (!l) return "no_lock";
    if (l.state !== "open") return "lock_not_open";
    if (by && l.sender !== by) return "not_sender";
    if (this.finalized < l.expiry_height) return "expiry_not_final";
    Object.assign(l, { state: "refunded", closed: { height: this.height } });
    return null;
  }
  get(id) {
    return this.locks.get(id) ?? null;
  }
}

const view = (l, finalized) => ({ ...clone(l), expiry_final: finalized >= l.expiry_height });

// ---------------------------------------------------------------- lies

/** Applies a lie to one /lock answer (a JSON view). Returns the changed view, or a marker. */
function lieLock(v, lie) {
  const x = clone(v);
  const val = lie.value;
  switch (lie.field) {
    case "state": x.state = val; break;
    case "amount":
      x.amount = val === "+1" ? String(BigInt(x.amount) + 1n) : val === "-1" ? String(BigInt(x.amount) - 1n) : val === "num" ? Number(x.amount) : val === "neg" ? "-5" : val === "huge" ? "9".repeat(80) : "";
      break;
    case "sender": x.sender = val; break;
    case "recipient": x.recipient = val; break;
    case "hash_lock": x.hash_lock = val; break;
    case "expiry_height":
      x.expiry_height = typeof val === "number" ? x.expiry_height + val : val === "str" ? String(x.expiry_height) : val === "neg" ? -1 : val === "frac" ? x.expiry_height + 0.5 : val === "huge" ? 2 ** 60 : null;
      break;
    case "created":
      if (val === "drop") delete x.created;
      else if (val === "str") x.created = { height: String(x.created?.height) };
      else if (val === "neg") x.created = { height: -1 };
      else x.created = { height: Math.max(0, (x.created?.height ?? 0) + val) };
      break;
    case "closed": if (val === "drop") delete x.closed; else x.closed = { height: Math.max(0, (x.closed?.height ?? x.created?.height ?? 0) + val) }; break;
    case "secret": x.secret = val; break;
    case "expiry_final": x.expiry_final = !x.expiry_final; break;
    case "asset": if (val === "drop") delete x.currency.metadata.asset_id; else x.currency.metadata.asset_id = val; break;
    case "kind": x.kind = val; break;
    case "lock_id": x.lock_id = val; break;
    case "missing": return { missing: true };
    case "garbage": return { garbage: val };
    default: break;
  }
  return x;
}

function lieStatus(s, lie) {
  const x = clone(s);
  const v = lie.value;
  switch (lie.field) {
    case "height": x.current_block_identifier.index = typeof v === "number" ? Math.max(0, x.current_block_identifier.index + v) : v === "str" ? String(x.current_block_identifier.index) : v === "null" ? null : -1; break;
    case "finalized": {
      const h = x.current_block_identifier.index;
      x.metadata.finalized_height = v === "tip" ? h : v === "above" ? h + 5 : v === "null" ? null : v === "drop" ? undefined : Math.max(0, x.metadata.finalized_height + v);
      if (v === "drop") delete x.metadata.finalized_height;
      break;
    }
    case "timestamp": x.current_block_timestamp = v === "old" ? Date.now() - 3600_000 : Date.now() + 3600_000; break;
    case "synced": x.sync_status.synced = false; break;
    case "chain_id": x.metadata.chain_id = "1"; break;
    case "genesis": x.genesis_block_identifier.hash = "ff".repeat(32); break;
    default: break;
  }
  return x;
}

// ---------------------------------------------------------------- relays

/**
 * A relay of `chain`. `behaviour` is set by the fuzzer before each step:
 *   { kind: "honest" }
 *   { kind: "stale", back: n, freshTs: bool }            answers from the n-th older snapshot
 *   { kind: "lie", target: "status"|"lock"|"list", lockId?: id|null (null: every lock), field, value }
 *   { kind: "fail", how: "net"|"500"|"html"|"hang" }
 */
export class Relay {
  constructor(name, chain, { chainId, genesisHash }) {
    this.name = name;
    this.chain = chain;
    this.chainId = chainId;
    this.genesisHash = genesisHash;
    this.behaviour = { kind: "honest" };
    this.calls = 0;
  }
  get url() {
    return `http://${this.name}.fuzz/api`;
  }
  #state() {
    const b = this.behaviour;
    const c = this.chain;
    if (b.kind === "stale" && c.snaps.length) {
      const s = c.snaps[Math.max(0, c.snaps.length - 1 - b.back)];
      return { height: s.height, finalized: s.finalized, timeMs: b.freshTs ? Date.now() : s.timeMs, locks: new Map(s.locks) };
    }
    return { height: c.height, finalized: c.finalized, timeMs: Date.now(), locks: c.locks };
  }
  /** One API call: returns [status, json] or throws (a network error). */
  async handle(route, body) {
    this.calls++;
    const b = this.behaviour;
    if (b.kind === "fail") {
      if (b.how === "net") throw new TypeError("fetch failed");
      if (b.how === "500") return [500, { error: { message: "internal error" } }];
      if (b.how === "html") return [502, "<html>bad gateway</html>"];
    }
    const st = this.#state();
    const lie = b.kind === "lie" ? b : null;
    switch (route) {
      case "/network/list": return [200, { network_identifiers: [{ blockchain: "iceroot", network: "testnet" }] }];
      case "/network/status": {
        let s = {
          current_block_identifier: { index: st.height }, current_block_timestamp: st.timeMs,
          genesis_block_identifier: { hash: this.genesisHash }, metadata: { finalized_height: st.finalized, chain_id: String(this.chainId) }, sync_status: { synced: true },
        };
        if (lie?.target === "status") s = lieStatus(s, lie);
        return [200, s];
      }
      case "/lock": {
        const l = st.locks.get(body.lock_id);
        if (!l) return [404, { error: { message: "lock not found" } }];
        let v = view(l, st.finalized);
        if (lie?.target === "lock" && (lie.lockId == null || lie.lockId === body.lock_id)) {
          v = lieLock(v, lie);
          if (v.missing) return [404, { error: { message: "lock not found" } }];
          if ("garbage" in v) return [200, { lock: v.garbage, block_identifier: { index: st.height } }];
        }
        return [200, { lock: v, block_identifier: { index: st.height } }];
      }
      case "/account/locks": {
        const a = body.account_identifier.address;
        let ls = [...st.locks.values()].filter((l) => l.recipient === a && l.kind === "htlc" && l.state === "open").map((l) => view(l, st.finalized));
        if (lie?.target === "list") {
          if (lie.field === "hide") ls = [];
          else if (lie.field === "fake") ls = [...ls, { lock_id: lie.value, sender: ls[0]?.sender ?? "x", amount: ls[0]?.amount ?? "1" }];
          else if (lie.field === "malformed") ls = [{ nope: 1 }, ...ls];
          else if (lie.field === "endless") {
            const off = body.offset ?? 0;
            if (off > 600) return [200, { locks: [], next_offset: null }];
            return [200, { locks: ls.length ? ls : [{ lock_id: "00".repeat(32), sender: "x", amount: "1" }], next_offset: off + 100 }];
          }
        }
        const off = body.offset ?? 0;
        const page = ls.slice(off, off + (body.limit ?? 100));
        return [200, { locks: page, next_offset: off + page.length < ls.length ? off + page.length : null }];
      }
      default: return [404, { error: { message: `no route ${route}` } }];
    }
  }
}

const relays = new Map(); // host -> Relay
let installed = false;

/** Routes fetch() calls for "<name>.fuzz" hosts to the registered relays. */
export function registerRelay(r) {
  relays.set(`${r.name}.fuzz`, r);
  if (installed) return;
  installed = true;
  const real = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const u = new URL(typeof input === "string" ? input : input.url);
    const r = relays.get(u.host);
    if (!r) return real(input, init);
    const route = u.pathname.replace(/^\/api/, "");
    const body = init.body ? JSON.parse(init.body) : {};
    const [status, json] = await r.handle(route, body);
    const text = typeof json === "string" ? json : JSON.stringify(json);
    return new Response(text, { status, headers: { "content-type": "application/json" } });
  };
}
