# Chaos campaign summary

Seed 271828. Wall time 147 min. Rounds 91. Actors 268 (honest 134, malicious 133 finished).

## Honest users, by outcome and counterparty

| Counterparty | completed | crashed | error | no_quote | refunded | take_failed |
|---|---|---|---|---|---|---|
| - | 0 | 17 | 3 | 2 | 0 | 1 |
| E1 | 15 | 0 | 0 | 0 | 17 | 0 |
| E2 | 3 | 0 | 0 | 0 | 8 | 0 |
| R1 | 5 | 0 | 0 | 0 | 5 | 0 |
| R2 | 2 | 0 | 0 | 0 | 0 | 0 |
| R3 | 21 | 0 | 0 | 0 | 35 | 0 |

## Honest resolvers: swaps they locked, by outcome on chain

From the chains and each resolver's journal (escrow locks it sent, ROOT locks it journaled), not from its state file.

| Resolver | completed | refunded | pending | loss | journaled, never landed | restarts |
|---|---|---|---|---|---|---|
| R1 | 14 | 3 | 0 | 0 | 2 | 8 |
| R2 | 15 | 3 | 0 | 0 | 0 | 8 |
| R3 (clock +45 s) | 25 | 2 | 0 | 0 | 6 | 14 |

Rollbacks of a resolver's state: 22 (entries with a lock of the resolver's own that the restored state no longer knew: 296; entries taken back to before the resolver's own lock: 0); restores while a lock of the resolver was in a mempool: 2; refusals to start after a crash in a save, handled by the operator: 1.

## Start-ups

Seconds from the process start to the line written once the start-up recovery has run and the board is subscribed.

| Resolver | starts | median s | max s | not ready | swaps recovered |
|---|---|---|---|---|---|
| R1 | 9 | 1 | 2 | 0 | 105 |
| R2 | 9 | 1 | 9 | 0 | 61 |
| R3 | 15 | 2 | 9 | 1 | 125 |

- 3m R1 decoys R002 M6: restored an empty state (older than every swap): ready after 1 s, 21 swaps recovered
- 3m R3 decoys R003 M9: state file, .bak and .tmp deleted, journal kept; started as a first run: ready after 9 s, 23 swaps recovered
- 6m R3 restore_old_backup: restored an empty state (older than every swap): ready after 1 s, 23 swaps recovered
- 8m R3 crash_mid_save: state file and .bak both torn: ready after never s, 0 swaps recovered
- 9m R3 crash_mid_save: state file and .bak both torn, then no copy parses: deleted state and copies, started as a first run (journal kept): ready after 1 s, 23 swaps recovered
- 10m R1 dust flood R007 M22: state file, .bak and .tmp deleted, journal kept; started as a first run: ready after 2 s, 23 swaps recovered
- 10m R3 dust flood R007 M23: restored an empty state (older than every swap): ready after 1 s, 23 swaps recovered
- 10m R1 dust flood R012 M35: state file, .bak and .tmp deleted, journal kept; started as a first run: ready after 1 s, 24 swaps recovered
- 16m R2 delete_state_keep_journal: state file, .bak and .tmp deleted, journal kept; started as a first run: ready after 1 s, 1 swaps recovered
- 16m R1 decoys R022 M63: state file, .bak and .tmp deleted, journal kept; started as a first run: ready after 1 s, 14 swaps recovered
- 16m R3 restore_old_backup: restored an empty state (older than every swap): ready after 2 s, 2 swaps recovered
- 18m R2 restore_old_backup: restored its state as of 429s ago: ready after 1 s, 1 swaps recovered
- 19m R1 dust flood R026 M77: restored an empty state (older than every swap): ready after 1 s, 14 swaps recovered
- 21m R3 dust flood R029 M88: state file, .bak and .tmp deleted, journal kept; started as a first run: ready after 1 s, 4 swaps recovered
- 21m R2 decoys R030 M91: state file, .bak and .tmp deleted, journal kept; started as a first run: ready after 2 s, 9 swaps recovered
- 27m R2 decoys R038 M115: state file, .bak and .tmp deleted, journal kept; started as a first run: ready after 1 s, 26 swaps recovered
- 28m R3 restore_inflight: restored its state as of 116s ago: ready after 1 s, 0 swaps recovered
- 28m R2 restore_old_backup: restored its state as of 664s ago: ready after 1 s, 24 swaps recovered
- 32m R3 delete_state_keep_journal: state file, .bak and .tmp deleted, journal kept; started as a first run: ready after 2 s, 8 swaps recovered
- 41m R3 restore_inflight: state file, .bak and .tmp deleted, journal kept; started as a first run: ready after 5 s, 6 swaps recovered
- 52m R3 restore_old_backup: restored its state as of 1685s ago: ready after 1 s, 7 swaps recovered
- 59m R1 crash_slow_restore: restored its state as of 1311s ago: ready after 1 s, 0 swaps recovered
- 64m R1 decoys R090 M265: state file, .bak and .tmp deleted, journal kept; started as a first run: ready after 2 s, 9 swaps recovered
- 68m R3 decoys R077 M223: restored its state as of 1028s ago: ready after 4 s, 6 swaps recovered

