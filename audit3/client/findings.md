# User side, round 3

Scope: the user's state machine (`src/client/swap.mjs`), receipts (`src/client/report.mjs`,
`src/client/pdf.mjs`), the browser IceRoot signer loader (`src/iceroot/core-web.mjs` and its WASI
shim), the board client (`src/board/*`), and the static page (`web/index.html`, `web/app.mjs`,
`scripts/build-web.mjs` with the CSP generated from the configuration). Attacker models: a hostile
or failing configured RPC, IceRoot relay or board relay; anyone who publishes on the board; a
wallet that the user drives normally (cancel, reject, reload); a second tab; another site on a
shared origin; whoever edits the configuration.

Every PoC asserts the bad behaviour, so after a fix it fails at the step that showed the problem.
Run them all with:

```sh
node --test audit3/client/*.test.mjs
```

The Node PoCs use the in-process Hardhat network with the real escrow and stand-ins for the
IceRoot relays and the board. The headless-Chrome PoCs (`poc-two-tabs-*`, `poc-path-gateway-*`,
`poc-save-failure-*`, part 2 of `poc-csp-*`) build the real page for a local stack
(`_chrome.mjs`: Hardhat over HTTP, a stand-in IceRoot relay, `src/relay/server.mjs`, a stand-in
browser wallet as in `scripts/browser-e2e.mjs`) and drive it over the DevTools protocol. Ports:
18900-18933, 18961-18962, 80 (part 2 of the CSP PoC), DevTools 9361-9364. Nothing of the stack
leaves the machine. (Chrome itself tries its update host at start; that is blocked here and
unrelated to the page.)

Recommended patches are in `patches/` as unified diffs against the current tree, not applied.
Applied to a copy of the tree, every PoC below with a patch fails at its step, `node --test
test/*.test.mjs` passes (62 of 62), the round-2 PoCs for W-1, W-3 and the secret-out bypass still
fail (their fixes hold), the round-2 client fuzzer passes, and both shipped configurations build.

## Summary

| # | Severity | Finding | PoC | Patch |
|---|---|---|---|---|
| U-1 | High | A claim cancelled or replaced in the wallet is recorded as paid; the stored nonce then blocks every later claim, while the cancelled claim already published the secret | `poc-claim-replaced-reads-as-paid` | 01 |
| U-2 | High | The configured RPC alone sets the claim's fees: it can make the page publish the secret in a claim that is never mined, and the "25 % bump" does not raise fees of a few wei at all | `poc-rpc-sets-claim-fees` | 01 |
| U-3 | High | `secretOut` is lost on a reload: the sale saves the claim hash only after the receipt wait, so a reload plus one refusal makes a broadcast secret "private" again; the purchase's IceRoot claim is never saved before it is submitted | `poc-secret-out-lost-on-reload` | 01 |
| U-4 | High | After the reveal, one relay decides "completed" on a purchase (H-2 no longer holds) when another is down for one tick; on a sale one relay can end the swap as "refunded". Both are terminal | `poc-one-relay-decides-done` | 01 |
| U-5 | Medium | Two tabs on one swap: the other tab's next tick writes its older copy over the saved reveal; it then refuses to claim a public secret | `poc-two-tabs-forget-reveal` (Chrome) | 02 |
| U-6 | Medium | The shared-origin refusal (R-8) is a prefix test on the raw path: `/%69pfs/<cid>/` and `//ipfs/<cid>/` pass it and run on the gateway's shared origin | `poc-path-gateway-check-bypass` (Chrome) | 02 |
| U-7 | Medium | The claim's nonce is the configured RPC's pending count: a transaction the wallet has pending elsewhere gets replaced by the claim and dropped | `poc-claim-replaces-pending-tx` | 01 |
| U-8 | Medium | A purchase lock is not saved before the wallet sends it: a reload while it confirms removes the swap from the page (no history, no claim, no refund), and R-10 cannot find it | `poc-first-lock-not-saved` | 01, 02 |
| U-9 | Medium | One board relay freezes the page: every event's Schnorr signature is checked before the filter, messages have no size cap and relays no budget. Junk answers also grow each saved record without bound | `poc-board-relay-freezes-page`, `poc-board-junk-bloats-record` | 04, 01 |
| U-10 | Low | Every storage failure is swallowed: with a full origin storage the page locks and claims while the saves it relies on (the secret, `secretOut`) fail, without a word | `poc-save-failure-ignored` (Chrome) | 02 |
| U-11 | Low | The CSP generated from the config accepts `https://*`, `wss://*`, userinfo URLs that hide the real host, and cleartext endpoints | `poc-csp-from-config-widens` | 03 |
| U-12 | Low | The receipt's IceRoot leg is still one relay's word (W-11), unchecked against the order; one long field freezes the PDF writer (cubic `wrap`) | `poc-receipt-one-relay` | 05 |
| U-13 | Low | One free key in the open registry sets the indicative amount and resolver count the form shows | `poc-registry-spam-indicative` | none (see text) |
| U-14 | Info | Notes: wallets that ignore a dapp nonce, a misleading "Not sent" message, no restore for the backup, no backup once the secret is out, the opener of a popup, five fuzz cases | code reading, `replay-fuzz-cases.mjs` | partly 01 |

