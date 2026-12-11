---
name: delegated-project-protocol
description: "Use when running a scoped project through a coding agent."
version: 1.1.0
platforms: [linux]
metadata:
  hermes:
    tags: [Coding-Agent, Delegation, Workflow, Reports]
    related_skills: [opencode-coding-agent, git-forge-publishing, project-triage]
---

# Delegated Project Protocol

End-to-end workflow for handing a scoped project to a background coding agent
(research / planning / build phases) and staying the reviewer rather than the
implementer. The outer agent (Hermes) plans, briefs, verifies, commits and
publishes; the delegated agent does the long-running work. The delegated agent
below is `opencode` run headless — see the `opencode-coding-agent` skill for
install, auth and model-route details.

## 0. Project setup

- Create `$HOME/proj_<name>/` — one directory per project, never scatter files at
  the top level.
- `git init -b main`, set `user.name` / `user.email`, write `.gitignore` (run logs,
  vendored clones under `research/`, `__pycache__`, build output).
- Commit the brief FIRST so every run has a versioned anchor.
- Pin the model for the project in `opencode.json` in the project root (full
  `provider/model` ref) — the pin is what makes the tested route the one that
  runs. Do that BEFORE the first long run.
- Add the forge remote. `git-forge-publishing` covers repo creation, the
  push identity and read-back verification — do that BEFORE the first long run so
  a finished run can be pushed immediately.

## 1. The brief

Write `<NAME>-BRIEF.md` in the project root. Required sections:

- Mission + deliverable spec (exact output file, polished doc/code — not notes).
- Source material (repo URLs; demand cloning into `research/<repo>/` and reading
  actual source before designing — "design from memory of X" is a failure).
  Copy every input file INTO the project first: a headless `opencode run`
  declines file access outside its working directory.
- Hard constraints as numbered DO-NOT-VIOLATE items (versions, backend choices,
  scope exclusions, doctrine like "feel wins over correctness").
- The real research/design question framed explicitly, with the crappy shortcuts
  named and pre-rejected ("these WILL NOT DO").
- Deliverable structure (sections expected) and a phased M0..Mn plan with a
  definition-of-done per phase.
- Rules: never ask questions; record decisions D1..Dn; every turn must end with a
  tool call or a final answer (a text-only mid-task turn can end a headless
  `opencode run` early); no git commands inside runs (the outer agent commits);
  append dated entries to `PROGRESS.md`.

## 2. Launch

- ALWAYS launch against the project's `opencode.json` model pin (or name the full
  `provider/model` ref explicitly in the command), never a bare default-model
  run, so the route you smoke-tested is the one that runs.
- Smoke-test the route before the first real launch:
  `timeout 120 opencode run -m <provider/model> "Reply with exactly: OK"`.
  A 429 quota error is a rate limit (retry later), a 403/402 tier-or-billing
  error is a route/config problem — do not confuse the two, and re-probe with a
  longer budget before calling a model "slow".
- Launch in the background:
  `bash -c 'cd <projdir> && opencode run --auto --title <tag> -m <provider/model>
  "Read <BRIEF>.md and execute it fully..." > <tag>_run.log 2>&1'`
  with a background+notify terminal call — **the exit notification IS the
  self-closing check-in**. Never foreground it, never sleep-poll, and do not
  create a plain poller cron when exit-notify already tells you it finished.
  (`--auto` auto-approves the in-tree permission prompts headless cannot show a
  UI for; `--title` makes the session findable for later `--session` resumes.)
- Confirm it is alive: `pgrep -f "opencode run"` plus a peek at the log and the
  project tree after ~20 s. A quiet run log is NOT a stalled run — judge
  liveness from the tree (new/updated files, `PROGRESS.md` size), and when in
  doubt read the provider log (`~/.local/share/opencode/log/opencode.log`), whose
  tail carries the real error strings.

## 3. Check-in cron (only when the run may outlive attention, or needs a
multi-tick reviewer)

- Monitor scripts MUST live in the Hermes home's `scripts/` directory
  (`$HERMES_HOME/scripts/`). A copy placed under `~/.hermes/scripts/` passes
  creation but fails at tick time. Keep a copy in the project too.
- Monitor output must be DETERMINISTIC (file sizes, grep counts, process state —
  never timestamps or free-form prose), so the cron only fires the agent when
  something actually changed.
- Prompt structure: RUNNING → a `[SILENT]`-style status so the agent does nothing;
  EXITED → review the deliverable against the brief, verify claims against the
  actual source, commit, archive, deliver, then self-remove; died-early →
  relaunch with `>>` append and resume the SAME session
  (`--session <id>` from `opencode session list`) so the agent keeps its context.
