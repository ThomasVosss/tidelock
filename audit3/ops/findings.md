# Third round: the resolver's operational security under sustained attack

Scope: `src/resolver/bot.mjs` and what it relies on (`src/board/nostr.mjs`, `src/relay/server.mjs`,
`src/iceroot/api.mjs`, `src/iceroot/core-base.mjs`, `src/evm.mjs`, `src/risk.mjs`,
`config/resolver.sepolia.example.json`, `scripts/new-ice-key.mjs`), run against the harness in
`test/helpers/resolver-harness.mjs` (in-process EVM, scriptable IceRoot node, relay, controllable clock).
Node 22, no network, nothing installed. Nothing in `src/`, `contracts/`, `web/`, `test/` or `scripts/`
was changed.

What is here:

| Path | What |
|---|---|
| `poc-*.test.mjs` | One proof of concept per finding. Each asserts the bad behaviour, so after its patch it fails at the step that showed the problem |
| `_lib.mjs` | IceRoot relay proxy (down, hang, rate limit), a hostile board relay, event-loop measurement, the two swap flows up to the resolver's lock |
| `load/stress.mjs`, `load/run.log` | Load measurements: relay flood, IceRoot request rate per open swap, tick latency |
| `load/ws-frame-limit.mjs` | The largest frame a board relay can make the resolver accept |
| `patches/*.diff` | Recommended changes as unified diffs, not applied |
| `checklist.md` | Hardening checklist for operators |

Run one PoC: `node --test audit3/ops/poc-relay0-spof-claim.test.mjs` (the memory one with
`node --expose-gc --test ...`). Run the measurements: `node --expose-gc audit3/ops/load/stress.mjs`.

## Summary

| # | Severity | Finding | PoC | Patch |
|---|---|---|---|---|
| O-1 | High | The first IceRoot relay is a single point of failure for claims and refunds | `poc-relay0-spof-claim` | 01 |
| O-2 | High | A state file missing after a crash (or a wrong working directory) starts the resolver empty, without a word | `poc-state-missing-main` | 02 |
| O-3 | High | After a restore from an older state, a purchase is locked twice: the chain search sees open locks only | `poc-buy-restore-double-lock` | 03 |
| O-4 | High | Two processes on one state file erase each other's swaps; nothing stops a second process | `poc-state-file-race` | 02 |
| O-5 | High | A claim fee above the ceiling: sales are still quoted and locked, then the ROOT can never be claimed | `poc-fee-ceiling-sell` | 04 (after 01) |
| O-6 | High | One hung or rate-limiting IceRoot relay freezes the whole loop: 15 s per read, serialized over swaps; per-call 429 back-off | `poc-hang-relay-tick-latency`, `load/stress.mjs` | 08 |
| O-7 | High | Board CPU amplification: a TAKE costs one signature check per open quote; copies of an event are verified before the duplicate check | `poc-take-flood-cpu` | 06 |
| O-8 | High | `risk.*.envKey` can name `RESOLVER_EVM_KEY`: the private key is sent to the screening URL | `poc-config-footguns` | 07 |
| O-9 | High | One IceRoot relay (or the same relay listed twice) is accepted on any network; `ice.minRelays` is ignored by the resolver | `poc-single-relay-silent` | 07 |
| O-10 | Medium | A state write that fails stops claims | `poc-save-failure-blocks-claim` | 05 |
| O-11 | Medium | `perAuthor` and the pool's `seen` sets grow one entry per request, for good | `poc-unbounded-perauthor-seen` | 06 |
| O-12 | Medium | Log injection and log flooding from any board relay (NOTICE text verbatim, up to about 128 MB a frame) | `poc-log-injection` | 06 |
| O-13 | Medium | Unsafe values start without a warning: `ice.maxFee "0"`, `minConfirmations 0`, `safetySeconds 0`, `failClosed false` | `poc-config-footguns` | 07 |
| O-14 | Low | The seed file's default path is not git-ignored; the resolver takes the seed only from the environment | (shell check below) | 09 |
| O-15 | Info | Residual: the quote budget is still charged before proof of funds (E-4 of round two) | – | – |

All numbers below are from this machine (2 cores, 8 GB, Node 22.23), against the in-process harness.

