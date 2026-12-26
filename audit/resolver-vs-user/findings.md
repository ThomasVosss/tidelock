# Tidelock: malicious resolver vs. honest user

Scope: what a resolver (market maker) can do to an honest user of the client in `src/client/swap.mjs`
and the web app, with the user always locking first and holding the secret. The PoCs run against the
code as it is: `node --test audit/resolver-vs-user/<file>`, or all of them with
`node --test audit/resolver-vs-user/*.test.mjs`. A PoC that **passes** shows the problem: its
assertions state the bad behaviour (wrong state shown, refund not sent, secret sent). Each will fail
once the bug is fixed; invert the marked assertions to turn it into a regression test.

Shared fixtures are in `helpers.mjs`: in-process Hardhat EVM with the real `SwapEscrow` and a
6-decimal `MockToken`, fake IceRoot relays with the `IceRootApi` interface, a fake board pool, and
swap records shaped like the ones `requestQuotes` returns.

| # | Severity | Title | PoC |
|---|---|---|---|
| 1 | High | The resolver's LOCKED lock id is pinned without checking it belongs to the swap: false "claimed", refund never offered | `poc-locked-lockid-pinned.test.mjs` |
| 2 | High | BUY reports "Done" when the resolver claims the user's tokens, not when the user's ROOT claim lands; the dropped ROOT claim is never sent again | `poc-buy-done-before-root-claim.test.mjs` |
| 3 | High | The multi-relay check covers only the lock terms: tip, finality, lock state and claim submission come from `relays[0]` | `poc-single-relay-claim-gate.test.mjs` |
| 4 | Low | A malformed ANNOUNCE (`markets: [null]`) crashes any Node process running `createMarket` | `poc-announce-crash.test.mjs` |
| 5 | Low | Firm quotes have no bound against the resolver's own announced price or a user limit | `poc-quote-price-unbounded.test.mjs` |
| 6 | Info | Smaller observations (no PoC) | — |

---

## 1. High: LOCKED lock id pinned without validation

**Location.** `src/client/swap.mjs`:
- `findResolverLock` (line 174): returns the `lockId` of the first LOCKED message from the quote's
  board key (line 178) without reading the lock. In the SELL fallback it takes the first `Locked`
  event with a matching hash lock (line 184), so an earlier wrong lock wins over a later good one.
- `advance`: `if (!rec.resolverLock) rec.resolverLock = await findResolverLock(...)` (lines 219, 276).
  Once set, it is never re-evaluated.
- SELL: `if (l?.state === 2)` (line 222) treats *any* claimed lock as "you claimed the tokens"; a
  failed check returns at line 266 before `refundStep`.
- BUY: `if (l?.state === "claimed")` (line 285) sets `rec.claimed = true`; a failed check returns at
  line 299 before the refund branch.

