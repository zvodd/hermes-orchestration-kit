---
name: code-task-delegation
description: Use when routing a coding task to a worker harness.
version: 1.3.0
author: Hermes Agent
license: MIT
metadata:
  hermes:
    tags: [delegation, codex, claude-code, cua, agent-harness, termctl]
    related_skills: [termctl, codex, talos-cluster-ops, pi-dev-harness, antigravity-cli-harness]
---

# Code-task delegation — mux across worker harnesses

Hermes keeps the plan and the checks; a worker harness does the building. Choose the
harness by **where the entitlement lives and what the task needs** — not by habit. Each
harness has its own skill for mechanics; this one is the router plus the traps.

Where the run *happens* is a separate question: Hermes itself runs on the box that holds its
state, and any job that needs a real environment — a desktop, a toolchain with the right
packages, a disk that survives the session — runs on the node through
`delegate-workspace-task`. Picking the harness does not place the process.

## When to Use

Any time a build is handed off: "delegate this", "have the agent implement X", a multi-item
batch, or a task that needs a harness other than Hermes itself. Also load it when a delegated
run fails oddly (refused shell, silent model swap, stalled turn) — the traps below are why.

## 1. Route the task

| Task shape | Harness | Bills to | Load |
|---|---|---|---|
| **Standard subagent work** — CLI/repo build, shell-heavy, batches, tests | **pi.dev** (`pi -p`, `~/.local/bin/pi`) | ChatGPT Plus sub | `pi-dev-harness` |
| Same, on the **Google AI Pro** plan (`agyworker`, `~/.local/bin/agy`), or when pi is rate-limited | **agy** (Antigravity CLI) | Google AI Pro | `antigravity-cli-harness` |
| Reasoning, research, parallel fan-out, no PTY needed | **`delegate_task` children** | ChatGPT/Codex sub | (toolset, no skill) |
| GUI desktop, browser flow, an app with no CLI | **AutoClaw on CUA** (Talos pod) | Z.ai sub via GUI | `talos-cluster-ops` |
| Fallback only: pi itself is broken for this shape | **Codex CLI** (`codex exec`) | ChatGPT/Codex sub | `codex` |

**pi.dev is the rotation.** Codex CLI is no longer the standard subagent harness — it is a
fallback to reach for only after pi has demonstrably failed the job (a shape pi cannot run at
all, not a task that merely failed once). Claude Code is **retired outright** (skill deleted,
lane dropped 2026-12-03): no Anthropic-sub execution path exists, so do not reintroduce one.
pi runs the same ChatGPT subscription pi always did, so there is no billing reason to prefer
Codex.

**agy is the second lane, not a third opinion.** Antigravity CLI drives the Google AI Pro
plan and is the only sanctioned way that plan reaches an agent loop today (pi has no
built-in google-ai-plan provider yet — draft PR, not shipped). Use it when the spend should
land on Google, when pi's model is the wrong family for the task, or as the fallback when
pi hits a subscription limit. Same worker rules apply: bounded prompt, explicit cwd, verify
the artifact instead of trusting the reply.

**Talos/CUA work starts with `delegate-workspace-task`.** The table above selects a harness and billing route; it does not place the process. The remote skill owns placement and file handoff. The built-in `delegate_task` does not select a remote workspace.

Bounded, verifiable, one-harness work is the default. Escalate to a second harness only
when the first genuinely cannot do the job (no GUI, wrong sub, no shell).

**Not every task is a delegation.** A bounded change to code you already have — one build step,
one client file, a config move, a rename — is faster done by Hermes than briefed to a worker, and
asking the owner to pick a worker model for it costs a round trip and reads as ceremony. Route to
a harness when the work is large, repeats across many items, needs a toolchain you do not have, or
wants parallel lanes. Take the owner's framing as the signal: when they describe the work as "just
changing the packaging", they expect it done in place.

