# SwapEscrow, third review: findings

Scope: `contracts/SwapEscrow.sol` as it is now (solc 0.8.28, optimizer on, 1000 runs, legacy code
generator, `evmVersion` cancun), including the functions added since the earlier reviews (`claimTo`,
`refundTo`, `pushNativeCredit`), the recipient and payee checks and the word-decoded oracle answer.
The off-chain code was read only where it shows how a watcher uses the escrow (`src/evm.mjs`,
`src/resolver/bot.mjs`, `src/client/report.mjs`, `src/protocol.mjs`).

Earlier work this builds on: `docs/AUDIT.md`, `audit/escrow/findings.md` and
`audit/escrow/fuzz.test.mjs`. Nothing under `src/`, `contracts/`, `web/`, `test/` or `scripts/` was
changed. The recommended changes are in `patches/` as unified diffs, not applied.

## Result

One High finding: a lock whose hash lock is the SHA-256 of 32 zero bytes can be claimed with the
all-zero secret, and `secretOf` then still reads zero, the value of an unclaimed lock. The resolver
learns the secret only from `secretOf` in the SELL flow, so a user can take the resolver's ETH or
USDC and refund their own ROOT. Two Low findings concern the new functions: the redirects pay
addresses nobody screened, and `pushNativeCredit` lets anyone choose the gas the receiver gets.
The rest are informational.

Apart from H-01, nothing was found that takes funds from the escrow, pays a lock twice, pays anyone
other than the parties described below, or breaks solvency with ETH or a well-behaved token. The
fuzzer ran FUZZ_TOTAL_SEQS sequences (FUZZ_TOTAL_TXS transactions) over five seeds and three builds
of the contract with every invariant held, and caught each of six deliberately broken copies of the
contract within 9 sequences.

| ID   | Severity | Title |
|------|----------|-------|
| H-01 | High     | All-zero secret: a claim that `secretOf` cannot tell from "not claimed"; the resolver loses the EVM leg of a sale |
| L-01 | Low      | `claimTo` / `refundTo` pay an address nobody screened, and let a party that the oracle or the token issuer has frozen move its funds |
| L-02 | Low      | `pushNativeCredit`: any caller chooses the gas the receiver gets, and can make a forwarding receiver strand the ETH |
| I-01 | Info     | Token payouts are not checked: a token that turns into a no-op closes the lock, reveals the secret and pays nothing |
| I-02 | Info     | Watchers cannot see where a redirected payment went or how much arrived; a push looks like a self-withdrawal; the project's receipt names the wrong receiver |
| I-03 | Info     | The constructor accepts an oracle whose answer `lock()` will always refuse |
| I-04 | Info     | Error surface: `Panic(0x11)` in `lock()` and an empty revert for a non-bool token return instead of the contract's own errors |
| I-05 | Info     | Precompiles are valid recipients and payees (coin burned; for 0x09 and 0x0a a credit nobody can move); `withdrawNativeCredit(to)` skips the payee checks |
| I-06 | Info     | Compiler and build: no known 0.8.28 bug applies; via-IR and unoptimized builds behave the same; notes for verification |
| I-07 | Info     | Gas: worst cases are bounded; the reentrancy flag could use transient storage |

How to run (from the repository root; Node 22, no network):

```
node --test audit3/escrow/poc-*.test.mjs                    # one file per finding, asserts the problem
node --test audit3/escrow/matrix-tokens.test.mjs            # token behaviour matrix
node --test audit3/escrow/native-edges.test.mjs             # native-coin edge cases
node --test audit3/escrow/events-views.test.mjs             # events, views, storage layout
node --test audit3/escrow/gas.test.mjs                      # gas table
FUZZ_SEED=101 FUZZ_SEQS=1000 FUZZ_STEPS=30 node --test audit3/escrow/fuzz.test.mjs
ESCROW_BUILD=viair|noopt ...                                # same fuzz against other compiler settings
ESCROW_SOURCE=/path/to/SwapEscrow.sol ...                   # same tests against a modified contract
AUDIT_SKIP_COMPILE=1 ...                                    # skip scripts/compile.mjs (parallel runs)
bash audit3/escrow/mutants/run.sh                           # mutation check of the fuzzer
```

