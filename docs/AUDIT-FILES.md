# The audit folders

`docs/AUDIT.md` is the security review: every finding, its severity and its fix. The `audit*`
folders hold the material behind it: proofs of concept, simulations, models and fuzzers, written by
each round against the version of the code it attacked.

**How to read a proof of concept.** Most `poc-*.test.mjs` files assert that the attack *succeeds*.
On the version they were written for they pass; on the current code they are expected to **fail**
at the step that showed the problem, which is how a fix was checked. A proof of concept that fails
on the current code is therefore a fixed finding, not a broken test. The suite that must pass is
`npm test`.

| Folder | Round | Code attacked | What is in it |
|---|---|---|---|
| `audit/` | 1 | first version | Board, escrow, IceRoot side, user against resolver and resolver against user, a whole-system simulation (`sim/`) |
| `audit2/` | 2 | second version | Ways around the checks, chain behaviour (reorganizations, stalls), economic attacks, fuzzers, the web page |
| `audit3/` | 3 | fourth version | Red team on the client (`apt/`), client, escrow review and fuzzer, model checker, resolver operations (restarts, backups, settings), the first chaos campaign (`chaos/`) |
| `audit4/` | 4 | fifth version | Second red-team pass on client and resolver |
| `audit5/` | 5 | sixth version, then the final one | External-style audit (`external/`), model check of both state machines (`model/`), regression hunt on all earlier fixes (`regressions/`) |
| `audit6/` | 6 | final version | Restoring from a backup and sending from the test key (`restore/`) |
| `audit7/` | 7 | final version | Regression hunt on every change since the sixth version (`regressions/`) |
| `audit8/` | 8 | final version | Invariants, property tests, fuzzing and economic attacks (`invariants/`); the web page (`web/`); chaos with state rollbacks (`chaos/`) |
| `audit9/` | 9 | final version | The newest fixes and code (`newcode/`, `newcode-rebased/`); timing rule against IceRoot's hash-lock rule (`mutation/`) |

The chaos campaign scripts (`audit3/chaos/chaos.mjs`, `scenario.mjs`) need a local IceRoot devnet and
a local Ethereum node; see the comments at the top of each file. Proofs of concept marked as needing
a devnet are skipped without one.

Status of every finding, by identifier, is in `docs/AUDIT.md`. A finding still open or accepted is
listed there under "Known and accepted" or "Still to do before mainnet". On the final version the
four reproductions S-1 to S-4 lose nothing and the end-to-end run passes (`docs/e2e-run.txt`).

Found something? See "Reporting a problem" in the README.