## Measurements

| What | Number |
|---|---|
| Schnorr verification of one board event (JS) | about 1.1 ms; signing 2.1 ms; a 14-bit proof of work 42 ms in JS |
| Board relay, one client offering 7 000-8 000 valid events/s | 120 accepted per minute (per-IP cap held); 50 000 bad-signature frames rejected in 2 s, none stored |
| IceRoot requests per tick, per relay | about 1 per open taken swap (1, 5, 10, 20 swaps: 2, 6, 11, 21) |
| Same at the example `pollMs` 5 000 | 24, 72, 132, 252 per minute: about 25 open swaps pass a public relay's 300 per minute |
| Tick, healthy relays | 46 ms (5 swaps), 90 ms (10), 257 ms (20) |
| Tick, one of two IceRoot relays hanging | 90 s with 6 swaps, 300 s with 20 swaps |
| Tick, one relay answering 429 | 15 s per rate-limited read (1+2+4+8 s back-off in each call) |
| Claim path with relay 0 hanging | 45 s per tick for one swap, and no claim |
| TAKE flood, 300 events | 871 ms with no open quote; 10.6 s with 20 open quotes (35 ms per TAKE), longest event-loop stall 6.2 s; a tick started during the flood took 12 s |
| One valid TAKE replayed 2 000 times by a relay | 5.2 s of resolver work |
| Retained heap per flooded request (distinct board keys) | about 360 bytes, permanent (`perAuthor` and `seen`) |
| Requests the resolver can take in from one relay | about 100 per second (signature checks), so about 3 GB of heap a day at that rate |
| Largest frame from a board relay | about 128 MB accepted; four 8 MB NOTICE frames wrote 34 MB of log |

## O-1 High: the first IceRoot relay is a single point of failure for claims and refunds

**Where.** `src/resolver/bot.mjs`, handleSell (claim and resend) and handleBuy (refund): the
transaction is built with `ice.account(iceKey.address)` and `ice.buildContext()`, where
`ice = apis[0]`. Reads use `readLockAny` / `statusAny` and submission goes to every relay, but the
nonce, configuration and fees come from relay 0 only.

**Steps.** Two relays, relay 0 a proxy in front of the honest node. A sale up to the resolver's token
lock; the user claims the tokens; relay 0 answers 503 or hangs. The resolver logs
`swap …: /account/details: unavailable` every tick, never signs the claim; the user refunds its ROOT
after expiry. With relay 0 hanging each tick also takes 45 s. On a purchase, the resolver's own
expired ROOT lock is not refunded while relay 0 is down.

**Impact.** Loss of the ROOT side of every sale whose reveal falls into an outage of relay 0 longer
than the claim window (about 2 h). R-2 and F-1 were meant to fix exactly this; the round-two PoC
took the second relay down, so the first one was never tested.

**Fix.** Patch 01: build claims and refunds from the first relay that answers (`claimContext`).

## O-2 High: a missing state file starts the resolver empty

**Where.** `save()`: `renameSync(stateFile, stateFile + ".bak")` then `renameSync(tmp, stateFile)`.
At start, `readState(stateFile)` returns null for a missing file and `mine = {}`; the `.bak` copy is
used only when the main file does not parse.

**Steps.** A sale up to the resolver's token lock; the files left as a crash between the two renames
leaves them (no `state.json`, a current `.bak` and `.tmp`); restart after more than 120 s. The state
is empty; the user claims the tokens; no claim of the ROOT is ever made; the user refunds the ROOT.
The same empty start happens with a relative `stateFile` (the example config) and the bot started
from another working directory, or a typo in the path. Nothing on chain is searched at start, so the
resolver's own open locks are forgotten for good. (A restart within 120 s with lost state re-quotes
the old requests it hears again; the sell-side chain search then adopts the earlier lock, which is
why the PoC waits 10 minutes.)

**Impact.** Loss of every swap in flight, after one crash at the wrong moment or one wrong path.

**Fix.** Patch 02: keep `.bak` by a hard link and replace the file in one rename (no moment without a
state file), `fsync` before the rename, refuse to start when the file is missing but `.bak` or `.tmp`
exists or the run is not marked as the first (`RESOLVER_FIRST_RUN=1`). Also recommended: at start,
list the resolver's own open locks on both chains and refuse to start if any is unknown to the state.