The tests compile `audit3/escrow/Mocks3.sol` in memory with the project's solc and run
`scripts/compile.mjs` for the project contracts (unless `AUDIT_SKIP_COMPILE` is set). Each PoC asserts
the bad behaviour: it passes on the current code and fails once the matching patch is applied (this
was checked for every patch, see "Patches").

---

## H-01 (High): the all-zero secret makes a claim invisible to `secretOf`

**Location.** `lock()` line 169 (`if (hashLock == bytes32(0)) revert BadHashLock();` is the only
check on the hash lock); `_claimable()` line 289 (`secretOf[lockId] = secret;`); `secretOf` line 69.
Reader: `src/evm.mjs` `revealedSecret` (returns `null` for `0x00..00`), used by
`src/resolver/bot.mjs` `handleSell` (the `revealedSecret(evm.pub, escrow, ...)` call) as the only
source of the secret.

**Description.** `secretOf` uses `bytes32(0)` to mean "not revealed". Nothing stops a lock from
having `hashLock = sha256(0x00 * 32) = 0x66687aadf862bd776c8fc18b8e9f8e20089714856ee233b3902a591d0d5f2925`.
Such a lock is claimed with `secret = 0`, after which `getLock().state == Claimed` but `secretOf`
still returns zero. The `Claimed` event does carry the (zero) secret; the project's reader does not
look at it.

**Steps (SELL flow: the user sells ROOT for ETH or USDC).**
1. The user makes a request with `hashLock = 66687aad...2925`. `checkRequestShape` checks only that it
   is 64 hex digits. The user locks ROOT on IceRoot for the resolver with that hash lock.
2. The resolver checks the ROOT lock and locks the quoted ETH/USDC here for the user; `lock()`
   accepts the hash lock.
3. The user calls `claim(lockId, 0x00..00)` and is paid.
4. The resolver's loop calls `revealedSecret`, gets `null`, and so never claims the ROOT. Its other
   branch refunds only an `Open` lock; this one is `Claimed`. Nothing more happens on its side.
5. The user's IceRoot lock expires and the user refunds the ROOT. The user ends with the ROOT and the
   resolver's ETH/USDC.

**Impact.** Theft of the resolver's whole EVM leg, by any user, with no special conditions, and
repeatable for every quote the resolver gives. Whether IceRoot's HTLC claim accepts an all-zero
secret was not tested (out of scope); if it refuses it, the resolver could not claim the ROOT even
with the secret, and the loss is the same.

**PoC.** `poc-zero-secret-claim-unseen.test.mjs`: the lock is accepted, the claim pays, `state` is
`Claimed`, `secretOf` is zero, `revealedSecret` (imported from `src/evm.mjs`) returns `null`, and the
resolver's two branches (claim ROOT, refund) are both skipped. The fuzzer also opens and claims such
locks (`hash zeroSecret`); the escrow itself stays consistent, which is why only the reader is fooled.

**Fix.** `patches/01-zero-secret-hash.diff`: refuse that hash lock in `lock()` (`BadHashLock`), so a
revealed secret is never zero; read the secret by state in `revealedSecret` (state `Claimed` means
revealed, whatever the value); refuse the hash lock in `checkRequestShape`, so neither side ever
locks with it. The contract change alone closes the hole for this escrow; the reader change keeps
other deployments (or escrows that accept the hash) safe.

---

## L-01 (Low): redirects pay unscreened addresses and get round freezes

**Location.** `claimTo()` lines 209-216, `refundTo()` lines 226-233, `_checkPayee()` lines 278-281.

**Description.** `lock()` screens the sender and the recipient with the oracle, so a listed address
is never named as a recipient. `claimTo` and `refundTo` pay `to` after only `_checkPayee`, which
checks zero, the escrow, `NATIVE` and accepted tokens. They also do not screen the caller. For an
ERC-20 the redirects exist for one case only, a party that the token refuses to pay; for USDC that
is an address Circle has blocklisted (for ETH the credit path and `withdrawNativeCredit(to)` already
cover a party that cannot receive).

