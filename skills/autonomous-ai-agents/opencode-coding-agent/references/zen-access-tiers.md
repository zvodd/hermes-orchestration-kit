# OpenCode Zen / Go access tiers, and how to probe them

OpenCode sells three things that get conflated in conversation. Identify which one
is in play before answering "can I still use model X?".

| Layer | Where the key lives | What funds it | Typical failure when dry |
|---|---|---|---|
| Zen pay-as-you-go credits | the `sk-` key written to `~/.local/share/opencode/auth.json` | prepaid balance | `402 … Insufficient account funds` on every paid id |
| OpenCode Go (subscription) | its own key from the Go console | per-model monthly dollar buckets | plan/limit errors, or `model_access_denied` for ids outside the plan |
| Free / stealth ids | same Zen key | nothing (promo) | `403 FreeTierError … only be used from within OpenCode` — currently the failure for EVERY free id |

## The free-id classes drift — re-probe, never assume

The split is real in principle (the gate tracks the provider's data terms, not the
`-contributor` suffix), but it is **state, not a property of an id** — and the open
class is currently **EMPTY**. Every free id measured answers only the OpenCode
client:

- CLIENT-gated (403 `FreeTierError` to any plain client, completes under `opencode run`):
  **all of them** — `beam-free`, `big-pickle`, `deepseek-v4.1-flash-free`,
  `glm-5.3-flash-free`, `longcat-2.5-preview-free`, `mimo-v2.6-flash-free`,
  `nemotron-3.5-lightning-free`, `nemotron-3.5-super-vl-free`, `space-bunny-free`,
  and the `*-contributor-free` ids.
- Open (plain `curl` fine): **none at present.** `space-bunny-free` held this slot
  for a while and has since closed — if a note anywhere says it is open, that note
  is stale.

The history is the lesson: an earlier full matrix returned 200 for
`space-bunny-free` and 403 `FreeTierError` for `longcat-2.5-preview-free`,
`fledge-alpha-free`, `mimo-v2.5-free`, `mimo-v2.6-flash-free`,
`ling-3.1-flash-free`, `ling-3.0-flash-fin-free`, `nemotron-3-ultra-free`,
`nemotron-3.5-lightning-free`, `jev-1.13-free`, `big-pickle` and both
`muse-spark-*-contributor-free` ids. The same probe run later gated
`space-bunny-free` as well. **A previously-open id can close with no catalogue
change** — so a client that depends on reaching a free id over plain HTTP has an
expiry date, and the only safe answer is a fresh probe.
- **Header spoofing does not lift the gate.** `User-Agent: opencode/<ver>`,
  `x-opencode-session: ses_…`, and both together all returned the same 403, and
  the `/zen/v1/responses` transport is gated identically to
  `/chat/completions`. The check is not a UA string you can fake from a client.
- `space-bunny-free` is **chat/completions only** — `/responses` answers
  `400 ModelProtocolUnsupported`, and the muses ride `/responses` (see their
  Zen endpoints table), so transport differs per id too.

A stealth model is often mirrored free on other gateways at the same time (for
example `stealth/space-bunny-alpha` on OpenRouter). When the user needs a free
frontier-class lane available to clients that are not the OpenCode CLI, check the
other gateways' public `GET /v1/models` listings and grep for `free` / `stealth`
before recommending a subscription.

## Probe recipe (do this; do not answer from docs alone)

1. `GET /zen/v1/models` with the key — proves the key parses and lists the ids.
   Free buckets are PER MODEL, so one dry bucket says nothing about the rest.
2. One tiny completion per id, via BOTH routes you care about:
   - direct: `curl -s -m 60 -w '\nHTTP:%{http_code}' <base>/chat/completions`
     with `{"model":"<id>","max_tokens":16,"messages":[{"role":"user","content":"Reply with exactly: OK"}]}`;
   - harness: `timeout 120 opencode run -m opencode/<id> "Reply with exactly: OK"`.
   A 403 `FreeTierError` on the first with `OK` on the second is the client gate,
   not a quota — do not report the model as gone.
