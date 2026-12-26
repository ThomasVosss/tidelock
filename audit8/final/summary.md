# r14: end-to-end run and the reproductions

Local networks only: a fresh IceRoot devnet (`/tmp/r14-devnet`, one validator node and one relay
node) and hardhat nodes mining on an interval (a block every 2 s): 8545 for the end-to-end run,
8946 to 8948 for the reproductions. `src/`, `contracts/`, `web/`, `test/` and `scripts/` unmodified.
Every process started (resolvers, scenario runs, the end-to-end run, hardhat nodes, the devnet) was
stopped.

## End-to-end

`node scripts/e2e.mjs /tmp/r14-devnet http://127.97.0.11:27669/api http://127.0.0.1:8545; echo EXIT $?`,
the script unmodified: all six steps passed, `ALL END-TO-END CHECKS PASSED`, `EXIT 0`
(`docs/e2e-run.txt`). No change to `scripts/e2e.mjs` was needed.

## Reproductions (`scenario.mjs`, logs `scenario-*.log`, the resolvers' logs in `resolver-logs/`)

No loss in any of them; every user lock was claimed by the resolver.

| Scenario | r14 |
|---|---|
| S1 sale; first relay down, second says the user's lock is claimed | claimed through the second relay |
| S2 purchase; resolver killed after its ROOT lock, started from every crash layout of the save | stale `.lock` taken over; knew the swap in every layout; missing state with `.bak` present refused (as designed); tokens claimed |
| S3 purchase; reorganization drops the resolver's claim | claimed again, confirmed |
| S4 sale; reorganization drops the user's claim | client claimed again, then "completed" |
| S6 purchase; state restored from a copy made before the resolver's ROOT lock, after the margin | `found an earlier ROOT lock of ours for this swap in the journal`, tokens claimed |
| S7 sale; the same | `found an earlier lock of ours for this swap`, ROOT claimed |
| S8 sale; escrow lock in a mempool during a restore from before the swap | recovered when it landed, ROOT claimed |
| S9 purchase; ROOT lock in a mempool during the restore (resolver down 150 s) | recovered, tokens claimed |
| S10 sale; 5 200 dust ROOT locks to the resolver, then a rollback | sale recovered with one `/lock` read per relay at start-up (ready in 2 s), ROOT claimed |