**Steps.**
1. A USDC lock is open for R. Circle blocklists R (USDC-like token: transfers to or from R revert).
2. R calls `claimTo(lockId, secret, FRESH)`. The escrow pays FRESH; the freeze did not hold.
3. Same for a blocked sender after expiry with `refundTo`.
4. An oracle-listed address L, refused by `lock()` as a recipient, is paid by `claimTo(..., L)` from
   any unlisted recipient. A party listed after its lock was opened redirects to any address.

**Impact.** The contract becomes a route around the token issuer's freeze and around its own
screening. The direct loss is nil (only a party's own funds move), but a contract used to move frozen
USDC invites the issuer to blocklist the contract itself, and then every open USDC lock is frozen for
every user: `claim`, `claimTo`, `refund` and `refundTo` all revert (last test of the PoC). It also
weakens the compliance position the screening was added for. Low: it needs a frozen or listed party
and a policy reaction.

**PoC.** `poc-redirect-bypasses-screening.test.mjs` (five tests).

**Fix.** `patches/02-screen-redirects.diff`: screen `msg.sender` and `to` in both redirects (fail
closed; `claim` and `refund` stay unscreened, as the documentation promises for open locks). This
closes the oracle part. The issuer part has no contract-level test: the oracle does not see the
token's blocklist. The deployment should decide whether redirects are wanted at all for a token with
an issuer blocklist; if not, refuse `claimTo`/`refundTo` for ERC-20 locks and accept that a frozen
party's funds stay until the issuer acts (the first review's L-01 trade-off). The patch's comment
states this.

---

## L-02 (Low): the submitter of `pushNativeCredit` chooses the receiver's gas

**Location.** `pushNativeCredit()` lines 249-256 (`account.call{value: amount}("")` with all the gas).

**Description.** A credit exists because the account could not receive within 50 000 gas. The push
was added for accounts that need more and cannot call `withdrawNativeCredit`: typically forwarders,
splitters, deposit contracts. Anyone may push, with any gas limit. A third party can pick a limit at
which the receiver's own bookkeeping succeeds but its onward call fails (the 63/64 rule leaves the
receiver enough to return normally). A receiver that does not revert when the onward call fails
keeps the coin, and one with no sweep function keeps it for good. The credit is gone from the escrow.

**Steps.**
1. A lock pays 1 ETH to `Forwarder` (forwards to `Vault`, needs about 200 000 gas in all; logs and
   keeps what it cannot forward). The claim credits it.
2. An honest push with enough gas: the vault receives 1 ETH.
3. A griefer pushes with gas 240 000 instead: the push succeeds, the forwarder's onward call runs
   out of gas, the vault gets nothing, 1 ETH stays in the forwarder.

**Impact.** Loss for receivers of this kind, at the griefer's small cost, with no gain to the
griefer. Before `pushNativeCredit`, only the account chose when and with how much gas its credit
left. Low: it needs a receiver that tolerates a failed onward call, but that is a common pattern in
exactly the contracts the function was added for.

**PoC.** `poc-push-gas-grief.test.mjs` (sweeps the gas limit and finds the stranding value).

**Fix.** `patches/03-push-fixed-gas.diff`: deliver a push with a fixed `PUSH_GAS` (1 000 000) and
refuse the call (`PushGasTooLow`) unless the receiver can get all of it. The receiver then sees the
same gas whoever pushes. A receiver that needs more than `PUSH_GAS` cannot be pushed to; it was not
before either, in practice.

---

## I-01 (Info): token payouts are not checked

**Location.** `_pay()` line 313 → `_safeTransfer()` lines 329-332.

