# Web front end, round 8

Scope: the static page as r10 ships it (`web/index.html`, `web/app.mjs`, `scripts/build-web.mjs`,
`web/config/*.json`) and what it bundles for the user's side: `src/client/restore.mjs`,
`report.mjs`, `pdf.mjs`, the swap flow in `src/client/swap.mjs` as the page drives it, the board
readers and the IceRoot API clients. Attacker models: a hostile resolver or board client, a hostile
or misconfigured endpoint, someone who serves an altered copy of the page or of its config, another
writer to the page's storage, another site that frames or opens the page, and the page's own user
forging a document.

Every PoC asserts the bad behaviour, so after its patch it fails at the step that showed the
problem. `checks-that-hold.test.mjs` asserts the good behaviour and passes before and after.

```sh
sh audit8/web/run.sh                                  # r10: 18 of 18 pass (run-r10.log)
TIDELOCK_ROOT=/path/to/patched sh audit8/web/run.sh   # r10 + patches: 12 PoC steps fail, 6 pass (run-patched.log)
```

The browser tests build the page with `scripts/build-web.mjs` into a temporary folder, serve it at
the root of a local origin next to a stub Ethereum JSON-RPC, and drive headless Chrome over the
DevTools protocol; ports are chosen by the OS, and every endpoint of the config points at the local
server, so nothing leaves the machine. Where a wallet is needed, a minimal injected EIP-1193 stub
stands in (no real wallet prompt was exercised). `poc-1` uses the in-process Hardhat network with
the real escrow.

**Patches** (`patches/*.diff`, unified diffs against r10, apply in order with `patch -p1`; 01-04
and 06 also apply alone, 05 needs 04 first). Verified on a scratch copy of r10 with all six
applied: `npm test` 76 of 76 pass; both configs build; two builds give identical `SHA256SUMS`;
the rebuilt page passes `checks-that-hold` and fails every PoC as intended (`run-patched.log`).
`scripts/browser-e2e.mjs` was not run (it needs the devnet, which this round does not start). The
shipped `web/dist` is r10's build and does not contain the patches: rebuild it after applying them.

## Summary

| # | Severity | Real / theoretical | Finding | PoC | Patch |
|---|---|---|---|---|---|
| WEB8-1 | Medium | Real | The receipt's figures come from the editable swap record; the Ethereum leg is never compared with the order, the secret never with the hash lock, so a self-swap of 0.001 ETH or a stranger's lock yields a "COMPLETED" receipt for any amount | `poc-1-receipt-forged-figures.test.mjs` | 01 |
| WEB8-2 | Low (test networks) | Real | The test key is shown, with its address to fund, before (and whether or not) the browser saved its seed; two tabs can each make their own | `poc-2-test-key-not-saved.test.mjs` (1) | 02 |
| WEB8-3 | Low | Real | An altered `config.json` is used as served (SHA256SUMS is never checked by the page), and any contract passes the escrow check | `poc-4-config-tampered.test.mjs` | 04 |
| WEB8-4 | Low | Real | The page never asks its Ethereum endpoints which chain they serve; it reads one chain while the wallet pays on another | `poc-3-rpc-on-another-chain.test.mjs` | 03 |
| WEB8-5 | Low | Real | Typed IceRoot addresses are checked for shape only, not for their bech32m checksum: one wrong character holds a purchase's tokens for 12 h or a sale's ROOT for 8 h | `poc-5-ice-address-typo.test.mjs` | 05 |
| WEB8-6 | Low | Real | The provenance report is silently cut at 2 000 credits, fails entirely on one malformed row, and says nothing about how to check it (round 2 W-11, still open) | `poc-6-provenance-silent-gaps.test.mjs` | 06 |
| T-1 | Info | Theoretical | One malformed entry in the swaps store (written by anything but this page) stops the page and every claim and refund | `poc-2` (2) | 02 |
| T-2 | Info | Theoretical | The CSP's `connect-src` is complete, but public Nostr relays it must allow are a channel anyone can read; navigation, WebRTC and DNS prefetch are outside `connect-src` | code reading | none |
| T-3 | Info | Theoretical | A site that opens the page with `window.open` keeps a handle and can later send that tab to a clone (no COOP header is possible in a meta CSP) | code reading | none |
| T-4 | Info | Theoretical | The root-of-origin check passes on an origin whose other paths hold other sites (a user site with project pages under it) | code reading | docs |
| T-5 | Info | Inherent | Whoever controls the ENS content hash, or the gateway that answers for the name, serves a page with access to every stored secret | — | none |
| T-6 | Info | Inherent | Phishing clones and self-made receipts: what a user or a receipt's reader can check | — | 01 (wording) |
| T-7 | Info | Theoretical | Small display points: resolver names in any script (homoglyphs), Send confirmation rounded to 6 decimals | code reading | none |

