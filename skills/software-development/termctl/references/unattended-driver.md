# The standing driver — an ordered plan, run unattended

The shape for "build this whole thing and keep going until the budget runs out": a plan, a
state file derived from it, one idempotent orchestrator, a gate, and a cron that never blocks.
Each piece is small and deterministic; the intelligence lives in the agent prompts, not the
plumbing.

## Layout

```
PLAN.md              the planner's output: ### M<n> — <name> headings, body = files/done test/risk
MILESTONES.json      DERIVED state: id, name, body, status, attempts, harness
PROGRESS.md          human-readable log (the owner's status-file convention)
tools/drive/
  milestones.py      sync (PLAN.md -> MILESTONES.json, status-preserving) | next | set | list
  gate.sh            the mechanical no-regression gate
  run_milestone.sh   <id> <harness>  — one bounded unattended job, logs/<id>-<harness>.log
  drive.sh           the orchestrator (idempotent)
  tick.sh            the cron entry point (must never block)
logs/                per-milestone logs + drive.log
```

## milestones.py

Parse with a single regex over the plan and rebuild the list, but **carry each milestone's
status forward by id** — a naive regeneration resets every status and the driver starts the
plan again from the top.

```python
HEAD = re.compile(r"^###\s+(M\d+)\s*[—\-–:]\s*(.+?)\s*$", re.M)
```

Statuses: `pending | in_progress | done | failed | blocked`. `next` returns the first
milestone not `done` (treating `failed` as retryable so a transient failure self-heals).
Increment `attempts` on the transition INTO `in_progress`, not on completion.

## run_milestone.sh

The prompt is DERIVED, not hand-written per milestone: read the plan, take the `### M<n>` body
verbatim, and wrap it in the standing rules. Those rules are the whole point — they are what
makes the same prompt work for twelve different milestones:

- Work only in the game/project subdirectory unless the milestone explicitly names another.
- **Do NOT commit and do NOT push** — the orchestrator does that after the gate passes.
- **Do NOT rebuild things already built** (the native library, the toolchain). If you believe a
  rebuild is required, say so in your report instead of doing it.
- Run the milestone's OWN done test and paste its output verbatim.
- Then run the gate and make sure it passes.
- End with: files changed, done-test output, what you could not do, the riskiest thing touched.

Harness dispatch is a `case` over one argument, so the ladder is a one-word change:

```bash
case "$HARNESS" in
  opus)    timeout "$T" env -u ANTHROPIC_BASE_URL -u ANTHROPIC_AUTH_TOKEN \
             ANTHROPIC_MODEL=claude-opus-5-5 "$CLAUDE" -p "$PROMPT" \
             --permission-mode bypassPermissions >> "$LOG" 2>&1 ;;
  sol)     timeout "$T" "$CODEX" exec --sandbox workspace-write -m gpt-6.2-sol "$PROMPT" >> "$LOG" 2>&1 ;;
  longcat) timeout "$T" "$CCNOUS" meituan/longcat-2.5:free -p "$PROMPT" \
             --permission-mode bypassPermissions >> "$LOG" 2>&1 ;;
esac
```

## The quota sentinel — do this before branching on anything

No harness exit code means "this model is out of budget". Convert the log text into one:

```bash
QUOTA_RE='usage limit|rate.?limit|429|too many requests|quota|credit balance|insufficient|resets at|reached your|overloaded|capacity'
if grep -qiE "$QUOTA_RE" "$LOG"; then echo "QUOTA" > "$LOGDIR/$ID.quota"; rc=42; fi
```

The orchestrator then treats `42` as "latch to the next rung and retry the SAME milestone", and
treats "already on the last rung + 42" as "all models spent — stop and say so loudly".

## drive.sh

```
--status   print milestones + active harness, exit
--reset    clear the harness latch back to the top rung
(default)  one step
```

One step, in order: busy-check → sync → next → attempt-cap check → mark in_progress → run the
harness (backgrounded, pid into the lockfile, `wait`) → branch on rc → gate → mark done →
**discard generated churn** → commit → push.

The attempt cap stops a milestone that fails for a real reason from consuming the whole budget:

```bash
if (( attempts >= MAX_ATTEMPTS )); then
  milestones.py set "$NEXT" blocked "exceeded $MAX_ATTEMPTS attempts"
  exit 3
fi
```

## tick.sh — the cron entry point

Runs every N minutes and MUST return immediately:

1. poke the auxiliary pipelines (asset generation etc.) — each detached and idempotent;
2. if a driver worker is already alive, do NOT start another — say so;
3. otherwise start the orchestrator detached (`setsid nohup drive.sh >> logs/tick.log &`);
4. print a compact status snapshot — milestone table, active harness, last lines of the driver
   log. That stdout is what the cron agent gets injected as context.

The cron job itself is then a thin reporter: read the snapshot plus the log tail and report.
Give it `continuity: true` so it can see its own previous message and avoid re-reporting an
unchanged state, and set `deliver` explicitly — the default is local-only, which means the
check-ins never reach the owner.

**Cron scripts must live under the profile's `scripts/` directory and be referenced by bare
filename** (absolute paths are refused). Keep the real logic in the project and put a one-line
shim in `scripts/` that execs it.

## Why the gate matters more here than usual

In an unattended loop there is no human between milestones, so "the agent said it finished" is
the only signal you would otherwise have. The gate is what makes `done` mean something. Two
rules: prove the gate can go RED for the right reason before trusting it (break the thing it
watches, watch it fail, restore, watch it pass), and let a gate failure mark the milestone
`failed` rather than shipped.
