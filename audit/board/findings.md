# Tidelock board / relay / crypto audit

Scope: the quote board (Nostr-format events over WebSocket relays), event signatures, the
resolver board-key ↔ EVM-key binding, the EIP-191 messages, and the bundled relay server.
Code audited: `src/board/nostr.mjs`, `src/board/events.mjs`, `src/protocol.mjs`,
`src/relay/server.mjs`, `src/resolver/bot.mjs`, `src/client/swap.mjs`, `web/app.mjs`.

Every confirmed finding below has a runnable PoC in this directory:
`node --test audit/board/*.test.mjs` (all pass against the unmodified source).

---

## HIGH-1 — REQ messages are unthrottled; a reused subscription id also bypasses the sub cap

**Location:** `src/relay/server.mjs`, the `ws.on("message")` handler.
- The rate limiter only touches the `EVENT` branch:
  `if (++c.count > RATE_EVENTS_PER_MINUTE) return reply(false, ...)`.
- The `REQ` branch has no counter at all.
- The sub cap is `if (!c.subs.has(sid) && c.subs.size >= MAX_SUBS) ... "too many subscriptions"`.
  For a sid the connection already holds, `c.subs.has(sid)` is true, so the guard is skipped.

**Attack steps:**
1. Open one WebSocket.
2. Send `["REQ","x",[{"kinds":[8171]}]]` in a tight loop, always reusing the id `"x"`.
3. Each message re-runs, per filter, `[...events.values()].filter(!expired && matches).sort(by created_at).slice(limit)` over the whole store (up to `MAX_EVENTS = 50_000`). The sort alone is O(n log n) per message.

**Impact:** one cheap client pins the relay's event loop doing full-store scans+sorts as fast as it
can write bytes — CPU/latency exhaustion for every other client of that relay. No authentication, no
cost, no per-connection ceiling. On a full 50k store each REQ is a 50k-element filter + sort.

**PoC:** `poc-req-flood.test.mjs` — 3000 reused-sid REQs all answered with EOSE, 0 CLOSED (contrast
test shows 200 *distinct* sids correctly cap at 20).

**Fix:** count REQ (and CLOSE) toward the same per-connection rate window as EVENT, or add a separate
REQ budget. Cap REQ frequency independently of `MAX_SUBS`. Precompute/limit scan cost: index events
by kind and by `#t`/`#e`/`#p` tag and `created_at` instead of scanning+sorting the whole Map per
request; reject re-subscribing an existing sid without a prior CLOSE.

---

## HIGH-2 — X-Forwarded-For spoofing defeats the per-IP connection cap under `--behind-proxy`

**Location:** `src/relay/server.mjs`, `wss.on("connection")`:
```js
const ip = (trustProxy && String(req.headers["x-forwarded-for"] ?? "").split(",")[0].trim()) || req.socket.remoteAddress;
```
`split(",")[0]` takes the **left-most** XFF entry. A real reverse proxy *appends* the true client
address on the right; the left-most value is whatever the client sent. So when run with
`--behind-proxy`, the only per-client limit (`MAX_CONNECTIONS_PER_IP = 20`) keys on a fully
attacker-controlled string.

**Attack steps:**
1. Run the relay with `--behind-proxy`.
2. Open many connections from one host, each carrying a distinct `X-Forwarded-For: 203.0.113.<i>`.
3. Every connection is counted as a different IP and accepted; the cap never applies.

**Impact:** unbounded connections/sockets from a single origin → socket/fd/memory exhaustion, and
unlimited independent 120/min event buckets (see MEDIUM-1). Also lets an attacker evade any
IP-based blocklisting a proxy operator might add. Directly combines with HIGH-1 and MEDIUM-1.

**PoC:** `poc-xff-spoof.test.mjs` — a single XFF value correctly caps at 20; rotating a spoofed XFF
per connection keeps all 60 open from the same real socket.

