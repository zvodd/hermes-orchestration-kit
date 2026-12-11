# Supervisor health check — make every tick end with a verdict about the WORK

## The failure mode this prevents

A scheduler tick that **ran** is not evidence that the thing it supervises is **alive**, let alone
making progress. Three instances from one project in a single day:

| What was reported | What was true | Why it stayed invisible |
|---|---|---|
| `last_status: ok` for 5.5 hours | the build chain was dead | the restart lived inside a **monitor-gated agent run**; state was frozen, so the monitor suppressed the agent, so the restart never ran |
| `ok` every 10 minutes | the supervised job had been blocked for hours on an unsatisfiable gate | the tick only proved the *tick* worked |
| `FAILED TO START` every 10 minutes | the driver was starting fine and exiting on "nothing to do" | the checker could not tell a clean no-op exit from a failure |

Common thread: **the health signal was about the supervisor, not the supervised.** Any long-running
job needs a verdict about the work, computed at the end of the tick, in a path that an LLM run or a
change-detector cannot suppress.

## Design rules

1. **The verdict runs LAST in the script-only path.** Never put liveness logic anywhere that is
   gated by an LLM run being woken (`monitor` suppression, `no_agent=false` script context). A
   keepalive that depends on an agent running is not a keepalive. Two cron jobs is the clean split:
   a `no_agent=true` job that supervises (silent unless it acts) and an LLM job that only *reports*
   (change-gated to stay quiet).
2. **Distinct verdicts, distinct exit codes.** `0` + no output when healthy (so a `no_agent` job
   sends nothing); `0` + one line when it recovered the job itself; **non-zero + evidence when
   stalled** (a non-zero exit is what raises a cron error alert). "Okay" and "I fixed it" and
   "I am broken" must not look alike.
3. **A verdict must name the state, not a symptom.** The lattice that covered every real case:
   - *step in flight and inside its timeout* → healthy. **A buffered harness (`claude -p`,
     `codex exec`) writes nothing until it ends, so a 0-byte log is normal** — key off
     elapsed-vs-timeout, never off log size or mtime.
   - *step past its timeout + grace* → STALLED (the timeout should already have killed it).
   - *supervisor alive, no step in flight* → **healthy if it has ANY child process**; that is
     normally the gate running (gates are launched by the driver, not by the step, so "no step"
     does not mean stuck) or a commit in progress. Only a supervisor with **no child at all**,
     past a grace, is wedged. Reporting this as wedged makes the checker cry wolf at every gate,
     which is how a watchdog gets ignored.
   - *nothing running, a subscription window legitimately held* → healthy, and evaluate it against
     the **clock** — a hold whose expiry has passed must fall through to the next rule. A hold that
     is never re-read is exactly how a chain dies overnight.
   - *work remains, nothing running, no live hold* → dead: restart once, and only shout on the
     **Nth consecutive** tick, so a normal clean exit is not an alert.
   - *no work remains* → healthy (finished), full stop.
4. **Restart on the first strike, alert on the Nth.** Count consecutive dead-but-actionable ticks in
   a file. Bounded recovery, then escalation — never an unbounded restart loop, and never an instant
   alarm on a legitimate exit.
5. **Diagnostics must be honest, or they cost you another hour.** When the checker fired, the first
   thing it printed was a **wrapper** pid with `cpu=00:00:00` — indistinguishable from a hung
   process. The chain is `runner.sh -> timeout -> launcher -> model process`. Fix: pick the **fattest**
   descendant by RSS (the agent holds hundreds of MB, wrappers hold a few kB) and dump the whole
   subtree fattest-first. Do not identify a worker by argv pattern; launchers and binaries disagree
   about naming.
6. **Give it test seams and prove every branch.** `KFREAD_STEP_PID=none`, `KFREAD_STEP_TIMEOUT=1`,
   `KFREAD_HOLD_UNTIL=<future>`, a fake lock path, a scratch counter — then drive each verdict and
   confirm the exit codes. A checker you have never seen go red is untested (and note: a grace of
   300 s silently swallowed a `timeout=1 s` test, so *set the grace too* when testing the overrun
   branch).
7. **Record the verdict in a log the human can read later.** `runs/ticks.log` lines like
   `not running -> starting`, `STARTED pid=N`, `alive pid=N`, `started and exited immediately
   (nothing actionable)`, `health verdict exit=N`. When something goes wrong at 3am, this is the
   only artefact that explains the shape of the night.

## Concrete shape

Two cron jobs, one script each (paths relative to the profile's `scripts/` dir):

```
no_agent=true   every 10m   keepalive.sh  -> starts the job if dead, then `health.sh` (silent when healthy)
                              non-zero exit = error alert; stdout = a short message
monitor=<state>  every 20m   report.sh     -> prints a snapshot for an LLM to summarise
```

The state digest for the reporting job must be **deterministic** (no timestamps, no pids, no random
order) or every tick looks changed. The easy way to break this is elapsed seconds — a line like
`step running 81s` differs on every tick, so the agent wakes and messages every tick forever.
Bucket or drop the duration; what you want the digest to flip on is a *state* transition, not the
clock. Include a `liveness` line so "alive" and "working" are distinguishable, and keep the restart
OUT of this job.

## Closing the loop on the work, not just the process

A supervisor verdict still only says the process is plausibly working. Pair it with a **gate on the
milestone's own claim** — see `code-task-delegation` §7: an artifact check (does the built file
load/boot) and, where the claim is end-to-end, a probe against the *deployed* thing. Unit tests
passing while the deployed service answers every request with `pipeline_pending` is the same class of
lie as `last_status: ok`.