---

## U-1 High: a cancelled claim reads as paid, and the stored nonce blocks every resend

**Where.** `src/client/swap.mjs` `advanceSell`: `rec.claimNonce` is set once and never revalidated;
after `writeContract`, `m.evmPub.waitForTransactionReceipt({ hash })` and only
`receipt.status !== "success"` is checked.

**Steps.**
1. Sale, every check passed; the user claims. The claim (nonce N, the secret in its data) waits in
   the mempool.
2. The user presses "Cancel" in the wallet (a 0-value transaction to itself, nonce N, higher fee),
   or any other transaction takes nonce N. It is mined.
3. viem's `waitForTransactionReceipt` detects the replacement and resolves with the
   *cancellation's* receipt (status success). The page sets `claimed`, state `claimed`, "You
   received the tokens". The resolver's lock is still open.
4. Two minutes later the page sees the claim hash has no receipt and claims again, with nonce N.
   The node refuses it ("Nonce provided for the transaction is lower than the current nonce"). The
   nonce is never refreshed: every later try fails the same way.
5. The resolver read the secret from the cancelled claim, claims the user's ROOT lock, and after
   the expiry refunds its own ETH (the PoC does this last step).

**Impact.** Loss of the whole sale for a common wallet action (cancelling a claim that looks stuck),
and a page that says the tokens arrived.

**Fix (patch 01).** Pass `onReplaced` and accept a replacement only when its reason is `repriced`
(a speed-up of the same call); otherwise treat the claim as not landed. Before a new claim, if the
account's latest nonce (wallet node) is above `claimNonce` and the lock is still open, drop the
stored nonce and fees and take a fresh one. Keep every claim hash (`claimHashes`).

## U-2 High: the configured RPC sets the claim's fees

**Where.** `advanceSell`: `m.evmPub.estimateFeesPerGas()` and `m.evmPub.getBlock().baseFeePerGas`
only; `bump = (x) => (x * 125n) / 100n`.

**Steps.**
1. The configured RPC (`cfg.evm.rpcUrl`, a public node on mainnet) answers a priority fee of 1 wei
   and a base fee of 1 wei; it is honest about every lock and block, so the cross-check with the
   wallet's node (which looks only at the lock) passes.
2. The page sends the claim with a max fee of 3 wei (the real base fee is 0.68 gwei). The wallet
   passes on the site's suggested fees; the claim sits in the pool, secret included, and is never
   mined.
3. Each replacement computes `bump(3) = 3`: six replacements later the fee is still 3 wei, and each
   replacement is refused by the node as underpriced.

**Impact.** One third-party node makes the user publish the secret in a claim that cannot land;
the resolver takes the ROOT, then refunds its own lock. Even with honest nodes, a tiny estimate
(chains or nodes that report a priority fee of 0 or 1 wei) is never raised by the bump.

**Fix (patch 01).** Read fee data and the base fee from both the configured RPC and the wallet's
node and use the higher; a floor for the priority fee (0.1 gwei in the patch); a bump that adds at
least 25 % and at least 1 wei.

