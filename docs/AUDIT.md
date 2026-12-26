# Adversarial review

Six reviews attacked the code on local networks (an IceRoot devnet, an in-process Ethereum node,
a local board relay), each from one side:

| Review | Attacker | Folder |
|---|---|---|
| Escrow contract | anyone calling the contract, hostile tokens and receivers | `audit/escrow/` |
| Resolver against user | a dishonest resolver, and the relays it may run | `audit/resolver-vs-user/` |
| User against resolver | dishonest users, alone or with many free keys | `audit/user-vs-resolver/` |
| Board and signatures | anyone on the board, a hostile relay or client | `audit/board/` |
| IceRoot side | hostile or stale IceRoot API relays, tampered signer | `audit/iceroot/` |
| Live simulation | honest and dishonest users and resolvers at once, with faults | `audit/sim/` |

Each review wrote a proof-of-concept test per finding against the code before the fixes. Each PoC
asserts the bad behaviour, so after the fixes it fails at the step that showed the problem. The
regression tests that keep the fixes in place are in `test/` (`npm test`).

## Findings and fixes

| # | Severity | Finding | Fix |
|---|---|---|---|
| C-1 | Critical | Two requests with the same hash lock, sent together, could both be quoted (the check and the reservation were separated by network calls); one user lock then backed two resolver locks, and the resolver paid twice | The hash lock and the inventory are reserved before the first network call and released if no quote is made; one lock id can back one swap only |
| H-1 | High | A lock id named by the resolver on the board was kept without checking it belonged to the swap: a false "claimed", and no refund ever offered | A named lock is a hint: accepted only with the swap's hash lock, from the resolver, for the user; the user's own refund is checked on every step |
| H-2 | High | On a purchase the app said "Done" when the resolver claimed the user's tokens, not when the user's ROOT claim landed, and a dropped claim was never sent again | Done only when the ROOT lock for the user is claimed on every relay in a final block; once the secret is out, the claim is sent again until it lands |
| H-3 | High | Only a lock's terms were compared across IceRoot relays; the tip, finality, the lock's state and where a claim went came from the first relay alone | Status and locks are read from every relay and must agree (state, heights and secret included); highest tip for time left, lowest as the base of an expiry, lowest finalized height; claims go to every relay; mainnet needs two relays |
| H-4 | High | The relay's fee schedule set the fee of every signed IceRoot transaction, with no bound (a 10 ROOT lock paid 519 ROOT on devnet) | Nothing is signed above `ice.maxFee` (default 5 ROOT) |
| H-5 | High | Quotes nobody took could reserve the whole inventory, from free board keys, at no cost | Untaken quotes may hold at most half the inventory; later replaced by proof of funds (see R-6) |
| H-6 | High | The board relay did not limit REQ messages; a reused subscription id also skipped the cap | REQ messages count against a per-client budget |
| H-7 | High | Behind a proxy the relay trusted the client-supplied left entry of X-Forwarded-For, so one host could open unlimited connections | Only the proxy's own (last) entry is trusted; a total connection cap as a backstop |
| M-1 | Medium | Relay status and lock fields were not validated: NaN, null or a finalized height above the tip counted as final; another chain or an unsynced node was accepted | Status and lock answers are validated; finality fails closed; chain, genesis, sync and recency are checked |
| M-2 | Medium | On-chain lock discovery read only the first 100 open locks, so dust locks could hide a real one | Every page is read |
| M-3 | Medium | The user's lock expiry came from one relay's tip, with no upper bound | Expiry counted from the lowest tip; a tip above the slots since the network's epoch is refused |
| M-4 | Medium | A quote was honoured about 20 minutes past its validity | Honoured until two minutes after its validity |
| M-5 | Medium | A quote's inventory was released before the quote stopped being honoured, so the same inventory could be quoted twice | A quote reserves inventory for exactly as long as it is honoured |
| M-6 | Medium | The IceRoot address that receives ROOT on a purchase was never screened | Screened against the resolver's own IceRoot list (`risk.iceListFile`); no public IceRoot source exists yet |
| M-7 | Medium | The relay's event budget was per connection, and its file grew without bound between compactions | Budget per client address and in total; the file is compacted after 5 000 appends |
| M-8 | Medium | The resolver's spam limits keyed on values a requester mints freely (board key, hash lock) | A global quote budget, then proof of funds and a proof of work per request (see R-6) |
| L-1 | Low | A malformed announcement crashed a Node client | Malformed entries are ignored; async board handlers cannot end the process |
| L-2 | Low | A firm quote was not bounded by the resolver's own announced price | Quotes more than 1 % worse are dropped; a request may carry the user's limit |
| L-3 | Low | A claim refused for the fee still handed the secret to the relay | The fee balance is checked before a claim is signed |
| L-4 | Low | The Node loader checked the signer module against the sums file beside it, not the pinned value | Checked against the value in the code |
| L-5 | Low | A party that a token stops paying (a blocklist) had its funds stuck | `claimTo` / `refundTo`, callable by that party only |
| L-6 | Low | ETH credited to a contract that needs more gas to receive it, and cannot withdraw, was stuck | `pushNativeCredit`: anyone may push a credit to its owner with full gas |
| L-7 | Low | The example configuration used 3 Ethereum confirmations before locking ROOT | 12 by default |
| L-8 | Low | A resolver could date its own registry entry 15 minutes ahead and block its own updates | 60 seconds ahead at most for registry entries |
| L-9 | Low | The signed quote binds the IceRoot network only through the request id | Accepted: the request id commits to the network |

