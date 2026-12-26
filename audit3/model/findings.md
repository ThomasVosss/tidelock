# Model checking of the swap protocol: findings

Scope: `src/protocol.mjs`, `src/client/swap.mjs` (advance, advanceSell, advanceBuy, refundStep,
iceClaim, takeQuote), `src/resolver/bot.mjs` (handleSell, handleBuy, tick), `src/iceroot/api.mjs`
(the relay reads they rest on), `contracts/SwapEscrow.sol` and the IceRoot hash-lock rules
(`htlc.rs`), with DEFAULT_TIMING and the e2e timing of `scripts/e2e.mjs`.

Method: an explicit-state model of both chains, both parties' code, the relays, the board and an
adversary (README.md), searched exhaustively within stated bounds (`checker.mjs`). Each bound was
bisected for the exact value where a property breaks (`run.mjs`), and every counterexample against
the code was reproduced on the real code (`poc-*.test.mjs`). The fixes are in `patches/` (not
applied). With all three patches applied, every PoC fails at the step that showed the problem,
`node --test test/*.test.mjs` passes (62/62), and the model with the same rules (`patched: true`, runs P1 to P10)
finds no violation in any configuration where the current code has one.

**States explored: 120 954 457** over all runs (`results/table.md` has them per configuration).

## Summary

| # | Severity | Finding | Model run | PoC | Patch |
|---|---|---|---|---|---|
| F1 | High | BUY: one relay answering 404 for the resolver's own ROOT lock hides the user's claim from the resolver; the user takes the ROOT and refunds the tokens | R1 (S1-resolver) | `poc-buy-lock-gate-404.test.mjs` | 01 |
| F2 | High | One relay's answer during a one-read outage of the honest relays ends a swap for good: SELL records the claim as "already refunded", BUY records its refund as confirmed; the user takes both sides | R3, R4 (S1-resolver) | `poc-sell-already-single-relay.test.mjs`, `poc-buy-refunded-single-relay.test.mjs` | 01 |
| F3 | Medium | SELL: one relay answering 404 for the user's own ROOT lock (or listed first and saying the expiry is not final) stops the user's refund for good; the resolver's BUY refund has the same ordering problem | R5 (S1-user-stuck), R1 (S1-resolver-stuck) | `poc-sell-refund-blocked-404.test.mjs` | 02, 01 |
| F4 | Low | BUY: once the secret is out, the user's own expired token lock is refunded only after a relay reports the ROOT lock's expiry final; a relay that keeps saying "open, not final" holds the refund back for good | code reading, relay rules of the model | none | 02 |
| F5 | Low | BUY: `rec.secretOut` is set after the ROOT claim is sent and never saved before it; a page closed in that window reloads with the secret "private" and stops claiming | crashPersist (see F5) | `poc-buy-secretout-not-saved.test.mjs` | 02 |
| F6 | Low | The margins before funding (SELL) and before revealing (BUY) count from a tip that may be 120 s (15 blocks) old | R10 (S3) | none (pure function, shown by the model trace) | 03 |
| F7 | Info | The e2e timing leaves minutes, not hours: a 26 min IceRoot stall, a ROOT claim that waits 2 min, or a token claim that waits 8 min after a late reveal loses a swap | E1 to E4, E3b | none | none |
| F8 | Info | S2 and S3 rest on at least one honest relay in the agreed set; the test-network page configuration lists one relay | R7 (S2), R8 (S3) | none | none |

The bounds within which each property holds are in "Bounds" below. Within the bounds the code
states (IceRoot up to 1.5x slower plus a 4 h stall, the reveal margins, two honest relays),
S1, S2 and S3 hold for both flows and both adversaries, apart from F1 to F6. L1 holds with 1 h of
relay outage, 1 h of downtime per party, 10 min inclusion delays and a dropped TAKE.

---

## F1 High: BUY, one relay answering 404 hides the user's claim from the resolver

