// The board's transport: signed events on open relays, in the Nostr format (NIP-01), so any public
// Nostr relay can carry them and anyone can run one more. Works in Node 22 and in browsers (both
// have a global WebSocket).
//
// An event is { id, pubkey, created_at, kind, tags, content, sig }: `id` is the SHA-256 of its
// canonical serialization and `sig` a BIP-340 Schnorr signature of the id by `pubkey`. A relay
// cannot change an event without breaking its signature, so a client trusts relays for
// availability only, never for content.
import { schnorr } from "@noble/curves/secp256k1";
import { bytesToHex, hexToBytes, sha256 } from "viem";

const HEX64 = /^[0-9a-f]{64}$/;
const MAX_MESSAGE = 64 * 1024; // bytes of one relay message
const BAD_BUDGET = 200; // failing events per relay and minute before it is dropped
const HEX128 = /^[0-9a-f]{128}$/;
const enc = new TextEncoder();
const strip = (h) => (h.startsWith("0x") ? h.slice(2) : h);
const toBytes = (hex) => hexToBytes(`0x${strip(hex)}`);
const toHex = (bytes) => strip(bytesToHex(bytes));

/** A fresh board key (32 bytes, hex). */
export function newBoardKey() {
  return toHex(schnorr.utils.randomPrivateKey());
}

/** The public key (x-only, hex) of a board key. */
export function boardPublicKey(secretHex) {
  return toHex(schnorr.getPublicKey(toBytes(secretHex)));
}

export function serialize(e) {
  return JSON.stringify([0, e.pubkey, e.created_at, e.kind, e.tags, e.content]);
}

export function eventId(e) {
  return strip(sha256(enc.encode(serialize(e))));
}

/** Leading zero bits of an event id (NIP-13 proof of work). */
export function powBits(idHex) {
  let bits = 0;
  for (const ch of String(idHex)) {
    const v = parseInt(ch, 16);
    if (v === 0) {
      bits += 4;
      continue;
    }
    return bits + Math.clz32(v) - 28;
  }
  return bits;
}

/**
 * Signs an event template { kind, tags, content, created_at? } with a board key. With `pow` > 0 it
 * first finds a nonce tag that gives the id that many leading zero bits (NIP-13): a cost per event
 * for the sender, nothing for the reader, so free keys cannot flood a resolver with requests.
 */
export function signEvent(secretHex, template, { pow = 0 } = {}) {
  const e = {
    pubkey: boardPublicKey(secretHex),
    created_at: template.created_at ?? Math.floor(Date.now() / 1000),
    kind: template.kind,
    tags: template.tags ?? [],
    content: template.content ?? "",
  };
  if (pow > 0) {
    const tag = ["nonce", "0", String(pow)];
    e.tags = [...e.tags, tag];
    for (let n = 0; ; n++) {
      tag[1] = String(n);
      e.id = eventId(e);
      if (powBits(e.id) >= pow) break;
    }
  }
  e.id = eventId(e);
  e.sig = toHex(schnorr.sign(toBytes(e.id), toBytes(secretHex)));
  return e;
}

/** True if the event is well formed, its id matches its content and its signature is valid. */
export function verifyEvent(e) {
  try {
    if (!e || typeof e !== "object") return false;
    if (!HEX64.test(e.id) || !HEX64.test(e.pubkey) || !HEX128.test(e.sig)) return false;
    if (!Number.isSafeInteger(e.created_at) || !Number.isSafeInteger(e.kind) || typeof e.content !== "string") return false;
    if (!Array.isArray(e.tags) || !e.tags.every((t) => Array.isArray(t) && t.every((x) => typeof x === "string"))) return false;
    if (eventId(e) !== e.id) return false;
    return schnorr.verify(toBytes(e.sig), toBytes(e.id), toBytes(e.pubkey));
  } catch {
    return false;
  }
}

export const tagValue = (e, name) => e.tags.find((t) => t[0] === name)?.[1];
export const tagValues = (e, name) => e.tags.filter((t) => t[0] === name).map((t) => t[1]);

/** True if a relay filter (NIP-01) matches an event. Used by the relay and to double-check relays. */
export function matches(filter, e) {
  if (filter.ids && !filter.ids.includes(e.id)) return false;
  if (filter.authors && !filter.authors.includes(e.pubkey)) return false;
  if (filter.kinds && !filter.kinds.includes(e.kind)) return false;
  if (filter.since != null && e.created_at < filter.since) return false;
  if (filter.until != null && e.created_at > filter.until) return false;
  for (const [k, v] of Object.entries(filter)) {
    if (k[0] !== "#" || k.length !== 2 || !Array.isArray(v)) continue;
    if (!e.tags.some((t) => t[0] === k[1] && v.includes(t[1]))) return false;
  }
  return true;
}