`lock()` measures what arrived; payouts only look at the return value. If a listed token changes
under open locks (USDC is an upgradeable proxy) so that `transfer` returns success without moving
anything (an implementation that returns `true`, or a proxy pointing at an address without code,
where the delegatecall "succeeds" with empty data), `claim` succeeds: the lock is `Claimed` for good,
the secret is public so the counterparty takes the other leg, and the recipient gets nothing. The
funds stay in the escrow with no owner. Fee switches and rebases (first review, I-01) are the same
class. **PoC.** `matrix-tokens.test.mjs`, tests "transfer returning ..." and "upgradeable token
pointed at an implementation without code". **Fix.** `patches/04-payout-balance-check.diff`: measure
the escrow's balance around each token payout and revert unless exactly `amount` left; the lock then
stays `Open` and the secret stays hidden until the token works again (about 5 000 more gas per token
payout). With today's listing (ETH, Circle USDC) this needs the issuer to break its own token.

## I-02 (Info): what watchers cannot see

**Location.** events lines 80-94; `claimTo` 214-215; `refundTo` 231-232; `pushNativeCredit` 255;
`src/client/report.mjs` `buildReceipt` (`evmLeg.to: evmLock.recipient`).

- `getLock()` keeps the original recipient and sender; after a redirect, only the separate
  `Redirected` event says where the funds went. `Claimed`/`Refunded` carry no payee, token or amount,
  so a short-paid payout (fee switch) or a credit instead of a payment is not visible in them.
- `Redirected` is emitted even when `to` is the party itself.
- `pushNativeCredit` emits `NativeCreditWithdrawn(account, account, amount)`, the same as the account
  withdrawing to itself; who pushed is not recorded.
- The project's swap receipt lists `evmLock.recipient` as the receiver of the EVM leg; after a
  `claimTo` to another address the receipt is wrong (`events-views.test.mjs`, last test).

**Fix.** `patches/06-payout-events.diff` (additive, no existing event changes): `Paid(lockId, to,
token, amount, credited)` on every payout, `NativeCreditPushed(account, submitter, amount)` for
pushes. The receipt should take the payee from `Redirected` (or `Paid`).

## I-03 (Info): constructor oracle check weaker than the runtime check

**Location.** constructor lines 142-147.

The constructor checks only that `isSanctioned(address(0))` answers 32 bytes. `_screen` refuses any
word above 1 (`ScreeningUnavailable`) and a 1 for either party (`Screened`). An oracle answering 2 (or
1 for everyone) passes deployment and then refuses every lock, and the escrow can never be changed.
**PoC.** `poc-info-observations.test.mjs`, test 1. **Fix.** In `patches/05-hygiene.diff`: require the
answer for `address(0)` to decode to 0.

## I-04 (Info): errors that are not the contract's own

**Location.** `lock()` line 193; `_safeTransfer` / `_safeTransferFrom` lines 331, 336.

- `_balance(token) - before` underflows with `Panic(0x11)` when a token lowers the escrow's balance
  during `transferFrom` (`SkimToken` in the matrix) instead of reverting `UnexpectedTokenAmount`.
- A token returning a 32-byte word that is not 0 or 1 makes `abi.decode(data, (bool))` revert with
  empty data instead of `TransferFailed` (the same class the oracle had, now fixed there).
Both fail closed; off-chain tools get an unexplained revert. **Fix.** In `patches/05-hygiene.diff`.

## I-05 (Info): payee hygiene

**Location.** `lock()` line 166, `_checkPayee()` lines 278-281, `withdrawNativeCredit()` line 240.

- Precompiles 0x01-0x0a (and any other code-less address) are accepted as recipients and as payees.
  ETH sent to 0x01-0x08 is accepted and burned; 0x09 and 0x0a reject an empty call, so the coin is
  credited to them and can never leave (push fails, nobody can withdraw for them). Tokens are burned.
  The party's own mistake, but `_checkPayee` already tries to stop exactly this kind of mistake.
- `withdrawNativeCredit(to)` checks only `to != 0`; `NATIVE` is accepted and the coin burned (the
  escrow itself fails with `TransferFailed`). In `patches/05-hygiene.diff` it uses `_checkPayee`.
**Tests.** `native-edges.test.mjs`, tests "precompiles ..." and "withdrawNativeCredit(to) ...".

## I-06 (Info): compiler and build

