# Invariant round on r10: findings

Method: the protocol's invariants were written first from `README.md` and `docs/*.md` only
(`invariants.md`), then each one was attacked with property-based tests, a seeded fuzzer of random
adversarial interleavings against the real resolver, and targeted proofs of concept against the real
client (`src/client/swap.mjs`), resolver (`src/resolver/bot.mjs` through `test/helpers`), protocol
checks, board, relay and escrow. Everything runs in process (in-process Hardhat, the harness's
scriptable IceRoot node, a board relay on port 0, local HTTP price feeds on port 0). Nothing under
`src/`, `contracts/`, `web/`, `test/` or `scripts/` of this tree was changed.

As in the earlier rounds, each `poc-*.test.mjs` asserts that the attack **succeeds**: it passes on
r10 and fails, at the step that showed the problem, once its patch is applied. `fuzz-*` files hold the
properties; `fuzz-resolver-interleavings` asserts that invariant C is violated on r10.

```sh
node --test audit8/invariants/*.test.mjs          # from the repository root (about 3 minutes)
FUZZ_SEED=1 FUZZ_RUNS=50000 node --test audit8/invariants/fuzz-protocol.test.mjs
FUZZ_SEED=11 FUZZ_RUNS=5 FUZZ_STEPS=40 node --test audit8/invariants/fuzz-resolver-interleavings.test.mjs
```

Patches are unified diffs against r10 in `patches/`. Each applies on its own and all seven apply in
order (`patch -p1`). Verified on scratch copies: `npm test` passes (76 of 76) with each patch alone
(01, 02, 03, 04, 05, 06, 07) and with all seven together; with all seven applied every PoC below fails
at the asserted step, the controls pass, and invariant C of the fuzzer holds.

## Summary

| # | Severity | Real / theoretical | Finding | PoC | Patch |
|---|---|---|---|---|---|
| I-1 | High | real (needs a dishonest resolver and a wallet or relay error after broadcast) | A retry after an error that followed a broadcast sends a second first lock with the same secret; the other resolver claims it without locking anything | `poc-4-retry-double-lock-pending` | 04 |
| I-2 | High (availability) | real | A "seen" lock is not checked for its token (purchase) or asset (sale), and a purchase whose check fails is never released: dust locks freeze the resolver's whole ROOT book for days | `poc-1-buy-dust-other-token-freezes-root`, `fuzz-resolver-interleavings` (C) | 01 |
| I-3 | Medium | real, needs a deployment practice | Two resolver processes that share one IceRoot key fund the same sale lock twice | `poc-6-shared-ice-key-two-markets` | 07 |
| I-4 | Medium | real | Proof of funds and the per-payer cap trust an address the request only names: stranger's balances pass it, and anyone can use up a named victim's quotes | `poc-2-named-payer-proof-of-funds` | 02 (purchases; sales remain) |
| I-5 | Medium | real, needs a price feed that reads off or stops | Even-count "median" is the upper value; freshness ignores milliseconds, ISO dates and missing times | `poc-3-price-feed-bounds` | 03 |
| I-6 | Low | real, small | Board relay: filter value lists are unbounded, every published event pays for them | `poc-5-relay-filter-amplification` | 05 |
| I-7 | Info | defence in depth | The pure protocol checks pass on NaN, undefined or an object where a number belongs | `fuzz-protocol` (test 4) | 06 |
| T-1 | Low | theoretical | `IceRootApi.balance` takes the first balance whose symbol is "ROOT" | analysis | suggested |
| T-2 | Low | theoretical | A sale quoted while the IceRoot status could not be read has no late-lock bound | analysis | suggested |
| D-1 | Info | documentation | README timing table: 45 min and 8 h, the code and AUDIT.md: 60 min and 12 h | – | – |

## I-1 (High). A second first lock with the same secret after an error that followed a broadcast

**Invariant.** S5 and R-10: one secret never backs two first locks.

