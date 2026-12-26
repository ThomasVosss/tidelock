# Web app review, round 2

Scope: the static page (`web/index.html`, `web/app.mjs`, `web/style.css`, `scripts/build-web.mjs`,
`web/config/*.json`, `web/dist`) and the code it bundles: `src/client/swap.mjs`, `report.mjs`,
`pdf.mjs`, `src/iceroot/core-web.mjs`, `src/board/*`, viem with an injected wallet. Attacker
models: a hostile resolver or board client, a hostile or failing RPC node, another site on the same
origin or any site that frames the page, someone who re-hosts the page, and the supply chain.

Every PoC asserts the bad behaviour, so after a fix it fails at the step that showed the problem.
Run all of them with:

```sh
node --test audit2/web/*.test.mjs
```

They use the in-process Hardhat network with the real escrow (no external network). The Chrome
PoC uses `google-chrome` headless and local ports 18741, 18742 (HTTP) and 9351 (DevTools); its
build points every remote endpoint at a closed local port, so no traffic leaves the machine.

## Summary

| # | Severity | Finding | PoC |
|---|---|---|---|
| W-1 | High | The sale's claim sends the secret to two third-party nodes inside eth_call simulations; if either then fails or lies, the page says "Your secret stays private" and goes to the refund path | `poc-simulation-leaks-secret.test.mjs` |
| W-2 | High (on path gateways) | Swap secrets and the test-key seed are in clear in localStorage, and the page has no frame protection: on a path gateway (`/ipfs/<CID>/`) any other IPFS site reads them and scripts the page | `poc-shared-origin-gateway.test.mjs` |
| W-3 | Medium | The secret is marked public before the wallet (sell) or the fee check (buy) has sent anything; one rejected prompt or short fee balance removes the 45-minute / 150-block reveal margins for the rest of the swap | `poc-secret-out-on-wallet-refusal.test.mjs` |
| W-4 | Medium | `web/dist` is not the build of the source: it predates the round-1 fixes, and its own SHA256SUMS matches it | `poc-stale-dist.test.mjs` |
| W-5 | Medium | `keySigner` reads an undefined `cfg`: every action with the in-tab test key throws (testnet), including the purchase claim and the refund | `poc-key-signer-reference-error.test.mjs` |
| W-6 | Medium | The mainnet config ships escrow 0x0 and fromBlock 0; the build only warns and the page never checks the escrow has code: an ETH purchase lock is burnt | `poc-mainnet-zero-escrow.test.mjs` |
| W-7 | Low | Round-1 L-2 (quote within 2 % of the announced price) is skipped when the resolver announces no price for that token and side | `poc-quote-bound-bypass.test.mjs` |
| W-8 | Low | Resolver names keep several invisible and bidi characters and can carry a fake " · 0x…" address and " · best" marker | `poc-resolver-name-spoof.test.mjs` |
| W-9 | Low | CSP: `connect-src *`, and no frame-ancestors (a meta CSP cannot set it) and no frame check | in `poc-shared-origin-gateway.test.mjs`, step 3 |
| W-10 | Low | Purchase with the desktop wallet: once the page has shown the secret it still treats it as private, hides it again near the expiry, and offers the "keep it private" backup | code reading |
| W-11 | Low | Documents from one source: the receipt reads the IceRoot lock from the first relay only; the provenance report trusts one indexer, stops silently at 2 000 rows, and throws on a bad timestamp; `receiptHtml` links have no scheme check | code reading |
| W-12 | Info | The configured RPC decides the purchase lock's expiry (up to the escrow's 7-day maximum), the lock id read back, and whether a refund is offered | code reading |

---

## W-1 High: the claim simulation hands the secret to the nodes, then the page calls it private

**Where.** `src/client/swap.mjs` `advanceSell`, lines 313-325: `checkPub.simulateContract(call)`
(the wallet's node) and `m.evmPub.simulateContract(call)` (the configured public RPC,
`cfg.evm.rpcUrl`, `ethereum-rpc.publicnode.com` on mainnet) both run `eth_call` with
`claim(lockId, secret)`, i.e. the secret in clear in the call data, before `rec.secretOut` is set.
If either throws, the page returns `"Not claiming: the claim would fail (...). Your secret stays
private."`.