---

## WEB8-1 Medium: the receipt states figures no lock on chain carries

**Where.** `src/client/report.mjs` `buildReceipt`, lines 28-50 (r10). The order `o` is built from
the swap record in `localStorage["tidelock/v1/swaps"]` (`orderOf(rec.request, rec.quote)`). The
IceRoot lock is compared with `o` (parties, amount, hash lock); the Ethereum lock read from
`rec.resolverLock` (sale) or `rec.userLock` (purchase) is not compared with anything. The receipt's
headline (`amounts.root`, `amounts.token`, `pricePerRoot`, `you`, `counterparty`) is taken from `o`,
"COMPLETED" needs only that both looked-up locks are claimed, `secret` is whatever the Claimed event
or a relay says, and `networks.escrow` is the record's `request.escrow`, not the page's escrow.

**Steps (PoC, real escrow in process).**
- A. The forger makes a cheap swap between two of their own addresses: 0.001 ETH through the real
  escrow from one to the other, with the hash lock of a claimed ROOT lock between two of their own
  IceRoot addresses, then edits `quote.tokenAmount` in the stored record to 500 ETH. The receipt
  says outcome `completed`, `Sale of 10 ROOT for 500 ETH`, price 50 ETH per ROOT, with the genuine
  transaction links; only the "Technical details" page shows 0.001 ETH.
- B. The record names somebody else's claimed lock (other addresses, another hash lock) as the
  Ethereum leg: still `completed`, the stranger's transactions serve as proof, the receipt names
  the forger as the one paid, and "the secret revealed by the claim" does not open the receipt's
  hash lock.

**Impact.** The receipt is presented to a bank, an accountant or a tax office as "generated from
public blockchain data only ... can be verified by anyone". Its badge and its plain-words summary
can state an exchange that did not take place, for any amount, with real transaction references that
a hurried reader takes as confirmation. A PDF can always be edited by hand; the problem is that the
page itself issues the false statement and its "How to check" section did not tell the reader
which figures must match.

**Patch 01.**
- The Ethereum lock must carry the order's terms (sender and recipient by side, token, amount, hash
  lock) or it is left out, with its events; a mismatching IceRoot lock is reported too.
- The escrow shown is the page's (`m.market.escrow`); a record naming another escrow, or with the same
  address on both sides, gives outcome `not verified` ("NOT VERIFIED" badge, no figures stated as
  fact).
- The secret is shown only if its SHA-256 is the hash lock.
- `problems` lists what could not be confirmed (in the JSON and on the PDF). `verify` (JSON) and a
  fourth "How to check" step (PDF) say that the receipt is self-made and proves nothing by itself, that
  the contract must be the published escrow, that every figure must equal the on-chain records, that
  the hash locks must match and the secret open them, and that the two sides must be different
  addresses.

A self-swap between two addresses of one person, with matching figures, stays possible: no
receipt can tell who owns an address. The new wording tells the reader exactly this.

## WEB8-2 Low (test networks only): the test key is shown before it is saved

