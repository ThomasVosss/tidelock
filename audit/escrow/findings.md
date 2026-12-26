# SwapEscrow audit: findings

Scope: `contracts/SwapEscrow.sol` (solc 0.8.28, optimizer 1000 runs, cancun), with the mocks in
`contracts/test/Mocks.sol` and the extra adversarial mocks in `audit/escrow/AuditMocks.sol`.
Out of scope: the IceRoot side, the relay, client and resolver code (touched only where it shows how
a watcher uses the escrow).

Result: no Critical, High or Medium finding. No way was found to steal a lock's funds, to pay a lock
twice, to pay anyone other than the recipient (claim) or the sender (refund), or to break solvency
with ETH or a well-behaved token. Two Low findings are freezes that need a third party (the token
issuer) or an unusual receiving contract. The rest are informational.

| ID   | Severity | Title |
|------|----------|-------|
| L-01 | Low      | No other payout address: a token-level block on the sender freezes an expired lock; a block on the recipient stops a claim even when the secret is public |
| L-02 | Low      | Native coin credited to a contract that needs more than 50 000 gas to accept it, and cannot call `withdrawNativeCredit`, is frozen for good, while the claim still reveals the secret |
| I-01 | Info     | Fee and balance checks run only when funds come in: a listed token that later adds a fee or rebases short-pays recipients or leaves the escrow insolvent |
| I-02 | Info     | The per-lock cap does not limit the total amount at risk |
| I-03 | Info     | `Claimed` / `Refunded` do not say whether the coin was paid or credited, or how much, or to whom |
| I-04 | Info     | Return-data bomb: a receiver can make claim or refund cost about 2.3x the gas for whoever submits it |
| I-05 | Info     | An oracle that answers a 32-byte word that is not a bool makes `lock` revert with empty data instead of `ScreeningUnavailable` |
| I-06 | Info     | Hash locks are not unique per lock: decoy locks with the same hash lock and any terms can exist |
| I-07 | Info     | The recipient can be the `NATIVE` sentinel, a token contract or a precompile: funds burned |
| I-08 | Info     | Cross-chain assumption: this side accepts only 32-byte preimages; the IceRoot claim must enforce the same |

How to run:

```
node --test audit/escrow/fuzz.test.mjs                 # 2000 sequences x 20 steps, random seed (printed)
FUZZ_SEED=<seed> FUZZ_SEQS=<n> FUZZ_STEPS=<k> node --test audit/escrow/fuzz.test.mjs
node --test audit/escrow/poc-*.test.mjs
```

The audit tests compile `audit/escrow/AuditMocks.sol` in memory with the project's pinned solc and run
`scripts/compile.mjs` for the project contracts. Nothing under `src/`, `contracts/`, `web/`, `test/` or
`scripts/` was changed.

---

## L-01 (Low): no other payout address when the token refuses to pay a party

**Location.** `refund()` lines 209-218 (`_pay(l.token, l.sender, l.amount)`), `claim()` lines 195-206
(`_pay(l.token, l.recipient, l.amount)`), `_safeTransfer` lines 279-282.

**Description.** A lock can only ever pay `l.recipient` (claim) or `l.sender` (refund), and an ERC-20
payment that reverts reverts the whole call. USDC (the token listed on mainnet) can blocklist an
address, and can be paused.

**Attack / scenario steps.**
1. Sender locks USDC. Circle then blocklists the sender (sanctions, a compromised-key report, a court
   order).
2. The recipient does not claim before expiry (for example the swap was abandoned).
3. From expiry on, `refund` reverts with `TransferFailed` for every caller, and `claim` reverts with
   `Expired`. The lock stays `Open` in `getLock` forever and the USDC stays in the escrow until Circle
   lifts the block. There is no path to return it to an address the sender controls.

Second case, the BUY flow (user locks tokens for the resolver first; the resolver locks ROOT; the user
claims ROOT on IceRoot and reveals the secret there; the resolver claims the tokens here):
1. After the user has claimed ROOT, the resolver's EVM address is blocklisted.
2. The resolver knows the secret but its claim reverts and cannot be sent to another address.
3. At expiry the USDC is refunded to the user, who also kept the ROOT. The resolver loses the whole
   swap. (The existing unit test "the secret stays hidden" assumes the secret is only revealed here;
   in the BUY flow it is already public.)

**Impact.** Funds frozen until the issuer acts (case 1); loss of one leg for the blocked party
(case 2). Needs an issuer action against one party, hence Low. A global USDC pause that spans the
EVM expiry has the same effect as case 2 and is not fixable at the escrow level (only by the timing
margins of the protocol).