## O-3 High: a purchase is locked twice after a restore from an older state

**Where.** handleBuy, the search before locking: `ice.incomingHashLocks(o.userIce)`, which asks the
node for `state: "open"` locks only (`src/iceroot/api.mjs`).

**Steps.** A purchase up to the resolver's ROOT lock; a copy of the state as it was before the lock;
the user claims the ROOT (normal, minutes after the lock); restart from the older copy. The search
misses the claimed lock and the resolver locks the ROOT again. The secret is already public, so the
second lock is claimable at once. The PoC ends with 2 000 ROOT paid for a 1 000 ROOT order. Even if
nobody claims the second lock, the resolver no longer knows its first lock, so it never reads the
secret from it and never claims the user's tokens: the user refunds them after 12 h.

**Impact.** One order paid twice, or paid once for nothing. The README's "even an old copy never
makes it lock twice" holds on the sell side (the EVM search reads every `Locked` event) but not here.

**Fix.** Patch 03: search every state (`state: null`) and adopt a claimed lock, whose secret the
claim step then reads. The fake node of the harness lists open locks whatever is asked, so the PoC
still passes with the patch; the effect depends on the real node API returning closed locks when no
state is given, which needs checking on the real API. A stronger rule: never lock ROOT for a hash
lock whose secret is already public on IceRoot, and keep an append-only log of every lock sent, kept
apart from the state file and from its backups.

## O-4 High: two processes on one state file

**Where.** No exclusive lock anywhere; `save()` writes the whole `mine` of the process.

**Steps.** Two resolver processes, same keys, same state file, each hearing a different request (two
board relays). Each quotes its own. After both save, the file holds one swap and `.bak` the other;
a restart from the file has no record of the second swap. The two processes also write the same
`.tmp` name, so their writes can interleave into a file that does not parse.

**Impact.** A swap the other process erased is abandoned: no claim, no refund, after the owner
restarts. Common triggers: a manual start next to a systemd unit, an overlapping restart, two hosts
on one network path. Two processes also both answer and both search for the same user lock; on a
purchase both may lock when the second reads a nonce after the first submitted.

**Fix.** Patch 02: an exclusive `state.json.lock` taken at start (`O_EXCL`), removed on stop; a
second process refuses to start. Operators: one instance per key, enforced by the service manager.

## O-5 High: sales are locked while no claim can be signed

**Where.** The fee ceiling (`core.maxFee`, `ice.maxFee`) is met only at the claim. A sale signs
nothing on IceRoot before the resolver locks its tokens.

**Steps.** `ice.maxFee` below the claim fee (here "1"; the same as a fee schedule that rose above the
ceiling). The resolver quotes, locks the ETH, the user claims it; every tick logs
`FeeTooHigh: fee 37937500000000000 is above the ceiling 1: not signed`; no claim; the user refunds
the ROOT after expiry. New sales go on being quoted and locked.

**Impact.** A loss per sale for as long as the schedule is above the ceiling, with only a log line.

**Fix.** Patch 04 (needs patch 01): before locking tokens, sign and drop a probe claim; on FeeTooHigh
do not lock. Also: stop quoting sales while the probe fails, alert, and consider a claim ceiling
relative to the order rather than one absolute value.

## O-6 High: one slow relay freezes the whole loop

**Where.** `IceRootApi` waits 15 s per request; `#post` retries a 429 itself with 1+2+4+8 s waits;
`statusAgreed` and `readLockAgreed` wait for every relay (`Promise.all`); `tickInner` handles the open
swaps one after another; `postLocked` waits up to 10 s for a board relay; status and lock caches do
not share a request in flight.

**Steps and numbers.** One of two relays hanging: 90 s for one tick with 6 open swaps, 300 s with 20.
One relay answering 429: 15 s per read. Each open taken swap costs about one IceRoot request per tick
per relay; at the example `pollMs` 5 000 about 25 open swaps pass a public relay's 300 a minute, and
then the per-call back-off keeps the client over the limit (each refused retry counts on many
gateways). Open swaps are cheap for an attacker to hold: a take that names a lock that never appears
lives about 17 minutes (R-1), and taken swaps do not count against `maxOpenQuotesPerPayer`.

