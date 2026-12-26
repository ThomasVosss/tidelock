# Chaos round on r10: findings

Scope: the start-up recovery added in r10 (C-1, N-1 to N-6: swaps rebuilt from the ROOT-lock journal
and the escrow's `Locked` events, retried until a pass reads everything, every open lock with a
journaled hash lock followed as its own swap) and the fixes around it (B-*, X-*, G-*), attacked by
rolling resolver state back in every way an operator or a crash can, by decoys and dust floods, and
by the usual hostile mix. Local networks only; `src/`, `contracts/`, `web/`, `test/` and `scripts/`
of r10 unmodified (patches were built and tested on scratch copies).

## What ran

1. The chaos campaign (`chaos.mjs`, seed 271828, 60 minutes of rounds and a drain; tables in
   `summary.md` and `campaign-summary.md`, log in `run.log`) on a fresh IceRoot devnet
   (`/tmp/r10-devnet`, one validator node and one relay node) and a hardhat node mining a block every
   2 s. New in this round's harness: restores of state copies from 2 minutes to an hour old (and the
   empty state from before any swap), the state deleted with the journal kept (restarted as a first
   run), a kill in the middle of a save with every layout the save sequence can leave (and the
   operator's action when the resolver refuses), a crash followed by a 15 to 25 minute outage and a
   restore of a copy older than the crash, a restore while the resolver's own lock is still in a
   mempool, decoy locks with the swap's hash lock (before or after the real lock) followed by a forced
   rollback, dust floods on both chains followed by a forced rollback with the start-up time
   measured. The resolver ledger is now rebuilt from the chains and each resolver's journal, not from
   copies of its state file (which removes the r7 accounting artifact).
2. Ten targeted reproductions (`scenario.mjs`), S6 to S10 new, each one swap with honest parties, on
   the same devnet and their own hardhat nodes, first against r10 (`scenario-S6-S9.log`,
   `scenario-S9.log`, `scenario-S7-S8-S10.log`, `expiry-check.log`), then against a scratch copy of
   r10 with both patches applied (`scenario-patched-*.log`); the resolvers' own logs of each run are
   in `resolver-logs/r10/` and `resolver-logs/patched/`, the campaign resolvers' logs and journals in
   `resolver-logs/campaign/`.
3. `npm test` on three scratch copies: r10 + patch 01, r10 + patch 02, r10 + both
   (`patches/test-runs/`).

## Findings

F-1 to F-3 are protocol faults of r10 that lose an honest resolver's swap; each has reproductions
that end in that loss, regression tests that fail on r10, and a patch that removes it. F-4 is a small
cost measured in the campaign, F-5 an analysis. None of them needs a dishonest relay or resolver.

### F-1 (Medium). A state restored from a copy made before the resolver's own lock never adopts that lock once a new lock could no longer be made

`handleBuy` and `handleSell` look for an earlier lock of their own (the journal for a purchase, the
escrow's events for a sale) only after every check of a NEW lock: time left on the user's lock,
IceRoot finality, the price, inventory. The recovery (C-1) skips the swap because the state still
has an entry for that hash lock. So when the copy holds the swap at the stage "user's lock seen, our
lock not made yet" and the restart comes later than the margin those checks leave:

- purchase: the check "the token lock expires too soon" fails for good, the resolver waits forever,
  never adopts its ROOT lock and never claims the user's tokens, which the user takes back at
  expiry while keeping the ROOT (S6: `waiting: the token lock expires too soon (3059s left, 3360s
  needed)`, then the user's refund: `RS1 lost the ROOT`);
- sale: the check "the ROOT lock expires too soon" fails, and once the quote's grace is over the
  entry is closed as `released`, so the user's ROOT is never claimed after the user took the tokens
  (S7: `released true, done true, waiting "the ROOT lock expires too soon (2424s left, 2460s
  needed)"`; the ROOT lock then passed its expiry with nobody claiming it, `expiry-check.log`);
- a copy made before the TAKE (the entry is only a quote): the quote expires and the entry is
  released at once, with the same result (regression test only).

On mainnet the margins are larger (about 1.5 h for a purchase and 3 h for a sale after the user's lock, with the default
timing), but the window in which a copy holds a swap at that stage is long for a sale (the resolver
waits for IceRoot finality before locking), and a restart after a crash, a move to another host or a
disk restore easily comes later than the margin. This is the case C-1's fix was meant to cover: the
journal knows the lock, the order of the checks hides it.

Fix (`patches/01-adopt-own-lock-before-new-lock-checks.diff`): adopt our own earlier lock first, before
any check that can refuse or close the swap; at a quote's end with no TAKE, look for the user's lock
only when a lock of ours with that hash lock exists (a lock made after the quote is still never
funded: the existing test "a quote is not honoured after its validity" passes). Regression tests
`test/rollback.test.mjs` (3 tests; all three fail on r10, pass with the patch). Live: S6 and S7
against the patched copy end with the user's lock claimed by the resolver
(`scenario-patched-S6-S9.log`, `scenario-patched-S7-S8.log`).

### F-2 (Medium). The start-up recovery runs until one complete pass and never again: a lock of the resolver still in a mempool at that moment is forgotten when it lands

A pass reads mined escrow events and the locks the relays show. A ROOT lock journaled and sent but
not in a block yet is skipped ("on no relay (never landed)"), an escrow lock still in the mempool is
not among the events, the pass is complete, and nothing looks again. When the lock lands the user
claims it and the resolver does not follow:

- sale (S8): escrow lock held in the mempool, resolver restored from a copy from before the swap and
  restarted (`0 recovered swaps`), the lock lands, the user claims the ETH, the resolver's state never
  learns of the swap and the user's ROOT lock runs past its expiry unclaimed (`expiry-check.log`);
- purchase (S9, `scenario-S9.log`): same with the ROOT lock; the user claims the ROOT, the resolver
  never claims the tokens, the user refunds them at expiry: `RS4 lost the ROOT`.

A lock that waits in a mempool is ordinary on Ethereum (fees below the base fee after a spike) and
happens on IceRoot when the validator stops after accepting it. The restore has to come while the
lock waits and more than two minutes after the request (a restart inside two minutes re-reads the
board's request and take, re-quotes and adopts the lock: this rescued the first S9 run,
`scenario-S6-S9.log`, and both in-flight restores of the campaign).

Fix (`patches/02-recovery-from-journal-and-late-locks.diff`): a journaled ROOT lock that no relay shows
becomes a recovered swap watched until it lands (or until the user's lock is closed); the
resolver's own `Locked` events since the last complete pass are read on every tick (one request, the
last 64 blocks again for reorganizations) and any hash lock the state does not know runs the
recovery again. Regression tests in `test/recovery.test.mjs` (fail on r10, pass with the patch).
Live: S8 and S9 against the patched copy end with the user's lock claimed (`recovered a sale` /
`recovered a purchase whose ROOT lock is not on chain yet`).

### F-3 (Medium). Sale recovery rests on the listing of every open lock sent to the resolver: dust hides the real lock, and with public relays the recovery never completes and keeps the resolver rate-limited

`/account/locks` lists open locks sorted by lock id, without their hash lock, and the client reads it
up to 5 000. Recovery of a sale builds its index from that list and reads every listed lock on every
relay. Anyone can send 1-unit ROOT locks to a resolver's address (1.04 ROOT of fee each on the
devnet), and they stay listed until their sender refunds them, which it never has to do.

S10: 5 200 dust locks to RS5 from 40 addresses (293 s), then a sale whose seller signed its lock 18
times to give it an id that sorts after the dust (`ff36aa0f31`), a rollback to a copy from before the
sale. On r10:

- the user's lock is beyond the 5 000 locks read (of the 5 200 dust locks, about 5 180 have a lower
  id): `0 sale(s) recovered`; the user claims the tokens, the
  resolver never claims the ROOT (`RS5's state does not know the swap`);
