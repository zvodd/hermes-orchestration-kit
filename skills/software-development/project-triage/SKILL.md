---
name: project-triage
description: "Use when asked to triage a project or pin parked work."
metadata:
  hermes:
    tags: [Triage, Status, Handoff, Project-Docs]
---

# Project triage and pinning

Two recurring asks: **"triage the project"** (assess state, set priorities) and
**"pin X"** (park built-but-blocked work so it is not lost). Both produce a
COMMITTED document in the repo, not just a chat message — the repo is where the
next session looks, and chat scrolls away.

## Triage

Triage is an evidence job before it is an opinion job.

1. **Re-run every gate yourself.** Never inherit a delegating agent's summary, a
   cron check-in's verdict, or a previous session's "all green". Run the
   formatter, the vetter, the unit suite and every acceptance script, and report
   the literal output.
2. **Drive the artifact by hand at least once.** Start the service and curl it,
   run the CLI directly, open the endpoint the user will open. A delegated
   agent's harness only proves the path it just wired — re-running that same
   script cannot catch the flag the real CLI actually takes.
3. **Check EXTERNAL state, not local state.** Is it pushed? Read the remote back
   through the forge API rather than trusting `git status`/`git log`. Is the
   deployed image the commit you think it is, under which tag?
4. **Write `TRIAGE.md`, commit it, push it.** Shape:
   - **Verdict** — one paragraph: what is true, what is blocking.
   - **Evidence** — the commands and their results, verbatim.
   - **Live state** — a table of node / URL / image tag / dataset. Record which
     access path was ACTUALLY verified; a hostname written in a manifest is not
     a verified URL.
   - **Gaps, prioritized P1–P4** — each names the MECHANISM, not just the
     symptom, so the reader can judge it without re-deriving it.
   - **Next actions** — ordered, each doable in one sitting.
5. **Prioritize by blast radius.** Silent-failure paths first (no CI, no
   provenance for what is deployed, API endpoints that answer 200 to a
   malformed request), then hygiene, then nice-to-haves. A gap that fails
   silently outranks one that fails loudly.

## Pinning

"Pin X" means make it survive the session. Write `PINNED.md` in the project
root, one section per pinned item:

- **Status** — built? verified? to what level?
- **What exists** — a file table, so nobody rebuilds it.
- **Why it stopped** — the blocker, WITH the command output that proves it
  (an external reachability probe beats an assertion).
- **Exact unblock** — the literal commands and edits, in order.
- **Already verified vs still unverified** — state BOTH. A parked item that
  overstates its verification is worse than one carrying no notes, because the
  next session trusts it.

Pin specifically: a deliverable that is COMPLETE but blocked on something
outside the repo (a public host, a credential, a third party) is exactly the
thing that gets silently lost.

## Rules

- Keep "I ran this" separate from "an agent said this" in everything you write.
- Never upgrade an unverified claim into a verified one for narrative tidiness —
  a triage that flatters the project is useless.
- Edit the doc in place when state changes; no appended `UPDATE:` tails.
- Offer the pin as a chat summary too, but the repo file is the deliverable.