Info notes also fixed: an oracle answer that is not a valid bool fails closed; recipients that
would burn funds (the native marker, an accepted token) are refused; resolver names are stripped of
control and bidirectional characters; a lock with no asset id is not taken for ROOT. Accepted as
they are: the per-lock cap is not a cap on total exposure; a receiver returning large data makes a
claim cost more gas (bounded); the resolver's own expiry uses its clock, in the safe direction.

## What held up

- No way was found to take funds from the escrow, pay a lock twice, or pay anyone but the
  recipient (claim) or the sender (refund). A fuzz test ran 2 000 random sequences (36 111 steps)
  of locks, claims, refunds, withdrawals and time jumps with ETH and several token kinds, with the
  invariants checked after every step, and 1 356 re-entry attempts; it found three deliberately
  broken copies of the contract within 300 sequences each.
- Signatures, the binding of a resolver's board key to its Ethereum key, and the separation of
  the signed messages held: no quote or registry entry could be forged, replayed in another
  context or attributed to another resolver.
- Quotes with any field different from the request, locks in another contract, short expiries,
  fee-on-transfer tokens, sanctioned senders, mismatched assets, senders or recipients, transaction
  replay on another network, copying the secret from the mempool, amount parsing, script injection
  into the page or the receipts, and the browser's signer loading were all refused.
- IceRoot accepts 32-byte secrets only, like the escrow, so one secret always opens both sides.

## Still to do before mainnet

A final review of the escrow and the resolver by an independent team; a public test on the testnet;
at least two independent IceRoot API relays for the mainnet configuration; a public IceRoot screening
source if one appears.

## Second round

A second, harder round attacked the fixed code: a red team aiming at the fixes themselves,
an economic attacker, the web page and its supply chain, chain-level attacks (reorganizations,
censorship, timing) and fuzzing of both state machines. Its folders are in `audit2/`. All of them
finished; the live simulation (`audit/sim/`) ran 53 rounds over 73 minutes against the third version
with 120 honest users, 59 dishonest ones, a dishonest resolver and 26 injected faults (kills during
a lock, relay restarts, time jumps): no honest party ended worse off than "completed at the quoted
price" or "refunded in full", and the honest resolver lost nothing. The same kill-during-a-lock fault
caused a double lock on every try against the first version, and none against the third.

| # | Severity | Finding | Fix |
|---|---|---|---|
| R-1 | High | A take naming a lock that never appears held inventory for good | Inventory is released once the lock could no longer be honoured; until a matching lock is seen, the quote counts as untaken |
| R-2 | High | One IceRoot relay down or behind stopped the resolver's own claim | Claims and refunds, which the chain guards itself, need only one relay that answers; agreement stays required before locking |
| R-3 | High | Lock recovery after an RPC error or a restart could send a second lock | The lock is sent with a recorded nonce; it is never sent again while that nonce may still be pending |
| R-4 | High | A lock signed in advance and broadcast later (a free option on the price) was still funded | A lock made after the quote could be taken is not funded; the price is checked again before funding (`repriceToleranceBps`, 3 %) |
| R-5 | High | One HTTP price source decided the quotes | Several sources, median, freshness, agreement and jump bounds |
| R-6 | High | Request budgets could be used up with free keys and made-up addresses | A quote needs proof of funds (the user holds what it would lock), at most two open quotes per paying address, and a small proof of work per request |
| R-7 | High | The page simulated the claim through RPC nodes, handing them the secret | No simulation: every condition of the claim is checked from chain state without the secret |
| R-8 | High | Secrets in an origin shared with other sites (path IPFS gateways, frames) | The page refuses to run in a frame or on a path-style gateway |
| R-9 | Medium | A take naming another swap's lock blocked that swap | A lock id is held only by the swap whose order it matches |
| R-10 | Medium | A purchase retried after a wallet error could lock a second time with the same secret | A retry first looks for the earlier lock and continues with it |
| R-11 | Medium | The secret was marked public before the wallet was asked, or not saved before a claim went out | Saved as public before the wallet is asked; a refusal in the wallet puts it back |
| R-12 | Medium | The test-key signer referred to a missing variable | Fixed |
| R-13 | Medium | The page did not check that the escrow is a contract; it allowed connections anywhere | It refuses an escrow without code; the build limits connections to the configured hosts |
| R-14 | Medium | The relay's total budget was charged before events were verified | Charged only for valid events |
| R-15 | Low | Resolver names could imitate addresses and badges; quotes for a side never announced skipped the price bound | Names are letters, digits and a few marks; such quotes are dropped |
| R-16 | Low | claimTo / refundTo accepted payees that burn funds | The same payee checks as for a lock's recipient |