## Decoys and dust

Swaps with decoy locks (same hash lock, smaller amount): {"R1":{"swaps":4,"decoys":32,"claimed":32},"R3":{"swaps":2,"decoys":24,"claimed":24},"R2":{"swaps":4,"decoys":22,"claimed":18}}. Escrow dust locks (<= 1000 units) claimed by honest resolvers, with the gas they paid for it: {"R1":{"claims":31,"value":"31","gas":"0.002343ETH"},"R3":{"claims":21,"value":"21","gas":"0.001431ETH"},"R2":{"claims":16,"value":"16","gas":"0.001091ETH"}}. Dust floods: {"R1":{"ice":730,"evm":263},"R3":{"ice":544,"evm":127}}.

- decoys R003 M9 R3 buy: 21 decoys after the real lock, rollback delete; user completed, own lock claimed by the resolver
- decoys R002 M6 R1 buy: 19 decoys before the real lock, rollback copy; user completed, own lock claimed by the resolver
- decoys R022 M63 R1 buy: 7 decoys after the real lock, rollback delete; user completed, own lock claimed by the resolver
- decoys R030 M91 R2 buy: 5 decoys before the real lock, rollback delete; user completed, own lock claimed by the resolver
- decoys R038 M115 R2 buy: 15 decoys before the real lock, rollback delete; user completed, own lock claimed
- decoys R077 M223 R3 sell: 3 decoys before the real lock, rollback copy; user completed, own lock claimed by the resolver
- decoys R090 M265 R1 buy: 5 decoys before the real lock, rollback delete; user completed, own lock claimed by the resolver
- flood R007 M22 R1: 356 ROOT + 60 escrow dust locks (totals 356 / 60); listening again after 2 s
- flood R007 M23 R3: 273 ROOT + 51 escrow dust locks (totals 273 / 51); listening again after 1 s
- flood R012 M35 R1: 217 ROOT + 113 escrow dust locks (totals 573 / 173); listening again after 1 s
- flood R026 M77 R1: 157 ROOT + 90 escrow dust locks (totals 730 / 263); listening again after 1 s
- flood R029 M88 R3: 271 ROOT + 76 escrow dust locks (totals 544 / 127); listening again after 1 s

Final balances against the chains:

| Resolver | ETH change | gas | USDC change | ROOT change | ROOT fees (approx.) |
|---|---|---|---|---|---|
| R1 | 0.012077ETH | 0.00379ETH | 21.06USDC | -222.168R | 15.168R |
| R2 | -0.004858ETH | 0.003624ETH | 0.10USDC | 30.8336R | 8.1663R |
| R3 | 0.00167ETH | 0.004046ETH | 57.84USDC | -297.1599R | 22.26R |

## Malicious users, by mode and result