**Attack.**
1. The user takes the quote and locks (ROOT for a SELL, tokens for a BUY).
2. The resolver publishes LOCKED for the request, signed with its own board key (so `readLocked`
   accepts it), naming a lock that has nothing to do with the swap:
   - BUY: any already-claimed IceRoot hash lock (public, free). The app goes to `claimed`, "You
     claimed the ROOT", `rec.claimed = true`, so `secretStillPrivate()` is false and the web app hides
     "Download backup". The user never claimed and the secret is still private.
   - SELL: any open lock in the escrow that fails the user's checks, for example a 1-unit lock from the
     resolver to a third party with a 7-day expiry. The resolver never has to refund it. The app stays on
     "Checking the resolver's lock: the token lock is not for you".
   - Variants: an already-claimed EVM lock (SELL: false "You claimed the tokens", the receipt's EVM
     leg then shows a stranger's lock), or an open IceRoot lock that fails a check (BUY: stuck).
3. In every variant `advance` returns before its refund step, permanently. Once the user's own lock has
   expired (and, for IceRoot, is final), the app never reaches `refund_due`, never shows the Refund or
   Take back button, and never sends a refund. Even a later genuine lock from the resolver is ignored.

**Impact.** It costs the resolver nothing and works with honest chains and relays. The user's funds
stay locked until the user notices, works out the refund by hand (the web app gives no instructions,
because `refundBody` only renders in the refund states), and sends it from another tool. With the
in-browser test key there is no other tool. It also shows a false status, a false "secret is public",
and a receipt whose EVM leg belongs to someone else.

**PoC.** `poc-locked-lockid-pinned.test.mjs`. BUY: after 9 h the user's lock is refundable on chain
(simulated refund succeeds), but `advance` with a wallet still says `claimed` and sends nothing.
SELL: the user's ROOT lock has expired and `expiryFinal` is true, but `advance` with a signer stays in
`resolver_locked` and makes no refund call.

**Fix.**
- Treat a LOCKED lock id as a hint only. Read the lock and accept it as `rec.resolverLock` only if its
  hash lock equals `order.hashLock`, its recipient is the user and its sender is the resolver. Otherwise
  ignore it and keep searching, including the next LOCKED message and the chain fallback. Do the same in
  the chain fallback: skip candidates that fail the static checks (amount, token).
- Count "claimed" only for a lock that passes those identity checks. For the EVM side also require
  `secretOf(lockId)` to equal the user's secret.
- Restructure `advance` so the user's own refund is checked first on every call, whatever the
  counterparty lock looks like: once the user's lock is refundable and the secret has never left the
  device, go to `refund_due`.

---

## 2. High: BUY "Done" is inferred from the resolver's claim; the ROOT claim is abandoned

**Location.** `src/client/swap.mjs`, `advance`, BUY branch line 274:
`if (mine?.state === 2) return say(rec, "completed", "Done: you received the ROOT ...")`, run before
anything looks at the user's ROOT claim. `completed` is terminal (early return at the top of
`advance`), so the re-send logic for the claim ("Not in a block after two minutes: the pool may have
dropped it") never runs again. The SELL branch has the same pattern at line 217
(`mine?.state === "claimed"` means the resolver took the ROOT, which says nothing about whether the
user's EVM claim was mined).

**Attack.**
1. The resolver makes a valid ROOT lock. The user's checks pass and the app sends the IceRoot claim. The
   secret is now public (mempool, or the relay it was sent to; see finding 3).
2. The resolver claims the user's token lock on Ethereum straight away.
3. The user's IceRoot claim does not land. The code already expects drops (pool eviction, a node
   restart, a relay that does not forward; see finding 3 for a deterministic version). The next
   `advance` sees the user's token lock claimed and reports "Done: you received the ROOT". It never
   sends the claim again.
4. The resolver's ROOT lock (about 3 h) expires and the resolver refunds it.

**Impact.** The user loses the full token amount and receives no ROOT, while the app shows "Done" and
a green status. `secretStillPrivate` is false, and the receipt button appears (the receipt itself says
"in progress", which contradicts the app).

**PoC.** `poc-buy-done-before-root-claim.test.mjs` (real escrow): the claim is broadcast once and
dropped, and the resolver claims the user's USDC with the leaked secret. `advance` reports
`completed` while every relay shows the ROOT lock open. After `claimSentAt` is aged past 120 s it does
not re-send. After the resolver's refund the app still says completed, and the user's USDC balance is
down by the quoted amount.

**Fix.** Decide completion from the user's own claim. BUY: `completed` only when the resolver's ROOT
lock is `claimed` with the user as recipient, read from every relay and final. SELL: only when the
user's EVM claim receipt is successful and confirmed. Until then, keep sending the claim (to every
relay) while `expiryHeight - tip > 0`, whatever state the user's own lock is in. Show "the resolver
has taken your tokens: your ROOT claim is not on chain yet" as an urgent state, not as Done.

---

## 3. High: only the lock terms are cross-checked; everything else trusts `relays[0]`

**Location.**
- `src/iceroot/api.mjs` `readLockAgreed` line 174: the key compares
  `lockId, kind, assetId, amount, sender, recipient, hashLock, expiryHeight`, but not `state`,
  `createdHeight` or `expiryFinal`, and it returns `reads[0]` (line 177).
- `src/client/swap.mjs` line 284: `const tip = await m.ice.status()`. The tip height used for the
  150-block margin and the finalized height used for "final" both come from `m.ice` = `relays[0]` only.
- Claim submission: `keySigner` submits through the single `ice` it is given; the web app passes
  `ice = new IceRootApi(cfg.ice.relays[0])` (`web/app.mjs` lines 69, 207, 437).
- SELL: line 216/217: the user's own ROOT lock state comes from `m.ice` alone, and `"claimed"` means
  "completed".
- `web/config/mainnet-ethereum.json` lists one relay, so `iceAll = [ice]` and the agreement check does
  nothing at all on mainnet.