Chain-level review (reorganizations, censorship, gas, clock and block-rate differences between the
chains), with its timing table in `audit2/chain/timing.md`:

| # | Severity | Finding | Fix |
|---|---|---|---|
| C-1 | High | On a purchase the ROOT lock ends at a height and the token lock at a time: a slow or stalled IceRoot let the user refund the tokens and still claim the ROOT | The resolver locks ROOT only when the token lock outlasts it with IceRoot 1.5x slower than its slots plus a 4 h stall (`blockRateFactor`, `stallSeconds`); the user's token lock is now 12 h |
| C-2 | High | After the reveal, the user's ROOT claim on a purchase still needed every relay to agree | After the reveal any relay that answers is enough, and the claim is sent every 30 s until it lands, with no cap |
| C-3 | High | An Ethereum claim kept out by a rise in gas prices was never repriced | Replaced with the same nonce and fees 25 % higher each time, the max fee at least twice the base fee |
| C-4 | Medium | Few Ethereum confirmations before acting | 12 by default for resolvers, 64 in the mainnet page configuration |
| C-5 | Medium | The user revealed on IceRoot with only 150 blocks left | 450 blocks (about 1 h); the reveal margin on Ethereum is 60 min |
| C-6 | Low | A resolver clock running fast lengthened its own lock | Expiries are counted from the latest block's time |
| C-7 | Low | Refunds on IceRoot were sent once | Sent again every two minutes until the lock reads refunded |

Fuzzing of both state machines (`audit2/fuzz/`: 7 000 client runs, about 166 000 steps, and 80
resolver runs with 260 restarts, on the second and third versions) found, besides problems the
other reviews also found:

| # | Severity | Finding | Fix |
|---|---|---|---|
| F-1 | High | After a claim that did not land, a sale's resend waited for every relay to agree | When the relays disagree or one is down, a claim with the secret out and the user's own refund go ahead on any relay that answers |
| F-2 | High | A resolver restarted from an older state file funded a swap a second time | Before every lock the resolver searches the chain for its own earlier lock with that hash lock and adopts it; the state file keeps a backup copy |
| F-3 | Medium | A relay error while looking for the resolver's lock stopped a purchase before its refund | That lookup can no longer stop the refund |
| F-4 | Medium | A dropped refund was never sent again; an Ethereum refund was reported without checking its receipt | Refunds are sent again until they land, and checked |
| F-5 | Medium | A take whose lock can never pass the checks held inventory | Released once the quote can no longer be taken |
| F-6 | Medium | A state file that did not parse stopped the resolver; a throw in a step ended its loop | Falls back to the backup copy; no step can end the loop |
| F-7 | Low | The release of a never-seen lock could drop a real lock that had no agreed read yet | Released only if no relay shows a lock |
| F-8 | Low | A signer error counted as "secret not sent" by default | Counted as sent unless the signer says nothing left the device |
| F-9 | Info | Claim margins counted on a tip up to 10 minutes old | A tip older than 2 minutes is refused |

Simulation findings, fixed: the board connection did not reconnect after a relay outage that
raised only an error (it now retries on error as on close); requests sent at the same moment could
pass the limit of two open quotes per address (requests being quoted now count); a restarted
resolver answered requests from before the restart (only the last two minutes now); a paid seller
was not offered its own refund if the resolver never took the ROOT (it is now). IceRoot reads are
reused for a few seconds and rate-limit answers are retried with a back-off, so a resolver stays
within public relays' request limits.