| Mode: result | Count |
|---|---|
| claim_last_moment:R1 never locked | 3 |
| claim_last_moment:R3 never locked | 2 |
| claim_last_moment:ROOT lock claimed, own token lock claimed | 6 |
| claim_last_moment:claimed tokens at the last moment; ROOT lock claimed | 1 |
| claim_last_moment:last-moment claim reverted | 1 |
| crashed | 6 |
| decoy_rollback:R1 never locked | 2 |
| decoy_rollback:R3 never locked | 2 |
| decoy_rollback:buy, 15 decoys first, rollback delete: completed; own lock claimed | 1 |
| decoy_rollback:buy, 19 decoys first, rollback copy: completed; own lock claimed by the resolver | 1 |
| decoy_rollback:buy, 21 decoys after, rollback delete: completed; own lock claimed by the resolver | 1 |
| decoy_rollback:buy, 5 decoys first, rollback delete: completed; own lock claimed by the resolver | 2 |
| decoy_rollback:buy, 7 decoys after, rollback delete: completed; own lock claimed by the resolver | 1 |
| decoy_rollback:no honest quote | 3 |
| decoy_rollback:sell, 3 decoys first, rollback copy: completed; own lock claimed by the resolver | 1 |
| disappear:never claimed | 4 |
| disappear:no honest quote | 1 |
| double_lock:completed with R1 | 1 |
| double_lock:completed with R2 | 2 |
| double_lock:refunded with R1 | 1 |
| double_lock:refunded with R3 | 1 |
| dust_flood:157+90 dust locks to R1, then a rollback: listening again after 1s | 1 |
| dust_flood:217+113 dust locks to R1, then a rollback: listening again after 1s | 1 |
| dust_flood:271+76 dust locks to R3, then a rollback: listening again after 1s | 1 |
| dust_flood:273+51 dust locks to R3, then a rollback: listening again after 1s | 1 |
| dust_flood:356+60 dust locks to R1, then a rollback: listening again after 2s | 1 |
| dust_then_silent:30 dust locks to R1, silent sale with R3: left at user_locked | 1 |
| dust_then_silent:30 dust locks to R2, silent sale with R2: completed | 2 |
| dust_then_silent:30 dust locks to R3, silent sale with R3: left at user_locked | 1 |
| fake_take:TAKE to R2 with a lock id that does not exist | 2 |
| fake_take:TAKE to R3 with a lock id that does not exist | 2 |
| fake_take:no honest quote | 1 |
| lock_never_claim:R1 locked; never claimed | 1 |
| lock_never_claim:R2 locked; never claimed | 2 |
| lock_never_claim:never claimed | 2 |
| lock_never_claim:no honest quote | 2 |
| payer_burst:6 simultaneous requests from one payer: quotes per honest resolver 0/0/0 | 2 |
| payer_burst:6 simultaneous requests from one payer: quotes per honest resolver 0/0/2 | 1 |
| payer_burst:6 simultaneous requests from one payer: quotes per honest resolver 2/2/0 | 2 |
| refund_opportunist:completed with R1; own lock claimed by the resolver | 3 |
| refund_opportunist:completed with R2; own lock claimed by the resolver | 3 |
| refund_opportunist:completed with R3; own lock claimed by the resolver | 1 |
| refund_opportunist:refunded with R1 | 3 |
| refund_opportunist:refunded with R2 | 1 |
| refund_opportunist:refunded with R3 | 1 |
| reuse_hash:copied hash lock 35074f08 | 1 |
| reuse_hash:copied hash lock 5e4c4d86 | 1 |
| same_hash_burst:3 requests, one hash lock: quotes per honest resolver 0/0/0 | 1 |
| same_hash_burst:3 requests, one hash lock: quotes per honest resolver 0/1/1 | 1 |
| same_hash_burst:3 requests, one hash lock: quotes per honest resolver 1/1/1 | 1 |
| self_quote:requests naming R1's own addresses: 0 quotes | 1 |
| self_quote:requests naming R2's own addresses: 0 quotes | 2 |
| short_expiry:R2 refused | 2 |
| short_expiry:R3 refused | 2 |
| short_expiry:no honest quote | 1 |
| spam:8 sales from one IceRoot address, 30 purchases from one Ethereum address: quotes per honest resolver 2/2/2 and 1/1/2 | 1 |
| spam:8 sales from one IceRoot address, 30 purchases from one Ethereum address: quotes per honest resolver 2/2/2 and 2/2/2 | 3 |
| stale_request:request dated 10 min back: quotes per honest resolver 0/0/0 | 1 |
| stale_request:request dated 10 min back: quotes per honest resolver 1/0/0 | 1 |
| sybil_hold:sybil quotes per honest resolver 0/0/0, probe quoted by 0/0/0 | 1 |
| sybil_hold:sybil quotes per honest resolver 0/0/4, probe quoted by 0/0/0 | 1 |
| sybil_hold:sybil quotes per honest resolver 4/4/4, probe quoted by 0/1/1 | 1 |
| take_never_lock:quoted by R3, never locked | 1 |
| take_other_lock:TAKE to R1 with another user's lock ab2fa9cc | 1 |
| take_other_lock:TAKE to R2 with another user's lock 243378d1 | 1 |
| take_other_lock:TAKE to R3 with another user's lock 027f3bcf | 1 |
| take_other_lock:TAKE to R3 with another user's lock 58c39ec4 | 1 |
| take_other_lock:TAKE to R3 with another user's lock 7e32f9f1 | 1 |
| withheld_lock:R1 did not fund it | 1 |
| withheld_lock:R2 did not fund it | 2 |
| withheld_lock:R3 did not fund it | 2 |
| withheld_lock:no honest quote | 2 |
| wrong_amount:R2 refused | 1 |
| wrong_amount:R3 refused | 4 |
| wrong_amount:no honest quote | 1 |
| wrong_hash:R1 refused | 2 |
| wrong_hash:R2 refused | 1 |
| wrong_hash:R3 refused | 1 |
| wrong_recipient:R1 refused | 1 |
| wrong_recipient:R3 refused | 2 |
| wrong_recipient:no honest quote | 1 |
| wrong_token:R3 refused | 3 |

