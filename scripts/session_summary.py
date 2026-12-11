#!/usr/bin/env python3
"""session_summary — summarize a coding-agent session export into a compact
markdown report.

Usage:
    session_summary <session-export.json> <out.md> [model]

Input is a coding-agent session export: a single JSON document with an `info`
object (session title, model, tokens) and a `messages` array whose entries hold
a `role` and a `parts` array (`text`, `tool`, `reasoning`, `step-start`,
`step-finish`). For the opencode CLI this is what `opencode export <sessionID>`
prints to stdout; redirect it to a file first:

    opencode export <sessionID> > runs/<tag>.export.json
    session_summary runs/<tag>.export.json runs/<tag>-summary.md [model]

Writes a structured ~400-word markdown report (Task / What happened / Final
state / Notable issues) to <out.md> and prints the path.

Configuration (environment, not hard-coded):
    LLM_GATEWAY_URL       base URL of any OpenAI-compatible endpoint
                          (default: https://api.openai.com/v1)
    LLM_GATEWAY_API_KEY   bearer token for that endpoint.
                          If unset, the script searches, in order:
                            $SESSION_SUMMARY_ENV, ./.env
                          for a line matching (LLM_GATEWAY|GOMODEL|OPENAI)_API_KEY=...

Why this exists: the raw session export is an archive, not a deliverable.
Chats get the markdown digest; the export stays in runs/ for on-demand review.
"""
import json
import os
import re
import sys
import urllib.request

EXPORT = sys.argv[1]
OUT = sys.argv[2]
MODEL = sys.argv[3] if len(sys.argv) > 3 else os.environ.get("SESSION_SUMMARY_MODEL", "fast-model")
MAX_INPUT = 14000  # chars of digest fed to the model


def api_key():
    env = os.environ.get("LLM_GATEWAY_API_KEY") or os.environ.get("OPENAI_API_KEY")
    if env:
        return env
    candidates = [os.environ.get("SESSION_SUMMARY_ENV"), "./.env"]
    for path in [c for c in candidates if c]:
        if not os.path.exists(path):
            continue
        m = re.search(r'(?:LLM_GATEWAY|GOMODEL|OPENAI)_API_KEY\s*=\s*"?([^"\s]+)', open(path).read())
        if m:
            return m.group(1)
    raise SystemExit("no API key found (set LLM_GATEWAY_API_KEY)")


def endpoint():
    base = os.environ.get("LLM_GATEWAY_URL", "https://api.openai.com/v1").rstrip("/")
    return base + "/chat/completions"


def digest(doc):
    """Extract user briefs, assistant text and tool activity from an export dict."""
    if isinstance(doc, dict) and isinstance(doc.get("messages"), list):
        messages = doc["messages"]
    else:
        raise SystemExit(
            "unexpected input format: expected a session export (JSON object with "
            "'info' and 'messages'), as produced by e.g. `opencode export <sessionID>`"
        )
    user_turns, asst_turns, tools = [], [], []
    for m in messages:
        if not isinstance(m, dict):
            continue
        role = (m.get("info") or {}).get("role")
        for p in m.get("parts") or []:
            if not isinstance(p, dict):
                continue
            kind = p.get("type")
            if kind == "text":
                t = (p.get("text") or "").strip()
                if not t:
                    continue
                if role == "user":
                    user_turns.append(t)
                elif role == "assistant":
                    asst_turns.append(t)
            elif kind == "tool":
                name = p.get("tool", "?")
                state = p.get("state") or {}
                args = json.dumps(state.get("input", {}))[:120]
                status = state.get("status", "")
                tools.append(f"{name} [{status}]: {args}")
    parts = ["## USER BRIEFS"]
    parts += [f"- {t[:1200]}" for t in user_turns]
    parts.append("## ASSISTANT TEXT (all turns, trimmed)")
    parts += [f"- {t[:600]}" for t in asst_turns]
    parts.append(f"## TOOL ACTIVITY ({len(tools)} calls)")
    parts += [f"- {t}" for t in tools[-60:]]
    return "\n".join(parts)[:MAX_INPUT]


def summarize(d):
    body = json.dumps({
        "model": MODEL,
        "max_tokens": 1500,
        "messages": [
            {"role": "system", "content":
             "You summarize coding-agent session logs. Write a tight markdown report: "
             "## Task (what was asked), ## What happened (chronological, decisions D-n if any), "
             "## Final state / deliverables, ## Notable issues. "
             "Facts only from the log; no filler; under 400 words."},
            {"role": "user", "content": d},
        ],
    }).encode()
    req = urllib.request.Request(
        endpoint(), data=body,
        headers={"Authorization": f"Bearer {api_key()}", "Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=180) as r:
        j = json.load(r)
    return j["choices"][0]["message"]["content"]


def main():
    doc = json.load(open(EXPORT, encoding="utf-8", errors="replace"))
    d = digest(doc)
    s = summarize(d)
    info = doc.get("info") or {}
    title = info.get("title") or os.path.basename(EXPORT)
    model = info.get("model") or {}
    model_id = model.get("id") or ""
    provider = model.get("providerID") or ""
    model_label = f"{provider}/{model_id}" if provider and model_id else MODEL
    head = f"# Session summary — {title}\n(model: {model_label})\n\n"
    with open(OUT, "w") as f:
        f.write(head + s + "\n")
    print(OUT)


if __name__ == "__main__":
    main()
