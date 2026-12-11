---
name: session-recap
version: 1.0.0
description: Use when the user asks to recap what we've been working on.
metadata:
  hermes:
    tags: [recall, sessions]
---

# Session Recap

## When to Use
The user asks "what have we been working on?" / "recap the last N things" / has lost track of project state.

Recap recent work threads across past sessions. The user asking "what have we been working on?" wants a thread-level digest, not a session list.

## Procedure

1. `session_search` with NO arguments = browse recent sessions (most recent first). Take the top ~10 non-cron rows; skip pure cron deliveries unless recurring check-ins are themselves a thread.
2. For each session, read the END (the last substantive assistant turn carries the outcome/state) plus the opening user message. Prefer `around_message_id` scroll over whole-session read — a full read of a long session floods context.
3. Deduplicate: a project that spans several sessions is ONE thread. Cron check-in sessions describing the same build collapse into their parent thread.
4. Write the recap ordered oldest → newest, one numbered item per thread: what it was, what was decided/delivered, what is still open. Close with a short "still open" list — that is the part the struggling user actually needs.
5. Link sessions inline by writing each `link` value verbatim mid-sentence when a specific thread matters.

## Pitfalls

- `around_message_id` must be an id that exists IN THAT session (from its own discovery/read output, or any id seen in its windows) — ids from a sibling session fail with a bare "not in session_id" error. Session DB ids are global, NOT message indexes; high ids near the end can be valid, low ones (single/double digit) are almost always wrong.
- Scroll windows repeat the boundary message (the anchor) as an orientation marker — that is normal, not duplicated data.
- The scroll result plainly reports which session the id actually lived in when it rebinds; trust that over your assumption.
- Reading a whole session returns first-20 + last-10 only — enough for most recaps; do not scroll the middle unless a specific decision is missing.

## Bulk session hygiene

When the user wants the chat list trimmed ("archive everything but the last N"):

1. Compute the cutoff from the **N-th most recent session's activity time** —
   `coalesce(last_activity_at, started_at)`, ordered desc — not from
   slot boundaries. Sessions interleave across platforms; start times mislead.
2. `hermes sessions archive --older-than "<ISO>" --include-open --dry-run` first.
   **`--include-open` matters**: without it, sessions that never got an explicit
   end (most cron and oneshot rows) are skipped and the list stays cluttered.
3. From the dry-run output, assert every session to KEEP is absent from the
   archive list and that the count matches expectation, before dropping `--dry-run`.
4. Archive is a **soft hide** — `archived=1`, nothing deleted, fully recoverable.
   Say that explicitly; users read "archive" as "delete".
5. Verify after: `select archived, count(*) from sessions group by archived` —
   expect exactly N unarchived.

Prefer this over `sessions prune`/`delete` unless the user explicitly wants data
removed; flipping a flag is reversible and audit-friendly.

## Scope
- Write nothing; produce the recap in chat. Save a synopsis file only when the user asks or the threads are so tangled the chat version needs a durable companion.