**Impact.** A swap whose secret just became public waits for every other swap's stalls before the
resolver looks at it. With a few dozen swaps and several stalled reads each the stall reaches the
order of the claim window (about 2 h on a sale), and the resolver is rate limited for as long as it
has that many swaps open.

**Fix.** Patch 08: swaps holding money of the resolver first, a few at a time, each step bounded;
one back-off per relay client instead of retries in every call; shorter timeout (6 s); status
requests in flight shared. Also recommended: poll each swap on a schedule that follows its next
deadline, and a health check that alerts when a tick takes longer than a minute.

## O-7 High: board CPU amplification

**Where.** `RelayPool.#onMessage` verifies the signature before the duplicate check. `onTake` calls
`readTake` for every open quote; `readTake` calls `body()`, which verifies the signature again each
time. Everything runs on the event loop that runs the tick.

**Numbers.** 300 TAKEs tagged with the resolver's board key (no proof of work, any key): 871 ms with
no open quote, 10.6 s with 20 open quotes (35 ms per TAKE), event-loop stall up to 6.2 s, a tick
started during the flood 12 s. One valid TAKE replayed 2 000 times by one relay: 5.2 s of work.

**Impact.** Any board relay (public relays are untrusted by design) or anyone publishing to one can
keep the resolver's loop busy indefinitely: no quotes, and locks and claims delayed. The cost grows
with the resolver's own success (more open quotes).

**Fix.** Patch 06: the duplicate check before verification, bounded `seen` sets, and `onTake` looking
only at the swap the TAKE names (its `e` tag and author) before any check.

## O-8 High: `envKey` sends a signing key to a third party

**Where.** `buildRisk()`: `apiKey: env[rc.api.envKey]` and the same for the explorer: any variable
of the environment.

**Steps.** `risk.api = { url: "http://<host>/v1/address/{address}", header: "X-API-Key",
envKey: "RESOLVER_EVM_KEY" }`. On the first request that passes proof of funds, the screening server
receives the resolver's EVM private key in `X-API-Key` (asserted in the PoC). With the explorer the
key goes into a URL query string, and so into server and proxy logs.

**Impact.** Loss of the hot wallet. Needs a configuration made or edited by someone else (a shared
template, a guide) or a mistake; nothing warns.

**Fix.** Patch 07: never pass a `RESOLVER_` variable to a risk source, and refuse names that look like
signing secrets.

## O-9 High: one IceRoot relay is accepted

**Where.** `startResolver` never reads `ice.minRelays` (only `src/client/swap.mjs` does) and drops
exact duplicates silently. The README says mainnet requires two relays.

**Steps.** (1) `relays: [same, same]` and `minRelays: 2`: the resolver runs on one relay and locks real
tokens. (2) One relay that reports its tip as finalized: the resolver locks tokens against a ROOT lock
made one block earlier, final on no honest node.

**Impact.** Every protection of H-3 and M-1 rests on two independent relays agreeing; with one, a
lying or broken relay decides finality, time left and fees. Duplicates written differently
(`/api` and `/api/`, `localhost` and `127.0.0.1`) are not even dropped.

**Fix.** Patch 07: compare normalized URLs, refuse duplicates, enforce `ice.minRelays` (2 by default
on chain 1).

## O-10 Medium: a failed state write stops claims

**Where.** handleSell sets `e.secret` and calls `save()` before it signs the claim; handleBuy the same.

**Steps.** After the user's claim, every save fails (`EISDIR` here, as `ENOSPC` would): the claim is
never sent. The disk can be filled from outside (O-12, and one log line per refused request).

**Impact.** A disk problem becomes a missed claim window. The state file also grows for 30 days
(every quote is kept a month, done or not); by estimate, not measured, a few quotes a minute keep
hundreds of MB in it, and past about 512 MB `JSON.stringify` fails with the same effect.

**Fix.** Patch 05: for claims and refunds the write is best effort and alerts. Also: shorter
retention for quotes never taken, compact JSON (patch 02 drops the indentation), an alert on file size.

## O-11 Medium: unbounded structures