**Never build a model gateway to move a subscription between harnesses.** Standing up a proxy
(CLIProxyAPI and friends) so that DSH/pi/opencode can run Claude or Codex on our subscriptions
buys nothing and costs a live service holding the OAuth stores plus callback plumbing that has
to be pasted by hand because the login browser is not on the worker box. The harness owns the
tools; the gateway only moves tokens. If a harness cannot do the job, **change the harness**
(pi, `agyworker`, or the Codex CLI), not the route. OpenAI-served models stay on pi/Codex;
Anthropic-sub work has **no lane at all** since Claude Code was retired.

**Before wrapping a CLI in a PTY, check for a print/headless mode.** `pi -p`, `gemini -p` and
`agy --print` are documented first-class headless surfaces with machine-readable output
(`--format json` / `--output-format json`), and scripted use of them is not penalised by the
provider — so no `termctl` and no keystroke-driving. Reach for the PTY only when the harness
performs its real work inside an interactive session rather
than merely because the tool draws a TUI. A subscription with no pi provider at all — Google
AI Pro today — runs through **its vendor CLI** (`agy`), never through a third-party pi extension:
`pi-dev-harness` → `references/cli-subscription-lanes.md`.

**Check the vendor's own build before reaching for a bridge.** When a lane looks missing, the
first question is whether the project is shipping it natively; the owner reads the ecosystem
and will answer "that should be built in to X". A teaser article or tweet describes a branch,
not a release — confirm from the project's own docs/release notes/changelog, and treat an
unofficial bridge as a stopgap that has to be named as one.

## 1b. Re-foundation rounds — measure, then stage the rewrite

When the ask is "the codebase is trash, revisit the whole thing" rather than a fix, the
deliverable is an ARCHITECTURE, and the round is won or lost before the worker starts.

- **Measure the complaint before you brief it.** The owner's gripes are direction, not
  findings: turn each one into a number or a `file:line` and put it in the brief. LOC per file
  and per directory, search the test tree for what it actually instantiates, and the real shape of any
  "clean seam" a previous round claimed. A modernisation can be a VENEER: contract modules
  totalling a few hundred lines of comments, each headed "canonical impl lives in <the 4k-line
  monolith>", while every suite instantiates that monolith — so the advertised plugin surface
  is never exercised and nothing but the comment asserts it exists. Say this in the brief with
  numbers; a worker handed "make it clean" will produce a second veneer over the same code.
- **Freeze what is the asset, and say so.** In a port or rewrite the behaviour already achieved
  (state table, feel constants, the written spec) is the part not to renegotiate; the refactor
  changes ownership and structure, not feel. Name the reference implementation of record and
  require `file:line` cites from it for every behavioural claim; the audit REPORTS deltas
  against it rather than silently "fixing" them.
- **Stage it: audit → parity matrix → architecture → walking skeleton, then port.** No single
  print run rewrites thousands of lines well, and the target architecture needs the owner's
  veto before the port spends its budget on it. Phase 1 is evidence + target layout + one
  working vertical slice, with an explicit **OPEN DECISIONS** section (naming, module
  boundaries, what survives) as the veto surface — never a question back to the harness.
- **Build alongside, on a branch, with the old gate green.** Take a baseline of the existing
  suite yourself before launch (count the passes, not the exit code) and require it unchanged
  after every phase; phase 1 adds the new module next to the legacy one and deletes nothing.
  Each deletion is a later phase whose price of entry is that baseline, which is also how you
  keep a working build to playtest while the rewrite is in flight.
- **The contract is a FILE in the repo, launched with a one-line pointer.** Write the brief to
  `BRIEF-REVISIT-<n>.md` at the project root and prompt only "read <path> in full, execute it".
  A multi-KB brief pasted on the command line is unreviewable, gets re-quoted wrong, and is
  gone the moment the shell exits; the committed file is diffable evidence of exactly what the
  worker was asked when you judge its output, and it is the document the next phase amends.
  Sections that earn their place every time: product intent, measured current state, the
  non-negotiables, the `.tscn`/asset law, the gates with their exact commands, rules of
  engagement, and out-of-scope.
