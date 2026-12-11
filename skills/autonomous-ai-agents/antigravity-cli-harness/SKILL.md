---
name: antigravity-cli-harness
description: Use when running Google Antigravity CLI (agy) as a worker.
version: 1.0.0
author: Hermes Agent
license: MIT
metadata:
  hermes:
    tags: [delegation, subagent, harness, google, antigravity]
    related_skills: [code-task-delegation, pi-dev-harness, llm-spend-routing]
---

# Antigravity CLI (agy) as a worker harness

`agy` is Google's own agent CLI for Antigravity: one static binary, the account's
Google AI Pro plan as the model source, and a first-class headless/print mode. It is a
full agent (its own read/shell/edit loop, built-in web search), not a model endpoint —
so it slots into the rotation next to pi, not inside it.

## When to use

- Work that should bill to the **Google AI Pro** plan rather than the ChatGPT sub.
- A second opinion / different model family (Gemini 4, and on this account Claude 5.5)
  on a task pi just did, or a task where pi is rate-limited.
- Any harness slot where a native binary and no MCP setup are preferable.

pi.dev stays the default standard harness (`pi-dev-harness`); reach for `agy` when the
Google lane is the point, or as the fallback when pi stalls.

## Install

```bash
curl -fsSL https://antigravity.google/cli/install.sh | bash   # -> ~/.local/bin/agy
agy --version                                                  # 1.5.23 at time of writing
agy update                                                     # self-update
```

274 MB single binary — it carries its own runtime, so there are no node_modules. Compare
only against the actual binary: Gemini CLI (the older, now-superseded client) is ~98 MB but
needs Node and a per-run bundle; on this box `agy` won and Gemini CLI was removed.

## Sign in (headless / SSH box)

`agy` wants a TTY for its login screen. Drive it through tmux with a wide pane so the
wrapped authorization URL can be recovered cleanly:

```bash
tmux new-session -d -s agywork -x 220 -y 50 "cd <workdir> && HOME=$HOME agy"
sleep 6; tmux send-keys -t agywork Enter          # pick "1. Google OAuth"
sleep 6; tmux capture-pane -pJ -t agywork        # the URL is printed here
```

- The URL redirects to `https://antigravity.google/oauth-callback`, which **prints an
alphanumeric code** — there is no loopback listener to worry about, so this works on a
box the browser cannot reach.
- Codes and states are single-use and short-lived: if the owner takes hours to sign in,
  kill the session, start a new one, and hand over the **new** URL. Never retype a URL by
  hand — wrapped lines get mangled. Extract it programmatically:

```python
tmux capture-pane -pJ | strip all whitespace -> regex https://accounts\.google\.com/o/oauth2/auth\?\S+ -> cut at "Ifyou"
```

- Hand the code back with `tmux send-keys -t agywork "<code>" Enter`.
- After login the TUI shows a ToS/data-use onboarding wizard (consent checkbox unchecked,
  `[Done]`) and reusable theme pages. **This is cosmetic** — leave consent off and go
  straight to headless: `agy -p "Reply with exactly: OK"` already works once the token is
  stored. Do not fight the wizard.
- Credentials land in `~/.gemini/antigravity-cli/antigravity-oauth-token`; provider
  selection in `~/.gemini/settings.json` (`security.auth.selectedType = oauth-personal`).
  Settings for the CLI live in `~/.gemini/antigravity-cli/settings.json`.

## Models and quota

```bash
agy models     # gemini-4-neon|carbon|hydrogen with -low|-medium|-high|-xhigh,
               # gemini-pro-orchestrator*, claude-opus-5-5*, claude-sonnet-5-5*, gpt-oss-120b
agy usage      # plan quota: weekly + 5-hour windows per model family
```

- Pin effort through the model id (`--model gemini-4-neon-high`), not a separate flag;
  `--effort` exists for interactive sessions.
