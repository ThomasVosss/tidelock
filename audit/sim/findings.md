# Live adversarial simulation: findings (r3)

## What ran

`audit/sim/sim.mjs` against this tree (r3), on a fresh IceRoot devnet (`/tmp/audit-sim-r3-devnet`,
1 validator, 8-second blocks, finality about 85 blocks behind the tip), a hardhat node on port
8646 (interval mining every 2 s), and an in-process board relay. The honest resolver ran unmodified
as a child process (`src/resolver/bot.mjs`), so it could be killed with SIGKILL and restarted from its
state file. A second, malicious resolver ran in the simulation process. Every IceRoot client had its
own source address through a local proxy (the devnet limits 300 requests a minute per client).

Command: `node audit/sim/sim.mjs --seed 20261224` (defaults: devnet `/tmp/audit-sim-r3-devnet`,
RPC `http://127.0.0.1:8646`, work dir `/tmp/audit-sim-r3-work`). The seed fixes every choice of
the simulation (actors, modes, amounts, faults, delays); chain timing does not replay to the second.

Timing used (the same inequalities as `DEFAULT_TIMING`, scaled to the devnet and the escrow's
30-minute minimum): user ROOT lock 450 blocks, resolver ROOT lock 180 blocks, user token lock
2700 s, resolver token lock 1860 s, safety 600 s, reveal margin 300 s, finality margin 10 blocks,
order window 300 s.

**Run:** 53 rounds spawned over 35 minutes, then drained; 73 minutes of wall time in all. The run
was stopped by a session restart before the drain finished (16 actors, all long refund paths, were
still in progress, none past its deadline), so the closing clock-skew scenario and the final
balance aggregate did not run. Everything below comes from `run.log`; earlier partial runs against
the previous code are mentioned only where they explain a fix that held.

### Actors and faults

- Honest users (120): sell and buy ROOT for ETH and USDC through `src/client/swap.mjs`, some with the
  desktop-wallet flow (lock made outside the app), some going offline for 1 to 40 minutes.
- Malicious users (59) against the honest resolver: lock and never claim, disappear, claim in the
  last seconds/blocks and then try to refund too, copy another request's hash lock, lock the wrong
  amount / recipient / hash / a too-short expiry, TAKE with a lock id that never exists, take and
  never lock, lock the same quote twice, request spam (one key, and 30 fresh keys).
