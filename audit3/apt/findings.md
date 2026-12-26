# Round 3 — APT review of tidelock-r4

Attacker model as briefed: a dishonest resolver that also runs one or more of the IceRoot API
relays the victim configured, a board relay, and an Ethereum RPC endpoint the victim uses; it can
create unlimited keys/addresses, times its own transactions, and has real funds. Goal: steal from an
honest user or resolver, freeze funds, or make honest software act unsafely.

The escrow contract and the two state machines held up well under the earlier rounds. The remaining
weaknesses are all on the **client's reveal path** and in the **trust model for the off-chain
oracles (IceRoot relays, EVM RPC)**: the chains guard funds, so a lying relay or RPC can usually only
*grief* — except at the one moment a party reveals the secret. That decision rests on data the
attacker controls, and the independence the design relies on to catch a lie is **optional and
unenforced**. That is where funds can actually be taken.

All PoCs are self-contained (`node --test audit3/apt/<file>`), no devnet/Hardhat needed; they drive
the real `src/client/swap.mjs` logic against in-process stubs of the RPC/wallet/relay reads.

---

## A — SELL reveal has no *mandatory* independent check; a malicious RPC steals the ROOT (High)

**Location:** `src/client/swap.mjs`, `advanceSell`, the SELL claim branch (lines ~340–408), in
particular the `if (act.evm.checkPub)` guard at ~379–383; the independence of `checkPub` is set only
in `web/app.mjs` `evmAct()` (line 177) and is absent in `scripts/e2e.mjs` (`evmOf`, lines 132–135).

**What's wrong.** On a SELL the user reveals the secret by signing+broadcasting the EVM `claim`. The
client decides to reveal when the escrow lock *as read back from `m.evmPub`* passes
`userChecksResolverEvmLock`. `m.evmPub` is the configured `cfg.evm.rpcUrl` — attacker-controlled in
the briefed model. The only thing that can catch a lying RPC is the cross-read against
`act.evm.checkPub`, and it is:

- **absent entirely** in the Node client (`scripts/e2e.mjs` builds `{ pub, wallet, account }` with no
  `checkPub`; the `docs/TESTING.md` "own wallet" flow uses this path), and in any third-party
  integration that doesn't know to wire it; and
- in the web app, built from `custom(window.ethereum)` — the **same** wallet provider. If the
  victim's wallet network and `cfg.evm.rpcUrl` resolve to the same (attacker) endpoint — the brief's
  "an Ethereum RPC endpoint the victim uses", e.g. a network the resolver asked them to add — it is
  not an independent view at all.

Nothing in the protocol code requires the second view to exist or to be independent, and the claim
is then broadcast through that same transport. So a dishonest resolver that controls the user's RPC
**never locks any tokens**: it fabricates a "token lock for you" in its RPC's `getLock` answer, the
client broadcasts the claim (handing the secret to the attacker's endpoint / public mempool), and the
attacker uses the secret to claim the user's **real ROOT lock**. The user's own claim reverts (no
real lock). Net: user loses the ROOT, receives nothing; the resolver risked zero capital.

**Impact.** Direct theft of the user's ROOT on a SELL, no resolver collateral. Conditions are exactly
those the brief grants (control of the RPC the victim uses).

**PoC.** `poc-sell-reveal-no-independent-check.test.mjs` — a fabricated RPC lock makes `advance`
broadcast the claim carrying the real secret with no resolver lock and no `checkPub`; a second test
shows a *colluding* `checkPub` does not help and only a genuinely independent node refuses.

**Fix.** Make the independent confirmation mandatory and fail closed when it is absent, and source it
from a node that is not the one that reported the lock and that will not carry the claim. See
`patches/A-sell-require-independent-check.diff`. Deployment note: the web app must build `checkPub`
from a transport that is pinned to be independent of `cfg.evm.rpcUrl` (a fixed well-known RPC, or at
minimum a different host), not merely `custom(window.ethereum)`; independence cannot be proven in
code, so document it and prefer a second configured read endpoint.

---

## B — BUY reveal trusts the same relays that receive the claim; full relay collusion steals the tokens (High, under the collusion model)

**Location:** `src/client/swap.mjs`, `advanceBuy` pre-reveal check (lines ~444–447) and `iceClaim`
(476–490); `keySigner.claim` → `submitAll(all, …)` (520–548). `m.iceLock = readLockAgreed(all)`.

**What's wrong.** On a BUY the user reveals the secret by *claiming the resolver's ROOT lock on
IceRoot*. The gate (`userChecksResolverIceLock`) reads that lock through `readLockAgreed` over **all
configured relays**, and then `keySigner.claim` submits the secret-bearing claim via `submitAll` to
**those same relays**. There is **no independent cross-check** — no analogue of the SELL side's
`checkPub`. "Agreement" across relays is worthless when every configured relay is the attacker's,
which is precisely the collusion the brief posits and the only thing the README offers against it is
"two *independent* relays" on mainnet — an assumption, not an enforced or checked property.

So with all relays colluding: they agree on a fabricated ROOT lock that was never funded, the gate
passes, the client reveals the secret straight to the attacker, and the attacker claims the user's
real EVM token lock. The user loses the tokens.

The manual/desktop-wallet path happens to be safe only because that wallet talks to the user's *own*
node — an **undocumented security dependency** the automated (`keySigner`, `allowTestKey`) path does
not share. Also note finding D: the shipped mainnet config has `minRelays: 2` but one relay, so even
the count floor isn't actually met in practice.

**Impact.** Theft of the user's tokens on a BUY when the configured relay set is fully attacker-run
(or is a single attacker relay, as the shipped mainnet config effectively allows via D). Scoped to
the automated signer; the manual path relies on the user's own node.

**PoC.** `poc-buy-reveal-relay-collusion.test.mjs` — colluding relays return a fabricated open ROOT
lock; `advance` calls the signer's `claim` with the real secret (which `keySigner` would submit to
those relays), with no real lock and the user's token lock still open.

