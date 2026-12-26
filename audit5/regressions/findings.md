# Regression review of tidelock-r6

Scope: every line changed from tidelock-r4 to tidelock-r5 (the round-3 patches of audit3/apt,
client, model and ops, merged by hand) and from r5 to r6 (resolver purchase claim confirmed at depth
and sent again after a reorganization, sale refund confirmed from chain state, a sale "completed"
only at depth, `claimBlock`, `revealedSecret` keyed on the lock state, the claim nonce from one
node, `claimContext` nonce, `_sendNative` and the other escrow changes, the pinned second view of
Ethereum in the page). Targets: merge mistakes, contradictions between patches, fixes that opened a
new path.

Everything here was run on scratch copies (`/tmp/...`); nothing in src/, contracts/, web/, test/ or
scripts/ of r6 was changed. No IceRoot devnet and no Hardhat node on a shared port were started:
every test uses the in-process Hardhat network and in-process fakes.

## Summary

| # | Severity | Where | Finding | Since | PoC | Patch |
|---|---|---|---|---|---|---|
| R1 | Critical | `src/resolver/bot.mjs` `tickInner` / `step` | A step that outlives `stepTimeoutMs` keeps running while the next tick starts the same swap's step again: both pass every check and both lock. One order is paid twice | r5 (ops patch 08) | `poc-step-overlap-double-lock` | 01 |
| R2 | High | `bot.mjs` `claimContext` | The lowest `nextNonce` of all relays is used: any one relay (lagging or hostile) that reports a low nonce keeps every claim and refund of the resolver out for good. The resolver loses the ROOT side of a sale | r6 | `poc-claim-nonce-min-one-relay-stalls` | 05 |
| R3 | High | `bot.mjs` state-file lock | `<stateFile>.lock` is removed only by `stop()`: after a crash, a kill, a reboot, or a start that throws after taking it (RPC down while the caps are read), every later start refuses. Nobody claims or refunds until an operator deletes the file | r5 (ops patch 02) | `poc-stale-state-lock-blocks-restart` | 02 |
| R4 | Medium | `src/client/swap.mjs` `advanceSell` | The new 404 fallback (model patch 02) reads the user's lock from any relay without setting `iceDegraded`, so the U-4 guard (client patch 01) does not apply: one relay's "refunded" ends the sale as refunded (terminal) while the lock is open | r5 (merge of two patches) | `poc-sell-terminal-from-one-relay` | 03 |
| R5 | Medium | `swap.mjs` `advanceBuy` | The "refund first once the token lock has expired" rule was added to the "open" branch only; the "claimed" branch, fed by the same any-relay read, returns before the refund: one relay saying "claimed" blocks the refund of an expired token lock for as long as it says so | r5 (incomplete fix) | `poc-buy-claimed-branch-blocks-refund` | 04 |
| R6 | Medium | `bot.mjs` `handleBuy` | The new depth confirmation covers only the resolver's own claim. A claim of the user's token lock sent by anyone else is recorded as `already 2` and ends the swap at once, at any depth; a reorganization that drops it leaves the user's lock open and nobody claims it | r6 (incomplete fix) | `poc-buy-already-claimed-skips-depth` | 06 |
| R7 | Medium | `swap.mjs` claim nonce + `web/app.mjs` `evmAct` | r6 takes the claim's nonce from `checkPub` alone ("the wallet's own node"), and the same release makes `checkPub` a pinned public RPC on mainnet. Neither public RPC sees a transaction the wallet has pending through its own RPC: U-7 of round 3 (the claim replaces the user's other pending transaction) is back on mainnet | r6 (two fixes that do not fit) | `poc-mainnet-claim-nonce-from-pinned-rpc` | 07 |
| R8 | Medium | `web/dist` | The shipped bundle is again not the build of the source (built 23:54 on the 24th, swap.mjs changed 09:48 on the 25th); its SHA256SUMS matches it. The page that would be published completes a sale on a claim of any depth and still takes the higher nonce | r5 and r6 | `poc-dist-stale-again` | rebuild |
| R9 | Low | `bot.mjs` `handleBuy` refunds | Two refund branches remain after the merge; the second (model patch 01) still builds the refund from relay 0 alone (`ice.account`, `ice.buildContext`): the O-1 single point of failure is back on that path | r5 (merge leftover) | `poc-buy-refund-second-branch-relay0` | 05 |
| R10 | High (packaging, at the time of review) | `data/risk-list.json` | The frozen r6 had no `data/` folder: the resolver could not start (ENOENT), the page could not be built, and `npm test` failed in every resolver test. The file appeared in the r6 tree at 10:04:58 on the 25th (not from this review); with it `npm test` passes 63/63 | r6 copy | `poc-missing-risk-list` | none needed now |
| R11 | Low | `bot.mjs` buy claim, sale refund; `swap.mjs` sale "completed" | Depth checks never complete on a chain that makes no new blocks (a quiet test chain, a stalled devnet): swaps stay open and are polled forever. The sale refund is confirmed at state 3 with no depth at all, and a stale read after the refund deletes `refundTx` so the swap is never marked done | r6 | code reading | text |
| R12 | Low | `bot.mjs` `checkConfig` | The "same relay listed twice" check compares host names as spelled: `http://127.0.0.1:17669/api` and `http://localhost:17669/api` pass as two independent relays | r5 | code reading (shown below) | text |
| R13 | Low | `protocol.mjs` + r6 `timing.maxStaleSeconds` | The stale-tip margin now follows `ice.maxStaleSeconds`, which nothing bounds: a value such as 3 600 (or the 10 000 000 used by some tests) makes every sale check fail "expires too soon" without a word | r6 | code reading | text |

