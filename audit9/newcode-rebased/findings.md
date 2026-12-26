# Round 9 findings re-checked on r13

The changes to start-up recovery in r13 are kept as they are. The patches below add to them rather
than replace them. Every PoC runs in process. Run them one file at a time with `sh run.sh`.

| # | On r13 | PoC | Patch (against r13) |
|---|---|---|---|
| J-1 (High): a state copy taken between the quote and our lock forgets the lock | **Fixed.** r13 adopts its own lock before running the checks for a new lock, and searches for the user's lock after the quote has ended | `poc-1` now fails: the lock is claimed | – |
| J-1, refund-only part (Medium): the user took its own lock back during an outage, and our lock is never refunded | **Still there**, for purchases and sales | `poc-1c` passes on r13 | `01-recovery-follows-refund-only-swaps.diff` |
| J-2 (Medium): recovery re-reads the whole history before the steps of every tick | **Still there, and wider.** Any relay error on any journal line now marks the pass incomplete. With 600 old purchases and one relay down: about 600 requests and about 5 s before every tick. Behind a limit of 50 requests per 10 s, a due sale claim was not sent within 8 ticks | `poc-4` passes on r13 | `04-recovery-beside-the-loop.diff` (applies on top of 01) |
| J-4 (Medium): IceRoot writes are not serialized, so a ROOT lock that loses its nonce never lands | **Still there** | `poc-3` passes on r13 | `03-iceroot-writes-one-at-a-time.diff` |
| J-6 (Low): ids of recovered swaps keep only a prefix of the lock id | **Fixed** (r13 uses whole ids) | `poc-5` now fails | – |

## Patches

**01: follows swaps that only need our refund.** This adds to r13's design: the journal names the
user's lock, and that lock is read directly.
- Purchase: our ROOT lock is still open, and the user's escrow lock (the one the journal names) is
  closed. The swap is followed, and the ROOT lock is refunded at expiry.
- Sale: our escrow lock is still open past its expiry, and no ROOT lock is left open. The swap is
  followed for the refund alone. After expiry the user can no longer claim, so no secret can come
  from our lock.

**04: runs recovery beside the loop.** Steps never wait for it.
- One pass runs at a time. The first 50 reads of a pass are not slowed, so a short pass (a fresh
  start, or one late lock of ours) completes at once. After that, one read every 500 ms
  (`recoveryReadDelayMs`), newest first.
- An incomplete pass is retried after 15 s (`recoveryRetryMs`). A pass that threw is retried at the
  next tick.
- Locks with every leg closed for more than a day are written to an append-only `<state>.closed` file
  and skipped from then on.
- r13's `watchedFrom` and `watchOwnLocks` are kept unchanged. A pass is still marked complete, and the
  watching starts, exactly as in r13.
- At start-up the first pass gets up to 20 s before the loop begins.
- A pass never writes the state file after `stop()`.

**03: one IceRoot write at a time.** `iceSend` and `signAndSubmit` apply to locks, claims, resent
claims and refunds. The nonce is read, the transaction signed and submitted in one turn. Still open:
a ROOT lock whose nonce is used outside this process is never declared dead.

## Verification (on scratch copies)

- **`npm test`:** 82 of 82 pass on r13 + 01, r13 + 03, r13 + 01 + 04 (run twice), and r13 + 01 + 04 + 03
  (run twice). The chaos round's `test/recovery.test.mjs` and `test/rollback.test.mjs` are among them.
  A draft of 04 with no unpaced burst failed `test/recovery.test.mjs`, test 1: a late lock had to wait
  for the paced pass. The burst fixes that.
- **`audit8/chaos`:** it holds no in-process tests. `scenario.mjs` and `chaos.mjs` need an IceRoot
  devnet, which this round may not start, so they were not run.
- **PoCs:**
  - r13: `run-r13.log`. poc-1c (both tests), poc-3 and poc-4 pass; poc-1 and poc-5 fail (fixed in
    r13).
  - Patched: `run-patched.log`. All 7 tests fail, each at its asserted step. With patch 04 the due
    claim goes out at the first tick.
- **Earlier rounds:** the proofs of concept of rounds 7 and 8 (`audit7/regressions`,
  `audit8/invariants/poc-*`, 22 tests) give the same results on r13 and on the patched copy.
- **poc-4 timing:** part 2 is timing-dependent. It now asserts that the claim waits more than 2 ticks;
  on r13 it did not go out within 8 ticks in 3 of 3 sequential runs. A parallel run changes the
  timing, so run it alone.