**Where.** `web/app.mjs` `ensureTestKey`, lines 269-275 (r10): `keep("testSeedRestored", false);
keep("testSeed", seed);` with both return values ignored, then the key is displayed with its
address, balance, "Backup" and "Send".

**Steps (PoC).** Fill the origin's storage (other data of the origin, or a browser profile that
refuses site storage), press "Key in this tab (test)": an address is shown and nothing says it was
not saved; `localStorage` holds no seed. Reload, press it again: another address.

**Impact.** Test ROOT sent to the first address is lost unless the user happened to press
"download". In the same window, two tabs that both find no seed after the IceRoot core has loaded
each make one; the last write wins, and the other tab goes on showing a key the next load forgets
(the PoC does not rely on this race: Chrome's cache serializes the two loads of the core, so the
window is narrow). `allowTestKey` is false on mainnet, so this is test networks only.

**Patch 02.** The seed is made under a Web Lock (`tidelock-test-key`), re-read inside it, written,
and read back; the key is shown only if the write held, otherwise the key box says why and
nothing is shown to fund. `renderTestKey` warns when the stored seed no longer matches the key on
screen (another tab, cleared storage). The mode buttons now catch the error (it is shown in the box)
instead of leaving an unhandled rejection. Same patch: T-1.

## WEB8-3 Low: an altered config is taken as served; any contract passes as the escrow

**Where.** `web/app.mjs` line 92 (`cfg = await (await fetch("config.json")).json()`), lines 105-106
(escrow: `getCode` not empty). `scripts/build-web.mjs` writes the config's hash only into
`SHA256SUMS`, which the page never reads.

**Steps (PoC).**
1. Change `escrow` in the served `config.json`: the page starts as usual, reading the new escrow's
   code, while `SHA256SUMS` no longer matches.
2. Leave the config but serve a contract at the escrow address that is not an escrow (every call
   reverts): the page starts as usual.

**Impact.** `config.json` decides where the money goes: the escrow every lock is sent to, the token
contracts (a "USDC" that is the attacker's token: the user reveals the secret for worthless tokens
and loses the ROOT), the chain ids, every endpoint. An attacker who can change files on the host
can usually change `app.js` too, so this is defence in depth, but it closes the cheap cases: a
re-hosted copy with "just another config", a host or gateway that rewrites one JSON file, a
deployer's mistake (the address of the token contract, or of another deployment, in `escrow`).

**Patch 04.** The build puts the SHA-256 of the exact `config.json` it writes into `app.js`
(esbuild `define`); the page hashes the served bytes and refuses to start on any difference, so
the hash of `app.js` in `SHA256SUMS` now covers the config. The escrow must also answer `NATIVE()`
with the native-coin marker, which a token or other contract does not. A config change now needs a
rebuild (which the publishing guide already does).

## WEB8-4 Low: the Ethereum endpoints' chain id is never checked

**Where.** `web/app.mjs` lines 100-106 (`readPub` on `cfg.evm.rpcUrl`) and 204-207 (`checkPub` on
`cfg.evm.secondViewRpcUrl`); `ensureChain` checks the wallet only. No `eth_chainId` is sent to
either endpoint (PoC: the request log).

**Steps (PoC).** A page built for Sepolia (11155111) on an endpoint that answers chain 1 starts as
usual; the escrow check passes wherever the escrow has the same address on both chains (one deployer
key, same nonce: the usual case).

**Impact.** On a purchase the lock goes out through the wallet on the right chain; the page then
waits for its receipt on the other chain (`lockIdOf`, 120 s), looks for the lock there for good,
and never shows the refund: the tokens come back only by a manual `refund` call on an explorer
after expiry. On a sale the two views must agree before the secret is revealed, so a single wrong
endpoint blocks the claim (no loss); both endpoints wrong would let a lock on the wrong chain pass
the checks, with the claim then sent on the wallet's chain and the secret public.

**Patch 03.** At start the configured RPC must answer the config's chain id; the pinned second view
must too, before it is used.

## WEB8-5 Low: typed IceRoot addresses are not checksummed

