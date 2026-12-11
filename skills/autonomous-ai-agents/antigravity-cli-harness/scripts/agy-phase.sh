#!/usr/bin/env bash
# agy-phase.sh — one bounded phase per shot, with the launch-blip retry baked in.
#
#   agy-phase.sh <brief.md> <log-base> [model]
#   agy-phase.sh BRIEF-REVISIT-M2.md runs/agy_m2 gemini-4-neon-xhigh
#
# Intended to be launched as a detached job, not awaited in the foreground:
#   terminal(command="... agy-phase.sh ...", background=true, notify=true, workdir=<repo>)
#
# Writes <log-base>.json (the envelope: status/response/usage/duration) and
# <log-base>.<attempt>.err (stderr; launch failures land here and nowhere else).
#
# Retries ONLY on the server-side model-placeholder blip, which dies before any
# tool call (so a retry cannot duplicate edits). Any other non-zero exit is
# reported and stops: re-running an agent that already edited the tree is not
# safe, and a wrong model or a denied permission will not fix itself.
set -uo pipefail

export HOME="${HOME:-$HOME}"
WORKER="$HOME/.local/bin/agyworker"

BRIEF="${1:?usage: agy-phase.sh <brief.md> <log-base> [model]}"
BASE="${2:?usage: agy-phase.sh <brief.md> <log-base> [model]}"
MODEL="${3:-gemini-4-neon-xhigh}"

PROMPT="Read ${BRIEF} in full first — it is the complete contract for this run. Then execute it in this repo. Read the real code before writing anything; do not take the brief's findings on trust. Do not ask questions; record judgement calls where the brief says. Run the gates yourself and print the report section at the end."

rc=1
for i in 1 2 3; do
  AGY_MODEL="$MODEL" "$WORKER" --json "$PROMPT" > "${BASE}.json" 2> "${BASE}.${i}.err"
  rc=$?
  [ "$rc" -eq 0 ] && break

  if grep -q "unknown model key" "${BASE}.${i}.err"; then
    echo "attempt ${i}: MODEL_PLACEHOLDER launch blip — retrying in 60s" >&2
    sleep 60
  else
    echo "attempt ${i}: non-retryable launch failure (rc=${rc}) — read ${BASE}.${i}.err" >&2
    break
  fi
done

echo "FINAL_EXIT=${rc}" >&2
exit "$rc"
