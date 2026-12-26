# Summary (r10)

Local networks only, against r10 with `src/`, `contracts/`, `web/`, `test/` and `scripts/` unmodified:
a fresh IceRoot devnet (`/tmp/r10-devnet`, one validator node and one relay node), a hardhat node on
8945 for the campaign (a block every 2 s by interval mining, set by the harness), and separate hardhat
nodes (8946 to 8951) for the reproductions. Every process started for this round was stopped at the
end (resolvers, scenario and campaign processes, hardhat nodes, the devnet).

## Result in one paragraph

The campaign (147 minutes, 91 rounds, 268 actors, 67 injected faults including 22 rollbacks of a
resolver's state, 12 of them forced by decoy and dust-flood attackers) ended with no loss for an
honest resolver or an honest user, the escrow equal to its open locks at all 234 checks, and no lock
of an honest resolver open past its expiry. The four violations it printed are one harness artifact
(it counted two users' refund gas late, see below). The targeted reproductions found three faults that make r10 lose an
honest resolver's swap after a rollback (F-1 to F-3, five reproductions S6 to S10, each ending in a
loss); the campaign's own rollbacks did not hit those layouts. The campaign measured a fourth,
small cost (decoys claimed at a loss, F-4); a fifth is an analysis (F-5). Two patches remove all of them; `npm test` passes on r10 with either or both (79, 79
and 82 tests), and every reproduction ends without a loss on the patched copy.

## Findings (details and reproductions in `findings.md`)

| # | Severity | Finding | Reproduction on r10 | Patch | Patched |
|---|---|---|---|---|---|
| F-1 | Medium | A state restored from a copy made before the resolver's own lock: the checks of a NEW lock run before the search for our earlier lock, wait for good (purchase) or close the swap (sale) once the time left is short; recovery skips the hash lock because the state knows it | S6: the user takes back its tokens and keeps the ROOT (`RS1 lost the ROOT`); S7: the sale is `released`, the user's ROOT lock passes its expiry unclaimed | 01 | S6, S7 claimed |
| F-2 | Medium | Recovery ends after one complete pass: a lock of ours still in a mempool lands later and is never followed | S8 (sale): ROOT lock past expiry unclaimed; S9 (purchase): `RS4 lost the ROOT` | 02 | S8, S9 claimed |
| F-3 | Medium | Sale recovery reads the listing of every open lock sent to the resolver: 5 200 dust locks hide the real one (the listing is sorted by lock id and read up to 5 000); with public relays the pass never completes and keeps the resolver rate-limited (479 incomplete passes in 25 min, no quote) | S10: ROOT lock past expiry unclaimed | 02 | S10 claimed, 1 `/lock` read per relay at start-up |
| F-4 | Low | Decoys are claimed one by one at the resolver's cost, ahead of the real lock when sent first | campaign: 68 claims of 1-wei decoys cost the resolvers 0.004865 ETH of gas | 02 | only the journaled lock is followed |
| F-5 | Low | Recovered swaps keyed by a 32-bit prefix of the user's lock id: a ground decoy can take the real lock's key | analysis only | 02 | whole ids |

Patches (unified diffs against r10, each with its regression tests; they apply alone or together, 01
then 02):

- `patches/01-adopt-own-lock-before-new-lock-checks.diff`: `src/resolver/bot.mjs`, new
  `test/rollback.test.mjs` (3 tests, all fail on r10).
- `patches/02-recovery-from-journal-and-late-locks.diff`: `src/resolver/bot.mjs`, new
  `test/recovery.test.mjs` (3 tests, all fail on r10).
- `patches/test-runs/npm-test-{p1,p2,both}.log`: `npm test` on scratch copies of r10 with patch 01,
  patch 02 and both: 79/79, 79/79, 82/82 pass (r10 alone: 76/76).

## Targeted reproductions (`scenario.mjs`)

Each is one swap between an honest user (`src/client/swap.mjs`) and an honest resolver
(`src/resolver/bot.mjs` as a child process) on the devnet and a hardhat node of its own. Time on
Ethereum is moved forward with `evm_increaseTime` where only the Ethereum expiry has to pass (S6,
S9); IceRoot expiries are waited for.

| Scenario | r10 | r10 + patches |
|---|---|---|
| S6 purchase, state restored from a copy between the user's lock and our ROOT lock, after the margin | `waiting: the token lock expires too soon (3059s left, 3360s needed)`; user refunds: loss (`scenario-S6-S9.log`) | `found an earlier ROOT lock of ours for this swap in the journal (claimed)`, tokens claimed (`scenario-patched-S6-S9.log`) |
| S7 sale, the same | `released true, done true`; the user's ROOT lock past its expiry, unclaimed (`scenario-S7-S8-S10.log`, `expiry-check.log`) | `found an earlier lock of ours for this swap`, ROOT claimed (`scenario-patched-S7-S8.log`) |
| S8 sale, escrow lock in a mempool during a restore from before the swap | `0 recovered swaps`; state never learns the swap; ROOT lock past its expiry, unclaimed | `a lock of ours that the state file does not know reached the chain: recovering again`, ROOT claimed |
| S9 purchase, ROOT lock in a mempool during the restore (resolver down 150 s) | `0 recovered swaps`; user refunds its tokens at expiry: loss (`scenario-S9.log`) | `recovered a purchase whose ROOT lock is not on chain yet`, tokens claimed (`scenario-patched-S9.log`) |
| S10 sale, 5 200 dust ROOT locks to the resolver, then a rollback | `0 sale(s) recovered`, 233 + 231 `/lock` reads before the first refusal, 479 incomplete passes, 96 failed announcements; ROOT lock past its expiry, unclaimed | 1 + 1 `/lock` reads at start-up, `1 sale(s) recovered`, ROOT claimed (`scenario-patched-S7-S8-S10.log`) |

The first r10 runs of S7, S8 and S10 were cut at 41 minutes when the campaign stopped the shared
validator node (a harness error: the scenario's own reads had no retry); all three had already
shown the fault, and `expiry-check.mjs` read their locks afterwards: open, past an expiry final on
IceRoot, the resolver's state not knowing them (S8, S10) or holding them as released (S7)
(`expiry-check.log`). The first S9 run on r10 did not lose because the restart came within the
board's two-minute replay of the request and take (`scenario-S6-S9.log`); S9 now keeps the resolver
down for 150 s.

## Chaos campaign (`chaos.mjs`, seed 271828: 60 minutes of rounds, then the drain)

147 minutes in all, 91 rounds, 268 actors (134 honest and 133 malicious finished; 1 honest actor still
running at the stop). Three honest resolvers (R3 with its clock 45 s fast), two dishonest
resolvers, honest users (some reloading their record from JSON at every step) and malicious users of
every mode in `docs/AUDIT.md` plus the new decoy and flood modes. Full tables in
`campaign-summary.md`, the log in `run.log`.

Faults (67): rollbacks of a resolver's state 22 (restore of a copy from 2 minutes to an hour old or of
the empty state from before any swap 5, state deleted with the journal kept 2, a crash and a 15 to 25
minute outage then a restore of an older copy 1, restore with our lock in a mempool 2, forced by decoy
and flood attackers 12: 8 with the state deleted, 4 from older copies); a kill in the middle of a save
1 (state file and `.bak` both torn: the resolver refused to start, the operator deleted both and
started it as a first run, journal kept); resolver SIGKILL 6; Ethereum reorganizations 10 (4 censoring claims and refunds), a censorship
window, mining stalls with dropped transactions 3, time warps 4; IceRoot validator stops 2; relay B
stale 4, lying 3 (5 947 false answers), withholding 1; board outages 5; per-resolver relay outages 4
and an IceRoot API hang 1. A stale state-file lock was left at 29 restarts and taken over each time.

Honest resolvers, from the chains and their journals:

| Resolver | completed | refunded | pending | loss | journaled, never landed | restarts | swaps recovered at start-up |
|---|---|---|---|---|---|---|---|
| R1 | 14 | 3 | 0 | 0 | 2 | 8 | 105 |
| R2 | 15 | 3 | 0 | 0 | 0 | 8 | 61 |
| R3 (clock +45 s) | 25 | 2 | 0 | 0 | 6 | 14 | 125 |

ETH and USDC balances of every honest resolver match its locks on chain exactly; ROOT balances are
within the fee tolerance. Start-up after each rollback: median 1 to 2 s, at most 9 s, with up to 730
dust ROOT locks and 263 dust escrow locks sent to one resolver (its first relay stands for its own
node, with no request limit; S10 shows the case with two public relays).

Honest users that finished: 46 completed at the quoted amounts, 65 refunded in full (less IceRoot
fees for sellers), 23 failed before locking anything (17 harness crashes while the validator node or
both board relays were down, 3 request errors, 2 without a quote, 1 take that failed). Of the
refunds, 25 followed a dishonest resolver's missing or bad lock and 40 an honest resolver that never
locked (35 of them with R3, which had 14 restarts and 10 rollbacks). The ones traced (H11 and H12)
had their quote and take dropped by R3's restore of the empty state, so their locks were never
answered and came back at expiry. No funds are lost that way, but a rollback costs every user whose
swap had not reached the resolver's lock a wait of up to the full lock time.

Decoy runs (7 reached the resolver's lock): 6 purchases with 5 to 21 decoys sent before or after the
real lock and one sale with 3 decoy ROOT locks, each followed by a forced rollback (5 with the state
deleted, 2 from older copies): the real lock was claimed every time. In the run with 15 decoys sent
first (R2), the resolver claimed 11 of the decoys before the real lock, which it claimed 37 minutes
after the user had locked (block times), with two validator stops, a relay outage and a kill of
that resolver in that time: inside the 70-minute token lock, but the decoys stand in front of it.

Request rates: R1 and R3 went above 300 requests a minute on their public relay for 1 and 5
minutes (20 and 36 `rate_limited` answers in all), in the minutes after validator stops and floods.

Escrow: the balance equals the open locks at all 234 checks. At the end 403 escrow locks were open
past their expiry plus 10 minutes, all users' locks: 390 dust locks of the floods, 4 unclaimed
decoys, 3 honest users' token locks that the dishonest resolver E1 never claimed after the users had
their ROOT (the honest actors stop at "completed" and do not take such a lock back; the users can
refund them) and 6 locks of malicious users who never took them back. No lock of an honest
resolver.

### Violations printed by the campaign: a harness artifact

`HONEST-USER-WORSE-OFF` for H59 and H65 at 80 minutes ("token balance moved -42502000297514 on a
refund", "the other token moved -54586000382102") and `HONEST-USER-CHANGED-AFTER-DONE` for the same
two at the end (+42502000297514 and +54586000382102 wei "since it finished") cancel out: both are the
gas of the user's own refund (42 502 and 54 586 gas at 1.000000007 gwei), which the harness's
per-address gas count picked up only after the user's outcome had been judged. On chain, H59's
address holds exactly 20 ETH less the gas of its two transactions (its lock and its refund), and
every USDC buyer refunded in that window the same. Not a protocol fault.

## Files

- `chaos.mjs`, `scenario.mjs`, `skew.mjs`: the harness (copied from the earlier rounds and
  extended); `expiry-check.mjs`: reads a user's ROOT lock after a scenario stopped.
- `run.log`, `campaign-summary.md`: the campaign. `scenario-*.log`: the reproductions on r10;
  `scenario-patched-*.log`: on r10 with both patches. `expiry-check.log`.
- `resolver-logs/`: the resolvers' logs of every reproduction (r10 and patched) and of the
  campaign, with the campaign resolvers' journals (`R*.json.locks`).
- `findings.md`: the findings, with what is a harness error and what is a protocol fault.
- `patches/`: the two patches and the `npm test` runs.
