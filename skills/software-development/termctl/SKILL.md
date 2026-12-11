---
name: termctl
description: Use when driving a TUI or REPL through a persistent PTY.
version: 1.0.0
author: Hermes Agent
license: MIT
metadata:
  hermes:
    tags: [terminal, pty, tui, repl, mcp, agent-harness]
    related_skills: [pi-dev-harness, antigravity-cli-harness]
---

# termctl

## When to Use

Use when a TUI, REPL, or agent harness must be driven across several turns: start it, read the screen, send input, check back later. Not for one-shot commands.

A persistent PTY session for an interactive program. Start it, read its screen as text, type or press keys, read again later. Not for a command that runs once; use the terminal tool for that.

Code: `$SKILL/scripts/termctl.py`, where `$SKILL` is this skill's own directory
(`$HERMES_HOME/skills/software-development/termctl` on a standard install). This is the only
copy; do not duplicate it into a project.

**Invoke it through the `termctl` launcher, not `python3 termctl.py`.** The launcher wraps the
venv interpreter, so the parser is always found:

```sh
termctl --list                                  # live sessions in this cwd
termctl start "opencode" --cwd "$PWD" --id oc
```

Launcher and dependencies are provisioned by the kit's setup script
(`<kit>/scripts/termctl-setup.sh`, called by `<kit>/install.sh`): it creates the venv with `pyte`
and `mcp>=2` and installs `termctl` into `$HERMES_HOME/bin`. It is idempotent — re-run it after a
kit update. Override the venv with `TERMCTL_VENV`. A bare `python3 termctl.py` dies with
`ModuleNotFoundError: No module named 'pyte'` *before* any subcommand runs, which reads like a
broken tool rather than a missing dependency; prefer the launcher over an ad-hoc interpreter path.

For a multi-milestone batch — one agent per model in its own folder over a shared worklist,
a manifest, resume-with-backoff — see `references/unattended-driver.md` (moved here when the
`drive-claude-code` skill was retired; it is harness-agnostic).

<details>
<summary>What the setup script does, if you must do it by hand</summary>

```sh
python3 -m venv "${XDG_CONFIG_HOME:-$HOME/.config}/termctl/venv"
"${XDG_CONFIG_HOME:-$HOME/.config}/termctl/venv/bin/pip" install pyte "mcp>=2"
```
</details>

The venv is shared across projects, so it lives in the config dir, not in a project.

## First run in a folder (startup screens)

A fresh session in a new cwd does not land on a prompt. Clear the screens in order,
and confirm with `screen` before sending anything:

1. **Trust screen** — "Quick safety check: Is this a project you created or one you
   trust?" The cursor starts on **No, exit**, so `keys enter` alone kills the
   session. Send `keys down` then `keys enter` to pick "Yes, I trust this folder".
2. **Notices** — auto-mode / gateway / update banners print "Enter to continue · Esc
   to cancel"; dismiss with `keys enter`.
3. **Feedback draft** — "1 to review · 2 to send · 0 to dismiss": send `0` then Enter
   to drop it. Leaving it parked blocks the prompt.

`claude.ai connectors are disabled because ANTHROPIC_API_KEY …` is informational
only — it does not need dismissing and does not block a turn.

## Model

- A daemon per session owns the PTY and a pyte screen grid. The CLI and the MCP server talk to it over a local Unix socket; `serve` is stdio MCP, not a CUA client. `attach` attaches only to a termctl-owned session, not another app's existing terminal.
- For remote CUA workspaces, distinguish the GUI driver from `cua-spacesd`'s authenticated `ProcessService`, which can launch and stream guest processes and resize a real guest PTY. Use the native process path for remote bytes; if terminal screen snapshots or retained sessions are needed, place termctl in the guest and invoke its CLI through the process path. Prove reconnect behavior separately. See the CUA spacesd API reference in the `agent-desktop-containers` skill.
- State lives in `~/.config/termctl/sessions/<encoded-cwd>/<id>/`. Never in a repo.
- Session files: `session.lock`, `control.sock`, `attach.sock`, `inbox`, `config.json`, `output.log`, `daemon.log`.
- On stop or child exit, the session is archived to `~/.config/termctl/history/YYYYMMDD_HHMMSS_<slug>.json` (meta) and `.log` (ANSI-stripped, last 256 KB).

## Commands

```
termctl.py start "<cmd>" --cwd <dir> --id <id> [--rows 40 --cols 120]
termctl.py --list [--cwd <dir>]           # live sessions here
termctl.py screen|wait --session <id>
termctl.py send "<text>" --session <id>   # no Enter added
termctl.py keys enter tab esc up ctrl-c --session <id>
termctl.py inbox --session <id> [--text T] [--enter]   # text from stdin if no --text
termctl.py attach --session <id>          # needs a real TTY; detach with Ctrl-]
termctl.py stop --session <id>
```

MCP tools (same surface): `term_start`, `term_screen`, `term_send`, `term_keys`, `term_wait`, `term_list`, `term_stop`. Run with `termctl.py serve`.

## Rules

- Run commands from the session's cwd, or pass `--cwd`. Lookup is keyed by cwd.
- `attach` cannot run from an agent shell (no TTY). Use `inbox` to feed input instead.
- `inbox` is the path for anything secret: the human writes it from their own shell, so it never enters chat.
- Settle means: wait for `quiet_ms` of no output, capped by `timeout_s`. Check `timed_out` before trusting a screen.
- Kill by PID or pidfile. `pkill -f` matches the calling shell.

## Pitfalls

- Input counts as activity for the quiet timer, so a send right after a burst can settle too early.
- **Selection menus take raw cursor bytes, not typed words.** One `\x1b[B` per row via `write`, then `submit ""` to accept; `submit` alone appends Enter and accepts whatever row is already highlighted. Confirm the row from the footer counter (`(5/10)`) rather than colour, and read repeated identical lines as repaints, not as extra keystrokes.
- **A background watcher that greps the screen for any completion marker false-fires on OLD text.** The persistent-PTY scrollback keeps every earlier completion footer and the echoed prompt, so a poll loop matching `/done/` or `/Worked for/` fires seconds after launch against a stale line. Key the watcher to a NEW marker instead: baseline the newest `done H:MM` in the screen once, poll, and fire only when a strictly newer `done H:MM` appears. Shortening or broadening the regex does not fix it — timing does.
- `/btw <note>` (in a Claude Code session) parks a side message without queueing into the in-flight turn — the right channel for a mid-work clarification. A plain `send`/`inbox` while the child is working queues input into the wrong turn.
- A program that exits before the first read is archived already. `start` reports the history path, not a crash.
- A failed start can leave a session dir; `start` refuses a duplicate id until it is removed.
- Use `TERM=xterm-256color` (set by termctl), or TUIs draw wrong.

## Verification

- CLI: `start python3 -q`, `send "sum(range(10))"`, `keys enter`, expect `45`.
- MCP: stdio client, `list_tools` (7 tools), then start/send/keys/stop. Use `references/mcp-probe.md` if initialize fails.
- Attach: check on a pty pair inside the box (not via the chat shell). Expect a repaint, then `detached` after Ctrl-].

## References

- `references/claude-login.md`: one-time sign-in flow for a harness that needs a browser code. A footnote, not the normal path.
- `scripts/claude-login-form.sh`: starts the one-time form and a cloudflared tunnel. It resolves its own directory, uses `TERMCTL_VENV` and `CLOUDFLARED` if set, and runs from the caller's cwd (`TERMCTL_CWD`).