**Where.** `src/resolver/bot.mjs` handleBuy, lines 574-583:

```js
if (e.myLock && !e.onChain) {
  const onChain = await iceLock(e.myLock);   // readLockAgreed
  if (!onChain) { if (e.myLockBytes) await iceSubmit(e.myLockBytes).catch(() => {}); return; }
```

and `src/iceroot/api.mjs` readLockAgreed, line 261: `if (reads.some((r) => r === null)) return null;`.
The read that learns the secret (line 588, any relay) and the refund come after this gate, so the
resolver acts on its own lock only once every relay returns it.

**Attack.** The user runs one of the resolver's IceRoot relays (mainnet requires two; any public
or community relay qualifies), or a relay that prunes or never indexed the lock. The relay
answers every route honestly except `/lock` for the resolver's own lock, which it answers 404. The
user locks tokens and takes a quote; the resolver locks ROOT; the gate never opens. The user claims
the ROOT (the secret is on IceRoot, readable from the honest relay), waits for the token lock's
expiry and refunds it. No outage, no timing and no race are needed; it works on every purchase
while the relay is in the configuration.

**Model.** R1: `S1-resolver` with one adversarial relay out of two, listed last, nothing else
adversarial. Trace (`results/table.md`, "R1 S1-resolver"): the resolver locks at t = 1 and stays at
"lock: 1"; the adversary claims the ROOT at 3.3 h and refunds the tokens at 10.7 h.

**PoC.** `poc-buy-lock-gate-404.test.mjs`: the real bot with two relays in front of the harness
node; the control (both honest) is claimed; with one relay answering 404 for the resolver's lock,
the resolver never leaves the gate, the user claims the ROOT and refunds the tokens.

**Fix (patch 01).** The gate concerns the resolver's own lock, already sent: any relay that shows
it is enough (`iceLockAny`). Nothing that moves funds rests on it: the secret is checked against
the hash lock, the refund is judged by the chain.

## F2 High: one relay's answer during a one-read outage ends a swap for good

**Where.** `src/resolver/bot.mjs`:
- SELL, handleSell lines 479-491: on first seeing the secret, `lock = await iceLockAny(e.userLock)`;
  if it is not "open", `e.claimTx = \`already ${lock.state}\``, and tick (line 661) marks the swap done.
- BUY, handleBuy lines 608-610: `else if (lock?.state === "refunded") e.refundConfirmed = true;`, with
  `lock` the first open answer, else the first answer; tick marks the swap done.

readLockAny keeps the relays that answered. When every honest relay fails that one read (timeout,
503, rate limit after its four retries), the answer of a relay the user runs is all there is.

**Attack (SELL).** The user claims the tokens; at the resolver's next read the honest relays fail and
the user's relay answers "refunded". The resolver records "already refunded" and stops. The ROOT
lock stays open; after its expiry the user refunds it. **(BUY)** At any read before the user claims,
with the honest relays failing, the user's relay answers "refunded": the resolver stops watching;
the user claims the ROOT and later refunds the tokens.

**Model.** R3 (SELL) and R4 (BUY): `S1-resolver` with one adversarial relay out of two and one tick
of outage. R2 (SELL, no outage) holds: readLockAny prefers an honest "open".

**PoC.** `poc-sell-already-single-relay.test.mjs` and `poc-buy-refunded-single-relay.test.mjs`: one
HTTP read in which the honest relay answers 503, then both honest again; the resolver never claims,
the user ends with both sides.

**Fix (patch 01).** A decision that ends a swap rests on agreement in a final block, never on one
relay: SELL sends the claim whenever the secret is known and gives up only when every relay shows
the lock closed in a final block; BUY treats "refunded" as confirmed on the same condition. A
claim or a refund the chain refuses costs a fee at most.

## F3 Medium: one relay stops the user's SELL refund (and the resolver's BUY refund)

