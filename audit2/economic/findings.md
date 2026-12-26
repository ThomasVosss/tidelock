# Economic / market-microstructure audit (round 2) — Tidelock resolvers

Target: the resolver (market maker) in `src/resolver/bot.mjs`, with `src/protocol.mjs`,
`src/client/swap.mjs`, `src/board/*`, `src/iceroot/*`, `contracts/SwapEscrow.sol`.
Angle: free-option / adverse-selection, griefing and throughput attacks that extract value from an
honest resolver or deny it service at low cost, quantified with numbers.

Method: PoCs run the real resolver against the project's own harness (an in-process EVM, a scriptable
fake IceRoot node whose state/height/finality the test drives, and a real board relay). The attacker
only ever does what any user can: publish signed board events and make ordinary locks. Pure
simulations (`sim-*.mjs`) value the options with a GBM model; nothing in `src/` was changed.

Run:
```
node --test audit2/economic/poc-*.test.mjs      # PoCs (each file is isolated in its own process)
node audit2/economic/sim-free-option.mjs        # free-option valuation
node audit2/economic/sim-price-feed.mjs         # feed-manipulation numbers
```
(The harness's default config lists public relays/endpoints it cannot reach offline; those proxy
warnings are harmless — the in-process relay and fake IceRoot node are what the PoCs use.)

ROOT/ETH volatility is taken at 100–200 % annualised (a small-cap token). The default resolver
spread is 98e12 / 102e12 per ROOT ≈ **2 % each side**. IceRoot fees, signed offline by the real
core: **lock 1.0383 ROOT, claim 0.00744 ROOT, refund 0.00694 ROOT** (`iceFees()` in `lib.mjs`).

## Severity summary

| # | Sev | Title | PoC / sim |
|---|-----|-------|-----------|
| E-1 | **High** | Phantom-TAKE ties up ~all inventory with no capital and no lock (defeats `maxUntakenShare`) | `poc-phantom-take-dos.test.mjs` |
| E-2 | **High** | Withheld first lock = multi-hour free option; quote funded at stale price, never re-checked | `poc-free-option-sell.test.mjs`, `poc-free-option-buy.test.mjs`, `sim-free-option.mjs` |
| E-3 | **High** | Unbounded, unsanitised HTTP reference feed → price-oracle manipulation; fixed pricing → free sniping | `sim-price-feed.mjs` (analysis) |
| E-4 | **High** | Global quote-budget / inventory DoS from free Sybil identities — denies service for ~free | `poc-budget-dos.test.mjs` |
| E-5 | Medium | BUY fee-griefing: resolver pays ~1.04 ROOT lock fee per abandoned swap; attacker pays none | `poc-buy-grief-fees.test.mjs` |
| E-6 | Medium | `minRoot` (10 ROOT) too low vs the ~1 ROOT IceRoot lock fee — ≥10 % of a minimum order | analysis |
| E-7 | Low | 2 % quote-deviation band lets the best-ranked resolver skim up to 2 % (bait-and-switch) | analysis |
| E-8 | Low/Info | One-sided flow drains one leg of inventory; combinable with E-1 to force a side offline | analysis |

The root cause shared by E-1 and E-2 is one line of control flow: the honoured-window check
`nowS() > quote.validUntil + orderLockWindowSeconds` is evaluated **only before** `e.userLock` is
set (`bot.mjs` lines 157, 280, 493). The instant a TAKE records a `userLock`, the entry leaves every
time bound and every `maxUntakenShare` bound, and the resolver will fund its side at the frozen
quoted price whenever the first lock appears — with **no re-pricing** (`handleSell`/`handleBuy` use
`o.tokenAmount` verbatim). A TAKE is accepted without the named lock existing (`onTake` checks only
time + id-uniqueness), and lock ids are predictable before broadcast (IceRoot lock id = signed-tx
id; escrow lock id = hash of nonce+terms, `predictLockId` in the harness).

---

## E-1 — High — phantom-TAKE inventory lock-up (capital-free, indefinite)

**PoC:** `poc-phantom-take-dos.test.mjs` — *passes* (attack succeeds).

**Mechanism.** `onTake()` sets `e.userLock = lockId` after checking only `validUntil+grace` and that
no other live entry uses that id; it never reads the chain. `committed()` then counts the entry in
the **taken** bucket (`e.userLock` truthy), which is bounded by neither `maxUntakenShare` (that bound
applies only to `!e.userLock` entries) nor any deadline — the release path in `tick()` (line 493)
fires only while `!e.userLock`. So a TAKE with a random/predicted id converts an untaken reservation
(capped at 50 % of the book) into a taken one (uncapped, permanent).

