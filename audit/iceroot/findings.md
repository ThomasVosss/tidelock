# IceRoot side: audit findings

Scope: how Tidelock builds, signs and submits IceRoot hash-lock transactions, and how it reads and
trusts IceRoot chain state from API relays. Files: `src/iceroot/*`, `src/client/swap.mjs`,
`src/protocol.mjs`, `src/resolver/bot.mjs`. Chain rules were checked against the Heartwood source
(`transactions/src/handlers/escrow/htlc.rs`, `api/src/controllers/locks.rs`) and a local devnet.

PoCs are in this directory. The ones marked "devnet" need a devnet node at `127.49.0.11:27669`
(init as in README.md with `--dir /tmp/audit-ice/dn`, then `heartwood devnet --dir /tmp/audit-ice/dn start`;
override with `AUDIT_DEVNET` / `AUDIT_DEVNET_API`). They skip when no node answers. The others run
anywhere. `_lib.mjs` holds the helpers: crafted relays, a rewriting proxy in front of the devnet
node, and devnet setup.

```
node --test --test-concurrency=1 audit/iceroot/poc-*.test.mjs   # devnet PoCs share genesis accounts: run one at a time
```

| # | Severity | Title | PoC |
|---|---|---|---|
| 1 | High | Tip, finality and lock state come from one relay; the multi-relay agreement only covers lock terms | `poc-single-relay-tip-and-state.test.mjs` |
| 2 | High | The relay sets the fee of every signed transaction, with no bound | `poc-relay-sets-fee.test.mjs` (devnet) |
| 3 | High | BUY: the client reports "you received the ROOT" when the token lock is claimed, and stops claiming | `poc-buy-completed-without-root.test.mjs` |
| 4 | Medium | Relay status and lock fields are not validated; NaN, null and finalized > tip all count as "final" | `poc-status-finality-unvalidated.test.mjs` |
| 5 | Medium | On-chain lock discovery reads only the first 100 open locks, oldest first: 100 dust locks hide every swap | `poc-lock-list-first-page.test.mjs` (devnet) |
| 6 | Medium | The user's lock expiry comes from one relay's tip with no upper bound | `poc-unbounded-lock-expiry.test.mjs` (devnet) |
| 7 | Low | A claim refused for the fee still hands the secret to the relay, and nothing checks the fee balance first | `poc-claim-refused-secret-out.test.mjs` (devnet) |
| 8 | Low | The Node loader checks the wasm against the sums file next to it, not against the pinned constant | `poc-node-wasm-pin.test.mjs` |
| 9 | Info | Smaller observations | — |

---

## 1. High: tip, finality and lock state come from one relay

**Where**
- `src/iceroot/api.mjs:171-178` `readLockAgreed`: the agreement key is
  `lockId|kind|assetId|amount|sender|recipient|hashLock|expiryHeight`. `state`, `createdHeight`,
  `expiryFinal` and `secret` are not compared, and the function returns `reads[0]`, so the first
  relay alone decides them.
- `src/resolver/bot.mjs:249` (`const tip = await ice.status()`, SELL check), `:333` (`iceTip`, BUY
  lock expiry), `:286-297` and `:309-310` (claim path: `ice.lock()` from `apis[0]` alone decides
  `already claimed` / `claimConfirmed`), `:361-362` (BUY: secret taken from `apis[0]` alone, never
  checked against the hash lock).
- `src/client/swap.mjs:290` (`m.ice.status()` after the agreed read), `web/app.mjs:69` (`ice` is
  `relays[0]`).
- `src/protocol.mjs:166-170`, `:204`, `:218-221`: these checks use those values.

**Attack**
1. SELL, stale relay. No malice needed. The resolver's `apis[0]` stopped following the chain hours
   ago. It still answers, with `synced:false` and an old block time, and nothing reads either
   field. The user makes the ROOT lock early and takes a quote later. All relays agree on the
   lock's terms. `resolverChecksUserIceLock` computes the time left from the stale tip, finds more
   than the 5 h it needs, and the resolver locks tokens for 3 h. In fact the ROOT lock has 2.9 h
   left. The user claims the tokens just before the token lock expires; by then the ROOT lock is
   past its expiry and the user refunds it. The user keeps both.