- `attach_to_session=true` so the user can reply into the check-in thread;
  `context_from` a prior check-in job when one exists.
- One check-in job per project. Collapse duplicates rather than stacking them.

## 4. On run completion — the review is mandatory, not optional

1. Read the deliverable fully enough to judge every brief requirement.
2. **Spot-check claims against the cloned source** (grep the file/line cites and
   constants). Uncited or wrong cites = send it back for revision.
3. Grep for forbidden approaches — each hit must be an explicit rejection, not a
   live option.
4. Commit the deliverable, then archive the session:
   `opencode export <sessionID>` (id from `opencode session list` in the project
   dir) prints the whole session as one JSON document — redirect it:
   `opencode export <sessionID> > runs/<tag>.export.json`.
5. **DELIVERABLE TO CHAT = A SUMMARY MD, NEVER THE RAW EXPORT.** Generate it
   with `scripts/session_summary.py`:
   `python3 session_summary.py runs/<tag>.export.json runs/<tag>-summary.md
   [model]`. It extracts the user briefs, assistant turns and tool activity from
   the export and asks a cheap model for a structured ~400-word report. Deliver
   THAT file. The raw export stays in `runs/` as an archive the user can request
   on demand.
6. Deliver the summary plus a concise verdict (solid / needs follow-up), then
   remove the check-in cron.
7. If the result is thin or wrong: write a `<NAME>-REVISION-BRIEF.md` naming the
   exact correction, relaunch per §2 — resuming the SAME session — and repeat.
   Do not silently accept a wrong plan.

## 5. Revision loop

User corrections become REVISION briefs: a keep-what's-right list + the correction
+ what a failure looks like. The old plan's correct parts must be listed so they
survive; rewrite in place, never from scratch. When the same symptom returns
twice, the next brief fixes the CLASS (one named invariant, the entry mechanisms
enumerated, class-level regression tests) rather than patching another instance.

## 6. Publishing and the ship guard

- Publishing credentials live in the project `.env`; load with
  `set -a; source .env; set +a;` and read the artifact back from the publisher
  (build ID, version, download) to prove the push landed — a 200 is not proof.
- **SHIP GUARD — verify feature toggles in the EXPORTED/BUILT state.** A
  verification step that flips a demo/test toggle must restore it as part of the
  publish sequence itself, never as a maybe-later step. Grep the SOURCE state
  before every publish; do not try to verify a toggle inside a compiled artifact
  where identifiers are stripped. Re-pushing a fix is cheap; silently shipping a
  broken build is not.
- Push the repo to the forge in the same round as the publish — an unpushed
  deliverable is not delivered.

## 7. Implementation handoff

- Build runs follow the plan's phases M0..Mn verbatim — no milestone revisits a
  decided architecture. The per-phase DoD is the stop/continue gate.
- Same launch/review/archive machinery as §2–§4. `PROGRESS.md` gets a dated
  entry per milestone with decisions D<N>, verification evidence (exit codes,
  test output) and open issues O<N>.
- Verification rule for any built artifact: the build succeeding (exit 0) is not
  "done" — a real exercise of the deliverable must also pass.

## Known failure modes (learned the hard way)

- Cron monitor scripts: creating them under `~/.hermes/scripts/` succeeds, but
  ticks look in `$HERMES_HOME/scripts/` and fail silently. Copy there first.
- A text-only / thinking-only mid-task turn can end a headless `opencode run`
  prematurely — the brief's "every turn ends with a tool call or a final answer"
  rule is load-bearing.
- A headless run declines file access OUTSIDE its working directory
  (`external_directory`), even under `--auto` — stage every input and output
  path inside the project tree.
- A launcher wrapper's completion notification means nothing when the wrapper
  backgrounds the agent itself; get a real end-of-run signal by watching the
  agent's pid (`tail --pid=<pid> -f /dev/null`) or the terminal's own
  background+notify.
- Launch scripts must inherit the project's model pin; never re-pin a
  provider/model inside a launch script, or the run silently uses a route you
  did not test.
- A run can die mid-stream with no error anywhere, leaving uncommitted work —
  inventory the tree and checkpoint-commit BEFORE resuming the session.
- Large builds: confirm the model/provider with the user at launch — the spend is
  theirs, and a silent switch is a trust failure.
- Free-tier quota errors (429) are rate limits, not route errors: wait and retry,
  and fall back to a metered route only after telling the user.
