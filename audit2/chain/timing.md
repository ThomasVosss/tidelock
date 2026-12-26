# Worst-case timing, default parameters

The defaults below are the same in r2 and r3 (`DEFAULT_TIMING` did not change); where r3 changed a
window, the row says so.

Defaults (`src/protocol.mjs` DEFAULT_TIMING): IceRoot slot 8 s, the user's ROOT lock 3 600 blocks,
the resolver's ROOT lock 1 350 blocks, the user's token lock 8 h, the resolver's token lock 3 h,
safety 2 h, reveal margin 45 min, IceRoot claim margin 150 blocks. Confirmations: client 3 (Sepolia
web config 3, mainnet web config 12), resolver 12.

Chain facts used below:

- IceRoot makes at most one block per 8 s slot (the status check refuses a tip above the slots since
  the epoch), so `b`, the real average block time, is **at least** 8 s and has no upper bound: a
  missed slot, a halted forger set or a network split makes it longer. `S` is a stall (no blocks).
- IceRoot finality on the devnet moves by rounds: the finalized height trailed the tip by 70 to 90
  blocks (10 to 12 min) in this run. A refund needs the expiry height final; a claim only needs to
  be in a block below the expiry height.
- Ethereum: 12 s slots, the timestamp is fixed by the slot (a proposer cannot move it), the base fee
  can rise 12.5 % per full block (20 % in two blocks), finality after 2 epochs (64 to 95 blocks,
  13 to 19 min). viem's default `maxFeePerGas` is 1.2 x the latest base fee plus the tip.
- The status check accepts an IceRoot tip up to `maxStaleSeconds` = 600 s old.

## The windows

`t_c` is the moment the second party checks the first lock and locks.

| # | Window | Who needs it | Formula | Default worst case | Breaks when | PoC |
|---|---|---|---|---|---|---|
| W1 | SELL: last moment the secret can appear on Ethereum (token-lock expiry) to the first moment the user can refund ROOT | resolver, to get its ROOT claim into a block | (expiryHeight − tip at t_c) · b − (3 h + Δclock) ≥ 2 250 · 8 − 10 800 − Δclock | **7 200 s − Δclock** (the user locks ROOT for exactly 2 250 blocks plus finality and claims in the last second). Typical honest swap: about 3 525 blocks left at t_c, 17 400 s | Δclock ≥ 2 h (C2-6); IceRoot leaves the claim out for 900 blocks; on r3 also 60 refused resends (1 h, C2-8). One relay stale/down for the window (C2-2 A) is fixed on r3 | poc-one-relay-fault-blocks-claim (A), poc-resolver-clock-ahead |
| W2 | SELL: the user's reveal to the token-lock expiry | user, to get its Ethereum claim into a block | ≥ revealMarginSeconds; resends stop at 60 s left | **2 700 s = 225 blocks** (typical: about 3 h, the client claims after 3 confirmations) | base fee above the first claim's maxFeePerGas for the rest of the window (a 20 % rise held), or a wallet RPC that swallows the claim: resends never replace or rebroadcast it (C2-3) | poc-sell-evm-claim-never-lands |
| W3 | SELL: depth of an Ethereum reorg that removes the resolver's lock after the user's claim | user | minConfirmations + 1 blocks | **4 blocks** (client default 3), 13 with the mainnet config; Ethereum finality is 64 to 95 | any reorg that deep, with the resolver replacing its lock transaction (C2-4 a) | poc-evm-reorg-after-reveal (a) |
| W4 | SELL: the claim's own distance from expiry | user | the client resends until 60 s left | a claim in the last 1 to 5 blocks can be pushed past expiry by a 1 to 5-block reorg | rare; covered by W2 if claims land early | — |
| W5 | BUY: the ROOT-lock expiry (wall time) to the user's token-lock expiry | resolver, to claim the tokens after the user's last-moment ROOT claim | tokenLeft(t_c) − (1 350 · b + S), with tokenLeft ≥ 1 350 · 8 + 7 200 = 18 000 s | **18 000 − 1 350 · b − S** s. At b = 8 s: S ≤ 7 200 s. With no stall: b ≤ 13.3 s. The user chooses tokenLeft, so 18 000 s is what an attacker gives | b > 13.3 s on average over 3 h (40 % of slots missed), or one stall of more than 2 h: the user refunds the tokens and then claims the ROOT (C2-1) | poc-buy-ice-slow-blocks, poc-ice-stall-outlives-lock (devnet) |
| W6 | BUY: the user's reveal on IceRoot to the ROOT-lock expiry height | user, to get its ROOT claim into a block | finalityMarginBlocks · b | **150 blocks = 1 200 s** at 8 s | claim not admitted or not included for 150 blocks (full pool, fixed fee, forgers leaving it out) (C2-5); one relay of the user's down after the first send: no resend at all (C2-2 B); on r3, 10 min of refused sends at the page's 10 s timer end the claims for good, whatever is left (C2-8) | poc-buy-claim-margin, poc-one-relay-fault-blocks-claim (B) |
| W7 | BUY: depth of an Ethereum reorg that removes the user's token lock after the resolver locked ROOT | resolver | minConfirmations blocks | **12 blocks** (Ethereum finality: 64 to 95) | a reorg that deep, the user replacing its lock transaction (C2-4 b) | poc-evm-reorg-after-reveal (b) |
| W8 | BUY: the time the user has to claim at all | user | 1 350 − finality lag − 150 blocks | about 1 125 blocks = 2.5 h | longer finality lag; a finality stall only delays (the resolver cannot refund either) | — |
| W9 | Both: an IceRoot stall the status check does not notice | both | maxStaleSeconds | **600 s** of no blocks still reads as a fresh tip | a resolver may lock ROOT into a chain that has been stalled for almost 10 min (feeds W5) | — |
| W10 | Contract boundary: claim and refund at the same second | both | claim `ts < expiry`, refund `ts ≥ expiry` | 0 s of overlap | holds; Ethereum timestamps are slot-fixed | — |