2. BUY, inflated tip. Relay 0 adds 4 000 blocks to the tip. `iceExpiryHeight = iceTip.height + 1350`
   makes the resolver's ROOT lock claimable for about 11.9 h, while the user's token lock is
   refundable after 8 h. The user refunds the tokens, then claims the ROOT.
   `userChecksResolverIceLock` has no upper bound either.
3. State and height. Relay 0 reports `created.height` far in the past, so a non-final lock passes
   the finality check. Or it reports `state:"claimed"`: `readLockAgreed` raises no disagreement,
   `handleSell` sets `e.done`, and in the claim path `e.claimTx = "already claimed"`. The resolver
   stops claiming the user's ROOT after the user has already taken the tokens.
4. Related: a claim counts as confirmed (`claimConfirmed`, `rec.claimed`) as soon as one relay says
   `claimed`, with no check that the claim's block is final.

**Impact**: whichever side depends on relay 0 loses funds. Case 1 needs only a lagging public
node. The README says the resolver reads "from several IceRoot relays, which must agree", but a
single relay can still decide every timing and finality question.

**PoC**: `poc-single-relay-tip-and-state.test.mjs`. It uses three in-process relays and runs the
resolver's own sequence (`readLockAgreed` → `apis[0].status()` → `resolverChecksUserIceLock` /
`resolverChecksUserEvmLock`).

**Fix**
- Read `status()` from every relay. Use the minimum tip for "time left" when the result decides
  whether to lock, and the maximum tip for the expiry the resolver sets on its own lock. Use the
  minimum finalized height. Refuse when the relays' tips differ by more than a few blocks.
- Put `state`, `createdHeight` (and `secret`, `closedHeight` when set) in the agreement key, and
  check `reads[i].lockId === lockId`.
- In the bot's claim path, use `readLockAgreed` rather than `ice.lock`. Count a claim as confirmed
  only when `closedHeight <= finalizedHeight` from every relay.
- Before using `lock.secret`, check `sha256(secret) === hashLock`.
- Refuse a status with `synced === false`, or whose `timestampMs` is older than a few block times.

## 2. High: the relay sets the fee of every signed transaction

**Where**: `src/iceroot/api.mjs:85-88` (`buildContext` returns the relay's `/network/configuration`
and `/network/fees` verbatim); `src/iceroot/core-base.mjs:115-131` (`#draft` passes them to the
core, `#sign` signs whatever fee the draft carries, `draft.preview.fee` is never checked);
callers: `swap.mjs:348-356` (`keySigner`), `bot.mjs:291, 315, 340, 373`.

**Attack**: the relay multiplies `fees.min_fee` (or `add_on_bytes.HTLC_LOCK`, `fee_basis_points`, or
the witness allowance). The core accepts it. Configuration tampering that would change the chain id
or genesis is refused (`WrongChain`), but the fee schedule is not checked. The user, or the resolver
for each of its locks, claims and refunds, signs a transaction that pays most of its balance as fee,
and the chain includes it.

**Impact**: a relay destroys the balance of anyone signing through it, or pays it to block
producers. On devnet, a 10 ROOT lock paid a fee of 519.1 ROOT out of a 1 000 ROOT balance; the
honest fee was 1.04 ROOT. The resolver's whole ROOT inventory is exposed the same way.

**PoC**: `poc-relay-sets-fee.test.mjs` (devnet). It puts a proxy in front of the real node that
rewrites only `/network/fees`, uses `keySigner.lock`, and checks the balance on the node directly.

**Fix**: compute the fee offline (`offline` mode with pinned fee parameters), or read
`/network/fees` from every relay and require them to agree. In all cases, refuse to sign when
`draft.preview.fee` is above a configured ceiling, for example a small multiple of the fee for the
same operation computed from parameters pinned with the network file. Show the fee to the user
before signing in the browser.

## 3. High: BUY, "completed" without the ROOT; a dropped claim is never re-sent

**Where**: `src/client/swap.mjs:274`: `if (mine?.state === 2) return say(rec, "completed", "Done: you received the ROOT…")`
runs before anything looks at the ROOT lock. Also `:293-306`: after a claim has been sent, the
margin check (`protocol.mjs:221`, 150 blocks) still decides whether to send it again.