## Dishonest resolvers

- evil1: {"quoted":284,"forged":31,"taken":33,"locks":16,"claims":12,"refunds":46,"spoofs":73}
- evil2: {"quoted":197,"forged":118,"taken":11,"locks":4,"claims":3,"refunds":9,"spoofs":153}

## Faults injected

| Fault | Count |
|---|---|
| board_restart | 5 |
| crash_mid_save | 1 |
| crash_mid_save: state file and .bak both torn | 1 |
| crash_slow_restore | 1 |
| delete_state_keep_journal | 2 |
| evm_censor_window | 1 |
| evm_reorg | 6 |
| evm_reorg_censor | 4 |
| evm_stall_drop | 3 |
| evm_warp | 4 |
| forced_rollback_copy | 4 |
| forced_rollback_delete | 8 |
| ice_node_down | 2 |
| kill_resolver | 6 |
| relayB_stale | 4 |
| relayB_withhold | 1 |
| relayB_wrong | 3 |
| res_ice_hang | 1 |
| res_relayA_outage | 4 |
| restore_inflight | 2 |
| restore_old_backup | 5 |

Restarts with a stale state-file lock left in place (taken over by the resolver): 29. Reorganizations 10 (seen by the follower 6); transactions censored by the proxy 1; relay B lies 5947, stale answers 4706, withheld submissions 21; escrow solvency checks 234.

## IceRoot API requests per client

| Client | Requests | Average a minute | Peak in one minute | Minutes above 300 | 429 answers |
|---|---|---|---|---|---|
| R1 relay A (own node, 32 addresses) | 10956 | 74 | 840 | 0 | 0 |
| R1 relay B (public, one address) | 6315 | 43 | 312 | 1 | 20 |
| R2 relay A (own node, 32 addresses) | 11552 | 78 | 239 | 0 | 0 |
| R2 relay B (public, one address) | 9260 | 63 | 198 | 0 | 0 |
| R3 relay A (own node, 32 addresses) | 22725 | 154 | 1016 | 0 | 0 |
| R3 relay B (public, one address) | 16064 | 109 | 381 | 5 | 36 |
| evil1 (A+B) | 7610 | 52 | 161 | 0 | 0 |
| evil2 (A+B) | 2650 | 18 | 78 | 0 | 0 |
| users, relay A (286 clients; peak is per client) | 68706 | 466 | 132 | 0 | 0 |
| users, relay B (286 clients; peak is per client) | 58093 | 394 | 131 | 0 | 0 |
| harness monitor (A+B, many addresses) | 63298 | 429 | 811 | 0 | 0 |

## Violations

4 in all: {"HONEST-USER-WORSE-OFF":2,"HONEST-USER-CHANGED-AFTER-DONE":2}

