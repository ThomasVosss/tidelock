# Round 2: chain-level attacks (reorgs, clocks, stalls, mempool, relays)

Scope: first the copy after the round-1 fixes (r2), then the copy with the second-round fixes (r3,
this folder). Every PoC was run against both; the table says what still holds on r3. The attacker controls no keys of the victim. It
uses chain behaviour (IceRoot stalls and slow blocks, Ethereum reorgs, fee rises), a relay or RPC
that fails or misbehaves, and its own role in the swap. The goal: an honest user or an honest
resolver loses funds.

Every PoC asserts the loss. Against r3 a PoC that passes shows a finding still present; one that
fails at the step that showed the problem shows it fixed (the round-1 convention). `timing.md` has
the windows with numbers and the recommended parameters.

| # | Severity | Finding | Who loses | On r3 | PoC |
|---|---|---|---|---|---|
| C2-1 | High | BUY: ROOT expires by height, tokens by time; slow or stalled IceRoot lets the user refund the tokens and still claim the ROOT | resolver | **still present** | poc-buy-ice-slow-blocks, poc-ice-stall-outlives-lock (devnet) |
| C2-2 | High | After the secret is out, one IceRoot relay out of agreement stops the claim | (A) resolver on a SELL, (B) user on a BUY | (A) **fixed** (R-2: readLockAny/statusAny); (B) **still present**: the client's BUY resend still reads through every relay | poc-one-relay-fault-blocks-claim |
| C2-3 | High | SELL: the Ethereum claim is never repriced or rebroadcast; a fee rise or a swallowing wallet RPC keeps it out until expiry | user | **still present** (the resend is still a fresh writeContract, refused as an underpriced replacement) | poc-sell-evm-claim-never-lands |
| C2-4 | Medium | Both sides act on Ethereum locks after 3 or 12 confirmations, not finality; a reorg reaching the lock block undoes one side only | user (SELL), resolver (BUY) | **still present** | poc-evm-reorg-after-reveal |
| C2-5 | Medium | BUY: the user reveals with only 150 IceRoot blocks (20 min) left, with a fixed fee | user | **still present** | poc-buy-claim-margin |
| C2-8 | Medium | **New in r3.** BUY: the client stops claiming for good after 60 sends; refused sends are repeated at once, so 10 minutes of a full pool end the claim with hours left | user (resolver: same cap on its SELL claim) | **introduced by r3** | poc-buy-claim-send-cap |
| C2-6 | Low | SELL: the resolver's token-lock expiry follows its machine clock (or a pending block) when ahead; the skew eats the 2 h safety | resolver | **still present** | poc-resolver-clock-ahead |
| C2-7 | Low | IceRoot refunds are sent once and never again (resolver BUY, user SELL) | funds stay locked | **still present** | poc-refund-not-resent |
| I-1 | Info | `keySigner` in `src/client/swap.mjs` threw `cfg is not defined` | nobody | **fixed** (R-12); the PoCs now use it | — |

## How to run

```sh
node --test audit2/chain/poc-*.test.mjs      # everything except the devnet test runs on its own
```

`poc-ice-stall-outlives-lock.test.mjs` needs a devnet (it is skipped otherwise). It stops and starts
the devnet's forger and takes about 20 minutes, most of it waiting for finality:

```sh
heartwood devnet --dir /tmp/r2-chain/devnet init --validators 1 --address-prefix 127.83.0 --rounds-by-slot --fields-from \
  <the --milestone-entry list from README "Run the tests">
heartwood devnet --dir /tmp/r2-chain/devnet start
node --test audit2/chain/poc-ice-stall-outlives-lock.test.mjs   # R2_DEVNET / R2_DEVNET_API to change the dir or address
heartwood devnet --dir /tmp/r2-chain/devnet stop
```

`_lib.mjs` holds the shared helpers: a fault-injecting relay proxy (stale tip, down, swallowing
submits), the devnet location, and the user's IceRoot signer (`keySigner`).

Results on r3: poc-one-relay-fault-blocks-claim (A) fails at "but never sent its ROOT claim" (the
claim went out: fixed); every other PoC passes (the loss still happens). The r3 copies differ from
the r2 ones only where r3 asks more of a request (the seller now holds the ROOT it sells, for the
proof of funds) and where the client now reports a wallet error instead of throwing it.

