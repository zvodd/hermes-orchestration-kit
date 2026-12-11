---
name: research-thread
version: 1.0.0
description: "Use for 'research:' questions — background research-agent workflow."
metadata:
  hermes:
    tags: [Research, delegation, proj_research, reports]
---

# research-thread

Run R&D questions through a delegated research agent (a background `opencode`
run) in `$HOME/proj_research/`, with a self-closing background check-in that
delivers the report on completion.

## Workflow

1. **Stage the question brief** — write `$HOME/proj_research/questions/YYYY-MM-DD-<slug>.md` containing:
   - the question + context (hardware/environment if relevant)
   - `Runner: opencode CLI, non-interactive (opencode run --auto)`
   - deliverable spec (what the article must contain; demand source URLs + verified/unverified marking, and state the evidence class per claim — vendor docs / live probe / third-party tracker). The deliverable is a **polished markdown ARTICLE** (readable, headed, inline citations) — not raw research notes.
2. **Launch in background** (never foreground — sleep-polling freezes chat):
   ```bash
   cd $HOME/proj_research && \
     opencode run --auto -m <provider/model-id> \
     'Read the question brief at questions/<file>.md and write the full answer to answers/<file>.md. Research with SearXNG JSON at $SEARXNG_URL/search?q=...&format=json and fetch pages via curl -sL "https://r.jina.ai/<url>"; cite URLs; mark unverified parts. Be honest about feasibility.'
   ```
   `terminal(background=true, notify=true)` — the notify IS the self-closing check-in: the process exits when done and the platform delivers the report automatically; do NOT sleep-poll and do NOT create a cron checker.
   `opencode` path: `$HOME/.opencode/bin/opencode`; check the live model list with `opencode models`. opencode has no searxng extension — give it bash+curl in the prompt as above. Probe with a one-line prompt (`... "Reply with exactly: OK"`) before committing to a long run — a model being LISTED proves nothing about whether it will serve. See the `opencode-coding-agent` skill for gated-tier details.
   **Always pass `--auto` to `opencode run` and tell it to keep scratch files inside the project (`./scratch/`).** `external_directory` defaults to `ask`, and non-interactive `run` auto-REJECTS those prompts: the agent's first `mkdir /tmp/dive && curl ...` is refused and the run exits 0 having written nothing. Symptom: `! permission requested: external_directory (/tmp/*); auto-rejecting` then a normal exit code with no output file.
3. **On completion** (background-notify arrives):
   - Review the article file for correctness/feasibility; verify key claims.
   - **Deliver the markdown article to the user in chat** (`MEDIA:` the answers/<slug>.md file) — this is the primary deliverable.
   - Archive only (do NOT post unless asked): export the session with `opencode export <sessionID>` (id from `opencode session list`) — JSON on stdout; redirect it to `runs/<slug>.json`.
   - Write a concise verified summary to `answers/<slug>-verified.md` (internal QA record).

## Fetch layer (do this before concluding a page is unreachable)
`web_extract` is DEAD on this box — the configured search backend (SearXNG) is
search-only and returns "cannot extract URL content". Default extraction path is
the reader prefix:
```bash
curl -sL -m 60 -A "Mozilla/5.0" "https://r.jina.ai/<full-url>" -o page.md   # keyless; add
  -H "Authorization: Bearer $JINA_API_KEY"  only if you get 401/Turnstile
```
Returns `Title:` / `URL Source:` / `Markdown Content:` — batch several URLs per
call, print each file size so an empty fetch is obvious. Known behaviour:
- `403 AbuseAlleviationError` = PER-DOMAIN abuse block (e.g. github.com) — switch
  host instead of retrying; `raw.githubusercontent.com` answers plain curl for
  file contents.
- "consider retry with caching opt-out" = cached snapshot; send `x-no-cache: true`
  when freshness matters, else label it as a snapshot.
- Hard bot walls (Reddit 403) still fail → escalate to `blocked-page-recovery`.
Same trick verifies the share-server tunnel externally (local DNS cannot resolve
`*.trycloudflare.com`): `curl -sL "https://r.jina.ai/https://<tunnel>/login"`.

## Publishing the answer (optional)

If the setup publishes research docs (a static doc server, a wiki, a shared
repo), push the finished `answers/<slug>.md` there after delivery and read the
served URL back to confirm the upload landed. Keep the local `answers/`,
`questions/` and `runs/` trees as the source of truth; the publish step is a
copy, never the only record.

## Conventions
- Workspace: `$HOME/proj_research/{questions,runs,answers}/`
- The research model pin is user-approved for this thread — never switch it silently.
- If the answer looks wrong or thin, stage a follow-up brief naming the exact fix (pitfall: a text-only turn can end a headless `opencode run` mid-phase → resume the same `--session <id>`).
- If internal specifics (LAN addresses, spend, key arrangement) went into an answer, route the public copy to a `*.priv.md` companion instead — that tag means "needs review/redaction before publishing."