**Where.** `takeQuote` (`src/client/swap.mjs`) guards a retry with `findOwnLock`, which sees only a
lock that is already on chain (Locked events on Ethereum; `/account/locks` open locks on IceRoot). The
page (`web/app.mjs` `take()`) resets the swap on any error when nothing is recorded
(`!rec.userLock && !rec.userLockTx`), re-enables the button and keeps every quote on screen.

**Steps (PoC, purchase).** The wallet broadcasts the lock for resolver A, then reports an error (an
RPC answer that timed out after sending is enough). The page resets; the user presses Take on
resolver B's quote. The first lock is still in the mempool, `findOwnLock` returns nothing, and a
second lock with the same hash lock goes out. Both are mined: 2 x 1 ETH, one secret. B locks ROOT, the
user claims it on IceRoot (the secret is public), and A, which locked nothing, claims the user's
first lock with that secret. The same holds for a retry on A's own quote with a dishonest A (it claims
both), and for a sale with the key in the tab: `keySigner.lock` signs from the mempool nonce, so a lock
still pending at one relay (a submit that timed out at every relay) and the retry both land.

An honest A does not take the money: it reads the secret only from its own lock, which the user never
claims, so the first lock comes back to the user at its expiry. The loss needs A to be dishonest (the
resolver-against-user model of the earlier rounds), and the user to retry within the block or two the
first lock waits.

**Fix (patch 04).** Before a retry, `takeQuote` refuses while any transaction of the paying account is
pending (pending count above latest on every EVM view it has; `nextNonce > nonce + 1` on any IceRoot
relay, or no relay answering), and only then looks for the earlier lock. A dropped lock and the new one
then share one nonce, so at most one lands; a lock mined in the meantime is found and adopted. The
page needs a rebuild of `web/dist` (the release checks the build against the source).

## I-2 (High, availability). Dust locks in another token freeze the ROOT book; purchases are never released

**Invariants.** E1, E4: quotes nobody took hold at most `maxUntakenShare`; a take whose lock can never
pass frees its inventory once the quote can no longer be taken.

**Where.** `handleBuy` sets `lockSeen` from sender, recipient, hash lock and `amount >= tokenAmount`,
without the token; `handleSell` sets it without the asset or the expiry. `committed()` counts a seen
lock as taken (outside `maxUntakenShare`), and the per-payer count in `onRequest` ignores any taken
quote. `handleBuy`, unlike `handleSell` (F-10 of round two), has no release path when the check fails:
the reservation lasts while the user's lock is in state Open, and an expired lock stays Open until
somebody refunds it.

