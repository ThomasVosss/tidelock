// A small board relay (Nostr NIP-01, with NIP-11 info, NIP-40 expiration and addressable events),
// for anyone who wants to add one more relay to the board: a validator, a resolver, a user. It
// keeps only the board's event kinds by default, verifies every signature, and can persist to a
// file so a restart keeps the open requests and the resolver announcements.
//
// Usage: node src/relay/server.mjs [--port 7447] [--host 127.0.0.1] [--file ./data/relay.jsonl] [--any-kind] [--behind-proxy]
// Put it behind a TLS proxy (wss://) for browsers on HTTPS pages.
import { createServer } from "node:http";
import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import ws from "ws";
const WebSocketServer = ws.WebSocketServer ?? ws.Server;
import { matches, tagValue, verifyEvent } from "../board/nostr.mjs";
import { BOARD_KINDS } from "../board/events.mjs";

const MAX_EVENT_BYTES = 16 * 1024;
const MAX_SUBS = 20;
const MAX_FILTERS = 10;
const MAX_LIMIT = 500;
// Values in one filter field (ids, authors, kinds, #tags), and in one REQ in all: matches() scans
// these lists for every stored event and, while the subscription lives, for every published event.
const MAX_FILTER_VALUES = 64;
const MAX_REQ_VALUES = 256;
const MAX_FUTURE_SECONDS = 15 * 60;
const RETENTION_SECONDS = 14 * 24 * 3600; // events without an expiration are kept two weeks
const RATE_EVENTS_PER_MINUTE = 120; // per client address, over all its connections
const RATE_REQS_PER_MINUTE = 60; // REQ messages, per client address: each one scans the store
const RATE_EVENTS_TOTAL_PER_MINUTE = 20_000; // all clients together
const MAX_FUTURE_ADDRESSABLE_SECONDS = 60; // a registry entry dated ahead would block its own updates
const COMPACT_AFTER_APPENDS = 5000; // rewrite the file early rather than let it grow without bound
const MAX_EVENTS = 50_000; // the oldest go first when the store is full
const MAX_CONNECTIONS_PER_IP = 20;
const MAX_CONNECTIONS_TOTAL = 2000; // a backstop, whatever addresses the clients claim