**Attack**: the user sends its IceRoot claim, and from that moment the secret is public, in the
mempool and at the relay. The claim may not land: it is dropped from the pool, evicted, censored by
the relay, or refused for the fee (finding 7). The resolver uses the secret to claim the user's
token lock.
- A. The next `advance()` sees the token lock claimed and reports
  `completed: you received the ROOT`. After that it returns at once. The resolver's ROOT lock is
  still open, and the resolver refunds it once its expiry is final.
- B. If the token lock is not claimed yet but fewer than 150 blocks are left, `rec.claimTx` is reset
  after 120 s, and the margin check then blocks the re-send. That happens although the chain still
  accepts a claim while the finalized height is below the expiry (`htlc.rs`, claim rule), and the
  secret is already out.

**Impact**: the user loses the tokens and receives no ROOT, and the app says the swap succeeded.

**PoC**: `poc-buy-completed-without-root.test.mjs`. It drives `advance()` with in-process chain views
and a signer whose claim is "accepted" but never included.

**Fix**: decide "completed" for BUY from the ROOT lock: `state === "claimed"` (and final), read
through `readLockAgreed`. Once a claim has been sent (`rec.claimTx` set at least once), record that
the secret is out. From then on, keep re-sending the claim to every relay until the ROOT lock is
claimed or `expiryFinal`, ignoring `finalityMarginBlocks`; that margin should only gate the first
reveal. Submit claims to all configured relays, not only `m.ice`.

## 4. Medium: relay status and lock fields are not validated

**Where**: `src/iceroot/api.mjs:64-82` (`status()`: `finalized_height` from metadata or the
`/finality/status` fallback, used whatever its type and size; `synced`, `chainId` and `genesisHash`
are returned but never checked anywhere); `api.mjs:148-166` (`normalizeLock`:
`createdHeight: l.created?.height ?? null`, `expiryHeight` taken raw); `src/protocol.mjs:166, 218`
(`tip.finalizedHeight == null || lock.createdHeight > tip.finalizedHeight`).

**Attack**: the finality check is a JavaScript `>`, which is false, and therefore "final", when
either side is NaN. That covers strings, objects and `null` on the left. A relay answering
`finalized_height: 4294967296` (above its own tip), `"final"`, an object through the fallback, or a
lock with `created: null` makes a lock one block old count as final for the resolver (SELL) and the
user (BUY). The status of another chain (`chain_id` 17668 where 27668 is expected) and
`synced:false` are accepted too.

**Impact**: false finality, which lets a lock be reorganized away after the other side has acted
on it. This also widens finding 1. On its own it needs a faulty or lying relay.

**PoC**: `poc-status-finality-unvalidated.test.mjs` (a control case plus five bypasses).

**Fix**: in `status()`, require `Number.isSafeInteger` for the tip and the finalized height,
`0 <= finalized <= tip`, `synced === true`, `chainId` and `genesisHash` equal to the configured
values, and a recent `timestampMs`; throw otherwise. In `normalizeLock`, require safe integers for
`created.height` and `expiry_height`, a decimal string for `amount`, and 64-hex values for
`lock_id`, `hash_lock` and `asset_id`; throw on anything else. In `protocol.mjs`, write the
finality test fail-closed: `!(Number.isSafeInteger(c) && Number.isSafeInteger(f) && c <= f)`.

## 5. Medium: on-chain discovery reads only the first 100 open locks

