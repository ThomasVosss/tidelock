# Fuzzing the two state machines: user client and resolver

Property-based fuzzing of `advance()` (`src/client/swap.mjs`) and of the resolver
(`src/resolver/bot.mjs`), first against the second version of the code (r2), then against this one
(r3). Every finding says where it holds: **r2 + r3** (still open here), **r2 only** (fixed in r3) or
**r3 only** (new in r3).

## How to run

```sh
node --test audit2/fuzz/client-fuzz.test.mjs                  # 400 runs, random base seed (printed)
FUZZ_SEED=4040 FUZZ_RUNS=4000 node --test audit2/fuzz/client-fuzz.test.mjs
FUZZ_SEED=4245 FUZZ_RUNS=50 node --test audit2/fuzz/resolver-fuzz.test.mjs
node --test audit2/fuzz/poc-*.test.mjs                        # one PoC per finding (each file alone also works)
node --test audit2/fuzz/client-cases.test.mjs                 # replays the saved, shrunk client cases
node --test audit2/fuzz/resolver-cases.test.mjs               # replays the saved resolver cases (slow)
node audit2/fuzz/tools/replay-client.mjs <seed|cases/x.json> [steps]    # one run, verbose
node audit2/fuzz/tools/replay-resolver.mjs <seed|cases/x.json> [steps]
```

`FUZZ_STRICT=1` fails on every violation. Without it a fuzz test fails only on a violation of a
kind this report does not explain. Each PoC asserts the bad behaviour, so it **passes while the
problem is there** and fails once it is fixed (r2-only PoCs fail here at the marked assertion).

## What the fuzzers do

**Client** (`lib/client-world.mjs`). Each run is generated from a seed before it executes, so it can
be replayed from its trace and shrunk by deleting steps. The world:
- the real escrow on an in-process EVM (`audit/resolver-vs-user/helpers.mjs`), USDC and ETH;
- an honest IceRoot chain model (`lib/ice-node.mjs`) served to the client through the **real**
  `IceRootApi` (a stub of `fetch` routes `*.fuzz` hosts to in-process relays), so every relay answer
  goes through the real parsing, status validation and `readLockAgreed` / `statusAgreed`;
- one, two or three relays, each step each one honest, stale (an older snapshot, with an old or a
  fresh timestamp), lying in one field (lock: state, amount, sender, recipient, hash lock, expiry,
  created and closed heights, secret, expiry_final, asset, kind, id, missing, garbage; status:
  height, finalized height, timestamp, sync, chain id, genesis; lock list: hidden, fake, malformed,
  endless paging), failing (network error, HTTP 500, HTML), or all telling the same lie;
- an adversarial resolver: locks honestly or with one wrong field (amount, token, recipient,
  sender, hash lock, short, edge and very long expiries, not final, already expiring), publishes
  LOCKED messages naming any lock (also signed by other keys, or malformed), and **takes whatever
  the chains allow the moment the secret is public**; it refunds its locks at expiry;
- time jumps of every size and jumps to exact boundaries (±3 s or blocks around the reveal margin,
  the 60 s resend limit, expiries, expiry finality), IceRoot block production slowing or stalling,
  finality lag changing;
- the user: no signer, EVM wallet, IceRoot key signer, desktop-wallet (manual) signer, or both;
  transactions broadcast and then dropped, a resolver front-running the claim, claims refused before
  or after reaching a relay, a second node view (`checkPub`); the record is reloaded from JSON
  before half the steps, exactly as the web app stores it (r2: only after `advance` returns; r3: also
  through `act.persist`);
- at the end, a drain: honest relays, a user who acts on every call.

Invariants, after every step, on the **honest** chain state:
- `reveal-unsafe`: the secret leaves the device (claim call, signed IceRoot claim, or the manual
  claim screen) only for a lock that is open, from the resolver, for the user, with the quoted
  token and amount and hash lock, final (IceRoot), and has the required margin (45 min on Ethereum,
  150 blocks on IceRoot);
- `false-paid` / `false-refunded`: "claimed", "completed", "refunded" only when true on chain;
- `resend-missing` / `resend-blocked-by-relay`: once the secret is out and the user is unpaid, a
  call with a signer re-sends the claim while the lock can still be claimed (after the 120 s wait);