Earlier finding of this review now fixed in r6: the claim nonce was the higher pending count of both
views (merge of apt patch C with client patch 01), so one RPC could choose a gapped nonce even with
the wallet's node present (`poc-claim-nonce-max-strands-claim`, passes on r5, fails on r6).

Pre-existing, not a regression (the round-2 client fuzzer found it again; it also shows on r4 and
r5): on a purchase, once `secretOut` is set without the claim having left (a signer failure that
does not say `secretNotSent`), the claim is sent again while `!l.expiryFinal`, even after the tip
has passed the ROOT lock's expiry height; that send is the first real reveal and cannot land
(`audit2/fuzz/cases/client-reveal-unsafe-1939462834.json`: "ice claim: only -22 blocks left",
then the user loses the tokens). The resend gate should be `tip.height < l.expiryHeight`, not only
`!l.expiryFinal`.

## R1 Critical: two steps of one swap at once, two locks for one order

**Where.** `tickInner` (`src/resolver/bot.mjs`):
`await Promise.race([step(e), new Promise((r) => setTimeout(r, stepMs).unref?.())])`. The race only
stops waiting; `step(e)` goes on. The next tick puts every swap that is not done back in the queue,
including the one whose step is still running. `handleSell` decides to lock under
`if (!e.lockTx)`, read once at its top, and sets `e.lockTx = "pending"` only after its checks; the
purchase branch has the same shape (`if (!e.myLock)`).

**Steps.** A taken sale; the "prior lock" search (`eth_getLogs`) is answered late, with the logs of
the moment it was asked. Tick 1: the step waits on it past `stepTimeoutMs`. Tick 2: the same swap's
step runs, passes every check and locks (nonce N). The first step wakes up: its prior-lock answer
is stale (no lock), it reads the pending nonce (N+1) and locks again. Two token locks with the same
hash lock to the user; the user claims both with the one secret.

The PoC uses `stepTimeoutMs: 1500` to be quick; with the default 60 s the same happens when the reads
before the lock take longer than a minute: the RPC client waits 20 s per call with two retries,
an IceRoot relay 6 s per call, a price feed 10 s, and a hostile RPC or relay chooses its latency.
The purchase path locks ROOT twice the same way.

**Impact.** The resolver pays one order twice. Anyone who controls the latency of one read (an RPC,
a relay, a price source) can arrange it.

**Fix (patch 01).** Never run two steps of one swap at once: a set of swaps whose step is still
running; the next tick skips them.

## R2 High: one relay's low nonce stops every claim and refund

**Where.** r6 `claimContext`: `nextNonce = min(accs.map((a) => a.nextNonce))`. The comment says a
too-low nonce "is simply rejected by the chain and retried, never a loss"; it is retried with the
same nonce while the relay keeps reporting it.