**Fix.** Give the BUY reveal the same fail-closed independent confirmation as A, through a channel
that does not also receive the claim (the user's own IceRoot node / the desktop wallet). See
`patches/B-buy-require-independent-ice-verify.diff`. Structurally: never submit a secret only to
relays that attested the lock; require the manual signer (own node) for a BUY unless a separate
verification endpoint is configured.

---

## C — the EVM claim nonce and fees come from the untrusted RPC and are cached/reused (Medium)

**Location:** `src/client/swap.mjs`, `advanceSell` fee/nonce block, lines ~361–374 (esp. `if
(rec.claimNonce == null) rec.claimNonce = await m.evmPub.getTransactionCount(...)`).

**What's wrong.** The claim replacement's nonce, base fee and fee estimate all come from `m.evmPub`
(the untrusted configured RPC). The nonce is read **once** into `rec.claimNonce` and reused verbatim
on every resend; it is never re-derived, even after many resends that plainly did not land. A
malicious RPC therefore chooses the nonce the user signs into the secret-bearing claim. A **gapped**
nonce makes every resend unmineable, while `rec.secretOut` is already set `true` before the first
send (the secret is in the broadcast calldata and visible in the mempool). On a SELL the resolver
reads the secret from the mempool, claims the user's ROOT, and refunds its own token lock after
expiry — the user loses the ROOT. The C-3 resend/fee-bump machinery does **not** recover, because it
keeps signing the same bad nonce. (Realizing the theft depends on the wallet actually broadcasting a
gapped-nonce transaction; the code-level defect — RPC-chosen, never-revalidated nonce — is
unconditional and is a durable claim-stall / DoS even where it doesn't broadcast.)

**Impact.** At minimum a durable denial of the user's own claim driven by the RPC (griefing); at
worst, combined with mempool secret exposure, loss of the user's ROOT on a SELL.

**PoC.** `poc-claim-nonce-from-untrusted-rpc.test.mjs` — a malicious RPC returns nonce 999; every
resend reuses 999, never re-derived, with `secretOut` already true.

**Fix.** Re-derive the pending nonce each resend from an independent node when available, and reset
`claimNonce` whenever the account has moved past it (a value above the pending nonce can never be the
next nonce). See `patches/C-claim-nonce-rederive.diff`.

---

## D — `ice.minRelays` is not enforced on the fallback paths; the shipped mainnet config runs single-relay (Medium)

**Location:** `src/client/swap.mjs`, `createMarket`: `enough()` is called by `iceStatus`/`iceLock`
(lines ~80–81) but **not** by `iceLockAny`/`iceStatusAny` (lines ~83–84). `web/config/mainnet-
ethereum.json` sets `"minRelays": 2` with exactly one relay.

**What's wrong.** `advance()` drops to the "any relay" fallbacks whenever the agreed read throws —
which it *always* does when fewer than `minRelays` relays are configured (because `enough()` throws).
The fallbacks skip `enough()`, so the swap then runs permanently on the single-relay `statusAny`/
`readLockAny` (used for refund timing and completion detection), instead of refusing to act on
IceRoot state as the README promises ("with fewer, the swap never … acts on IceRoot state"). On the
shipped mainnet config this means every swap silently trusts one relay — the collusion precondition
for A/B.

**Impact.** Silent downgrade below the configured independence floor; enabler for A/B. No direct
theft on its own.

**PoC.** `poc-minrelays-not-enforced-on-fallback.test.mjs` — with `minRelays: 2` and one relay,
`iceStatus()` correctly refuses but `iceStatusAny()` returns a tip from the lone relay.

**Fix.** Call `enough()` in the fallbacks too, so no path acts on IceRoot state below `minRelays`;
and fix the mainnet config to list ≥ `minRelays` independent relays. See
`patches/D-enforce-minrelays-on-fallback.diff`.

---

## What held up (and why), including things specifically probed

- **The escrow contract.** `claimTo`/`refundTo`/`pushNativeCredit`/`withdrawNativeCredit` all reuse
  the same payee checks (`_checkPayee` mirrors the lock-recipient checks), are `nonReentrant`, zero
  the credit before the external call, and `_pay` bounds native send gas and credits on failure so a
  revealed secret always pays. Lock id binds chainid/contract/sender/nonce. No double-pay, no
  pay-to-non-party, no stranded funds found.
- **Hash-lock adoption on restart (F-2).** Both adoption paths require the prior lock to be **from
  the resolver's own key** (`sender === evm.account.address` / `iceKey.address`); an attacker cannot
  plant a lock the resolver adopts, because it can't forge the resolver's sender. The IceRoot BUY
  adoption reads from a single relay (`ice`), but a lie there only *stalls* the resolver's own swap
  (it then waits on `readLockAgreed` for `onChain`, which a single fake relay can't satisfy) — a
  self-griefing DoS, no fund movement and no double lock.
- **Nonce recovery / R-3.** The recorded-nonce logic refuses to re-lock while the nonce may be
  pending and only clears when the mined nonce has passed it without the lock appearing. No
  double-lock reproduced.
- **A single lying relay (not full collusion).** It can force `statusAgreed`/`readLockAgreed` to
  throw and push the user into degraded "any relay" mode, and in that mode flip `expiryFinal` (via
  `readLockAny` preferring an "open" lock it controls). But every *reveal* gate is either EVM-side
  (SELL) or requires all-relay agreement (BUY), so a single relay can only make a swap **fail
  safely** (the user keeps its own locked funds and refunds on chain) — griefing/availability, not
  theft. `evmNow`'s `max(blockTime, localClock)` likewise prevents a lying RPC from making "time
  left" look larger than real, so it can't coax a reveal with too little margin.
- **statusAny max-tip / epoch bound.** A fabricated high tip is bounded by the per-relay epoch/slot
  check (`status()`), so it can't be inflated far past wall-clock; the refund decisions it feeds are
  chain-guarded anyway.
- **Reveal-without-a-valid-transaction.** On the EVM side the signed claim always goes through the
  wallet transport (the secret's mempool exposure is inherent to HTLCs); the client never `eth_call`s
  the claim (R-7). The IceRoot `keySigner` checks the fee balance before signing (L-3) and marks
  `secretNotSent` when nothing left the device. The leaks found (A/B/C) are about *which* lock the
  reveal is aimed at, not an extra copy of the secret.
- **Quote/reprice/late-lock, proof-of-funds, budgets.** The reserve-before-await discipline,
  `repriceToleranceBps`, late-lock height/time bounds, and proof-of-funds all behaved as documented;
  the known residual (funded requesters can keep quotes busy) is already acknowledged.

## Severity summary

| # | Severity | Finding |
|---|---|---|
| A | High | SELL reveal: no mandatory independent EVM check → malicious RPC fabricates the resolver's lock, user reveals the secret, attacker claims the user's ROOT for free |
| B | High (collusion model) | BUY reveal is confirmed only by the same relays that receive the claim → full relay collusion steals the user's tokens; manual path saved only by the user's own node (undocumented) |
| C | Medium | EVM claim nonce/fees taken from the untrusted RPC and cached/reused across resends → RPC-driven claim stall, and secret-exposure-without-landing on a SELL |
| D | Medium | `ice.minRelays` not enforced on `statusAny`/`readLockAny`; shipped mainnet config (`minRelays 2`, one relay) silently runs single-relay |