- On the AI Pro account here, `--mode auto` is **rejected** ("not available for this
  account") while `claude-sonnet-5-5-medium` is accepted. Probe entitlement with a one-line
  print run instead of trusting the model list.

## Run shapes

```bash
# house wrapper (pins model, HOME, format)
agyworker "<bounded task>"                    # text
agyworker --json "<bounded task>"             # {status,response,usage,duration_seconds}
AGY_MODEL=gemini-4-hydrogen-high agyworker "<hard task>"

# raw CLI
agy -p "<task>" --output-format json
agy -p "<task>" --output-format stream-json    # NDJSON events for a driver
agy -p "<task>" --json-schema '{"type":"object",...}'
agy -c "keep going"                           # continue the last conversation in this cwd
agy --conversation <id> "next step"           # resume by id (ids come back in --output-format json)
```

stdout is the answer only; diagnostics, auth and permission notices go to stderr — so
`answer="$(agyworker "...")"` is safe.

A whole phase as one shot, with the launch-blip retry baked in:
`bash <skill_dir>/scripts/agy-phase.sh <brief.md> <log-base> [model]` — invoke through `bash`
(the file may not carry +x), from the repo, and launch it detached
(`terminal(..., background=true, notify=true, workdir=<repo>)`), never in the foreground.

**A real task is minutes, not seconds, and print mode emits nothing until it finishes.** The
first delegated run — fix a 5-failure Godot test — took 292 s and ~90 k tokens in one turn
(68.7 k in, 21.4 k out, 18.2 k thinking, 380 k cache reads). Launch that shape with
`terminal(background=true, notify=true)` writing stdout/stderr to files, go do other work, then
read the JSON envelope; a foreground call reads as a hang and a stdout watcher sees an empty
file for minutes. `status: SUCCESS` plus a plausible `response` is still a self-report —
re-run the project's own gate yourself before you report the work as done.

**Calibrate the brief by those two numbers, and split at PHASE boundaries.** A bounded fix is
~5 min / ~90 k tokens per turn. A phase with four deliverables — audit doc, parity matrix,
architecture doc, and a working vertical slice with its own test suite — measured 25 min and
~646 k tokens (499 k in, 147 k out, 42 k thinking) and landed all of its gates green on the
first run. So the unit that works is one PHASE, not one file and not two phases: give it a
self-contained contract, let it run to the end, verify, then launch the next phase as its own
run. Do not add a fifth deliverable to the same prompt to "save a run" — the failure mode is a
phase that stops halfway with files written and nothing verified.

## Permissions

- **A print-mode run can end with an empty `response` and still have written files.** When a
  tool needs the `command` permission and headless mode cannot prompt, the action is auto-denied
  (`denied_actions: [{action: "command"}]` in the JSON, stderr: "no output produced — a tool
  required the command permission"). The agent may have already edited the tree. Always
  `git status` the workspace before concluding the run failed; then verify its work by running
  the gates yourself. Remedy for a re-run: an allow-rule in settings, or
  `--dangerously-skip-permissions`.
- **Print mode auto-approves tool use on this account**: a delegated run created files without
  any prompt and without `--dangerously-skip-permissions`. Keep the default mode.
- `--dangerously-skip-permissions` exists as the blunt override; `--sandbox` restricts the
  terminal. If a task needs `--mode`, it is `accept-edits` or `plan`; `auto` is gated.
- The CLI has **built-in web search** (`agy -p "use web search to find X"` returns real
  URLs), so no MCP server is needed for research work. `agy mcp list` is empty by design;
  add a server only for something the CLI cannot do itself.

## Pitfalls

- **`--settings '{"key":…}'` fails closed** on unknown keys (`unknown setting "bogusKey"`);
  there is no discoverable schema in the docs, so prefer CLI flags over hand-editing JSON.
- **Don't set `AGY_MODE=auto`** in the wrapper — it only emits a warning and runs default.
- **HOME decides identity**: the token and settings live under `$HOME/.gemini`; a run with a
  different HOME looks signed out.
- **Login URL vs code page**: `antigravity.google/oauth-callback` prints the code; if a
  flow ever redirects to a `localhost:8085`-style URL instead, that listener is on the pi
  box and the browser on the owner's machine cannot reach it.
- **Wizard ≠ logged out**: seeing the ToS/theme onboarding again means the TUI restarted,
  not that the token is gone. Check `agy usage` for the real state.
- **Quota is per model family**: `gemini-*` and `claude/gpt-*` have separate weekly and
  5-hour buckets; a 429 on one does not mean the other is exhausted.
- **`unknown model key MODEL_PLACEHOLDER_*` is a server-side rollout blip, not a bad model id.**
  The run dies before the agent loop starts: exit 3, a ~400-byte JSON envelope with
  `status: UNKNOWN`, `code_kind: grpc` and `retryable: false` (that flag lies), while
  `agy models` still lists the id and quota is untouched. Read the `.err` file before the
  `.json` — every launch failure looks identical from the exit code alone. Probe with
  `agyworker --json "Reply with exactly: OK"` (seconds): if it answers, relaunch the SAME brief
  on the SAME model inside a retry loop keyed on that exact string
  (`grep -q "unknown model key" "$err"` → sleep 60 → retry, max 3), never a different model and
  never a re-brief. Because the failure precedes any tool call there are no edits to duplicate,
  so a blind retry is safe here and a model switch would only lose the effort calibration.

## Verify a fresh install

```bash
agy --version
agy usage                     # plan + two families, 100% remaining
agyworker --json "Reply with exactly: OK"   # status SUCCESS, usage.total_tokens > 0
```