- **Spot-check the audit before relaying it to the owner.** The worker writes the audit and the
  owner reads it as fact; verify two or three headline claims against the source yourself first
  (one `search_files`/`read_file` each). Check the PREMISE too: an "inverted constant table" is only a
  bug if the enum ordering really differs, which one read of the constants settles. Claims that
  survive make the rest believable; one that does not means the doc gets re-audited by hand.
- **Write the owner's veto answers back into the doc, then brief the next phase from it.**
  When he ratifies the OPEN DECISIONS list — or flips one and adds scope — edit that section to
  say RATIFIED with what changed, give any new item the next OD number, and amend the phase-table
  row that now owns the work. The next phase's brief then cites binding contract instead of a
  proposal, and his reasoning survives the compaction that eats the chat. Answering "noted" in
  chat only is the failure: the worker re-reads the doc, not the conversation.
- **A capability the owner names but declines to schedule is a SEAM obligation, not scope.**
  "We do want X, but that's an implementation consideration, not a milestone" means: record what X
  needs (state field, action ids from a reserved range, a host-side hook, one doc paragraph),
  schedule it into the existing phase table where it actually belongs, and put an explicit "do not
  implement, do not foreclose" line in the current phase's brief. Reply with where each item
  landed and why, not a restatement of what he said.

## 2. Never bridge a subscription model into another harness (the Claude Code lesson)

Claude Code's auto-mode Bash safety classifier is Anthropic-served. On a bridged or
non-Anthropic model **every Bash call is refused** — "<model> is temporarily unavailable, so
auto mode cannot determine the safety of Bash right now" — while text and file edits keep
working. It is not quota and not a bridge fault. That is why the Anthropic-shaped bridge
(`proj_props_bakeoff/tools/codex_anthropic_bridge.py`, `ccgpt`) was retired 2026-11-18: it
reached the models, then lost the shell. Use the Codex CLI natively for OpenAI-sub work.

Corollary: on a non-Anthropic gateway model, stop retrying Bash, make the edits, and run the
build and the checks yourself.

## 3. Model ladder — ChatGPT/Codex sub (verified 2026-11-18)

- **mid = `gpt-6.2-sol`** — the default for every worker run (took the old `gpt-6.1-terra` slot)
- **top = `gpt-6.2-astra`** — hard reasoning (took the old `gpt-6.1-sol` slot)
- `gpt-6.1-*` still serves but is the previous generation; 6.2 is priced at the tier below it
- **Not out yet** (2026-11-18): `gpt-6.2-terra`, `gpt-6.2-luna`, bare `gpt-6.2` → 400 today.
  These are unreleased rungs of the 6.2 ladder, **not** an entitlement gap — re-probe the
  ladder when a new tier ships (one `hermes chat -q` + a log check) and move the slots down
  as it fills in.
- **Account-level refusal**: `gpt-5.x-codex` — "not supported when using Codex with a ChatGPT
  account". That one is a rule, not a release schedule.

**A probe can lie.** An unsupported id returns the 400 and then **silently falls back** to
`custom:neuralwatt`, which answers "ok" — the one-shot looks like success. Always confirm in
the log, not the reply:

```bash
grep -a 'provider=openai-codex' $HERMES_HOME/logs/agent.log | tail -5
# the requested model must appear with provider=openai-codex and no 'not supported' line
```

Confirm model and provider with the owner before launching a run; a silent swap is a
billing decision, not a detail.

## 4. Codex CLI (OpenAI sub) — fallback, not the rotation

Standard subagent work now goes to pi.dev (§1, `pi-dev-harness`). Keep this section for
the cases pi cannot serve — a codex-specific feature, a pi regression — and for the
billing/verification rules, which still apply verbatim.

Installed at `~/.local/bin/codex` (npm prefix there is root-owned). Config:
`~/.codex/config.toml` — `model`, `approval_policy`, `sandbox_mode`, network access.