/**
 * A set of relays used together: an event is published to all of them, and a subscription reads
 * all of them, verifies every event and drops duplicates. One relay that is down, slow or lying
 * changes nothing as long as one other relay works.
 */
export class RelayPool {
  #urls;
  #conns = new Map(); // url -> { ws, ready: Promise, open: boolean, backoff }
  #subs = new Map(); // subId -> { filters, onEvent, seen: Set, eose: Set, onEose }
  #pendingOk = new Map(); // event id -> [{ resolve }]
  #closed = false;
  #notices = [];
  #log;
  #WS;

  constructor(urls, { log = () => {}, WebSocketImpl = globalThis.WebSocket } = {}) {
    if (!urls?.length) throw new Error("no board relays configured");
    this.#urls = [...new Set(urls)];
    this.#log = log;
    this.#WS = WebSocketImpl;
    for (const u of this.#urls) this.#connect(u);
  }

  get urls() {
    return this.#urls;
  }

  /** The relays connected right now. */
  connected() {
    return this.#urls.filter((u) => this.#conns.get(u)?.open);
  }

  #connect(url) {
    if (this.#closed) return;
    const prev = this.#conns.get(url);
    const c = { ws: null, open: false, backoff: prev?.backoff ?? 1000 };
    this.#conns.set(url, c);
    let ws;
    try {
      ws = new this.#WS(url);
    } catch (e) {
      this.#log(`board relay ${url}: ${e.message}`);
      return this.#retry(url, c);
    }
    c.ws = ws;
    ws.onopen = () => {
      c.open = true;
      c.backoff = 1000;
      for (const [id, s] of this.#subs) ws.send(JSON.stringify(["REQ", id, ...s.filters]));
    };
    ws.onmessage = (m) => this.#onMessage(url, m.data);
    // Retry once per socket, on close or on an error without a close (Node's WebSocket may fire
    // only `error` when a relay is gone): a relay outage never leaves the pool deaf for good.
    let retried = false;
    const lost = () => {
      c.open = false;
      if (retried || c.ws !== ws) return;
      retried = true;
      try {
        ws.close();
      } catch {
        /* already closed */
      }
      this.#retry(url, c);
    };
    ws.onerror = lost;
    ws.onclose = lost;
  }

  // Per relay: events that fail cheap checks or their signature. Past the budget (per minute) the
  // relay is dropped for a while, so one hostile relay cannot keep the page's thread busy.
  #strikes = new Map();
  #bad(url, why) {
    const t = Date.now();
    const st = this.#strikes.get(url) ?? { n: 0, since: t };
    if (t - st.since > 60_000) Object.assign(st, { n: 0, since: t });
    st.n++;
    this.#strikes.set(url, st);
    if (st.n === BAD_BUDGET) {
      this.#log(`board relay ${url}: ${why}, ${st.n} times in a minute: disconnected`);
      const c = this.#conns.get(url);
      if (c) {
        c.backoff = 60_000;
        try { c.ws?.close(); } catch { /* already closed */ }
      }
    }
  }

  #retry(url, c) {
    if (this.#closed) return;
    const wait = c.backoff;
    c.backoff = Math.min(c.backoff * 2, 60_000);
    setTimeout(() => this.#connect(url), wait);
  }

  #onMessage(url, data) {
    // A board message is small (content is at most 8 KiB): anything far larger is dropped unread.
    const st = this.#strikes.get(url);
    if (st && st.n >= BAD_BUDGET && Date.now() - st.since <= 60_000) return; // dropped relay: not even parsed
    const size = typeof data === "string" ? data.length : data?.byteLength ?? data?.size ?? 0;
    if (size > MAX_MESSAGE) return this.#bad(url, "oversized message");
    let msg;
    try {
      msg = JSON.parse(typeof data === "string" ? data : new TextDecoder().decode(data));
    } catch {
      return;
    }
    if (!Array.isArray(msg)) return;
    const [type, a, b, c] = msg;
    if (type === "EVENT") {
      const s = this.#subs.get(a);
      if (!s || !b || typeof b !== "object" || !Array.isArray(b.tags)) return;
      // The cheap checks first: an event this subscription did not ask for, or one already seen,
      // costs no signature check. A relay that keeps sending events that fail is disconnected.
      try {
        if (!s.filters.some((f) => matches(f, b))) return this.#bad(url, "event outside the filter");
      } catch {
        return this.#bad(url, "malformed event");
      }
      if (s.seen.has(b.id)) return;
      if (!verifyEvent(b)) return this.#bad(url, "invalid event"); // never trust a relay's content
      s.seen.add(b.id);
      if (s.seen.size > 50_000) s.seen.delete(s.seen.values().next().value); // bounded, oldest first
      // A handler may be async: its rejection is caught too, so one bad event never ends the process.
      try {
        Promise.resolve(s.onEvent(b, url)).catch((e) => this.#log(`board handler: ${e?.message ?? e}`));
      } catch (e) {
        this.#log(`board handler: ${e.message}`);
      }
    } else if (type === "EOSE") {
      const s = this.#subs.get(a);
      if (s && !s.eose.has(url)) {
        s.eose.add(url);
        if (s.eose.size === 1) s.onEose?.();
        s.onRelayEose?.(s.eose.size);
      }
    } else if (type === "OK") {
      const waiting = this.#pendingOk.get(a);
      if (waiting) for (const w of waiting) w({ url, ok: b === true, message: c ?? "" });
    } else if (type === "NOTICE") {
      // Relay text is untrusted: one line, printable characters, short, and at most a few a minute.
      const t = Date.now();
      this.#notices = (this.#notices ?? []).filter((x) => x > t - 60_000);
      if (this.#notices.length >= 10) return;
      this.#notices.push(t);
      this.#log(`board relay ${url}: ${JSON.stringify(String(a).slice(0, 200))}`);
    }
  }

  /**
   * Publishes a signed event to every relay. Resolves with the relays that accepted it once at
   * least one did, or rejects after `timeoutMs` if none did.
   */
  publish(event, { timeoutMs = 10_000 } = {}) {
    return new Promise((resolve, reject) => {
      const accepted = [];
      const refused = [];
      let done = false;
      const finish = (fn) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.#pendingOk.delete(event.id);
        fn();
      };
      const onOk = ({ url, ok, message }) => {
        (ok ? accepted : refused).push(ok ? url : `${url}: ${message}`);
        if (ok) finish(() => resolve(accepted));
        else if (refused.length === this.#urls.length) finish(() => reject(new Error(`no relay accepted the event (${refused.join("; ")})`)));
      };
      this.#pendingOk.set(event.id, [...(this.#pendingOk.get(event.id) ?? []), onOk]);
      const timer = setTimeout(() => finish(() => reject(new Error("no board relay answered in time"))), timeoutMs);
      const send = () => {
        for (const u of this.#urls) {
          const c = this.#conns.get(u);
          if (c?.open) c.ws.send(JSON.stringify(["EVENT", event]));
        }
      };
      send();
      // Relays that were still connecting get the event as soon as they open.
      const again = setInterval(() => {
        if (done) return clearInterval(again);
        if (this.connected().length) send();
      }, 1500);
      setTimeout(() => clearInterval(again), timeoutMs);
    });
  }

  /**
   * Subscribes to events matching any of `filters`, on every relay. `onEvent(event, relayUrl)` gets
   * each verified event once; `onEose()` fires when the first relay has sent its stored events.
   * Returns a function that closes the subscription.
   */
  subscribe(filters, onEvent, { onEose } = {}) {
    const id = Math.random().toString(36).slice(2, 12);
    this.#subs.set(id, { filters, onEvent, onEose, seen: new Set(), eose: new Set() });
    for (const u of this.#urls) {
      const c = this.#conns.get(u);
      if (c?.open) c.ws.send(JSON.stringify(["REQ", id, ...filters]));
    }
    return () => {
      this.#subs.delete(id);
      for (const u of this.#urls) {
        const c = this.#conns.get(u);
        if (c?.open) c.ws.send(JSON.stringify(["CLOSE", id]));
      }
    };
  }

  /** Collects the stored events matching `filters` until every connected relay is done, or `timeoutMs`. */
  query(filters, { timeoutMs = 6000 } = {}) {
    return new Promise((resolve) => {
      const out = [];
      const id = Math.random().toString(36).slice(2, 12);
      const end = () => {
        clearTimeout(timer);
        this.#subs.delete(id);
        for (const u of this.#urls) {
          const c = this.#conns.get(u);
          if (c?.open) c.ws.send(JSON.stringify(["CLOSE", id]));
        }
        resolve(out);
      };
      const timer = setTimeout(end, timeoutMs);
      this.#subs.set(id, {
        filters, onEvent: (e) => out.push(e), seen: new Set(), eose: new Set(),
        onRelayEose: (n) => {
          if (n >= Math.max(1, this.connected().length)) end();
        },
      });
      for (const u of this.#urls) {
        const c = this.#conns.get(u);
        if (c?.open) c.ws.send(JSON.stringify(["REQ", id, ...filters]));
      }
    });
  }

  /** Resolves when at least one relay is connected, or after `timeoutMs`. */
  async ready(timeoutMs = 8000) {
    const until = Date.now() + timeoutMs;
    while (!this.connected().length && Date.now() < until) await new Promise((r) => setTimeout(r, 100));
    return this.connected().length > 0;
  }

  close() {
    this.#closed = true;
    for (const c of this.#conns.values()) {
      try {
        c.ws?.close();
      } catch {
        /* already closed */
      }
    }
  }
}