---

## C2-1 High — BUY: a slow or stalled IceRoot lets the user refund its tokens and still claim the ROOT

**On r3: still present.** `resolverChecksUserEvmLock` and `DEFAULT_TIMING` are unchanged. The devnet PoC on r3: a lock final with 25 blocks left (nominal 200 s) was still open with 23 blocks left 482 s later (two slow blocks), the status and `userChecksResolverIceLock` still accepted it, and the claim landed 288 s after the nominal expiry.

**Where.** `src/protocol.mjs` `resolverChecksUserEvmLock` (`needed = iceShortBlocks * blockSeconds +
safetySeconds`), `src/resolver/bot.mjs` `handleBuy` (locks ROOT at `baseHeight + iceShortBlocks`).

**What.** The resolver's ROOT lock ends at a height, the user's token lock at a time. The check turns
1 350 blocks into 3 h, which is true only if IceRoot fills every slot. Blocks are never faster than
8 s, but they can be much slower: missed slots, a halted forger set, a network split. The user picks
its own token-lock expiry, and the resolver accepts anything with 5 h left.

**Steps.**
1. The user requests a BUY and locks its tokens with expiry = now + 5 h + 10 min (the resolver's
   minimum plus confirmation time).
2. The resolver checks (5 h left: passes) and locks 100 ROOT for 1 350 blocks.
3. IceRoot averages 14 s per block for the next 5 h (43 % of slots missed), or stalls for 2 h 30 min.
4. The token lock expires; the ROOT lock still has blocks left (22 and 150 in the PoC). The user calls
   `refund` on the token lock (anyone may at expiry), then claims the ROOT with the secret.
5. The resolver sees the secret only after its claim on the tokens can no longer succeed.

**Impact.** The resolver loses the whole ROOT amount. The attacker needs no power over either chain:
it waits for IceRoot to be slow. The threshold at the minimum the resolver accepts: an average block
time above 13.3 s over the 3 h, or one stall longer than 2 h (plus whatever the user added above
the minimum). The README's own limit ("the safety windows cover hours of delay, not days") is
exactly the line this crosses; on a young network a 2 h liveness incident is plausible, and the
attacker can keep a cheap lock of this shape open at all times, waiting for one.

**PoC.** `poc-buy-ice-slow-blocks.test.mjs` (the real bot against the scriptable IceRoot node; both
cases). `poc-ice-stall-outlives-lock.test.mjs` shows the premise on the real devnet: a lock final with
N blocks left is still open and claimable long after N x 8 s of wall time while blocks are slow, the
relay status is still accepted (its tip is younger than 600 s), and `userChecksResolverIceLock` still
passes.

**Fix.**
- Require more token time on a BUY: `needed = iceShortBlocks * blockSeconds * iceSlowFactor +
  safetySeconds + iceStallAllowanceSeconds`, with `iceSlowFactor` 1.5 and `iceStallAllowanceSeconds`
  14 400 (4 h): 10.5 h. Set `evmLongSeconds` to 12 h so a normal lock passes.
- Before locking ROOT, refuse when the IceRoot tip is older than 60 s or the last 450 blocks averaged
  more than 10 s (block timestamps from the node API).
- Keep watching after the lock: when the token lock's time left falls under the ROOT lock's
  remaining blocks x 8 s + 1 h, log an alert (the resolver cannot refund early, but its operator
  can react, for example by pausing new BUY quotes).

## C2-2 High — after the secret is out, one IceRoot relay that fails stops the claim

**On r3: (A) fixed, (B) still present.** The bot's claims and refunds now use `readLockAny` / `statusAny` (any relay that answers), and a BUY learns the secret from any relay whose secret opens the lock. The client's `advanceBuy` still reads `m.iceLock` / `m.iceStatus` (agreement), and its resend is still inside `if (l?.state === "open" && tip)`: one relay down after the first send still stops every resend. Fix (B) the same way as the bot: `readLockAny` / `statusAny` for the resend, agreement only before the first reveal.

