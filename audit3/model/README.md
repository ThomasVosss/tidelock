# Explicit-state model of the Tidelock swap

A model checker in plain JavaScript (Node 22, no dependencies) for the cross-chain swap that
`src/client/swap.mjs` (the user) and `src/resolver/bot.mjs` (the resolver) run over IceRoot and
Ethereum. It explores every behaviour of the environment and of a dishonest counterparty within
stated bounds, checks four properties, and prints the shortest counterexample for each one that
fails. Every counterexample that the model reports against the code was then reproduced on the real
code (`poc-*.test.mjs`).

## Running it

```sh
node audit3/model/run.mjs list                       # the suites and their runs
node audit3/model/run.mjs one '{"flow":"buy","adversary":"user","stallSec":19800}'
node --max-old-space-size=3200 audit3/model/run.mjs suite bounds relays liveness e2e
node --max-old-space-size=3200 audit3/model/run.mjs suite lag   # re-checks the bounds with the finality lag free
node audit3/model/table.mjs                          # results/table.md from results/*.json
node --test audit3/model/poc-*.test.mjs              # the PoCs on the real code
```

`one` takes any field of `makeConfig` (`config.mjs`); the suites are resumable (runs already in
`results/<suite>.json` are kept; delete the file to start over). A full `suite bounds` run takes about 15
minutes and up to 3 GB of memory on one core.