- `scripts/compile.mjs`: solc-js 0.8.28 (pinned, `pragma solidity 0.8.28`), optimizer on with 1000
  runs, legacy code generator (no via-IR), `evmVersion` cancun (PUSH0, MCOPY: fine on Ethereum and
  Sepolia; check before any other chain). Runtime size 7 215 bytes. Compiling `SwapEscrow.sol` alone
  with the same settings gives byte-identical bytecode, so the mocks in the same compilation do not
  affect it, and source verification needs only this file and these settings (metadata hash: ipfs).
- Known compiler bugs listed for 0.8.28, as known at the time of writing (no network here to fetch
  the current `bugs.json`): the transient-storage clearing collision affects via-IR builds that
  clear transient storage, and the storage-array slot-overflow write loss affects arrays whose data
  wraps the end of storage. The contract uses no transient storage, is not built with via-IR, and its
  one array (`_tokens`) is written only in the constructor at its normal slot. Neither applies.
  Re-check the published list before deployment.
- Differential test of compiler settings: the same fuzz sequences against a via-IR build (seed 606)
  and an unoptimized build (seed 707) matched the model exactly (results below).
- `unchecked` is not used; all arithmetic is checked. `abi.encode` (not `encodePacked`) is used for
  the lock id, so there is no ambiguity between fields.

## I-07 (Info): gas

Measured with `gas.test.mjs` (gas used by the whole transaction):

| function | case | gas |
|---|---|---|
| lock | ETH, no oracle, first lock of the sender | 167 534 |
| lock | ETH, no oracle, later lock | 150 434 |
| lock | ETH, with oracle, first lock | 176 528 |
| lock | ERC-20, with oracle | 197 949 |
| claim | ETH to an EOA | 70 739 |
| claim | ETH, recipient reverts (credited) | 96 862 |
| claim | ETH, recipient burns its 50k (credited) | 146 790 |
| claim | ETH, recipient returns 120 kB | 159 661 |
| claim | ERC-20 | 94 681 |
| claimTo | ETH to an EOA | 75 122 |
| claimTo | ETH to a gas burner (credited) | 134 061 |
| refund | ETH to an EOA | 45 064 |
| refundTo | ETH to an EOA | 49 505 |
| refund | ETH, sender reverts (credited) | 54 081 |
| withdrawNativeCredit | to an EOA | 39 388 |
| pushNativeCredit | heavy receiver | 124 415 |
| pushNativeCredit | gas-burning receiver | all gas given (reverts) |

A hostile ETH recipient can make a third-party claim cost at most about 160 000 gas: bounded, never
a freeze (the 50 000 cap holds). With the listed tokens (USDC has no hooks) a token payee cannot add
gas. A push to a receiver that burns gas costs the pusher everything it supplies; the pusher chooses
to send it (with patch 03 the cost is capped near `PUSH_GAS`). The 63/64 rule still prevents a
submitter from forcing a light receiver into the credit path through `claimTo` and `refundTo`
(swept 40 000-220 000 gas, `native-edges.test.mjs`). The guard costs two warm storage writes per call;
`tstore`/`tload` in assembly would save about 2 000-5 000 gas per call (avoid the 0.8.28 `transient`
keyword together with via-IR, see I-06).

---

## Line-by-line notes (what was checked and held)

- **Constructor.** Tokens non-zero, each once, cap non-zero, code present (or `NATIVE`); oracle has
  code and answers 32 bytes (I-03). `maxLockAmount` is written only here; no function writes
  configuration later.
- **`lock`.** Order of checks: token accepted, recipient non-zero, recipient not the escrow, `NATIVE`
  or an accepted token, amount non-zero and within the cap, hash lock non-zero (H-01), expiry in
  `[now + 30 min, now + 7 days]` (computed in uint256, stored as uint64 only after the bound; calldata
  with high bits in the uint64 word is refused by the decoder), both parties screened, then the
  lock id from `abi.encode(chainid, this, sender, nonce++, terms)` (no collision possible; ids
  predicted exactly in every fuzz step), state written before the external call, then `msg.value ==
  amount` for ETH or `msg.value == 0` and an exact balance delta for tokens. Re-entry from a token
  hook during `transferFrom` is refused by the shared guard. During that hook `getLock` already shows
  the lock `Open` before the tokens have arrived; the transaction reverts unless they arrive, so a
  contract reading it mid-call can only be misled inside a call that then completes correctly.