**Where.** `src/resolver/bot.mjs` `handleSell` (after `revealedSecret`: `const tip = await
iceStatus()`, used only for a "late claim" log line, before the claim is signed); `src/client/swap.mjs`
`advanceBuy` (the resend lives inside `if (l?.state === "open" && tip)`, and both come from
`readLockAgreed` / `statusAgreed` over every relay).

**What.** Round 1 (H-3) made every IceRoot read go through every relay and require agreement. That
is right for decisions that put money at risk (lock, reveal). It is wrong once the secret is public:
the secret proves itself (sha256 against the hash lock), and a claim needs one relay that admits it.
Any one relay that is stale (tip older than 600 s), more than 30 blocks behind the others, down, or
briefly disagreeing about the lock (one has the claim in a block, the other not yet) throws, and the
claim path stops.

**Steps (A, SELL, resolver loses).**
1. The user locks ROOT for just over 2 250 blocks; the resolver locks the tokens for 3 h.
2. The user claims the tokens with 50 min left. From that moment one of the resolver's two relays
   reports a stale tip (partitioned, stuck, or made unreachable: its address is a public endpoint).
3. Every tick: the secret is read and saved, then `iceStatus()` throws "unusable status (its tip is
   stale)"; no claim is ever signed.
4. The ROOT lock expires, the user refunds it. The user has the tokens and the ROOT.

**Steps (B, BUY, user loses).**
1. The user's claim goes to its two relays: one refuses it (pool full), the other accepts it and
   loses it, then goes down.
2. Every later `advance` reads the lock through both relays, fails on the dead one, and says "Not
   claiming yet"; the claim is never sent again, although the first relay admits claims again.
3. The ROOT lock expires; the resolver refunds it. Whoever saw the secret (both relays received it)
   calls `claim` on the user's token lock, which pays the resolver.

**Impact.** Full loss of one side, triggered by a fault of one relay at the wrong time: an outage, a
resync, or a relay pushed off line on purpose by the counterparty. In (A) the relay must stay out
for the rest of W1 (2.9 h in the PoC); in (B) for the 150 blocks of W6.

**PoC.** `poc-one-relay-fault-blocks-claim.test.mjs` (A: the real bot; B: the real client with an
IceRoot signer).

**Fix.** Split "decide" from "finish":
- To learn a secret, one source is enough: the escrow's `secretOf`, or any relay whose lock shows a
  secret with `sha256(secret) == hashLock`.
- To finish, send the claim to every relay that answers and ignore the ones that fail; resend every
  60 s until a relay shows the lock claimed; confirm "done" by agreement as now.
- Remove the `iceStatus()` call from the resolver's claim path (log the lateness from the lock read
  or not at all).
- Keep agreement for every lock and every first reveal, as round 1 set it.

## C2-3 High — SELL: the Ethereum claim is never repriced or rebroadcast

**On r3: still present.** r3 removed the simulation (R-7) and saves the secret as out before the wallet prompt (R-11); the resend is unchanged. In the PoC the five resends are refused ("Replacement transaction underpriced") and the client now reports "The claim was not sent" each time; the first claim stays stuck until after the expiry and reverts.

**Where.** `src/client/swap.mjs` `advanceSell` (claim with `act.evm.wallet.writeContract(call)`;
resend after `CLAIM_RESEND_SECONDS` = 120 by clearing `rec.claimTx` and calling `writeContract`
again).

**What.** Once the claim is broadcast, its calldata carries the secret. The client does nothing that
makes the claim land:
- the fee is the wallet's default (viem: 1.2 x the latest base fee + 1 gwei tip in the PoC: 1.28
  gwei), and two full blocks raise the base fee by more than 20 %;
- a "resend" is a new transaction: with a node that does not count pending transactions it is the
  same nonce with the same default tip, refused as an underpriced replacement (the tip must rise by
  10 %); with a node that does, it is the next nonce, queued behind the stuck claim. After the
  refusal `rec.claimTx` is null and the client no longer tracks the first claim;
- everything goes through the one wallet RPC. `act.evm.checkPub` (a second node) is only read.

**Steps (a, fee rise).** The claim is broadcast at 1.28 gwei; the base fee moves to 40 gwei and stays
there. The resolver reads the secret in the mempool and claims the ROOT on IceRoot (final in
minutes). Five resends are refused ("Replacement transaction underpriced"). At expiry the resolver
refunds its tokens with a fee that fits; when fees fall the user's claim is mined and reverts.