| File | What it is |
|---|---|
| `config.mjs` | the protocol timing (DEFAULT_TIMING, or the e2e timing of `scripts/e2e.mjs`), converted to model units, and the bounds on the environment and the adversary |
| `model.mjs` | the transition system: chains, transactions, relays, board, the two parties' code, the adversary, the properties |
| `checker.mjs` | breadth-first search by tick, with budget subsumption, parent pointers and trace replay |
| `run.mjs` | the suites, the bisection of each bound, results/*.json |
| `table.mjs` | results/table.md: the properties x parameter ranges table, the states explored, every trace |
| `results/` | the raw results (`*.json`), the run logs, `table.md`. The JSON files and `table.md` are authoritative: `other.log` and the start of `bounds.log` include runs made before two corrections of the model (a BUY lock read as on chain in any state; both-honest losses labelled as L1), which were rerun |
| `poc-*.test.mjs`, `poc-lib.mjs` | the counterexamples reproduced on the real code |
| `findings.md` | the findings, with severity and fixes |
| `patches/` | the fixes as unified diffs against the current tree (not applied) |

## What is modelled

**Time.** One tick is `Q` seconds (600 s for DEFAULT_TIMING, 120 s for the e2e timing), shared by both
chains. Every transition is one tick, so the state graph is layered by time and the search keeps one
visited set per layer.

**IceRoot.** Heights in units of `Q/24` blocks (25 blocks at `Q` = 600 s). Each tick the chain adds
3 units (8 s blocks), 2 units (12 s blocks: 1.5x slower) or, while the stall budget lasts, 0 units.
The chain never runs faster than its slots (the status check refuses a tip ahead of the slots). The
finalized height trails the tip by `lagMin..lagMax` blocks, never decreases, and may freeze for a
finality stall of bounded total length. The hash-lock rules are those of
`heartwood-core/.../escrow/htlc.rs`: a lock needs `expiry >= height + minLockBlocks` (900 on the
test network); a claim is valid while the finalized height as of the parent block is below the
expiry; a refund once the finalized height reaches it. A transaction landing in a tick can land in
an early block (parent finalized = the old value) or a late one (the new value): both are explored.
The node API's `expiry_final` is `finalized >= expiry` (`api/src/controllers/locks.rs`).

**Ethereum.** Time in ticks; the escrow rules of `SwapEscrow.sol`: a claim strictly before the
expiry, a refund at or after it, a lock with an expiry 30 min to 7 days ahead. Confirmations are 12 s
blocks counted from the inclusion tick.

**Transactions.** An honest party's transaction is included within `iceDelaySec` / `evmDelaySec`
(at least one tick), or later by spending a censorship budget (`iceCensSec`, `evmCensSec`); an
IceRoot transaction waits for a tick with blocks. When it lands, the chain's rule decides; a refused
transaction is dropped and the party's code decides whether to send it again. The adversary's own
transactions land at once (it chooses when to send them).

**Relays.** Each honest party has `k` IceRoot relays, `adv` of them run by the counterparty, in
an order where the adversary's relay is listed first or last. The three read functions of
`src/iceroot/api.mjs` are modelled from their code:
- `readLockAgreed`/`statusAgreed` (agreement): the true view; a throw (any adversarial relay can
  disagree; honest relays can all be out, from the outage budget); `null` as soon as one relay
  answers 404; with every relay adversarial, a forged lock that passes every check;
- `readLockAny`: of the relays that answer, the first one showing the lock open, else the first
  answer; an adversarial relay answers open (with either `expiryFinal`), claimed, refunded or
  nothing;
- `statusAny`: throws when no relay answers.
An honest relay's tip may lag by `staleBlocks` (the status check accepts a tip up to 120 s old,
15 blocks).

**Board.** The TAKE message may be dropped; the resolver then finds the lock on chain through
relay 0 (`findUserLock`) within the quote's window. LOCKED messages are hints only; the user finds the
resolver's lock on chain. A quote that never arrives means no swap. Delays, duplicates and
reordering of board messages change nothing in either party's code beyond this (each message is
checked against chain state), so they are folded into "delivered within the window or not".

**Parties.** The honest user is `advanceSell` / `advanceBuy` with `act = { evm, iceSigner }` called
once per tick (as `scripts/e2e.mjs` does; the web page needs a click per action, which the downtime
budget covers). The honest resolver is `handleSell` / `handleBuy` with the tick's "done" rule, once
per tick. Downtime (`downSec`) is a budget of ticks in which a party does nothing; its state file
or record persists. `crashPersist` lets the buyer's page close between sending its ROOT claim and
saving the record (the window found in `iceClaim`).

**Adversary.** The dishonest counterparty may lock at any tick with any expiry the chain accepts
(a grid of every unit / tick from the minimum to past the honest value), claim whenever the chain
allows once it knows the secret (it learns it from the honest party's claim the moment that claim
is broadcast), refund whenever allowed, or do nothing. It also runs `adv` of the honest party's
relays and spends the censorship and outage budgets.

## Properties

- **S1**: at the end of the run (every lock closed, or the horizon, which lies past every expiry,
  stall, delay and resend period), the honest party has the swap at the quoted amounts or its own
  funds back. `S1-<party>`: it lost its side. `S1-<party>-stuck`: its own lock is still open at the
  horizon and its software never took it back (nothing is lost to the other side, but the software
  failed).
- **S2**: when the honest user first lets the secret out, the counterparty lock is safe to claim on
  the true state: SELL, the token lock is open with at least `revealMarginSeconds` left; BUY, the
  ROOT lock is open, final, with at least `finalityMarginBlocks` to its expiry.
- **S3**: when the honest resolver funds, the true state passes its own check: SELL, the user's ROOT
  lock is open, final, with `(expiry - tip) x 8 s >= evmShortSeconds + safetySeconds`; BUY, the
  token lock is open with `tokenLeft >= needed` and the ROOT expiry no later than the true tip plus
  `iceShortBlocks`.
- **L1** (both honest): every swap ends completed on both sides or refunded on both sides.
  `L1-mixed`: one side claimed, the other refunded. `L1-stuck`: a lock open at the horizon.

## Abstractions, and why each one keeps the result

1. **Discrete time** (`Q` = 600 s, 120 s for e2e). The bounds are exact to one tick; the constants
   of DEFAULT_TIMING are multiples of 600 s and of 25 blocks, except the tip spread (30 blocks)
   and staleness (15 blocks), which are rounded up to one unit.
2. **Block rate per tick**: 8 s or 12 s blocks, or none; the rates in between are averages over
   ticks. The model's resolution for the rate is one tick.
3. **Finality**: the lag takes its two extreme values each tick (monotone). A finality stall is one
   interval of bounded length, started where finality is within one tick of an open lock's
   expiry. Freezing right before the expiry is the adversary's best use of the budget for every
   deadline property here; `finStallAnywhere` lifts the restriction (much larger state space).
4. **One action per party per tick**: the honest reaction delay is at most one tick.
5. **A broadcast transaction stays in the pool** until it lands or the chain refuses it; the delay
   bound runs from the first broadcast. The code's resends (same nonce, higher fee on Ethereum;
   again every 30 s on IceRoot) are what keep it there. The model does not drop a transaction that
   its sender stopped resending, so a loss that needs such a drop (finding F5) is shown by its PoC,
   not by the model.
6. **Terms are right**: amounts, tokens, addresses and hash locks of each lock are those of the
   quote (the checks against wrong terms are exact comparisons, covered by `test/protocol.test.mjs`
   and the earlier reviews). The adversary varies only times and expiries.
7. **The first lock is made at the quote**: a later first lock is refused by both resolver paths
   (`lateBlocks` / `lockLateSlack`), which `firstLockDelaySec` models.
8. **Ethereum is final after the confirmations the code waits for**: reorganizations are outside
   this model (`audit2/chain` covers them).
9. **Prices, inventory, screening and quoting** are outside the model: the swap starts from a
   quote.
10. **The Ethereum RPC is honest.** Only IceRoot relays can lie (the only relays the task's
    adversary controls).
11. **Subsumption.** Two states equal in everything but the budgets (stall, finality stall,
    censorship, downtime, outage): the one with at least as much of every budget is kept. A larger
    budget only adds choices, so the kept state reaches every state the other can, with more budget
    left: reachability of a violation is unchanged.
12. **Adversary grids**: every expiry from the chain's minimum to past the honest value, in steps of
    one unit (25 blocks) or one tick.

## Reading the results

`results/table.md` has the table of properties x parameter ranges and every counterexample trace.
Each bound is the largest budget (in seconds) at which the target property holds and the smallest
at which it fails, found by bisection on a budget that is monotone (more budget, more behaviours).
The baseline for every bound: 8 to 12 s blocks, finality lag 100 blocks, transactions included
within one tick, two honest relays, no stall, outage or downtime; only the budget under test varies.
`results/lag.json` re-checks each bound with the finality lag free in 50 to 100 blocks.
