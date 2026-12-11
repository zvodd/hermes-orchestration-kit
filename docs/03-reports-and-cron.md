# 03 — Reports and change-gated cron

Two rules, and the kit is built around them:

1. **The chat deliverable is a compact markdown report.** Not a raw HTML export,
   not a tool-call transcript, not "the agent said it worked".
2. **Cron speaks only when something changed.** A monitor script with
   deterministic output gates the job, so an idle run produces silence.

## The markdown report

`scripts/session_summary.py` turns a session export into a ~400-word structured
report:

```bash
opencode export <sessionID> > runs/<tag>.export.json
python3 session_summary.py runs/<tag>.export.json runs/<tag>-summary.md [model]
```

It extracts the user briefs, the assistant turns and the tool activity from the
export (a single JSON document with an `info` object and a `messages` array of
role + parts, as `opencode export <sessionID>` prints), then asks a cheap model
to write four sections: **Task / What happened / Final state / Notable issues**.
Configure the endpoint and key with `LLM_GATEWAY_URL` and `LLM_GATEWAY_API_KEY`
(any OpenAI-compatible endpoint; the script falls back to `.env` files).

Deliver the `.md` file itself, with a two-or-three-line status note. The raw
session export (`opencode export <sessionID>`, JSON on stdout) stays in `runs/`
as an archive the human can request on demand.

Why it matters: a summary is also a filter. It can bury an alarming action in a
passing clause. So the report is the *deliverable*, but the `runs/` archive and
the session export remain the ground truth when a publish-related claim needs
checking.

## Change-gated cron

A cron check-in has three parts:

**1. A deterministic monitor script** (in `$HERMES_HOME/scripts/`, not
`~/.hermes/scripts/` — that path passes creation but fails at tick time). It
prints file sizes, counts and process state. Never timestamps or prose, or the
output "changes" on every tick and the agent fires constantly.

`scripts/check-run-status.sh` is a template:

```
DONE: 3/3 deliverables present          -> artifacts exist, run finished
RUNNING pid=1234 log=88211 deliv=0/3    -> alive, activity file growing
EXITED no-process log=run.log size=9911 ...tail...  -> died, here is the tail
(no output)                             -> idle; job stays silent
```

`scripts/watch-for-output.sh` is the simpler variant: silence while a directory
is empty, a file listing once something lands.

**2. A job prompt that interprets the change.** Structure it as three branches:

- `RUNNING` → report one line at most (phase + last progress heading); if the
  byte count is identical across two ticks, flag STUCK, diagnose, then kill by
  PID and relaunch fresh.
- `EXITED` → run the review, commit, archive the session, deliver the markdown
  summary, self-remove the job.
- died early → relaunch with a resume prompt naming the exact outstanding work.

**3. One job per project.** Duplicate check-ins on the same run produce
contradictory reports and double deliveries. When a project ends, delete its job
rather than leaving it paused forever.

Set `attach_to_session=true` so the human can reply into the check-in thread, and
`context_from` a previous check-in job when one exists.

## When to use cron at all

If the run's exit notification already tells you it finished, you do not need a
poller. Cron earns its place only when:

- the run may outlive the session's attention span, or
- the work needs a **multi-tick reviewer** (watching for a stall, a phase
  transition, an approval gate), or
- something other than the run's exit is the signal (a file appearing, an
  endpoint answering).

## Never sleep-poll

A foreground `sleep` loop holds the session open and freezes the chat on
messaging platforms. The two legitimate ways to wait are:

- `terminal(background=true, notify=true)` — the exit notification is the
  check-in;
- a one-shot cron monitor as above.

Both are event-driven. Neither blocks.