## U-3 High: the reveal is forgotten on a reload

**Where.** Sale: `advanceSell` persists before `writeContract` only; `secretSentBefore` and
`claimTx` are set after it returns and saved only when the tick ends (`web/app.mjs` `tick` saves
after `advance` returns; when the receipt wait of up to 180 s throws, nothing is saved). The
refusal path then does `rec.secretOut = !!rec.secretSentBefore`. Purchase: `iceClaim` never calls
`act.persist`; `secretOut` is set in memory after `signer.claim` returns.

**Steps (sale).** The claim is sent and is pending; the user reloads while the page waits (or the
wait times out: the page then shows "Not sent: Timed out while waiting for transaction", which is
false). The saved record has `secretOut: true` but no hash and no `secretSentBefore`. After the
reload the page asks for the claim again (same nonce, higher fee); the user, who already confirmed
a claim, rejects the prompt: `secretOut` becomes false, `secretStillPrivate` true, the
"keep it private" backup is offered, and with under an hour left the page says "Not claiming: too
little time left to claim safely: wait for the refund" while the first claim, secret included, is
in the mempool.

**Steps (purchase, tab key).** The signer submits the claim to a relay and waits for the others
(up to 15 s each); the user reloads. The saved record says the secret never left; with fewer than
450 blocks left the page does not claim again.

**Impact.** The R-11 fix holds only if the tab stays open through the receipt wait. A reload in
that window plus one dropped claim loses the swap.

**Fix (patch 01).** Save right after the wallet returns a hash (`claimTx`, `secretSentBefore`)
and before waiting. Count every ask (`claimAsks`, saved before asking) and every refusal; put
`secretOut` back only when every ask so far was refused. In `iceClaim`, save `secretOut` before the
signer submits; restore it only when the signer says nothing left (`secretNotSent`). A save that
fails throws, so nothing is sent on an unsaved record (patch 02 makes `save` throw).

## U-4 High: one relay decides "completed" (purchase) or "refunded" (sale)

**Where.** `advanceBuy`: once `rec.secretOut`, the lock and tip come from `m.iceLockAny` /
`m.iceStatusAny` (round-2 C-2), and the same `l` decides `completed`. `advanceSell`: after a failed
agreed read, the fallback `readLockAny` result decides `refunded`. Both states are terminal
(`advance` returns at once for them).

**Steps.** Two relays (mainnet requires two). The secret is out on a purchase; the honest relay
answers 429 for one tick (the page itself can hit public rate limits); the other says the ROOT lock
is claimed in a final block. The page records "Done: you received the ROOT"; when the honest
relay is back and shows the lock open, the page never reads it again and never claims. Sale: the
honest relay fails once, the other says the user's ROOT lock was refunded: "Your ROOT came back to
you", terminal, with the lock still open and no refund ever offered.

**Impact.** Purchase: the user's claim is not sent again, the resolver, which has the secret, takes
the tokens. The comment above the check ("claimed, on every relay, in a final block") and README's
H-2 no longer hold. Sale: funds stay locked with a false status.

**Fix (patch 01).** Use any relay to keep claiming, never to finish: `completed` and `refunded`
need the agreed read (`m.iceLock`, `m.iceStatus`); a degraded "claimed" sends the claim again.

## U-5 Medium: a second tab writes back the record without the reveal

**Where.** `web/app.mjs` `save` (load all swaps, replace this id with the tab's in-memory copy,
write all), `tick` every 10 s per tab; each tab has its own `current`.

**Steps (Chrome).** The swap is open in tabs A and B. A claims: `secretOut` and `claimNonce` are
saved. B's next tick writes its older copy: both are gone from storage. A is closed; its claim does
not land. B offers the "keep it private" backup and, with under an hour left, says "too little
time ... wait for the refund".

**Impact.** As U-3: a public secret treated as private, no claim. Two tabs on one page are common
(a restored session, a second window).