**Numbers (PoC output).** Against a 10 ETH book, 5 phantom TAKEs of 20 000 ROOT each reserved
**9.8 ETH (98 %)** of the book; **0** on-chain locks and **0** IceRoot transactions were ever made.
A subsequent honest 5 000-ROOT seller (~0.49 ETH) got **no quote**. After advancing **24 h**, all 5
reservations were still live. Cost to attacker: 5 signed Nostr events + 5 TAKE events. Loss to
resolver: its entire quoting capacity until it is restarted (reservations also survive restart —
they are in the state file).

**Severity: High** — capital-free, permanent, and it specifically defeats the `maxUntakenShare 0.5`
mitigation that round-1 H-5 introduced.

**Fix / parameters.**
- A recorded `userLock` must be **confirmed on chain within a deadline** or the reservation is
  released and the entry dropped: `takenAt + firstLockDeadlineSeconds`, recommend
  **`firstLockDeadlineSeconds = 180`** (IceRoot finality ~10 min argues for ≤ ~15 min absolute). Add
  the deadline check to the `e.userLock && !e.myLock` path, not only the pre-TAKE path.
- Count **taken-but-unfunded** entries against a bound too (e.g. fold them into the `untaken`
  accounting until `e.myLock`/on-chain-confirmed), so a TAKE cannot escape `maxUntakenShare`.
- Require a **small refundable on-chain intent or deposit** before a firm quote reserves inventory
  (see E-4) — this is the general cure for "free identity reserves scarce resource".

---

## E-2 — High — withheld first lock is a multi-hour free option, funded at the stale price

**PoC:** `poc-free-option-sell.test.mjs`, `poc-free-option-buy.test.mjs` — both *pass*.

**Mechanism.** Because the entry has no post-TAKE deadline and the quoted amount is never
re-checked, a taker TAKEs within the window with the id of a lock it has **signed but not
broadcast** (SELL: IceRoot lock, id = signed-tx id; BUY: escrow lock, id predicted from
nonce+terms), then watches the market and broadcasts the first lock only if the price has moved in
its favour. When it does, the resolver funds its side **at the price quoted hours earlier**.

