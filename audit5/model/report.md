# Model check of the r6 swap code: report

Scope: `src/client/swap.mjs`, `src/resolver/bot.mjs`, `src/iceroot/api.mjs`, `src/evm.mjs`,
`src/protocol.mjs` and `contracts/SwapEscrow.sol` of the frozen r6 tree, against the IceRoot hash-lock
rules (`htlc.rs`, base rule `transaction.rs`: nonce = current + 1, fee at least the floor).

Method: the explicit-state model of the earlier rounds (README.md), updated to r6's behaviour and
widened where r5/r6 added paths: transactions built from one relay's account nonce and fee
schedule, funding steps that overlap after `stepTimeoutMs`, restarts from `.bak`, and Ethereum
reorganizations up to a configured depth against r6's new depth checks. Every configuration of
the earlier rounds was re-run on r6 (bounds, relays, liveness, e2e timing), plus a reorganization
suite and the same configurations with the model following `patches/`. Each counterexample
against the code is reproduced on the real r6 code where feasible (`poc-*.test.mjs`).

**States explored: 109 826 788** (`results/table.md`, per configuration). 45 counterexample traces
in `counterexamples/`.

## Properties on r6

| Property | Holds | Violated |
|---|---|---|
| S1 (no loss) | within the timing bounds below; a lying relay can no longer win by disagreeing, answering 404 or giving the only answer during an outage (the r5 fixes hold: R5, R6 and P1 to P5f have no loss); every remaining relay counterexample (R1 to R4, R11) is A1 | one lying relay anywhere in the resolver's list (A1), the user's first relay (A2), a funding step slower than `stepTimeoutMs` (A3), a reorganization of exactly `minConfirmations` (A4) |
| S2 (reveal only on a safe lock) | with at least one honest relay; Ethereum reorganizations shallower than the client's `minConfirmations` | single relay (R7, inherent); reorganization of exactly `minConfirmations` (A4) |
| S3 (fund only against a safe lock) | timing and relays as for S1 | slow funding step: double funding and funding on stale reads (A3); restart from `.bak` with the lock in the pool (A6); reorganization of exactly `minConfirmations` (A4) |
| Liveness (both honest end with their funds or the counter-asset) | 1 h relay outage, 1 h downtime each, 10 min delays, dropped TAKE, two reorganizations shallower than every depth check (G5, G7; r5 was stuck after a 1-block one, G11) | a reorganization of exactly `minConfirmations` after a claim was taken as final (G6, G8); a 1-block reorganization that drops a refund already taken as final (A5); beyond the timing bounds (L1c, L1e) |

With the patches every one of these configurations holds (P1 to PG10; table), except a party whose only relay is the counterparty's (R7, R8): that is inherent, and mainnet requires two relays.

## Findings

| # | Severity | Finding | Model | PoC (real r6 code) | Patch |
|---|---|---|---|---|---|
| A1 | High | The resolver's claims and refunds take the account nonce as the LOWEST any relay reports (and the fees from the first relay that answers). A relay anywhere in the list that reports a lower nonce makes every claim invalid (IceRoot takes only current + 1); SELL: the user keeps tokens and ROOT. r5 needed the relay listed first; r6 lets it be listed anywhere | R2, R11 (S1-resolver), R1 (BUY refund stuck) | `poc-r6-sell-claim-lowest-nonce.test.mjs` (relay listed last) | 01 |
| A2 | High | The client's keySigner signs every IceRoot transaction with relay 0's nonce and fees and sends it to every relay: a resolver that runs the user's first relay collects the secret from claims that can never land, takes the tokens and refunds the ROOT (also present in r4 and r5; the earlier model treated relays' account data as honest) | R12 (S1-user), R14 (SELL refund stuck) | `poc-buy-user-claim-relay0.test.mjs` | 02 |
| A3 | High | `tick` races each step against `stepTimeoutMs` and moves on; nothing stops the next tick from stepping the same swap while the first step still runs. Both funding steps send: two ROOT locks (BUY) or two token locks (SELL) for one swap; a slow step can also fund on reads that are no longer true, or after the swap was released. A user who runs relay 0 can stretch the BUY "prior" search past the timeout on its own | S1, S2 (S3-double, S3, S1-resolver) | `poc-buy-double-lock-step-timeout.test.mjs` (default 60 s timeout, two valid ROOT locks) | 01 |
| A4 | Medium | Every Ethereum decision is taken at exactly `minConfirmations`: the client reveals, the resolver funds, the resolver closes a BUY claim and the client closes a SELL. A reorganization of that depth, the depth the setting is meant to tolerate, follows the decision: the counterparty replaces its lock (S1-user / S1-resolver) or a claim taken as final is dropped (liveness, and a loss for the party that already gave the other side). Shallower reorganizations are handled (G1, G3, G5, G7, G12) | G2, G13 (S1-user), G4 (S1-resolver), G6, G8 | `poc-r6-sell-reveal-at-boundary.test.mjs`, `poc-r6-buy-claim-final-at-boundary.test.mjs` (with an 11-block control that r6 recovers) | 01, 02 |
| A5 | Low | Both refunds are taken as final at depth 1 (resolver SELL refund, client BUY "refunded"), unlike the claims: a reorganization that drops the refund and does not re-include it leaves the owner's lock open with the swap closed | G9, G10 (stuck) | model trace | 01, 02 |
| A6 | Low | A restart from `.bak` right after the funding send (state file damaged) forgets the lock while it is in the pool; the "prior" search sees mined events only, so the resolver funds again | S3, S4 (S3-double) | model trace (needs a damaged state file) | 01 |
| A7 | Low | BUY client: when one relay answers "claimed", the branch resends the claim and returns before the refund of an expired token lock (the r5 fix covers only the "open" branch) | R7, R12 (stuck) | model trace | 02 |
| A8 | Info | The frozen r6 tree has no `data/risk-list.json`: `startResolver` fails with ENOENT. The resolver PoCs run from a copy with r5's `data/` added, `src/` unchanged | - | every resolver PoC | - |
| A9 | Info | A reorganization costs the BUY window one dropped-claim resend: an 11-block reorganization with the 5.33 h stall that B1 tolerates violates S1-resolver | G14 | - | - |