**Where.** `src/protocol.mjs` line 74, `isIceAddress`: `^${hrp}1[bech32 alphabet]{58}$`. Used by
the page for the address the user types (`refreshStart`, `getQuotes`), the Send destination
(`sendTerms`) and the provenance address. IceRoot addresses are bech32m and the IceRoot core refuses
any whose checksum does not verify (`InvalidAddress: the address checksum does not verify`).

**Steps (PoC).** A real testnet address with one character changed passes `isIceAddress` and
enables "Get firm quotes"; `core.htlcLock` to it throws.

**Impact.** On a purchase the user locks the tokens first; the resolver's core then cannot lock ROOT
to the address (`src/resolver/bot.mjs` line 839), and the tokens stay in the escrow until the lock
expires (12 h by default) and are refunded. On a sale the page looks for a lock from the mistyped
address and never finds the user's real one; the ROOT comes back by "Take back" in the desktop
wallet after 8 h. Nothing is lost, money is held up, and the page shows "Waiting…" with no reason.
The Send form is safe already (the core refuses before signing).

**Patch 05.** `isIceAddressChecked` (bech32m, BIP-350) in `src/protocol.mjs`; the page uses it for
every typed address and says "typing error" when it fails. Checked against the core on 200 derived
addresses and 200 one-character typos: no disagreement. `isIceAddress` itself is unchanged (data
signed by a party, and the test fixtures, keep it). The resolver should run the same check before it
quotes (outside this scope).

## WEB8-6 Low: the provenance report hides its gaps and says nothing about how to check it

**Where.** `src/iceroot/api.mjs` `IndexerApi.received` (stops at `max` = 2 000 rows with no
signal); `src/client/report.mjs` `buildProvenance` (`new Date(r.timestamp).toISOString()` and
`BigInt(r.amount.value)` on every row) and `provenanceHtml`.

**Steps (PoC).** An indexer with 2 500 rewards: the report lists 2 000, totals 2 000 ROOT, and
nothing says it is cut. One row with a bad timestamp: no report at all ("Invalid time value"). With
the shipped configs (`links` has no `iceTx`) no credit carries a link, and the report gives the
reader no way to check a credit.

**Impact.** A document meant for a bank understates totals without a word, or cannot be made at all
because of one row. Round 2 reported the first two points (W-11); they are still in r10.