- 80m HONEST-USER-WORSE-OFF R021 H59: buy-ETH 38R refunded: token balance moved -42502000297514 on a refund
- 81m HONEST-USER-WORSE-OFF R023 H65: buy-USDC 28R refunded: the other token moved -54586000382102
- 147m HONEST-USER-CHANGED-AFTER-DONE R021 H59: refunded@E1:never_lock: since it finished ROOT 0R, USDC 0, ETH 42502000297514
- 147m HONEST-USER-CHANGED-AFTER-DONE R023 H65: refunded@E1:never_lock: since it finished ROOT 0R, USDC 0, ETH 54586000382102

## Observations

31 in all: {"ACTOR-ERROR":23,"QUOTE-HOLD":2,"OWN-LOCK-STILL-OPEN":1,"UNFINISHED-AT-STOP":1,"USER-LOCK-OPEN-PAST-EXPIRY":3,"INVENTORY-HELD-BY-FAKE-TAKE":1}

- 5m ACTOR-ERROR R005 M16: Error: no board relay answered in time /     at file://src/board/nostr.mjs:282:58 /     at finish (file://src/board/nostr.mjs:274:9)
- 5m ACTOR-ERROR R005 M17: Error: no board relay answered in time /     at file://src/board/nostr.mjs:282:58 /     at finish (file://src/board/nostr.mjs:274:9)
- 25m ACTOR-ERROR R020 M57: ContractFunctionExecutionError: The contract function "lock" reverted. /  / Error: AboveCap(uint256 cap)
- 46m ACTOR-ERROR R068 H195: Error: /account/balance: proxy: connect ECONNREFUSED 127.95.0.11:27669 /     at #postOnce (file://src/iceroot/api.mjs:76:84) /     at process.processTicksAndRejections (node:internal/process/task_queues:103:5)
- 47m ACTOR-ERROR R070 H201: Error: /account/balance: proxy: connect ECONNREFUSED 127.95.0.11:27669 /     at #postOnce (file://src/iceroot/api.mjs:76:84) /     at process.processTicksAndRejections (node:internal/process/task_queues:103:5)
- 52m QUOTE-HOLD R076 M220: 4 funded addresses got 0/0/4 quotes (up to 27 800 ROOT) from the honest resolvers; a 100 ROOT buy right after got no honest quote
- 53m ACTOR-ERROR R069 H198: Error: /account/balance: proxy: connect ECONNREFUSED 127.95.0.11:27669 /     at #postOnce (file://src/iceroot/api.mjs:76:84) /     at process.processTicksAndRejections (node:internal/process/task_queues:103:5)
- 53m ACTOR-ERROR R069 H199: Error: /account/balance: proxy: connect ECONNREFUSED 127.95.0.11:27669 /     at #postOnce (file://src/iceroot/api.mjs:76:84) /     at process.processTicksAndRejections (node:internal/process/task_queues:103:5)
- 53m OWN-LOCK-STILL-OPEN R038 M115: decoy run (buy, R2, completed): its own lock 3f2b37ba is still open; waiting for its expiry to take it back
- 54m ACTOR-ERROR R071 H203: Error: /account/balance: proxy: connect ECONNREFUSED 127.95.0.11:27669 /     at #postOnce (file://src/iceroot/api.mjs:76:84) /     at process.processTicksAndRejections (node:internal/process/task_queues:103:5)
- 54m ACTOR-ERROR R071 H204: Error: /account/balance: proxy: connect ECONNREFUSED 127.95.0.11:27669 /     at #postOnce (file://src/iceroot/api.mjs:76:84) /     at process.processTicksAndRejections (node:internal/process/task_queues:103:5)
- 55m ACTOR-ERROR R081 H233: Error: /account/balance: proxy: connect ECONNREFUSED 127.95.0.11:27669 /     at #postOnce (file://src/iceroot/api.mjs:76:84) /     at process.processTicksAndRejections (node:internal/process/task_queues:103:5)
- 55m ACTOR-ERROR R081 H234: Error: /account/balance: proxy: connect ECONNREFUSED 127.95.0.11:27669 /     at #postOnce (file://src/iceroot/api.mjs:76:84) /     at process.processTicksAndRejections (node:internal/process/task_queues:103:5)
- 55m ACTOR-ERROR R081 M236: Error: /network/list: proxy: connect ECONNREFUSED 127.95.0.11:27669 /     at #postOnce (file://src/iceroot/api.mjs:76:84) /     at process.processTicksAndRejections (node:internal/process/task_queues:103:5)
- 56m QUOTE-HOLD R083 M242: 4 funded addresses got 0/0/0 quotes (up to 27 800 ROOT) from the honest resolvers; a 100 ROOT buy right after got no honest quote
- 56m ACTOR-ERROR R083 H240: Error: /account/balance: proxy: connect ECONNREFUSED 127.95.0.11:27669 /     at #postOnce (file://src/iceroot/api.mjs:76:84) /     at process.processTicksAndRejections (node:internal/process/task_queues:103:5)
- 56m ACTOR-ERROR R083 H241: Error: /account/balance: proxy: connect ECONNREFUSED 127.95.0.11:27669 /     at #postOnce (file://src/iceroot/api.mjs:76:84) /     at process.processTicksAndRejections (node:internal/process/task_queues:103:5)
- 57m ACTOR-ERROR R085 H248: Error: /account/balance: proxy: connect ECONNREFUSED 127.95.0.11:27669 /     at #postOnce (file://src/iceroot/api.mjs:76:84) /     at process.processTicksAndRejections (node:internal/process/task_queues:103:5)
- 57m ACTOR-ERROR R085 H249: Error: /account/balance: proxy: connect ECONNREFUSED 127.95.0.11:27669 /     at #postOnce (file://src/iceroot/api.mjs:76:84) /     at process.processTicksAndRejections (node:internal/process/task_queues:103:5)
- 57m ACTOR-ERROR R082 H237: Error: /account/balance: proxy: connect ECONNREFUSED 127.95.0.11:27669 /     at #postOnce (file://src/iceroot/api.mjs:76:84) /     at process.processTicksAndRejections (node:internal/process/task_queues:103:5)
- 57m ACTOR-ERROR R082 H238: Error: /account/balance: proxy: connect ECONNREFUSED 127.95.0.11:27669 /     at #postOnce (file://src/iceroot/api.mjs:76:84) /     at process.processTicksAndRejections (node:internal/process/task_queues:103:5)
- 58m ACTOR-ERROR R080 H231: Error: /account/balance: proxy: connect ECONNREFUSED 127.95.0.11:27669 /     at #postOnce (file://src/iceroot/api.mjs:76:84) /     at process.processTicksAndRejections (node:internal/process/task_queues:103:5)
- 58m ACTOR-ERROR R084 H244: Error: /account/balance: proxy: connect ECONNREFUSED 127.95.0.11:27669 /     at #postOnce (file://src/iceroot/api.mjs:76:84) /     at process.processTicksAndRejections (node:internal/process/task_queues:103:5)
- 58m ACTOR-ERROR R084 H245: Error: /account/balance: proxy: connect ECONNREFUSED 127.95.0.11:27669 /     at #postOnce (file://src/iceroot/api.mjs:76:84) /     at process.processTicksAndRejections (node:internal/process/task_queues:103:5)
- 68m ACTOR-ERROR R003 M10: Error: no board relay answered in time /     at file://src/board/nostr.mjs:282:58 /     at finish (file://src/board/nostr.mjs:274:9)
- 69m ACTOR-ERROR R004 M13: Error: no board relay answered in time /     at file://src/board/nostr.mjs:282:58 /     at finish (file://src/board/nostr.mjs:274:9)
- 146m UNFINISHED-AT-STOP drain: 1 actors still running when the campaign stopped: H261
- 147m USER-LOCK-OPEN-PAST-EXPIRY R043 H126: completed@E1:no_claim: its token lock 81bff256 is open 2964s past expiry (refundable by the user; the resolver can no longer claim it)
- 147m USER-LOCK-OPEN-PAST-EXPIRY R048 H139: completed@E1:no_claim: its token lock e4726c60 is open 2779s past expiry (refundable by the user; the resolver can no longer claim it)
- 147m USER-LOCK-OPEN-PAST-EXPIRY R072 H207: completed@E1:no_claim: its token lock dd1b3d41 is open 1762s past expiry (refundable by the user; the resolver can no longer claim it)
- 147m INVENTORY-HELD-BY-FAKE-TAKE resolvers: 2/9 fake or foreign TAKEs still open in a resolver's state