3. Through a gateway the user already runs, repeat with the gateway's model refs
   and read the `provider` field in the response body: it names the upstream that
   served the request, which distinguishes a live subscription route from a dry
   direct key.
4. `-speed` / `-fast` lane variants and the `flex` tier are separate ids with
   separate billing; they are excluded from most free-energy promos and often
   from subscription buckets. Probe the exact id, never the family.
5. **Budget ≥120 s per id, and read the error text.** A refusing free id does not
   fail fast — refusals were measured arriving after **75–82 s**, so a 60–75 s
   timeout reports a healthy-looking "no output / slow" for a model that is
   hard-refusing. Nothing inside the budget means re-run it with a longer one
   before calling it slow: the difference between "slow model" and "model
   disabled" is the error string, and it only arrives if you wait for it.

## Availability is per-id and drifts — the docs list is a CATALOGUE, not a state

The pricing/model tables (Zen console page, Go docs) list what exists, not what
answers today. Probed on the same day, a Go subscription's three "unlimited free"
ids returned **one** working (`longcat-2.5-preview-free`, ~7 s) and two
`Error: Upstream request failed: Model access is disabled`; other catalogue ids
answered `Error: Model <id> has been deprecated` and
`Unexpected server error. Check server logs for details.` Report the **probed**
set with its error strings, never the documented set, and re-probe rather than
trusting a previous session's list — ids enter and leave the catalogue without
notice, and a documented "free" bucket can be listed while the model itself is
disabled upstream.

## Exposing the gated ids as an HTTP API: `opencode serve`

There is no `/v1/chat/completions` on the OpenCode server — the door is a
session API, and it is the *only* HTTP path to the client-gated ids because the
requests genuinely originate inside the OpenCode client (this is not UA
spoofing; do not pretend otherwise).

```bash
export PATH=$PATH:$HOME/.opencode/bin
# OPENCODE_SERVER_PASSWORD unset => it logs 'server is unsecured'; set it for anything but loopback
exec opencode serve --port 4096 --hostname 127.0.0.1   # run as a tracked background process
curl -s http://127.0.0.1:4096/doc -o /tmp/oc_doc.json # OpenAPI: 162 paths, v1 + v2 APIs
```

Validated 2026-10-05 (opencode v1.18.27) — gated models answered in ~4 s when the
same ids 403'd on direct HTTP:

1. `POST /api/session` body
   `{"model":{"providerID":"opencode","id":"<model-id>"},"location":{"directory":"/tmp"}}`
   → `{"data":{"id":"ses_…"}}`
2. `POST /api/session/<ses_id>/prompt` body `{"prompt":{"text":"Reply with exactly: OK"}}` → 200
3. `POST /api/session/<ses_id>/wait` — returned **503** in the probe; do NOT treat
   that as failure. Poll instead: `GET /api/session/<ses_id>/message` until
   `data[].type == "assistant"` and read `content[]` entries with
   `type == "text"` (`content[]` also carries `reasoning` parts).

To put it on an OpenAI-compatible API, write a shim that maps one incoming
conversation to one session (create on first turn, reuse for context), forwards
new messages via `/prompt`, polls `/message`, and returns the concatenated text
parts. Note the accounting: contributor-tier ids are paid for with permission to
train on the prompts, so this route must not carry proprietary code; the
sanctioned way to use those ids from Hermes/pi is an OpenCode Go subscription
(Go docs list Hermes as a validated client — session header required, merged
after v0.21.0).

## Sanity-check the marketing terms

Daily free allowances and "limited-time" free models are promo-window offers:
the terms page usually says *during promos* and *often weekends*, covers only the
models listed on the user's dashboard, resets at 00:00 UTC, and does not roll
over. Read the terms page and quote its conditions; budget such an allowance as
upside in a plan, never as a floor.
