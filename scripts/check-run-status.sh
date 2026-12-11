#!/usr/bin/env bash
# check-run-status.sh — deterministic status snapshot for a background agent run.
#
# This is a CRON MONITOR: it is run on a schedule by the cron job, and the cron
# agent is only woken when its output CHANGES (change-gated). So the output must
# be deterministic — file sizes, counts, process state — never timestamps,
# durations or free-form prose, or the job fires on every tick.
#
# Copy it into $HERMES_HOME/scripts/ and reference it by filename in the cron job
# (a copy under ~/.hermes/scripts/ passes creation but fails at tick time).
#
# Usage: check-run-status.sh
# Configure via environment (put these in the project's .env or in the script):
#   PROJ_DIR      project directory                       (default: $PWD)
#   ACTIVITY_FILE file whose growth means the run is alive (default: run.log)
#   DONE_FILES    space-separated deliverables that mean "finished"
#   RUN_PATTERN   pgrep -f pattern identifying the agent  (default: 'opencode run')
set -euo pipefail

D="${PROJ_DIR:-$PWD}"
ACTIVITY_FILE="${ACTIVITY_FILE:-run.log}"
DONE_FILES="${DONE_FILES:-}"
RUN_PATTERN="${RUN_PATTERN:-opencode run}"

# --- finished: every expected deliverable exists and is non-empty -------------
done_count=0
total=0
for f in $DONE_FILES; do
  total=$((total + 1))
  [ -s "$D/$f" ] && done_count=$((done_count + 1))
done
if [ "$total" -gt 0 ] && [ "$done_count" -eq "$total" ]; then
  echo "DONE: $done_count/$total deliverables present"
  for f in $DONE_FILES; do echo "  $f=$(stat -c %s "$D/$f" 2>/dev/null || echo 0)"; done
  exit 0
fi

# --- running: activity file growing + process alive ---------------------------
J=""
[ -f "$D/$ACTIVITY_FILE" ] && J="$D/$ACTIVITY_FILE"
P=$(pgrep -f "$RUN_PATTERN" 2>/dev/null | head -1 || true)
if [ -n "$J" ] && [ -n "$P" ]; then
  echo "RUNNING pid=$P log=$(stat -c %s "$J") deliverables=$done_count/$total"
  exit 0
fi

# --- otherwise: emit the launch log tail so a died-early run is visible -------
for L in "$D"/*_run.log "$D"/runs/*_run.log; do
  [ -s "$L" ] || continue
  echo "EXITED no-process log=$(basename "$L") size=$(stat -c %s "$L")"
  tail -c 200 "$L" | tr '\n' ' '
  echo
  exit 0
done

# No output at all = idle. The cron job stays silent.
exit 0
