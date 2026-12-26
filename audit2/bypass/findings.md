# Round 2: bypassing the round-1 fixes

Target: the hardened code in this tree (`src/`, `contracts/`, `web/`), after the fixes listed in
`docs/AUDIT.md`. Each finding has a PoC in this folder that passes on the current code (it asserts
the bad behaviour). All PoCs use free ports and temporary directories and run in parallel:

```
node --test audit2/bypass/*.test.mjs
```

Harnesses reused: `test/helpers/resolver-harness.mjs` (real resolver, in-process EVM, fake IceRoot
node, board relay, controllable clock) and `audit/resolver-vs-user/helpers.mjs` (client fixtures).
Nothing under `src/`, `contracts/`, `web/`, `test/` or `scripts/` was changed.

| # | Severity | Finding | PoC |
|---|---|---|---|
| 1 | High | A TAKE naming a lock that does not exist reserves inventory forever, outside the untaken cap and across restarts | `poc-take-bogus-lock-reserves-forever.test.mjs` |
| 2 | High | One IceRoot relay that is down, lags or lies stops the resolver's claim; the user takes the tokens and refunds the ROOT | `poc-one-relay-blocks-resolver-claim.test.mjs` |
| 3 | High | SELL lock recovery reads mined logs only: a lock still in the mempool is made again, and one secret opens both | `poc-lock-recovery-double-pay.test.mjs` |
| 4 | Medium | First TAKE wins a lock id: an attacker's TAKE naming a victim's lock blocks the victim's swap | `poc-take-squats-victim-lock.test.mjs` |
| 5 | Medium | Request limits: a global quote budget anyone can use up, per-user limits on addresses nobody proves to own, a shared untaken half | `poc-request-limits-starve.test.mjs` |
| 6 | Medium | `keySigner` throws `ReferenceError: cfg is not defined`: no key-mode claim, refund or sale can be signed | `poc-keysigner-cfg-undefined.test.mjs` |
| 7 | Medium | BUY: an error after the lock was broadcast lets the same record (same hash lock) take the quote again; the user pays twice | `poc-retake-reuses-hashlock.test.mjs` |
| 8 | Medium | The relay's total event budget is charged before verification: 25 addresses of junk silence the relay | `poc-relay-global-budget.test.mjs` |
| 9 | Low | `secretOut` is not saved before the claim is broadcast; after a reload the client stops claiming while the secret is public | `poc-secret-out-not-persisted.test.mjs` |
| 10 | Info | Smaller observations | none |

---

## 1. High: a TAKE naming a lock that does not exist reserves inventory forever

**Where**: `src/resolver/bot.mjs`
- `onTake()` (lines 275-287) sets `e.userLock = t.lockId` for any well-formed 32-byte id, without
  reading either chain.
- `committed()` (lines 152-172): `if (!e.userLock && t > e.quote.validUntil + window) continue;`.
  Only untaken quotes stop counting. A taken entry without `myLock` counts until `done`.
- `tick()` (lines 491-496): the release (`e.released = true`) only runs when `!e.userLock`.
- `handleSell()` / `handleBuy()`: a lock that is not on chain gives only `wait(..., "the ROOT lock
  is not on chain")` / `"the token lock is not open"`, so the entry never ends.

**Attack**
1. From a fresh board key and fresh, never-funded addresses, send a request just under the untaken
   half of the book (49 000 ROOT against 9.9 ETH in the PoC) and receive a firm quote.
2. Publish a TAKE for that quote with a random 32-byte lock id. The quote now counts as taken, so
   the untaken half is free again.
3. Repeat. Two rounds hold the whole book in the PoC. With minimum-size requests the same works in
   10 ROOT steps (thousands of entries, all ticked every 4 s, see below).

**Impact**: the resolver quotes nobody, for good. Nothing expires: the PoC checks two days later
and after a restart (the entries are in the state file). Cost: a few signed board events. The H-5
fix (`maxUntakenShare`) and the M-4/M-5 window are both side-stepped, since they only apply to
quotes nobody took. With minimum-size quotes the attacker can also leave thousands of entries that
are never done; each costs several relay and RPC calls on every tick, so the loop slows down for
every honest swap as well.

**Fix**: a TAKE (or `findUserLock`) only records a candidate. Count an entry as taken, for
reservation purposes, only after its lock has been seen on chain with the order's terms (sender,
recipient, amount, hash lock), and keep the `validUntil + orderLockWindowSeconds` deadline for that
first sighting: if no matching lock is on chain by then, release the entry (`released`, `done`)
exactly as an untaken quote. Also cap the number of open entries per resolver.

