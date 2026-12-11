# 04 — Memory and skills

Hermes has two kinds of durable state, and confusing them is the most common way
a setup rots.

| | Memory (`memories/MEMORY.md`, `USER.md`) | Skills (`skills/<name>/SKILL.md`) |
|---|---|---|
| Loaded | every turn, always | only when relevant |
| Size | small budget, shared | effectively unbounded |
| Holds | who the operator is, environment facts, standing conventions | procedures, pitfalls, tool recipes |

**The test:** if it is a *procedure* — "when X, do Y, because Z" — it is a skill.
If it is a *fact that applies regardless of task* — the projects live in
`$HOME/proj_*`, the operator wants concise answers — it is memory.

Memory is injected into every single turn, so it is the expensive one. A
40-line procedure parked in memory taxes every conversation forever and will be
re-read as a directive even when it does not apply.

## What belongs in memory

The seeds in `memories/` are a starting point, not a target. What they encode:

- **Layout conventions.** Projects live in `$HOME/proj_<name>/`; do not scatter
  files at the top level. One line, prevents a recurring mess.
- **The reporting rule.** Chat deliverables are markdown summaries; raw exports
  are archives.
- **The push rule.** A publish round also pushes the repo; verify by reading the
  remote back.
- **The delegation rule.** Background runs with notify; never sleep-poll.
- **The model rule.** Never switch silently.
- **Environment quirks** — the ones specific to the box that cost an hour to
  discover and are cheap to record (a path that does not exist, a command that
  self-matches, a filesystem that drops exec bits).

Note the phrasing. Memory entries should be **declarative facts**, not orders to
yourself. "The operator prefers concise answers" survives a later turn where the
operator asks for depth; "Always answer concisely" fights it.

## What belongs in memory about the execution node

If the setup has a node the agent stages work on, the node's *contract* belongs in
memory and its *mechanics* belong in `talos-cluster-ops`. Getting this wrong is expensive
in a specific way: an agent that does not know a Service name is a hostname will invent
DNS records, and one that does not know pods cannot reach the agent host will debug a
proxy that was never going to work.

The facts worth the budget, all one line each:

- the host has no container runtime, so containers run on the node — and the node is for
  staging deployments plus disposable workspaces, not for running "the app" permanently;
- kubeconfig and the node's manifests live in one repo, so a deleted Service is one
  `kubectl apply` away;
- images come from the node's registry by tag/digest;
- `<service>.<zone>` is the naming contract (front door dispatches on the Service name);
- only hostPath survives a pod delete;
- the node is LAN/overlay-only — a URL must resolve on the operator's network;
- pods cannot reach services bound on the agent host.

Everything else — flags, taints, the OOM trap, the token-mount rules — is a procedure and
belongs in the skill, where it loads only when the node is actually in play.

## Growing the skill set

Write a skill when you have **just finished** something you did not want to
figure out twice — the tool call sequence that finally worked, the API's real
behaviour as opposed to its documentation, the pitfall that cost an hour. The
`creation_nudge_interval` setting exists to prompt exactly this.

Good skills share a shape:

- **Frontmatter that states the trigger.** `Use when <situation>.` That first
  line is all the model sees when deciding whether to load it.
- **A procedure in order**, with the actual commands.
- **Pitfalls last**, each one a rule plus the reason it exists.
- **No narration of the session that produced it.** "We tried X and then Y" is
  noise; "X fails because Z, use Y" is the lesson.

### Extending rather than accumulating

When a skill grows past a few hundred lines, move the depth into
`references/<topic>.md` and leave a pointer. When two skills overlap, merge them
— two overlapping skills double the chance of loading the stale one.

### Updating on failure

If a skill's command was wrong, or a step was missing, **fix the skill in the
same session** you discovered it. A skill that silently fails is worse than no
skill: it is trusted.

## Prompt snapshots

Hermes writes a `.skills_prompt_snapshot.json` next to the skills directory —
the exact skill listing that was sent on the last turn. When the model "missed"
a skill you know exists, read that file first: it shows what the model actually
saw, which distinguishes a selection problem from a listing problem.
