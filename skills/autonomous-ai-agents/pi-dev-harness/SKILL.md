---
name: pi-dev-harness
description: Use when running pi.dev (pi) as the worker harness.
version: 1.0.0
author: Hermes Agent
license: MIT
metadata:
  hermes:
    tags: [delegation, subagent, harness, pi]
    related_skills: [code-task-delegation, hermes-config, llm-spend-routing]
---

# pi.dev as the standard worker harness

pi is the default harness for subagent-style build work. It is deliberately minimal:
four built-in tools, one MCP server, no extensions, one pinned default model. Keep it
that way — add capability only when a task proves it needs it.

## When to use

Any delegated coding/batch task that used to go to `codex exec` or Claude Code. Load
`code-task-delegation` for routing and reporting rules; this skill is the mechanics.

## Install / upgrade

```bash
HOME=$HOME npm install -g --prefix $HOME/.local @earendil-works/pi-coding-agent
pi update            # self-update; npm-managed install can do this in place
pi --version         # 1.7.0 was current when this was written
```

The binary lands at `~/.local/bin/pi`. `pi --help` is the authoritative option list.

## Where the config lives

`HOME` is `$HOME` on this box, so the agent dir is `$HOME/.pi/agent`:

| File | Holds |
|---|---|
| `settings.json` | pinned defaults: `openai-codex` / `gpt-6.2-sol`, thinking `medium`, `defaultTools: [read, bash, edit, write]`, `quietStartup` |
| `auth.json` | provider credentials: `openai-codex` (OAuth), `llm-gateway`, `neuralwatt` (API keys, mode 600) |
| `models.json` | custom OpenAI-compatible providers (llm-gateway, neuralwatt) |
| `mcp.json` | the single `search` server (SearXNG via lmcp) |

**If `HOME` is not `$HOME`, pi reads an empty agent dir and every provider looks
unauthenticated.** Run worker commands with `HOME=$HOME` set explicitly, or from a
shell whose HOME already points there.

## Providers wired

| Provider id | Endpoint | Credential | Notes |
|---|---|---|---|
| `openai-codex` | ChatGPT backend (Responses) | ChatGPT Plus OAuth in `auth.json` | default; models `gpt-6.2-sol` (mid), `gpt-6.2-astra` (hard) |
| `llm-gateway` | `https://llm.example.com/v1` | `sk_gom_…` subkey | OpenRouter + NeuralWatt models behind one gateway; ids as the gateway lists them (`cheapseek`, `ocg/glm-5.3-flash`, `cherry/deepseek/deepseek-v4-flash`, `cherry/deepseek/deepseek-v4-pro`, `mix-qflash`) |
| `neuralwatt` | `https://api.neuralwatt.com/v1` | `sk-…` key | **direct** NeuralWatt credits: ids are UNPREFIXED (`deepseek-v4.1-flash`, `glm-5.3-flash`, `kimi-k3.1-pro`). `NeuralWatt/…` ids only exist on llm-gateway |

Both custom providers set `compat.supportsDeveloperRole: false` — the gateway and the
direct API reject the `developer` role with a 400.

### Log a subscription in

```bash
HOME=$HOME pi auth login openai-codex --no-browser   # prints a device URL + code
```

It needs an interactive terminal, so run it under `script -qec … /dev/null` (or the
`terminal` tool with `pty=true`, `background=true`), read the log for the URL and code,
hand them to the owner, and leave the process running. It writes `auth.json` on success;
`pi auth check --provider openai-codex` then prints `ready`.

API-key providers go in through the same file:

```bash
python3 - <<'EOF'
import json,os
p='$HOME/.pi/agent/auth.json'; d=json.load(open(p))
d['llm-gateway']={'type':'api_key','key':'sk_gom_…'}; d['neuralwatt']={'type':'api_key','key':'sk-…'}
json.dump(d,open(p,'w'),indent=2); os.chmod(p,0o600)
EOF
pi auth check --provider llm-gateway   # -> ready
```

Re-check after any OAuth login: a login that finishes while you are editing `auth.json`
can overwrite your API-key entries.

### Google AI Pro: no built-in provider yet — the lane is a CLI, not an extension

pi's built-in `google` provider is **API-key only** — `pi auth login google` prompts
"Enter Gemini API key", and a Google AI Pro subscription is not a key. Upstream is building an
official `google-ai-plan` provider, but it sits in an unmerged **draft PR** that is
deliberately kept out of `builtinProviders()` until integrators opt in, and its announced
rollout slipped. So on any released pi the correct answer is: **nothing to configure yet**.

- **Verify upstream state, never a blog post about it.** Search the open/closed PRs of
  `earendil-works/pi` for `google-ai-plan` and read `state`/`draft`/`merged` from the API
  (`curl -s https://api.github.com/repos/earendil-works/pi/pulls?state=all`). Articles and
  tweets describe a branch, not a release; the owner reads them and will ask why they disagree.
- **Do not bridge it with a third-party extension.** `pi-antigravity`,
  `@cortexkit/pi-antigravity-auth` (and siblings `@qraxiss/pi-gemini-auth`, `pi-geminicli-oauth`)
  spend Antigravity/Code Assist quota through a route the terms forbid, and this owner wants the
  capability native. (`pi-geminicli-oauth` is additionally broken: published without its
  `stream` module, so it never registers a provider.)
- **Until the core provider ships, the lane is Antigravity CLI (`agy`), not a pi provider.**
  It is Google's own client, the one its terms permit running as a tool or subagent, and it has
  a first-class headless mode (`agy -p`, `--output-format json|stream-json`). Gemini CLI is
  ~176 MB lighter but superseded — do not re-litigate the choice by size. Print-mode flags,
  auth shapes, URL-capture recipes and pitfalls: `references/cli-subscription-lanes.md`.