```bash
codex login status                      # expect: Logged in using ChatGPT
codex login --device-auth               # re-auth: background + pty, hand over URL + code

# one-shot build in a repo (Codex refuses to run outside a git repo)
terminal(command="codex exec --sandbox workspace-write '<bounded task>'",
         workdir="<repo>", background=True, pty=True, notify=True)
```

- **`workspace-write` makes `.git` read-only, so the worker CANNOT commit in place.** Measured
  2026-11-25: a codex run did all the work, then reported `fatal: Unable to create
  '<repo>/.git/index.lock': Read-only file system`, made its commit in a throwaway clone under
  `/tmp`, and left the real tree dirty with a patch file outside the repo. Expect exactly this
  shape: the deliverables ARE in the working tree (they are real), the commit is not. So **do not
  brief the worker to "commit and leave the tree clean" as if it can** — say "leave the tree clean
  and report the paths you changed", then commit and push yourself from the parent, which is where
  publication belongs anyway. Read `git status` before believing any claim about what landed.
- `--sandbox workspace-write` auto-approves edits inside the repo — the normal build mode.
- If bubblewrap fails in a gateway/service context (`setting up uid map: Permission denied`),
  use `--sandbox danger-full-access` and lean on process boundaries: explicit `workdir`, clean
  `git status` before launch, narrow prompt, `git diff` review afterwards.
- **Pre-chew the toolchain: run the extraction yourself, hand the worker TEXT.** When a task needs
  a heavy toolchain the worker's box does not have (a decompiler, an SDK, a device or pod the
  harness cannot reach), the worker spends its budget on plumbing instead of the job — or bails on
  a missing binary. Do that step yourself once in the container that has the tools, dump it to text
  (string tables, decoded manifests, corpora, fixtures), commit the corpus into the repo with the
  binaries gitignored, and let the worker reason over text. Measured: a worker handed a
  pre-extracted corpus plus a written brief cleared a full reversing + spec + client job's
  acceptance bar in its first 90 seconds, on the default model, first try.
- **Put the brief in the repo as a file and point the harness at it.** Commit `WORKER-BRIEF-<n>.md`
  next to the corpus, launch with a short prompt that says "execute the brief", and keep the
  standing-orders section reusable verbatim for the next one. A long prompt on the command line is
  unreviewable, and the brief in the tree is diffable evidence of what the worker was actually
  asked to do when you judge its output.
- One task per invocation, with the acceptance check written in the brief and echoed in the
  prompt ("then run it and report the exact output"). Verify the artifact yourself; the
  transcript is a claim.