**PoC**: `poc-take-bogus-lock-reserves-forever.test.mjs`. Two fake takes, no lock on either chain,
an honest 5 000 ROOT request refused (`not enough ETH`) now, two days later, and after a restart.

## 2. High: one relay that is down, lagging or lying stops the resolver's claim

**Where**: `src/resolver/bot.mjs` `handleSell()` lines 365-383: after the secret is read from the
escrow, the claim is sent only if `iceLock(e.userLock)` (`readLockAgreed`, every relay returns the
same lock) and `iceStatus()` (`statusAgreed`, every relay answers, tips within `maxTipSpread`)
succeed. `handleBuy()` lines 452-463 reads the secret only through `readLockAgreed`. The resend
branch (lines 393-407) has the same dependency. `src/iceroot/api.mjs` `readLockAgreed` (225-234),
`statusAgreed` (242-255).

**Attack** (SELL)
1. The user makes an ordinary swap; the resolver locks tokens.
2. The user claims the tokens with the secret while one of the resolver's configured IceRoot relays
   is unavailable, more than 30 blocks off, or answers differently about the lock. The user can
   run that relay, attack it, or wait for an outage; the resolver host's clock off by about
   8-10 minutes has the same effect (every status refused as stale or "ahead of the clock").
3. The resolver knows the secret (`e.secret` is saved) but every tick throws before the claim is
   signed. The user's ROOT lock expires; the user refunds it with any wallet, through any relay.

**Impact**: the user keeps the tokens and the ROOT. The PoC runs both a relay that answers 503 and
one that reports its tip 31 blocks higher: in both, the resolver held the secret for eight hours of
ticks, sent no claim to the honest node, and lost the swap. BUY is the same: one relay that omits
or disagrees about the claimed ROOT lock hides the secret, and the user refunds the tokens after
8 h. The H-3 fix made every relay a veto on the one action that is always safe.

**Fix**: keep agreement for decisions that put money at risk (locking, revealing a secret, calling
a swap done) and drop it for claims. A claim with a secret that hashes to the hash lock is safe to
send at any time: sign it and submit it to every relay, whatever the status says, and keep
resubmitting until a final block shows the lock closed. For BUY, accept the secret from any one
relay (or from the user's claim transaction seen in any relay's pool) once `sha256(secret)` matches.
Take the nonce from the highest of the relays' answers, not from relay 0 alone. Alert the operator
when relays disagree for more than a few minutes.

**PoC**: `poc-one-relay-blocks-resolver-claim.test.mjs` (two cases: `down`, `tip+31`).

## 3. High: SELL lock recovery makes a second token lock while the first is pending

**Where**: `src/resolver/bot.mjs` `handleSell()` lines 337-358:
`e.lockTx = "pending"; save(); await writeContract(...)`, then on a later tick
`if (e.lockTx === "pending" && !e.myLock) { logs = getContractEvents(...Locked...); ... else e.lockTx = null }`.

**Attack / trigger**
1. `writeContract` throws after the node accepted the transaction (an RPC timeout, a load balancer
   that drops the answer), or the resolver restarts within a block or two after sending (the state
   file then says `lockTx: "pending"`).
2. Next tick: the recovery looks for a mined `Locked` event. The transaction is still in the
   mempool (Ethereum blocks take 12 s, the resolver ticks every 4 s), so it finds none and sets
   `lockTx = null`.
3. Next tick: all checks pass again (the balance check reads the latest block) and the tokens are
   locked a second time, with the next nonce. Both locks pay the user and carry the user's hash
   lock.

**Impact**: the user claims both token locks with its one secret; the resolver claims the single
ROOT lock once. In the PoC the resolver paid 1.96 ETH for a 0.98 ETH quote. A dishonest user
profits without doing anything special; it only has to claim every lock it finds for its hash lock.

**Fix**: never conclude from mined logs that nothing was sent. Before sending, sign the transaction
locally, store its hash and raw bytes (and nonce) in the state file, then broadcast. On recovery,
rebroadcast the stored bytes, or wait for that nonce to be used: a lock for a swap is made with one
stored transaction only, ever. At minimum, compare `getTransactionCount(pending)` with the stored
nonce and also search the mempool before resetting `lockTx`. Before each lock, also refuse if any
`Locked` event (mined or pending) from this resolver already carries the order's hash lock.

