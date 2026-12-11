# OpenAI credentials: which one you actually have

Three different things get called "OpenAI access" in Hermes. Pick by what the
user holds, not by what he calls it.

| What the user has | Hermes provider | Transport / endpoint | Credential |
|---|---|---|---|
| ChatGPT/Plus/Pro/Codex **subscription** | `openai-codex` | `codex_responses` → `https://chatgpt.com/backend-api/codex` | OAuth (`auth_type=oauth_external`) |
| Platform account with **credit balance** | `openai-api` | `codex_responses` → `https://api.openai.com/v1` | api_key (`OPENAI_API_KEY`) |
| A gateway that resells OpenAI | `custom:<gateway>` | whatever the gateway speaks | gateway key |

Same family, same `codex_responses` transport: `xai-oauth` (`https://api.x.ai/v1`)
and `qwen-oauth`. Overlay table lives in `/opt/hermes/hermes_cli/providers.py`
(`HERMES_OVERLAYS`).

## Probe a key before trusting it

Two separate questions, two separate probes — a models list answers only the
first:

```bash
K=$(tr -d '\n' < key.txt)
# 1. does the key authenticate?
curl -s https://api.openai.com/v1/models -H "Authorization: Bearer $K" \
  | python3 -c "import sys,json; print(len(json.load(sys.stdin)['data']),'models')"
# 2. does it actually serve (billing/entitlement)?
curl -s https://api.openai.com/v1/chat/completions \
  -H "Authorization: Bearer $K" -H 'Content-Type: application/json' \
  -d '{"model":"gpt-4.1-mini","messages":[{"role":"user","content":"reply: ok"}],"max_completion_tokens":2000}' \
  -w '\nHTTP %{http_code}\n'
```

Reading the answer:

- `HTTP 401` → wrong/dead key (or a different org's key).
- `HTTP 200` models + `HTTP 429 "insufficient_quota" /
  "credit_balance_exhausted"` on completion → valid key on an account with no
  API credit. This is the signature of a **subscription-only** account; the key
  will never serve. Route through `openai-codex` OAuth instead.
- `HTTP 404 model_not_found` for a specific ID → the catalog is not the
  entitlement; probe the exact ID you intend to use.

Newer `gpt-5*`/`gpt-6*` models want `max_completion_tokens`, not `max_tokens`.

## Device-code login (no browser in the container)

```bash
/opt/hermes/bin/hermes auth add openai-codex --type oauth --no-browser --timeout 600
```

Run it `background=true, pty=true`. Poll with `process_manage action=poll` until
output shows:

```
1. Open this URL in your browser:
   https://auth.openai.com/codex/device
2. Enter this code:
   XXXX-XXXX
Waiting for sign-in... (press Ctrl+C to cancel)
```

Hand the URL + code to the user in the same message (it is the only actionable
thing in the reply), keep the process alive, and let the completion notification
bring you back. Do not kill it while it polls and do not re-run it to "refresh"
the code.

## Read-back

- `hermes auth status <provider>` — `logged in` / `logged out` for one provider;
  on `openai-api` it also shows every credential and its priority, which is how a
  duplicate key is spotted.
- `hermes auth list` — every provider, credential type (`api_key` / `oauth`) and
  source (`env:OPENAI_API_KEY`, `config:llm-gateway`, `manual`).
- `hermes auth add --help` — per-provider flags; `--browser` is `openai-codex`
  only (PKCE on `http://localhost:1455/auth/callback`, falls back to device code
  if the port is busy).

## Gateway alternative

Before telling the user he needs his own credential, check the gateway catalog —
llm-gateway exposes the whole `openai/*` family (chat, pro, image, realtime, codex
variants). Same models, gateway's ledger:

```bash
curl -s https://llm.example.com/v1/models -H "Authorization: Bearer $GK" \
  | python3 -c "import sys,json;print([m['id'] for m in json.load(sys.stdin)['data'] if 'openai/' in m['id']])"
```