**Attack** (resolver runs or controls the first configured relay. This is the very case
`readLockAgreed` is documented to stop: "one relay that lies cannot make the user reveal the secret").
1. Tip lie: the resolver's ROOT lock has 5 blocks left (or has already expired, but nobody has
   refunded it yet). All relays agree on its terms. Relay 0 reports a tip 1,250 blocks lower, the
   check passes, and the user signs a claim, which is submitted only to relay 0. Relay 0 keeps the
   secret and does not broadcast. The resolver claims the user's tokens and then refunds its ROOT after
   expiry.
2. Finality lie: the ROOT lock is not final on honest relays. Relay 0 reports a high finalized height
   or an early `createdHeight`, neither of which is compared, so the user claims a lock the resolver can
   then reorganize away.
3. State lie (BUY): relay 0 reports the lock as `claimed`. The app shows "You claimed the ROOT", hides
   the backup and, as in finding 1, never offers the refund.
4. State lie (SELL): relay 0 reports the user's own ROOT lock as `claimed`. The app shows "Done: you
   received the tokens" with no EVM lock in existence, and `completed` is terminal, so the app never
   refunds the ROOT.

**Impact.** Attacks 1 and 2 lose the user's full token amount. Attacks 3 and 4 show a false Done or
claimed state and leave the funds with no refund path in the app.

**PoC.** `poc-single-relay-claim-gate.test.mjs`: four tests, one per attack above. In the first, the
same lock checked against the honest tip gives "too little time", yet the secret ends up in
`evil.submitted` and in no honest relay's.

**Fix.** Read `status()` from every relay. Use the highest tip height and the lowest finalized height,
and refuse if any relay is unsynced or a relay's genesis or chain id differs. Add `state`,
`createdHeight` and `expiryFinal` to the agreement key, or take the most conservative value for each.
Submit claims and refunds to every relay. Ship at least two independent relays in every config, and
refuse to reveal the secret when only one is configured, unless the user has explicitly accepted it.

---

## 4. Low: a poisoned ANNOUNCE crashes the Node client

**Location.** `src/board/events.mjs` `readAnnounce`, line 69: `for (const m of b.markets)
{ if (!isEvmAddress(m.token) ...` throws on a `null` entry. `src/client/swap.mjs` line 33: the handler
is `async`, so the throw becomes a rejected promise. `RelayPool`'s `try { s.onEvent(b, url) }`
(`src/board/nostr.mjs` line 161) only catches synchronous throws.

**Attack.** Anyone (not only a listed resolver, since the throw comes before `verifyMessage`)
publishes an ANNOUNCE with the market tag and `markets: [null]`. Node 22 terminates on the unhandled
rejection. ANNOUNCE is an addressable event, so relays store it and replay it on every subscribe: a
Node-based user client dies at every start and cannot advance, claim or refund. The browser only logs
the error.

**PoC.** `poc-announce-crash.test.mjs`: `readAnnounce` rejects with a TypeError, and a child process
running `createMarket` exits non-zero before its timer fires.

**Fix.** Validate shapes before reading fields (`m && typeof m === "object"`, the same for
`m.sell`/`m.buy`, `typeof b.name === "string"`), wrap the whole of `readAnnounce`/`readQuote` in
try/catch returning null, and make `RelayPool` await the handler and catch rejections
(`Promise.resolve().then(() => s.onEvent(b, url)).catch(log)`).

---

## 5. Low: firm quotes are not bounded by the announced price or a user limit

**Location.** `src/protocol.mjs` `checkQuoteAgainst` only requires `tokenAmount > 0`;
`src/board/events.mjs` `readQuote`; `src/client/swap.mjs` `requestQuotes` sorts and returns whatever
passed.

**Attack.** The resolver announces the best indicative price, so the form's "You pay about" figure
comes from it, then quotes 3x on a BUY (or a fraction on a SELL). When it is the only quote it is
listed first as "best". The Node flow and `scripts/e2e.mjs` take `quotes[0]` without looking. In the web
app the firm amount is visible, but nothing flags that it is far from the estimate the user agreed to on
the previous screen.

**PoC.** `poc-quote-price-unbounded.test.mjs`: a 3x BUY quote passes `readQuote` with no problem.

**Fix.** Let the request carry a limit (`maxTokenAmount` for a BUY, `minTokenAmount` for a SELL) that
is computed from the estimate the user saw plus a slippage setting, and drop quotes outside it.
Separately, flag quotes that deviate from the same resolver's announced price by more than a few
percent.

---

## 6. Info

