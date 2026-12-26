# Earlier PoCs on r6

Each file of audit/, audit2/, audit3/ run alone with `node --test` (`run-earlier-pocs.sh`), on a copy of r6 with data/risk-list.json in place. A PoC asserts the bad behaviour: on fixed code it fails. r4 is the previous frozen version, for comparison. "pass 0/1" with a skip means the test was skipped.

| PoC | r4 | r6 | Classification | First error on r6 |
|---|---|---|---|---|
| `audit/board/poc-event-flood-persist.test.mjs` | fail 0/1 | fail 0/1 | fixed | a second connection gets its own 120 (no global budget), got 0 |
| `audit/board/poc-req-flood.test.mjs` | fail 1/2 | fail 1/2 | fixed | a reused sid is never rejected by MAX_SUBS |
| `audit/board/poc-request-spam.test.mjs` | pass 1/1 | pass 1/1 | still present (unchanged since r4; accepted residual) |  |
| `audit/board/poc-xff-spoof.test.mjs` | fail 0/1 | pass 1/1 | PoC obsolete: no proxy in front of the relay in the test, so the header is the client's by construction; result depends on load (fails on r4/r5 under load, passes alone on r4, r5 and r6) |  |
| `audit/escrow/fuzz.test.mjs` | fail 0/1 | pass 1/1 | property test passes |  |
| `audit/escrow/poc-blocked-party-funds-frozen.test.mjs` | fail 2/3 | fail 2/3 | fixed | refund reverted with TransferFailed and there is no refund-to-address path |
| `audit/escrow/poc-info-observations.test.mjs` | fail 4/6 | fail 3/6 | fixed | The expression evaluated to a falsy value: |
| `audit/escrow/poc-native-credit-frozen.test.mjs` | fail 1/2 | fail 1/2 | fixed | Expected values to be strictly deep-equal: |
| `audit/escrow/poc-token-changes-after-lock.test.mjs` | pass 2/2 | pass 2/2 | still present (observation; unchanged since r4) |  |
| `audit/iceroot/poc-buy-completed-without-root.test.mjs` | fail 0/2 | fail 0/2 | fixed | Expected values to be strictly equal: |
| `audit/iceroot/poc-claim-refused-secret-out.test.mjs` | pass 0/1 | pass 0/1 | skipped: devnet not running |  |
| `audit/iceroot/poc-lock-list-first-page.test.mjs` | pass 0/1 | pass 0/1 | skipped: devnet not running |  |
| `audit/iceroot/poc-node-wasm-pin.test.mjs` | fail 0/1 | fail 0/1 | fixed | IceRoot core checksum mismatch: ef59089f574e84d11c1b9f9564e4299091d2e56fad047a1679ca26d973feb205 |
| `audit/iceroot/poc-relay-sets-fee.test.mjs` | pass 0/1 | pass 0/1 | skipped: devnet not running |  |
| `audit/iceroot/poc-single-relay-tip-and-state.test.mjs` | fail 0/3 | fail 0/3 | fixed | http://127.0.0.1:33151/api: unusable status (not synced) |
| `audit/iceroot/poc-status-finality-unvalidated.test.mjs` | fail 1/6 | fail 1/6 | fixed | http://127.0.0.1:39207/api: unusable status (finalized height) |
| `audit/iceroot/poc-unbounded-lock-expiry.test.mjs` | pass 0/1 | pass 0/1 | skipped: devnet not running |  |
| `audit/resolver-vs-user/poc-announce-crash.test.mjs` | fail 0/2 | fail 0/2 | fixed | Missing expected rejection (TypeError). |
| `audit/resolver-vs-user/poc-buy-done-before-root-claim.test.mjs` | fail 0/1 | fail 0/1 | fixed | Expected values to be strictly equal: |
| `audit/resolver-vs-user/poc-locked-lockid-pinned.test.mjs` | fail 0/2 | fail 0/2 | fixed | the foreign lock is pinned |
| `audit/resolver-vs-user/poc-quote-price-unbounded.test.mjs` | pass 1/1 | pass 1/1 | still present (unchanged since r4) |  |
| `audit/resolver-vs-user/poc-single-relay-claim-gate.test.mjs` | fail 0/4 | fail 0/4 | fixed | Expected values to be strictly equal: |
| `audit/user-vs-resolver/poc-duplicate-hashlock-double-pay.test.mjs` | fail 0/1 | fail 0/2 | PoC harness obsolete (duplicate relay, no RESOLVER_FIRST_RUN); with a shim it fails at its assertion (0/1 pass): fixed | unsafe configuration: |
| `audit/user-vs-resolver/poc-inventory-grief-no-lock.test.mjs` | fail 0/1 | fail 0/2 | PoC harness obsolete (duplicate relay, no RESOLVER_FIRST_RUN); with a shim it fails at its assertion (0/1 pass): fixed | unsafe configuration: |
| `audit/user-vs-resolver/poc-oversell-inventory-double-allocation.test.mjs` | fail 0/1 | fail 0/2 | PoC harness obsolete (duplicate relay, no RESOLVER_FIRST_RUN); with a shim it fails at its assertion (0/1 pass): fixed | unsafe configuration: |
| `audit/user-vs-resolver/poc-stale-quote-free-option.test.mjs` | fail 0/1 | fail 0/2 | PoC harness obsolete (duplicate relay, no RESOLVER_FIRST_RUN); with a shim it fails at its assertion (0/1 pass): fixed | unsafe configuration: |
| `audit/user-vs-resolver/poc-userice-screening-gap.test.mjs` | fail 0/1 | fail 0/2 | PoC harness obsolete (duplicate relay, no RESOLVER_FIRST_RUN); with a shim it fails at its assertion (0/1 pass): fixed | unsafe configuration: |
| `audit2/bypass/poc-keysigner-cfg-undefined.test.mjs` | fail 0/2 | fail 0/2 | fixed | Missing expected exception. |
| `audit2/bypass/poc-lock-recovery-double-pay.test.mjs` | fail 0/1 | fail 0/1 | fixed | The expression evaluated to a falsy value: |
| `audit2/bypass/poc-one-relay-blocks-resolver-claim.test.mjs` | fail 0/2 | fail 0/2 | fixed | The expression evaluated to a falsy value: |
| `audit2/bypass/poc-relay-global-budget.test.mjs` | fail 0/1 | fail 0/1 | fixed | Expected values to be strictly deep-equal: |
| `audit2/bypass/poc-request-limits-starve.test.mjs` | fail 0/3 | fail 0/3 | fixed | The expression evaluated to a falsy value: |
| `audit2/bypass/poc-retake-reuses-hashlock.test.mjs` | fail 1/2 | fail 1/2 | fixed | two token locks |
| `audit2/bypass/poc-secret-out-not-persisted.test.mjs` | fail 0/1 | fail 0/1 | fixed | Missing expected rejection. |
| `audit2/bypass/poc-take-bogus-lock-reserves-forever.test.mjs` | fail 0/1 | fail 0/1 | fixed | attacker request 1 is quoted |
| `audit2/bypass/poc-take-squats-victim-lock.test.mjs` | fail 0/1 | fail 0/1 | fixed | The expression evaluated to a falsy value: |
| `audit2/chain/poc-buy-claim-margin.test.mjs` | fail 0/1 | fail 0/1 | fixed | the client kept resending |
| `audit2/chain/poc-buy-claim-send-cap.test.mjs` | fail 0/1 | fail 0/1 | fixed | no claim was sent once the pool had room again |
| `audit2/chain/poc-buy-ice-slow-blocks.test.mjs` | fail 0/1 | fail 0/1 | fixed | the resolver locked the ROOT (its checks passed) |
| `audit2/chain/poc-evm-reorg-after-reveal.test.mjs` | fail 1/2 | fail 1/2 | fixed | 12 confirmations: the resolver locked the ROOT |
| `audit2/chain/poc-ice-stall-outlives-lock.test.mjs` | pass 0/1 | pass 0/1 | skipped: devnet not running |  |
| `audit2/chain/poc-one-relay-fault-blocks-claim.test.mjs` | fail 0/2 | fail 0/2 | fixed | but never sent its ROOT claim |
| `audit2/chain/poc-refund-not-resent.test.mjs` | fail 0/1 | fail 0/1 | fixed | The expression evaluated to a falsy value: |
| `audit2/chain/poc-resolver-clock-ahead.test.mjs` | pass 1/1 | fail 0/1 | fixed | The expression evaluated to a falsy value: |
| `audit2/chain/poc-sell-evm-claim-never-lands.test.mjs` | fail 1/2 | fail 1/2 | fixed | no resend can replace the stuck claim |
| `audit2/economic/poc-budget-dos.test.mjs` | fail 0/1 | fail 0/1 | fixed | attacker drew 0 quotes, saturating the minute budget |
| `audit2/economic/poc-buy-grief-fees.test.mjs` | fail 0/1 | fail 0/1 | fixed | resolver locked ROOT |
| `audit2/economic/poc-free-option-buy.test.mjs` | fail 0/1 | fail 0/1 | fixed | resolver locked ROOT for the stale quote |
| `audit2/economic/poc-free-option-sell.test.mjs` | fail 0/1 | fail 0/1 | fixed | The expression evaluated to a falsy value: |
| `audit2/economic/poc-phantom-take-dos.test.mjs` | fail 0/1 | fail 0/1 | fixed | more than 90% of the book is tied up |
| `audit2/fuzz/client-cases.test.mjs` | fail 3/21 | fail 3/21 | property test: see note | refund-blocked no longer shows: [] |
| `audit2/fuzz/client-fuzz.test.mjs` | fail 0/1 | fail 0/1 | fuzzer: one kind not in its list (reveal-unsafe, seed 1939462834), also on r4 and r5: see the fuzz section | violations of a kind not in findings.md |
| `audit2/fuzz/poc-buy-refund-blocked-by-relay0.test.mjs` | fail 0/1 | fail 0/1 | fixed | advance throws |
| `audit2/fuzz/poc-keysigner-cfg.test.mjs` | fail 0/1 | fail 0/1 | fixed | Missing expected exception. |
| `audit2/fuzz/poc-refund-never-resent.test.mjs` | fail 0/2 | fail 0/2 | fixed | never sent again |
| `audit2/fuzz/poc-resolver-commit-held-by-unusable-lock.test.mjs` | fail 0/1 | fail 0/1 | fixed | but still committed 24 h later |
| `audit2/fuzz/poc-resolver-older-state-double-lock.test.mjs` | fail 0/2 | fail 0/2 | fixed | funded twice: the user can claim both |
| `audit2/fuzz/poc-resolver-truncated-state.test.mjs` | fail 0/2 | fail 0/2 | fixed | Missing expected rejection. |
| `audit2/fuzz/poc-resolver-valid-lock-released.test.mjs` | fail 0/1 | fail 0/1 | fixed | released |
| `audit2/fuzz/poc-secret-out-lost-on-reload.test.mjs` | fail 0/1 | fail 0/1 | fixed | the claim (with the secret) was broadcast |
| `audit2/fuzz/poc-sell-refund-needs-every-relay.test.mjs` | pass 1/1 | fail 0/1 | fixed | no refund sent |
| `audit2/fuzz/poc-sell-resend-gated-on-iceroot.test.mjs` | fail 0/1 | fail 0/1 | fixed | no claim was sent again in 3 hours |
| `audit2/fuzz/resolver-cases.test.mjs` | fail 1/6 | fail 0/6 | harness obsolete (same as the fuzzer); with the shim every case fails = fixed | /tmp/tidelock-audit-Fx5P5T/state.json is missing: restore it from /tmp/tidelock-audit-Fx5P5T/state.json.bak /  |
| `audit2/fuzz/resolver-fuzz.test.mjs` | fail 0/1 | fail 0/1 | fuzzer harness obsolete (removes state.json but not .bak): run with a shim, see the fuzz section | /tmp/tidelock-audit-qHvOtz/state.json is missing: restore it from /tmp/tidelock-audit-qHvOtz/state.json.bak /  |
| `audit2/web/poc-key-signer-reference-error.test.mjs` | fail 0/2 | fail 0/2 | fixed | Missing expected exception. |
| `audit2/web/poc-mainnet-zero-escrow.test.mjs` | pass 2/2 | pass 2/2 | still present: mainnet config still holds the placeholder escrow address (expected until launch) |  |
| `audit2/web/poc-quote-bound-bypass.test.mjs` | fail 0/1 | fail 0/1 | fixed | with no market announced, the same quote is kept |
| `audit2/web/poc-resolver-name-spoof.test.mjs` | fail 0/1 | fail 0/1 | fixed | kept U+61C |
| `audit2/web/poc-secret-out-on-wallet-refusal.test.mjs` | fail 0/2 | fail 0/2 | fixed | Missing expected rejection. |
| `audit2/web/poc-shared-origin-gateway.test.mjs` | fail 0/1 | fail 0/1 | fixed | "the page stored the test key's seed" |
| `audit2/web/poc-simulation-leaks-secret.test.mjs` | fail 0/2 | fail 0/2 | fixed | The input did not match the regular expression /Your secret stays private/. Input: |
| `audit2/web/poc-stale-dist.test.mjs` | fail 0/1 | fail 0/1 | PoC obsolete: the strings it looks for are in both builds; the stale dist is back (see R10) | shipped page lacks: is above the ceiling |
| `audit3/apt/poc-buy-reveal-relay-collusion.test.mjs` | pass 1/1 | pass 1/1 | still present: patch B (independent IceRoot check before a BUY reveal) was never merged |  |
| `audit3/apt/poc-claim-nonce-from-untrusted-rpc.test.mjs` | pass 1/1 | fail 0/1 | fixed in r6 for the case with a wallet node; the stub (one RPC, same count for latest and pending) cannot tell | the signed nonce is whatever the RPC said |
| `audit3/apt/poc-minrelays-not-enforced-on-fallback.test.mjs` | pass 1/1 | fail 0/1 | fixed | this network needs at least 2 independent IceRoot relays in its configuration |
| `audit3/apt/poc-sell-reveal-no-independent-check.test.mjs` | pass 2/2 | pass 2/2 | still present off mainnet: requireSecondView is opt-in (default false); the stub market does not set it |  |
| `audit3/client/poc-board-junk-bloats-record.test.mjs` | pass 1/1 | fail 0/1 | fixed | "one request's record carries every junk event" |
| `audit3/client/poc-board-relay-freezes-page.test.mjs` | pass 1/1 | fail 0/1 | fixed | the thread was blocked for over a second at a time (48 ms) |
| `audit3/client/poc-claim-replaced-reads-as-paid.test.mjs` | pass 1/1 | fail 0/1 | fixed | yet the page records the swap as claimed |
| `audit3/client/poc-claim-replaces-pending-tx.test.mjs` | pass 1/1 | fail 0/1 | fixed | every claim was given the nonce of the pending payment |
| `audit3/client/poc-csp-from-config-widens.test.mjs` | fail 1/3 | fail 0/3 | fixed | Command failed: /opt/node22/bin/node /tmp/r6s/scripts/build-web.mjs /tmp/a3-csp-a5kp7T/config.json /tmp/a3-csp |
| `audit3/client/poc-first-lock-not-saved.test.mjs` | pass 1/1 | fail 0/1 | fixed | the stored record has no quote |
| `audit3/client/poc-one-relay-decides-done.test.mjs` | pass 2/2 | fail 0/2 | fixed | the lying relay alone made the swap completed |
| `audit3/client/poc-path-gateway-check-bypass.test.mjs` | fail 0/1 | fail 0/1 | fixed | timed out waiting for the page runs at /%69pfs/bafybeitidelockpagecidaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/ |
| `audit3/client/poc-receipt-one-relay.test.mjs` | pass 2/2 | fail 0/2 | fixed | Expected values to be strictly equal: |
| `audit3/client/poc-registry-spam-indicative.test.mjs` | pass 1/1 | pass 1/1 | still present (no patch proposed; documented) |  |
| `audit3/client/poc-rpc-sets-claim-fees.test.mjs` | pass 1/1 | fail 0/1 | fixed | claim max fee 2364190282 wei, base fee 682095141 wei |
| `audit3/client/poc-save-failure-ignored.test.mjs` | pass 1/1 | fail 0/1 | fixed | timed out waiting for the claim sent by the wallet |
| `audit3/client/poc-secret-out-lost-on-reload.test.mjs` | pass 2/2 | fail 0/2 | fixed | not saved: the claim's hash |
| `audit3/client/poc-two-tabs-forget-reveal.test.mjs` | pass 1/1 | fail 0/1 | fixed | timed out waiting for A: ready to claim |
| `audit3/escrow/events-views.test.mjs` | pass 3/3 | pass 3/3 | property test passes |  |
| `audit3/escrow/fuzz.test.mjs` | fail 0/1 | fail 0/1 | model obsolete: it does not know the new BadHashLock for sha256(0) (r6 escrow change); not a contract fault | lock: model predicted revert TransferFailed, chain reverted with BadHashLock |
| `audit3/escrow/gas.test.mjs` | pass 1/1 | pass 1/1 | property test passes |  |
| `audit3/escrow/matrix-tokens.test.mjs` | pass 10/10 | fail 7/10 | property test: see note | Expected values to be strictly equal: |
| `audit3/escrow/native-edges.test.mjs` | pass 7/7 | fail 6/7 | property test: see note | Expected values to be strictly equal: |
| `audit3/escrow/poc-info-observations.test.mjs` | pass 2/2 | fail 1/2 | fixed | deploy SwapEscrow failed: NotAnOracle |
| `audit3/escrow/poc-push-gas-grief.test.mjs` | pass 1/1 | fail 0/1 | fixed | no gas limit stranded the ETH |
| `audit3/escrow/poc-redirect-bypasses-screening.test.mjs` | pass 5/5 | fail 3/5 | fixed | The expression evaluated to a falsy value: |
| `audit3/escrow/poc-zero-secret-claim-unseen.test.mjs` | pass 2/2 | fail 0/2 | fixed | lock reverted: BadHashLock |
| `audit3/model/poc-buy-lock-gate-404.test.mjs` | pass 2/2 | fail 1/2 | fixed | the resolver never left the on-chain gate, never read the secret |
| `audit3/model/poc-buy-refunded-single-relay.test.mjs` | pass 1/1 | fail 0/1 | fixed | Expected values to be strictly equal: |
| `audit3/model/poc-buy-secretout-not-saved.test.mjs` | pass 1/1 | fail 0/1 | fixed | but nothing was saved before the claim was sent |
| `audit3/model/poc-sell-already-single-relay.test.mjs` | pass 1/1 | fail 0/1 | fixed | Expected values to be strictly equal: |
| `audit3/model/poc-sell-refund-blocked-404.test.mjs` | pass 2/2 | fail 1/2 | fixed | no refund was sent |
| `audit3/ops/poc-buy-restore-double-lock.test.mjs` | pass 1/1 | pass 1/1 | PoC obsolete: the harness node lists open locks whatever is asked (its own note), so it cannot show the fix |  |
| `audit3/ops/poc-config-footguns.test.mjs` | pass 2/2 | fail 0/3 | fixed: the resolver refuses to start (checkConfig) | unsafe configuration: |
| `audit3/ops/poc-fee-ceiling-sell.test.mjs` | pass 1/1 | fail 0/1 | fixed | quoted and locked tokens although no claim can be signed under this ceiling |
| `audit3/ops/poc-hang-relay-tick-latency.test.mjs` | pass 2/2 | fail 0/2 | fixed | tick stalled ~12s; one hung relay serializes 15s timeouts across swaps |
| `audit3/ops/poc-log-injection.test.mjs` | pass 1/1 | fail 0/1 | fixed | the NOTICE was logged with its newline: two lines on output |
| `audit3/ops/poc-relay0-spof-claim.test.mjs` | pass 3/3 | fail 0/3 | fixed | but no claim was signed |
| `audit3/ops/poc-save-failure-blocks-claim.test.mjs` | pass 1/1 | fail 0/1 | fixed | no claim while the state cannot be written |
| `audit3/ops/poc-single-relay-silent.test.mjs` | pass 2/2 | fail 1/3 | fixed: the resolver refuses to start (checkConfig) | unsafe configuration: |
| `audit3/ops/poc-state-file-race.test.mjs` | pass 1/1 | fail 0/2 | fixed: the second process refuses (state-file lock) -- see R5 for the side effect | /tmp/tl-race-sKvlcP/state.json.lock exists: another resolver may be running on this state file (remove it only |
| `audit3/ops/poc-state-missing-main.test.mjs` | pass 1/1 | fail 0/1 | fixed: refuses to start without the state file | /tmp/tidelock-audit-oEf3O4/state.json is missing: restore it from /tmp/tidelock-audit-oEf3O4/state.json.bak /  |
| `audit3/ops/poc-take-flood-cpu.test.mjs` | pass 1/1 | fail 0/1 | fixed | the cost of a TAKE grows with the number of open quotes |
| `audit3/ops/poc-unbounded-perauthor-seen.test.mjs` | fail 0/1 | pass 1/1 | PoC obsolete: measures growth inside one minute and below 50 000 events, before the sweep and the cap act |  |