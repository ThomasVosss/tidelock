#!/bin/sh
# Runs the round-8 web PoCs and checks.
#   sh audit8/web/run.sh                 against this tree: every PoC passes (it shows the problem)
#   TIDELOCK_ROOT=/path/to/patched sh audit8/web/run.sh
#                                        against a copy with patches/*.diff applied in order: every
#                                        PoC fails at the step that showed the problem, except the
#                                        control in poc-1; checks-that-hold passes in both cases.
# Needs google-chrome for the browser tests (they are skipped without it). No fixed ports.
cd "$(dirname "$0")/../.." || exit 1
node --test --test-concurrency=1 audit8/web/*.test.mjs
