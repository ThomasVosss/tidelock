# Round 9: attacking the fixes of rounds 7 and 8

Target: r11 as frozen (`src/`, `contracts/`, `web/`, `test/`, `scripts/` unchanged). Everything runs in
process: in-process Hardhat with the real escrow, the harness's scriptable IceRoot node
(`test/helpers/resolver-harness.mjs`), a board relay on port 0, local HTTP helpers on port 0. No
devnet, no fixed port.

As in earlier rounds each `poc-*.test.mjs` asserts that the attack **succeeds**: it passes on r11 and
fails, at the step marked `PATCHED:`, once its patch is applied. Controls pass before and after.

```sh
sh audit9/newcode/run.sh        # about 2 minutes; run-r11.log: 13 of 13 pass
```

Patches are unified diffs against r11 in `patches/` (`patch -p1` from the repository root). 01, 02,
03, 05, 06 and 07 apply on their own; 04 applies on top of 01. All seven apply in the order 01, 04,
02, 03, 05, 06, 07. Verified on scratch copies:

- `npm test` passes, 76 of 76, with each patch on its own (04 with 01) and with all seven together.
- With all seven, every PoC here fails at its asserted step and the three controls pass
  (`run-patched.log`: 3 pass, 10 fail as intended).
- The proofs of concept of rounds 7 and 8 (`audit7/regressions/*`, `audit8/invariants/poc-*`, 22
  tests) give exactly the same results on r11 and on the patched copy. A first draft of patch 04
  re-opened round 7's poc-3 (a failed first pass was retried only after a minute). The final patch
  retries a pass that threw at the next tick, and the PoC is fixed again.
- Patches 05, 06 and 07 change files the page bundles. `web/dist` must be rebuilt (G-6).
- With patch 06, round 8's `audit8/web/poc-1` control fails by design: its made-up record has no
  quote signature, so it now reads "not verified". A control with a real signature is in poc-7.

## Summary

