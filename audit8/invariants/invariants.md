# Protocol invariants (derived from README.md and docs/*.md only, before reading code)

Notation: U = user, R = resolver, H = SHA-256 hash lock, s = secret (32 bytes), "lock A" = the lock made
first (by the party that made the secret: always U), "lock B" = the lock made second (by R).
Sell = U sells ROOT (lock A on IceRoot, lock B ETH/USDC on Ethereum). Buy = U buys ROOT
(lock A ETH/USDC on Ethereum, lock B ROOT on IceRoot).

## S. Safety (an honest party never loses value)

- S1 Escrow conservation: the escrow's balance of each asset equals the sum of open locks plus
  unwithdrawn native credits. No sequence of calls pays a lock twice, or to anyone but its recipient
  (claim, claimTo by the recipient) or its sender (refund, refundTo by the sender).
- S2 A claim requires sha256(s) == H, s is 32 bytes, and happens strictly before expiry; a refund
  happens only at/after expiry. A lock with H = sha256(0^32) is refused.
- S3 Every lock is made by its owner; nobody else moves it (no owner/admin/pause/fee).
- S4 Atomicity: if R claims lock A, U can claim lock B (the secret is public and lock B still has
  time). If U claims lock B, R can claim lock A before A's expiry.
- S5 One user lock backs at most one resolver lock (no double funding: concurrency, restarts,
  rollbacks, duplicated takes, duplicate hash locks).
- S6 R never funds a lock B unless lock A is: open, final/confirmed (Ethereum: one block past
  minConfirmations), for R, from the request's address, exact amount/token/asset, exact H, and
  with expiry leaving R its safety window.
- S7 U never reveals s unless lock B is: open, for U, from R, quoted token and amount, confirmed
  (one block past depth), and with >= 60 min left (Ethereum) / >= 450 blocks (IceRoot), on every
  configured IceRoot relay (agreeing) and on mainnet a second, separate EVM view. The claim is never
  simulated through a node.
- S8 Quote binding: what U locks and what R locks are exactly the signed quote's terms; the quote
  answers U's request (same side, amount, addresses, H, network), is signed by R's EVM key, comes
  from the board key bound in R's registry entry, is within validity. A quote/registry entry cannot
  be replayed in another context, market, chain, network or attributed to another resolver.
- S9 Board messages are hints: a false or missing message can at worst delay, never redirect funds.
  A lock id named on the board is accepted only with the swap's H, from R, for U.
- S10 Unit correctness: ROOT base units, wei, USDC 6 decimals, IceRoot blocks vs seconds are never
  confused; amount parsing refuses malformed input.
- S11 Fee ceiling: nothing is signed on IceRoot with a fee above ice.maxFee (default 5 ROOT).
- S12 A resolver's quote is never worse than 1 % (maxQuoteDeviationBps) from its own announced price,
  and never worse than a user's own limit if the request carries one.
- S13 The resolver does not fund at a price that moved more than repriceToleranceBps (3 %) since
  the quote; the price comes from several HTTP sources with freshness, agreement and jump bounds.
- S14 Backups/restores are untrusted: they cannot redirect claims/refunds or start a new lock.

## T. Timing / ordering

- T1 expiry(A) > expiry(B) + safety window (2 h) on the same clock, accounting for cross-chain
  clock types.
- T2 Buy: the token lock (12 h) outlasts the ROOT lock (1 350 blocks) even with IceRoot 1.5x slower
  than its slots and stalled 4 h (blockRateFactor, stallSeconds).
- T3 Sell: U's ROOT lock 3 600 blocks; R's token lock 3 h; R locks only if lock A expires late
  enough to leave its window.
- T4 No ROOT lock while IceRoot finality is unknown or > 150 blocks behind.
- T5 A tip older than the staleness limit (2 min) is refused; tip age is added to margins.
- T6 Expiry of U's lock is counted from the lowest tip across relays; a tip above slots since the
  network epoch is refused.
- T7 A quote is honoured until 2 min after its validity and reserves inventory exactly that long;
  a lock made later (or signed before the quote could be taken) is not funded.

## L. Liveness (honest party always ends with its funds or the counter-asset)

- L1 If anything stops halfway, each lock returns to its owner after expiry (refund always
  available; never blocked by a later sanctions listing, a missing board message, one lying relay).
- L2 Once s left U's device, U's claim is resent until it lands (Ethereum: repriced +25 %).
- L3 R claims lock A as soon as s is public (from any relay that answers) and before expiry(A).
- L4 R refunds its own expired locks; refunds resent until they land.
- L5 Done/refunded terminal states are only taken from every relay's agreed read at final height /
  past confirmation depth.

## E. Economic / anti-spam

- E1 Untaken quotes hold at most maxUntakenShare (half) of inventory.
- E2 A quote needs proof of funds (U holds what it would lock), at most two open quotes per paying
  address, a small proof of work per request, and a global maxQuotesPerMinute.
- E3 Hash lock and inventory reserved before any network call; released if no quote; one lock id
  backs one swap.
- E4 A take naming a never-appearing or non-matching lock releases inventory once the quote can no
  longer be honoured.
- E5 Minimum order (example 250 ROOT) keeps IceRoot fees small vs order.
- E6 Known open: anyone with real funds can keep quotes busy a few minutes at a time.
- E7 Per-lock cap (per deployment) on the escrow; not a total exposure cap.

## B. Board / relay

- B1 Relay limits per client address (connections, events, REQ), total event budget, charged only
  for valid events; X-Forwarded-For only the proxy's own entry.
- B2 Malformed announcements are ignored; handlers never crash the process; registry entries at
  most 60 s in the future.
- B3 Signed message types are domain-separated (no cross-type replay).

## X. Screening

- X1 Escrow lock reverts if sender or recipient is listed (Screened) or oracle cannot answer.
- X2 Plain claim/refund never blocked by listing; claimTo/refundTo screen their payee and refuse
  burn payees.
- X3 Resolvers screen the user's address before quoting (fail closed); app screens resolver
  addresses before taking; buy-side IceRoot receiving address is screened against iceListFile.

## Doc inconsistencies noticed while extracting the rules

- README "Default timing" says U reveals with at least 45 min left and the token lock on a buy is
  8 h; the Security review section and AUDIT.md (C-1, C-5) say 60 min and 12 h.
