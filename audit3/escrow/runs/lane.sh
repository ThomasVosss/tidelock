# One lane of fuzz runs; each run is its own process and log. Usage: bash lane.sh "SEED:SEQS:STEPS[:BUILD]" ...
cd /work/tidelock-r4
for spec in "$@"; do
  IFS=: read seed seqs steps build <<< "$spec"
  build=${build:-default}
  AUDIT_SKIP_COMPILE=1 ESCROW_BUILD=$build FUZZ_SEED=$seed FUZZ_SEQS=$seqs FUZZ_STEPS=$steps node --test audit3/escrow/fuzz.test.mjs > audit3/escrow/runs/seed$seed-$build-${seqs}x$steps.log 2>&1
done