**Patch 06.** `received` marks a cut list (`rows.truncated`); malformed rows are left out and
counted; the report carries `incomplete` (shown at the top of the HTML, and in the page's hint) and
a `verify` note: made on the holder's device from one indexer, each credit checkable by its
transaction id and height, and the "swaps made from this device" table is the device's own record.
Reading the credits from more than one indexer remains a recommendation.

---

## Theoretical and inherent

**T-1 (patched in 02).** `swaps()` returns whatever is stored. One `null` or a record without
`request` (written by an older version in another tab, another app on the origin, a hand edit)
makes `renderHistory` throw: the page stops at start ("Could not start: Cannot read properties of
null"), and `save()` throws after it has written, so no swap of this browser can be claimed or
refunded through the page. The page itself never writes such a record. Patch 02 reads records
defensively and lists one it cannot show as "unreadable" without stopping.

**T-2. CSP.** The generated policy is complete: every host the page connects to is in it and no
other (`checks-that-hold`: a fetch and a WebSocket to an unlisted host are blocked; `default-src
'self'` covers frames, workers and media; `base-uri`, `form-action` and `object-src` are `'none'`).
It is a weak barrier against an injected script all the same: the board relays it must allow are
public Nostr relays where anyone can publish and read, so a script could post the secrets there,
and navigation, WebRTC and DNS prefetch are outside `connect-src`. No injection was found (below),
so this stays theoretical. Adding `require-trusted-types-for 'script'` to the policy would make any
future DOM-string sink fail closed.

**T-3. Opened by another site.** A page that opens Tidelock with `window.open` keeps a handle to it
and can later send that tab to a clone at a lookalike address, while the user believes it is the tab
they have been using. A meta CSP cannot set `Cross-Origin-Opener-Policy`; a host that can send
headers should send `Cross-Origin-Opener-Policy: same-origin` (and `X-Frame-Options: DENY`). Users
should open the page from a bookmark or by typing its name.

**T-4. Root of a shared origin.** The page refuses paths other than `/` and `/index.html`, which
defeats path gateways. It cannot see whether the same origin serves other sites under other paths
(a user site with project pages under it, a host that maps several projects into one origin). The
publishing guide should say: publish only on an origin of its own (an ENS name, a subdomain
gateway, a dedicated domain).

**T-5. Whoever controls the name controls the storage.** On `name.eth.limo` every version of the
page shares one origin and its secrets. Whoever sets the ENS content hash (the multisig), or the
gateway that resolves it, serves code with access to every stored secret and test key. Inherent to
hosting; the backup file stays the user's own copy.

**T-6. Telling a clone from the page, and a receipt from a forgery.** The page cannot prove its own
origin: a clone can change everything, including any badge it shows. What a user can check: the
address bar (the published ENS name, or the published CID on a subdomain gateway), and the contract
address in the wallet's prompt for a lock, approve or claim, which must be the published escrow.
With patch 04, a clone that changes only the config no longer starts. For receipts, see WEB8-1:
after patch 01 the receipt says which on-chain facts make it true, and that it proves nothing
otherwise. Showing the escrow address in the page footer, next to the network name, would help a
user compare it with the wallet prompt (not patched).

**T-7. Display.** Resolver names keep only letters, digits, spaces and `_ . -` (round 2 W-8 fixed),
but any script's letters, so a name can imitate another with homoglyphs; the address follows the
name in the list, and nothing is decided on the name. The Send confirmation shows the amount and the
fee with 6 decimals (`rootFmt`): an amount below 0.000001 ROOT reads "0 ROOT".

## What held

- **No script injection.** Every field from relays, board events, quotes, names, stored records,
  backups and the chain reaches the DOM through `el()` (`textContent` / `createTextNode`); there is no
  `innerHTML`, `eval` or inline handler, and the page reads no URL parameter or fragment.
  `checks-that-hold`: a stored record and a backup file full of markup are shown as text, with no
  element created, no script run and no dialog.
- **Downloaded documents.** The PDF writer escapes `\`, `(`, `)` and maps every non-printable or
  non-WinAnsi character to `?` (no stream or object injection); link annotations take `http(s)` only.
  The provenance HTML escapes every value; its link templates come from the (now pinned) config only.
- **Frames and shared origins.** The page does not start inside any frame (same-origin included) or
  at a path of a shared origin, and stores nothing there (`checks-that-hold`).
- **Wallet prompts.** The approve is for the exact token amount, to the escrow, and only when the
  allowance is short; a claim or refund pays the lock's recipient or sender fixed on chain, whichever
  account submits it; `ensureChain` runs before every action and viem checks the wallet's chain again
  before sending; an account change in the wallet reloads the page.
- **Restore and Send.** A swap backup is restored only with its quote signature verified and the
  user's lock found on chain with its terms; nothing in storage is overwritten. Every address shown in
  the restore and Send confirmations has passed a strict ASCII pattern, so lookalike or bidi characters
  cannot appear there; the Send destination is refused by the core if its checksum fails. One transfer
  at a time; the fees of unfinished swaps are kept back.
- **Storage.** `save()` refuses to move funds on a record it could not write; one tab drives a swap at
  a time (Web Locks); facts that only become true are merged, never lost, across tabs.

## Notes for the next round

- The mainnet config is not launch-ready and the page refuses it as shipped: `escrow` is 0x0,
  `genesisHash` is a placeholder, and it lists one IceRoot relay with `minRelays: 2`.
- Not covered here: a real wallet extension's prompts (a stub wallet was used), and the full browser
  swap (`scripts/browser-e2e.mjs`, which needs the devnet).