**Steps.** Two relays; the resolver's account nonce is 5. A sale up to the resolver's token lock;
the user claims the tokens. One relay answers `/account/details` with nonce 0. Every ROOT claim
is signed with nonce 1 and refused; every resend (each 30 s) again uses nonce 1. The user's ROOT
lock reaches its expiry and the user refunds it. The control (the relay honest again) claims at once.

**Impact.** The resolver gives the tokens and never gets the ROOT. In r5 only relay 0 could do this
(`firstOk`); in r6 any relay of the set can, including one that merely lags.

**Fix (patch 05).** Neither the lowest nor the highest nonce may rest on one relay: sign the claim
(or refund) for every distinct nonce the relays report, lowest first, and submit until one is
admitted. Extra drafts are harmless (the chain takes one claim of a lock). The same patch puts the
two purchase refund branches into one, built the same way (R9).

## R3 High: a stale state-file lock blocks every restart

**Where.** `startResolver`: `openSync(lockFile, "wx")`, removed only in `stop()` (and in the
"state file missing" refusal). The pid written into it is never read.

**Steps.** (1) The RPC fails the escrow's `maxLockAmount` read once at start: `startResolver` throws
after taking the lock; the next start refuses with "lock exists". (2) A resolver process is killed
(SIGKILL): the restart refuses although nothing runs.

**Impact.** A routine crash or reboot becomes an outage that lasts until someone deletes the file.
Sales whose secret becomes public in that time lose their ROOT side (about 2 h window), and expired
locks of the resolver stay unrefunded. Before r5 the restart simply worked.

**Fix (patch 02).** Take over a lock whose pid is not a running process; give the lock back when
the start fails after taking it (`startResolver` wraps the rest of the start).

## R4 Medium: the 404 fallback makes one relay's answer terminal (sale)

**Where.** `advanceSell`: `rec.iceDegraded = false`; the agreed read returns null as soon as one
relay answers 404; then `if (!mine) { const any = await m.iceLockAny(...) ... }` without
`rec.iceDegraded = true`. The guard `if (mine?.state === "refunded") { if (rec.iceDegraded) ... }`
therefore passes.

**Steps.** Two relays; one has not seen the user's new lock yet (404), the other says "refunded". The
sale becomes `refunded` (terminal: `advance` never reads it again). When the first relay catches up
and shows the lock open, nothing changes.

**Impact.** The user is told the ROOT came back while it is still locked; the page never offers the
refund. Funds held until the user refunds by hand. This is U-4 again, through the path model patch 02
added next to client patch 01's guard.

**Fix (patch 03).** Mark the fallback read degraded.

## R5 Medium: the "claimed" branch of a purchase holds back the refund