export function startRelay({ port = 7447, host = "127.0.0.1", file = null, anyKind = false, trustProxy = false, log = () => {} } = {}) {
  const events = new Map(); // id -> event
  const addressable = new Map(); // `${kind}:${pubkey}:${d}` -> id
  const kindsOk = (k) => anyKind || BOARD_KINDS.has(k);
  const now = () => Math.floor(Date.now() / 1000);
  const expired = (e, t = now()) => {
    const x = Number(tagValue(e, "expiration"));
    if (Number.isFinite(x) && x > 0 && x <= t) return true;
    return e.created_at < t - RETENTION_SECONDS;
  };
  const isAddressable = (k) => k >= 30000 && k < 40000;
  const isEphemeral = (k) => k >= 20000 && k < 30000;

  function store(e) {
    if (isAddressable(e.kind)) {
      const key = `${e.kind}:${e.pubkey}:${tagValue(e, "d") ?? ""}`;
      const prev = events.get(addressable.get(key));
      if (prev && (prev.created_at > e.created_at || (prev.created_at === e.created_at && prev.id < e.id))) return false; // an older version
      if (prev) events.delete(prev.id);
      addressable.set(key, e.id);
    }
    events.set(e.id, e);
    if (events.size > MAX_EVENTS) {
      // Evict a tenth at once, so a full store sorts once per many inserts, not on every insert.
      const oldest = [...events.values()].sort((a, b) => a.created_at - b.created_at).slice(0, events.size - Math.floor(MAX_EVENTS * 0.9));
      for (const o of oldest) events.delete(o.id);
    }
    return true;
  }

  if (file && existsSync(file)) {
    for (const line of readFileSync(file, "utf8").split("\n")) {
      if (!line) continue;
      try {
        const e = JSON.parse(line);
        if (verifyEvent(e) && !expired(e)) store(e);
      } catch {
        /* a torn last line */
      }
    }
  }
  let appends = 0;
  const persist = (e) => {
    if (!file) return;
    appendFileSync(file, `${JSON.stringify(e)}\n`, { mode: 0o600 });
    if (++appends >= COMPACT_AFTER_APPENDS) compact();
  };
  const compact = () => {
    appends = 0;
    for (const [id, e] of events) if (expired(e)) events.delete(id);
    for (const [k, id] of addressable) if (!events.has(id)) addressable.delete(k);
    if (file) {
      writeFileSync(`${file}.tmp`, [...events.values()].map((e) => JSON.stringify(e)).join("\n") + (events.size ? "\n" : ""), { mode: 0o600 });
      renameSync(`${file}.tmp`, file);
    }
  };
  const compactTimer = setInterval(compact, 10 * 60_000);

  const info = {
    name: "Tidelock board relay",
    description: "Carries the board events of Tidelock swaps (requests, quotes, resolver announcements). Verifies every signature.",
    supported_nips: [1, 11, 40],
    software: "tidelock",
    limitation: { max_message_length: MAX_EVENT_BYTES + 1024, max_subscriptions: MAX_SUBS, max_filters: MAX_FILTERS, max_limit: MAX_LIMIT },
  };

  const http = createServer((req, res) => {
    res.setHeader("access-control-allow-origin", "*");
    if ((req.headers.accept ?? "").includes("application/nostr+json")) {
      res.setHeader("content-type", "application/nostr+json");
      return res.end(JSON.stringify(info));
    }
    res.setHeader("content-type", "text/plain");
    res.end("Tidelock board relay. Connect with a WebSocket.\n");
  });

  const wss = new WebSocketServer({ server: http, maxPayload: MAX_EVENT_BYTES + 1024 });
  const clients = new Set();

  const perIp = new Map();
  const budgets = new Map(); // client address -> { window, events, reqs }
  let total = { window: now(), events: 0 };
  const budget = (ip) => {
    let b = budgets.get(ip);
    if (!b || now() - b.window >= 60) {
      b = { window: now(), events: 0, reqs: 0 };
      budgets.set(ip, b);
    }
    return b;
  };
  const budgetSweep = setInterval(() => {
    for (const [ip, b] of budgets) if (now() - b.window >= 60) budgets.delete(ip);
  }, 60_000);
  wss.on("connection", (ws, req) => {
    // Behind a TLS proxy every connection comes from the proxy, which appends the client's address
    // as the LAST entry of X-Forwarded-For; earlier entries are whatever the client sent, so they are
    // never trusted. The proxy must be the only way in.
    const fwd = trustProxy ? String(req.headers["x-forwarded-for"] ?? "").split(",").map((x) => x.trim()).filter(Boolean) : [];
    const ip = fwd.at(-1) || req.socket.remoteAddress;
    if ((perIp.get(ip) ?? 0) >= MAX_CONNECTIONS_PER_IP || clients.size >= MAX_CONNECTIONS_TOTAL) return ws.close(1008, "too many connections");
    perIp.set(ip, (perIp.get(ip) ?? 0) + 1);
    const c = { ws, subs: new Map() };
    clients.add(c);
    const send = (m) => ws.readyState === 1 && ws.send(JSON.stringify(m));
    ws.on("close", () => {
      clients.delete(c);
      const n = (perIp.get(ip) ?? 1) - 1;
      if (n > 0) perIp.set(ip, n);
      else perIp.delete(ip);
    });
    ws.on("message", (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return send(["NOTICE", "invalid: not JSON"]);
      }
      if (!Array.isArray(msg)) return send(["NOTICE", "invalid: not an array"]);
      const [type, ...rest] = msg;
      if (type === "EVENT") {
        const e = rest[0];
        const reply = (ok, why = "") => send(["OK", e?.id ?? "", ok, why]);
        if (++budget(ip).events > RATE_EVENTS_PER_MINUTE) return reply(false, "rate-limited: slow down");
        if (raw.length > MAX_EVENT_BYTES) return reply(false, "invalid: too large");
        if (!verifyEvent(e)) return reply(false, "invalid: bad id or signature");
        if (!kindsOk(e.kind)) return reply(false, "blocked: this relay carries board events only");
        // The total budget is charged only for valid board events, so junk cannot use it up.
        if (now() - total.window >= 60) total = { window: now(), events: 0 };
        if (++total.events > RATE_EVENTS_TOTAL_PER_MINUTE) return reply(false, "rate-limited: the relay is busy");
        if (e.created_at > now() + (isAddressable(e.kind) ? MAX_FUTURE_ADDRESSABLE_SECONDS : MAX_FUTURE_SECONDS)) return reply(false, "invalid: created in the future");
        if (expired(e)) return reply(false, "invalid: expired");
        if (events.has(e.id)) return reply(true, "duplicate: already have it");
        if (!isEphemeral(e.kind)) {
          if (!store(e)) return reply(true, "duplicate: a newer version exists");
          persist(e);
        }
        reply(true);
        for (const other of clients) {
          for (const [sid, filters] of other.subs) {
            if (filters.some((f) => matches(f, e))) other.ws.readyState === 1 && other.ws.send(JSON.stringify(["EVENT", sid, e]));
          }
        }
        return;
      }
      if (type === "REQ") {
        const [sid, ...filters] = rest;
        if (typeof sid !== "string" || !sid || sid.length > 64) return send(["NOTICE", "invalid: subscription id"]);
        if (++budget(ip).reqs > RATE_REQS_PER_MINUTE) return send(["CLOSED", sid, "rate-limited: too many requests"]);
        if (!filters.length || filters.length > MAX_FILTERS || !filters.every((f) => f && typeof f === "object")) return send(["CLOSED", sid, "invalid: filters"]);
        let values = 0;
        for (const f of filters) {
          for (const v of Object.values(f)) {
            if (!Array.isArray(v)) continue;
            if (v.length > MAX_FILTER_VALUES) return send(["CLOSED", sid, `invalid: at most ${MAX_FILTER_VALUES} values per filter field`]);
            values += v.length;
          }
        }
        if (values > MAX_REQ_VALUES) return send(["CLOSED", sid, `invalid: at most ${MAX_REQ_VALUES} filter values per subscription`]);
        if (!c.subs.has(sid) && c.subs.size >= MAX_SUBS) return send(["CLOSED", sid, "rate-limited: too many subscriptions"]);
        c.subs.set(sid, filters);
        const t = now();
        const out = [];
        for (const f of filters) {
          const limit = Math.min(Number.isSafeInteger(f.limit) ? f.limit : MAX_LIMIT, MAX_LIMIT);
          const hits = [...events.values()].filter((e) => !expired(e, t) && matches(f, e)).sort((a, b) => b.created_at - a.created_at).slice(0, limit);
          for (const e of hits) if (!out.includes(e)) out.push(e);
        }
        for (const e of out) send(["EVENT", sid, e]);
        return send(["EOSE", sid]);
      }
      if (type === "CLOSE") {
        c.subs.delete(rest[0]);
        return send(["CLOSED", rest[0], ""]);
      }
      send(["NOTICE", `invalid: unknown message ${String(type).slice(0, 20)}`]);
    });
  });

  return new Promise((resolve) => {
    http.listen(port, host, () => {
      const addr = http.address();
      log(`board relay on ws://${host}:${addr.port}${file ? `, stored in ${file}` : ""}`);
      resolve({
        url: `ws://${host === "0.0.0.0" ? "127.0.0.1" : host}:${addr.port}`,
        port: addr.port,
        size: () => events.size,
        close: () => {
          clearInterval(compactTimer);
          clearInterval(budgetSweep);
          for (const c of clients) c.ws.terminate();
          wss.close();
          http.close();
          if (file) compact();
        },
      });
    });
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const arg = (name, def) => {
    const i = process.argv.indexOf(name);
    return i > 0 ? process.argv[i + 1] : def;
  };
  startRelay({
    port: Number(arg("--port", 7447)),
    host: arg("--host", "127.0.0.1"),
    file: arg("--file", null),
    anyKind: process.argv.includes("--any-kind"),
    trustProxy: process.argv.includes("--behind-proxy"),
    log: (...a) => console.log(new Date().toISOString(), "[relay]", ...a),
  });
}