**Numbers (PoC).** SELL: the resolver locked **0.098 ETH** for a 1000-ROOT order **21 600 s (6 h)**
after the quote's `validUntil`, at the stale price. BUY: the resolver locked the full **1000 ROOT**
against 0.102 ETH quoted 6 h earlier. After funding, the classic HTLC free option (choose whether to
claim during the resolver's 3 h lock) is *still* available on top.

**Valuation (`sim-free-option.mjs`,** expected resolver loss per quote = option value handed out, as
% of notional, optimal-exercise column):**

| σ (annual) | 3 h (lock only) | 6 h (withheld) | 9 h (withheld + 3 h lock) |
|---|---|---|---|
| 100 % | 1.22 % | 1.81 % | 2.25 % |
| 150 % | 1.92 % | 2.81 % | 3.46 % |
| 200 % | 2.65 % | 3.84 % | 4.75 % |

At **σ ≥ 150 %** the option the resolver gives away on the 6–9 h horizon (**2.8–4.8 %**) **exceeds
its 2 % spread**: a taker who completes only the swaps that moved its way extracts more than the
resolver earns on two-way flow, i.e. the desk bleeds on net. Even the irreducible 3 h HTLC option is
1.2–2.7 %, a large fraction of the spread.

**Severity: High** on any volatile pair.

**Fix / parameters.**
- Measure the first-lock window from **`takenAt`, not `validUntil`**, and keep it short:
  `firstLockDeadlineSeconds = 180` (shares the E-1 fix).
- **Re-price before funding.** Before the resolver makes its own lock, re-evaluate the current price
  and refuse (or re-quote) if the quoted `tokenAmount` is now worse than
  `currentPrice ± repriceToleranceBps`. Recommend **`repriceToleranceBps = 50`** (0.5 %) and
  automatic refusal beyond it. This caps the option at `firstLockDeadlineSeconds` of drift.
- **Charge a per-swap option premium** sized to the honoured horizon: set the effective spread
  `≥ 0.4·σ·√(T_honoured) + feeLoad`. With `firstLockDeadlineSeconds = 180` and the 3 h lock,
  `T ≈ 3.05 h`; at σ = 150 % that floor is ~1.9 %, so keep **total round-spread ≥ ~4 %** (≥ 2 % per
  side) *and* shorten T as above — the two together, not either alone.
- Optionally shorten the resolver's own lock: `evmShortSeconds`/`iceShortBlocks` are the irreducible
  option; 3 h is generous given ~10 min finality. 90 min still leaves a wide safety window and
  roughly halves the lock-only option value.

---

## E-3 — High — reference price feed is unbounded, single-source and unsanitised

**Sim:** `sim-price-feed.mjs` (analysis + numbers).

**Mechanism.** `prices()` for an HTTP market does
`ref = BigInt((await fetch(url)).json()[field]); sell = ref*(1-spread); buy = ref*(1+spread)`. One
endpoint, one number. There is **no** median of several sources, **no** TWAP, **no** sanity bound
against the last value, **no** staleness/jump guard, and the quote built from it is then honoured for
`quoteTtl + grace` (and, via E-2, longer). If that endpoint is a thin DEX spot price or anything the
attacker can influence, the attacker pushes `ref` for one block, takes the whole `maxRoot` side of
the quote at the moved price, and lets the feed revert.

**Numbers.** Per unit of notional, attacker net profit = `feedPush − spread`: a **5 %** push nets
**3 %**, a **10 %** push nets **8 %**, repeatable per quote. With **fixed** pricing the same adverse
selection is free whenever the true market has moved past the stale fixed price by more than the
spread — i.e. the resolver is continuously sniped by informed flow (this is E-2 without even needing
to withhold).

**Severity: High** where an HTTP feed is used against a manipulable/thin source; Medium for a deep,
trusted feed. Fixed pricing is High for any actively traded pair.

**Fix / parameters.**
- Require **≥ 2 independent price sources** and take the **median**; reject if they disagree by more
  than `maxFeedDisagreementBps = 100`.
- **Staleness bound**: reject a feed value older than `maxFeedAgeSeconds = 30`; **jump bound**:
  reject/clamp a move larger than `maxFeedJumpBps = 300` vs a short EMA/TWAP, and widen the spread
  (back off) instead of quoting through a suspected spike.
- Prefer a **TWAP/EMA** (e.g. 5–15 min) as the quote base rather than instantaneous spot.
- Set the quote spread no tighter than the feed's own uncertainty + the E-2 option floor.

---

## E-4 — High — free-identity Sybil DoS on the global quote budget and inventory

**PoC:** `poc-budget-dos.test.mjs` — *passes*.

**Mechanism.** The only global throttle is `maxQuotesPerMinute` (default 30). The per-user throttles
(`maxRequestsPerUser`, per-board-key) key on values the requester mints for free (board keys and the
user's own EVM/IceRoot addresses — round-1 M-8 moved the key off board-key to address, but addresses
are still free to generate). One request from each of 30 fresh identities consumes the whole minute
budget; honest users then get `quote budget for this minute used up`.

**Numbers.** 30 capital-free requests saturate the budget; the honest user got **no quote**. To deny
service for an hour: sustain ≥ 30 requests/min for 60 min = **1 800 signed events/hour**, a few
hundred KB of traffic and microseconds of CPU. The relay's per-IP cap (120 events/min) is far above
the 30/min needed and does not help; a single IP suffices. Combined with E-1, the same requests also
exhaust inventory, so even raising the budget does not fix it.

**Severity: High** — essentially free, sustained denial of the resolver's core function.

**Fix / parameters.** Rate-limit by a **scarce** identifier, not a free one:
- Require a **small refundable on-chain deposit or a proof of recent on-chain activity** before a
  firm quote is signed/reserves inventory (the deposit also fixes E-1/E-2's "withhold" by giving the
  resolver something to keep if the first lock never lands). A deposit of a few % of the order,
  slashed on a no-show, makes DoS and the free option cost real money.
- Add a lightweight **proof-of-work** on the REQUEST (a few hundred ms) so a burst is not free.
- Keep `maxQuotesPerMinute` but add a **per-source-subnet** and a **global inventory-reservation**
  cap; make `maxUntakenShare` and the E-1 taken-bucket bound the real limiters, not the budget.

---

## E-5 — Medium — BUY fee-griefing (asymmetric ROOT-fee bleed)

**PoC:** `poc-buy-grief-fees.test.mjs` — *passes*.

**Mechanism.** On a BUY the resolver locks ROOT on IceRoot (fee **1.0383 ROOT**) and, if the user
never claims, refunds it (fee **0.00694 ROOT**). The attacker only touches Ethereum — its token lock
is returned in full on refund — so it pays **no ROOT fee at all**, just EVM gas on a lock it gets
back and some capital tied up for the lock's lifetime.

**Numbers.** For `minRoot = 10 ROOT`, the resolver burns **1.0452 ROOT ≈ 10.5 % of the order** in
non-recoverable fees per abandoned BUY, plus the opportunity cost of ROOT locked for the 3 h window.
Repeatable; bounded per round but strictly extractive.

**Severity: Medium** (attacker needs gas + short capital lock-up, so not free, but the fee asymmetry
is large at small sizes).

**Fix / parameters.** Raise `minRoot` (E-6) so the lock fee is a small fraction; require the E-4
deposit so a no-show forfeits at least the resolver's fee; optionally delay the resolver's ROOT lock
until the user's token lock has more confirmations and track per-address abandon rates
(reputation) to stop serving repeat no-shows.

---

## E-6 — Medium — `minRoot` far too low relative to the IceRoot lock fee

At `minRoot = 10 ROOT` the ~1.04 ROOT lock fee is **10 %** of a minimum order; even on an honest BUY
the resolver's spread (2 %) does not cover the fee it pays to lock. Recommend
**`minRoot ≥ 250 ROOT`** (lock fee ≤ ~0.4 % of notional), or better, make the party that triggers the
costly lock bear its fee in the quoted amount. Dust below `minRoot` is already refused, so this is
purely a floor/economics change, not a safety one.

---

## E-7 — Low — 2 % deviation band permits top-of-book skim

`maxQuoteDeviationBps = 200` lets a resolver's firm quote be 2 % worse than the price it announced.
The client sorts by best `tokenAmount`, so a skimming resolver only wins when it is already the best
quote available — then it can quietly take up to 2 % versus its own advertised price. Low impact
(the user still beats every other quote), but tighten to **`maxQuoteDeviationBps = 50`** and have the
client prefer the announced-price resolver when firm quotes are within a hair of each other.

## E-8 — Low/Info — one-sided-flow inventory drain

Directed flow (all buys or all sells) drains one leg; the resolver then advertises `maxRoot = 0` on
that side (`announce()` already handles this), so it is self-limiting rather than a loss. It becomes
a denial lever only in combination with E-1 (phantom-reserve one leg). Mitigation is inventory
rebalancing / skewing the spread by inventory imbalance (`buy`/`sell` prices as a function of
`rootBal` vs `tokenBal`), which also improves pricing generally.

---

## What held up

- **Escrow invariants.** Nothing here moves value out of `SwapEscrow`; every attack is about the
  resolver's *decision* to lock, never about the contract paying the wrong party. The round-1 escrow
  guarantees (claim pays only the recipient, refund only the sender, caps, screening) are untouched.
- **The duplicate-hashLock double-pay (round-1 C-1)** is fixed: a reused hash lock is reserved
  synchronously before the first `await` and one lock id backs one swap. The reused-hashLock harness
  test still refuses the second quote; E-1/E-2 do not rely on hash-lock reuse.
- **Secret safety.** The user side still simulates the claim before revealing, cross-checks a second
  node, and never reveals with too little time left — none of these economic attacks coerce a secret.
- **Relay limits** (per-IP events/REQ, total budget, XFF handling) held; E-4 bypasses them by
  attacking the resolver's own 30/min budget and inventory, which the relay does not gate.
- **Quote/announce signatures and the board-key↔EVM binding** held: every forged-attribution and
  cross-context replay path is still refused, so the attacks here use only the attacker's *own*
  valid signed events.

## Recommended parameters (summary)

| Parameter | Now | Recommend | Why |
|---|---|---|---|
| post-TAKE first-lock deadline | none | `firstLockDeadlineSeconds = 180`, absolute ≤ 15 min | kills E-1 persistence and E-2 withholding |
| re-price before funding | none | `repriceToleranceBps = 50`, refuse beyond | caps the E-2 option to minutes of drift |
| taken-but-unfunded accounting | uncapped | count against `maxUntakenShare` until on-chain-confirmed | closes E-1 |
| refundable quote/intent deposit | none | a few % of order, slashed on no-show | general cure for E-1/E-2/E-4/E-5 |
| REQUEST proof-of-work | none | ~100–300 ms | raises E-4 cost |
| price feed sources | 1, raw | ≥ 2, median; TWAP base | E-3 |
| `maxFeedAgeSeconds` / `maxFeedJumpBps` / `maxFeedDisagreementBps` | none | 30 / 300 / 100 | E-3 staleness, spike, disagreement |
| round-trip spread | ~4 % (2 %/side) | keep ≥ ~4 %, and ≥ `0.4·σ·√(T_honoured)` | E-2 option premium |
| `iceShortBlocks` / `evmShortSeconds` | 3 h | consider 90 min | halves the irreducible HTLC option |
| `minRoot` | 10 ROOT | ≥ 250 ROOT (or charge lock fee to taker) | E-5/E-6 fee economics |
| `maxQuoteDeviationBps` | 200 | 50 | E-7 |
| inventory-skewed pricing | no | yes | E-8 + better quotes |
