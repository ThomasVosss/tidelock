#!/bin/sh
# Runs every earlier PoC file (audit/, audit2/, audit3/) of a tree, one file at a time, and writes
# one line per file: <path> <pass|fail> <tests passed>/<tests total>. Usage: run-earlier-pocs.sh <tree> <out>
tree=$1; out=$2; : > "$out"
cd "$tree" || exit 1
mkdir -p "$out.d"
find audit audit2 audit3 -name '*.test.mjs' | sort | xargs -P 6 -I{} sh -c '
  f={}; log="'"$out"'.d/$(echo $f | tr / _).log"
  timeout 900 node --test --test-timeout=600000 "$f" > "$log" 2>&1; rc=$?
  p=$(grep -E "^# pass " "$log" | awk "{print \$3}"); t=$(grep -E "^# tests " "$log" | awk "{print \$3}")
  if [ $rc -eq 0 ]; then r=pass; elif [ $rc -eq 124 ]; then r=timeout; else r=fail; fi
  echo "$f $r ${p:-0}/${t:-0}"' >> "$out"
sort -o "$out" "$out"
