# Round 4 — APT review of tidelock-r5

Same strongest-adversary model as round 3: a dishonest resolver that also runs one or more of the
IceRoot API relays the victim configured, a board relay, and an Ethereum RPC the victim uses;
unlimited keys/addresses; controls the timing of its own transactions; has real funds. The victim is
an honest user or an honest resolver. New review targets flagged by the coordinator: the "first relay
that answers" paths for nonce/fee/configuration of claims and refunds; the two-view EVM fee/nonce
logic and `onReplaced`/"repriced" detection; `evm.requireSecondView` and how the web app builds
`checkPub`; the state-file lock / `.bak` / `RESOLVER_FIRST_RUN`; the claim test-signing before
funding; per-relay back-off; the stale-tip margin; persist-before-send.

Round 3's fixes closed the direct theft paths found then. The residue is the same structural theme,
now sharper: the reveal and the resolver's own claim rest on **off-chain oracle values the attacker
controls (relay nonce/context, RPC nonce/fee)**, and the round-3 defenses either (a) trust the first
relay that answers, (b) combine two views with `max`, or (c) check only that a second view *exists*,
never that it is *independent* or *trustworthy for a nonce*. Four findings, each with a passing
`node --test` PoC; patches in `patches/` (unified diffs, not applied) and each verified to flip its
PoC when applied to a throwaway copy.

---

## A — resolver claim/refund nonce (and fee context) taken from a single first-answering relay (High)

**Location:** `src/resolver/bot.mjs` — `firstOk` (75–85) and `claimContext` (86); its callers at
537 (fee probe), 612/613 and 640/641 (SELL ROOT claim + resend), 734/735 (BUY ROOT refund).

**What's wrong.** Round 3 (ops O-1) made claims/refunds not *depend* on `apis[0]` being up by building
their context from "the first relay that answers" (`firstOk`). But `firstOk` returns the first relay
in `config.ice.relays` that does not throw, and `claimContext` reads the **account nonce** and the
fee/configuration from that one relay, with no agreement and no validation. The nonce is not part of
any agreement key (`readLockAgreed` compares lock terms only), so a relay can forward every lock and
status read truthfully — passing all `statusAgreed`/`readLockAgreed` checks — and lie only on
`/account/details`. Being listed first (or merely answering), the attacker's relay then sets the
nonce the resolver signs into its own ROOT claim.

On a SELL the user locks ROOT, the resolver locks tokens, the user claims the tokens (revealing the
secret), and the resolver must claim the ROOT. If the attacker's relay (which the dishonest user also
runs) returns a **gapped** mempool nonce, the resolver's ROOT claim is signed with an unminable nonce;
it never lands; after the long ROOT-lock expiry the user refunds the ROOT and keeps the tokens it
already claimed. The resolver loses the tokens it paid. The resend path re-signs through
`claimContext()` again → the same bad nonce, forever. A reused (too-low) nonce griefs identically.

**Impact.** Theft from an honest resolver: it pays the tokens and never collects the ROOT. Requires
only that the honest resolver have the attacker's relay among its configured relays (the model grants
this), listed first or simply answering. The fee-context side is bounded by `core.maxFee`, so the
nonce is the dangerous input.

**PoC.** `poc-claimcontext-single-relay-nonce.test.mjs` — a proxy relay forwards everything truthfully
except `/account/details` (nonce → 777). With it listed first and an honest relay second, every
agreement read passes and the resolver boots and locks tokens; after the user claims on Ethereum, the
resolver's submitted `htlc-claim` carries nonce **778** (attacker) rather than the honest **1**.
Drives the real resolver via the harness. Flips under the patch.

**Fix.** `patches/A-claim-nonce-not-single-relay.diff` — keep the fee/configuration from the first
relay (bounded by `maxFee`), but read the account from every relay that answers and use the **lowest**
`nextNonce`, so one relay cannot inflate it into a gap (a too-low value is simply rejected by the
chain and retried, never a loss).

---

## B — `requireSecondView` checks only that `checkPub` exists, not that it is independent; the web builds it from the wallet provider (High; precondition: the victim's wallet RPC = the attacker's RPC)

**Location:** `src/client/swap.mjs` ~429 (`requireSecondView && !act.evm.checkPub`); `web/app.mjs`
`evmAct()` (builds `checkPub` from `custom(window.ethereum)` while `m.evmPub` is `cfg.evm.rpcUrl`).