**Steps (b, swallowing RPC).** The wallet's RPC answers each `eth_sendRawTransaction` with the hash
and forwards nothing (a compromised or eclipsed provider; the mainnet web config defaults to a
public RPC for reads). Seven claims, all to it. Its operator has the secret; the resolver claims the
ROOT and refunds the tokens at expiry.

**Impact.** The user loses the ROOT and gets no tokens. (a) needs a sustained fee rise over the
remaining window (45 min at the minimum, about 3 h in a normal swap) and a resolver that watches
the mempool; (b) needs only a misbehaving RPC on the user's side. In the web app a browser wallet
signs, and may offer "speed up", but the app's own "claim again" makes a new transaction, not a
replacement.

**PoC.** `poc-sell-evm-claim-never-lands.test.mjs`.

**Fix.**
- Resend as a replacement: the same nonce as the first claim, tip and `maxFeePerGas` each +25 % every
  60 s, `maxFeePerGas` at least 2 x the current base fee, capped by a share of the swap's value the
  user accepts upfront. Keep `rec.claimTx` history (all hashes), never drop the first one.
- Broadcast the signed claim through every endpoint available: the wallet, the app's `readPub`, and
  any configured extra RPCs.
- `claim` pays the recipient whoever submits it: offer a fallback claim from any funded key (or a
  second account), and in Node sign locally and broadcast to several RPCs.
- Raise `revealMarginSeconds` to 60 min once claims are repriced (it buys nothing while they are not).

## C2-4 Medium — Ethereum locks are trusted after 3 or 12 confirmations, not finality

**On r3: still present.**

**Where.** `src/client/swap.mjs` `advanceSell` (`confirmationsOf`, `minConfirmations` default 3);
`src/resolver/bot.mjs` `handleBuy` (`config.evm.minConfirmations ?? 12`); `src/evm.mjs` `confirmationsOf`,
`revealedSecret` (reads at the head).

**What.** The other side of each swap acts on IceRoot, which is final in minutes. An Ethereum reorg
that reaches the lock's block removes the lock but not the IceRoot action. The party whose lock was
orphaned mines a different transaction at the same nonce in the new branch, so its lock never
comes back.

**Steps (a, SELL).** Lock in block 9, user claims in block 12 (3 confirmations), the resolver reads
the secret and claims the ROOT. A 4-block reorg; the resolver's nonce is taken by a self-transfer.
The token lock no longer exists; the client still says "claimed".
**Steps (b, BUY).** The user's lock gets 12 confirmations; the resolver locks ROOT. A reorg reaches
the lock block; the user replaces its lock transaction and claims the ROOT. The bot marks the swap
done ("already undefined") and never looks again.

**Impact.** One side's full amount. Needs a reorg of minConfirmations + 1 blocks (SELL: 4 with the
client default and the Sepolia config, 13 with the mainnet config) or 12 (BUY). That is rare on
Ethereum mainnet while finality works (a 7-block reorg happened on the beacon chain in May 2022), more
likely on test networks and on other EVM chains a deployment may add.

**PoC.** `poc-evm-reorg-after-reveal.test.mjs`.

**Fix.** Act only once the lock's block is at or below the `finalized` block
(`eth_getBlockByNumber("finalized")`), with a 64-confirmation fallback where the tag is missing, on
both sides: before the user's reveal (SELL) and before the resolver locks ROOT (BUY). Both fit in the
current windows (the resolver's 3 h token lock; the user's token lock with the 12 h recommended in
C2-1). After a claim, re-read the lock at `finalized` before showing "done".

## C2-5 Medium — BUY: the user reveals with 150 IceRoot blocks (20 min) left

**On r3: still present**, and C2-8 makes a full pool worse.

**Where.** `DEFAULT_TIMING.finalityMarginBlocks` = 150, `userChecksResolverIceLock`; the IceRoot claim
is signed once per send with the relay's fee schedule (bounded by `ice.maxFee`).

**What.** On a SELL the resolver keeps 2 h after the reveal; on a BUY the user keeps 20 min. An
honest user who comes back late (a closed tab) is allowed to reveal with 151 blocks left. If the
claim is not included in those blocks (full pool, forgers leaving it out, admission refusals), the
lock expires with the secret already sent.

