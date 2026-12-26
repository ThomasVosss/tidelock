# Regression hunt on r9

Targets: the start-up recovery of swaps missing from the state (C-1), restore from a backup and
send from the test key (B-1 to B-6), the purchase captions built on `rec.resolverLockHeight`, and the
round-5 patches together. Every PoC is in-process (Hardhat in memory, the fake IceRoot node and the
board relay of `test/helpers/resolver-harness.mjs` on ephemeral ports, or the fake page of
`audit6/restore/lib.mjs`); no devnet, no network. Each PoC asserts the bad behaviour: it passes on
r9 and fails with the patches.

Run one: `node --test audit7/regressions/poc-<n>-*.test.mjs` from the r9 root.

## Findings

| # | Severity | Kind | Finding | PoC | Patch |
|---|---|---|---|---|---|
| N-1 | Medium | real | Start-up recovery reads (escrow locks of ours not in the state) x (open ROOT locks sent to the resolver), one IceRoot request each, before the loop starts | `poc-4-recovery-start-cost` | 01 |
| N-2 | Medium | needs a state rollback | Purchase recovery follows the first escrow lock to the resolver with the journaled hash lock: a decoy of 1 wei sent first by the buyer is claimed, the real lock never is | `poc-1-recovery-buy-decoy-lock` | 01 |
| N-3 | Medium | needs a state rollback | Sale recovery follows the first open ROOT lock to the resolver with the hash lock: a 1 ROOT decoy sent first by the seller is claimed, the real lock is refunded to the seller | `poc-2-recovery-sell-decoy-lock` | 01 |
| N-4 | Medium | needs a state rollback | Recovery runs once and only logs its errors: one failed log query at start, or the first relay answering 404 for the journaled lock, drops the swap for good | `poc-3-recovery-once-one-relay` (2 tests) | 01 |
| N-5 | Low | UI | Purchase: a final ROOT lock with too little time left is captioned "Nothing is wrong ... final on IceRoot: claim below" with no reason; a swap lost for good (claim never landed, ROOT lock expired, tokens taken) is captioned the same, for ever | `poc-5-buy-caption-too-little-time` (2 tests) | 02 |
| N-6 | Low | UI | A purchase that can no longer end keeps the B-6 guard on: Send and "max" from its test key are refused for good | `poc-6-send-blocked-by-dead-purchase` | 02 |

### N-1 Start-up recovery cost (real)

`recoverFromChain` takes every escrow `Locked` event with the resolver as sender whose hash lock is
not in the state and not refunded. Finished swaps leave the state after 30 days, so after a month
that is every finished sale (its lock is claimed, state 2, which passes the filter). For each of
them it walks the whole list of open ROOT locks sent to the resolver and reads each one with
`/lock`, although the list entry carries the hash lock. Open ROOT locks to the resolver cost anyone
one fee each and come back at their expiry; sales can be added by trading at the minimum size.
The start awaits all of it before `pool.ready()` and the loop, so no claim or refund of a live
swap goes out meanwhile. The PoC: 8 old sales, 100 dust locks, 20 ms per request: 803 requests, 18 s.
500 sales and 5 000 dust locks is 2.5 million requests at every start (hours at public relay rate
limits, longer than the claim margins of swaps in flight). The lock cache (1.5 s, 500 entries) does
not help once a pass is longer than 1.5 s.

### N-2 / N-3 Recovery follows a decoy (needs a rollback)

The counterparty picks the hash lock, and nothing stops it from sending more than one lock with it.
Recovery keys on the hash lock only and takes the first match (`theirs.find`, `break`), whatever
its sender or amount. Purchase: the buyer locks 1 wei to the resolver with the hash lock, then the
real amount, and takes the quote with the real lock. Normal operation is not affected (the take and
the amount check name the real lock). After a rollback to a copy older than the quote, recovery
follows the decoy; the buyer has claimed the ROOT; the resolver claims 1 wei; the buyer refunds the
real lock at its expiry. A decoy that is refunded or claimed instead makes recovery skip the hash
lock altogether (`u.state !== 1` then `continue`). Sale: the same with a 1 ROOT lock sent before the
real one; the seller is paid in tokens and refunds its real ROOT lock. The precondition is the one
C-1 was fixed for (a restore from an older copy, or the `.bak` fallback); planting the decoy costs a
fee and is free to repeat on every swap, waiting for a rollback.

### N-4 Recovery is one-shot and single-relay (needs a rollback)

`await recoverFromChain().catch(log)` at start, never again. Any throw (an `eth_getLogs` timeout, all
relays failing `incomingHashLocks`) ends the pass, and the swaps it did not reach are never
followed. Inside, reads use `firstOk`, the first relay that does not throw: a relay that answers
404 (lagging, or lying) is a successful `null`, so the journaled ROOT lock is "not found" and the
purchase is skipped; `full.state === "refunded"` from that one relay does the same. This is the
single-relay decision M-1, R-2 and S-1 removed elsewhere.

### Patch 01 (`patches/01-recovery-every-candidate-every-relay-retried.diff`, src/resolver/bot.mjs)