## The two clocks: where one side can refund while the other can still claim

- **SELL** (ROOT lock in blocks, token lock in seconds, ROOT lock longer): slow IceRoot only makes the
  ROOT lock longer, which helps the resolver. IceRoot cannot be faster than its slots. With the
  resolver's machine clock or RPC ahead by Δ, the token lock gets Δ more, all of it out of W1
  (C2-6). Without skew there is no chain behaviour that opens an overlap; the losses come from the
  claim not being sent or not being included (C2-2 A, C2-3).
- **BUY** (token lock in seconds, ROOT lock in blocks, token lock longer): the overlap opens as soon
  as `1 350 · b + S > tokenLeft(t_c) − (time the resolver needs to claim)`. At the minimum the
  resolver accepts, that is S > 2 h at full speed, or b > 13.3 s with no stall. In that overlap the
  user can refund the tokens (anyone can, at expiry) and still claim the ROOT. This is C2-1.

## Recommended parameters

| Parameter | Now | Recommended | Effect |
|---|---|---|---|
| BUY: token time the resolver requires | 1 350 · 8 + 2 h = 5 h | 1 350 · 8 · 1.5 + 2 h + 4 h stall allowance = **10.5 h** (new `iceSlowFactor` 1.5, `iceStallAllowanceSeconds` 14 400) | W5 keeps its full 2 h with b ≤ 12 s plus a 4 h stall, or with a 5.5 h stall at full speed; it breaks only past a 7.5 h stall at full speed (now: 2 h) |
| `evmLongSeconds` (the user's token lock) | 8 h | **12 h** | leaves 1.5 h for confirmations, finality and the resolver's lock after the 10.5 h check; a refund after a vanished resolver waits 12 h |
| BUY: IceRoot health before locking ROOT | tip ≤ 600 s old | tip ≤ **60 s** old, and the last 450 blocks took ≤ **10 s** each on average | the resolver does not lock into a chain that is already slow or stalled |
| `finalityMarginBlocks` (BUY reveal margin) | 150 (20 min) | **450 (1 h)** | W6 triples; W8 becomes about 825 blocks (1.8 h) |
| `revealMarginSeconds` (SELL reveal margin) | 45 min | **60 min**, with fee escalation (below) | W2 covers a long fee spike when the claim is repriced |
| Ethereum depth before acting | 3 (client) / 12 (resolver) confirmations | the lock's block at or below the **`finalized`** block (fallback 64 confirmations on chains without the tag) | W3, W7 become a finality failure; adds about 13 to 19 min to a swap, inside the 3 h and 12 h locks |
| Ethereum claim resend | new transaction, default fees, same RPC | the **same nonce**, tip and maxFeePerGas each +25 % every 60 s (at least 2 x the current base fee), broadcast through the wallet and every configured RPC; a fallback claim from any funded key (claim pays the recipient whoever sends it) | W2 survives fee spikes and a swallowing RPC |
| IceRoot claim after the secret is out | r2: needs every relay to agree; r3: fixed for the bot, not for the client's BUY resend; r3 adds a 60-send cap | send to **every relay that answers**, every **30 s** whether the last send was accepted or refused, **no count cap**, until the height reaches the expiry or one relay shows the lock claimed in a final block; learn a secret from **any one** relay (it proves itself with sha256) | C2-2 and C2-8 closed; agreement stays required before a lock or a reveal |
| SELL token-lock expiry | evmNow() + 3 h (max of clock and pending block) | **latest block time** + 3 h; refuse to lock if the clock and the latest block differ by more than **60 s**; require (expiryHeight − tip) · 8 ≥ (expiry − chain time) + safety | C2-6 closed |
| Refunds | sent once | resent every 60 s until the lock reads refunded | C2-7 closed |
