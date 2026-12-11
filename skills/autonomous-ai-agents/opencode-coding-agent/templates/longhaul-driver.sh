#!/usr/bin/env bash
# TEMPLATE — long-haul staged agent driver for the OpenCode CLI.
#
# Copy into <project>/runs/driver.sh, replace the CONFIG block, write one
# KICKOFF-<stage>.txt per stage, then launch it as a tracked background process
# (terminal(background=true)) — NOT with inline nohup/setsid, which the harness
# rejects in foreground commands.
#
# What it buys you: stages run back to back unattended; each stage starts from
# MEASURED facts (a harness-run prelude, not the previous agent's summary); a
# checkpoint commit lands after every stage so a mid-chain death loses nothing;
# transient provider failures are retried with backoff while terminal ones abort
# immediately; a wall-clock deadline stops the chain in time for the verification
# stage to land inside the window the user asked for.
#
# Re-entrancy: marker files runs/checks/stageN_post.txt record completed stages,
# so a companion resume script can restart the chain at the first stage with no
# marker (do not re-run finished stages).
set -uo pipefail
cd "$(dirname "$0")/.."          # project root

# ------------------------------- CONFIG --------------------------------------
export PATH="$HOME/.opencode/bin:$PATH"
MODEL="${MODEL:-opencode/muse-spark-1.3-contributor-free}"
LOG=runs/driver.log
CHECK_DIR=runs/checks
STAGE_TIMEOUT="${STAGE_TIMEOUT:-10800}"  # hard cap per attempt (3h). Do NOT
                                         # tighten this: a cap that fires while
                                         # the agent is mid-edit leaves a
                                         # half-applied edit behind (one 90-min
                                         # kill left a module with a syntax
                                         # error and the whole tree not
                                         # compiling for every later stage).
BUDGET_HOURS="${BUDGET_HOURS:-7}"        # whole-chain deadline
START_STAGE="${START_STAGE:-1}"
STAGES=(KICKOFF-M0M3.txt KICKOFF-M4.txt KICKOFF-M5.txt KICKOFF-M6.txt KICKOFF-VERIFY.txt)
# -----------------------------------------------------------------------------

mkdir -p "$CHECK_DIR" runs
log() { echo "[$(date -u +%FT%TZ)] $*" >> "$LOG"; }

# One agent per tree: an unrelated opencode run in this dir would fight over the
# same files, so wait it out (bounded) before starting our stage.
wait_for_foreign_run() {
  waited=0
  while pgrep -f "opencode[ ]run" >/dev/null 2>&1; do
    [ "$waited" -ge 7200 ] && { log "foreign run still alive after 2h — proceeding"; return; }
    [ $((waited % 600)) -eq 0 ] && log "another opencode run is active; waiting (${waited}s)"
    sleep 120; waited=$((waited+120))
  done
}

is_terminal_error() {
  grep -qiE "invalid_api_key|insufficient (balance|funds)|billing|free tier can only|unauthorized" "$1" 2>/dev/null
}

DEADLINE=$(( $(date +%s) + BUDGET_HOURS*3600 ))
log "driver start model=$MODEL budget=${BUDGET_HOURS}h stages=${#STAGES[@]}"

for idx in "${!STAGES[@]}"; do
  stage=$((idx+1))
  [ "$stage" -lt "$START_STAGE" ] && continue
  K="${STAGES[$idx]}"
  [ -f "$K" ] || { log "stage $stage: no kickoff $K — skipping"; continue; }
  [ "$(date +%s)" -gt "$DEADLINE" ] && { log "deadline reached before stage $stage"; break; }
  wait_for_foreign_run

  # Prelude: RAW harness-run evidence. Replace with this project's real checks
  # (test suite, headless soak, build, tree listing, progress-file tail).
  PRELUDE=""
  if [ "$stage" -gt 1 ]; then
    { echo "### date";             date -u +%FT%TZ
      echo "### tree";             find . -path ./.git -prune -o -path ./node_modules -prune -o -type f -print | sort | head -80
      echo "### git status";       git status --porcelain | head -40
      echo "### tests";            ( cd core && timeout 420 ../toolchain/gleam test --target javascript 2>&1 | tail -40; echo "exit=${PIPESTATUS[0]}" )
      echo "### progress tail";    tail -60 PI-PROGRESS.md
    } > "$CHECK_DIR/stage${stage}_pre.txt" 2>&1
    PRELUDE="MEASURED STATE OF THIS REPO RIGHT NOW, produced by the outer harness (not by an agent). Treat every failure below as your first work item. Raw output:

$(tail -c 3000 "$CHECK_DIR/stage${stage}_pre.txt")

========================================================================
"
  fi

  attempt=0
  while : ; do
    attempt=$((attempt+1))
    [ "$(date +%s)" -gt "$DEADLINE" ] && { log "deadline mid-stage $stage"; break 2; }
    before_status=$(git status --porcelain | wc -l)
    before_prog=$(stat -c %Y PI-PROGRESS.md 2>/dev/null || echo 0)
    stagelog="runs/stage${stage}_run.log"
    log "stage $stage attempt $attempt: launching (timeout ${STAGE_TIMEOUT}s)"
    echo "=== stage $stage attempt $attempt $(date -u +%FT%TZ) model=$MODEL ===" >> "$stagelog"
    timeout "$STAGE_TIMEOUT" opencode run --auto -m "$MODEL" "$PRELUDE$(cat "$K")" >> "$stagelog" 2>&1
    code=$?

    # Evidence gate: exit code alone is not proof — require a changed repo.
    changed="no"
    { [ "$(stat -c %Y PI-PROGRESS.md 2>/dev/null || echo 0)" -gt "$before_prog" ] \
      || [ "$(git status --porcelain | wc -l)" -gt "$before_status" ]; } && changed="yes"
    log "stage $stage attempt $attempt: exit=$code repo_changed=$changed"
    [ "$code" -eq 0 ] && [ "$changed" = "yes" ] && break

    tail -40 "$stagelog" > runs/last_tail.txt
    if is_terminal_error runs/last_tail.txt; then log "TERMINAL error shape — aborting"; exit 1; fi
    size=$(stat -c %s "$stagelog" 2>/dev/null || echo 0)
    if [ "$size" -lt 2000 ]; then log "early death (log ${size}B) — backoff 240s"; sleep 240
    else log "productive but unfinished — retry in 60s"; sleep 60; fi
  done

  git add -A >> "$LOG" 2>&1
  git -c core.filemode=false commit -q -m "stage $stage checkpoint" >> "$LOG" 2>&1 || log "nothing to commit"
  # The agents never run git; the driver does. Push here so the forge copy can
  # never lag the work by more than one stage.
  git push origin main >> "$LOG" 2>&1 && log "stage $stage: pushed" || log "stage $stage: PUSH FAILED"
  log "stage $stage: checkpointed"
  { echo "### post check"; date -u +%FT%TZ; tail -40 PI-PROGRESS.md; } > "$CHECK_DIR/stage${stage}_post.txt" 2>&1
  # ^ that file IS the completion marker: a resume script restarts at the first
  #   stage lacking one, so a stage that died mid-way is simply re-run.

done

log "driver finished"