- **`--model` must come BEFORE the subcommand.** `codex exec -m gpt-6.2-astra ...` is SILENTLY
  IGNORED — the profile pin (`~/.codex/config.toml`, `model = "gpt-6.2-sol"`) wins and the run goes
  out on the pinned tier, exactly the silent-swap shape from §3. `codex -m gpt-6.2-astra exec ...`
  (global position) DOES apply it. Measured 2026-11-24: the misplaced flag produced 28/28 calls on
  `gpt-6.2-sol` and zero requests for astra anywhere in the log; the corrected position produced a
  session whose rollout JSONL records `gpt-6.2-astra`. Check which model actually ran with
  `find ~/.codex/sessions -name '*.jsonl' | sort | tail -1` and read its `model` fields, or
  `grep -a 'provider=openai-codex' $HERMES_HOME/logs/agent.log | tail`. It must also run INSIDE a git repo:
  outside one codex refuses outright ("Not inside a trusted directory and --skip-git-repo-check was
  not specified"), so a probe launched from a scratch dir exits without making any call and its
  rollout still records the requested model — a green-looking log for a run that never happened.
  Confirmed 2026-11-25: global position, inside a repo, produced an assistant turn on gpt-6.2-astra.

## 5. AutoClaw on CUA (GUI worker)

For work that needs a real desktop. The pod, the CDP composer drive, the symlink that points
its workspace at a repo, and the approval polling all live in the `talos-cluster-ops` skill
(the `autoclaw-cua-workspace-setup` reference). Hand the owner the
deskview link for any login step and stop driving.

## 6. Driving a long build unattended (many steps, hours, no babysitting)

For a plan with N milestones and an entitlement that runs out before the work does. Split it
into three pieces and keep them separate: a **runner** for one step, an **orchestrator** that
does one step and is safe to call again, and a **tick** the scheduler pokes. Concrete script
shapes, exit codes and quota patterns: `references/unattended-build-driver.md`.

- **The schedule is a supervisor interval, never the step rate.** An orchestrator that runs ONE
  step and exits, driven by a 30-minute cron, idles a 10-minute step for 20 minutes — a third
  duty cycle for no reason. Chain steps back-to-back inside ONE detached process (re-exec
  yourself while a loop flag is set) and let the cron only restart you if you died. Submit the
  PLAN to the scheduler, not the step.
- **Fail over between harnesses on a QUOTA signal, not on failure.** "This model is spent" and
  "this step failed" must exit DIFFERENT codes: grep the harness log for quota/rate-limit
  language and latch to the next rung of the ladder on the former, count an attempt on the
  latter. A generic non-zero that triggers failover turns an ordinary failing step into a silent
  model switch; a spent model retried is a wasted hour.
- **The ladder must walk BOTH ways, and an exhausted window is a HOLD, not a failure.** Record the
  hold per harness with its reset time and refund the attempt — an instant refusal did no work, and
  after N of them the step is marked blocked, which means it gets SKIPPED and the rest of the plan
  runs against a codebase missing it. Then switch to the other rung while its window is open, and
  wait only when both are spent. A hold that always waits defeats the point of a ladder; a ladder
  that only ever goes down dead-ends the moment the last rung runs out. Do not toggle rungs on a
  bare 429 — that ping-pongs and burns the other window too. The contract: **run until BOTH
  subscriptions are gone, not until the first one is.**
- **Bound attempts per step and halt on a block.** Mark the step blocked after N failures and
  stop the run so a human looks. An unbounded retry loop spends the whole entitlement on the one
  step that cannot pass.
- **Gate every step yourself and only advance on a green gate.** The worker's "done" is a claim;
  run your own cheap mechanical gate between steps (does it still build/boot/parse) so a
  regression is attributed to the step that carried it. Prove the gate can go red for the RIGHT
  reason before the first run — a gate that has never failed is untested.
- **Gate hygiene is a reference, not a pile of bullets here.** Derive every assertion from a written
  spec line (an assertion you cannot cite will eventually fail a correct artifact), prove the gate can
  go red for the right reason before the first real run, make it re-runnable over its own leftovers,
  fail LOUDLY on anything unrunnable, demand only artifacts the step's own brief authorises it to
  write, keep it path-agnostic about where a test lives, and label a control-sized input result as a
  control result. Read `references/acceptance-gates.md` before writing or repairing any gate: the
  derivation, the failure-class table (product defect vs over-strict gate vs environment vs inherited
  WIP vs unrunnable live check) and the full checklist live there.
- **"Missing feature" is three different diagnoses: not written, uncommitted, or undeployed.** When the
  owner reports a capability that does not exist, find out which one it is BEFORE commissioning work:
  grep the working tree for the feature, `git log -- <path>` for whether it ever got committed, then
  fetch the live response for whether it is deployed. Measured: the store computed per-stage progress,
  the client already parsed it, the retry endpoint existed — and the owner saw nothing, because the
  running build predated all of it and the live payload had no such key at all. Only the third gap
  needs a deploy (extending a frozen contract additively is the sanctioned route); commissioning a lane
  for it burns a whole attempt budget rebuilding something that already exists.
- **Commit by explicit path, not `git add -A`, whenever another worker may be mid-flight.** A
  shared working tree means a broad stage swallows a second worker's uncommitted edits into the
  wrong commit. Stage the paths this step owns. This binds the ORCHESTRATOR too, and that is the
  harder case to notice: a broad `git add -A` from the orchestrator swept a running lane's mid-step
  work into an unrelated commit, and the driver then saw nothing to stage when that lane's gate
  finally went green — one bookkeeping slip, two confusing symptoms.
- **Uncommitted lane output is an INHERITED IMPLEMENTATION to the next lane, not background noise.**
  A later step starts in the same tree, finds the earlier lanes' uncommitted work, and — in its own
  words on a measured run — "treated the existing changes in the shared working tree as the
  implementation to verify and extend", burning every attempt on someone else's WIP. Preserve a red
  step's output as a labelled commit (`wip(<step>): … — UNVERIFIED, preserved so the next lane starts
  from a clean tree`) BEFORE the next step launches, and state in the brief that the tree is clean.
- **Ship over gate: never hold a working artifact behind a long or rate-limit-prone gate.** The
  owner's standing rule: "we can't rely on these gates all the time, sometimes we are gonna be rate
  limited. LET THE USER verify functionally by USING the app." He playtests; a 40-minute live run
  standing between him and the build IS the failure being objected to, and a quota-exhausted gate
  would hold it forever. So the only hard precondition for a deploy is that the tree **compiles** (a
  half-written file usually cannot); the offline suite is a caveat to STATE, never a lock. Put the
  same rule in every brief: spend budget on cheap checks, name what only a live run could confirm,
  and leave that to real usage — never claim a live result you did not get.
- **A restart mid-stage is not free, and it can leave a stage WEDGED.** Long stages must checkpoint per
  unit of work, and the resume path must be provably re-enterable, not merely cheaper. Measured: a deploy
  restart interrupted a 13-unit article stage; on re-entry it sat `State: S (sleeping)` on a futex with
  **0 CPU ticks over 20 seconds** and wrote nothing for 22 minutes, while the item still reported
  `processing` — a silent hang with nothing red anywhere, which is the worst failure shape there is. The
  same job completed cleanly in 37 minutes from a fresh run. So hold deploys while a long stage is live
  (or checkpoint it first), and when a long stage stalls with the item still `processing`, treat "wedged
  on a partial resume" as a prime suspect rather than a slow downstream service. Note also that a stage
  taking tens of minutes is indistinguishable from a hang in the UI: give a running stage a live elapsed
  clock so work looks like work. Triage recipe: `references/long-run-triage.md`.
- **Distinguish mid-EDIT from mid-GATE before deciding to ship.** One disqualifies, the other does
  not. A deploy packages the working tree, so shipping while a step is actively WRITING carries
  half-written work into production (a compile check catches most of it). A lane that has stopped
  writing and is merely waiting on its own long verification has a COMMITTED tree — ship that. When
  the owner is waiting, state what is verified and what is not instead of letting the gate decide.
- **Hand live prerequisites to the STEP as well as the gate.** The brief promises the orchestrator
  supplies credentials, so a lane whose own live check cannot read one reports "live prerequisites
  missing" — a loud, correct report that nonetheless burns the attempt on an orchestrator defect.
  Wire the credential into the step launcher AND the gate from ONE place (pass a FILE PATH, never the
  value), and check both ends when a lane reports a missing prerequisite.
- **Serialise deploys; a fixed resource name plus no lock reports a failure that never happened.**
  Two deploy scripts that both delete and recreate the same pod/document name clobber each other
  mid-build: the loser watches its own resource vanish, reads "NotFound", and exits FAIL while the
  winner has actually shipped. Measured: an automatic deployer and a manual run collided on one name,
  the manual run reported FAIL, and the winner's log proved the rollout succeeded. Take a `flock` at
  the top of the deploy script (refuse, do not queue) and read the OTHER caller's log before
  believing a FAIL.
- **A green gate over an already-committed tree is DONE, not "nothing to stage".** A driver that finds
  no new changes after a green gate and re-arms the step (treating the empty stage as suspicious) loops
  forever on work that is safely in git — usually because an orchestrator or WIP commit already carried
  it. Mark it done: a green gate means the acceptance criteria passed, and where the bytes landed is
  bookkeeping.
- **Do not judge a check through a pipe — in either direction.** A pipeline's exit status is the
  LAST command's, so `go build ./... | head -5 && echo "build OK"` prints `build OK` when the compiler
  was never found. The other direction is worse: `python3 build.py | head -4` SIGPIPEs the producer
  mid-write, so the build dies after a few lines and every artifact it had not written yet is simply
  absent — which reads as "the build is dropping the archive" when the pipe killed it. Redirect to a
  file and read the file, or check `PIPESTATUS`, before believing a verdict; a false red is as
  misleading as a false green.
- **When a step hits its attempt cap, diagnose from the logs before re-arming it.** Three attempts
  spent on one unknown cause is pure waste; the remedy is measured facts, not a blind reset. Put them
  where the worker will actually see them: the generated per-step brief embeds that step's `note`
  field as its scope, so writing the exact error, the duration, the input that failed and the
  counter-example that succeeded into the note re-arms the step with the diagnosis in front of it.
  Classify the cause first — product defect, over-strict gate, environment/credential, or inherited
  WIP — because they have different remedies and conflating them costs another attempt budget.
- **Discard generated metadata churn before staging.** Importers and engine runs rewrite tracked
  `.import`/`.uid`/`.meta` files, so any gate that imports the project dirties the tree every
  time; restore those paths before staging or every commit carries noise. Files for genuinely NEW
  assets are untracked, so this does not lose them.
- **A harness that buffers its output shows a 0-byte log while perfectly healthy.** `claude -p`
  and peers write only when the turn ends. The rule has a second, more dangerous side: a supervisor
  that judges liveness by **log size or mtime** will call a healthy buffered step dead. Decide on
  **elapsed-vs-timeout**, and see `references/supervisor-health-check.md` for the full verdict
  lattice and the cron wiring.
- **Make every tick end with a health check of the SUPERVISED process, in the script-only path.**
  "The tick ran" and "`last_status: ok`" are not evidence the work is alive: observed the same day
  as 5.5 hours of `ok` while the chain was dead (the restart lived inside a monitor-gated agent run
  that never woke), 10-minute `ok`s while the job was blocked for hours, and `FAILED TO START`
  logged repeatedly when the job was in fact exiting cleanly on "nothing to do". Emit distinct
  verdicts — healthy (silent, exit 0), recovered (one line, exit 0), **stalled (evidence, non-zero
  exit = the alert)** — restart on the first dead tick and shout only on the Nth.
  `references/supervisor-health-check.md` has the lattice, the two-job split, and the diagnostics
  trap (a wrapper reports `cpu=00:00:00` and looks exactly like a hung process).
- **A worker that finished can still hold its supervisor open forever.** The tick's busy check
  reads a pid that never exits, so the guard never clears and nothing new ever starts. Check
  completeness from the work manifest FIRST; if the work is done, kill the wedged pid by number
  and clear the lock. Mechanic and detail in `termctl` (`references/unattended-driver.md`).
- **Never kill a supervised process by pattern expansion.** `pkill -f`/`pgrep -f` inside the same
  command whose text contains the pattern matches the shell wrapper running that very command — the
  bracket trick does not save you, because your own command line is part of the match — so you kill
  the shell you are typing in and lose the result of the work already done. Read the pids in one
  call, kill them by number from that list in the next.

## 7. Reporting to the owner

The owner sets direction and playtests; he does not want the machinery. Two things he has corrected
repeatedly, both about answering the question that was asked.

- **Answer the question asked, in the fewest lines that carry the answer.** When he asks what is
  blocking, what is left, or whether something works, reply with a short numbered list of blockers,
  each naming WHAT it waits on and WHO owns it. Do not append architecture narration, evidence dumps,
  or findings you happened to turn up on the way — they read as a tangent ("please just explain what
  we need to get moving", "don't go off on a wild tangent", "just tell me simply what the 2
  blockers are").
- **When a question refers back to something you said earlier, resolve the referent before answering.**
  He asks about a specific statement of yours ("I was asking in response to the statement you made
  before about X and Y"). Answering the surface reading instead spends the round and reads as not
  listening — measured: a question about an earlier blocker sentence got answered as a merge conflict
  that did not exist. Name the referent back in one clause, then answer it.
- **A blocker list is not a status report.** Ship scripts, cron ids, state machines and reference
  files to the repo and the skill; put them in a reply only when he asked about them.
- **He will doubt a rosy summary, and he is usually right to.** Answer a challenge with fresh evidence
  from the artifact rather than a restatement: pull the published artifact and hash/inspect it, re-run
  the check, read the worker log. Then say plainly which parts are unverified — a milestone declared
  done on a control input is a control result, not a working system. Compare the DEPLOYED artifact with
  the source too: a field missing from the live response means the running build predates the code, so
  the honest answer is "built but not shipped", not "not built". And mark which claims you re-measured
  this round versus merely relayed from your own earlier summary — relaying is the one he catches.
- **Do not report a secret as leaked until you have ruled out the redactor.** A `Bearer <token>` shape
  matched in literal example text you wrote yourself (`Bearer $(cat …)`) renders as `***` and looks
  exactly like a real leak; check whether the value was ever actually expanded (the escaped form in a
  quoted string does not expand) before raising it as an incident.

## 8. Closing every delegated run

- **Put standing orders in the BRIEF, not in a file you hope the worker reads.** Cross-cutting rules the
  worker must follow every time — handing ownership of files and git objects back to the repo's owner
  user after any root write, never committing generated churn, never force-pushing, reporting failures
  verbatim instead of describing a partial fix as done — belong in a short "Standing orders" section at
  the end of EVERY brief. The brief is the document you author and the worker demonstrably reads. A
  repo-level agent-instruction file is a nice-to-have on top, not the mechanism: writing `AGENTS.md` is a
  GATED action requiring the owner's explicit approval, and a write that times out for want of an answer
  is NOT consent — do not route around it (npm instead of curl, shell instead of the write tool); put the
  rule in the brief and tell the owner the file is still pending. If approval does land, note the split:
  codex and pi read `AGENTS.md`, Claude Code reads `CLAUDE.md`.
- **Before contradicting a worker's test report, confirm you ran the DOCUMENTED invocation.** A suite
  whose flags live after a bare `--` (`--script res://tests/<t>.gd -- --touch --dp-scale=2.625`) fails
  wholesale with no args: viewport collapses, a dozen downstream assertions go red, and it looks like the
  worker lied. Take the exact command from its report or README, re-run, and only then judge the claim.
- Run **1–2 checks that would actually catch the regression** — not a gate suite. For an HTTP client, make one of them a real live call: mocked tests mirror the worker's own assumptions and pass happily while the endpoint rejects a header or transport detail.
- Read the artifact, not the summary: `git diff`, the built file, the run output. And check the
  artifact EXISTS on disk — a step log is the worker's own prose and can contain a success-shaped
  line the worker WROTE (an `echo PASS ... sha256=...` it added to a build script), so a grep for
  success reads the worker's intent and not the result; observe exactly what was actually
  produced.
- **Scene wiring needs its own check — a wrong prefab reference still loads.** Worker-authored
  `.tscn`/scene files fail by copy-paste: a node block named for one prefab instances another
  (`[node name="Step60" … instance=ExtResource("7_ledge60")]`), and every headless gate stays
  green because the scene parses and physics only touches the colliders that do exist. Match each
  `instance=` id back to its `[ext_resource]` path and check it is the prefab the node name
  claims; also confirm the player body's collider SHAPE matches what the controller expects (a
  scene-provided `CapsuleShape3D` where the controller builds a `CylinderShape3D` runs the whole
  demo on the wrong collider while looking fine).
- Push to Gitea in the same round, then update `PROGRESS.md` / the tracking card.
- If a harness behaved badly (silent fallback, refused shell, stall), fix this skill rather
  than re-learning it next time.