- **`claim` / `claimTo`.** `_claimable`: `Open`, strictly before expiry, `sha256(secret) == hashLock`,
  then state and `secretOf` written before paying. `claimTo` additionally: caller is the recipient,
  payee passes `_checkPayee` (L-01, I-05). A pending `claimTo` can be front-run with `claim`, which
  pays the recipient itself (credited for an ETH-rejecting contract, which then withdraws where it
  wanted); no loss (`poc-info-observations.test.mjs`, test 2). A reverted claim reveals nothing on
  chain, but its calldata is public: as before, a claim should not be sent while it can fail.
- **`refund` / `refundTo`.** `Open` and at or after expiry; no overlap or gap with claims (fuzz:
  claims at `expiry - 1` succeed, at `expiry` fail; refunds the reverse).
- **`withdrawNativeCredit`.** Zeroed before the call, restored by the revert; `to` choice I-05.
- **`pushNativeCredit`.** Same accounting; gas L-02; event I-02.
- **`_pay`.** Native: 50 000 gas, failure credited; tokens: return value only (I-01). The 1/64 left
  after a starved 50k call cannot cover the credit write or the events that follow, so a submitter
  cannot turn a payment into a credit (or a degraded success) by choosing the gas.
- **`_screen`.** Word-decoded; 0 passes, 1 `Screened`, anything else or a failed or wrong-length call
  `ScreeningUnavailable` (fail closed). `isScreened` (view) still uses the bool-decoding interface
  call and reverts on a garbage answer; it is a view only.
- **Views and storage.** Slots: `maxLockAmount` 0, `_tokens` 1, `_locks` 2, `secretOf` 3, `lockNonce`
  4, `nativeCredit` 5, `_entered` 6. `Lock` is 5 slots (token, expiry and state share slot 2). Raw
  storage equals `getLock`; unknown ids read as all-zero `None` (`events-views.test.mjs`).

## Token matrix (`matrix-tokens.test.mjs`, and the fuzzer for the starred rows)

