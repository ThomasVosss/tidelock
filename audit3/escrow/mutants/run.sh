# Mutation check of the fuzzer: each mutant must be caught.
cd /work/tidelock-r4
for m in audit3/escrow/mutants/m*.sol; do
  out=$(AUDIT_SKIP_COMPILE=1 ESCROW_SOURCE=$m FUZZ_SEED=11 FUZZ_SEQS=300 FUZZ_STEPS=30 node --test audit3/escrow/fuzz.test.mjs 2>&1)
  if echo "$out" | grep -q "all invariants held"; then echo "$(basename $m): NOT CAUGHT"; else echo "$(basename $m): caught: $(echo "$out" | grep -m1 -A2 'error:' | tail -2 | tr -s ' ' | head -c 200) [$(echo "$out" | grep -m1 -o 'sequence [0-9]*, step [0-9]*')]"; fi
done