**Steps (PoC).** One attacker holds 6 120 USDC once (proof of funds reads a balance and locks
nothing). Four purchase requests of 24 000 ROOT each, each followed by a lock of 6.12e9 **wei** of ETH
(the quote's USDC amount read as wei), 7 days, for the resolver, with the request's hash lock, and a
TAKE. Each is "seen"; all four quotes are made (half the book would have stopped the third), 96 000 of
about 99 950 ROOT are reserved, an honest 5 000 ROOT purchase is refused, and three days later
everything is still reserved. Total locked by the attacker: 2.4e-8 ETH, refundable; cost: four lock
transactions. A lock in the right token that is too short is held the same way (second test). The
fuzzer finds the same violation by itself (seed 7: a short USDC purchase lock still reserved a day
later). On a sale a lock in a worthless IceRoot asset with the right amount is also "seen" and sits
outside `maxUntakenShare` until the 10-minute grace releases it.

**Fix (patch 01).** "Seen" only for a lock that passes every static term of the funding check (the
protocol check itself, with finality or confirmations set aside): asset or token, amount, parties, hash
lock and expiry. A purchase whose check fails for a reason other than confirmations is released after
`lockSeenGraceSeconds`, as a sale is. A take whose lock was not seen keeps counting against its
payer's `maxOpenQuotesPerPayer` until released.

## I-3 (Medium). One sale lock funded twice by two processes that share an IceRoot key

**Invariant.** S5 and C-1: one lock id backs one swap.

**Where.** A sale's ROOT lock carries recipient, amount, hash lock and expiry, nothing about the
market. `lockTaken`, `usedHashLocks` and the journal are per process. An operator who serves two
markets from one ROOT inventory (two escrows on one chain, for instance the old and the new deployment
during a cap increase, or two EVM chains) runs two processes with the same IceRoot seed.

**Steps (PoC).** Two resolvers, two escrows, two EVM keys, one IceRoot seed, state files in one
directory. A user sends one request per market with the same hash lock (each process sees it once),
makes one ROOT lock and names it in both TAKEs (or in none: `findUserLock` finds it on chain). Both
processes fund: the user claims 2 x 0.098 ETH with one secret; the resolvers' ROOT claims read
`accepted, lock_not_open`. The resolver pays twice for 1 000 ROOT.

**Fix (patch 07).** Before funding a sale, the lock id is claimed by an exclusive-create file in a
directory shared by every process of that IceRoot address (`ice.claimDir`, by default next to the
state file); a lock id claimed for another market's swap is refused. Processes on separate machines
must point `ice.claimDir` at shared storage or use separate IceRoot keys; the README should say never
to share an IceRoot key between resolvers otherwise. A protocol-level fix would bind the lock to the
market (for instance the request id in the lock's memo, once the node API returns it).

## I-4 (Medium). Proof of funds and the payer cap rest on an address the request only names

**Invariant.** E2 and R-6: free keys and made-up addresses get no quote; at most two open quotes per
paying address.

**Where.** `onRequest` reads the balance of `userIce` (sale) or `userEvm` (purchase) and counts open
quotes per that address; the request is signed by a free board key, never by the paying address.
AUDIT.md (third round) already rejected counting addresses that are only named, because "it would let
anyone use up a stranger's quotes"; the paying address is also only named.

**Steps (PoC).** With nothing anywhere, two requests naming a victim's funded IceRoot address are
quoted; the victim's own request is then refused ("this address already has open quotes"), and keeps
being refused while the attacker repeats every few minutes (one 14-bit proof of work per request).
Ten unrelated funded addresses gave 10 of 10 firm quotes with zero capital. On a purchase, naming a
rich EVM address does the same.

**Fix (patch 02, purchases).** A purchase request carries `payerSig`, an EIP-191 signature by
`userEvm` over every term and the request's board key (`payerMessage` in `src/protocol.mjs`); the
resolver requires it (`requirePayerSig`, default on). The client signs it through `signPayer` (one
wallet signature, no transaction, in `web/app.mjs`); `scripts/e2e.mjs` passes it for its purchases (not
run here: it needs a devnet). Contract wallets would need ERC-1271 verification through a public
client. **Not fixed for sales:** the payer is an IceRoot address; the core can sign messages
(`idSignMessage`), but a signature and public key are about 10 500 hex characters, more than the 8 KiB
board content limit, so a sale proof needs a larger limit or a compact scheme. Until then the cap on
sales remains usable against a named victim.

## I-5 (Medium). Price feed bounds that a feed can step around

**Invariant.** S13: an HTTP price comes from several sources with freshness, agreement and jump bounds.

**Where.** `prices()` in `bot.mjs`.

**Steps (PoC).** (a) Two sources, one 0.99 % high (inside `maxFeedDisagreementBps` = 100): the
reference is `ok[n/2]`, the higher value, so for 1 000 ROOT the resolver pays 0.100485 ETH against
0.1 ETH at the honest price, 48.5 bps above it with a 50 bps spread. With an even number of sources,
one source alone moves the price the resolver pays for ROOT upward by up to the agreement bound (the
lower value is never chosen, so the other direction is safe). (b) Freshness is checked only for a
numeric time in seconds: a time in milliseconds (an hour old, read as far in the future), an ISO date
(NaN) or no time at all counts as fresh, so two feeds frozen for an hour price firm quotes. The same
reads drive `stillPriced`, so a frozen feed also switches off the re-check before funding (R-4).

**Fix (patch 03).** Each side takes the middle value that is worse for a taker (lower middle for the
price paid for ROOT, upper middle for the price ROOT is sold at; the same as the median for an odd
count). A time is required (`allowUntimedFeed` to opt out), read in seconds, milliseconds or ISO form,
and refused when older than `maxFeedAgeSeconds` or more than 60 s ahead. The control test shows fresh
feeds in seconds and in milliseconds still quote.

## I-6 (Low). Board relay: unbounded filter value lists

**Where.** `src/relay/server.mjs` bounds REQs, subscriptions and filters, not the length of `ids`,
`authors`, `kinds` or `#x` lists; `matches()` scans them for every stored event and, for every live
subscription, for every published event.

**Measured (PoC).** Per published event 2.2 ms with no subscription, 3.0 ms with 60 subscriptions of
ten 320-value filters (one minute of one address's REQ budget); one address's full allowance (400
subscriptions) adds about 5 ms per event, about 1.7 s of CPU per second at the relay's own total event
budget. The relay slows for everyone; clients use several relays, so this delays, it does not cost
funds. **Fix (patch 05):** at most 64 values per field and 256 per REQ.

## I-7 (Info). Protocol checks pass on values that are not numbers

`fuzz-protocol` (test 4) feeds the pure checks NaN, undefined, objects and Infinity: an `expiryHeight`
of NaN passes `resolverChecksUserIceLock` and `userChecksResolverIceLock`, an `expiry` or a
`confirmations` of NaN passes `userChecksResolverEvmLock`, a `createdHeight` of -1 counts as final.
Not reachable today (`normalizeLock` and the status checks validate every field, `readEvmLock`
converts from bigints), but these functions are the stated single place of the rules and are shared
with the page. **Patch 06** writes each comparison so that a non-number fails.

## Theoretical

- **T-1 (Low).** `IceRootApi.balance()` returns the first balance whose `currency.symbol` is "ROOT";
  `account()` also accepts an entry with no asset id. If the chain lets an asset be named "ROOT" and the
  node lists it first, proof of funds, and the resolver's own `inventory()`, read that asset. Suggested:
  select the native asset by its zero asset id only.
- **T-2 (Low).** A sale's withheld-lock bound (`quoteHeight`) is read after the quote is signed, with
  `.catch(() => null)`; when the IceRoot status cannot be read at that moment (relays disagreeing, rate
  limited by the resolver's own request load), the bound is skipped and only `repriceToleranceBps`
  limits the free option. Suggested: read it before signing and do not quote without it.
- **D-1 (Info).** README "Default timing" says the user reveals with 45 min left and the purchase
  token lock is 8 h; the code (`DEFAULT_TIMING`), the Security review section and AUDIT.md (C-1, C-5)
  say 60 min and 12 h.

## What held

- **Cross-chain timing (T1-T3, T6), 20 000 random cases each:** whenever the resolver funds a sale,
  the user's ROOT lock ends at least the safety window after the token lock with the tip up to
  `maxStaleSeconds` stale; whenever it locks ROOT on a purchase, the token lock outlasts the ROOT lock
  with IceRoot 1.5x slow plus a 4 h stall, plus the safety window; the user reveals only with the
  documented margins; the sale expiry counts from the lowest tip.
- **Units (S10):** `quoteAmount` rounds down by less than one base unit; `parseUnits`/`formatUnits`
  round-trip at 0, 6, 8 and 18 decimals; exponents, signs, hex, commas, full-width digits and empty
  parts are refused; malformed `rootAmount` texts are refused by the request shape check.
- **Replay (S8, B3):** announcements and quotes are refused under a change of escrow, chain or IceRoot
  genesis and under a change of each bound request field; a request of one market is not read in
  another (`fuzz-board-binding`).
- **Fuzzed resolver (A, B):** across the runs no hash lock got two resolver locks and nothing was
  funded against a lock with a wrong asset or token, amount, short expiry, phantom id or late lock.
- **Escrow (`escrow-boundaries`):** exactly 30 min and exactly 7 days accepted, one second outside
  refused; the cap and the zero-secret hash refused; identical terms give two lock ids; a claim one
  second before expiry pays, at expiry it is refused; a refund one second early is refused, at expiry
  it pays; a closed lock is neither claimed nor refunded again; the escrow's balance equals its open
  locks. Not fuzzed again (2 000 sequences in round one and the round-three fuzzer).