**Where.** `src/client/swap.mjs` advanceSell line 302 reads `[mine, tip]` with readLockAgreed: one
404 makes `mine` null without an error, so the degraded any-relay path (lines 303-312) never runs,
and `refundStep(mine = null)` neither sends nor offers the refund. When agreement fails for another
reason, the degraded path takes readLockAny's first open answer: a relay listed first that says
`expiry_final: false` decides `mine.expiryFinal`. The resolver's BUY refund (bot.mjs line 600) uses
the same first-open answer.

**Impact.** The user's ROOT (or the resolver's) stays locked after expiry, and the software never
offers the refund. Nothing goes to the counterparty: the secret never left, so a resolver that runs
the relay cannot claim. Funds come back only by a manual refund through another wallet or relay
list. Precondition: one relay that answers 404 for the lock (a counterparty's relay, or a relay that
lost or pruned it).

**Model.** R5: `S1-user-stuck` with one adversarial relay of the user's two (listed last: the 404
path). R1 also shows `S1-resolver-stuck`.

**PoC.** `poc-sell-refund-blocked-404.test.mjs`: the real client, an expired and final ROOT lock;
with both relays seeing it the refund is sent; with one answering 404, five calls of advance send
none and the page keeps saying "Waiting for the resolver".

**Fix (patch 02, patch 01 for the resolver).** When the agreed read has no lock, take it from any
relay; send the refund when any relay shows the expiry final (the chain refuses an early refund).

## F4 Low: BUY, the user's expired token lock waits on an IceRoot read

**Where.** `src/client/swap.mjs` advanceBuy lines 449-456: with the secret out and the ROOT lock
read as "open" and not final (from `iceLockAny`, the first open answer), the client resends the
claim and returns before the token refund (lines 459-471).