**Steps.**
1. Sale, the resolver's token lock passes every check; the user presses Claim.
2. The wallet's node and the public RPC each receive an `eth_call` whose data holds the secret.
3. The public RPC answers "execution reverted" (it lies, or is compromised, or simply answers 429
   or times out).
4. The page keeps `secretOut` false, says the secret stays private, keeps offering the "keep it
   private" backup, retries on each tick (sending the secret again) and, once the token lock has
   less than 45 minutes left, moves to "Not claiming: too little time... wait for the refund".

**Impact.** Whoever reads that RPC's traffic holds the secret while the user is told it is private
and not to claim. With it the resolver claims the user's ROOT lock on IceRoot (8 h, still open) and
later refunds its own token lock: the user loses the ROOT. The design note in the code ("one node
that lies cannot make the user reveal the secret to it") does not hold: the reveal happens in the
check itself. Even with honest nodes, every claim attempt gives the secret to two third parties
before the user has confirmed anything in the wallet.

**PoC.** `poc-simulation-leaks-secret.test.mjs`: real escrow, recorded JSON-RPC traffic; the
configured RPC records the claim call data and answers revert. The test shows the secret in both
nodes' logs, `secretOut` undefined, `secretStillPrivate` true, no transaction sent, and later the
"too little time" message.

**Fix.**
- Treat any call that carries the secret as a reveal: set and save `rec.secretOut = true` before the
  first simulation. From then on, never say the secret is private; tell the user to claim now.
- Do the pre-claim checks without the secret wherever possible: read `getLock` from both nodes and
  compare (already done), check `sha256(secret) === hashLock` locally, the recipient, token,
  amount, expiry margin and confirmations. Simulate only through the wallet's own provider (it sees
  the transaction a moment later anyway), never through `cfg.evm.rpcUrl`.
- If the wallet-side simulation fails after the secret went out, keep offering the claim (and
  `claimTo` for a blocked recipient) until the lock expires, instead of the refund path.

## W-2 High (on path gateways): secrets and the test key readable by any site on the same origin

**Where.** `web/app.mjs` lines 14-16 and 54-59 (`localStorage["tidelock/v1/swaps"]` holds every
record with `secret` and `boardSecret`), line 192 (`tidelock/v1/testSeed`), lines 94-97 (API
keys). `web/index.html` line 7 (no frame protection possible in a meta CSP). The page runs on
whatever origin serves it, and `docs/PUBLISHING.md` sends users to IPFS; the same CID is reachable
on every path gateway (`https://<gateway>/ipfs/<CID>/`), where all CIDs share one origin.

**Steps (PoC).**
1. The user opens the page at `/ipfs/<CID-A>/` and switches to the test key; an unfinished swap is
   stored as the page stores it.
2. The user later opens any other IPFS site on the same gateway, `/ipfs/<CID-B>/`.
3. That site reads `tidelock/v1/testSeed` and `tidelock/v1/swaps` (secret included) and posts
   them away; it also opens the page in a same-origin iframe and rewrites its text.

**Impact.**
- With a swap's secret anyone can call `claim(lockId, secret)` on the user's token lock: on a
  purchase before the resolver has locked ROOT, the user's tokens go to the resolver and no ROOT
  comes back. Anyone can also publish the secret on IceRoot and break the order of the swap.
- With the seed, the test key's ROOT is gone (test networks only).
- A same-origin page can rewrite what the user sees (lock recipient, hash lock, amounts), or plant a
  record in localStorage that `renderHistory` opens with forged lock instructions.

**Fix.**
- Refuse to run on a shared origin: when `location.pathname` starts with `/ipfs/` or `/ipns/`,
  show a notice with the subdomain-gateway or ENS link (`<cid>.ipfs.dweb.link`, `name.eth.limo`)
  and do not create or load secrets.
- Do not keep secrets in clear in origin storage: keep them in memory, wrapped with a
  non-extractable WebCrypto key in IndexedDB (still same-origin, so this only helps with the first
  point), or made from a user passphrase. The backup file stays the copy the user owns.
- Add a frame check at start (`if (window.top !== window) stop`), see W-9.

## W-3 Medium: the secret is marked public before anything is sent

**Where.** `src/client/swap.mjs` line 325 (`rec.secretOut = true` before
`wallet.writeContract`), line 400 (`iceClaim`: before `iceSigner.claim`, whose `send` throws on a
short fee balance before submitting, line 450). Once `secretOut` is true, line 302 only asks for
60 seconds left (sell), and lines 374-380 only for a lock not expired (buy); `secretStillPrivate`
turns false.

