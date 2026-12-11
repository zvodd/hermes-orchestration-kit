#!/usr/bin/env bash
# watch-for-output.sh — monitor for files appearing in a directory.
#
# Same change-gated contract as check-run-status.sh: output NOTHING while the
# directory is empty (cron job stays silent), print the file list once anything
# lands. Deterministic: names and sizes, no timestamps.
#
# Usage: WATCH_DIR=/path/to/docs watch-for-output.sh
set -euo pipefail

WATCH_DIR="${WATCH_DIR:-$PWD/docs}"
[ -d "$WATCH_DIR" ] || exit 0

found=0
for f in "$WATCH_DIR"/*; do
  [ -e "$f" ] || continue
  echo "$(basename "$f") $(stat -c %s "$f")"
  found=1
done
[ "$found" -eq 1 ] && echo "count=$(ls -1 "$WATCH_DIR" | wc -l)"
exit 0