- `refund-blocked`, `refund-blocked-by-relay`, `refund-not-resent`, `refund-not-offered*`: once the
  user's own lock is refundable, a call with the right signer sends the refund (or, with the
  desktop wallet, the page asks for it);
- `throw-escapes`: relay faults do not make `advance` throw;
- end of run: `loss` (the user's lock was taken, the user was not paid, after a local liveness
  failure) and `refund-unreachable`. Losses where the client did re-send and the claims were
  dropped, or the user was away, are counted apart as not a fault.

A violation in a step where every relay told the same lie (or every relay was stale with a forged
fresh timestamp), or later in the same run, is counted apart as outside the trust model: a set of
relays that agree is the chain, for the client.

**Resolver** (`lib/resolver-world.mjs`). The real resolver (`startResolver`, loop parked, `tick()`
driven by the fuzzer) on the harness of `test/helpers/resolver-harness.mjs`: EVM with the escrow
behind HTTP JSON-RPC, the scriptable fake IceRoot node, a real board relay, the harness clock. The
resolver reads IceRoot through **three HTTP proxies** in front of the fake node, each step each one
honest, stale (answers from earlier ticks), lying (tip, finalized height, timestamp; lock state,
created height, expiry, amount, expiry_final, secret, missing; balances ×10; empty lock list),
failing, or swallowing submissions; or all three telling one lie. Two to six funded users share
hash locks, lock ids and addresses at random; they request (also too small or too large), take with
their lock, a made-up id, another swap's lock or a predicted escrow lock id, lock right or wrong
(amount, sender, short, at the edge of the safety window, not final, late on a predicted id), claim
the resolver's lock at once or at the last second, refund. The resolver restarts at random from its
state file, also truncated, replaced by an older copy, or after a crash with its lock in the mempool
(`lockTx: "pending"` on disk). Low-inventory runs (0.25 ETH, 1 200 ROOT) exercise the books. A drain
at the end (10.5 h, honest relays) lets the resolver collect and refund.