**PoC**: `poc-lock-recovery-double-pay.test.mjs`. An RPC hook forwards the first
`eth_sendRawTransaction` and then returns an error, with automine off.

## 4. Medium: the first TAKE for a lock id wins, before anything is checked

**Where**: `src/resolver/bot.mjs` `onTake()` (`lockTaken(t.lockId, e)`, line 281), `lockTaken()`
(line 273), `findUserLock()` (lines 296, 302). The C-1 fix ("one lock id can back one swap only")
binds a lock id to whichever entry names it first.

**Attack**: the attacker holds any quote of the resolver (free). It watches IceRoot and the escrow
for locks to the resolver (public before the victim's TAKE is read, and well before a desktop
wallet user's page finds its lock and sends the TAKE) and sends a TAKE that names the victim's lock
for the attacker's own quote. The victim's TAKE is ignored, `findUserLock` skips the lock, the
victim's quote is released, and the attacker's entry waits for ever (the lock is not from the
attacker's address) while it keeps its inventory reserved (finding 1).

**Impact**: any victim's swap can be made to fail at no cost; the victim's ROOT (or tokens) stay
locked until the 8 h expiry. Repeatable against every user of a resolver.

**Fix**: bind a lock id to an entry only after the lock's on-chain terms match that entry's order
(sender, recipient, amount, hash lock). Since hash locks are unique per resolver, the lock's hash
lock alone identifies the one entry it can belong to; an entry whose named lock does not match is
left without a lock, not given someone else's.

**PoC**: `poc-take-squats-victim-lock.test.mjs`.

## 5. Medium: the request limits are easy to use against everyone, or against one user

**Where**: `src/resolver/bot.mjs` `onRequest()` lines 227-241 and `available()` lines 174-185.

**Attack**
- (a) `maxQuotesPerMinute` (30) is one budget for all requesters and is used before a request is
  priced or screened. 30 minimum-size requests a minute from fresh keys and fresh addresses, and no
  honest request is quoted.
- (b) `maxRequestsPerUser` counts the addresses a request names; nobody proves to own them. Five
  requests a minute naming a victim's EVM (or IceRoot) address and the victim's own requests are
  dropped, silently, by every resolver that reads the board.
- (c) The untaken half (`maxUntakenShare`) is shared by honest and attacking quotes. Once quotes
  from free addresses hold it, nobody can be quoted from the idle other half.

**Impact**: quoting denial of service for everyone (a, c) or for a chosen user (b), for the cost of
signed board events. With finding 1 the effect is permanent.

**Fix**: make a request cost something the attacker cannot mint: a proof of work on the request
event, or a small on-chain intent. Count `maxRequestsPerUser` only after the user proves control of
the address (a signature by the EVM key in the request), or drop the per-address limit in favour of
a per-proof-of-work budget. Spend the global budget only on requests that would be quoted, after the
cheap checks. Reserve part of the untaken share for addresses with a history of completed swaps.

**PoC**: `poc-request-limits-starve.test.mjs` (three cases, each with a control).

## 6. Medium: `keySigner` cannot be constructed

**Where**: `src/client/swap.mjs` line 442: `const minRelays = cfg.ice.minRelays ?? 1;` inside
`keySigner()`, where no `cfg` is in scope. `web/app.mjs` keeps `cfg` in its own module scope.

**Impact**: every call throws `ReferenceError: cfg is not defined`.
- Key-mode SELL (test networks): `take()` throws before the lock, so no sale starts.
- Key-mode BUY: the token lock is made with the EVM wallet; then `doClaim()` -> `signerFor()` ->
  `keySigner()` throws, so the ROOT can never be claimed from the page. The tokens come back only
  after the 8 h expiry.
- A key-mode SELL record made before this change: `doRefund()` throws; the ROOT can be taken back
  only by moving the seed to another wallet.
- `scripts/e2e.mjs` and `audit/sim/sim.mjs` use `keySigner` too. No test in `test/` constructs one,
  which is why `npm test` passes. The `minRelays` guard it was meant to add is not enforced either.

**Fix**: pass `minRelays` (or the market `m`) to `keySigner`, e.g.
`keySigner({ core, chain, key, ice, iceAll, minRelays })`, use `m.iceAll` for submission, and add a
test that signs a lock, a claim and a refund through `keySigner`.

**PoC**: `poc-keysigner-cfg-undefined.test.mjs`.

## 7. Medium: BUY, a retried Take reuses the hash lock; the user pays twice

**Where**: `web/app.mjs` `take()` catch block (lines 308-319):
`if (!rec.userLock && !rec.userLockTx && (rec.side === "buy" || iceMode === "key")) { rec.quote = null; ... }`;
`src/client/swap.mjs` `takeQuote()` sets `rec.userLockTx` only after `writeContract` returns
(line 172).

**Attack / trigger**: the wallet broadcasts the token lock and then reports an error (a timed-out
answer, a node behind the wallet that drops the reply). The page concludes nothing was locked and
lets the user press Take again: same record, same secret, same hash lock. A second token lock for
the resolver now carries the same hash lock. The client follows only the second one. When the user
claims the ROOT, the secret opens both token locks, and the resolver (or anyone, on its behalf)
claims both.

**Impact**: the user pays twice for one ROOT lock, and the page says "Done". The first lock is
never shown, so the user does not know to refund it.

**Fix**: never reuse a hash lock after a lock may have been sent. Save the record (with a "lock may
be out" flag and the wallet's transaction hash, if known) before calling the wallet; after any
error, search the escrow for a `Locked` event from the user with the swap's hash lock (including
pending transactions) before allowing a new take; and if a new take is allowed, give it a new
secret and a new request. The resolver side can also refuse to lock ROOT for a hash lock that
backs more than one open user lock.

**PoC**: `poc-retake-reuses-hashlock.test.mjs` (replays the app's catch block, which cannot run in
Node, and checks its text).

## 8. Medium: the relay's total event budget is a switch anyone can turn off

**Where**: `src/relay/server.mjs` lines 152-155: `++budget(ip).events > RATE_EVENTS_PER_MINUTE ||
++total.events > RATE_EVENTS_TOTAL_PER_MINUTE` runs before size, signature and kind checks.

**Attack**: 25 client addresses each send 120 junk messages (`["EVENT", {}]`: no key, no
signature) in a minute. The total budget (3 000) is used; the relay refuses every honest event for
the rest of the minute. Repeated every minute, the relay carries nothing: no requests, quotes,
TAKEs or announcements. 25 addresses are cheap (an IPv6 /64, a few cloud hosts).

Related: when the store is full (50 000 events) the oldest by `created_at` go first; non-addressable
events may be dated 15 minutes ahead, so a flood dated ahead evicts the honest requests and
announcements first.

**Impact**: board denial of service at very low cost; with several relays, the attacker repeats it
on each.

**Fix**: charge the budgets only for events that pass `verifyEvent` and the kind check (junk only
costs the per-address budget); make the total budget a fair share per address (or per /64 for
IPv6) rather than first come, first served; evict by expiry and per-author quota rather than by
`created_at` alone; and require a small proof of work (NIP-13) on REQUEST events.

**PoC**: `poc-relay-global-budget.test.mjs` (binds client sockets to 127.0.0.2-26).

## 9. Low: `secretOut` is not saved before the claim is broadcast

**Where**: `src/client/swap.mjs` `advanceSell()` lines 325-330 (`rec.secretOut = true`, then
`writeContract`, then `waitForTransactionReceipt`, all before `advance` returns) and `iceClaim()`
lines 400-403; `web/app.mjs` `tick()` saves only after `advance()` returns and not at all when it
throws. The backup file is offered only while the secret is private, so a restored backup never
carries `secretOut` either.

**Attack / trigger**: the user claims, the claim is broadcast, and the tab closes (or the browser
crashes, or a backup is restored) before the record is saved. The claim is later dropped or
replaced. With less than `revealMarginSeconds` (45 min) left on the resolver's token lock, the
reloaded record runs the full first-reveal check, answers "too little time left to claim safely:
wait for the refund", and offers the backup as if the secret were private. The resolver waits for
its lock to expire, refunds it, and claims the user's ROOT with the secret from the dropped
transaction.

**Impact**: loss of the user's ROOT in a narrow window (dropped claim + reload + near the margin).

**Fix**: persist the record (with `secretOut: true`) through a callback before handing the claim
to the wallet or the relays, and save in `tick()` also on error. After a reload, look for the
swap's secret on chain or in pending transactions (the escrow's `Claimed` event, the IceRoot lock
view) and treat a public secret as `secretOut`.

**PoC**: `poc-secret-out-not-persisted.test.mjs`.

## 10. Info

- **Relay 0 still decides nonce, fee and balance.** `bot.mjs` and `keySigner` take `account()`
  (nonce, balance) and `buildContext()` (fee schedule) from `apis[0]` / `ice` alone. A lying first
  relay can make every signed transaction pay the 5 ROOT ceiling, and a wrong nonce makes a claim
  invalid on the honest relays after its bytes (and secret) were handed to every relay. Combined
  with finding 2 this is another way for one relay to stop claims. Not demonstrated: the fake node
  does not check nonces. Fix: read both from every relay and take the safe value (highest nonce,
  agreed fee schedule or a fee computed offline from pinned parameters).
- **The fee ceiling is per transaction, not per swap.** 5 ROOT per lock, claim and refund, against
  a 10 ROOT minimum order in the example markets. Resends (resolver every 60 s, client every
  120 s) are unbounded in number; with the fake node a refused claim costs nothing, so no drain was
  shown, but on a chain that charges for included failed transactions the resolver's resend of a
  claim whose first copy is still pending would pay twice. Bound the number of resends and price
  the fee into the quote.
- **Resolver claim loop never ends after a refund.** When the user refunds after the resolver sent
  a claim, `handleSell` keeps the entry open (`claimTx` set, not confirmed, state `refunded`) and
  re-reads it every tick. Harmless except for cost; mark it done.
- **Pinned decoy on the client.** `fits()` does not check amount or expiry and `resolverLockChecked`
  pins the first fitting lock. A resolver can name a 1-wei lock with the right hash lock; the client
  never considers another lock. The user's refund still runs (H-1 holds), so this only lets a
  resolver fail a swap, which it can do anyway by not locking.
- **Hash locks are forgotten after 30 days** (`save()` prunes finished entries). A reused hash lock
  whose secret is public does not hurt the resolver (it learns the secret too), so no fix needed
  beyond keeping hash locks in a smaller, separate set.
- **The web app never passes `limitTokenAmount`**, so the only bound on a quote is the resolver's
  own announcement, which it can change before the request. The quote amount is shown before Take.
- **Escrow `claimTo` / `refundTo` accept `to = address(this)` or the native marker** (funds lost),
  and do not screen `to`. Self-inflicted by the party; refuse those targets as `lock` does.
- **Clock skew of about 8-10 minutes** makes every status unusable (stale or ahead of the epoch
  bound), on the resolver and in the browser. With finding 2 this turns a wrong clock into a loss;
  use the chain's own time (EVM block time) for the epoch bound and allow a wider skew.

---

## What held up

- **C-1 reservation**: two requests with one hash lock are never both quoted; the hash lock and the
  inventory are taken before the first await, including when the second arrives during pricing,
  screening or signing. `pending` entries are always removed in `finally`; no leak was found.
  `findUserLock` respects `lockTaken`; a TAKE cannot arrive before the quote is saved (the quote is
  saved before it is published); after a restart `usedHashLocks` is rebuilt from the state file.
  Lock ids are compared lower-case without `0x` on every path. Hash-lock reuse across SELL and BUY
  with the same resolver is refused.
- **statusAgreed and readLockAgreed**: no relay could make a lock look final, lengthen the time the
  resolver thinks it has, or set a later expiry: the highest tip is used for time left and the
  lowest as the base of expiries, and a spread above 30 blocks fails closed. A relay that answers
  another lock id is refused. The secret from IceRoot is checked against the hash lock.
- **Client "named lock is a hint"**: a lock from another sender, for another recipient, with
  another hash lock or another token is never used; a wrong amount or short expiry is refused by
  the full check before the secret leaves the device; the user's own refund is reached on every
  path tried (SELL and BUY), including with pinned decoys and refunded decoys.
- **Resend logic**: once `secretOut` is in memory, the claim is resent on BUY until the lock's
  expiry is final, and on SELL while the token lock has more than 60 s; SELL resends are simulated
  first. No way was found to make the client claim a different lock after the secret is out.
- **Fee ceiling**: nothing above `maxFee` is signed by the core.
- **Escrow**: `claimTo`/`refundTo` are callable by the party only and set the state before paying;
  `pushNativeCredit` zeroes the credit before the call and reverts it on failure; the global
  reentrancy guard covers every external entry point. No double payment, no payment to a third
  party.
- **Relay**: only the last `X-Forwarded-For` entry is used behind a proxy; REQ messages count
  against the per-address budget; addressable entries cannot be dated more than 60 s ahead.
