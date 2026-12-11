# Unattended build driver — the concrete recipe

The shape behind SKILL.md §7. Three separate files, because each has a different failure mode
and you want to be able to run any of them by hand.

## The three pieces

| Piece | Calls | Must be |
|---|---|---|
| `run_step.sh <id> <harness>` | the worker harness once | blocking; writes `logs/<id>-<harness>.log`; exits with the harness's code |
| `drive.sh` | `run_step.sh` for the next pending step | **idempotent** — safe to call when busy, when everything is done, when a previous step failed |
| `tick.sh` | launches `drive.sh` detached, prints a status snapshot | **never blocks** — the scheduler's job is to poke and report, not to wait |

The scheduler (cron) runs `tick.sh`. `tick.sh` returns in a second; the work continues detached.
That split is what lets the check-in message describe progress instead of being a 90-minute hang.

## State, derived from the plan (never hand-maintained)

Parse the plan document into a machine state file so the plan stays the single source of truth:

- match milestone headings with a regex (`^###\s+(M\d+)\s*[—\-–:]\s*(.+)$`), take the body up to
  the next heading;
- on every sync, **preserve the existing `status`/`attempts` per id** and add new ids as pending —
  otherwise a resync resets finished work;
- `next` returns the first id whose status is pending/in_progress/failed, so a retry naturally
  picks up the step that did not finish.

## Exit-code contract

Make the codes carry meaning, because the orchestrator branches on them:

- `0` — the worker claimed success (still gate it yourself)
- `42` — **quota/rate limited**: the harness is spent. Latch to the next rung, retry the SAME step.
- `43` — **the window is exhausted and dated** ("you've hit your 5-hour limit, resets 8:20pm"):
  no work happened, so REFUND the attempt and record a hold instead of spending a rung.
- anything else — the step failed; count an attempt

Detect quota by scanning **only the harness's own final output**, anchored to whole phrases:

- **The body of a step log is the AGENT's diff and report, not the harness's chatter.** A broad
  pattern (`429|quota|limit|resets`) matches source code, test names and printed hashes: measured
  cases include a built artifact's sha256 containing `429` and a line of the worker's own Kotlin
  (`readAll(input, limit: Long)`). Each one produced a HOLD, and the chain sat dead for hours
  believing both subscriptions were spent while neither was.
- So: `tail -c 2000 "$LOG"` first, anchor the pattern to the harness's phrasing
  (`^You've hit your 5-hour limit`, `usage limit reached`, `exceeded your current quota`,
  `429 Too Many Requests`), and drop any candidate line that looks like diff or report output
  (contains `sha256`, starts with `PASS `/`-`/`+`, or is longer than ~200 chars).
- **Make ONE component the writer of the hold.** Have the runner that saw the message write a
  sentinel file with the reset epoch and let the orchestrator read that file — two independent
  parses of the same text will disagree, and the wrong one silently invents a reset time (a stray
  word parsed as "8:01pm" became an 11-hour hold). Default to a short retry when the file is absent.
- Prefer the harness asking for more: a wide `--sub-langs "en.*"`-style glob on a downloader pulls
  unrelated tracks and dies on `429`, taking the whole step with it. Tighten the request and pass
  the harness's ignore-errors flag so an optional piece cannot kill the required one.

Apply the hold detection to **every** harness, not to the one you happen to be running today. A
check written as `if harness == "first-rung" and ...` looks harmless and is the bug: the second
rung's refusal then falls through to the generic path and the run stops instead of waiting.

Write a sentinel file alongside the log when it fires, so the decision is inspectable after the
fact rather than re-derived by grepping again.

## The ladder and its latch

Keep the active harness in the state file (`active_harness`), not in the environment, so it
survives across ticks and across the loop re-exec. Provide a `--reset` that returns the latch to
the top rung, for when the owner tops the subscription back up.

**A spent harness is a HOLD, not a failure — and the hold must be keyed to the harness.** Record
`{harness, until, why}` when a refusal is datable, and note the reset wall-clock time parsed out of
the worker's own message. Then:

- Refund the attempt. An instant refusal did no work; counting it burns the budget the hold exists
  to protect, and after N of them the step is marked blocked and a blocked step gets SKIPPED — so
the rest of the plan then runs against a codebase missing that step. That is worse than the quota.
- On the next tick, if the active harness is held, **switch to the other rung when its window is
  open** and only genuinely wait when BOTH are held. A hold that always waits defeats the ladder;
  a ladder that cannot switch BACK dead-ends the moment the second rung runs out.
- Do NOT toggle rungs on a transient signal. "overloaded"/"capacity"/a bare 429 with no reset time
  is a retry-the-same-harness condition; toggling on it just ping-pongs and burns the other
  window too. Toggle only when the window can be dated.

The net contract to hold yourself to: **the build runs until BOTH subscriptions are exhausted**, not
until the first one is. Assert that by walking the ladder in your head against the state machine —
spent-first, spent-first-while-second-open, spent-both, second-spent-first-recovered — because the
three-rung version of this dead-ended exactly there.

## Gate hook

After a `0` from the harness, run the gate; only then mark the step done. On a gate failure mark
the step failed with a note naming the gate, so the next attempt sees a real signal. Keep the gate
cheap and mechanical — it exists to catch "this step broke the project", not to judge quality.

## Committing

Restore generated metadata paths, then stage by explicit path:

```bash
git -C "$REPO" checkout -- '*.import' '*.uid' 2>/dev/null || true
git -C "$REPO" add <the paths this step owns>
```

`git add -A` is only safe when you know no other worker has uncommitted work — which is exactly
the assumption a second concurrent worker breaks.

## Scheduler wiring gotchas

- A cron job's `script` must live under the profile's scripts dir and be referenced by **bare
  filename**; an absolute path is refused. Write a one-line shim there that execs the real script
  in the project, so the logic stays with the project.
- A job created from a CLI/desktop chat defaults to local-only delivery: the output is saved and
  visible in the run list but **nobody is notified**. Set an explicit gateway target (e.g.
  `deliver: telegram`) when the point is to be told.
- Turn on `continuity` so each run sees its own previous output — the reporting agent can then say
  what CHANGED since last time instead of repeating the whole state. Use `attach_to_session` when
  the owner should be able to reply into the thread.
- Write the reporting prompt so the mechanical work is done by the script and the agent only
  reasons and reports. Tell it explicitly not to start workers itself — the tick already did.
- **Tell the reporting agent not to EDIT the driver, and treat anything it commits as unreviewed.**
  A reporting prompt that says "keep things moving" invites it to "fix" the orchestration it is
  watching: expect a commit touching `drive.sh`/`run_milestone.sh` that you did not write and did
  not review. The change may even be well-reasoned and still break the design (a refusal-hold added
  for one harness silently disabled the rung switch). Grep the orchestration scripts' git log on the
  first check-in of any long run, and say the boundary in the prompt: report, do not modify the
  driver.

## Watching it

```bash
python3 tools/drive/state.py list      # per-step status and attempt counts
tail -30 logs/drive.log                # what the orchestrator decided
tail -12 logs/<id>-<harness>.log       # the worker's own report (buffered until done)
```

Busy-ness is a lockfile holding a pid; verify with `kill -0`, not by the file's existence — a stale
lock from a killed run otherwise blocks every future tick.