**PoC.** `audit/escrow/poc-blocked-party-funds-frozen.test.mjs`: tests 1-2 demonstrate both cases;
test 3 states the missing guarantee and fails on the current code.

**Fix.** Add party-only redirect variants and keep the permissionless ones:

```solidity
function claimTo(bytes32 lockId, bytes32 secret, address to) external nonReentrant {
    Lock storage l = _locks[lockId];
    if (msg.sender != l.recipient) revert BadRecipient();
    if (to == address(0) || to == address(this)) revert ZeroAddress();
    // same checks as claim(), then:
    l.state = State.Claimed;
    secretOf[lockId] = secret;
    _pay(l.token, to, l.amount);
    emit Claimed(lockId, secret, msg.sender);
}

function refundTo(bytes32 lockId, address to) external nonReentrant {
    Lock storage l = _locks[lockId];
    if (msg.sender != l.sender) revert BadRecipient();
    // same checks as refund(), then pay `to`
}
```

Only the party itself can redirect, so no third party gains anything. (Whether a party blocklisted
for sanctions should be able to move funds elsewhere is a policy decision; if not, `refundTo` can
screen `msg.sender` and `to` with the oracle.)

---

## L-02 (Low): native credit frozen for contracts that need more than 50 000 gas to accept ETH

**Location.** `NATIVE_PAY_GAS` line 54; `_pay` lines 262-271; `withdrawNativeCredit` lines 222-230.

**Description.** A native payment forwards exactly 50 000 gas. If it fails for any reason the coin is
booked to `nativeCredit[to]`, and the claim or refund completes (and a claim reveals the secret). The
only way out of `nativeCredit` is `withdrawNativeCredit`, which must be called by `to` itself. A
contract that accepts ETH but needs more than 50 000 gas to do so (it books each payment in fresh
storage, forwards it on, runs a guard or module), and that cannot make arbitrary calls (a deposit or
forwarding contract, a splitter, a vault without a generic `execute`), can never receive it.

**Attack / scenario steps.**
1. A lock pays ETH to such a contract (`HeavyReceiver` in the PoC: accepts any plain transfer, writes four
   storage slots, well over 50 000 gas).
2. Anyone submits `claim`. The 50k-gas call runs out of gas, the ETH is credited, `Claimed` is emitted
   and the secret is public, so the counterparty claims the other leg.
3. The receiver has no way to call `withdrawNativeCredit`; nobody else can push the credit with more
   gas. The ETH is frozen in the escrow for good. The same holds for a refund to such a sender.

**Impact.** Permanent loss of the ETH leg for that receiver, while the other leg is lost too. Needs a
receiving contract with unusual properties, chosen by the party itself (no attacker can force it: see
the 63/64 check under "held up"), hence Low.

**PoC.** `audit/escrow/poc-native-credit-frozen.test.mjs` (test 1). Test 2 is a control: a small
contract receiver that tries to re-enter is paid directly.

**Fix.** Let anyone push a credit to its owner with all the gas the caller provides; keep
`withdrawNativeCredit(to)` for contracts that reject ETH outright:

```solidity
function pushNativeCredit(address account) external nonReentrant {
    uint256 amount = nativeCredit[account];
    if (amount == 0) revert ZeroAmount();
    nativeCredit[account] = 0;
    (bool ok, ) = account.call{value: amount}("");   // no gas cap
    if (!ok) revert TransferFailed();                 // the credit is restored by the revert
    emit NativeCreditWithdrawn(account, account, amount);
}
```

Money only ever goes to `account`, so the caller gains nothing. `claimTo` from L-01 also helps here.

---

## I-01 (Info): token behaviour that changes after a lock (fee switch, rebase)

**Location.** `lock()` lines 184-187 (the only balance check); `_pay` / `_safeTransfer` lines 262-282.

**Description.** The "delivers less" check runs only when funds come in. If a listed token later
charges a fee on transfer (USDT has an owner-set `basisPointsRate`; USDC is an upgradeable proxy), the
recipient receives less than `getLock().amount` and less than `Locked.amount`, and `Claimed` carries no
amount, so a watcher cannot see the shortfall. If a listed token's balance can shrink (negative rebase,
slashing), the escrow becomes insolvent: the first claims are paid in full and the last lock can be
neither claimed nor refunded. A positive rebase leaves a surplus nobody can take out.

Also observed in the fuzz run: the existing 1 % `FeeOnTransferToken` is accepted for amounts below
100 base units (the fee rounds to 0). That is exact and harmless; it only shows that the check
measures delivery, not token type.

**Impact.** None with today's listing (ETH and Circle USDC, which has no fee and does not rebase).
Medium if a fee-switch or rebasing token were ever listed. Listing is fixed at deployment.