**Fix:** when `trustProxy`, trust only the hop the *proxy* adds: take the right-most XFF entry (or a
fixed number of trusted hops from the right), or better, read a proxy-set header the operator
controls (e.g. a dedicated `X-Real-IP`) and ignore client-supplied XFF. Document that `--behind-proxy`
requires a proxy that strips inbound XFF. Keep the cap on `req.socket.remoteAddress` as a backstop.

---

## MEDIUM-1 — Event budget is per-connection only; persistence appends without bound

**Location:** `src/relay/server.mjs`. The rate window lives on the connection object
(`c.window`, `c.count`); there is no global or per-IP event budget. Every accepted non-ephemeral
event is appended to the file (`persist(e)`), and the JSONL is only rewritten by `compact()` every
10 minutes.

**Attack steps:** open N connections (trivially unbounded via HIGH-2, or up to 20/IP otherwise) and
write 120 events/min on each → 120·N events/min accepted and 120·N lines/min appended to disk until
the next compaction.

**Impact:** memory grows to the 50k cap (≈ up to 50k × 16 KB ≈ 800 MB) and — worse, because it is not
capped between compactions — the on-disk JSONL grows one line per accepted event, a disk-exhaustion
path. Reaching the 50k in-memory cap also makes `store()` run a full O(n log n) sort of all events on
**every** subsequent insert (`[...events.values()].sort(...)`), compounding HIGH-1.

**PoC:** `poc-event-flood-persist.test.mjs` — one connection caps at exactly 120 accepted; a second
connection immediately gets a fresh 120; the persistence file grows by one line per accepted event.

**Fix:** apply the rate budget per source IP (correctly derived, per HIGH-2), not per connection; add
a global accept rate and a max persisted-bytes / max append-rate guard; make eviction use a
cheaper structure (e.g. a min-heap or insertion-ordered index) instead of sorting the whole Map.

---

## MEDIUM-2 — Resolver anti-spam keys on values that are fresh by design

**Location:** `src/resolver/bot.mjs` `onRequest()`:
```js
const recent = (perAuthor.get(r.pubkey) ?? []).filter(t => t > Date.now() - 60_000);
if (recent.length >= 5) return;            // "one board key, at most five requests a minute"
...
if (usedHashLocks.has(r.hashLock)) return; // "a hash lock seen before, not quoted"
```
Both keys are chosen by the requester. The honest client (`src/client/swap.mjs` `requestQuotes`)
already mints a **new** board key (`newBoardKey()`) and a **new** random hashLock per request, so an
attacker does the same: every request has a unique `pubkey` and a unique arbitrary 32-byte
`hashLock` (no preimage needed to publish a REQUEST). Neither guard ever fires.

**Impact:** each spam request, costing one cheap signed event, drives the resolver through risk
screening + price/inventory reads + an EIP-191 quote signature. Unbounded resolver work and quote
spam on the board; resolver-side CPU/credit exhaustion.

**PoC:** `poc-request-spam.test.mjs` — reproduces the two gates exactly and shows 500/500 fresh-key,
fresh-hashLock requests pass and would all be quoted within one minute.

**Fix:** rate-limit requests the resolver actually serves per connecting relay and globally (a token
bucket on total quotes/min), require a small proof-of-work or a short-lived requester reputation, and
treat the per-pubkey limit as advisory only. Do not rely on a self-chosen, intentionally-fresh value
for throttling.

---

## LOW-1 — Addressable events may be pinned up to 15 min into the future

**Location:** `src/relay/server.mjs` `MAX_FUTURE_SECONDS = 15*60`; `store()` replaces an addressable
event only by a strictly newer `created_at`. ANNOUNCE (`38171`) is addressable, and `created_at` is
**not** covered by the resolver's EIP-191 `announceMessage` (only `validUntil` is).

