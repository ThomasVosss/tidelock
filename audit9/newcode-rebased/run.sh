#!/bin/sh
# Round-9 PoCs rebased on r13 (in process; no fixed ports). Run one file at a time: poc-4 measures
# how long a due claim waits behind the recovery, and a parallel run changes the timing.
#   sh audit9/newcode-rebased/run.sh       on r13: poc-1c, poc-3, poc-4 pass (problem shown);
#                                          poc-1 and poc-5 fail (fixed in r13, kept as checks)
#   on a copy with patches 01, 04, 03 applied in that order: every PoC fails at its asserted step
cd "$(dirname "$0")/../.." || exit 1
node --test --test-concurrency=1 audit9/newcode-rebased/*.test.mjs