**PoC.** `audit/escrow/poc-token-changes-after-lock.test.mjs`.

**Fix.** Keep the rule "only ETH and non-rebasing, no-fee tokens" in the deploy script and docs.
Optionally keep `totalLocked[token]` (increase on lock, decrease on payout) and check
`balanceOf(this) >= totalLocked[token]` after each token payout, so insolvency shows on chain as a
revert with a clear error instead of a silent first-come-first-served payout.

## I-02 (Info): the per-lock cap does not limit the amount at risk

**Location.** lines 20-21 (doc), 162 (`if (amount > cap) revert AboveCap(cap)`).

The cap applies per lock; any account can open any number of capped locks (25 x cap in the PoC). The
doc says the cap "keeps the amount at risk small"; it limits only a single swap's size.
**PoC.** `poc-info-observations.test.mjs`, test 1. **Fix.** If a bound on total exposure is wanted,
add `maxTotalLocked[token]` set in the constructor and track `totalLocked[token]`; otherwise correct
the comment.

## I-03 (Info): `Claimed` / `Refunded` do not say how the funds left

**Location.** events lines 88-89; `claim` line 205; `refund` line 217.

`Claimed(lockId, secret, submitter)` is emitted the same way whether the recipient was paid or only
credited (`NativeCredited` precedes it in the same transaction), and carries neither the recipient nor
the amount. A watcher that reads only `Claimed` will report "paid" for a credited ETH claim (see L-02).
**PoC.** `poc-native-credit-frozen.test.mjs` test 1 (events `NativeCredited, Claimed`; recipient
balance unchanged). **Fix.** Add `address paidTo, uint256 amount, bool credited` to `Claimed` and
`Refunded`.

## I-04 (Info): return-data bomb on native payments

**Location.** line 266, `(bool ok, ) = to.call{value: value, gas: NATIVE_PAY_GAS}("")`.

Solidity copies the callee's return data into memory even when it is discarded. A receiver that
returns ~120 kB inside its 50k gas makes the claim cost 159 630 gas instead of 70 720 (measured). It is
bounded by the 50k forwarded, so it is a cost for whoever submits, not a freeze.
**PoC.** `poc-info-observations.test.mjs`, test 2. **Fix.** Make the call in assembly with
`call(NATIVE_PAY_GAS, to, value, 0, 0, 0, 0)` and do not copy return data.

## I-05 (Info): non-bool oracle answer

**Location.** `_screen` line 257, `abi.decode(data, (bool))`.

An oracle answering 32 bytes that are not 0 or 1 makes `abi.decode` revert with empty data. New locks
still fail closed, but off-chain tooling sees an unexplained revert instead of `ScreeningUnavailable`.
**PoC.** `poc-info-observations.test.mjs`, test 3. **Fix.**
`uint256 v = abi.decode(data, (uint256)); if (v > 1) revert ScreeningUnavailable(); if (v == 1) revert Screened(account);`

## I-06 (Info): hash locks are not unique

**Location.** `lock()` line 168; nothing binds a hash lock to one lock.

Anyone can open a lock with someone else's hash lock, with any sender, amount and expiry. Once one is
claimed, the secret is public and every other lock with the same hash lock is claimable by anyone
(still paying its own recipient, so no funds are misdirected). A watcher that looks up "the lock for
me with hash H" from `Locked` events must check sender, token, amount and expiry through
`getLock(lockId)`. The project's `userChecksResolverEvmLock` and `resolverChecksUserEvmLock` do; the
resolver's `findUserLock` takes the first `Locked` event matching sender, recipient and hash lock,
which only lets the user stall their own swap. **PoC.** `poc-info-observations.test.mjs`, test 4.
**Fix.** None needed in the contract; keep keying everything by `lockId`.

## I-07 (Info): unusable recipients accepted

**Location.** `lock()` lines 159-160.

`recipient` is checked against `address(0)` and the escrow only. `NATIVE`
(0xEeee...EeE), a token contract (for its own token, or for ETH, where it is credited forever since a
token cannot withdraw) and precompiles are accepted and the funds are burned on claim.
**PoC.** `poc-info-observations.test.mjs`, test 5. **Fix.** Also refuse `recipient == NATIVE` and
`recipient == token`; the rest is the caller's responsibility.

## I-08 (Info): 32-byte preimages only (cross-chain assumption)

**Location.** `claim(bytes32 lockId, bytes32 secret)` line 199, `sha256(abi.encodePacked(secret))`.