- with both relays limited to 300 requests a minute per client (as public relays are), the pass hits
  the limit (233 and 231 `/lock` reads before the first refusal), ends incomplete and is run again on
  every tick: 479 incomplete passes in 25 minutes, 96 failed announcements, no quote at all after
  the restart. The shared back-off also holds the resolver's claims and refunds of any other swap
  on those relays while it lasts (not measured: RS5 had no other swap).

In the campaign the resolvers' first relay stands for their own node with no limit, so floods of up
to 730 dust ROOT locks per resolver cost no start-up time there (ready in 1 to 2 s).

Fix (in patch 02): the journal names the user's lock of each swap (`sell <hash lock> <user ROOT
lock>` before our escrow lock is sent; the user's escrow lock as a third field of a purchase line),
so recovery reads one lock per swap and needs no listing; the listing stays only for escrow locks
made before the journal had those lines. Regression test: a sale crowded out of the listing by 150
dust locks is recovered (fails on r10). Live: S10 against the patched copy recovers the sale with one
`/lock` read per relay at start-up and claims the ROOT.

### F-4 (Low). Decoys are claimed at the resolver's own cost

N-2/N-3 follow every open lock with the journaled hash lock "so decoys are only a gain". Each decoy
is claimed by its own transaction: in the campaign the honest resolvers made 68 claims of 1-wei
escrow decoys for 0.004865 ETH of gas in all (about 0.00007 ETH each at about 1 gwei) to receive 68
wei, and claimed the 3 decoy ROOT locks of the one sale run, each for an IceRoot claim fee. Decoys
sent before the real lock are also stepped and claimed before it (in the run with 15 of them, 11 were
claimed first). The attacker pays more (a lock costs more gas than a claim), so this is griefing and
delay, not theft; with patch 02 only the journaled user lock is followed.

### F-5 (Low, analysis, not reproduced). Recovered swaps are keyed by 16 hex digits of the hash lock and 8 of the user's lock id

`recovered-${h.slice(0, 16)}-${userLock.slice(0, 8)}`: a decoy whose lock id shares the first 32 bits
with the real one takes its key first (a decoy sent before the real lock comes first in event
order), and the real lock is skipped (`if (mine[id]) return`). Escrow lock ids are a keccak of
values the sender chooses (amount, expiry, its own nonce), so a 32-bit prefix is a few minutes of
grinding on a GPU. Patch 02 keys by the whole ids.

### Observation (not a fault by itself): the restarted resolver re-quotes requests it quoted before the restart

Requests and takes younger than two minutes are read again after a restart, and a state rolled back
past them quotes them a second time (seen in the campaign logs). Here it rescued swaps (the TAKE is
read again and the earlier lock adopted); it also means a rollback inside two minutes can publish a
second quote for one request. The hash lock reservation then keeps it to one lock.

## Harness errors, not protocol faults

- Actors that crashed or failed their request while both board relays were stopped, or while the
  validator node was stopped (the harness's own balance and status reads have no retry).
- The first r10 runs of S7, S8 and S10 (`scenario-S7-S8-S10.log`) ended at 41 minutes when the
  campaign stopped the shared validator node and the scenario's own reads failed; the three had
  already shown the fault. Their locks were then read by `expiry-check.mjs` past their expiry. The
  harness reads now retry (`retrying` in `scenario.mjs`), used for the patched S7 and S8 runs; the
  first patched S7/S8 run hit the same stop (`scenario-patched-S7-S8-S10.log`).
- S9's first r10 run restarted the resolver inside the board's two-minute replay and did not lose
  (the replayed take let it adopt its lock); the scenario now keeps the resolver down for 150 s. The
  S9 in `scenario-patched-S6-S9.log` is that first variant too; the patched S9 is
  `scenario-patched-S9.log`.
- `restore_inflight` in the campaign holds every later transaction of the resolver too; most of the
  held claims are refused on release as duplicates (`N held transactions released (1 accepted)`),
  which is expected and harmless.
- `HONEST-USER-WORSE-OFF` (H59, H65) and `HONEST-USER-CHANGED-AFTER-DONE` (the same two): the
  harness counted the gas of the user's own refund one step late; the two pairs cancel, and on
  chain H59 holds exactly 20 ETH less the gas of its two transactions (details in `summary.md`).

## Campaign results (seed 271828)

- No loss for an honest resolver: 54 swaps completed, 8 refunded, none pending, judged from the
  chains and the journals (every escrow lock a resolver sent and every ROOT lock it journaled,
  whatever its state file says). ETH and USDC balances match their locks exactly, ROOT within fees.
  8 journaled ROOT locks never landed (refused by the node, mostly `bad_nonce` right after a restart,
  or held by the in-flight fault); none was replaced by a second lock (no `DOUBLE-LOCK`): the
  journal keeps the resolver from locking again, and none of those swaps ended in a loss.
- No honest user worse off: 46 completed at the quoted amounts, 65 refunded in full. In 40 of the
  refunds the honest resolver never locked; the ones traced (H11 and H12 with R3) had their quote and
  take dropped by a rollback of R3's state to the empty copy, so their locks were never answered and
  came back at expiry: no funds lost, but a rollback costs every swap the resolver had not yet locked
  a wait of the whole lock time.
- The escrow equal to its open locks at all 234 checks; no lock of an honest resolver open past
  its expiry; 3 honest users' token locks open past expiry toward the dishonest resolver E1, which
  never claimed them after the users took their ROOT (refundable by the users).
- 22 rollbacks (296 entries with a lock of the resolver's own that the restored state no longer
  had, counted over all rollbacks; none of those swaps ended in a loss; 0 restored to the stage before the resolver's own lock, so F-1
  could not appear in the campaign), 1 kill in a save with both copies torn (refused, then started
  as a first run), 29 stale state-file locks taken over. Start-up: median 1 to 2 s, at most 9 s,
  with up to 730 dust ROOT locks and 263 dust escrow locks per resolver (first relay unlimited).
- Neither campaign restore with a lock in a mempool ended in a loss. In the first (R3, 28 min) the
  restart came within two minutes of the request: the resolver re-read the request and take from the
  board, re-quoted, found its journaled lock and adopted it (R3's log). F-2 needs the restart later
  than that, as in S8 and S9.
- 7 decoy runs, every real lock claimed; 5 dust floods, start-ups of 1 to 2 s after them.
- Request rates on the public relay: above 300 a minute for 1 (R1) and 5 (R3) minutes, 20 and 36
  `rate_limited` answers (r7: 1 and 4 minutes, 17 answers): the carried-over F-2 of r7, unchanged.

## What held up (r10)

- C-1 and N-1 to N-4 as far as they go: no swap forgotten by a rollback ended in a loss (22
  rollbacks: copies of every age, the empty state, the state deleted with the journal kept; and both
  copies torn in a save), decoys before or after the real lock did not hide it, and a pass that
  could not read everything was run again.
- No double lock across 6 SIGKILLs, 22 rollbacks, two in-flight restores, 10 reorganizations and
  the kill in a save; stale `.lock` files taken over every time (29).
- Every malicious mode of the earlier rounds, the two dishonest resolvers, lying, stale and
  withholding relays, validator stops and gas and mempool faults, as in r7.