**Steps.**
1. Sale ready to claim; the wallet refuses (the user presses Reject, or the account has no ETH for
   gas, which is common for a seller): nothing is broadcast, but `secretOut` is now true.
2. Later, with 10 minutes left on the resolver's lock (the margin is 45), the page says "Your claim
   did not land. Claim again now: your secret is already public." and sends the claim.
3. Purchase with the test key: the claim fails the fee check (the round-1 L-3 fix) before any
   submit; after funding, the claim goes out 3 blocks before the expiry (the margin is 150).

**Impact.** The margins protect against a claim that lands too late: its data still publishes the
secret, the resolver refunds its own short lock and claims the user's longer one. One refused
prompt turns them off for the rest of the swap, and the page urges the user to claim. The backup
button also disappears for a secret that is still private.

**PoC.** `poc-secret-out-on-wallet-refusal.test.mjs` (both sides, each with a control record that
is correctly refused at the same time).

**Fix.** Set `secretOut` only once the secret may really have left: after `writeContract` returned
a hash, or on an error that is not a pre-broadcast refusal (code 4001, insufficient funds, gas
estimation failure); on IceRoot, run the fee check as a separate preflight before setting it, and
set it once `submitAll` has handed the bytes to a relay. Keep the margins when no claim is known to
have been broadcast.

## W-4 Medium: the shipped `web/dist` predates the round-1 fixes

**Where.** `web/dist/app.js` and `web/dist/SHA256SUMS` (both 24 Dec 15:05) against the sources
changed later (`src/client/swap.mjs`, `src/iceroot/api.mjs`, `core-base.mjs`, `protocol.mjs`,
`web/app.mjs`, 16:03-16:14).