Only a 32-byte preimage can open a lock here. In the BUY flow the user reveals the secret on IceRoot
and the resolver reuses it here. If IceRoot's HTLC claim accepted a preimage of any other length, a
user could create the hash lock from, say, a 33-byte secret, claim the ROOT with it, and leave the
resolver unable to claim the tokens (which then refund to the user). This escrow is correct; the
IceRoot claim (and the resolver's check of the user's hash lock, which cannot see the length) must
enforce exactly 32 bytes. Not tested here (IceRoot is out of scope).

---

## Fuzz test

`audit/escrow/fuzz.test.mjs`: seeded (mulberry32), deterministic (gas price 0, block timestamps chosen
by the test, an EVM snapshot reset for each sequence). Actions: lock (EOAs, an unfunded EOA, an
ETH-rejecting contract and a re-entering contract as senders; recipients include EOAs, rejecting,
gas-burning, heavy and re-entering contracts, `NATIVE`, a token contract, zero and the escrow; amounts
0, 1, random, cap, cap+1; expiry MIN-1, MIN, random, MAX, MAX+1; fresh, reused, unknown and zero hash
locks; correct and wrong `msg.value`), claim (right, other-lock and random secrets; third-party
submitters; unknown lock ids), refund, withdrawNativeCredit (to EOAs, a heavy receiver, rejecters,
zero), time warps to exactly `expiry - 1` and `expiry` of open locks, oracle listings, blocklist
toggles (including the escrow), re-arming the attacker, plain ETH sent to the escrow. Tokens: ETH,
standard 18 and 6 decimals, no-return, transfer-hook (re-entrant), blocklist, fee-on-transfer,
unlisted.

A reference model predicts success or revert and every balance, credit and lock field. Checked after
every step (touched token and lock) and every 10 steps plus at the end of each sequence (all tokens,
accounts, locks): exact balances, per-token conservation, escrow balance >= open locks (+ credits for
ETH), at most one payout per lock (state and events), only recipient/sender paid under the documented
conditions, `getLock`/`secretOf`/`Locked`/`Claimed`/`Refunded`/`NativeCredited` agree with the model,
lock id equals the predicted `keccak256(abi.encode(...))`, no re-entry ever succeeds.

Run with default settings: 2000 sequences, 36 111 checked steps, all invariants held, about 3.7
minutes. Sanity check: three mutants of the contract (claim allowed at `expiry`, refund not marking
the lock, withdraw not zeroing the credit) were each caught within 300 sequences.

## What was tried and held up

- Re-entrancy from ETH receivers (claim, refund, withdraw) and from token hooks during `transferFrom`
  in `lock` and `transfer` in claim/refund: all four mutating functions share one guard, state is final
  before any external call. 1356 re-entry attempts in the fuzz run, none succeeded.
- Fee-on-transfer on the way in: refused by the exact balance delta. No-return tokens work; tokens
  returning `false` and code-less token addresses revert.
- Secret length: `bytes32` in the ABI; short calldata reverts. SHA-256 collisions infeasible; a secret
  from another lock opens only locks with the same hash lock and still pays their own recipient.
- Lock ids: include chain id, escrow, sender, per-sender nonce and all terms; no pre-creation or
  overwrite is possible (only `msg.sender` advances its own nonce); predicted ids matched, no
  collisions.
- Expiry boundary: claim at `expiry - 1` succeeds, at `expiry` reverts; refund at `expiry - 1` reverts,
  at `expiry` succeeds. No overlap and no gap.
- Refund or claim by a third party always pays the sender or the recipient (2559 third-party claims
  checked); front-running a claim gains nothing.
- Recipient zero or the escrow is refused. Cap: exact cap accepted, cap + 1 refused; caps are in base
  units per token, so decimals do not matter.
- Oracle: reverting, empty, wrong-length or code-less answers fail closed for new locks; listings after
  a lock never block claim or refund; EOA or code-less oracle refused at deployment.
- `nativeCredit`: zeroed before the call, guarded, restored by revert if the transfer fails; cannot be
  withdrawn twice or by anyone else. A submitter choosing the gas limit cannot force a light receiver
  into the credit path: if the 50k call got less than its full budget, the 1/64 left would not cover the
  SSTORE that follows, so the whole call reverts (swept 40k-200k gas in 1k steps,
  `poc-info-observations.test.mjs` test 6).
- `msg.value` must equal `amount` for ETH and be 0 for tokens; plain ETH sent to the escrow reverts.
- Overflow: `expiry` is bounded by `block.timestamp + MAX_DURATION` before it is stored as `uint64`;
  amounts are bounded by the cap; nonces cannot overflow in practice.
- Events: `Locked` fields always equal `getLock`; `secretOf` and `Claimed.secret` always open the hash
  lock.