**Impact:** the holder of a resolver board key can publish an ANNOUNCE stamped up to 15 min ahead;
honest "now"-stamped updates to the same `(kind,pubkey,d)` cannot displace it on the relay until real
time catches up. This is limited to the key holder (the binding to the EVM key still holds, so a
third party cannot forge another resolver's entry), so impact is self-inflicted/availability-only.

**Fix:** reject addressable events whose `created_at` is in the future, or tie ordering to the signed
`validUntil` rather than the unsigned `created_at`.

---

## LOW-2 — Signed quote binds the IceRoot network only transitively

**Location:** `src/protocol.mjs` `quoteMessage()`. The EIP-191 quote text covers `evmChainId`,
`escrow`, `token`, both addresses, amounts, `hashLock`, `validUntil` and `request:<id>`, but **not**
`iceGenesis`. Chain binding to the IceRoot side is only via `requestId` (the request event id commits
to `iceGenesis` through its content).

**Impact:** currently safe because `requestId` is a SHA-256 event id and `readQuote` checks
`q.requestId === request.id`; a quote cannot be moved to a request on a different IceRoot network
(the id differs). It is a defense-in-depth gap: the quote's own signature is not self-describing for
the IceRoot network and relies entirely on the id binding.

**Fix:** include `iceGenesis` in `quoteMessage` (and in `announceMessage` already present) so the
signed quote is unambiguous standalone.

---

## INFO / attacks that did NOT hold up

- **Signature verification is sound.** `verifyEvent` recomputes the id from the canonical
  serialization (`eventId(e) !== e.id` rejects a mismatched id), enforces lower-case hex only
  (`/^[0-9a-f]{64}$/`, so upper-case is rejected), fixed `pubkey`/`sig` lengths, integer
  `created_at`/`kind`, and string-only tags, then runs BIP-340 Schnorr verify. Tampering content,
  tags, pubkey or sig all fail (confirmed by `test/board.test.mjs` and re-checked here). No id/sig
  confusion, no non-canonical-JSON bypass (both signer and verifier use the same `serialize`).
- **Board-key ↔ EVM-key binding holds.** `readAnnounce` requires `b.boardKey === e.pubkey` and an
  EIP-191 signature over `announceMessage` (which contains `board:<key>` and `evm:<addr>`). A
  different board key cannot claim another resolver's EVM address; a repost under a new board key
  fails the binding. `readQuote` likewise requires the quote's board pubkey to equal the announced
  one and the EIP-191 signature to recover the announced EVM address.
- **No cross-context EIP-191 reuse.** `announceMessage` and `quoteMessage` differ on a fixed second
  line (`"announce"` vs `"quote"`) and `PROTOCOL = "tidelock/1"` on the first; a quote binds
  `requestId`, `userEvm`, `userIce`, `token`, amounts and `hashLock`, so it cannot be replayed across
  users, markets, tokens, amounts or requests. Both differ structurally from any RLP transaction, so
  no reuse against an on-chain signature.
- **Board-key derivation is sound.** `keccak256("tidelock/board-key\n" + evmKey)` is one-way (a leaked
  board key does not reveal the EVM key) and yields an independent secp256k1 key used only for BIP-340
  Schnorr, while the EVM key signs only ECDSA/EIP-191 — different schemes, no shared-nonce malleability.
- **RelayPool does not trust relay content.** `#onMessage` re-verifies every EVENT and re-checks it
  against the subscription filters before delivery, and dedups by id, so a malicious relay cannot
  inject unmatched or invalid events, and cannot truncate honest results (EOSE is counted per relay).

**Observed inefficiency (INFO):** every delivered event is Schnorr-verified twice — once in
`RelayPool.#onMessage` and again inside `events.mjs` `body()` via `verifyEvent`. This doubles the
client's per-event cost and amplifies a quote/board flood (an attacker who learns a public
`requestId` can publish many cheaply-board-signed QUOTEs tagged `["e", reqId]`, each forcing the
subscribing client through two Schnorr verifies before it is dropped at the registry check). Verify
once and pass the parsed body on.
