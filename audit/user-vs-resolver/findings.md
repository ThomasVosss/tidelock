# User-vs-resolver audit — Tidelock resolver bot

Target: `src/resolver/bot.mjs` (the market maker's automated counterparty), with `src/protocol.mjs`,
`src/board/*`, `src/iceroot/api.mjs`, `src/evm.mjs`, `src/risk.mjs`.

Method: each finding is reproduced against the **current, unmodified** source with a runnable PoC. A
shared harness (`harness.mjs`) starts, in one process: an in-process Hardhat EVM behind an HTTP JSON-RPC
endpoint, a fully scriptable **fake IceRoot node API** (so the test controls IceRoot state, height,
finality, latency and transaction admission — signed transactions are decoded with the real IceRoot
core and applied with fees), a real board relay, a controllable clock, and a real resolver started with
`startResolver` whose loop is parked so the test drives `tick()`. The attacker only ever publishes
signed board events and makes ordinary locks, i.e. everything a real user can do.

Run: `node --test audit/user-vs-resolver/*.test.mjs` (or one file at a time).

Severity summary:

| # | Sev | Title | PoC |
|---|-----|-------|-----|
| 1 | **Critical** | Reused-hashLock guard is a check-then-act race → resolver double-pays | `poc-duplicate-hashlock-double-pay.test.mjs` |
| 2 | **High** | Capital-free quote farming reserves all inventory → quoting DoS | `poc-inventory-grief-no-lock.test.mjs` |
| 3 | **Medium** | Quote honoured ~20 min past its signed `validUntil` → free option | `poc-stale-quote-free-option.test.mjs` |
| 4 | **Medium** | Inventory oversell: released at `validUntil+120`, honoured to `validUntil+1200` | `poc-oversell-inventory-double-allocation.test.mjs` |
| 5 | **Medium** | ROOT recipient (`userIce`) is never screened on a BUY | `poc-userice-screening-gap.test.mjs` |
| 6 | Low | `minConfirmations` in the example config is too low for reorg safety on a BUY | (analysis) |
| 7 | Info | `evmNow()` trusts the local clock (`Date.now`) for its own lock expiry | (analysis) |

---

## 1. Critical — reused-hashLock guard is a check-then-act race; resolver pays out twice for one lock

**Location:** `src/resolver/bot.mjs`, `onRequest()` lines 168–195 (specifically the gap between the
guard at line 178 `if (usedHashLocks.has(r.hashLock)) return …` and the commit at lines 190–191
`mine[r.id] = {…}; usedHashLocks.add(r.hashLock);`). The entry's inventory reservation and
`usedHashLocks` membership are written only *after* several `await`s (`risk.check`, `prices`,
`available`, `makeQuote`).

**Attack steps:**
1. Attacker publishes two REQUESTs that carry the **same `hashLock`** but are distinct events (two
   free board keys → different event ids, and the per-key rate limit does not apply).
2. Both `onRequest` invocations run concurrently. Both pass `usedHashLocks.has(hashLock)` (still
   false) and both compute `available()` on the full inventory before either reserves anything, so
   both pass the inventory check too. The resolver issues **two firm quotes for one secret**, exactly
   what README/line-178 claim is refused.
3. Both quotes are SELLs for the same `userIce` / amount / `hashLock`. The attacker makes **one** ROOT
   lock. `findUserLock()` (line 211, matches on sender+amount+hashLock) — or a TAKE per quote —
   attaches that single lock to **both** entries.
4. `handleSell` runs for each entry and locks the resolver's tokens **twice** for the user. The
   attacker claims both token locks (one secret), and the resolver can claim the single ROOT lock only
   once.

**Impact:** direct, repeatable loss. The resolver pays out `2 × tokenAmount` and receives `1 ×
rootAmount`; net loss ≈ one `tokenAmount` (up to `maxRoot` worth of ETH/USDC) per duplicated hash lock.
PoC output: paid out `0.0201 ETH` (= 2 × 0.0098), received exactly one 100-ROOT lock (minus the claim
fee).

**Why it holds:** the guard and the inventory reservation are not atomic with respect to the `await`s
between them, and the duplicate detector is keyed only on `hashLock` with no per-request reservation.

**Fix:** reserve synchronously before any `await`. On entry to `onRequest`, if
`usedHashLocks.has(r.hashLock)` return; otherwise `usedHashLocks.add(r.hashLock)` **immediately**
(before the first `await`), and likewise record a provisional inventory reservation keyed by `r.id`
before awaiting `prices`/`available`; roll both back if the request is later rejected. Additionally,
when attaching a user lock (TAKE or `findUserLock`), refuse a `lockId` already bound to another live
entry so one lock can never back two swaps.

---

## 2. High — capital-free quote farming reserves all inventory (quoting denial of service)

**Location:** `src/resolver/bot.mjs`: `committed()` lines 120–134 (a not-taken quote keeps reserving
inventory until `quote.validUntil + 120`), `available()` lines 136–140, the refusals at
lines 185–186 (`not enough …`), and the only throttle — the per-board-key rate limit at
lines 173–174 (`recent.length >= 5`).

**Attack steps:**
1. Attacker generates fresh board keys (free Nostr keypairs — Sybil) and from each publishes one
   max-size REQUEST. No IceRoot or EVM funds, no locks, nothing on chain.
2. Each request draws a firm quote that reserves its slice of inventory via `committed()`. A couple of
   `maxRoot` quotes exhaust the ETH book (the PoC drains 10 ETH with two 50 000-ROOT quotes).
3. Honest users now get `not enough ETH` and no quote, for `quoteTtlSeconds + 120` each round,
   renewed indefinitely at the cost of a few signed events.

**Impact:** sustained, essentially free denial of service on the resolver's core function (quoting).
The per-key limit is defeated by minting keys; even a single key suffices because each max quote
reserves a large slice and never risks capital.

**Fix:** do not let *un-taken* quotes reserve the full book. Options: cap total outstanding un-taken
reservations (e.g. a small fraction of inventory, or a max count), require a small proof-of-work or a
refundable on-chain intent before a firm quote reserves inventory, shorten the un-taken reservation
window drastically, and rate-limit by a scarce identifier (the user's EVM/IceRoot address or on-chain
activity) rather than the free board key.

---

## 3. Medium — a quote is honoured ~20 minutes past its signed `validUntil` (free optionality)

**Location:** `src/resolver/bot.mjs` `onTake()` line 202 and the tick loop line 400, both gate on
`quote.validUntil + timing.orderLockWindowSeconds`. `DEFAULT_TIMING.orderLockWindowSeconds` is
20 min (`src/protocol.mjs` line 34) and is added **on top of** `validUntil`.

**Attack steps:**
1. Attacker requests a quote; the resolver signs it valid for `quoteTtlSeconds` (PoC uses 60 s).
2. Attacker ignores the stated expiry, watches the market for up to ~20 min, and only if the price
   moves in its favour makes the first lock and TAKEs.
3. The resolver still attaches the lock and locks its own side at the stale quoted price (PoC: the
   resolver funded a quote **841 s** after its `validUntil`).

**Impact:** the resolver's real exposure per quote is `quoteTtlSeconds + orderLockWindowSeconds`, and
it cannot be reduced below `orderLockWindowSeconds` (~20 min) by lowering the TTL. On a volatile pair
this is a free ~20-minute option granted to every taker.

**Fix:** measure the first-lock window from the moment the quote was *taken*, not from `validUntil`;
or cap the honoured window at `min(validUntil, takenAt + orderLockWindowSeconds)` so a quote is never
honoured past its own signed validity plus a short grace. Re-price (or re-check against current price
with a tolerance) before locking when the quote is older than a threshold.

---

## 4. Medium — inventory oversell: reservation dropped at `validUntil+120` but quote honoured to `validUntil+1200`

**Location:** `src/resolver/bot.mjs`: `committed()` line 129 drops a not-taken quote at
`validUntil + 120`, while `onTake()`/tick (lines 202, 400) keep honouring it until
`validUntil + orderLockWindowSeconds` (1200 s). The two windows disagree by ~18 min.

**Attack steps (also reachable by honest traffic):**
1. Request A reserves the whole book. After ~200 s (past `validUntil+120`, well inside
   `validUntil+1200`), `committed()` treats A's inventory as free again.
2. Request B is quoted for the **same** inventory. Two firm quotes now total 2× the book, both still
   honourable.
3. Both takers lock their ROOT. The resolver funds one and silently fails the other with
   `not enough inventory to lock now`; that taker locked ROOT in good faith against a firm quote and
   must now wait out the refund.

**Impact:** the firm-quote guarantee is broken under normal timing; an attacker can deliberately make
the resolver renege on signed quotes (reputational / griefing, and wasted user capital/gas).

**Fix:** make the two windows identical. A quote should reserve inventory for exactly as long as it can
still be taken/locked (`validUntil + orderLockWindowSeconds`), i.e. `committed()` must use the same
bound as `onTake()`/the tick loop, not `+120`.

---

## 5. Medium — the ROOT-receiving IceRoot address is never screened (BUY)

**Location:** `src/resolver/bot.mjs` line 180 is the only screening call: `risk.check(r.userEvm)`.
`src/risk.mjs` understands EVM addresses only (lists, oracle, explorer, API). `r.userIce` is never
screened anywhere in the resolver, and the on-chain escrow oracle is EVM-only.

**Attack steps:**
1. On a BUY the user funds tokens from `userEvm` (screened) and the resolver sends ROOT to `userIce`.
2. An actor blocked on the EVM side funds from a fresh clean EVM address and nominates a
   sanctioned/blocked IceRoot address as the ROOT recipient. The quote passes (clean `userEvm`) and
   the resolver locks ROOT for the unscreened `userIce`. PoC: a listed `userEvm` is refused, yet ROOT
   is delivered to an unscreened IceRoot recipient when the funding EVM address is clean.

**Impact:** the resolver's screening can be side-stepped for the party that actually receives value on
a BUY; a compliance gap rather than a direct fund loss.

**Fix:** screen `userIce` as well as `userEvm` against an IceRoot-side risk source (and for a BUY
treat the ROOT recipient as the regulated counterparty). At minimum, refuse BUYs whose ROOT recipient
cannot be screened when `failClosed` is set, consistent with the fail-closed policy applied to EVM
checks.

---

## 6. Low — example `minConfirmations` is low for reorg safety on a BUY

**Location:** `config/resolver.sepolia.example.json` `evm.minConfirmations: 3`, used by
`resolverChecksUserEvmLock` (`src/protocol.mjs` line 200). The user's token lock on a BUY is the lock
the resolver relies on before locking ROOT; three confirmations on Ethereum is not reorg-safe. A deep
reorg that removes the user's token lock after the resolver locked ROOT leaves the resolver exposed
(its ROOT lock is out while the backing token lock vanished). Not a code defect — the check exists —
but the shipped example invites an unsafe deployment. **Fix:** document and default to a safer value
(finality-based, or well above typical reorg depth) and warn when configured low.

## 7. Info — `evmNow()` trusts the local clock for the resolver's own lock expiry

**Location:** `src/evm.mjs` `evmNow()` lines 347–351 returns `max(pendingBlock.timestamp, Date.now())`,
and `handleSell` uses it to set `check.evmExpiry = nowSeconds + evmShortSeconds` (the resolver's own
EVM lock expiry). A resolver host whose clock runs fast sets a later real expiry than intended,
slightly enlarging its own exposure window (bounded by the escrow's `MAX_DURATION` of 7 days). Minor,
and in the safe direction for counterparties; worth pinning expiry to chain time rather than wall
clock.

---

## Attacks that were tried and did NOT hold (resolver behaved correctly)

- **Reorged/early/non-final user lock (SELL).** `resolverChecksUserIceLock` requires
  `createdHeight <= finalizedHeight`; a non-final ROOT lock is rejected with "not final yet". The
  resolver never locks tokens against an unfinalized ROOT lock.
- **Wrong recipient / amount / asset / sender / hashLock on the user lock.** All rejected by
  `resolverChecksUserIceLock` / `resolverChecksUserEvmLock` (and `findUserLock` only matches on the
  exact sender+amount+hashLock before the full check runs).
- **Taking someone else's quote.** `readTake` requires `e.pubkey === request.pubkey`, so a third
  party cannot TAKE a quote issued to another board key.
- **Malformed / oversized / non-integer / negative / scientific-notation amounts.** Stopped by
  `checkRequestShape` (`isUint` regex) and the relay's `verifyEvent` + `MAX_CONTENT`/payload caps; no
  crash or state poisoning observed.
- **Revealing the secret at the last second.** In both directions the resolver's claim target is the
  long lock (SELL: the 8 h ROOT lock; BUY: the 8 h token lock), so a late reveal still leaves it ample
  time; the state machine prevents claim+refund overlap on either chain.
- **Refund vs claim double-spend.** On-chain state (`State.Open` guard on `claim`/`refund`, and the
  IceRoot lock state) makes a claimed lock un-refundable and vice-versa; the resolver's branches
  mirror this.
