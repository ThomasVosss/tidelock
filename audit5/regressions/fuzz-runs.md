# Fuzz runs on r6

All on scratch copies of r6 with data/risk-list.json in place, in-process networks only.

| Fuzzer | Command | Result |
|---|---|---|
| client (round 2) | `FUZZ_SEED=907334393 FUZZ_RUNS=400 node --test audit2/fuzz/client-fuzz.test.mjs` | 400 runs, 9 622 steps. One kind outside its list: `reveal-unsafe` (buy, honest relays, seed 1939462834, saved as `audit2/fuzz/cases/client-reveal-unsafe-1939462834.json`). Replayed with `audit3/client/replay-fuzz-cases.mjs`: identical on r4, r5 and r6, so not a regression (see findings.md, pre-existing note). Other kinds: as in audit2/fuzz/findings.md (colluding or faulty relays, user away) |
| client (round 2) | `FUZZ_SEED=777 FUZZ_RUNS=800 node --test audit2/fuzz/client-fuzz.test.mjs` | 800 runs: no kind outside its list (test passes) |
| round-3 client cases | `node audit3/client/replay-fuzz-cases.mjs` | `refund-blocked`: gone (since r5). `refund-blocked-by-relay`, `refund-not-offered-by-relay`, `refund-not-resent`, `throw-escapes`: still show, the same on r4 |
| resolver (round 2) | `FUZZ_SEED=4242 FUZZ_RUNS=40 node --test audit2/fuzz/resolver-fuzz.test.mjs` | As shipped the fuzzer cannot run on r5/r6: it deletes `state.json` but not `state.json.bak` between runs and the resolver refuses to start ("state.json is missing: restore it"). With a one-line shim (also delete `.bak` and `.tmp`): 40 runs, 766 steps, 2 041 ticks, 114 restarts, 284 requests; only kinds already in its list (`commit-stuck` x2, one with honest relays, seed 2602516553; `own-lock-not-refunded` x1, seed 3939047079) |
| escrow (round 3) | `node --test audit3/escrow/fuzz.test.mjs` (seed 1242863190) | Fails because its model does not know the r6 `BadHashLock` refusal of sha256(0): predicted `TransferFailed`, chain `BadHashLock`. Model update needed; no contract fault |
| escrow (round 1) | `node --test audit/escrow/fuzz.test.mjs` (seed 992904907) | Invariants hold |

The fuzzers do not exercise R1 (they never delay one read past `stepTimeoutMs`), R2 (no relay
lies about an account nonce) or R6 (no reorganization after a third-party claim); the PoCs do.