**Fix (patch 02).** One tab drives a swap: a Web Lock per swap id (`navigator.locks`, `ifAvailable`),
other tabs show a notice. `save` merges with the stored copy so facts that only become true
(`secretSentBefore`, `claimed`, the ask count, claim hashes, the attempt and its lock tx) are never
taken back.

## U-6 Medium: the shared-origin refusal is bypassed

**Where.** `web/app.mjs` `init`: `/^\/(ipfs|ipns)\//.test(location.pathname)`.

**Steps (Chrome).** The browser keeps the path as typed; a gateway routes on a decoded, normalized
path (Go's `net/http`, which the reference gateway uses, unescapes path segments before matching;
nginx in front of a gateway merges slashes by default). The stand-in gateway does the same. The
real page, same CID, at `/%69pfs/<cid>/` and at `//ipfs/<cid>/`: `location.pathname` does not match,
the page runs, the user takes the test key, and an unrelated site at `/ipfs/<other>/` on the same
gateway reads `tidelock/v1/testSeed` (and would read every swap secret the same way). The plain
`/ipfs/<cid>/` is refused (control). Other shared-origin hosts are not covered at all: Arweave
gateways (`/<txid>`), Swarm (`/bzz/`), project pages under one user domain.

**Impact.** R-8 is bypassable by a link (anyone can hand out the official CID under such a path);
then round 2's W-2 applies in full.

**Fix (patch 02).** A positive check: run only at the root of an origin (`/` or `/index.html`),
which is what a subdomain gateway or a name gives. (Optionally allow a list of origins from the
config.)

## U-7 Medium: the claim replaces the user's other pending transaction

**Where.** `advanceSell`: `rec.claimNonce = await m.evmPub.getTransactionCount({ blockTag: "pending" })`.

**Steps.** The wallet has a transaction pending that the configured RPC has not seen (a private or
MEV-protected wallet RPC, or one not yet propagated); the PoC hides it from the RPC's pending
count. The claim gets the same nonce; the first try is refused as an underpriced replacement; the
page bumps fees and the next claim replaces the user's 0.5 ETH payment, which is dropped and never
paid.

**Impact.** A user transaction (a payment, the lock of another swap) silently disappears.