Fixed in r6 and confirmed: the BUY claim is re-sent after a reorganization reopens the lock (G7
holds; r5 behaviour G11 is stuck after one block); a SELL refund dropped before it is read back is
sent again; the client's SELL "completed" waits for depth; an inflated nonce from the first relay is
ignored (the r5 PoC of that variant now fails on r6); the SELL claim's Ethereum nonce comes from one
node.

## Bounds on r6

Unchanged from the r4/r5 rounds (the timing code did not change); tick 600 s, finality lag 100 blocks.

| Property | Flow | Holds iff | Measured |
|---|---|---|---|
| S1 resolver | BUY | block stall + finality stall + resolver downtime + its Ethereum claim delay (including one resend per dropped claim) + 12 s x lag + reaction <= 21 600 s | each alone holds at 5.33 h, fails at 5.5 h (B1 to B4); with an 11-block reorganization added, fails at 5.33 h (G14) |
| S1 user | BUY | the user's ROOT claim delay < (450 + lag) x 8 s after a late reveal | holds at 70 min, fails at 80 min (B13) |
| S1 user | SELL | the user's Ethereum claim delay < 60 min | holds at 50 min, fails at 60 min (B7) |
| S1 resolver | SELL | its ROOT claim delay or downtime < 2 h + 8 s x lag | holds at 2 h 10 min (B8, B9); stalls never hurt (B10, B11) |
| S1, S2, S3 | both | Ethereum reorganization depth < the `minConfirmations` of the party that acts (client 3 on the test-network page, 64 on mainnet; resolver 12); with patches 01/02, depth <= `minConfirmations` | depth 2 / 11 / 63 hold, depth 3 / 12 / 64 fail (G1 to G4, G12, G13) |
| S1 | both | no lying relay in the resolver's list (A1) or as the user's first relay (A2); with patches, one honest relay is enough | R2, R11, R12; P1 to P12 hold |
| S3 | both | every funding step finishes within `stepTimeoutMs` (A3); with patches, any step duration | S1, S2; PS1, PS2 hold |
| Liveness | both | IceRoot censorship < 7.3 h (SELL), IceRoot stall < 11 h (BUY), reorganizations as for S1 | L1c, L1e, G6, G8 |
| e2e timing | both | devnet values only: an IceRoot stall < 26 min, a ROOT claim within 2 min of a margin reveal, a token claim within 8 min after a late reveal | E1 to E4, E3b |

## Patches (unified diffs against r6, not applied)

- `patches/01-resolver-contexts-guard-depth.diff` (`src/resolver/bot.mjs`): claims and refunds are
  signed once per relay context (each relay's own nonce and fees) and every copy is submitted (A1);
  the ROOT lock only from a nonce every answering relay agrees on; a per-swap step guard in `tick`,
  and a step that outlived `stepTimeoutMs` decides again instead of sending (A3); no funding while a
  transaction of ours is in the pool, on either chain (A3, A6); funding, the BUY claim and the SELL
  refund wait for one block more than `minConfirmations` (A4, A5).
- `patches/02-client-contexts-depth-and-evm-refundblock.diff` (`src/client/swap.mjs`, `src/evm.mjs`):
  keySigner signs claims and refunds once per relay context, locks only on an agreed nonce (A2); the
  reveal and "completed" wait for one block more than `minConfirmations`, "refunded" waits for depth
  (`refundBlock` added) (A4, A5); the "claimed" branch lets the refund of an expired token lock go
  first (A7).

Verified on a copy of r6 with both patches: `node --test test/*.test.mjs` passes (63/63); every PoC
fails at its assertion of the bad behaviour and every control passes; the model with the same rules
finds no violation in P1 to PG10.

Recommendation beyond the patches: use the `finalized` block tag for every Ethereum decision where
the node serves it (as the round-two chain review proposed); `minConfirmations` then becomes a
fallback, and A4 a finality failure rather than a setting.

## Files

`README.md` (how to run, every abstraction, the r5/r6 changes), `model.mjs`, `checker.mjs`,
`config.mjs`, `run.mjs`, `table.mjs`, `export-counterexamples.mjs`, `results/` (raw JSON, logs,
`table.md`), `counterexamples/`, `poc-*.test.mjs` with `poc-lib.mjs`, `patches/`.