**Impact.** When the user's ROOT claim did not land (censored or dropped past the expiry) and the
resolver never claimed the tokens (it never saw the secret), a relay listed first that keeps
reporting the ROOT lock "open, not final" keeps the client resending forever and never refunding
the tokens, though after the token lock's expiry nobody else can take them. Funds are stuck, not
lost. (Found by reading the code with the relay rules the model uses; it needs a failed claim and a
lying first relay together, which the model's runs do not combine.)

**Fix (patch 02).** Once the token lock has expired the resolver can no longer take it: refund it
first, whatever any relay says about the ROOT lock.

## F5 Low: BUY, `secretOut` is not saved before the claim goes out

**Where.** `src/client/swap.mjs` iceClaim lines 476-490: `rec.secretOut = true` only after
`act.iceSigner.claim` returns (the claim, with the secret, is then with every relay), and
`act.persist` is never called; `web/app.mjs` tick saves the record only after advance returns.
advanceSell saves the flag before the wallet is asked (R-11 in docs/AUDIT.md); the BUY path was not
changed (audit2/bypass #9 was the SELL case).

**Impact.** A page closed during the claim (submitAll waits up to 15 s per relay) reloads a record
with the secret "private". If that claim is then dropped and fewer than `finalityMarginBlocks` are
left, the client refuses to claim ("too little time") instead of resending, while the resolver has
the secret and claims the tokens.

**Model.** The `crashPersist` option models the window (closing after the send, before the save).
Whether it leads to a loss in the model depends on the dropped claim, which the model's pool
abstraction (README, abstraction 5) does not produce on its own, so the PoC carries this finding.

**PoC.** `poc-buy-secretout-not-saved.test.mjs`: the claim is broadcast, the saved record still says
private; after the reload with 400 blocks left, three calls of advance send no claim and the
record treats the public secret as private.

**Fix (patch 02).** Set and save `secretOut` before the signer is called; put it back only when the
signer says nothing left the device (`secretNotSent`).

## F6 Low: margins counted from a tip up to 120 s old

**Where.** `src/protocol.mjs` resolverChecksUserIceLock (`remaining = (expiry - tip.height) * 8`) and
userChecksResolverIceLock (`expiry - tip.height < finalityMarginBlocks`); `tip.height` is the highest
tip the relays report, and IceRootApi accepts a status whose tip is up to `maxStaleSeconds` (120 s,
15 blocks) old, the same age for every relay.

**Impact.** The resolver can fund with up to 15 blocks (2 min) less than its 2 h safety window, and
the user can reveal with up to 15 blocks less than its 450-block margin. Small next to the margins,
but S3 and S2 as written (the check holds on the true state) are violated.

**Model.** R10: S3 violated with a 15-block stale honest tip (the trace funds at the exact margin). R9
(BUY, the user reveals early) holds. With patch 03 (P10) S3 holds.

**Fix (patch 03).** Count the tip as `ceil(maxStaleSeconds / blockSeconds)` blocks higher in both
checks (the boundary tests of `test/protocol.test.mjs` move by the same 15 blocks; included).

## F7 Info: the e2e timing leaves minutes

With the e2e timing (iceShort 300 blocks, evmLong 4 h, stallSeconds 0, safety 30 min, reveal margin
10 min, finalityMarginBlocks 5), at a 120 s tick: an adversarial buyer wins with an IceRoot stall of
26 min (E1: holds to 24 min); a ROOT claim that waits one tick (2 min, 15 blocks) after a reveal at
the 5-block margin loses (E2: violated at the model's minimum delay); a token claim that waits more
than 6 min after a late reveal loses (E3b); a resolver claim censored for 30 min loses (E4). These
are devnet values. Keep them out of any public network's configuration: the resolver and the page
should refuse a timing whose margins are below the default ones unless the network is a devnet.

## F8 Info: one relay is not enough

S2 (BUY) and S3 (SELL) need at least one honest relay among those that must agree: with every relay
run by the counterparty, a forged lock passes every check (R7: the user reveals on a lock that does
not exist; R8: the resolver funds against one). Mainnet enforces two relays (`ice.minRelays`);
`web/config/testnet-sepolia.json` lists one. On the test network, warn the user that a single relay
is trusted with the secret.

---

## Bounds

Model resolution: 600 s and 25 blocks (DEFAULT_TIMING), 120 s and 5 blocks (e2e). "Delay" is the
time an honest party's transaction waits for a block (one tick at the baseline) plus the censorship
budget. Lag is tip minus finalized height. All bounds are with every other budget at the baseline,
so a budget that holds alone must be shared when several apply at once (the formulas say how).

| Property | Flow | Holds iff (code constants) | Measured (lag 100 blocks) | Smallest violating scenario |
|---|---|---|---|---|
| S1 resolver, S3 | BUY | block stall + finality stall + resolver downtime + delay of its Ethereum claim + 12 s x lag + reaction <= `stallSeconds + safetySeconds` = 21 600 s | each alone: holds at 5.33 h, fails at 5.50 h (B1 to B4; the same with the lag free, 50 to 100 blocks) | adversarial buyer locks tokens with exactly 10.5 h left at the resolver's check; IceRoot stalls 5.5 h just after the tip passes the ROOT expiry, with finality still below it; the buyer claims the ROOT at 10.33 h, the resolver's token claim lands at the expiry and reverts, the buyer refunds the tokens at 10.67 h (B1 trace) |
| S1 user, S2 | BUY | delay of the user's ROOT claim < (`finalityMarginBlocks` + lag) x 8 s = 4 400 s from a late reveal | holds at 70 min total delay, fails at 80 min (B13); when the user reveals as soon as the lock is final (about 800 blocks left, the chain's 900-block minimum lock), 1 h 50 min of delay holds and 2 h fails (B5) | the user, back from 2 h offline, reveals with 450 blocks left; the resolver censors the claim 70 min, takes the tokens and refunds the ROOT |
| S1 user, S2 | SELL | delay of the user's Ethereum claim < `revealMarginSeconds` = 3 600 s | holds at 50 min, fails at 60 min (B7) | adversarial resolver locks tokens so the user reveals with exactly 60 min left; the claim waits 60 min; the resolver refunds the tokens and claims the ROOT |
| S1 resolver, S3 | SELL | delay of the resolver's ROOT claim + its downtime + reaction < `safetySeconds` + 8 s x lag | holds at 2 h 10 min total at lag 100 blocks, fails at lag 50 (B8, B9 and the lag re-check) | adversarial seller locks with exactly 2 250 blocks at the check, claims the tokens in the last second; the resolver's claim waits past the expiry |
| S1 resolver | SELL | IceRoot stalls and finality stalls never hurt: the ROOT lock ends at a height | stall 8 h and finality stall 5 h hold (B10, B11; the 8 h stall with the lag free explored 9 M states without a violation, not exhaustively) | none |
| S1 user | BUY, SELL | user downtime alone never hurts: the user reveals only with its margin left | 8 h (BUY) and 3 h (SELL) hold (B6, B12) | none |
| S2, S3 | both | at least one honest relay among the relays that must agree | 1 honest of 2: holds; 0 of 1: violated (R7, R8) | a forged "open, final" lock |
| S1 (with relays) | both | current code: no relay may answer 404 for a party's own lock, and no relay may be the only one answering a read | violated with 1 adversarial relay of 2 (R1, R3, R4, R5) | F1, F2, F3 |
| S1 (with relays) | both | with patches 01 to 03 | holds with 1 adversarial relay of 2, listed first or last, with an outage (P1 to P5f) | none |
| S2, S3 (stale tips) | both | the margin checks count the staleness the status check accepts | violated by up to 15 blocks (R10); holds with patch 03 (P10) | F6 |
| L1 | both | 1 h outage, 1 h downtime each, 10 min delays, a dropped TAKE, a first lock 10 min after the quote | holds (L1a, L1b, L1g) | none |
| L1 | SELL | IceRoot censorship of the resolver's claim < the ROOT lock's remaining life (about 3 600 blocks at 8 s minus the swap's first hour) | holds to 7.17 h, mixed outcome at 7.33 h (L1c) | the user is paid, the resolver's claim is kept out until the user's refund is due |
| L1 | BUY | IceRoot stall < the token lock's life minus the time to the user's claim | holds to 10.8 h, fails at 11 h (L1e) | the user's claim, sent at 0.7 h, lands at 11.8 h; the resolver's token claim reverts at the expiry; the client says "completed" and leaves its expired token lock unrefunded |
| L1 | BUY, SELL | IceRoot censorship (BUY) and Ethereum censorship (SELL) end in a refund on both sides | 12 h and 6 h hold (L1d, L1f) | none |

What the documented timing promises, checked: "the token lock outlasts the ROOT lock with IceRoot
1.5x slower plus a 4 h stall": yes, with 1 h 20 min of the 2 h safety window left for finality lag
(100 blocks: 20 min), the resolver's reaction and its Ethereum claim (B1). "The user reveals with at
least 1 h left on either chain": yes; the claim must then land within 60 min (SELL) or 450 blocks plus
the lag (BUY).

## Recommendations beyond the patches

- Size `safetySeconds` explicitly: BUY needs `stallSeconds + safetySeconds >= stall + 12 s x lag +
  reaction + Ethereum claim delay`. The resolver's Ethereum claim is a plain `writeContract` that is
  never repriced (`evmClaim`), unlike the client's: a fee spike is a claim delay that the 1 h 20 min
  of margin must absorb. Reprice it the way advanceSell does.
- For SELL the resolver's own claim margin is the whole 2 h safety window: alert the operator when a
  claim has been pending for more than 30 min.
- Keep two relays on the test network too, or say on the page that one relay is trusted with the
  secret (F8).