| behaviour | at lock | while a lock is open |
|---|---|---|
| fee on transfer* | refused (`UnexpectedTokenAmount`) when the fee is non-zero; below 100 units a 1 % fee rounds to 0 and is accepted (exact delivery) | fee switched on: recipient short-paid, events silent (first review I-01) |
| rebasing down / up | accepted | down: insolvent, last lock neither claimable nor refundable; up: surplus without owner |
| pausable* (USDC-like) | `TransferFailed` | all four payouts revert; the lock stays `Open`; a pause across expiry turns a claim into a refund |
| blocklist on destination* | - | claim to a blocked recipient fails; `claimTo` elsewhere works (L-01) |
| blocklist on caller, source and destination* (USDC-like) | blocked sender cannot lock | blocked party: redirect works (L-01); blocked escrow: nothing works |
| returns false | `TransferFailed` | `TransferFailed` |
| returns nothing* (USDT style) | works | works |
| returns a non-bool word | - | empty revert (I-04) |
| returns 64 bytes (true, extra) | works | works |
| reverts on zero | amounts are never zero | - |
| silent no-op (true, or empty from a proxy to nothing) | refused by the balance check | claim "succeeds", pays nothing (I-01) |
| transfer hooks* (ERC-777 / 1363 style) | re-entry refused | re-entry into all seven mutating functions refused |
| balance lowered during `transferFrom` | `Panic(0x11)` (I-04) | - |
| 0 and 36 decimals*, cap and amount 2^256-1* | caps are base units: exact | exact |
| approve race | the escrow never calls `approve` | - (the client's `ensureAllowance` approves without resetting to 0 first, which a USDT-style token refuses when an old allowance is left; not a listed token) |

## Native-coin edge cases (`native-edges.test.mjs`, and the fuzzer)

Credits across 12 receivers over two rounds: each credit is its own, the sum equals the escrow's
balance, each is withdrawn once and then `ZeroAmount`. A push to a contract that re-enters `lock`,
`claim`, `claimTo`, `refund`, `refundTo`, `withdrawNativeCredit` and `pushNativeCredit` from
`receive()` with full gas: every attempt refused. Forced ETH (self-destruct) and donated tokens: a
surplus nobody can take, no effect on any lock or credit; a payee that self-destructs into the
escrow on every payment is paid and its coin lands back as surplus. `msg.value` with a token lock,
and `msg.value != amount` for ETH: refused. Plain ETH sent to the escrow: refused.

## Fuzz test

`fuzz.test.mjs` extends the first review's fuzzer; its header lists every actor, token and
invariant. New in this round: `claimTo`, `refundTo` and `pushNativeCredit` (by parties, strangers
and contracts), hostile payees (refusing, gas-burning, heavy, re-entering, return-data bomb,
self-destructing into the escrow, precompiles 0x01-0x0a, the oracle, an unlisted token, and the
refused ones: zero, the escrow, `NATIVE`, every accepted token), contract senders and recipients
that call the redirects themselves, a USDC-like token (pause, blocklist on caller, source and
destination), 0- and 36-decimal tokens, a token with cap 2^256-1, all-zero secrets, forced ETH and
token donations. The model now predicts the exact custom error for every refused call, not only
success or failure, so it is a differential test of the contract against a reference written from
its documentation; it also checks every field and the order of every event (`NativeCredited`,
`Claimed`, `Refunded`, `Redirected`, `NativeCreditWithdrawn`).

FUZZ_RUNS_TABLE

Mutation check (`mutants/run.sh`, results in `mutants/results.txt`, seed 11): each mutant was caught.

| mutant | caught at | by |
|---|---|---|
| `claimTo` without the party check | sequence 5, step 12 | predicted `NotParty`, chain `BadRecipient` |
| `_checkPayee` allows accepted tokens | sequence 5, step 24 | predicted `BadRecipient`, chain succeeded |
| `pushNativeCredit` does not zero the credit | sequence 8, step 28 | escrow insolvent |
| `refundTo` pays the sender instead of `to` | sequence 6, step 14 | balance mismatch |
| `Redirected` logs the caller instead of `to` | sequence 4, step 20 | `Redirected` differs |
| `refundTo` before expiry | sequence 0, step 29 | predicted `NotExpired`, chain succeeded |

## Patches (`patches/`, not applied)

Each is a unified diff against the current tree (`patch -p1` from the repository root; each applies
on its own, checked with `--dry-run`). Each was compiled, and the matching PoC run against the
patched contract (`ESCROW_SOURCE=...`): it fails where it asserted the problem.

| patch | for | PoC result with the patch |
|---|---|---|
| `01-zero-secret-hash.diff` (contract, `src/evm.mjs`, `src/protocol.mjs`) | H-01 | lock refused with `BadHashLock` |
| `02-screen-redirects.diff` | L-01 | listed payee and listed party refused; the two issuer-freeze tests still pass (policy decision, see L-01) |
| `03-push-fixed-gas.diff` | L-02 | no gas limit strands the ETH (low limits refused with `PushGasTooLow`) |
| `04-payout-balance-check.diff` | I-01 | no-op tokens make the claim revert; the lock stays `Open`; the fuzzer (seed 31, 100 x 30) still passes |
| `05-hygiene.diff` | I-03, I-04, I-05 | garbage oracle refused at deployment; `UnexpectedTokenAmount` and `TransferFailed` instead of a panic and an empty revert; `withdrawNativeCredit(NATIVE)` refused |
| `06-payout-events.diff` | I-02 | additive events; compiles |

Patches 03 and 05 change revert reasons the fuzz model predicts (`PushGasTooLow`, `BadRecipient` for
withdrawals), and patch 01 refuses a hash lock the fuzzer uses; the model needs the matching one-line
updates before it is run against them.
