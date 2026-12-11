# 02 — Agent orchestration

The core idea: **the main agent should be the planner, reviewer and
publisher; the long work should happen in a background coding agent.** This doc
is the shape; the executable details are in
`skills/autonomous-ai-agents/delegated-project-protocol/`.

## The loop

```
plan ──► brief ──► background run ──► review ──► revision brief ──► (repeat)
                                        │
                                        └─► commit ──► publish ──► summary MD in chat
```

### 1. Plan, in the main session

Cheap, short, conversational. Output is a decision, not a document. Use the
`plan` skill when you want the plan written to `.hermes/plans/` rather than
chat.

### 2. Write the brief

The brief is the contract. A delegated run cannot ask questions, so every
ambiguity becomes a guess. The sections that earn their place:

- **Mission and deliverable spec** — the exact output file.
- **Source material** — repos to clone into `research/<repo>/` and read. "Design
  from memory of X" is a failure mode, so say it explicitly.
- **Hard constraints** — numbered DO-NOT-VIOLATE items: versions, backends,
  scope exclusions, doctrines ("feel wins over correctness").
- **The real question**, with the crappy shortcuts pre-rejected by name.
- **Phases M0..Mn, each with a definition of done** — the DoD is the stop/continue
  gate.
- **Rules**: never ask; record decisions `D1..Dn`; every turn ends with a tool
  call or a final answer; no git inside the run; append to `PROGRESS.md`.

The "every turn ends with a tool call" rule is load-bearing. A reasoning model
that emits one text-only turn mid-task can end a non-interactive run cleanly at
50% done.

### 3. Launch in the background, never in the foreground

```bash
bash -c 'cd <proj> && opencode run --auto --title <tag> -m <provider/model> "Read BRIEF.md and execute it fully" > run.log 2>&1'
```

Launch with the terminal tool's background+notify mode. **The exit notification
is the check-in.** Sleep-polling a foreground command freezes the chat and
wastes the session; a plain poller cron is redundant when exit-notify exists.

Pin the model for the project in the project's `opencode.json` (or name the
full `provider/model` ref in the command) rather than letting a bare agent
command pick its default. The pin means the thing you smoke-tested is the thing
that runs. Re-pinning a provider inside a launch script is how a run silently
uses an untested route.

### 4. Review — mandatory, not optional

The delegated agent's self-report is a claim, not evidence.

1. Read the deliverable against every brief requirement.
2. **Spot-check the citations against the cloned source** — grep the file:line
   references. Uncited or wrong cites go back.
3. Grep for the forbidden approaches; each hit must be a rejection, not a live
   option.
4. Re-run the acceptance gates yourself where you can.

### 5. Revision, not regeneration

User corrections become revision briefs containing a *keep-what's-right* list
plus the correction plus what failure looks like. Rewriting from scratch
throws away the parts that were already correct and re-introduces fixed bugs.

When the same symptom returns a second time, the next brief fixes the **class**
— one named invariant, the entry mechanisms enumerated, class-level regression
tests — rather than patching another instance.

## Roles and boundaries

- The main agent writes briefs, verifies, commits and publishes.
- The delegated agent writes the actual artefact.
- The human inspects and exercises the build personally. Their bug reports carry
  physical detail; treat their root-cause hypothesis as a lead to verify, then
  write the fix brief around it.
- **Never switch model or provider silently**, including after a failure. Ask,
  or state the fallback and its reason before the run starts. Spend is the
  operator's, and a silent switch is a trust failure, not an optimisation.

## Cost and routing

Where a run's tokens are billed is a design decision, not an afterthought. The
`llm-spend-routing` skill covers the full procedure; the short version: keep a
**separate credential per consumer** (main agent, each delegated agent), so
attribution is exact, and pick lanes by their *limit type* (subscription bucket
vs metered vs free) rather than by brand.
