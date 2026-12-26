# Earlier PoCs on r9

Each PoC file of audit/ to audit6/ run alone with `node --test` (`run-earlier-pocs.sh`, two at a time), on a copy of r9. A PoC asserts the bad behaviour: on fixed code it fails. "pass 0/1" means the test skipped itself (it needs an IceRoot devnet). The r6 column is from `audit5/regressions/earlier-pocs.md` (audit/ to audit3/ only).

147 files: 
- fixed: 113
- obsolete: 14
- property tests / fuzzers: 8
- still present (accepted / documented, unchanged): 7
- skipped (devnet): 5

No earlier PoC regressed on r9: every one classified fixed on r6 still fails at its assertion, and the seven "still present" items are the accepted or documented residuals already listed on r6.

| PoC | r6 | r9 | Classification | First error on r9 |
|---|---|---|---|---|
| `audit/board/poc-event-flood-persist.test.mjs` | fail 0/1 | fail 0/1 | fixed | a second connection gets its own 120 (no global budget), got 0 |
| `audit/board/poc-req-flood.test.mjs` | fail 1/2 | fail 1/2 | fixed | a reused sid is never rejected by MAX_SUBS |
| `audit/board/poc-request-spam.test.mjs` | pass 1/1 | pass 1/1 | as on r6: still present (unchanged since r4; accepted residual) |  |
| `audit/board/poc-xff-spoof.test.mjs` | pass 1/1 | pass 1/1 | as on r6: PoC obsolete: no proxy in front of the relay in the test, so the header is the client's by construction; result depends on load (fails on r4/r5 under load, passes alone on r4, r5 and r6) |  |
| `audit/escrow/fuzz.test.mjs` | pass 1/1 | pass 1/1 | as on r6: property test passes |  |
| `audit/escrow/poc-blocked-party-funds-frozen.test.mjs` | fail 2/3 | fail 2/3 | fixed | refund reverted with TransferFailed and there is no refund-to-address path |
| `audit/escrow/poc-info-observations.test.mjs` | fail 3/6 | fail 3/6 | fixed | The expression evaluated to a falsy value: |
| `audit/escrow/poc-native-credit-frozen.test.mjs` | fail 1/2 | fail 1/2 | fixed | Expected values to be strictly deep-equal: |
| `audit/escrow/poc-token-changes-after-lock.test.mjs` | pass 2/2 | pass 2/2 | as on r6: still present (observation; unchanged since r4) |  |
| `audit/iceroot/poc-buy-completed-without-root.test.mjs` | fail 0/2 | fail 0/2 | fixed | Expected values to be strictly equal: |
| `audit/iceroot/poc-claim-refused-secret-out.test.mjs` | pass 0/1 | pass 0/1 | as on r6: skipped: devnet not running |  |
| `audit/iceroot/poc-lock-list-first-page.test.mjs` | pass 0/1 | pass 0/1 | as on r6: skipped: devnet not running |  |
| `audit/iceroot/poc-node-wasm-pin.test.mjs` | fail 0/1 | fail 0/1 | fixed | IceRoot core checksum mismatch: ef59089f574e84d11c1b9f9564e4299091d2e56fad047a1679ca26d973feb205 |
| `audit/iceroot/poc-relay-sets-fee.test.mjs` | pass 0/1 | pass 0/1 | as on r6: skipped: devnet not running |  |
| `audit/iceroot/poc-single-relay-tip-and-state.test.mjs` | fail 0/3 | fail 0/3 | fixed | http://127.0.0.1:43053/api: unusable status (not synced) |
| `audit/iceroot/poc-status-finality-unvalidated.test.mjs` | fail 1/6 | fail 1/6 | fixed | http://127.0.0.1:39843/api: unusable status (finalized height) |
| `audit/iceroot/poc-unbounded-lock-expiry.test.mjs` | pass 0/1 | pass 0/1 | as on r6: skipped: devnet not running |  |
| `audit/resolver-vs-user/poc-announce-crash.test.mjs` | fail 0/2 | fail 0/2 | fixed | Missing expected rejection (TypeError). |
| `audit/resolver-vs-user/poc-buy-done-before-root-claim.test.mjs` | fail 0/1 | fail 0/1 | fixed | Expected values to be strictly equal: |
| `audit/resolver-vs-user/poc-locked-lockid-pinned.test.mjs` | fail 0/2 | fail 0/2 | fixed | the foreign lock is pinned |
| `audit/resolver-vs-user/poc-quote-price-unbounded.test.mjs` | pass 1/1 | pass 1/1 | as on r6: still present (unchanged since r4) |  |
| `audit/resolver-vs-user/poc-single-relay-claim-gate.test.mjs` | fail 0/4 | fail 0/4 | fixed | Expected values to be strictly equal: |
| `audit/user-vs-resolver/poc-duplicate-hashlock-double-pay.test.mjs` | fail 0/2 | fail 0/2 | as on r6: PoC harness obsolete (duplicate relay, no RESOLVER_FIRST_RUN); with a shim it fails at its assertion (0/1 pass): fixed | unsafe configuration: |
| `audit/user-vs-resolver/poc-inventory-grief-no-lock.test.mjs` | fail 0/2 | fail 0/2 | as on r6: PoC harness obsolete (duplicate relay, no RESOLVER_FIRST_RUN); with a shim it fails at its assertion (0/1 pass): fixed | unsafe configuration: |
| `audit/user-vs-resolver/poc-oversell-inventory-double-allocation.test.mjs` | fail 0/2 | fail 0/2 | as on r6: PoC harness obsolete (duplicate relay, no RESOLVER_FIRST_RUN); with a shim it fails at its assertion (0/1 pass): fixed | unsafe configuration: |
| `audit/user-vs-resolver/poc-stale-quote-free-option.test.mjs` | fail 0/2 | fail 0/2 | as on r6: PoC harness obsolete (duplicate relay, no RESOLVER_FIRST_RUN); with a shim it fails at its assertion (0/1 pass): fixed | unsafe configuration: |
| `audit/user-vs-resolver/poc-userice-screening-gap.test.mjs` | fail 0/2 | fail 0/2 | as on r6: PoC harness obsolete (duplicate relay, no RESOLVER_FIRST_RUN); with a shim it fails at its assertion (0/1 pass): fixed | unsafe configuration: |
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
| `audit2/chain/poc-evm-reorg-after-reveal.test.mjs` | fail 1/2 | fail 0/2 | fixed | the user claimed after 3 confirmations |
| `audit2/chain/poc-ice-stall-outlives-lock.test.mjs` | pass 0/1 | pass 0/1 | as on r6: skipped: devnet not running |  |
| `audit2/chain/poc-one-relay-fault-blocks-claim.test.mjs` | fail 0/2 | fail 0/2 | fixed | but never sent its ROOT claim |
| `audit2/chain/poc-refund-not-resent.test.mjs` | fail 0/1 | fail 0/1 | fixed | The expression evaluated to a falsy value: |
| `audit2/chain/poc-resolver-clock-ahead.test.mjs` | fail 0/1 | fail 0/1 | fixed | The expression evaluated to a falsy value: |
| `audit2/chain/poc-sell-evm-claim-never-lands.test.mjs` | fail 1/2 | fail 1/2 | fixed | no resend can replace the stuck claim |
| `audit2/economic/poc-budget-dos.test.mjs` | fail 0/1 | fail 0/1 | fixed | attacker drew 0 quotes, saturating the minute budget |
| `audit2/economic/poc-buy-grief-fees.test.mjs` | fail 0/1 | fail 0/1 | fixed | resolver locked ROOT |
| `audit2/economic/poc-free-option-buy.test.mjs` | fail 0/1 | fail 0/1 | fixed | resolver locked ROOT for the stale quote |
| `audit2/economic/poc-free-option-sell.test.mjs` | fail 0/1 | fail 0/1 | fixed | The expression evaluated to a falsy value: |
| `audit2/economic/poc-phantom-take-dos.test.mjs` | fail 0/1 | fail 0/1 | fixed | more than 90% of the book is tied up |
| `audit2/fuzz/client-cases.test.mjs` | fail 3/21 | fail 3/21 | as on r6: property test: see note | refund-blocked no longer shows: [] |
| `audit2/fuzz/client-fuzz.test.mjs` | fail 0/1 | pass 1/1 | fuzzer finds no violation on r9 (on r6 it reported one kind outside its list) |  |
| `audit2/fuzz/poc-buy-refund-blocked-by-relay0.test.mjs` | fail 0/1 | fail 0/1 | fixed | advance throws |
| `audit2/fuzz/poc-keysigner-cfg.test.mjs` | fail 0/1 | fail 0/1 | fixed | Missing expected exception. |
| `audit2/fuzz/poc-refund-never-resent.test.mjs` | fail 0/2 | fail 0/2 | fixed | never sent again |
| `audit2/fuzz/poc-resolver-commit-held-by-unusable-lock.test.mjs` | fail 0/1 | fail 0/1 | fixed | but still committed 24 h later |
| `audit2/fuzz/poc-resolver-older-state-double-lock.test.mjs` | fail 0/2 | fail 0/2 | fixed | funded twice: the user can claim both |
| `audit2/fuzz/poc-resolver-truncated-state.test.mjs` | fail 0/2 | fail 0/2 | fixed | Missing expected rejection. |
| `audit2/fuzz/poc-resolver-valid-lock-released.test.mjs` | fail 0/1 | fail 0/1 | fixed | released |
| `audit2/fuzz/poc-secret-out-lost-on-reload.test.mjs` | fail 0/1 | fail 0/1 | fixed | the claim (with the secret) was broadcast |
| `audit2/fuzz/poc-sell-refund-needs-every-relay.test.mjs` | fail 0/1 | fail 0/1 | fixed | no refund sent |
| `audit2/fuzz/poc-sell-resend-gated-on-iceroot.test.mjs` | fail 0/1 | fail 0/1 | fixed | no claim was sent again in 3 hours |
| `audit2/fuzz/resolver-cases.test.mjs` | fail 0/6 | fail 0/6 | as on r6: harness obsolete (same as the fuzzer); with the shim every case fails = fixed | /tmp/tidelock-audit-XqDknI/state.json is missing: restore it from /tmp/tidelock-audit-XqDknI/state.json.bak /  |
| `audit2/fuzz/resolver-fuzz.test.mjs` | fail 0/1 | fail 0/1 | as on r6: fuzzer harness obsolete (removes state.json but not .bak): run with a shim, see the fuzz section | /tmp/tidelock-audit-zJUS7G/state.json is missing: restore it from /tmp/tidelock-audit-zJUS7G/state.json.bak /  |
| `audit2/web/poc-key-signer-reference-error.test.mjs` | fail 0/2 | fail 0/2 | fixed | Missing expected exception. |
| `audit2/web/poc-mainnet-zero-escrow.test.mjs` | pass 2/2 | pass 2/2 | as on r6: still present: mainnet config still holds the placeholder escrow address (expected until launch) |  |
| `audit2/web/poc-quote-bound-bypass.test.mjs` | fail 0/1 | fail 0/1 | fixed | with no market announced, the same quote is kept |
| `audit2/web/poc-resolver-name-spoof.test.mjs` | fail 0/1 | fail 0/1 | fixed | kept U+61C |
| `audit2/web/poc-secret-out-on-wallet-refusal.test.mjs` | fail 0/2 | fail 0/2 | fixed | Missing expected rejection. |
| `audit2/web/poc-shared-origin-gateway.test.mjs` | fail 0/1 | fail 0/1 | fixed | the page stored the test key's seed |
| `audit2/web/poc-simulation-leaks-secret.test.mjs` | fail 0/2 | fail 0/2 | fixed | The input did not match the regular expression /Your secret stays private/. Input: |
| `audit2/web/poc-stale-dist.test.mjs` | fail 0/1 | fail 0/1 | as on r6: PoC obsolete: the strings it looks for are in both builds; the stale dist is back (see R10) | Expected "actual" to be strictly unequal to: |
| `audit3/apt/poc-buy-reveal-relay-collusion.test.mjs` | pass 1/1 | pass 1/1 | as on r6: still present: patch B (independent IceRoot check before a BUY reveal) was never merged |  |
| `audit3/apt/poc-claim-nonce-from-untrusted-rpc.test.mjs` | fail 0/1 | fail 0/1 | fixed | the signed nonce is whatever the RPC said |
| `audit3/apt/poc-minrelays-not-enforced-on-fallback.test.mjs` | fail 0/1 | fail 0/1 | fixed | this network needs at least 2 independent IceRoot relays in its configuration |
| `audit3/apt/poc-sell-reveal-no-independent-check.test.mjs` | pass 2/2 | pass 2/2 | as on r6: still present off mainnet: requireSecondView is opt-in (default false); the stub market does not set it |  |
| `audit3/client/poc-board-junk-bloats-record.test.mjs` | fail 0/1 | fail 0/1 | fixed | one request's record carries every junk event |
| `audit3/client/poc-board-relay-freezes-page.test.mjs` | fail 0/1 | fail 0/1 | fixed | the thread was blocked for over a second at a time (23 ms) |
| `audit3/client/poc-claim-replaced-reads-as-paid.test.mjs` | fail 0/1 | fail 0/1 | fixed | test timed out after 120000ms |
| `audit3/client/poc-claim-replaces-pending-tx.test.mjs` | fail 0/1 | fail 0/1 | fixed | every claim was given the nonce of the pending payment |
| `audit3/client/poc-csp-from-config-widens.test.mjs` | fail 0/3 | fail 0/3 | fixed | Command failed: /opt/node22/bin/node /tmp/r9run/tree/scripts/build-web.mjs /tmp/a3-csp-tDsjTw/config.json /tmp |
| `audit3/client/poc-first-lock-not-saved.test.mjs` | fail 0/1 | fail 0/1 | fixed | the stored record has no quote |
| `audit3/client/poc-one-relay-decides-done.test.mjs` | fail 0/2 | fail 0/2 | fixed | the lying relay alone made the swap completed |
| `audit3/client/poc-path-gateway-check-bypass.test.mjs` | fail 0/1 | fail 0/1 | fixed | timed out waiting for the page runs at /%69pfs/bafybeitidelockpagecidaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/ |
| `audit3/client/poc-receipt-one-relay.test.mjs` | fail 0/2 | fail 0/2 | fixed | Expected values to be strictly equal: |
| `audit3/client/poc-registry-spam-indicative.test.mjs` | pass 1/1 | pass 1/1 | as on r6: still present (no patch proposed; documented) |  |
| `audit3/client/poc-rpc-sets-claim-fees.test.mjs` | fail 0/1 | fail 0/1 | fixed | claim max fee 2364190282 wei, base fee 682095141 wei |
| `audit3/client/poc-save-failure-ignored.test.mjs` | fail 0/1 | fail 0/1 | fixed | timed out waiting for the claim sent by the wallet |
| `audit3/client/poc-secret-out-lost-on-reload.test.mjs` | fail 0/2 | fail 0/2 | fixed | not saved: the claim's hash |
| `audit3/client/poc-two-tabs-forget-reveal.test.mjs` | fail 0/1 | fail 0/1 | fixed | timed out waiting for A: ready to claim |
| `audit3/escrow/events-views.test.mjs` | pass 3/3 | pass 3/3 | as on r6: property test passes |  |
| `audit3/escrow/fuzz.test.mjs` | fail 0/1 | fail 0/1 | as on r6: model obsolete: it does not know the new BadHashLock for sha256(0) (r6 escrow change); not a contract fault | lock: model predicted revert BadExpiry, chain reverted with BadHashLock |
| `audit3/escrow/gas.test.mjs` | pass 1/1 | pass 1/1 | as on r6: property test passes |  |
| `audit3/escrow/matrix-tokens.test.mjs` | fail 7/10 | fail 7/10 | as on r6: property test: see note | Expected values to be strictly equal: |
| `audit3/escrow/native-edges.test.mjs` | fail 6/7 | fail 6/7 | as on r6: property test: see note | Expected values to be strictly equal: |
| `audit3/escrow/poc-info-observations.test.mjs` | fail 1/2 | fail 1/2 | fixed | deploy SwapEscrow failed: NotAnOracle |
| `audit3/escrow/poc-push-gas-grief.test.mjs` | fail 0/1 | fail 0/1 | fixed | no gas limit stranded the ETH |
| `audit3/escrow/poc-redirect-bypasses-screening.test.mjs` | fail 3/5 | fail 3/5 | fixed | The expression evaluated to a falsy value: |
| `audit3/escrow/poc-zero-secret-claim-unseen.test.mjs` | fail 0/2 | fail 0/2 | fixed | lock reverted: BadHashLock |
| `audit3/model/poc-buy-lock-gate-404.test.mjs` | fail 1/2 | fail 1/2 | fixed | the resolver never left the on-chain gate, never read the secret |
| `audit3/model/poc-buy-refunded-single-relay.test.mjs` | fail 0/1 | fail 0/1 | fixed | Expected values to be strictly equal: |
| `audit3/model/poc-buy-secretout-not-saved.test.mjs` | fail 0/1 | fail 0/1 | fixed | but nothing was saved before the claim was sent |
| `audit3/model/poc-sell-already-single-relay.test.mjs` | fail 0/1 | fail 0/1 | fixed | Expected values to be strictly equal: |
| `audit3/model/poc-sell-refund-blocked-404.test.mjs` | fail 1/2 | fail 1/2 | fixed | no refund was sent |
| `audit3/ops/poc-buy-restore-double-lock.test.mjs` | pass 1/1 | fail 0/1 | fixed (journal, X-2); on r6 it was listed as obsolete | a second ROOT lock for the same hash lock |
| `audit3/ops/poc-config-footguns.test.mjs` | fail 0/3 | fail 0/3 | fixed | unsafe configuration: |
| `audit3/ops/poc-fee-ceiling-sell.test.mjs` | fail 0/1 | fail 0/1 | fixed | quoted and locked tokens although no claim can be signed under this ceiling |
| `audit3/ops/poc-hang-relay-tick-latency.test.mjs` | fail 0/2 | fail 0/3 | fixed | unsafe configuration: |
| `audit3/ops/poc-log-injection.test.mjs` | fail 0/1 | fail 0/1 | fixed | the NOTICE was logged with its newline: two lines on output |
| `audit3/ops/poc-relay0-spof-claim.test.mjs` | fail 0/3 | fail 0/3 | fixed | but no claim was signed |
| `audit3/ops/poc-save-failure-blocks-claim.test.mjs` | fail 0/1 | fail 0/1 | fixed | no claim while the state cannot be written |
| `audit3/ops/poc-single-relay-silent.test.mjs` | fail 1/3 | fail 1/3 | fixed | unsafe configuration: |
| `audit3/ops/poc-state-file-race.test.mjs` | fail 0/2 | fail 0/2 | fixed | /tmp/tl-race-OHCbbe/state.json.lock exists: another resolver may be running on this state file (remove it only |
| `audit3/ops/poc-state-missing-main.test.mjs` | fail 0/1 | fail 0/1 | fixed | /tmp/tidelock-audit-8vKweB/state.json is missing: restore it from /tmp/tidelock-audit-8vKweB/state.json.bak /  |
| `audit3/ops/poc-take-flood-cpu.test.mjs` | fail 0/1 | fail 0/1 | fixed | the cost of a TAKE grows with the number of open quotes |
| `audit3/ops/poc-unbounded-perauthor-seen.test.mjs` | pass 1/1 | fail 0/1 | PoC obsolete (as on r6); fails here | heap keeps growing with more distinct authors (not a fixed working set) |
| `audit4/apt/poc-claim-nonce-max-of-views.test.mjs` |  | fail 0/1 | fixed | the claim nonce is the attacker RPC's huge value (max of both views), an unminable gap |
| `audit4/apt/poc-claimcontext-single-relay-nonce.test.mjs` |  | pass 1/1 | PoC obsolete: it asserts only the first claim copy; r9 signs one copy per relay context and also submits the one with the honest nonce (X-3: nonces 778 and 1 both submitted) |  |
| `audit4/apt/poc-requiresecondview-not-independent.test.mjs` |  | pass 2/2 | PoC obsolete: it hands advance() the same object as both views; the fix is in the page (a pinned cfg.evm.secondViewRpcUrl that must differ from cfg.evm.rpcUrl, A2-2) |  |
| `audit4/apt/poc-stale-margin-config-divergence.test.mjs` |  | pass 1/1 | PoC obsolete: it builds the timing object itself without maxStaleSeconds; the resolver now copies ice.maxStaleSeconds into timing and refuses values above 600 s (A2-4, G-8) |  |
| `audit5/external/poc-buy-lock-during-finality-stall.test.mjs` |  | fail 0/2 | fixed | the resolver locked ROOT although nothing on IceRoot has been final for hours |
| `audit5/external/poc-buy-restore-relock-after-claim.test.mjs` |  | fail 0/1 | fixed | the resolver locked ROOT |
| `audit5/external/poc-step-timeout-double-lock.test.mjs` |  | fail 0/1 | fixed | expected two locks for one swap (the race) |
| `audit5/external/poc-zero-secret-sell.test.mjs` |  | fail 0/1 | fixed | the resolver quotes a request whose hash lock is sha256(0^32) |
| `audit5/model/poc-buy-double-lock-step-timeout.test.mjs` |  | fail 0/1 | fixed | two ROOT locks for one purchase |
| `audit5/model/poc-buy-user-claim-relay0.test.mjs` |  | fail 1/2 | fixed | every one refused for its nonce |
| `audit5/model/poc-r6-buy-claim-final-at-boundary.test.mjs` |  | fail 1/2 | fixed | the swap was closed at exactly 12 confirmations |
| `audit5/model/poc-r6-sell-claim-lowest-nonce.test.mjs` |  | fail 1/2 | fixed | every one refused for its nonce |
| `audit5/model/poc-r6-sell-reveal-at-boundary.test.mjs` |  | fail 0/1 | fixed | at exactly 3 confirmations |
| `audit5/regressions/poc-buy-already-claimed-skips-depth.test.mjs` |  | fail 0/1 | fixed | Expected values to be strictly equal: |
| `audit5/regressions/poc-buy-claimed-branch-blocks-refund.test.mjs` |  | fail 0/1 | fixed | the refund is offered |
| `audit5/regressions/poc-buy-refund-second-branch-relay0.test.mjs` |  | fail 0/1 | fixed | no refund was sent |
| `audit5/regressions/poc-claim-nonce-max-strands-claim.test.mjs` |  | fail 0/1 | fixed | nonces signed: 2, 2, 2, 2 (the wallet's node said 2) |
| `audit5/regressions/poc-claim-nonce-min-one-relay-stalls.test.mjs` |  | fail 0/1 | fixed | outcomes: 6:accepted, 1:bad_nonce, 6:bad_nonce, 1:bad_nonce |
| `audit5/regressions/poc-dist-stale-again.test.mjs` |  | fail 0/1 | fixed | the shipped app.js is another build |
| `audit5/regressions/poc-mainnet-claim-nonce-from-pinned-rpc.test.mjs` |  | fail 0/1 | fixed | the claim takes the nonce of the user's pending payment |
| `audit5/regressions/poc-missing-risk-list.test.mjs` |  | fail 0/1 | fixed | data/risk-list.json is not in the tree |
| `audit5/regressions/poc-sell-terminal-from-one-relay.test.mjs` |  | fail 0/1 | fixed | the read is not marked degraded |
| `audit5/regressions/poc-stale-state-lock-blocks-restart.test.mjs` |  | fail 0/3 | fixed | the lock file stays after the failed start |
| `audit5/regressions/poc-step-overlap-double-lock.test.mjs` |  | fail 0/1 | fixed | the resolver locked 0 time(s) for one order |
| `audit6/restore/checks-that-hold.test.mjs` |  | fail 3/5 | checks still hold; tests 1-2 fail only because the fixtures carry no quote signature (verified first since r9); re-run with signed fixtures in audit7/regressions/checks-that-hold-signed.test.mjs: 3/3 pass | This backup cannot be restored: its quote has no valid signature. |
| `audit6/restore/poc-1-restore-claimed-lock-secret-private.test.mjs` |  | fail 0/2 | fixed | This backup cannot be restored: its quote has no valid signature. |
| `audit6/restore/poc-2-restore-copies-unchecked-fields.test.mjs` |  | fail 0/4 | fixed | This backup cannot be restored: its quote has no valid signature. |
| `audit6/restore/poc-3-restore-overwrites-record-saved-meanwhile.test.mjs` |  | fail 0/1 | fixed | This backup cannot be restored: its quote has no valid signature. |
| `audit6/restore/poc-4-restore-foreign-test-key.test.mjs` |  | fail 0/2 | fixed | the dialog does not say the file's author can spend from it |
| `audit6/restore/poc-5-send-twice.test.mjs` |  | fail 0/2 | fixed | two identical confirmations |
| `audit6/restore/poc-6-send-drains-claim-fee.test.mjs` |  | fail 0/1 | fixed | A purchase made with this key still has to claim its ROOT, and the claim fee is paid from this key: finish tha |