Invariants after every tick: `double-lock` (more than one resolver lock per hash lock);
`lock-unjustified` (a resolver lock without a correct, final user lock leaving the safety window on
the honest chain); `lock-after-quote-window` (funded although the user's lock was made after the
quote could be taken); `claim-missed` / `claim-blocked-by-relay` (the secret is public, the user's
lock that the swap rests on is claimable, and the resolver has not claimed it within two ticks);
`overcommit` (open commitments above the balance less the reserve); `inventory-short-at-lock`;
`commit-stuck` (a commitment alive 10 h after its quote); `tick-throws`, `tick-slow`,
`restart-crash*`; after the drain, `resolver-loss` (the user claimed the resolver's lock and the
resolver never got the user's) and `own-lock-not-refunded`.

## Runs executed

Final campaigns, on the corrected models (earlier campaigns while the models were being fixed are
not counted: about 5 500 client runs and 60 resolver runs more).

| Tree | Fuzzer | Base seed | Runs | Steps | Other |
|---|---|---|---|---|---|
| r3 | client | 5150 | 4 000 (2 021 sell, 1 979 buy) | 94 909 | secret revealed in 1 063 runs; 7 failing cases shrunk and kept |
| r3 | resolver | 4245 | 50 | 1 070 | 2 663 ticks, 160 restarts, 398 requests (180 quoted) |
| r2 | client | 20261224 | 3 000 (1 502 sell, 1 498 buy) | 71 266 | secret revealed in 867 runs |
| r2 | resolver | 780 | 30 | 574 | 1 543 ticks, 100 restarts, 237 requests (149 quoted) |

Violations by kind (runs in which the kind showed; "collusion" = every relay told the same lie, or
later in such a run):

| Kind | r3 | r3, collusion | r2 | r2, collusion | Finding |
|---|---|---|---|---|---|
| reveal-unsafe | 0 | 1 | 0 | 3 | held |
| false-paid / false-refunded | 0 | 4 / 6 | 0 | 4 / 5 | held (F-14 under collusion) |
| resend-blocked-by-relay | 20 | 9 | 12 | 7 | F-2 |
| resend-missing (honest relays) | 0 | 0 | 2 | 1 | F-1 |
| loss (after a local failure) | 4 | 8 | 6 | 9 | F-1, F-2, F-3 |
| loss, claims re-sent but dropped / user away | 24 / 10 | | 19 / 6 | | not a fault |
| refund-blocked (BUY, relay 0) | 16 | 9 | 20 | 9 | F-3 |
| throw-escapes | 435 | 112 | 347 | 79 | F-3 |
| refund-not-resent | 123 | 86 | 85 | 54 | F-4 |
| refund-unreachable | 80 | 122 | 58 | 81 | F-4, F-5 |
| refund-blocked-by-relay / not-offered-by-relay (SELL) | 214 / 39 | 147 / 29 | 159 / 27 | 126 / 28 | F-5 |
| double-lock | 1 (`older` restart) | 0 | 1 (`older` restart) | 0 | F-8 |
| restart-crash-truncated | 22 | 5 | 12 | 1 | F-11 |
| commit-stuck | 2 | 0 | 8 | 2 | F-10 |
| claim-blocked-by-relay | 0 | 0 | 1 | 1 | F-9 |
| own-lock-not-refunded | 0 | 0 | 1 (after a double lock) | 1 | F-8 |
| lock-unjustified, lock-after-quote-window, overcommit, inventory-short-at-lock, claim-missed, tick-throws, tick-slow, resolver-loss | 0 | 0 | 0 | 0 | held |

## Findings

| # | Severity | Where | Finding | r2 | r3 | PoC |
|---|---|---|---|---|---|---|
| F-2 | High | client | After a claim that did not land, the SELL re-send waits for every IceRoot relay to answer and agree | yes | **yes** | `poc-sell-resend-gated-on-iceroot.test.mjs` |
| F-8 | High | resolver | Started from an older state file, the resolver funds a swap a second time | yes | **yes** | `poc-resolver-older-state-double-lock.test.mjs` |
| F-1 | High | client, web | `secretOut` not stored before the claim goes out: after a reload the page refuses to re-claim a public secret | yes | fixed | `poc-secret-out-lost-on-reload.test.mjs` |
| F-7 | High | resolver | A crash or RPC error with the lock in the mempool leads to a second lock | yes | fixed (R-3) | analysis (already R-3) |
| F-9 | High | resolver | The resolver's own claims waited for every relay to agree | yes | fixed (R-2) | fuzz kind `claim-blocked-by-relay` |
| F-3 | Medium | client | A failing first relay makes `advance` throw before the BUY refund; the page keeps an old state, possibly the claim screen with the secret | yes | **yes** | `poc-buy-refund-blocked-by-relay0.test.mjs` |
| F-4 | Medium | client | A dropped refund is never sent again (SELL "Refund sent" forever; BUY button inert) | yes | **yes** | `poc-refund-never-resent.test.mjs` |
| F-5 | Medium | client | The SELL refund needs every relay to show the lock and agree | yes | **yes** | `poc-sell-refund-needs-every-relay.test.mjs` |
| F-10 | Medium | resolver | A take whose lock never passes the check holds its inventory indefinitely | yes (any id) | **yes** (a real, matching lock) | `poc-resolver-commit-held-by-unusable-lock.test.mjs` |
| F-11 | Medium | resolver | A truncated state file stops the resolver from starting; a throw outside the per-swap `try` ends the loop | yes | **yes** | `poc-resolver-truncated-state.test.mjs` |
| F-6 | Medium | client | `keySigner` refers to an undefined `cfg`: the test-key signer always throws | yes | fixed (R-12) | `poc-keysigner-cfg.test.mjs` |
| F-12 | Medium | resolver | A lock made long after the quote on a predicted escrow lock id was funded | yes | fixed (R-4) | analysis (already R-4) |
| F-15 | Low | resolver | The phantom-take release also drops a real, valid lock if no agreed read happened in the grace window | no | **r3 only** | `poc-resolver-valid-lock-released.test.mjs` |
| F-13 | Low | client | An IceRoot signer error counts as "secret not sent" unless the error says otherwise | no | **r3 only** | analysis, fuzz model |
| F-14 | Info | client | Terminal states rest on one agreed read; with one relay configured, that relay can end a swap on screen | yes | yes | fuzz, out-of-model counts |
| F-16 | Info | client | The IceRoot margins are measured on tips that may be up to `maxStaleSeconds` old | yes | yes | analysis |

---

### F-2. High: the SELL claim re-send waits for IceRoot (r2 + r3)

**Location.** `src/client/swap.mjs`, `advanceSell` (r3 lines 296-301): `m.iceLock(rec.userLock)` and
`m.iceStatus()` (`readLockAgreed`, `statusAgreed`: every relay must answer and agree) are read first
and any error returns `"Not acting yet"`. The Ethereum claim branch (lines 318-375) comes after. The
same for a BUY: the re-send branch needs `l` and `tip` from the agreed reads (lines 395-419).

**Steps.** Seed (r3 campaign) `78836130`, shrunk to 4 steps
(and `1469931513`, `cases/client-resend-blocked-by-relay-*.json`); PoC: the user claims with three hours left; the
claim is broadcast (secret public) and dropped; the resolver takes the ROOT; one IceRoot relay
is down. For the next three hours every call returns "Not acting yet" and nothing is sent; the
resolver's token lock expires and it refunds it.

**Impact.** The user loses the ROOT and gets nothing. Needs a claim that did not land (a dropped or
under-priced transaction, a wallet that broadcast and then failed) and one relay down, behind or
lying until the resolver's lock expires: with the 45 min reveal margin, 45 min of one relay's
outage is enough. A resolver that runs or can disturb one configured relay can arrange the second
half. Fuzz: 20 runs on r3 (12 on r2) where a claim that should have been re-sent was not, all with
one relay faulty; losses followed in some of the same runs.

**Fix.** On a SELL read IceRoot only where it is needed (the refund step), after the Ethereum
branch; once `rec.secretOut` is set, re-send the claim from Ethereum state alone. On a BUY, once the
secret is out, re-send whenever **any** relay shows the lock open and below its expiry
(`readLockAny` / `statusAny`, as the resolver now does): the chain itself refuses a claim that
cannot land, and the secret is public already.

### F-8. High: an older state file makes the resolver lock twice (r2 + r3)

**Location.** `src/resolver/bot.mjs`, `handleSell` (and `handleBuy`): the only record that a swap
was funded is the state file (`e.lockTx`, `e.myLock`). The r3 nonce recovery covers
`lockTx: "pending"`, not an entry where `lockTx` is missing.

**Steps.** PoC: a swap taken; a copy of the state file; the resolver funds the swap; it is
restarted on the copy; it funds it again. Fuzz: `double-lock` after an `older` restart on both trees
(r3 `cases/resolver-double-lock-1755096914.json`, restart at step 8; r2 cases 1668787446 and
1872522615), each followed on r2 by `own-lock-not-refunded`: the forgotten lock is never refunded.

**Impact.** Two token locks for the user with one hash lock: the user claims both with its one
secret; the resolver loses one full order. Triggered by restoring a backup or disk snapshot, a
second copy of the resolver started from an old directory, or a file whose last writes were lost.

**Fix.** Make funding idempotent from the chain: before locking, look for an own lock with this
hash lock (escrow `Locked` events with `sender` = the resolver; for a BUY, the resolver's IceRoot
locks to the user with this hash lock, also in the mempool) and continue with it. Keep the hash
lock in a write-once index that is checked before any lock and never shrinks.

### F-1. High: the secret marked public only after the claim returns (r2 only)

**Location (r2).** `advanceSell` sets `rec.secretOut` in memory and then awaits
`waitForTransactionReceipt`; `web/app.mjs` `tick()` saves the record only after `advance` returns
(the `catch` does not save).

**Steps.** PoC: claim with 52 min left, dropped; `advance` throws; the stored copy still says the
secret is private; reloaded 10 min later, the page says "too little time left to claim safely: wait
for the refund" and never re-sends, while the secret is public. With the desktop wallet on a SELL
the reloaded record can also lose `userLock` and stay on "Waiting for your ROOT lock to appear"
for good (r2 campaign, seed `3682769108`).

**Fix (done in r3).** `act.persist` saves `secretOut` before the wallet is asked. The PoC fails on r3
at "the stored record says the secret is still private".

### F-7. High: a second lock after a crash with the first in the mempool (r2 only)

r2 `handleSell` reset `lockTx` from `"pending"` to null when no `Locked` event was mined yet and
locked again. The resolver fuzzer has the scenario (`pending-crash`: the lock sent with the
resolver's key while blocks are held, `lockTx: "pending"` on disk, two ticks before the block), but
in these campaigns it never hit a swap at the exact moment it was ready to be funded, so there is no
fuzz evidence either way; the same problem was reported and fixed in r3 as R-3. To exercise it more,
raise the weight of `pending-crash` in `genStep` or call it right after a take.

### F-9. High: the resolver's claims waited for every relay (r2 only)

r2 `handleSell` read `iceLock` and `iceStatus` (agreement) before claiming the user's ROOT, the tip
only for a log line; `handleBuy` learned the secret only from an agreed read. Fuzz on r2:
`claim-blocked-by-relay`. Fixed in r3 by `readLockAny` / `statusAny` (R-2); not seen on r3.

### F-3. Medium: relay 0 faults escape `advance`, before the BUY refund (r2 + r3)

**Location.** `findResolverLock` (r3 lines 245 and 255): `m.pool.query` and
`m.ice.incomingHashLocks(o.userIce)` on the first relay only, not caught; `findUserIceLock` and
`findOwnLock` likewise. `advanceBuy` calls `findResolverLock` before its refund branch.

**Steps.** r3 seed `696986660` shrunk to 1 step; PoC: BUY, the resolver never locks, relay 0
answers `/account/locks` with an error; after the user's lock expires every `advance` throws, no
refund is sent, the page never shows the refund. Fuzz: 16 runs on r3 (`refund-blocked`, all BUY),
435 runs with `throw-escapes`.

**Impact.** The tokens stay locked while one relay misbehaves, although the refund needs no IceRoot.
In the web app `tick()` keeps the previous `state`: when it was `ready_to_claim` (desktop wallet),
the page keeps showing the secret with "Every check passed" while the check no longer runs.

**Fix.** Catch in the lookup (`findResolverLock` returns null on error); run the refund branch
first when the user's own lock is refundable; in the page, clear the claim screen when `advance`
throws.

### F-4. Medium: a dropped refund is never re-sent (r2 + r3)

**Location.** `refundStep` and the BUY refund branch test `!rec.refundTx`; nothing clears it. The
BUY branch returns "refunded" without looking at `receipt.status`.

**Steps.** r3 seed `1852821058`, shrunk to 2 steps; PoC for both sides. Fuzz: 123 runs on r3 and 85 on r2,
80 and 58 of them ending with the lock still open after the drain.

**Fix.** Treat `refundTx` like `claimTx`: after a while, if the lock is still open and the
transaction is not in a block, send it again. Check `receipt.status` before "refunded".

### F-5. Medium: the SELL refund needs every relay (r2 + r3)

**Location.** `advanceSell` reads `mine` with `readLockAgreed` and returns on any disagreement;
`readLockAgreed` returns null as soon as one relay has not seen the lock; `refundStep` then never
reaches `refund_due`.

**Steps.** PoC: three relays, one never saw the lock; after expiry no refund and no "take your ROOT
back". Fuzz: 214 runs on r3 (159 on r2) with one relay faulty.

**Fix.** For the refund use `readLockAny` / `statusAny`: the chain refuses a refund that is not due,
so agreement buys nothing there and lets any one relay freeze the refund.

### F-10. Medium: inventory held by a take whose lock never passes (r2 + r3)

**Location.** `committed()` counts a taken swap until it is done; `handleSell` / `handleBuy` wait
for good when the check fails ("expires too soon", "wrong amount" is a different lock, ...).

**r2.** Any made-up lock id in a TAKE held the quote's inventory for ever (fuzz `commit-stuck`).
**r3.** The phantom-take release (R-1) covers ids that never match; a real lock that matches the
order (`lockSeen`) but fails the check, here one that expires 50 blocks too early, still holds the
inventory for as long as the user leaves it open (PoC: 24 h). The user gets its ROOT back whenever
it likes after expiry; the cost is one lock's fee, and two open quotes per funded address.

**Fix.** Release a swap whose lock fails a check that time cannot fix (short expiry, wrong terms)
and every swap at `validUntil + orderLockWindowSeconds + ` the longest time a check can still turn
true (finality), whatever `lockSeen` says.

### F-11. Medium: state file and loop robustness (r2 + r3)

`JSON.parse(readFileSync(stateFile))` at start: a truncated file stops the resolver (PoC; fuzz
`restart-crash-truncated` on every campaign). In `tick()`, `orderOf(e.request, e.quote)`, the final
`save()` (disk full), `reloadLists()` (a list file half written) run outside the per-swap `try`; a
throw rejects the loop's promise and Node 22 ends the process. **Fix.** Keep the previous file
(`state.json.1`) and fall back to it, refuse to start only with an explicit flag, and log and skip
an entry that does not parse; put the whole loop body in `try`.

### F-6. Medium: the test-key signer (r2 only)

`keySigner` read `cfg.ice.minRelays`; `cfg` is not defined in `swap.mjs` (in a fresh bundle the
page's `cfg` is renamed). Every call threw: no lock, claim or refund with the in-tab key. Fixed (R-12).

### F-12. Medium: late lock on a predicted id (r2 only)

An escrow lock id is deterministic: a TAKE could name it before the lock existed, and the lock made
hours later (at a better price for the user) was funded. Found by code reading; the fuzzer's
`predicted` take and `late` lock cover it, but the final r2 campaign did not draw that pair in one
run. Reported and fixed in r3 as R-4; no `lock-after-quote-window` on r3.

### F-15. Low: a valid lock released by the phantom-take rule (r3 only)

`tick()` releases a taken swap when `lockSeen` is false 720 s after `validUntil`; `lockSeen` is set
only in `handleSell` after an agreed read. If no such read happened in that window (resolver down
or restarting, or one relay down or behind so that every tick fails first), a correct lock is
released and never funded; the user waits 8 h for its refund. PoC. **Fix.** Set `lockSeen` from any
relay that shows a matching lock (it is a hint, not a funding decision), or measure the grace from
the first tick that could read the chain.

### F-13. Low: signer errors count as "secret not sent" (r3 only)

`iceClaim` now sets `secretOut` only if the signer's error carries `secretSent`. `keySigner` sets it;
any other signer (a wallet with hash-lock support, as the README expects) that fails after
broadcasting leaves the record "private", and the next call requires the full 150-block margin
again before re-sending. The fuzzer showed the loss pattern until its fake signer was given the
flag. **Fix.** Fail closed: treat the secret as out unless the signer states it never left
(`e.notSent`).

### F-14. Info: terminal states on one read

`completed` and `refunded` end `advance` for good after one agreed read. With every relay telling
the same lie (or one relay configured, as test networks allow) the page shows Done or Refunded and
stops following the chains. Counted as outside the model in the runs table; worth a re-check of the
chain when the page opens a terminal swap.

### F-16. Info: margins on old tips

`IceRootApi.status` accepts a tip up to `maxStaleSeconds` (600 s = 75 blocks) old; if every relay
lags that much, the 150-block claim margin and the resolver's safety window are measured from a
tip 75 blocks behind. Not reached by the fuzzer (its stale relays were older than 600 s and
refused, or forged a fresh timestamp). A margin of `finalityMarginBlocks + maxStaleSeconds /
blockSeconds` keeps the stated margin.

## What held up

No run, on r2 or r3, revealed the secret for a lock that was not correct, final and inside the
margin on the honest chains, unless every relay told the same lie: wrong amounts, tokens,
recipients, senders, hash locks, assets, kinds, short and edge expiries (to the second and to the
block), non-final locks, LOCKED messages naming any lock or signed by other keys, malformed answers
of every shape, stale relays and front-run claims were all refused or harmless. "Claimed",
"completed" and "refunded" were never shown falsely with at least one relay honest. The resolver
never funded a lock that was wrong, not final or too short on the honest chain, never exceeded its
inventory once the harness was made to refuse duplicate submissions (see below), never threw out
of `tick()` or stalled, never lost an order after the drain, and on r3 always claimed the user's
lock once the secret was public with one relay answering. Proof of funds, the open-quote cap and
the request proof of work did not stop any fuzzed swap with funded users. The r3 fixes for F-1, F-6 and F-9 held under the same campaigns (F-7 and F-12: see above).

Harness notes (not findings): the harness's fake IceRoot node applies a resubmitted transaction a
second time; a real node answers `already_confirmed`. The resolver world refuses duplicates.
`test/helpers/resolver-harness.mjs` was not edited.

## Files

- `client-fuzz.test.mjs`, `resolver-fuzz.test.mjs`: the fuzzers; `lib/`: worlds, PRNG, IceRoot model,
  PoC fixtures; `tools/`: verbose replays.
- `poc-*.test.mjs`: one per finding (r2-only PoCs fail here, by design).
- `cases/`: failing runs, the client ones shrunk; `client-cases.test.mjs`, `resolver-cases.test.mjs`
  replay them.
- The r2 tree (`tidelock-r2/audit2/fuzz/`) holds the same fuzzers and PoCs, with its own
  cases.