**What's wrong.** Round 3's SELL-reveal fix added `evm.requireSecondView` (true in the shipped mainnet
config) and a cross-read against `act.evm.checkPub`. But the gate only requires `checkPub` to *exist*;
it never checks it is a different node from `m.evmPub`. The web app builds `checkPub` from the user's
wallet provider. The model's "an Ethereum RPC endpoint the victim uses" covers the wallet being
pointed at the same endpoint as `cfg.evm.rpcUrl` (e.g. a custom network the resolver told the user to
add). Then both "views" are one attacker endpoint: the cross-read compares the attacker's answer with
itself, always matches, and the client reveals the secret against a token lock that was never funded.
The attacker claims the user's real ROOT. `requireSecondView: true` gives false assurance.

**Impact.** Theft of the user's ROOT on a SELL on mainnet despite `requireSecondView`, when the user's
wallet RPC and the configured RPC are the same attacker endpoint.

**PoC.** `poc-requiresecondview-not-independent.test.mjs` — with `requireSecondView: true` and a
`checkPub` returning the same fabricated lock as `m.evmPub` (same attacker endpoint), `advance`
broadcasts the claim and sets `secretOut`; a genuinely independent honest `checkPub` refuses. (The fix
is in how `checkPub` is constructed, so this PoC continues to show the gap in `advance`'s assumption;
`advance` cannot tell two providers apart.)

**Fix.** `patches/B-web-pinned-independent-second-view.diff` — when `requireSecondView`, build
`checkPub` from a pinned, separate endpoint (`cfg.evm.secondViewRpcUrl`) that must differ from
`cfg.evm.rpcUrl`, and refuse to act if it is missing or equal — instead of the wallet provider.
Independence of two opaque providers cannot be proven in code, so it must be configured explicitly and
the mainnet config must ship a second endpoint run by a different operator.

---

## C — the stale-tip safety margin reads a different config key than the status check (Medium)

**Location:** `src/protocol.mjs` 182 and 237 (`timing.maxStaleSeconds ?? 120`); `src/resolver/bot.mjs`
65 (`expect.maxStaleSeconds = config.ice.maxStaleSeconds ?? 120`); `timing` built at bot.mjs 63 /
swap.mjs 28 from `{...DEFAULT_TIMING, ...config.timing}`.

**What's wrong.** Round 3 (model F6) widened the safety margin to count the staleness the status check
accepts — but it reads that from `timing.maxStaleSeconds`, while the status check accepts tips up to
`config.ice.maxStaleSeconds` old. `maxStaleSeconds` is not in `DEFAULT_TIMING` and the two config keys
are independent, so `timing.maxStaleSeconds` is `undefined` and the margin always subtracts 120 s —
regardless of `ice.maxStaleSeconds`. An operator who raises `ice.maxStaleSeconds` to tolerate a laggy
relay (a normal operational choice) accepts tips far older than 120 s while the margin still assumes
120 s. A relay the attacker controls then reports a tip that is old but within budget; the resolver
believes a ROOT lock has the full safety window and locks its tokens, when the real remaining time is
up to `(ice.maxStaleSeconds − 120)` s shorter — exactly the erosion the fix claimed to remove.

**Impact.** The safety window the resolver (or user) relies on before locking/revealing is silently
shortened by up to `ice.maxStaleSeconds − 120` s. With `ice.maxStaleSeconds = 3600` the PoC shows a
~55-min erosion of the 2-h window; set higher, it can exceed the whole window. On its own it needs an
operator to raise `ice.maxStaleSeconds`; it compounds any timing-squeeze attack.

**PoC.** `poc-stale-margin-config-divergence.test.mjs` — drives the real `IceRootApi.status()` (accepts
a 3400 s-stale tip under `ice.maxStaleSeconds 3600`) and the real `resolverChecksUserIceLock` with the
`timing` object the resolver builds; the check approves a lock whose true remaining time is ~55 min
below the intended safety window.

**Fix.** `patches/C-stale-margin-matches-status.diff` and `patches/C-stale-margin-client.diff` — carry
`ice.maxStaleSeconds` into `timing.maxStaleSeconds` (unless explicitly overridden in `timing`) so the
margin subtracts exactly the staleness the status check accepts, on both the resolver and the client.

---

## D — the EVM claim nonce is `max` of both views; a malicious RPC gaps it despite an honest second view (High)

**Location:** `src/client/swap.mjs` 417–423 (`rec.claimNonce = n.length ? Math.max(...n) : null`).

**What's wrong.** Round 3's two-view fee/nonce fix takes the `max` of the configured RPC and the
wallet node. For the fee this is correct — a liar cannot price the claim out of a block. For the
**nonce** it is backwards: `max` keeps the *larger* value, and a larger nonce is an unminable **gap**,
not a safer choice. A single malicious RPC (`m.evmPub`) that reports a huge pending count sets the
claim's nonce to a gap, and the honest wallet node cannot override it because `max` discards the
smaller, true value. On a SELL the claim is already broadcast through the wallet (`secretOut` set) with
that gapped nonce: it sits in the mempool forever, the secret is public, and the counterparty/resolver
reads the secret and claims the ROOT while the user's token claim never lands. The user loses the ROOT.
This holds even when the resolver is honest and both nodes agree the lock exists — the attacker is only
the RPC the victim uses. The resend path re-reads the nonce the same way, so it never recovers.

