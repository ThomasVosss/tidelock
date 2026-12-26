#!/bin/sh
# Runs the round-9 PoCs (in process: Hardhat, the harness's IceRoot node, a board relay on port 0).
#   sh audit9/newcode/run.sh            against this tree: every PoC passes (it shows the problem)
#   cd /path/to/patched && sh audit9/newcode/run.sh
#                                       on a copy with patches 01, 04, 02, 03, 05, 06, 07 applied in that
#                                       order: every PoC fails at its asserted step; controls pass.
cd "$(dirname "$0")/../.." || exit 1
node --test --test-concurrency=2 audit9/newcode/*.test.mjs