- Malicious resolver (180 quotes, 22 forged ones, 32 taken by users): never locks, wrong amount,
  wrong hash, wrong token, wrong recipient, lock in a second escrow contract, minimum expiry plus
  early refund attempts, late lock, lock and never claim, double lock, refund race, very short
  ROOT expiry; forged quotes (bad signature, foreign IceRoot address, wrong hash lock, impersonating
  the honest resolver's address, stale); spoofed announcements, LOCKED and TAKE messages for other
  swaps. It quoted 3 % better than the honest resolver on 60 % of requests, so honest users often
  picked it.
- Faults (26 injected): SIGKILL of the resolver and restart (2), **kill while an escrow lock is in
  flight on a stalled chain, then restart before the chain moves** (3, all fired), board relay
  restart (2), EVM time warps (6, 335 s in all), resolver IceRoot API hanging (5, one or both relays),
  resolver EVM RPC returning 503 (2).

### Invariants checked

Per honest swap, at its end: completed at the quoted amounts (exact USDC, exact ETH after the gas
of its own transactions, ROOT within the fees it signed) or everything back less fees; never stuck
past its own lock's expiry. Every minute: the honest resolver's ledger (each swap it locked must end
completed or refunded; a revealed secret it fails to use is a loss), no two escrow locks from the
resolver for one swap, no resolver lock against a user lock with wrong terms, no own lock left open
10 minutes past expiry, and the escrow's ETH and USDC balances equal to the sum of its open locks
(read at the block the event follower reached).

## Results

| Honest swaps | Count |
|---|---|
| completed with the honest resolver, at the quoted price | 34 |
| completed with the malicious resolver (modes it could not profit from) | 17 |
| refunded in full (malicious resolver locked wrong terms) | 6 |
| no quote | 29 |
| quote taken but the lock was not made (`rate_limited`, simulation artifact, see below) | 10 |
| still running at the stop (refund paths, none overdue) | 16 |

Honest resolver, swaps it locked: 40 completed, 10 refunded, 1 still pending at the stop, **0 losses**.
Malicious users: every wrong lock refused (wrong amount 2, wrong recipient 2, short expiry 3), copied
hash locks refused 3/3, the 3 last-moment claims on sales were followed by the resolver's ROOT claim
in time, the 7 "lock and never claim" swaps were refunded to the resolver, fake TAKEs were released.

**Invariant violations: 0.** No honest user ended worse off than completed-at-quote or refunded; no
resolver loss; no double lock (3 of 3 in-flight kills); escrow balances always matched open locks.

## Findings

### Medium

**S-1. A board relay restart cuts the resolver off the board until it is restarted.**
`RelayPool` (src/board/nostr.mjs) reconnects only from `onclose`; `onerror` is empty. Node's
WebSocket fires `error` and no `close` when a connection cannot be established, so after one failed
reconnect attempt (any relay outage longer than about one second) the pool never tries again. The
resolver then receives no requests or TAKEs and cannot publish quotes, announcements or LOCKED, until
the process restarts. Seen in every run with a relay restart (resolver log: `locked message: no board
relay answered in time` repeated until the next restart; the simulation now restarts the resolver
after each relay restart and gives its own pools a shim). Reproduce in isolation: start a relay,
connect a `RelayPool`, close the relay, start it again on the same port after 5 s: `connected()` stays
empty for good (checked on r3 code, Node 22.23). Funds are not at risk (locks are also found on
chain), but a resolver with one relay goes deaf, and with several relays it loses them one by one.
Browsers fire `close` after `error`, so the web page is less affected. Fix: in `#connect`, retry from
`onerror` when the socket never opened (and guard against a double retry), or arm a connect timeout
that closes and retries.

**S-2. The per-address cap on open quotes can be passed by sending requests at the same time.**
`onRequest` counts open quotes from `mine` only; a request still in flight sits in `pending` and is not
counted, and the count is made after several awaits. One funded address sending requests together got
5 sell quotes (one board key) and 3–4 buy quotes (fresh keys) instead of 2 (run.log R18 M59, R33 M110;
resolver log 17:08:14–17:08:16, `quoted` for 5 requests from one IceRoot address, then `this address
already has open quotes`). The fix for R-6 therefore holds only for sequential requests: one funded
address can reserve several times its share for a few minutes, renewable. Fix: record the payer in
the `pending` entry before the first await and count `pending` entries of the same payer.

**S-3. The resolver's IceRoot request volume grows with open swaps and peaks far above a public
relay's budget.** With every relay asked for every tip and lock (statusAgreed, readLockAgreed), the
second relay received 23,960 requests in 73 minutes, more than 300 in 24 of those minutes, and 4,940 in
the minute after a restart (17:16–17:17). With a public relay at 300 a minute per client the resolver
would be rate limited for most of the run; in a run against the previous code with one rate-limited
relay, the resolver got 120 `rate_limited` answers a minute with about 10 open swaps and stopped
quoting. Nothing is lost while the safety windows are long, but quoting, locking and claiming all
stall, and a claim starved past the safety window would be a loss. Fix: poll each open swap on a
schedule that follows its next deadline (not every tick), retire swaps that can no longer act (a lock
that is gone, an expired quote), cache the tip per tick, back off on 429, and document the request
rate a resolver needs from each relay.

### Low

**S-4. The client never refunds a lock after it claimed the other side.** If the counterparty never
claims the user's lock (a resolver that crashes for good after locking), the user's own lock expires
and the swap stays `claimed`: `advance` returns before the refund step. The user then holds both sides,
but the lock sits open until refunded by hand. Not triggered in this run (the one `no_claim` swap was
still in progress at the stop); found by reading `advance` and seen in an earlier run against the
previous code. Fix: when the state is `claimed` and the user's own lock is open and refundable,
offer and send the refund.

**S-5. Requests from relay history are quoted after a restart.** On restart the resolver subscribes
with `since: now − 30 min` and quotes requests it never saw, often long after the user gave up (the
user's wait is 10–12 s). These quotes reserve inventory until they expire. Fix: skip requests older
than the client's quote wait (for example `created_at` older than 60 s).

### Info

- **Clock skew is still the known limit.** The safety window assumes both chains keep pace. The
  closing scenario (EVM clock jumped past a buyer's lock while the resolver's ROOT lock is open, then
  refund plus claim) did not run in this session; it is mechanical and the resolver has no defence in
  code. A resolver could watch the IceRoot tip's timestamp against the wall clock and stop locking
  ROOT when blocks fall behind.
- **Hash-lock reuse is refused only for hash locks the resolver itself quoted.** Copies of hash locks
  it had quoted were refused 3/3; a copy of one it never saw would be quoted (no loss: the copier does
  not know the secret).
- `QUOTE-DOS` observations in run.log are not a finding for r3: the probe request came from the same
  address as the spam, so the per-address cap refused it as designed.

### Simulation artifacts (not findings)

- The 10 honest `take failed (rate_limited)`, and the 4 `ACTOR-ERROR`, come from the simulation: it
  copied the market object per actor, but `iceStatus`/`iceLock` close over the relays the market was
  made with, so every actor's tip reads shared one client's budget. Fixed in sim.mjs after the run
  (`marketFor` rebinds both); the run was not repeated.
- Honest `no_quote` (29) happened while a fault hit the resolver (killed, relay restarted, IceRoot
  API hanging, EVM RPC down) or its inventory share was held by spam; the user's 10-second wait is
  shorter than a quote under a 15-second API timeout.
- "EVM clock … ahead of start offset" in the MON lines is measured from a stale genesis block; the
  offset stayed constant during the run apart from the warps.

## What held up

- **Lock recovery after a crash (R-3).** Against the previous code the in-flight kill produced a
  double escrow lock each time it fired with a single resolver process (3 of 3, one per run; the untracked lock is claimable by
  the user with the public secret, so the resolver pays twice). Against r3 the same fault fired 3
  times with no second lock.
- Fake TAKEs no longer hold inventory (R-1): the 3 fake TAKEs and every other take with no
  matching lock were released (7 times `the taken lock never appeared; released` in the resolver log).
- Every check before moving funds: no resolver lock against a wrong user lock (amount, recipient,
  hash, expiry, token), no honest user claim against a wrong, short, foreign-contract or wrong-token
  lock; forged and impersonating quotes, spoofed announcements, LOCKED and TAKE messages were all
  ignored; early refunds reverted; last-moment claims on both sides left the resolver time to claim;
  double locks by users or by the malicious resolver were answered once.
- Accounting: honest balances matched the quotes exactly (USDC, ETH after gas) and ROOT within signed
  fees; the escrow held exactly its open locks at every check.
- Restarts, RPC outages, IceRoot API hangs and EVM warps up to 335 s delayed swaps but caused no
  loss and no stuck lock.

## Files

`sim.mjs` (the simulation), `run.log` (the run above). The resolver's own log and state file were in
`/tmp/audit-sim-r3-work`. Every process the run started (simulation, resolver, hardhat on 8646,
devnet in `/tmp/audit-sim-r3-devnet`) has been stopped.