**Where.** `advanceBuy`: the r5 rule "once the token lock has expired the resolver can no longer
take it: the refund below goes first" is in the `l?.state === "open"` branch only. In the
`l?.state === "claimed"` branch every path returns (`iceClaim` or "waiting for every relay to
agree") before the refund.

**Steps.** Desktop wallet; the page showed the secret (`secretOut`), the user did not claim in time,
the ROOT lock expired, the token lock expired. One relay says the ROOT lock is "claimed", the other is
down. Three ticks: "claim again now", no refund. Control: the same relay saying "open" gives
`refund_due` at once.

**Impact.** The tokens stay locked for as long as one relay says "claimed" (the resolver cannot take
them either: grief, not theft).

**Fix (patch 04).** Check the token lock first; when it has expired, skip the "claimed" branch and
fall through to the refund.

## R6 Medium: a claim by someone else ends the purchase without depth

**Where.** `handleBuy`: `if (userLock?.state === 1) e.claimTx = await evmClaim(...); else e.claimTx = "already " + state`.
The r6 depth block skips every `claimTx` that starts with "already", and `step` marks such a swap
done.

**Steps.** The user claims the ROOT (the secret is public). Before the resolver's next tick, a third
party submits `claim(userLock, secret)` (the escrow pays the recipient whoever submits). The resolver
records `already 2`, done, one block deep. The block is reorganized away: the user's token lock is
open again; the resolver never looks at the swap again; the user refunds after expiry.

**Impact.** The resolver gives the ROOT for nothing, in exactly the reorganization the r6 change was
meant to cover. Needs a reorganization deeper than the confirmation of that one claim and a claim
not re-included, so the likelihood is low; the cost when it happens is the whole order.

**Fix (patch 06).** Record another party's claim with its own marker ("claimed by another"), which
the depth block confirms or undoes like the resolver's own claim.

## R7 Medium: on mainnet the claim's nonce comes from a public RPC

**Where.** r6 `advanceSell`: `const nonceView = act.evm.checkPub ?? m.evmPub` (and the nonce
re-check above it). r6 `web/app.mjs` `evmAct`: with `requireSecondView` (mainnet) `checkPub` is
`http(cfg.evm.secondViewRpcUrl)` (https://eth.llamarpc.com), not the wallet.

**Steps.** The user has a payment pending at nonce 5 through the wallet's own RPC (a private or
MEV-protected RPC, the default in several wallets). The configured RPC and the pinned RPC both count
5 pending. The claim is signed with nonce 5: refused as an underpriced replacement, then the 25 %
bumps replace and drop the user's payment (round 3, U-7). The PoC also checks that the page builds
`checkPub` from `secondViewRpcUrl` on mainnet.

**Impact.** A pending transaction of the user's disappears, or the claim waits behind it. A second
effect of the same change: when that one public endpoint is down or rate-limits, the cross-check
`readEvmLock(checkPub)` fails and the sale says "your wallet's node sees this lock differently" and
never reveals (fail-safe, but the message is wrong and a single public endpoint now gates every
mainnet sale).

**Fix (patch 07).** Keep the two roles apart: `walletPub` (the wallet's provider) for the nonce,
`checkPub` (independent) for the cross-check; the page passes both.

## R8 Medium: web/dist is stale again

`web/dist` was built at 23:54 on the 24th; `src/client/swap.mjs` changed at 09:48 on the 25th. The
shipped `app.js` has no `eventName:"Claimed"` (no depth before "completed") and still takes the higher
nonce; a build of the source has both. The shipped SHA256SUMS matches the shipped files, so the
documented check passes. (r5 had the same problem: its dist lacked the stale-tip margin and the IceRoot
client changes.) Fix: rebuild with `node scripts/build-web.mjs` after the last source change and add
a test that builds into a temporary folder and compares `app.js` with `web/dist/app.js`.

## R9 Low: the second purchase refund branch uses relay 0 alone

Two branches remain: the first (from ops patch 01) uses `claimContext`; the second (model patch 01,
"some relay shows the refund due even if the first open answer does not") uses `ice.account` and
`ice.buildContext()` of relay 0. With relay 0 saying "open, not final" and failing `/account/details`,
the resolver's expired ROOT lock is never refunded (control: refunded once relay 0 answers). Patch 05
merges the branches.

## R10 High at the time of review: data/risk-list.json missing

The frozen r6 had no `data/` folder (`.gitignore` keeps `data/risk-list.json` with `!data/risk-list.json`,
but a copy that honours only `data/*` drops it). Effect: `startResolver` throws ENOENT, `web/app.mjs`
cannot be bundled ("Could not resolve ../data/risk-list.json"), `npm test` fails in every resolver
test. The file was added to the r6 tree at 10:04:58 on the 25th, identical to r5's. Recommended: a
test that fails when the file is missing, and a release check that copies the tree with git
(`git archive`) rather than by hand.

## R11 to R13 Low (code reading)

- **R11.** `confirmationsOf(at) >= minConfirmations` needs new blocks: on a chain that does not make
  them, `claimConfirmed` (purchase) and "completed" (sale, page) never come and the swap is polled for
  ever. The sale refund is confirmed when `getLock` reads state 3, at any depth; and if one stale read
  shows state 1 after the refund, `refundTx` is deleted, the next refund reverts in `evmRefund`, and
  the swap is never marked done. Suggest: confirm the refund at depth like the claim, and on a revert
  read the lock again before deleting anything.
- **R12.** `checkConfig` normalises host names by case only: `127.0.0.1`, `localhost`, `[::1]` and
  other spellings of one machine count as distinct relays (`checkConfig({... ice: { relays:
  ["http://127.0.0.1:17669/api", "http://localhost:17669/api"], minRelays: 2 } ...})` passes).
  Suggest: refuse two loopback relays, and compare resolved addresses where possible.
- **R13.** `timing.maxStaleSeconds` follows `ice.maxStaleSeconds` (r6). `staleBlocks = ceil(maxStale /
  blockSeconds)` is subtracted from every margin; nothing bounds it, so a large value makes every
  sale fail "expires too soon" and every purchase claim "too little time". Suggest: `checkConfig`
  bounds it (for example at most 600 s) and the page passes the same value to `IceRootApi`'s
  `expect` (it passes none today, so the page accepts 120 s-old tips while its margin may count more).

## Patches

In `patches/`, unified diffs against r6, not applied. Each applies alone to r6 (`patch -p1
--dry-run`), all seven apply together, and `npm test` passes on a copy of r6 with all of them (63 of
63). With them, every PoC of R1 to R7 and R9 fails at the step that showed the problem
(`poc-dist-stale-again` still passes: it needs a rebuild, not a patch).

| Patch | Findings |
|---|---|
| `01-one-step-per-swap.diff` | R1 |
| `02-state-lock-stale-and-failed-start.diff` | R3 |
| `03-sell-404-fallback-is-degraded.diff` | R4 |
| `04-buy-expired-token-lock-refund-first.diff` | R5 |
| `05-resolver-nonce-try-each-and-one-refund-branch.diff` | R2, R9 |
| `06-buy-claim-by-another-confirmed-at-depth.diff` | R6 |
| `07-claim-nonce-from-the-wallet.diff` | R7 |

## Earlier PoCs on r6

All 116 earlier test files (audit/, audit2/, audit3/) were run on r6 (with `data/risk-list.json` in
place), one file at a time; the full table with the first error of each is in
`earlier-pocs.md`. Counts:

| Result | Files |
|---|---|
| Fixed (fails at the step that showed the problem, or the fix refuses at start) | 85 |
| Still present | 7 |
| PoC obsolete (depends on old internals or cannot show the fix) | 9 |
| Skipped (need the IceRoot devnet, not started here) | 5 |
| Not PoCs (property tests and fuzzers; see the notes) | 10 |

Still present: `audit3/apt/poc-buy-reveal-relay-collusion` (patch B was never merged),
`audit3/apt/poc-sell-reveal-no-independent-check` (off mainnet: `requireSecondView` is opt-in),
`audit2/web/poc-mainnet-zero-escrow` (placeholder escrow in the mainnet config),
`audit3/client/poc-registry-spam-indicative` (no patch, documented), and three that pass on r4 too
(`audit/board/poc-request-spam`, `audit/escrow/poc-token-changes-after-lock`,
`audit/resolver-vs-user/poc-quote-price-unbounded`).

Obsolete harnesses: `audit/user-vs-resolver/harness.mjs` lists one relay twice and sets no
`RESOLVER_FIRST_RUN` (now refused by `checkConfig` and the state-file check); with a two-line shim on
a scratch copy all five of its PoCs fail at their assertions (fixed). `audit2/fuzz/lib/resolver-world.mjs`
deletes `state.json` but not `.bak` between runs, so the resolver refuses to start; with a shim the
fuzzer runs (below).

## Fuzzing on r6

- `audit2/fuzz/client-fuzz` (400 runs, seed 907334393; 800 runs, seed 777): no new kind of violation
  other than `reveal-unsafe` (seed 1939462834), which replays the same on r4, r5 and r6 (see the
  pre-existing note in the summary). The other kinds are those in audit2/fuzz/findings.md, with
  colluding or faulty relays.
- `audit3/client/replay-fuzz-cases.mjs`: of the five round-3 cases, `refund-blocked` is fixed (since
  r5); `refund-blocked-by-relay`, `refund-not-offered-by-relay`, `refund-not-resent` and
  `throw-escapes` show as on r4.
- `audit2/fuzz/resolver-fuzz` (40 runs, seed 4242, with the shim): see `fuzz-runs.md`.
- `audit3/escrow/fuzz`: its model predicts `TransferFailed` where the r6 escrow now reverts
  `BadHashLock` for sha256 of 32 zero bytes (an intended r6 change): the model needs updating; no
  contract fault found. `audit/escrow/fuzz` (its own seed) passes.

## Files

- `poc-*.test.mjs`: one per finding (`node --test audit5/regressions/<file>`), plus
  `poc-claim-nonce-max-strands-claim` (fixed in r6, kept as a guard). Each asserts the bad behaviour.
- `earlier-pocs.md`: every earlier PoC with its r4 and r6 result and classification.
- `fuzz-runs.md`: fuzz commands, seeds and results.
- `run-earlier-pocs.sh`: the runner used for the table.
- `patches/`: the recommended patches.