- `readAnnounce` does not bound `name` (its type or its length up to the 8 KiB content limit; only
  `makeAnnounce` truncates). It is rendered as text (no XSS), but a resolver can name itself something
  like `"Resolver · 0xabc…def · best"`, or use bidi control characters, to imitate another resolver's line
  in the quote list. Strip control and bidi characters, cap the length, and show trusted or unlisted
  status next to the address.
- `normalizeLock` defaults `assetId` to ROOT when `currency.metadata.asset_id` is missing. The
  user-side "not ROOT" check therefore depends on the node API always including the asset id for
  non-native assets. Require `symbol === "ROOT"` and an explicit asset id, or a positive native marker.
- `safeClaimUntilHeight`, which the node reports, is read but never used. If the node computes a
  finality-aware deadline, the user check should use the earlier of it and `expiryHeight - 150`.
- Free option: a resolver can quote the best SELL price and never lock, which locks the user's ROOT for
  8 h. Or it can lock only if the price has moved in its favour during its ~3 h window. This is inherent
  to HTLC swaps; it could be limited with a reputation score or by shortening `iceLongBlocks` when
  quoting.
- `tokFmt` truncates amounts to 4 decimals for 6-decimal tokens and 8 for ETH. The hidden part is at
  most 0.0001 USDC or 1e-8 ETH: negligible, noted for completeness.
- A huge `validUntil` (any safe integer) shows as "Invalid Date" in the lock instructions. Cosmetic.

## Attacks that held up

- **Quote fields differing from the request** (token, chain id, escrow, recipient, rootAmount, hash
  lock case or `0x`): `checkQuoteAgainst` compares each field strictly, and the order is built from the
  *request* (`orderOf`), so a quote can only choose `tokenAmount` and its own addresses. Those addresses
  must match the signed registry entry, and the quote signature must recover `resolverEvm`.
- **Replay from another user or market**: the quote signs `requestId`, which is the request's event
  id and therefore commits to the market, the addresses and the hash lock. TAKE and LOCKED are tied to
  the request and quote ids and to the right board key.
- **Lock in a different escrow, or a fake contract with look-alike events**: every read
  (`readEvmLock`, `lockBlock`, `getContractEvents`) uses the configured `m.market.escrow`, never an
  address taken from the board.
- **Short EVM expiry so the resolver refunds first (SELL)**: the user reveals only with at least
  45 min left, and the contract's `MIN_DURATION` is 30 min. Long expiries, or a resolver lock that
  outlasts the user's own lock, only add options for the user.
- **Fee-on-transfer or unlisted token**: the escrow accepts only the tokens fixed at deployment and
  checks the balance delta (`UnexpectedTokenAmount`). The user also checks `token` and `amount >=
  quoted`.
- **Sanctioned sender so the claim reverts after the reveal**: screening runs only in `lock`. `claim`
  never screens, and native ETH that the recipient rejects is credited, not reverted.
- **Simulation passes but the real claim fails**: nothing the resolver controls can make an open,
  unexpired lock's `claim` revert within the 45 min margin (`refund` needs expiry, and a claim by anyone
  pays the recipient). With `checkPub`, the lock must also match on the wallet's node.
- **Shallow EVM reorg**: `minConfirmations` defaults to 3 and is 12 in the mainnet config, and the claim
  depends on the lock, so reorging out the lock also reorgs out the claim. That leaves the attack to
  a consensus-level adversary only.
- **Wrong asset, recipient, sender, amount units or hash on the resolver's ROOT lock (BUY)**: compared
  exactly (BigInt amount, string address, lower-cased hash), with honest relays (but see finding 3 for
  the fields that are *not* compared, and Info for `assetId`).
- **HTML/script injection**: `web/app.mjs` builds the DOM with `createElement`, `setAttribute` and
  text nodes only, with no `innerHTML`. `receiptHtml` and `provenanceHtml` escape every field, link
  `href`s come from config templates with escaped ids, and the PDF writer escapes `\ ( )` and drops
  non-printable characters (`escPdf(toAnsi(...))`).
- **Forged COMPLETED receipt**: `buildReceipt` needs both legs `claimed`, and the user-side leg can
  only be claimed with the secret. Findings 1 and 2 make the *app* show a false status; the receipt
  then says "in progress".
- **Malformed numeric fields in quotes**: `isUint` and `Number.isSafeInteger` guard every `BigInt`
  conversion in `readQuote`. `readQuote` cannot throw on hostile content (unlike `readAnnounce`,
  finding 4).