**Steps.** Rebuild `scripts/build-web.mjs web/config/testnet-sepolia.json /tmp/x` (the build is
reproducible: two builds give the same hashes). Its `app.js` differs from the shipped one; the
shipped one lacks the fee ceiling (H-4: "is above the ceiling", "the draft does not state its
fee"), the relay status validation (M-1: "unusable status") and the new purchase-done rule (H-2).
The shipped SHA256SUMS matches the shipped files, so the documented check passes.

**Impact.** Publishing `web/dist` as it is ships the code the first review broke (unbounded relay
fee, single-relay state, "Done" before the ROOT claim). Signers comparing the CID with
`SHA256SUMS` from the same folder see no problem.

**PoC.** `poc-stale-dist.test.mjs`.

**Fix.** Do not commit `web/dist`, or have CI rebuild it and fail on any difference. Write the
source revision (commit hash, lockfile hash, esbuild version) into `SHA256SUMS` and into the page,
and have the multisig signers compare against their own build, never against the folder's sums.

## W-5 Medium (test networks): the in-tab test key never works

**Where.** `src/client/swap.mjs` line 442, in `keySigner`: `const minRelays = cfg.ice.minRelays ?? 1;`.
`cfg` is not defined in that module (it is `createMarket`'s parameter). The minified bundle keeps it
as a free global (the page's own `cfg` is renamed), so it throws `ReferenceError` in the browser
too. `enough()` defined next to it is never called.

**Impact.** Sale with the test key: the lock fails at once (no loss). Purchase with the test key:
the user's tokens are locked first, then every "Claim" and the IceRoot refund throw "cfg is not
defined"; the manual instructions are not shown in key mode, so the user cannot claim the ROOT
from the page and waits 8 h for the token refund. `browser-e2e.mjs` uses the test key, so it
would fail on this source; `test/` has no test that calls `keySigner`.

**PoC.** `poc-key-signer-reference-error.test.mjs` (Node, and the free reference in the bundle).

**Fix.** Pass `minRelays` (or the market `m`) to `keySigner` and call `enough()` in `send`; add a
unit test of `keySigner` and run `browser-e2e.mjs` in CI.

## W-6 Medium: dangerous mainnet defaults; no check of the escrow

**Where.** `web/config/mainnet-ethereum.json`: `escrow` 0x000…000, `fromBlock` 0, one IceRoot relay
with `minRelays` 2. `scripts/build-web.mjs` line 14 only warns. `web/app.mjs` never checks the
escrow address has code.

**Impact.**
- A page built from the default (or a re-hosted copy whose `config.json` was edited) sends the
  purchase lock to an address without code. An ETH "lock" is then a plain transfer that succeeds:
  the coins are gone, and only afterwards does the page fail on the missing Locked event. Anyone
  can announce a resolver on the market of that escrow address, so quotes do come.
- `fromBlock` 0 makes every `getContractEvents` scan the whole chain; public RPCs refuse such
  ranges, which breaks `lockBlock` (confirmations) and the search for the resolver's lock: a sale
  can then never reach its claim (no loss, but every sale runs to refund), and receipts fail.
- One relay with `minRelays` 2 fails closed (sales refuse to start): safe, but unusable.

**PoC.** `poc-mainnet-zero-escrow.test.mjs` (the build succeeds; a purchase through `takeQuote`
against an address without code moves 1 ETH to it on the in-process chain).

**Fix.** Make the build fail (exit 1) on a zero escrow, a placeholder genesis hash, `fromBlock` 0 on
a chain other than a local one, or fewer relays than `minRelays`. At start the page should read
`eth_getCode(escrow)` from the wallet's node and compare its hash with a code hash pinned in
`app.js` (not only in `config.json`), refusing to lock otherwise.

## W-7 Low: the 2 % quote bound is skipped when no price is announced

**Where.** `src/client/swap.mjs` lines 105-112: the bound applies only `if (s)`, the resolver's
announced entry for that token and side.

**Steps.** A resolver announces no market (or only another token) and quotes 1 % of the fair price.
The same quote with the market announced is dropped; without it, it is kept, and is "best" when it
is the only one. The form showed the indicative price of another resolver.

**PoC.** `poc-quote-bound-bypass.test.mjs`.

**Fix.** Drop a firm quote from a resolver that did not announce that token and side, or bound
every quote by the best indicative price the user saw (`m.indicative(side, token, amount)`).

## W-8 Low: resolver names can imitate other lines

**Where.** `src/board/events.mjs` line 72 (`CONTROL`) and `web/app.mjs` line 292
(`${a?.name || "Resolver"} · ${short(q.resolverEvm)}${i === 0 ? " · best" : ""}`).

**Steps.** A name such as `IcePool · 0x1c7D4B19…7C7238 · best` (40 characters fit) with U+061C,
U+2060-U+2064, U+3164 or U+00AD, which `CONTROL` keeps. The line then reads another address and the
"best" marker before the real ones.

**PoC.** `poc-resolver-name-spoof.test.mjs`.

**Fix.** Allow only letters, digits, spaces and a few punctuation marks (`\p{L}\p{N} .-_`), reject
`0x` followed by hex, `·`, "best" and mixed scripts; show the name after the address in its own
element, in a different style, never as the start of the line.

## W-9 Low: CSP gaps

**Where.** `web/index.html` line 7.

- `connect-src *`: any script that ever runs in the page (a dependency, a future DOM bug) can send
  the secrets to any host. No injection was found (see below), so this is defence in depth.
- No frame protection: `frame-ancestors` is ignored in a meta CSP, and IPFS gateways do not send
  `X-Frame-Options`; the page does not check `window.top`. The PoC loads the page in a transparent
  cross-origin iframe under a decoy button. Storage partitioning gives the framed page empty
  storage, which limits what a click can do (no test key, no stored swap), but the Take/Claim flow
  of a user who fills the framed form is exposed.

**Fix.** Generate the CSP at build time from the config: `connect-src` listing exactly the board
relays, the IceRoot relays and indexer, the RPC, the risk lists and the two optional APIs. Add at
the top of `app.js`: if `window.top !== window`, show a notice and stop.

## W-10 Low: the purchase secret shown for the desktop wallet is still treated as private

**Where.** `web/app.mjs` `claimInstructions` (lines 419-425) and `iceClaim` (swap.mjs line 399): in
manual mode the page shows the secret at `ready_to_claim` without setting `secretOut`. If the
user's claim from the desktop wallet is still pending when the lock drops under the 150-block
margin, the next tick hides the secret again ("Checking the resolver's ROOT lock."), and the page
offers "Download backup (keep it private)". The user can no longer copy it to resend the claim.

**Fix.** Set `secretOut` when the secret is displayed; from then on keep it on screen with "claim
now" until the ROOT lock is claimed or expired.

## W-11 Low: documents rest on one source

**Where.** `src/client/report.mjs` line 33 (`m.ice.lock`: the first IceRoot relay, not
`m.iceLock`), so one relay decides the receipt's "COMPLETED" badge and the IceRoot leg. Lines
82-106: the provenance report takes the indexer's rows as they are (kind, sender, amount; no check
that a row is a credit to this address), `IndexerApi.received` stops at 2 000 rows without a note
in the report, and `new Date(r.timestamp).toISOString()` throws on a malformed timestamp (no
report). `receiptHtml`'s `link()` (line 124) accepts any scheme, unlike the PDF writer (http/https
only); it is not used by the page today.

**Fix.** Read the receipt's IceRoot lock with `m.iceLock`; validate indexer rows and say in the
report when it is truncated; keep the scheme check in `link()` too.

## W-12 Info: what the configured RPC decides on a purchase

`evmNow` takes the later of the RPC's pending block time and the local clock, so the RPC can push
the user's lock expiry forward (bounded by the escrow's 7-day `MAX_DURATION`); the lock id comes
from the receipt as the RPC reports it; the refund button appears only when the RPC shows the lock
open and expired. A lying RPC can delay or hide a refund but cannot move funds. Reading these from
the wallet's provider as well (as the sale's claim already does) would remove the dependence.