**Where**: `src/iceroot/api.mjs:120-123` (`incomingHashLocks`: `limit: 100`, no paging; the answer
carries `total_count` and `next_offset`); callers `swap.mjs:161-169` (`findUserIceLock`, the only way
the desktop-wallet sell flow records the lock), `swap.mjs:186-192` (BUY fallback),
`bot.mjs:211-218` (`findUserLock`, the resolver's fallback when TAKE is missing).

**Attack**: the node lists open locks by `(opened_height, escrow_id)`, oldest first
(`core/src/app/api_views.rs` `account_lock_rows`). Anyone opens 100 hash locks of 1 base unit to a
resolver, with a far expiry and a random hash lock. The resolver can never claim them, and only the
attacker can refund them, much later. After that, no lock opened to that resolver appears on the
page the software reads. A user selling through the desktop wallet locks ROOT, the app never finds
it, never posts TAKE, and the resolver never finds it either. A busy resolver with 100 or more
concurrent open incoming locks hits the same limit without any attacker.

**Impact**: every desktop-wallet sale to the targeted resolver stalls, and each user's ROOT stays
locked for the full 8 h. The attack costs 100 transaction fees and 100 base units.

**PoC**: `poc-lock-list-first-page.test.mjs` (devnet). 100 dust locks, then a real 40 ROOT lock. The
app says "Waiting for your ROOT lock to appear on IceRoot" while the lock is open on chain, and the
test finds it on page 2.

**Fix**: page through `/account/locks` until `next_offset` is null, or newest first if the node
supports it. Better still, filter by sender: query the user's address with `role:"sender"`, where
the user's own locks are few, then match the recipient, asset, amount and hash lock. In the
desktop flow, let the user paste the lock id (the transaction id) as a direct path.

## 6. Medium: the user's lock expiry comes from one relay's tip, unbounded

**Where**: `src/client/swap.mjs:130-131` (`rec.iceExpiryHeight = tip.height + iceLongBlocks` from
`m.ice.status()`); the same value is shown for the desktop wallet (`web/app.mjs` `lockInstructions`);
`src/protocol.mjs:167-169` has a lower bound only.

**Attack**: the relay adds 10 000 000 to the tip. `keySigner` signs, and the chain accepts, a lock
that expires about 2.5 years out. The resolver's check passes, so nothing looks wrong. If the
resolver then does not lock (it is offline, out of inventory, or colluding), the user can refund
only when that height is final.

**Impact**: the user's ROOT is frozen for an arbitrary time. On devnet the lock was accepted with
`expiry_height` 10 003 687 at a real tip of 88.

**PoC**: `poc-unbounded-lock-expiry.test.mjs` (devnet, a proxy that rewrites only `/network/status`).

**Fix**: take the tip from several relays, as in finding 1. Refuse when the tip disagrees with the
wall clock: the network epoch plus elapsed slots gives an expected height, and `timestampMs` should
be near now. Have the client and the resolver refuse an expiry beyond `tip + iceLongBlocks + slack`.
Show the expiry as a date before signing.

## 7. Low: a claim refused for the fee still hands the secret to the relay

**Where**: `src/client/swap.mjs:348-356` (`keySigner.send` signs and submits with no balance check);
`:294-296` (BUY claim).

**Attack**: an IceRoot claim is paid by its signer (`insufficient_balance` for an empty account).
A buyer with the in-app test key normally holds no ROOT; that is why the e2e run funds the buyer
with 5 ROOT "for the claim fee only". The node refuses the claim, but the signed bytes, secret
included, have already reached the relay, and every retry sends them again. A relay that logs or
leaks submissions gives the resolver the secret, and it can claim the tokens while the buyer still
cannot claim the ROOT. Combined with finding 3, the app then reports "completed".

**PoC**: `poc-claim-refused-secret-out.test.mjs` (devnet). Two refused claims; the relay decodes
the secret from what it received; the ROOT lock stays open.

**Fix**: before signing a claim, check that `account.rootBalance` covers `draft.preview.fee`, and
refuse to sign otherwise ("fund this address with N ROOT first"). Show the funding step before the
user locks tokens in a BUY.

## 8. Low: the Node loader does not use the pinned checksum

**Where**: `src/iceroot/core.mjs:10-16`. The expected value is read from `wasm/SHA256SUMS`, next to
the module. `CORE_WASM_SHA256` (`wasm/sum.mjs`) is used only by the browser loader.

**Attack**: replace `iceroot_sdk_ffi.wasm` and its line in `SHA256SUMS` together, through a release
asset, a package mirror, a build step that fetches the module, or a shared volume. The resolver
then loads the replaced signer, which holds the resolver's IceRoot key and makes its secrets.

**PoC**: `poc-node-wasm-pin.test.mjs`. A copy of `src/iceroot` with a modified module, still valid
(an added custom section), and a matching sums line loads and runs. Its hash is not
`CORE_WASM_SHA256`.

**Fix**: in `loadCore`, compare against `CORE_WASM_SHA256` (code, not data), and require
`SHA256SUMS` to match it as well. Keep the existing test that the two are equal.

## 9. Info

- `readLockAgreed` with one relay is a plain read. `createMarket` defaults `iceAll` to `[ice]`, and
  `web/config/mainnet-ethereum.json` lists a single IceRoot relay, so "they must agree" is vacuous
  in the mainnet web config. Ship at least two independent relays.
- `normalizeLock` accepts `amount` as hex or as a JSON number (`BigInt(1e21)` rounds), and the
  agreement key joins values as text, so `5000` and `"5000"` agree. This is harmless with honest
  relays, and finding 4's validation removes it.
- An IceRoot transaction id does not depend on the chain: the same transaction body has the same id
  on testnet and devnet profiles. The signature does depend on the chain (see below), so this is
  only a naming collision. Lock ids should not be used across networks without the genesis hash
  next to them.
- The browser test key's seed is kept in plaintext in `localStorage` (`web/app.mjs:187-190`), next
  to swap records that hold secrets. It is acceptable for test networks (`allowTestKey` is false on
  mainnet). The page must be served from an origin of its own (`*.eth.limo`), never from a
  path-style IPFS gateway, which shares its origin with every other site on that gateway.
- `findUserIceLock` and the BUY fallback do not check the asset of the match. Only the order's
  sender could create a confusing lock there, and the protocol checks reject a non-ROOT lock.
  Because the record keeps the first match, though, a wrong match stalls the swap instead of moving
  on to the right lock.

## Attacks that held up

- **Non-ROOT asset with the same amount, or a user asset with symbol `ROOT`.** Both
  `resolverChecksUserIceLock` and `userChecksResolverIceLock` compare `assetId` with 64 zeros. The
  node always writes `currency.metadata.asset_id`, so the zero default in `normalizeLock` is never
  hit. `/account/balance` lists ROOT first, so `balance()` and `account()` pick the real ROOT
  before any user asset named "ROOT" (asset symbols allow `A-Z0-9`, and "ROOT" is not reserved).
- **Lock from another sender or for another recipient.** Every lookup filters by sender, and the
  recipient is implied by the list queried. Both protocol checks compare sender, recipient, exact
  amount and hash lock.
- **Several locks with the same hash lock.** Only the order's own sender can make a matching lock,
  and the checks run on whichever lock is recorded (see the note in section 9).
- **Replay on another network.** A transaction signed under the testnet profile (chain 17668) and
  submitted to a devnet node (chain 27668) with the same key and nonce is refused (`bad_signature`).
  Changing `chain_id` or `genesis_hash` in a relay's `/network/configuration` is refused by the core
  (`WrongChain`), and `loadChain` refuses a network file whose genesis differs from the profile's.
- **Expiry semantics.** The chain allows a claim while the finalized height (as of the parent
  block) is below the expiry, and a refund once the finalized height is at least the expiry. The two
  are exclusive at every height, so a reorganization cannot make both valid. Counting the margin
  from the tip is conservative.
- **Claim front-running on IceRoot.** Anyone may submit a claim, but the lock's recipient is always
  credited. Copying the secret from the pool gains a third party nothing on IceRoot.
- **Amount parsing in the app.** `Root.parse` and `parseUnits` accept only decimal digits with a
  bounded fraction: no exponent, no hex, no sign. The protocol compares bigint amounts exactly.
- **Browser wasm loader.** It hashes the fetched bytes, compares them with the constant in code, and
  instantiates those same bytes, so there is no second fetch and no gap between check and use. The
  module imports exactly the five WASI calls the shim provides. `random_get` fills from
  `crypto.getRandomValues` in 64 KiB chunks, and re-reads `memory.buffer` each time, so memory
  growth is handled. The environment is empty, output is discarded, and `proc_exit` throws, after
  which the core closes and wipes itself. The Node WASI instance has no preopened directories and
  an empty environment.
- **Test key entropy.** The seed comes from 32 bytes of `crypto.getRandomValues`, and secrets come
  from the module's CSPRNG (WASI `random_get`) or `crypto.getRandomValues`.
- **Lock signed with attacker-chosen fields.** `keySigner.lock` takes the recipient, amount and hash
  lock from the order, that is, the user's own request and the resolver's signed quote, which is
  checked against the request. The decoded transaction carries exactly those values. The expiry
  and the fee are the exceptions (findings 2 and 6).
- **Submit error handling.** A non-2xx answer throws, except 422 on submit, which is parsed:
  accepted gives the hash; `already_in_pool` / `already_confirmed` count as success; everything else
  throws. A relay can still claim "accepted" falsely, and finding 3 is what makes that costly.