| # | Severity | Real / theoretical | Finding | PoC | Patch |
|---|---|---|---|---|---|
| J-1 | High | real, needs a state rollback (C-1's case) | Recovery skips any hash lock the state still holds. A copy from between quote and lock forgets the lock, and the user keeps both sides | poc-1 (buy and sell) | 01 |
| J-2 | Medium | real, no attacker; grows with history | Recovery re-reads the whole history on every pass and runs before the steps. One relay down or rate-limiting makes every tick repeat it, and due claims stop going out | poc-4 | 04 (on 01) |
| J-3 | Medium | real (containers) | The stale `.lock` takeover never takes over a lock that names its own PID. A restarted container is always the same PID, so it refuses to start forever | poc-2 | 02 |
| J-4 | Medium | real, no attacker | IceRoot writes are not serialized. Two steps sign with one nonce, and a ROOT lock that loses its nonce never lands and can never be re-made; the buyer waits 12 h for the refund | poc-3 | 03 |
| J-5 | Medium | real for wallets that keep their own nonce queue | I-1 bypass: the retry guard reads node views, but the wallet picks the nonce. The second lock takes the next nonce, the wallet re-broadcasts the first, and both land | poc-6 | 05 |
| J-6 | Low | needs a state rollback and about 2^32 hashes | Recovered swaps are keyed by 8 hex characters of the user's lock id. A ground decoy hides the real lock again (N-2/N-3) | poc-5 | 01 |
| J-7 | Low | needs a restore from an earlier backup and a resolver that waits | B-1 checks "secret public" only at restore time. If the user's lock is claimed later, the page keeps applying the reveal margin and refuses to claim | poc-8 | 07 |
| J-8 | Low | real records, misleading receipt | W-1 gaps: one leg claimed plus the other refunded prints "REFUNDED, nothing exchanged". A quote with no signature (a self-made "swap") prints "COMPLETED … independent liquidity provider" | poc-7 | 06 |
| T-1..T-6 | Low / Info | theoretical or by design | see below | analysis | – |

## J-1 (High): a state copy from between the quote and the lock forgets the lock

**Where.** `recoverFromChain` builds `known` from the hash lock of **every** entry in the state, done
or not, and skips those hash locks in the journal (purchases) and in the escrow's `Locked` events
(sales). The quote is saved at once. The take, the confirmations (or IceRoot finality) and the lock
follow minutes later. A copy from that window holds the entry without its lock. After the restart:

- an entry with no take whose quote window is over is marked `released, done` by `stepOnce`, before
  `findUserLock` or anything else runs;
- an entry with a take but no lock goes through the funding checks in `handleBuy` / `handleSell`
  first. With the time that passed, these fail ("expires too soon", "price moved"), and the entry is
  released. The journal search and the prior-lock search are further down and are never reached;
- recovery skips the hash lock, because the entry "knows" it.

**Effect (poc-1).**
- Purchase: the resolver's ROOT lock is forgotten. The buyer claims the ROOT, the resolver never
  claims the buyer's tokens, and the buyer refunds them at expiry.
- Sale: the token lock is forgotten. The seller claims the tokens, the resolver never claims the ROOT,
  and the seller refunds it.

The resolver loses the full amount. This is exactly the loss C-1 (third chaos campaign) was fixed
for. The C-1 fix covers only swaps missing from the copy, and a ten-minute-old copy often holds the
quote.

**Patch 01.** Recovery decides what the state follows **by lock id**. A journaled ROOT lock, or an
escrow lock of ours, that no non-recovered entry has as `myLock` is recovered even when an entry
holds its hash lock. The stale entry is then stopped by `lockTaken` (the recovered swap holds the
user's lock), or it adopts the same lock through the journal; a double lock stays impossible. The
same patch also:

- follows swaps that only need **our refund**: our ROOT lock still open after the buyer refunded, or
  our token lock open with no ROOT lock left (after a long outage). Before, these were dropped and
  the funds stayed locked until a manual refund;
- keys recovered swaps by the whole lock id (J-6);
- skips a lock another swap took while the pass was running.

## J-2 (Medium): recovery re-reads the whole history, before the steps, on every tick

**Where.**
- Finished swaps leave the state after 30 days. After that, every journal line and every escrow lock
  of ours is "unknown" again and is read again on every pass: `relays` × `/lock` per old purchase,
  one `getLock` per old sale.
- A pass is repeated until one pass reads everything. `tickInner` awaits it **before** stepping any
  swap.
- One relay down (R-2 says that must never stop a claim) keeps a pass incomplete. For example, an
  old purchase whose ROOT lock was refunded is then "refunded on some relays only".
- So every tick re-reads the whole history first. The burst also uses up a public relay's request
  budget (300 a minute on the test network). `IceRootApi` then backs off for every caller, and the
  claims of live swaps fail.

**Effect (poc-4).** Setup: 600 finished purchases in the journal, one of two relays answering 503.

- Every tick costs about 600 IceRoot requests and about 4 s before any step, and is still incomplete.
- The same setup behind a limit of 50 requests per 10 s (the public 300 a minute, scaled): in 35 s
  (9 ticks), the due ROOT claim of a sale whose user already took the tokens is never sent.

Left like this past the user's ROOT expiry, the resolver loses the sale. No attacker is needed: this
is the normal state of a resolver with a few months of history.

**Patch 04 (on 01).**
- The recovery runs beside the loop: one pass at a time, never awaited in `tick`. At start it gets up
  to 20 s, then continues in the background.
- It reads at a bounded pace (`recoveryReadDelayMs`, 500 ms), newest first, so live swaps come back
  first.
- An incomplete pass is retried after `recoveryRetryMs` (15 s). A pass that threw is retried at the
  next tick.
- Locks whose every leg has been closed for more than a day are written to an append-only
  `<state>.closed` file and skipped from then on. A pass then costs what changed since, not the
  whole history.
- A stopped resolver's pass never writes the state.

## J-3 (Medium): a restarted container can never take over its own stale lock

**Where.** The G-1 takeover asks `process.kill(pid, 0)`, but skips the case `pid === process.pid`
(treated as held, "this one included"). In a container the entry point gets the same PID on every
start: PID 1 for `node`, or a fixed small PID under tini or a shell. After a crash, an OOM kill or a
reboot, the new process finds its own PID in the lock and refuses on every restart. Nothing claims
or refunds until someone deletes the file, which is exactly the problem G-1 fixed (poc-2).

**Patch 02.** The lock records the PID and a random token for each process. A lock with our PID and
another token was left by an earlier process, and is taken over. The control (a second resolver in
the same process) is still refused.

Still open: PID reuse by an unrelated live process after a host reboot. Checking the process start
time in `/proc` would close it.

## J-4 (Medium): two IceRoot writes with one nonce; the lost ROOT lock can never be re-made

**Where.**
- Ethereum writes are serialized (G-7). IceRoot writes are not.
- `tickConcurrency` steps run at once. Two purchases funded in one pass, or a lock next to a claim or
  a refund, read the same `nextNonce` and sign with it. IceRoot takes one.
- Claims and refunds are re-signed later, but a ROOT lock is not. Its bytes are re-sent forever and
  refused. Its id is already in the journal, so `handleBuy` refuses any new lock ("a journaled ROOT
  lock … is not visible yet").
- The buyer's tokens stay locked for 12 h, and the swap never moves.

PoC (poc-3): the harness node checks nonces as IceRoot does. Of two purchases ready in the same pass,
one ROOT lock lands and the other is refused 12 times in 12 ticks.

**Patch 03.** One IceRoot write at a time (`iceSend`, like `evmSend`). The nonce is read, the
transaction signed and submitted inside one turn, for locks, claims, re-sent claims and refunds. The
fee probe before a sale lock is never submitted and stays outside.

Still open: a ROOT lock whose nonce goes to something outside this process (a second process on the
key, see I-3) is still never declared dead. Store the lock's nonce in the journal, and re-allow a lock
once that nonce is used up on every relay without the lock.

## J-5 (Medium): the I-1 retry guard trusts node views; the wallet chooses the nonce

**Where.** The I-1 fix refuses a retry while `pending > latest` on the RPC or the wallet's provider.
Its argument is that a dropped first lock and the new one share a nonce. But `takeQuote` never sets
the lock's nonce: the wallet does. Browser wallets keep their own queue of signed transactions,
assign `max(node pending, own last + 1)`, and re-broadcast what they hold.

The case: the first lock was signed, the node never got it or dropped it, and the page saw an error.
The node then shows nothing pending, so the guard passes. The wallet gives the second lock the
**next** nonce and re-sends the first, and both land: two locks with one secret. The I-1 loss follows:
the other resolver claims the first lock once the user's claim reveals the secret (poc-6, with a
wallet that behaves like that).

**Patch 05.**
- The purchase lock's nonce is read from the wallet's node, saved in the record before the wallet is
  asked, and passed to the wallet.
- A retry is refused until that nonce is used up on chain. After that, the earlier lock is either
  found (and adopted) or can never land.
- A plain refusal in the wallet (4001) clears the nonce, so the user can retry at once (control in
  poc-6: no deadlock).
- A user whose first attempt is unclear can still start a new swap (new secret) at any time.

The guard does not depend on the wallet honouring the suggested nonce.

## J-6 (Low): recovered-swap ids keep only 8 hex characters of the user's lock id

`add()` stores a recovered swap as `recovered-<16 hex of hash lock>-<8 hex of user lock>` and drops
any later lock with the same id. Lock ids are hashes the counterparty controls: the IceRoot
transaction id, or keccak of the escrow terms (amount, expiry).

The attack: sign the real lock first, grind a decoy (about 2^32 hashes) whose id shares the first 32
bits, and send the decoy first. The real lock is then never followed, which brings back N-2/N-3. The
PoC (poc-5) lets the harness node choose ids in place of the grinding. Patch 01 keys recovered swaps
by the whole id.

## J-7 (Low): "secret public" is checked from chain only at restore time

Backups are offered only while the secret is private, so every backup predates the claim. Suppose the
claim was sent and did not land (the counterparty got the secret), the device was lost, and the swap
was restored. If the counterparty claims the user's lock only **after** the restore (it can wait),
`advance()` never notices:

- purchase: the token lock reads Claimed, and the page still applies the reveal margin ("too little
  time … do not claim it");
- sale: the same with the 60-minute margin on the token lock.

The user ends with neither side (poc-8, purchase).

**Patch 07.** On every `advance`, if the user's own lock is claimed with a secret that opens the hash
lock, the secret is marked public. This uses `secretOf` on Ethereum, or the secret field on IceRoot.
No node can fake it, because it takes the preimage. The claim then goes out while it still can.

## J-8 (Low): receipts that pass as verified but say something the chains do not

- One leg claimed and the other refunded gives `outcome: "refunded"`. The PDF then says "the funds …
  went back to their owner; nothing was exchanged", with no problem listed. Example: a buyer who got
  the ROOT and refunded the tokens (J-1's outcome).
- `buildReceipt` never checks the quote's signature. Two addresses of one holder can make both locks
  at any price, and the record needs no signature at all. The result is "COMPLETED" plus "An
  independent liquidity provider (resolver) that signed the price quote".

**Patch 06.**
- A missing or invalid signature over the order's terms makes the receipt "not verified".
- Mixed legs make it "not verified", with the reason.
- The counterparty line now says the receipt cannot show who controls that key. Self-dealing with a
  key of one's own cannot be told apart on chain: the wording says so.

## Theoretical or by design (no patch)

- **T-1, W-3 version skew (Low).** `config.json` is fetched with `no-store` and `app.js` is not. Under
  a name (DNSLink, eth.limo) a browser holding a cached older `app.js` refuses the new config ("this
  copy has been changed. Do not use it") until the cache expires. No refund from the page meanwhile;
  windows are hours long. Putting the config inside `app.js` would remove the split.
- **T-2, test-key restore race (Low).** `restoreFromFile` checks "no key in this browser" before its
  confirm dialog, and saves after it, outside the `tidelock-test-key` Web Lock. A key made in another
  tab during the dialog is overwritten. Fix: re-check and save inside the same Web Lock.
- **T-3, recovery list cap (Low).** Sale recovery and `findUserLock` read at most 5 000 open incoming
  locks, oldest first, and count a cut list as complete. Dust locks (one fee each) can push a real
  lock past the cap. Fix: treat a cut list as incomplete.
- **T-4, relay behind a proxy without `--behind-proxy` (Low, deployment).** Every client then shares
  one address: 60 REQ and 120 events a minute and 20 connections for everyone, which one client can
  use up. Also, the client pool ignores `CLOSED` answers: a REQ refused for its rate is never sent
  again on that connection. The README should name the flag next to the proxy example.
- **T-5, I-6 / I-7.** No honest client comes near the filter caps (the page and the resolver use 1 or
  2 values per field). A string in place of a list escapes the count. For `#tags`, `matches` skips
  it. For `ids`, `authors` and `kinds`, `String.includes` turns it into a substring scan. The message
  size (about 17 KiB) bounds this to the cost the caps allow anyway (256 values of 64 hex). Refusing
  non-list values would make the count exact. The fail-closed checks refuse a missing `created.height` or `expiry_final`. With a relay API
  that omitted `expiry_final`, refunds would never be offered (the node API derives it, per the round
  3 model notes). Not reachable on the current API.
- **T-6, held up.**
  - W-4: both endpoints are checked against the chain id.
  - W-5: the checksum is verified on typed and sent addresses.
  - Send: one at a time, refused while a transfer is pending on any relay; fees are kept for open
    swaps; failed swaps no longer block.
  - N-5: "failed" uses only every relay's agreed read, and only once the ROOT can no longer be claimed.
  - Restore: rebuilds the record field by field, with the quote signature and the secret against the
    hash lock.
  - Depth + 1: used for every Ethereum decision of both parties.
  - I-2: "seen" uses every static term.
  - I-5: even medians, strict times.
  - The stale-tip margin uses the configured staleness.
  - The finality gate applies before every ROOT lock.
  - Per-relay claim contexts: one lying relay costs one refused copy.