---

## What held up

- **No script injection.** Every board, relay, indexer and storage field reaches the DOM through
  `textContent` / `createTextNode` (`el()` in `app.mjs`); there is no `innerHTML`, `eval` or inline
  handler, and the CSP blocks inline script. Resolver names, quote fields, lock ids, problem strings
  and the history list were checked.
- **Receipts.** The PDF writer escapes `\`, `(`, `)` and maps every character outside printable
  ASCII and a small WinAnsi table to `?`, so no string can close a literal and add PDF objects; link
  annotations are written only for `^https?://` (a `javascript:` or `JAVASCRIPT:` URI is dropped).
  The HTML reports escape `& < > " '` in every field and attribute. The link templates come from the
  config, so an indexer's hash cannot change the scheme.
- **What the wallet signs.** The escrow address, chain id, token and amounts come from the config
  and the request; the recipient from a quote whose signature recovers an address bound to the
  board key in the registry, and which must match the request on every term. No board message
  changes the contract, the value or the call data. The approval is for the exact amount, never
  unlimited. `ensureChain` runs before each action, viem checks the chain id before sending, and a
  chain or account change reloads the page.
- **Lock ids from the board** (TAKE/LOCKED) are hints only: a lock is used only if it carries the
  swap's hash lock, from the resolver, for the user, in the configured escrow.
- **The WebAssembly loader** fetches the module once, checks the SHA-256 of the exact bytes it then
  instantiates (no second fetch, no cache gap), and the pinned value is in `app.js`. No service
  worker is registered; on a path gateway another CID cannot register one whose scope covers this
  page without a `Service-Worker-Allowed` header.
- **Relative paths.** `config.json`, `app.js` and the module resolve under the CID; a URL without
  the trailing slash resolves to `/ipfs/config.json`, which no gateway serves (gateways redirect to
  the slash form).
- **The build** is reproducible (two builds of the same source give identical hashes).
- **Dependencies.** `package-lock.json` (v3, 331 packages): every entry resolves to
  `registry.npmjs.org` with an integrity hash, and the installed tree matches the lockfile exactly
  (no missing, extra or different versions). The page bundles viem 2.58.14, ox 0.16.7, abitype
  1.2.3, @noble/curves 1.9.1 with its @noble/hashes, @scure/*, isows; no typosquat names. Install
  scripts exist only in build tools (esbuild, and keccak, secp256k1, fsevents under hardhat), none
  in what the page bundles. `ws` 7.5.16 (relay only, includes the fix for CVE-2024-37890). The
  integrity hashes cannot be checked against the tarballs offline.
- **Display.** Amounts are formatted from integers (the display truncation hides at most 1e-8 ETH
  or 0.0099 USDC); token symbols and decimals come from the config, never from the board.
- **The claim step** reveals nothing while a check fails, except as described in W-1 and W-3: the
  lock must be open, for the user, from the resolver, in the quoted token, at least the quoted
  amount, confirmed and with the margin left, and read the same through the wallet's node.