**Fix (patch 01).** Take the nonce from both views and use the higher (the wallet's node sees the
wallet's own pending transactions). Wallets that assign their own nonce make this moot, see U-14.

## U-8 Medium: a purchase lock sent before it is saved vanishes from the page

**Where.** `web/app.mjs` `take`: `save(rec)` before `takeQuote` (quote still null) and after it
returns, which is after `lockIdOf` waits for the receipt (up to 120 s). `takeQuote` sets
`rec.quote`, `rec.attemptQuote`, `rec.userLockTx` in memory only. `renderHistory` lists only records
with a quote; `advance` returns at once without one.

**Steps.** The user confirms the lock in the wallet and closes or reloads the tab while it confirms.
The stored record has no quote, no attempt, no lock transaction. The lock is on chain; the swap is
not in the history; nothing on the page claims or refunds it, and the R-10 retry cannot find it.
The resolver, which finds the lock by its hash lock, locks the ROOT, which the user cannot claim
from the page either. (Same shape on a sale with the tab key, during `submitAll`.)

**Impact.** Funds locked 12 h with nothing in the page to recover them; the user must know to call
`refund` on an explorer.

**Fix (patches 01, 02).** `takeQuote` takes a `persist` and saves the quote and the attempt before
any lock can leave, and the lock transaction as soon as the wallet returns it; the page passes its
`save`. `advance` looks for a purchase lock on chain by its hash lock when none is recorded.

## U-9 Medium: one board relay can freeze the page

**Where.** `src/board/nostr.mjs` `#onMessage`: `!verifyEvent(b) || !s.filters.some(...)` (the
signature first), no limit on message size, no per-relay budget. `requestQuotes` pushes a line to
`rec.problems` for every event that is not a valid quote; `take` saves it with the swap.

**Steps.** (a) A relay answers the registry subscription with 3 000 events of another kind, each
with a correct id (one SHA-256 for the relay) and a random signature: the page's thread is blocked
for 7 to 22 s in one stretch (a full Schnorr verification each, about 2.3 ms), and the relay can
keep going. (b) A relay answers a request with 2 000 signed junk events: the record carries 2 000
problems, 280 KiB of JSON saved with the swap and never pruned; a few swaps fill the origin's
storage (see U-10).

**Impact.** While the thread is busy no tick runs: no claim resent after the reveal, no refund, no
screen update. "One relay that is down, slow or lying changes nothing" does not hold.

**Fix (patches 04, 01).** Check the filter and the seen-set before the signature, drop messages over
64 KiB unread, count failing events per relay and disconnect a relay past 200 a minute. Keep at most
20 problems per request, each at most 200 characters, and count the rest.

## U-10 Low: storage failures are swallowed

**Where.** `web/app.mjs` `keep` (`catch { /* private mode: backups are the only copy */ }`), so
`save` and `act.persist` always "succeed".

**Steps (Chrome).** The origin's storage is full (here a filler key; in practice old swaps and
bloated records, U-9, or another site on a shared origin). The user claims: the claim goes out
with the secret, the stored record still says the secret never left, and nothing on the page says
so. The same holds for the save before the first lock ("the secret is on this device before
anything is locked").

**Fix (patch 02).** `keep` reports failure and `save` throws ("Nothing was sent. Free some space
for this site, or download the backup"); `swap.mjs` already awaits `persist` before the wallet is
asked, so a throw there stops the claim.

## U-11 Low: the CSP from the configuration can be widened

**Where.** `scripts/build-web.mjs`: `urls.map((u) => new URL(u).origin)` with no check.

**Steps.** `new URL` keeps `*` as a host: `https://*/sanctioned.txt` in `risk.listUrls` (fetched in a
try/catch, so its failure is silent) puts `https://*` in connect-src; `wss://*` likewise.
`https://api.iceroot.com@relay.example.net/api` is `relay.example.net`. `http://` and `ws://`
endpoints are accepted. In Chrome, with `http://*` in the config, the page reaches
`http://localhost/` while an unlisted port is blocked (the control).

**Impact.** The round-2 claim that the build "limits connections to the configured hosts" depends
on nobody slipping such an entry into a configuration that reviewers read as a list of URLs.
(Navigation is not limited by connect-src in any case: a script in the page can always leave with
the user's tab; the CSP narrows background channels only.)

**Fix (patch 03).** Refuse at build time anything but `https:` / `wss:` (cleartext only for this
machine), user info, and host names that are not plain.

## U-12 Low: the receipt trusts one relay, and the PDF writer is cubic

**Where.** `report.mjs` `buildReceipt`: `m.ice.lock(iceLockId)` (the first relay), fields copied
into the document unchecked; `pdf.mjs` `wrap`: a long word is shortened one character at a time and
each candidate measured from the start.

**Steps.** A first relay that says the lock moved 5 ROOT to another address produces a "completed"
receipt with those figures next to the order's 1 000 ROOT. A 5 005-character `sender` takes 10 s
on the page's thread to lay out (8 000 characters: 44 s; 16 000: minutes).

**Fix (patch 05).** Read the lock through `m.iceLock` (every relay agrees), accept it only between
the two parties of the order, for its amount and hash lock; a linear `wrap`.

## U-13 Low: one free key sets the indicative amount

**Where.** `createMarket.indicative`, `renderIndicative`: the best announced price among all
entries; the shipped configurations have no trusted list and allow unlisted resolvers.

**Steps.** A fresh key announces 50 times the market price and never quotes: the form shows "You
receive about 5 ETH" for 1 000 ROOT and "Resolvers online 2"; the only real resolver then quotes
0.1 ETH. Each firm quote is bounded by its own resolver's announced price only.

**Fix (no patch).** Show the indicative price only from resolvers that have answered a request
recently, or the median of announced prices, labelled as announced; cap the number of registry
entries kept, newest first.

## U-14 Info

- **Wallets that ignore a site's nonce.** MetaMask documents that it ignores `nonce` in
  `eth_sendTransaction`. The C-3 "replacement" is then a new transaction with the next nonce, queued
  behind the stuck claim, so a claim priced out (U-2, or a rise in gas prices) stays stuck; only
  the wallet's own "speed up" replaces it. The page should say so when a claim is not in a block
  after a few minutes ("speed it up in your wallet").
- **"Not sent: …"** When the 180 s receipt wait times out, `tick` shows "Not sent: Timed out while
  waiting for transaction": the claim was sent. (Patch 01 saves the hash before the wait; the
  message in `tick` should depend on `rec.claimTx`.)
- **The backup cannot be restored.** The page offers a backup file but has no way to load one; and
  once `secretOut` is true it offers no backup at all, although the secret is still needed to send
  the claim again. A restore should validate the record against the chains (hash lock of the
  secret, the locks' parties and amounts) before using it, and never trust its `state`.
- **Popups.** The page cannot set `Cross-Origin-Opener-Policy` from a meta tag; a site that opened
  it with `window.open` keeps a handle and can later navigate it to a look-alike. A gateway or name
  service that serves the page should send `Cross-Origin-Opener-Policy: same-origin`.
- **Links in documents.** `fill(tpl, id)` uses `String.replace` with a string, so `$&`, `` $` `` and
  `$'` in an indexer's transaction id are expanded; harmless with fixed templates, better done with
  a function replacement and the id encoded.
- **Fuzz cases.** Running the round-2 client fuzzer (`audit2/fuzz/client-fuzz.test.mjs`) against the
  current code saved five new cases; they were moved out of `audit2/fuzz/cases/` into
  `fuzz-cases/` here, and `node audit3/client/replay-fuzz-cases.mjs` replays them: a sale's refund
  not sent at the step where the lock became refundable with honest relays (likely the 1.5 s / 3 s
  read caches under the fuzzer's simulated time), a refund delayed by a faulty relay, the refund
  not offered while every relay is stale, a refund not sent again within its 120 s window, and a
  keySigner refund refused for `expiry_not_final` (a faulty relay's `expiry_final`) thrown out of
  `advance`. They are liveness delays of one step, not losses; they were not traced further and
  the patches do not change them.
- **Fixed claim gas.** `gas: 200_000n` suits an EOA recipient; a user whose account has code (an
  EIP-7702 delegation with a costly receive) may need more. The escrow credits native coin it
  cannot push, so the claim itself should not revert for that reason, but a token with a costly
  transfer hook could.

## What held up

- **No secret before the send (R-7).** With the claim on chain and every check passing, neither the
  configured RPC nor the wallet's node receives the secret before `eth_sendTransaction`; the wallet
  gets `eth_chainId` and the send only.
- **Chain and contract.** viem checks the wallet's chain before every send; the escrow and tokens
  come from the config only; the page refuses an escrow without code; a claim needs
  `sha256(secret) === hashLock` locally and the same lock through the wallet's node.
- **The refusal margin (W-3).** A first claim refused in the wallet still puts the secret back as
  private (the round-2 PoC still fails, with and without the patches).
- **Frames.** The `window.top !== window.self` check stops the page in any frame (sandboxed or not);
  nothing is created or read before it.
- **Signer loader.** `loadCoreWeb` hashes the exact bytes it instantiates, so a service worker,
  a cache or a gateway serving other bytes gets a refusal, never other code; the WASI shim
  (`random_get` in 64 KiB chunks from the CSPRNG, empty environment, discarded output, `proc_exit`
  throws) gives the module nothing else.
- **Amounts and decimals.** Every amount on screen and in documents uses the decimals of the
  config's token entry, never a resolver's announced `decimals`; quotes are bounded by their own
  resolver's announced price and dropped for an unannounced side.
- **PDF objects.** Text is reduced to WinAnsi with `\`, `(` and `)` escaped and line breaks removed;
  stream lengths match; link annotations are http(s) only and escaped. No object or stream
  injection was found.
- **Names.** Resolver names are stripped to letters, digits and a few marks; no address or badge
  can be imitated in the quote list.
- **Build.** `web/dist` matches a fresh build of the source (round-2 W-4 fixed).
- **Still open from round 2:** the provenance report trusts one indexer (W-11), and the configured
  RPC still decides the purchase lock's expiry and the lock id read back (W-12).