- every open escrow lock to the resolver with a journaled hash lock, and every open ROOT lock to the
  resolver with the hash lock of one of its escrow locks, becomes a recovered swap of its own (id
  `recovered-<hash lock>-<lock>`): the real lock is claimed whichever comes first; the decoys are
  claimed too (they only add to the resolver's funds);
- locks are read from every relay; "refunded" skips only when every relay says so; a failed read or
  a throw leaves the pass incomplete, and `tickInner` runs it again until a pass completes; a pass
  looks again at swaps an earlier pass recovered, so a decoy seen first never hides the real lock;
- open incoming ROOT locks are listed from every relay once per pass and indexed by their hash lock
  (`/lock` only for candidates, or for an entry listed without its hash lock);
- a recovered swap is marked `posted` (it has no board request; r9 publishes a LOCKED message for
  `recovered-...` with no `p` tag on every pass until a relay accepts one);
- `handleSell` ends a swap whose token lock is refunded even when the refund was sent by another
  recovered swap sharing that lock (it otherwise stayed open for ever).

With it the four PoC files fail at their assertions; `npm test`: 76 of 76 pass.

### N-5 / N-6 Purchase captions and the B-6 guard

`advanceBuy` sets `rec.resolverLockHeight` before the check and, on "too little time", sets no
`why`: the step says "Checking the resolver's ROOT lock." and `buyWait` says "Nothing is wrong: as
soon as it is final, a Claim button appears here. The resolver's lock is final on IceRoot: claim
below." The page itself never claims such a lock (the button re-runs the check, and the desktop
wallet instructions show the secret only on `ready_to_claim`), but a desktop-wallet user who kept
the backup holds the secret, and is told to claim a lock the page has judged too late: a claim that
misses the expiry still reveals the secret, the resolver takes the tokens and refunds its ROOT. The
sale side already says "Not claiming: too little time left to claim safely: wait for the refund".
A purchase whose claim never landed before the ROOT lock expired, with the tokens taken by the
resolver, has no branch: it stays `resolver_locked`, "Checking the resolver's ROOT lock.", "Nothing is
wrong", for ever; and as its secret is out, `keyDuties` (B-6) refuses every Send and "max" from the
test key for good.

Patch 02 (`patches/02-buy-late-lock-and-failed-swap-said.diff`, src/client/swap.mjs, web/app.mjs):
"too little time" is said in words ("Do not claim it, here or in a wallet: your tokens come back to
you after your own lock expires") and kept as `rec.claimBlocked`; a purchase with the secret out,
the token lock claimed and the ROOT lock refunded or past a final expiry, on every relay's agreed
read, ends as `failed` with its reason; `buyWait` shows the reason for both instead of the
countdown; `keyDuties` does not count `failed` swaps. The shipped page must be rebuilt (`npm run
build`, G-6). With it the two PoC files fail; `npm test`: 76 of 76 pass.

The two patches touch different files and apply together.

## Theoretical (no PoC, or no loss found)

- T-1 Sale recovery lists incoming locks through `incomingHashLocks`, which stops at 5 000: anyone
  can push the real ROOT lock past it with open dust locks (fees only, refunded at expiry). Patch 01
  does not change that. A full fix is to journal the user's ROOT lock id of a sale (next to the hash
  lock) before the tokens are locked, as purchases already are.
- T-2 Stale `.lock` takeover (G-1) is read pid, check, `unlink`, `open wx`: two processes that start
  at the same moment on a stale lock can both pass the check, and the second `unlink` removes the
  first one's fresh lock: two resolvers on one state file (O-4). Cannot happen inside one process
  (the sequence has no await). A takeover by `rename` of the stale file to a unique name, then
  `open wx`, or an OS lock (`flock`), closes it.
- T-3 The sale's lock nonce (`e.lockNonce = inPool`) is read outside the Ethereum write queue (G-7):
  a claim of another swap queued in between takes that nonce first; the lock is then refused as
  underpriced (safe: the recorded-nonce logic retries), or, if fees rose meanwhile, replaces the
  claim (the claim is detected as missing and sent again; the 12 h token lock leaves time). No loss
  found.
- T-4 A purchase backup is offered only while the secret is private, so a restored purchase whose
  earlier claim reached a relay but never landed counts the secret as private; with too little time
  left the page then does not claim again although a relay holds the secret. The restore cannot see
  a claim that never landed; inherent to backups made before the claim.
- T-5 `keyDuties` keeps two transfer fees per open swap of the key as a stand-in for its claim or
  refund fee; a claim fee above twice the transfer fee would not be covered (the claim is refused
  for the fee before the secret is sent, L-3, so this fails safe).

## What held up

- Recovery never locks: recovered swaps carry `myLock` / `lockTx`, so the journal check and the
  nonce rules are never bypassed; a recovered hash lock is added to `usedHashLocks`, so it is not
  quoted again; finished swaps are not resurrected (a claimed or refunded user lock, or a refunded
  lock of ours, is skipped), and locks of strangers with an unrelated hash lock are ignored.
- Restore: a forged or tampered file cannot redirect a claim or a refund, start a lock, or replace a
  swap or a key; the quote signature binds every term; a claimed user lock marks the secret public
  (B-1); fields are rebuilt one by one (B-2); the record is checked again before saving (B-3); a
  restored key cannot start a swap (B-4).
- Send: one at a time per page and refused while the key has a pending transaction (B-5); "max"
  keeps the fees of open swaps and refuses while a purchase must claim (B-6).
- The round-5 patches (one run per swap, the ROOT-lock journal, the finality-lag gate, per-relay
  signing, depth + 1, the degraded 404 fallback, the expired token lock refunded first, the wallet's
  nonce) showed no regression together, besides the above.

## Earlier PoCs on r9

All 147 PoC files of audit/ to audit6/ re-run on r9 (`run-earlier-pocs.sh`; table in
`earlier-pocs.md`): 113 fixed, 14 obsolete, 8 property tests or fuzzers (the client fuzzer now finds
nothing), 7 still present as the accepted or documented residuals already listed on r6, 5 skipped
(need a devnet). None regressed. Three audit4 PoCs still pass but are obsolete (each one bypasses the
layer where its fix now sits: see their rows). `audit6/restore/checks-that-hold.test.mjs` fails 2 of
5 only because its fixtures carry no quote signature; with signed fixtures
(`checks-that-hold-signed.test.mjs`) the checks hold.
