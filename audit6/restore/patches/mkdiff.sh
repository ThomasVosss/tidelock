#!/bin/sh
# Usage: mkdiff.sh <pristine tree> <patched tree> <file>...  (prints a git-style unified diff)
base=$1; new=$2; shift 2
for f in "$@"; do diff -u --label "a/$f" --label "b/$f" "$base/$f" "$new/$f"; done
exit 0