**Where.** `perAuthor` (`recentOf` sets a key for every request that passes the proof of work, even
one refused right after, and nothing deletes keys); `seen` in every `RelayPool` subscription;
`usedHashLocks` (bounded by the state, but never pruned in memory); the risk cache (keys never
deleted, bounded by funded addresses).

**Numbers.** About 360 bytes kept per request, after GC. A public relay delivers requests without the
local relay's per-IP cap; the resolver takes in about 100 a second (signature checks), about 3 GB of
heap a day. The proof of work (14 bits) is the sender's only cost.

**Fix.** Patch 06: sweep `perAuthor` every minute, bound `seen`. The local relay's own maps held:
`budgets` is swept, the store is capped at 50 000 events.

## O-12 Medium: log injection and log flooding

**Where.** `RelayPool` logs NOTICE text verbatim; IceRoot and HTTP error bodies reach the log through
error messages (`not JSON: <body>`).

**Steps.** A board relay sends a NOTICE with a newline and a timestamped `[resolver] … claimed the
user's ROOT` line: it prints as a separate, real-looking entry. Escape sequences pass through. Four
8 MB NOTICE frames wrote 34 MB of log; the client accepts frames up to about 128 MB
(`load/ws-frame-limit.mjs`).

**Impact.** False entries in the record an operator acts on; a disk filled from outside (then O-10).

**Fix.** Patch 06: one line, printable characters, bounded length for everything logged; NOTICE rate
limited to a few a minute.

## O-13 Medium: unsafe values accepted silently

`ice.maxFee "0"` (no IceRoot claim or refund can ever be signed), `evm.minConfirmations 0`,
`timing.safetySeconds 0`, `risk.failClosed false`, a single IceRoot relay: the resolver starts and
quotes under all of them. Also, from reading the code (no PoC): `ice.maxFee` has no upper bound; `evm.fromBlock 0` (the example
config) makes every log search scan the whole chain, which public RPCs refuse or answer slowly, and
then locks on purchases and lock recovery after a crash stop; a change of `evm.escrow` while swaps
are open makes the resolver read the new escrow for old swaps (no claim, no refund); USDC-only
markets have no ETH gas reserve check, so claims can fail for lack of gas. Fix: patch 07 refuses the
first group and `fromBlock 0` on chain 1; the rest is in `checklist.md`.

## O-14 Low: seed file handling

`scripts/new-ice-key.mjs` writes `config/resolver-ice.seed` by default; `.gitignore` covers
`config/resolver.json` and `data/*`, not that file:

```
$ git init; touch config/resolver-ice.seed config/resolver.json data/resolver-state.json; git status --porcelain
?? .gitignore
?? config/resolver-ice.seed
```

The script reads an existing seed file without checking its permissions, and the resolver takes the
seed only from the environment (readable by other processes of the same user, unit files, crash
reports). Error messages for a malformed key or seed were checked and do not echo the value. Fix:
patch 09 (ignore `*.seed`, default to `data/`, refuse group or world readable files,
`RESOLVER_ICE_SEED_FILE`).

## O-15 Info: residual from round two

`quoteTimes.push` still happens before the proof of funds and the risk check, so requests from
made-up addresses (one 14-bit proof of work each) use up `maxQuotesPerMinute` for everyone
(E-4 / bypass 5 of round two). Not repeated here.

## Patches

Each diff applies on its own to the current tree (`patch -p1 --dry-run`), and all nine apply in
order. With all applied (in a scratch copy) `test/resolver.test.mjs` passes 5/5, and the PoCs of
O-1, O-2, O-4, O-5, O-7, O-8, O-9, O-10, O-12 and O-13 fail at the step that showed the problem
(O-2, O-4, O-8, O-9 and O-13 now by a refusal at start). O-3 cannot be shown with the fake node (see
O-3). Notes:

- 02 changes the first start: a new resolver needs `RESOLVER_FIRST_RUN=1`, and the harness must pass
  it (`startBot`).
- 04 uses `claimContext` from 01.
- 07 refuses the harness's own `relays: [url, url]`; the harness must list one relay or two distinct.
- 08 changes `src/iceroot/api.mjs`, which the web app shares: the default timeout becomes 6 s and a
  rate-limited relay is skipped for a while instead of retried in each call.