**Impact.** Theft of the user's ROOT on a SELL (and, generally, a permanent stall of the user's own
claim) driven solely by a malicious configured RPC, defeating the honest second view.

**PoC.** `poc-claim-nonce-max-of-views.test.mjs` — both nodes agree the resolver's lock exists; the
configured RPC reports pending nonce 1 000 000, the wallet node 3. `advance` broadcasts the claim with
nonce **1 000 000** and `secretOut` already true. Flips under the patch.

**Fix.** `patches/D-claim-nonce-single-trusted-view.diff` — take the nonce from one trusted node (the
wallet's own node, which will include the transaction), never from `max(both)`; use the configured RPC
only when there is no wallet node. (Pairs with B: the wallet node must itself be independent of the
configured RPC.)

---

## What held up (and what was specifically probed)

- **persist-before-send.** The reworked ordering is correct: on a SELL `rec.secretOut`/`claimAsks` are
  saved (and `act.persist` may throw, aborting) before `writeContract`; on a BUY `iceClaim` sets and
  persists `secretOut` before the signer submits, and only a `secretNotSent` signer error with
  `!wasOut` puts it back. The lock-before-save gap (round-3 U-8) is closed by `takeQuote(persist)` and
  `findOwnLock` on reload. No reveal-forgotten-on-reload reproduced.
- **`onReplaced` / "repriced" detection.** A transaction that took the claim's nonce is accepted as the
  claim only when `replaced.reason === "repriced"`; a cancel/other transaction resets `claimNonce` and
  re-claims. A malicious `m.evmPub` can still fabricate a "success" receipt, but on a SELL the claim is
  broadcast through the wallet (honest provider): a fake receipt without a real claim does not pay the
  attacker, and the user keeps resending — the real theft needs the checkPub-independence gap (B) or
  the nonce gap (D), reported above. No independent exploit from the receipt/replacement logic.
- **State-file lock / `.bak` / `RESOLVER_FIRST_RUN`.** The `wx` lock file stops two processes on one
  state file; the hard-link `.bak` leaves no window with the file absent; a missing state file refuses
  to start unless `RESOLVER_FIRST_RUN` is set and no `.bak`/`.tmp` exists. Residual (ops, not a theft):
  a crash leaves the `.lock` behind, needing manual removal (availability), and leaving
  `RESOLVER_FIRST_RUN=1` set permanently is only unsafe if `.bak` is also lost — both already in scope
  of the round-3 ops review; no fund-moving exploit found.
- **Claim test-signing before funding (`bot.mjs` 536–537).** The fee probe signs an `htlcClaim` draft
  with an all-zero secret and drops it (never submitted); the real claim uses the same op/size, so the
  probe is representative. It does consume `claimContext` (finding A), but leaks nothing.
- **Per-relay back-off.** `#coolUntil` is per-relay and triggered only by that relay answering 429; an
  attacker cannot make the *honest* relay cool down, and the agreement reads (`statusAgreed`/
  `readLockAgreed`) never silently use a subset — so the back-off cannot force the honest relay out of
  an agreement. The only "skip the honest relay" primitive is `firstOk`'s order-dependence, which is
  finding A.
- **A single lying relay (not full collusion), `statusAny`/`readLockAny` with `enough()`,
  `onTake`/`perAuthor` sweep, log sanitisation, CPU-bounded TAKE.** The round-3 fixes behave as
  documented; a single lying relay can still only push a swap into degraded mode and make it *fail
  safely* (chain-guarded refund/claim), not steal.

## Severity summary

| # | Severity | Finding |
|---|---|---|
| A | High | Resolver claim/refund nonce & fee-context come from the first relay that answers (`firstOk`/`claimContext`), unvalidated → an attacker relay gaps the nonce of the resolver's ROOT claim; on a SELL the user keeps tokens + ROOT, the resolver loses the tokens |
| B | High (precondition) | `requireSecondView` checks only that `checkPub` exists, not that it is independent; the web builds it from the wallet provider → if the wallet RPC is the attacker's configured RPC, the SELL reveal theft persists on mainnet |
| C | Medium | Stale-tip safety margin reads `timing.maxStaleSeconds` (always undefined → 120 s) while the status check accepts `ice.maxStaleSeconds` → raising `ice.maxStaleSeconds` silently shortens the safety window by up to that difference |
| D | High | EVM claim nonce is `max` of both RPC views → a malicious configured RPC inflates it into an unminable gap despite an honest second view; on a SELL the secret is public and the claim never lands → user loses the ROOT |