Still open: anyone with real funds can keep a resolver's quotes busy for a few minutes at a time.
The full answer is a small refundable deposit with each request, kept when no lock follows; it is a
protocol change to design before mainnet. The minimum order in the example configuration is 250
ROOT, so that IceRoot fees stay small next to an order.

## Third and fourth rounds

Two further rounds attacked the fourth and fifth versions: a red team on the user side, an
operations review of the resolver (restarts, backups, relays, settings), a model checker of both
state machines, a dedicated escrow review, a chaos campaign (82 minutes, 82 rounds, 102 malicious
actors, 2 dishonest resolvers and 50 injected faults: kills during a lock, reorganizations,
censorship, gas spikes, lying, stale and withholding relays, restores from an old backup), and a
regression hunt on the fixes. During the campaign honest resolvers lost nothing.

| # | Severity | Finding | Fix |
|---|---|---|---|
| A-1 | High | A sale revealed the secret on the strength of one Ethereum RPC; the second view was optional | Mainnet requires the wallet's own node as a second view before the reveal (`evm.requireSecondView`) |
| A-2 | High | A purchase is confirmed only by the IceRoot relays the user configured: if all of them are the attacker's, the user can be fooled | Accepted as the trust model: mainnet requires two independent relays (`ice.minRelays`), documented as the condition |
| A-3 | Medium | The Ethereum claim nonce came once from the configured RPC and was reused | Read from the wallet's node, and again whenever the previous claim is no longer pending |
| A-4 | Medium | The "any relay" reads skipped the minimum number of relays | They enforce it too |
| U-1 | High | A claim cancelled in the wallet counted as paid, and later claims reused a nonce the node refused | A transaction that took the claim's nonce counts only if it was the same claim repriced; the nonce is read again |
| U-2 | High | Claim fees came only from the configured RPC, so a lying RPC could price the claim out of every block | Fees from the RPC and the wallet's node, the higher used, a floor of 0.1 gwei, and real 25 % bumps |
| U-3 | High | A reload during the wait and one refusal could mark a broadcast secret as private again; a purchase's IceRoot claim was not saved before it went out | Every ask is counted and saved first; the claim is saved before the wait; private again only if every ask was refused |
| U-4 | High | After the reveal, one lying relay could end a purchase as completed or a sale as refunded | Completion and refund still need every relay to agree; only claims and refunds may go ahead on one relay |
| U-5 | Medium | Two tabs on one swap could overwrite the saved reveal | A record is never saved over a newer one; one tab per swap |
| U-6 | Medium | The shared-origin refusal could be bypassed with an encoded or doubled path | The page checks the decoded path and requires its own origin |
| U-7 | Medium | The claim's nonce could replace another pending transaction | The highest pending count across the RPC and the wallet's node |
| U-8 | Medium | A purchase lock was not saved before it was sent | Saved first |
| U-9 | Medium | One board relay could freeze the page and grow saved records without bound | Per-relay budgets and bounded records |
| U-10 | Low | Storage errors were ignored | A failed save stops the step and is shown |
| U-11 | Low | The connection policy accepted wildcards, hidden hosts and unencrypted endpoints | Only exact https and wss hosts (http and ws on this machine only) |
| U-12 | Low | The receipt's IceRoot side rested on one relay; a long field froze the PDF writer | Read across relays and checked against the order; long fields wrapped in linear time |
| M-1 | High | On a purchase, one relay answering "not found" for the resolver's own ROOT lock hid the user's claim, so the resolver never claimed the tokens | The resolver looks for the claim and its secret on every relay; one relay's "not found" no longer hides it |
| M-2 | High | The resolver ended a swap on one relay's answer while the honest relays failed for a moment | Terminal states are taken only from every relay's agreed read |
| M-3 | Medium | One relay answering "not found" stopped the user's own refund | Every relay is asked whether one shows the expiry final |
| M-4 | Low | The margin checks counted from a tip up to 15 blocks old | The tip's age is added to the margins |
| O-1 | High | The first IceRoot relay alone supplied the nonce, configuration and fee for claims and refunds | Taken from the first relay that answers |
| O-2 | High | A missing state file started the resolver empty, without a word | It refuses to start unless a backup is restored or the run is marked as the first (`RESOLVER_FIRST_RUN=1`) |
| O-3 | High | After a restart from an older state, the search for an earlier ROOT lock saw only open locks | It reads locks in every state |
| O-4 | High | Two processes could share one state file | A lock file allows one process per state file |
| O-5 | High | A sale was funded even when the ROOT claim could not be signed under the fee ceiling | The claim is test-signed before the tokens are locked |
| O-6 | High | One hung or rate-limited relay froze the whole loop | Deadlines per step, and a back-off shared by every request to that relay |
| O-7 | High | Floods of take events and copies cost a signature check each | Duplicates and events outside a subscription are dropped before any signature check |
| O-8 | High | A screening setting could name the resolver's own key, which was then sent to the screening service | Refused at start |
| O-9 | High | The resolver ignored the minimum number of relays and accepted one relay listed twice | Checked at start |
| O-10 | Medium | A failed state write stopped claims | Claims never wait on a state write |
| O-11 | Medium | Two in-memory structures grew without bound under a flood | Bounded |
| O-12 | Medium | A board relay could write fake lines into the log and fill the disk | Messages from relays are cleaned and bounded |
| O-13 | Medium | Unsafe settings started silently | Refused at start, unless named in `unsafeOk` on a test network |
| O-14 | Low | The seed file was not git-ignored and could only come from the environment | Ignored by git, and read from a file with checked permissions |
| A2-1 | High | The resolver took the nonce for its claims and refunds from the first relay that answered, outside any agreement | The nonce must be the same on every relay that answers, and is never taken from one relay alone |
| A2-2 | High | The "second view" required on mainnet could be the same endpoint as the configured RPC | It is a pinned, separate endpoint (`evm.secondViewRpcUrl`) that must differ from `evm.rpcUrl` |
| A2-3 | High | The Ethereum claim nonce was the highest pending count of two views, so a lying RPC could push it into a gap | The nonce comes from one trusted view (the wallet's account), never the highest of two |
| A2-4 | Medium | The stale-tip margin read a setting that is never set | It uses the same staleness limit as the status check |

Escrow review:

| # | Severity | Finding | Fix |
|---|---|---|---|
| E-1 | High | A lock with the hash of the all-zero secret could be opened by anyone who guessed it | Refused at lock time (`ZERO_SECRET_HASH`) |
| E-2 | Medium | `claimTo` / `refundTo` could pay a screened (sanctioned) address | Redirects are screened like the parties |
| E-3 | Medium | A push of native credit could be starved of gas by the caller | Fixed gas for the receiver (1 000 000) and a check that the call can give it all |
| E-4 | Medium | A payout of a token that changed behaviour after deployment could close a lock without paying | The escrow checks its own balance drops by exactly the amount paid |
| E-5 | Low | Hygiene: event fields, comments, checks ordering | Applied except one cosmetic change to event fields |
| E-6 | Low | A receiver could answer a native payment with a very large reply, raising the caller's gas (static analysis, "return bomb") | Native coin is sent without copying any reply |

Targeted reproductions of the chaos campaign (`audit5/chaos/scenario.mjs`), each one swap on a real
IceRoot devnet with two honest resolvers:

| # | Severity | Finding | Fix |
|---|---|---|---|
| S-1 | High | A relay reporting the user's ROOT lock as claimed while the other was down made the resolver record "already claimed" and never claim | "Already closed" is taken only from every relay's agreed read at a final height |
| S-2 | High | A stop between the two renames of the state file left the file missing and the resolver started empty | The previous copy is kept by a hard link and the file replaced in one rename, so it is never missing; a missing file with a backup present refuses to start |
| S-3 | High | A reorganization dropped the resolver's Ethereum claim after the swap was marked done | A purchase ends only when the claim is past the confirmation depth; a claim that disappears is sent again |
| S-4 | High | A reorganization dropped the user's Ethereum claim after the page reported "completed" | "Completed" waits for the confirmation depth; a dropped claim is sent again |

The campaign's two other alerts were mistakes of the test itself: its "wrong token" sale made a
correct ROOT lock, and its quote cap counted a ROOT address and an Ethereum address as one payer.
The cap stays per paying address: counting an address that is only named would let anyone use up a
stranger's quotes.

Fifth round, against the sixth version: an external-style audit, a model check (109 826 788
states), the four reproductions above and a second chaos campaign, plus Slither and Mythril on the
escrow.

| # | Severity | Finding | Fix |
|---|---|---|---|
| X-1 | High | A step slower than its time limit kept running while the next pass started the same swap, so both could lock (two locks for one hash lock) | One run per swap at a time; a step that ran too long checks again before locking |
| X-2 | High | The search for an earlier ROOT lock after a restore saw only open locks (the node lists no others), so a lock the user had already claimed was made again | An append-only journal of every ROOT lock the resolver signs, kept next to the state file and checked before any lock |
| X-3 | High | The resolver's claims used the lowest nonce any relay reported, so one lying relay anywhere in its list made every claim invalid | Claims and refunds are signed once per relay, each with that relay's own account data, and sent to every relay |
| X-4 | High | The page built IceRoot transactions from its first relay's data; a resolver running that relay could take the secret from claims that never land | The same: one signed transaction per relay |
| X-5 | Medium | IceRoot accepts a claim while its finalized height is below the expiry, so a finality stall lengthens a ROOT lock | No ROOT is locked while finality is unknown or more than 150 blocks behind (`ice.maxFinalityLagBlocks`) |
| X-6 | Medium | Reveal, funding and "claim final" were decided at exactly the confirmation depth, so a reorganization of that depth undid them | Every Ethereum decision waits one block past `minConfirmations` |
| X-7 | Low | Refunds counted as final one block deep | Refunds wait for the same depth as claims and are sent again if dropped |
| X-8 | Low | Funding could start while one of the resolver's own transactions for that swap was still pending | Funding waits for it |

Regression hunt on the sixth version (116 earlier proofs of concept re-run: 85 fixed, 9 obsolete,
the rest listed below or needing a devnet) and the second chaos campaign:

| # | Severity | Finding | Fix |
|---|---|---|---|
| G-1 | High | The state file's lock was never released after a crash, a kill or a failed start, so every restart refused until someone removed it | A lock left by a process that no longer runs is taken over; a start that fails gives it back |
| G-2 | Medium | On a sale, a fallback read from one relay could end the swap as refunded while the user's lock was open | That read is marked single-relay and never ends a swap |
| G-3 | Medium | On a purchase, one relay saying "claimed" blocked the refund of the user's expired token lock | The expired token lock is refunded first |
| G-4 | Medium | A purchase whose token lock was claimed by another transaction was closed without a depth check | Closed only past the confirmation depth |
| G-5 | Medium | On mainnet the claim nonce came from a public node that cannot see the wallet's own pending transactions | The nonce comes from the wallet's own provider |
| G-6 | Medium | The shipped page was older than the source | Rebuilt; the release checks the build against the source |
| G-7 | Low | Steps of several swaps could read the same Ethereum nonce; one transaction was refused and retried | Ethereum writes go out one at a time |
| G-8 | Low | `127.0.0.1` and `localhost` counted as two relays; the staleness limit had no bound | Counted as one; the limit must be 10 to 600 s |

Second chaos campaign on the sixth version: 62 minutes, 53 rounds, 152 actors, 33 faults, no
violation. Honest resolvers lost nothing (53 completed, 11 refunded, 14 still open at the stop);
the escrow held exactly its open locks at all 77 checks. The four reproductions S-1 to S-4 no
longer lose funds, and the end-to-end run passed all six steps.

Final version: the four reproductions S-1 to S-4 again lose nothing (a stale state-file lock is now
taken over without any manual step), and the end-to-end run on a real IceRoot devnet passes all six
steps (`docs/e2e-run.txt`).

Third chaos campaign, on the final version: 45 minutes of rounds plus a 40-minute drain, 68 rounds,
203 actors, 40 injected faults. Honest users never ended worse off (40 completed at the quoted
amounts, 7 refunded in full); the escrow matched its open locks at all 131 checks; a stale state
lock was taken over at every restart (10 of 10). One loss to a resolver:

| # | Severity | Finding | Fix |
|---|---|---|---|
| C-1 | Medium | A resolver restarted from a ten-minute-old copy of its state forgot a purchase it had funded: the buyer claimed the ROOT, the resolver never claimed the buyer's tokens | At start, every swap missing from the state is rebuilt from the ROOT-lock journal (purchases) and the escrow's lock events (sales) |

Restoring from a backup and sending from the test key (added after the public test on Sepolia):
a backup file is treated as untrusted input. A swap is restored only when the user's own lock is
found on chain with exactly the file's terms (sender, recipient, amount, token, hash lock), and
the swap starts again from that lock, so a file cannot redirect a claim or a refund or start a new
lock; the secret must hash to the hash lock; nothing already in the browser (a swap or another test
key) is replaced. `test/restore.test.mjs` refuses forged, tampered and mismatched backups. A transfer
from the test key is signed once, from a nonce every relay agrees on, after a check of balance and
fee and a confirmation.

A dedicated review then attacked these two features (`audit6/restore/`):

| # | Severity | Finding | Fix |
|---|---|---|---|
| B-1 | Medium | A restored swap whose lock was already claimed (the usual case: claim sent, then the device lost) treated a public secret as private, so the page could wait instead of claiming in time | The secret counts as public whenever the user's lock is claimed on chain |
| B-2 | Low | The restore copied whole request and quote objects from the file (a forged screening result could appear on the receipt; odd types and times were kept) | The record is rebuilt field by field with checked types; terms come from the checks and the configuration |
| B-3 | Low | A restore could overwrite a record another tab saved while the restore was being checked | Checked again just before saving |
| B-4 | Low | Someone else's test key could be installed in a fresh browser and used for new swaps | A restored key is marked, warned about, and can only finish its own swaps and send; never accepted where test keys are off |
| B-5 | Low | Two quick sends could both land (two nonces) | One send at a time; refused while a transaction from the key is pending |
| B-6 | Low | "Max" could take the fee a purchase still needs for its claim | Refused while a purchase with this key has its secret out; fees kept for other open swaps |

Seventh round, a regression hunt on everything changed since the sixth version (`audit7/regressions/`;
147 earlier proofs of concept re-run, none regressed). The restore now also requires the quote's
signature by its resolver over every term, binding what the user's lock alone does not prove.

| # | Severity | Finding | Fix |
|---|---|---|---|
| N-1 | Medium | The start-up recovery (C-1) read IceRoot once per pair of old lock and incoming lock, so after months of trading, or with dust locks sent to the resolver, a start took minutes with no claim or refund going out | Incoming locks are indexed by hash lock; the cost no longer multiplies |
| N-2 | Medium | After a state rollback, purchase recovery followed the first escrow lock with the journaled hash lock, whoever sent it: a 1-wei decoy could be claimed instead of the real lock | Every open lock with the hash lock becomes its own recovered swap, so the real one is claimed and decoys are only a gain |
| N-3 | Medium | The same on the sale side with a decoy ROOT lock | The same fix |
| N-4 | Medium | Recovery ran once and one failed read, or one relay answering "not found", dropped the swap for good | Read from every relay, "refunded" only when every relay agrees, and re-run until a pass reads everything |
| N-5 | Low | A purchase whose ROOT lock was final but too close to expiry showed no reason, and a lost purchase kept saying "nothing is wrong" | The reason is said in words; a lost purchase ends as "failed", on every relay's agreed read |
| N-6 | Low | Such a lost purchase blocked sending from its test key forever | Failed swaps no longer count |

Eighth round, against the seventh version: a fresh-eyes adversary that first wrote the protocol's
invariants from the documentation and then property-tested and fuzzed the code against them, with
economic and griefing attacks (`audit8/invariants/`), and an attacker of the web page
(`audit8/web/`). Timing between the chains (20 000 random cases per property, with IceRoot 1.5 times
slower plus a 4 h stall), reveal margins, units and rounding, replay across markets and chains, and
the escrow's exact-second and exact-unit boundaries all held; no script injection was found.

| # | Severity | Finding | Fix |
|---|---|---|---|
| I-1 | High | If the wallet broadcast a lock and then reported an error, the page let the user take another quote; a second lock with the same secret could go out while the first was pending (a dishonest resolver could then claim one without locking) | No second lock while a transaction from the account may be pending, on either chain |
| I-2 | High (availability) | Tiny locks in the wrong token or asset counted as matching a quote, fell outside the inventory and per-address caps, and were never released: four dust locks froze almost all of a resolver's ROOT for days | A lock counts only when every term matches, token and asset included |
| I-3 | Medium | With two resolver processes sharing one IceRoot key (for example an old and a new escrow), one sale lock could be paid twice | Use one IceRoot key per resolver process (documented); a shared claim record is prepared for later |
| I-4 | Medium | A request can name someone else's address as payer and use up that address's two-quote allowance (no funds at risk) | Accepted for now: signing requests by the paying address costs a wallet prompt per purchase and does not fit IceRoot signatures in a board message |
| I-5 | Medium | With two price sources the "median" was the higher one, and timestamps in other formats counted as fresh, so a frozen or slightly high feed could pass | Even medians, strict timestamps, and the price re-check before funding always applies |
| I-6 | Low | The board relay accepted filters of any length | Filter values are capped |
| I-7 | Info | Pure protocol checks accepted NaN or objects where numbers belong (nothing reached them that way) | They fail closed |
| W-1 | Medium | A receipt's figures came from the browser's own record, so a user could print "completed" for amounts that never moved | The receipt checks both legs on chain against the order and the secret against the hash lock, marks anything else "NOT VERIFIED", and says how to check it |
| W-2 | Low | The test key could be shown before its seed was saved | Created under a lock and shown only once saved and read back |
| W-3 | Low | An edited configuration file was used as served | The build pins the configuration's hash into the page; the escrow must also answer as the Tidelock escrow |
| W-4 | Low | The page never asked its Ethereum endpoints which chain they serve | Both must report the configured chain |
| W-5 | Low | Typed IceRoot addresses were only pattern-checked | Their checksum is verified |
| W-6 | Low | The provenance report could stop or truncate silently | It says when its list was cut and how to verify it |

Fourth chaos campaign, on the seventh version, aimed at the start-up recovery (`audit8/chaos/`): 60
minutes of rounds and an 85-minute drain, 91 rounds, 268 actors, 67 faults, 22 state rollbacks (12 of
them after decoy and dust-flood attacks, up to 730 dust locks per resolver; start-ups took 9 s at
most). Honest resolvers and honest users lost nothing; the escrow equalled its open locks at all 234
checks. Targeted reproductions then found three ways a rollback could still cost an honest resolver
a whole swap:

| # | Severity | Finding | Fix |
|---|---|---|---|
| F-1 | Medium | A state restored from before the resolver's own lock ran the checks for a new lock first and, once time was short, waited forever or closed the swap, never adopting the lock it had already made | Its own earlier lock is adopted before any check that can refuse or close the swap |
| F-2 | Medium | Recovery stopped after one complete pass, so a lock still pending during the restore that landed later was never followed | The journal names the user's lock on both sides; a journaled lock not yet visible is watched until it lands; new escrow events are read every pass |
| F-3 | Medium | Sale recovery relied on the listing of open locks sent to the resolver (read only up to 5 000), so 5 200 dust locks hid the real one | The user's lock is read directly by its id from the journal |
| F-4 | Low | Decoy locks were claimed one by one at the resolver's cost, ahead of the real lock | The real lock comes first |
| F-5 | Low | Recovered swaps were keyed by a short prefix of the lock id | Whole ids |

Ninth round, against the eighth version: an attacker of the newest fixes and code (`audit9/newcode/`,
rebased onto the rewritten recovery in `audit9/newcode-rebased/`) and a differential check of the
timing rules against IceRoot's hash-lock rule (`audit9/mutation/`).

| # | Severity | Finding | Fix |
|---|---|---|---|
| J-1 | High | A state copy taken between a quote and the resolver's lock made recovery skip the lock, and a lock needing only the resolver's own refund was never followed (needs a state rollback) | Own earlier locks are adopted first (F-1); recovery also follows swaps that only need the resolver's refund |
| J-2 | Medium | Recovery re-read the whole history before any swap was stepped, every pass; with one relay down or rate-limited a due claim could wait | Recovery runs beside the loop at a bounded pace, newest first, and remembers locks closed for good |
| J-3 | Medium | A restarted container with the same process id never took over its own stale state lock | A per-process token in the lock file |
| J-4 | Medium | IceRoot writes were not serialized: two steps could sign with one nonce, and the lost ROOT lock left a buyer waiting for the refund | Read nonce, sign and submit in one turn per account |
| J-5 | Medium | The I-1 guard read node views, but a wallet with its own queue could give a retry the next nonce | The purchase lock's nonce is recorded and pinned; no retry until it is used |
| J-6 | Low | Recovered swaps keyed by an id prefix | Whole ids (F-5) |
| J-7 | Low | "Secret already public" was checked only at restore time | Checked on every step from the chain |
| J-8 | Low | Two receipt outcomes were worded misleadingly (one leg claimed and the other refunded; an unsigned quote) | Worded as they are |
| D-1 | Low | IceRoot accepts a claim while its finalized height is below the expiry, so the finality lag the resolver accepts at lock time (up to 150 blocks) extends the user's claim window: in the worst case the budget allows, the resolver's safety window after the user's last possible claim is 1.5 h instead of 2 h | Accepted: the window stays positive under every stated assumption |

Final version: the end-to-end run on a real IceRoot devnet passes all six steps
(`docs/e2e-run.txt`), and all nine targeted reproductions (S-1 to S-4, F-1 to F-3 and the late-lock
and dust-flood cases) end without a loss; with 5 200 dust locks the resolver recovered the sale
with one read per relay and was ready 2 s after starting.

Static analysis of the escrow: Slither 0.11.6 (102 detectors) reported only expected items (payments
to the lock's own parties, low-level calls for tokens that return nothing, time comparisons for
expiries) and the "return bomb" note fixed as E-6. Mythril found no issue.

Known and accepted: a party whose only IceRoot relay is run by its counterparty can be stalled; the
mainnet configuration therefore requires two independent relays. Lock discovery for the desktop
wallet flow reads at most 5 000 open locks to an address and can be crowded with dust locks; the
in-app flow is not affected. ETH credited because a recipient contract refused it is withdrawn
with `withdrawNativeCredit`; the page does not yet offer a button for it.