**Steps.** Reveal with 151 blocks left; every relay refuses the claim for admission ("pool full");
the client resends every 120 s as designed (20 submissions in the PoC). The lock expires; the
resolver refunds; anyone who saw the secret claims the user's token lock to the resolver.

**Impact.** The user loses the tokens and receives no ROOT. Needs 20 min of non-inclusion.

**PoC.** `poc-buy-claim-margin.test.mjs`.

**Fix.** `finalityMarginBlocks` = 450 (1 h). Resend under C2-2's rules, and raise the claim's fee on
each resend (within `ice.maxFee`) when the network has dynamic fees.

## C2-6 Low — SELL: the resolver's clock ahead eats the safety window

**On r3: still present** (`evmNow`, `resolverChecksUserIceLock` unchanged).

**Where.** `src/evm.mjs` `evmNow` (max of the pending block's time and the machine clock);
`src/protocol.mjs` `resolverChecksUserIceLock` (returns `evmExpiry: nowSeconds + evmShortSeconds`, but
checks the ROOT lock against a fixed 3 h + 2 h).

**What.** A clock ahead by Δ (wrong NTP, a spoofed NTP answer, a VM resumed with a stale offset), or
an RPC whose pending block is dated ahead, makes the token lock run 3 h + Δ of chain time, and the
check does not notice. Round 1 accepted this as "the safe direction": it is safe for the user and
unsafe for the resolver.

**Steps.** Clock 2 h ahead: the token lock runs 5 h; the user claims one second before expiry; the
ROOT lock has 0 or 1 block left.

**Impact.** The resolver loses the ROOT side when Δ approaches 2 h; smaller skews shrink W1 one for
one.

**PoC.** `poc-resolver-clock-ahead.test.mjs`.

**Fix.** Expiry = latest block time + 3 h. Refuse to lock when the machine clock and the latest block
differ by more than 60 s. Check the ROOT lock against the expiry actually used:
`(expiryHeight − tip) · blockSeconds ≥ (evmExpiry − chainNow) + safetySeconds`.

## C2-7 Low — IceRoot refunds are sent once

**On r3: still present** (the bot's BUY refund still sets `done` on `e.refundTx`; `refundStep` unchanged).

**Where.** `src/resolver/bot.mjs` `handleBuy` (`e.refundTx` set before the submit; the loop sets
`done` when `e.refundTx` is set); `src/client/swap.mjs` `refundStep` (once `rec.refundTx` is set it
only says "Refund sent").

**What.** A refund refused (pool full) or dropped is never sent again, and the bot stops looking.

**Impact.** No one else can take the funds (only the sender can refund), but they stay locked until
someone notices, and the user keeps seeing "Waiting for IceRoot to include it".

**PoC.** `poc-refund-not-resent.test.mjs`.

**Fix.** Resend every 60 s until the lock reads `refunded`; mark done only then.

## C2-8 Medium (new in r3) — BUY: 60 sends end the user's claim for good

**Where.** `src/client/swap.mjs` `iceClaim`: `if ((rec.claimSends = (rec.claimSends ?? 0) + 1) > 60)
return say(...)`; a refused send sets `rec.claimTx = null`, so `advanceBuy` skips the
`CLAIM_RESEND_SECONDS` wait and sends again on the next call. `web/app.mjs` calls `advance` every
10 s. The bot has the same shape for its SELL claim (`maxClaimSends` 60, one per 60 s).

**What.** The cap counts attempts, not time, never resets, and is reached fastest exactly when the
network refuses claims. The first refused send already handed the secret to the relays
(`e.secretSent`, R-11). After 60 sends the client answers "The claim was sent many times without
landing … then claim again" on every call and sends nothing, whatever the user does.

**Steps.** Reveal right after the ROOT lock is final (about 1 300 blocks, 3 h left). The IceRoot pool
is full for 10 minutes: 60 sends, 120 submissions, all refused. The pool clears with 1 267 blocks
(2.8 h) left; the client never sends again. The lock expires, the resolver refunds, the secret
claims the user's token lock to the resolver.

**Impact.** The user loses the tokens and gets no ROOT, after a 10-minute congestion episode, with
hours left. On the resolver's side, an hour of refusals ends its SELL claim while W1 is at least 2 h.

**PoC.** `poc-buy-claim-send-cap.test.mjs`.

**Fix.** Bound resends by the lock, not by a count: resend while the chain can still accept the
claim (height below the expiry), at most once per 30 s whether the last send was accepted or
refused, with a fee step on each refusal (within `ice.maxFee`). If a cap is wanted against a broken
relay, cap per relay and per minute, and reset it on the user's "claim again". The same for the bot.

## Other r3 changes checked

- **The resolver's lock with a recorded nonce (R-3).** A lock stuck in the mempool is no longer sent
  twice. Its expiry is absolute (fixed at the check), so a late inclusion shortens the user's claim
  time, never the resolver's W1; if it lands with less than 45 min left the user does not reveal and
  both refund. No new exposure; the stuck lock is not repriced either (liveness only).
- **A seller lock made after the quote window is not funded (R-4).** Counted in IceRoot blocks from
  the quote height: slow blocks make the window longer in time, never shorter; a congested pool that
  delays an honest seller's lock past about 68 blocks leaves its ROOT locked until its 8 h refund
  (liveness, no loss).
- **No claim simulation (R-7).** The local checks cover what the contract checks (open, hash, time
  left), and the claim is sent with a fixed 200 000 gas. A claim can still revert for a reason the
  local checks do not see (a token that refuses the transfer to the user, a lock reorged away
  between the read and the inclusion, C2-4); the secret is then public, as before the simulation
  was added. `claimTo` exists for the blocked-token case; the client does not use it.
- **`readLockAny` prefers a relay that shows the lock open.** A lagging or hostile relay can only
  cause an extra claim or refund attempt, which the chain refuses; a secret from a relay is checked
  against the hash lock before use. No new exposure.

## I-1 Info — `keySigner` throws (fixed in r3, R-12)

`src/client/swap.mjs` `keySigner` reads `cfg.ice.minRelays`, and `cfg` is not in scope there: every
call throws `ReferenceError: cfg is not defined` (also in `web/app.mjs`, whose `cfg` is module
scoped, and in `scripts/e2e.mjs`). It fails before any lock, so no funds are at risk, but the
in-app key and the end-to-end run do not work in this copy. Pass `minRelays` in as an argument. The
PoCs use `_lib.mjs` `userSigner`, which does what `keySigner` is meant to do.

---

## What held up

- **No overlap at the contract boundary.** `claim` needs `block.timestamp < expiry`, `refund` needs
  `>=`: at no second can both succeed. Ethereum timestamps come from the slot; a proposer cannot move
  them to open a window.
- **Copying the secret from the mempool redirects nothing.** `claim` pays the recipient whoever sends
  it; `claimTo` / `refundTo` are party-only. A front-runner can only complete the victim's claim. A
  replacement of the user's claim by a hostile mempool view cannot change where funds go (only the
  user's key signs); the risk is non-inclusion (C2-3).
- **The user's reveal margin is not fooled by a slow or wrong local clock.** `evmNow` takes the later
  of the pending block and the clock, so a clock behind cannot make the user reveal late.
- **SELL ROOT locks are never shorter than they look.** IceRoot blocks cannot come faster than slots
  (a tip above the slots since the epoch is refused), so the resolver's 2 h after the token expiry
  holds without clock skew and without a relay fault.
- **A finality stall alone cannot be used to refund over a pending claim.** An IceRoot refund needs
  the expiry height final; a claim only needs to be in a block below it. A finality stall delays
  both, and the client keeps resending while `expiryFinal` is false.
- **A lock final on one relay and reorged on another** is refused: lock state, heights and secret
  must agree across relays, and the finalized height used is the lowest.
- **The user's reveal on a SELL rests on chain state only.** r3 checks every condition of the claim
  from the lock (open, recipient, hash of the secret, time left, the wallet node's view agreeing)
  without handing the secret to an RPC for a simulation; a reverting claim remains possible only for
  causes outside the lock (see "Other r3 changes checked").
- **Expiries counted from the lowest relay tip**, and time left from the highest, both in the safe
  direction for the party that locks.