- If an extension provider is ever loaded anyway, remember the shell cannot see it:
  `pi auth login <id>` answers `Unknown provider` and `pi --list-models` omits its models
  until a session starts — login is TUI-only (`references/headless-oauth-login.md`).

## MCP: one search server

The search capability is the `deploy/search` profile of the lmcp repo, run as a stdio shim:

```json
{"mcpServers": {"search": {
  "command": "$HOME/.local/bin/uv",
  "args": ["run", "--locked", "--directory", "$HOME/proj_search/deploy/search", "shim.py"],
  "exposure": "direct"
}}}
```

- Checkout: `$HOME/proj_search` (Gitea `agent/lmcp`). The profile enables only the
  `searxng` service, so the server exposes exactly one tool, `searxng_web_search` — no nmap,
  no jina/http/archive tools.
- `SEARXNG_URL` comes from `deploy/search/.env` (gitignored), `https://searxng.example.com`.
- `uv` must be on PATH: `ln -sf /opt/hermes/tools/uv-0.13.5-linux-x64/uv ~/.local/bin/uv`.
  First launch needs `uv sync --locked` in the checkout (exports `UV_CACHE_DIR` when the
  default cache is not writable).
- Verify: `pi mcp list` must print `search: connected, 1 tool (direct, global)` and exit 0.
- `exposure: direct` is deliberate for a one-tool server — the model calls it without
  `tool_search`. Raise to `deferred` only if the server grows.

### Add or narrow a service profile

A deployment is a directory under `deploy/` holding exactly three things: a four-line
`shim.py` that calls `lmcp.server.run(Path(__file__).parent)`, a `config.toml` with
`name` + a `services` list, and an optional `.env` (gitignored) copied from `.env.example`.
Service ids: `searxng`, `projects` (repo search, uses the same SearXNG), `jina`, `http`,
`archive_org`. Adding a service to one profile never touches the others, and an unknown id
fails the server at startup with a list of the valid ones — so a typo shows up as a dead
server in `pi mcp list`, not as a silently missing tool.

```bash
cp deploy/cherry/shim.py deploy/<name>/shim.py
printf 'name = "<Name>"\nservices = ["searxng"]\n' > deploy/<name>/config.toml
cp deploy/search/.env.example deploy/<name>/.env   # then set SEARXNG_URL
python3 <skill>/scripts/mcp_stdio_probe.py \
  uv run --locked --directory deploy/<name> shim.py     # expect exactly the tools you enabled
```

`scripts/mcp_stdio_probe.py` speaks initialize + tools/list over stdio and prints the tool
names; run it before wiring a server into `mcp.json` and again after any profile edit.

## Run shapes

```bash
# one-shot worker (the default for delegation)
HOME=$HOME pi --no-session -p "<bounded task>"

# pin a model / provider for a hard task
pi --provider openai-codex --model gpt-6.2-astra -p "…"
pi --provider llm-gateway --model cheapseek -p "…"
pi --provider neuralwatt --model deepseek-v4.1-flash -p "…"

# machine-readable for a driver
pi --mode json "..." > events.jsonl

# continue the last session in this directory
pi -c "keep going"
```

`-p` runs tools without an approval prompt, so a print-mode run can edit files and run
shell commands unattended. Give it a narrow prompt and an explicit working directory, as
with any harness.

## Pitfalls

- **Wrong HOME = empty config.** The agent dir is under `$HOME`; a bare `pi` from a
  shell with a different HOME sees no models and no auth.
- **Prefixed NeuralWatt ids 404 on the direct API.** Use the ids from
  `curl -H "Authorization: Bearer $KEY" https://api.neuralwatt.com/v1/models`.
- **`--model` alone does not choose a provider** when two providers serve similar ids; pass
  `--provider`, or use the `provider/id` form.
- **`pi --list-models` hides a subscription provider until it is authenticated.** With no
  `openai-codex` credential there are simply no codex rows — that is a missing login, not a
  missing catalog entry. Do not rewrite `defaultModel` because the list looks short; log in,
  then re-list and confirm the pinned id is there.
- **Extension providers are invisible to the shell.** `pi --list-models` and
  `pi auth login <id>` read the static registry + `models.json` only; a provider added by an
  extension registers when a session starts and must be logged in from the TUI `/login`.
  A short model list is not proof that the extension failed to load — check the TUI startup
  Extensions listing first. Recipe: `references/headless-oauth-login.md`.
- **Device-code login expires.** The clock starts when the code is printed (~15 minutes); a
  login left running after that fails silently as "Waiting for authentication…" forever.
  Re-run it and hand over the new code.
- **Each OAuth attempt mints a new state/challenge.** Restarting the browser flow kills the
  previous authorization URL, so never ask the owner to reuse one — send the current URL and
  expect exactly one round trip per attempt.
- **A login process and a manual `auth.json` edit race.** Write API keys before starting an
  OAuth login, or re-check `auth.json` after it finishes.
- **MCP stdio servers inherit pi's environment, not your shell's exports.** Put anything a
  server needs in `env` in `mcp.json` or in the deployment's `.env`, not in your session.

## Verify a fresh install in three commands

```bash
HOME=$HOME pi auth check --provider llm-gateway        # ready
HOME=$HOME pi mcp list                             # search: connected, 1 tool
HOME=$HOME pi --no-session -p "Reply with exactly: OK"
```
