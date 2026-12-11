# Bridging a webchat UI to an OpenAI-compatible endpoint

Exposing a browser chat UI (`chat.z.ai`, `chat.qwen.ai`, `chatgpt.com`, Gemini web, …) as
`/v1/chat/completions` so a coding harness can use it as a provider. Depth for the third-surface
rule in SKILL.md: capture the SPA's own traffic rather than scraping what it rendered.

## Pick the route before writing code

| route | how it works | breaks when | use it? |
|---|---|---|---|
| **HTTP-R** | reverse-engineered private API, requests signed by your client | the SPA changes its signing — kills a whole class of tools in one release | no: permanent treadmill |
| **ORACLE** | headless browser loads the SPA and answers "sign this for me" (calls the bundle's own signer); chat traffic still plain HTTP | the SPA refactors its bundle, or gates the signer behind a click | only to rescue a client you must keep |
| **CDP-DOM** | type into the page, read rendered text back | markdown reconstruction loses reasoning/usage, non-text replies are invisible | fallback only |
| **CDP-MIX** | type into the page, capture the response to the request **the page made** | selectors drift (input side only) | **yes** |

CDP-MIX is the cheapest route to keep alive because signing, fingerprinting, tokens and bot
challenges are all performed by the SPA that already performs them. The cost is latency: a
reasoning turn is single-digit seconds, and the page is serial — one reply at a time per window.
This makes the bridge a **batch** model, not an interactive one. Say that out loud before anyone
plans to drive a coding agent through it keystroke by keystroke.

## Reading before writing: what already exists

Every one of these is a working reference implementation of *some* route above — read the driver,
not the README, before designing:

- `Octo-Lex/ChatGPT-Web2API` — CDP-MIX for one site: owned tab, turn anchoring, send
  acknowledgement, completion state machine, a `doctor` command for UI drift.
- `youssefvdel/qwengate`, `YuJunZhiXue/qwen2API`, `smanx/qwen2api` — Qwen via HTTP-R/ORACLE; the
  best map of the qwen web protocol even though the route is the fragile one.
- `xaoLiu1222/zai-openai-proxy`, `izaart95-jpg/GLM-Free-API` — z.ai signing, one as a browser
  oracle, one as a reimplementation.
- `xiaoY233/Chat2API` — Electron multi-provider, and the standard answer for tool calling.

## The input side (the only part that touches the DOM)

Per site the surface is tiny and stable: a composer, a send control, and a "new chat" action.

- Find them once, live, and record them in fixtures: `textarea#chat-input` + `#send-message-button`
  on one provider; a `contenteditable` ProseMirror div on another; a bare `textarea` with
  `button[aria-label="Send message"]` on a third. Do not assume any shape.
  `scripts/probe-webchat-site.mjs` (this skill) gives you all three answers — composer, send
  control, and the request the SPA actually made — in one run against a browser that is already up.
- Type with `Input.insertText` after focusing, then verify the composer actually holds the text
  before clicking. A click on a stale composer sends the previous message.
- **A synthetic click proves JS ran, not that the framework accepted the submission.** Verify an
  acknowledgement — a captured request id, or (message count increased AND composer cleared) — and
  raise a typed error instead of polling for a reply that will never come.
- **Pick the conversation lifetime deliberately — both extremes fail.** A fresh chat per request
  reads as the safe default, but measured against a guest session it accumulates open conversations
  until the site answers `429 concurrent conversation limit` and an agent loop dies within a handful
  of turns. Reusing one conversation avoids that and is the only mode that survived a real build
  run — but a heavily reused conversation eventually stops answering **entirely** while the page
  still reports `ready`, the request sends, and no completion ever arrives. So: **one conversation
  per agent session, and when turns start hanging, restart the browser to get a fresh one.** Do not
  raise timeout after timeout chasing it — that is the wrong lever and costs a round every time.
  Anchor the turn yourself (a marker in the prompt, matched in the captured body) rather than
  trusting the chat boundary.
- **The send control is not the same element in a conversation view.** The `#send-message-button`
  that exists on the home page can be absent on `/c/<id>`, so a selector asserted once throws
  "the webchat DOM changed" on the second turn and kills the run. Try the id, then any
  send/submit-ish button near the composer, then Enter; and verify by watching for the completion
  request, so a wrong guess fails loudly instead of doing nothing.

## The output side (CDP network capture)

```
Network.enable
click send
poll events for requestWillBeSent matching the app's own completion endpoint
  (match on path + method, not on a full URL — the query string is fingerprint soup)
wait for Network.loadingFinished for that requestId
Network.getResponseBody(requestId) → the whole SSE/JSON body
```

- **Match the request, do not construct it.** The URL carries dozens of fingerprint params and a
  signature header generated by page JS; anything you build by hand is a maintenance debt.
- `getResponseBody` after `loadingFinished` returns the complete buffered body, which is fine for a
  first version: buffer, parse, then emit deltas. Real incremental streaming needs the `Fetch`
  domain or a `dataReceived` accumulation — do that later and document the time-to-first-token
  limitation instead of pretending it streams.
- The SSE is usually already close to OpenAI's shape. One provider emits
  `{"type":"chat:completion","data":{"delta_content":…,"phase":"thinking"|"answer"}}` plus a
  `{"phase":"other","usage":{…}}` event and a terminal `{"phase":"done","done":true}`.
  Map thinking→`reasoning_content`, answer→`content`, other→`usage`.
- **Do not assume event order, and do not assume phases stay contiguous.** The usage event arrives
  *between* two answer deltas on that provider. Accumulate by phase field, never by position.
- **Gate the negation, not just the happy path:** thinking text must never appear in `content`.
  Capture one real body as a fixture and assert both directions — content contains the answer and
  does not contain a phrase only the thinking phase produced.

## The OpenAI surface

- The webchat has no system role and no message array: flatten the transcript into one prompt with
  `### System` / `### User` / `### Assistant` blocks and the last user message verbatim at the end;
  a single-user-message request goes through bare.
- Error mapping must be real codes, because harnesses already handle them: browser unavailable →
  503, no completion observed before the timeout → 504, upstream "client version too old" /
  signature rejected → 502 with a message naming protocol change (never a generic 500), login wall
  or 401/403 → 401 "log in on the visible window", upstream limit → 429 with `Retry-After`.
- A guest session may work with no login at all; a logged-in session lives in the browser profile.
  Design for "human logs in on the visible window", not for credential custody.
- Model *selection* is usually a UI picker, not a request field. If v1 cannot select, return the
  reachable ids from `/v1/models` and say in the README that the page's picker decides.

## Tool calling

No webchat exposes native function calling. The only mechanism is prompt-emulated: instruct the
model to emit a JSON tool call as **text**, parse it out of `content`, re-shape it into OpenAI
`tool_calls`, and feed results back on the next turn. Ship the plain chat path first — the emulation
rides on the same trunk and inherits its reliability.

The encoding is not the hard part; **the delimiter is**. ```` ```json ```` fences appear in ordinary
prose and in any code the model writes, so a fence is both ambiguous to parse and trivial to forge.
Use a heredoc-style block with a **per-session random boundary key**, the MIME-multipart trick:

- **8 uppercase hex chars**, generated by the bridge at session start (`3F9A2C71`).
- **Both** an open and a close marker, each carrying the key.
- The response block reuses the same key, with the role carried in the name:

```
===TOOL-3F9A2C71===
{"name": "read", "arguments": {"filePath": "package.json"}}
===END-TOOL-3F9A2C71===

===TOOL-RESPONSE-3F9A2C71===
{"ok": true, "output": "…"}
===END-TOOL-3F9A2C71===
```

Measured on a live bridge (one provider, six tools, three-way selection, reasoning model): the block
came back 17/17 with valid JSON, the right tool and the right argument, **zero prose around it**, and
a stable round trip that consumed the response block and answered from it. A too-short key and a
wrong-case key were fine too — but measure your own provider before trusting the rate.

It also survives a real agent loop, which is the only claim that matters: driven by a coding
harness, the bridge read a file, appended a line, and left that line **on disk**; and it repeated
read→write five times in one session with the key stable throughout. Quote the cost with it: a
tool-mode turn measured **~4056 prompt tokens and ~22 s** (transcript plus preamble re-flattened on
every call), against ~500 tokens and 9–12 s for a one-shot question. Tool loops are correct but
slow — this is a batch model, so batch the work instead of poking it conversationally.

Prompt rules that earn their place — each one fixed a real failure mode:

- **"A supervisor executes it", never "the user will execute it".** Same mechanics, different
  register: the model stops wrapping the block in *"here is the command I'd like you to run"*.
- **State the negative:** *do not invent a TOOL-RESPONSE, wait for the real one.* A model told a
  reply is coming will sometimes fabricate it and skip waiting.
- **One tool per reply.** Allowing N blocks invites prose, ordering and partial-parse problems;
  parallel calls become sequential calls. Slower and correct.
- **Redact the key out of anything you inject.** Strip the live boundary from tool results, file
  bodies and fetched text before they enter the transcript, replacing it with
  `<boundary-redacted>` — mechanically, so the parser can never trip over its own echo sitting
  inside data.
- **Right shape, wrong key → one repair round** ("re-emit using key X"), never a silent demotion to
  plain content, or a mangled call reads as a chat reply and the agent stalls without an error.

What the key buys and does not: it kills the two *accidental* forgeries (the model writing the
marker into a file it was asked to generate; a file authored before the key existed) and makes the
parse unambiguous. It is **not** cryptographic — 32 bits is not a secret from anything that can
read the prompt, and the model itself sees it. Do not spend a round hardening it: this owner scopes
prompt injection out for a short-lived workspace session and calls the current design good enough.
What matters structurally is that **the bridge never executes anything** — it returns the intent as
a `tool_call` and the client decides — so state that and move on.

**The bug that makes tool mode fail silently:** the transcript flattener picks messages by role, and
`role:"tool"` is not in the system/user/assistant set — so every tool result is dropped. The model
then never sees an answer, re-issues the same call forever, and it reads as a weak model instead of
one missing mapping. Map `tool` into a labelled block (with the tool name) *before* turning tools on.

**Context growth is the other silent wall:** tool results are large, a webchat has no compaction, and
the transcript is flattened fresh each turn. Cap each result with an explicit `[truncated N bytes]`
marker, and cap the transcript with an eviction notice rather than hoping it fits.

A happy accident of the buffered output path: because the body is captured before any chunk is
emitted, content-vs-tool-call is decided **once, at the end**. No stream-parsing of a block that may
be half-arrived — do not give that up when you move to true incremental streaming without handling it.

## Adding the second (and Nth) site

Once the first adapter works, a second one is a routing problem more than a browser problem. Keep
these invariants or the bridge degrades into two half-working programs:

- **The tool channel belongs to the SERVER, not the adapter.** An adapter returns text
  (`content` + `reasoning_content`); the server renders the preamble, parses the keyed block and
  shapes `tool_calls`. Written that way every new site inherits tool calling for free — and the gate
  for it is a real harness edit through the *new* model, which is the cheapest proof that the
  channel stayed adapter-independent.
- **One owned tab means an adapter must navigate to its own URL before typing.** Two sites cannot be
  live at once in one window, so switching model re-navigates and the page's own state (a draft, a
  half-finished chat) is not durable across a model switch. Say so instead of discovering it.
- **An unknown model id must 404 with `model_not_found`.** A silent fallback to the default adapter
  turns a wiring typo into confident answers from the wrong provider — the worst failure shape,
  because the request "worked".
- **Site streams differ far more than the OpenAI mapping suggests.** One provider signs every
  request (`x-signature` plus a fingerprint query-string, `{"phase":"thinking"|"answer",
  "delta_content":…}`); another needs no signature at all and emits a typed event protocol
  (`{"type":"text-delta","delta":…}` then `[DONE]`) in about a second. Both fit the same OpenAI
  surface, so resist generalising from the first site you met: capture each body and write a
  separate parser behind the same interface.
- **Re-test reachability from the exit the bridge will actually use.** A site can answer a bot
  checkpoint from one gateway and load normally from another; that is IP reputation, not an adapter
  bug, and it must surface as a distinguishable error naming the site and the exit — otherwise
  "blocked at the edge" gets debugged as "the site changed its DOM" for an hour.

## Building it with a delegated agent (the bridge lives where the agent cannot reach)

A webchat bridge has a fixed split that decides the whole build workflow: the code is trivial, and
the **browser is in the container**. The coding agent runs on the host and has no cluster
credentials — and must never be given a kubeconfig to close that gap. So:

1. **Capture real fixtures from the live target first**, before briefing anyone. One manual run that
   types a prompt and captures: the raw SSE body, the DOM markup of a finished turn, and the request
   shape (method + path + query-parameter *names* + header names, values redacted). Commit them under
   `tests/fixtures/`. The parser is then built against bytes the site actually produced, the offline
   negation gate has something real to negate, and the agent cannot invent a plausible protocol.
2. **The agent owns:** `src/`, `test/`, the offline gate, `bootstrap.sh`, and a
   `tools/deploy_to_pod.sh` that the parent runs. **The parent owns:** deployment and every gate that
   needs the live page. Write those live gates yourself before launching the build — they are the
   contract, and the agent cannot weaken what it cannot run.
3. **Prove the offline suite RED on the empty tree** in the same pre-flight that proves the harness
   runs: it must fail by *naming the missing symbols*. A suite that is green on an empty tree measures
   nothing.
4. **Make the live gate one re-runnable script** that port-forwards, drives the endpoint, prints raw
   numbers and exits non-zero on failure — so the parent re-runs the identical check afterwards
   instead of adjudicating a prose report.
5. **Bootstrap is a contract, not an image change.** The container builds its own toolchain (nix at
   spin-up), so the brief ships `bootstrap.sh` and the parent proves it on a **throwaway pod from the
   same base image** and times it. Wait for a criterion to actually flip — a health endpoint that
   answers `ok:false` during warm-up is not a failure, it is a poll that ended too early.

Expect the parent's audit to find real defects the agent's own green suite cannot see, because they
only appear against the live page: a page-state read that is stale by construction; a launcher that
silently supplies a flag you thought you controlled, so the config you believe you are testing is not
the one running; a gate that measured the harness instead of the product. Fix those in the parent and
add a gate for the *property* that broke, not the call that broke.

## Running it as a long-lived service (the part that decides whether a build survives)

A webchat turn can take **minutes**, and every one of these failures presents as "the bridge died".

- **Never go silent while the capture is pending.** Buffering the whole body and writing SSE only at
  the end starves the client: measured, an SDK client abandoned a live request at **exactly 300 s**
  (`client_closed`) while the page was still generating. For a streaming request, write the SSE
  headers as soon as the slot is yours and emit a `: keepalive` comment every ~10 s, then the real
  frames. Buy the whole turn a budget larger than the client's patience (`REQUEST_TIMEOUT_MS` well
  above the reply time) and keep both.
- **A client that hangs up must not latch the single-flight slot.** Killing an agent session
  mid-turn leaves `busy = true` with nobody left to clear it, so every later caller is told
  "another completion is in flight" and the bridge looks dead until someone restarts it. Release
  the slot on `res.on("close")` and `req.on("aborted")` as well as on success, behind a settled
  flag so the normal path cannot double-release.
- **An upstream 429 that arrives INSIDE the stream is still a rate limit, not a protocol change.**
  Sites deliver their concurrency cap as a normal assistant message, so a parser that only
  classifies HTTP status reports it as `webchat_protocol_changed` and the client retries forever.
  Classify on the message text (`429|rate.?limit|concurrent conversation|too many requests`) into
  `rate_limit_exceeded` with a real `Retry-After`.
- **After headers are sent an HTTP status is impossible — deliver the error as an event frame**, and
  make the error helper still **return its envelope**. Returning `undefined` on that path is not a
  cosmetic bug: the caller reads `.body.error.type` to log the request, throws a `TypeError`, and the
  whole bridge process exits on the first mid-stream error.
- **Rate limiting belongs in the bridge, not in the caller's retry loop.** Pace dispatches
  (`MIN_REQUEST_INTERVAL_MS`), **queue** a concurrent caller for the single slot instead of
  rejecting it, and absorb a short upstream 429 cooldown inside the queue budget — a coding agent
  handed a 429 exits rather than retrying, so a 7-second cooldown destroys a whole session. Only a
  cooldown longer than the queue budget should surface as `429` + `Retry-After`. Expose the limiter
  in `/health` (`min_interval_ms`, `queued`, `cooldown_s`) so a stalled lane is diagnosable.
- **Verify the new build actually bound.** A restart that races the old listener dies with
  `EADDRINUSE` while the previous process keeps serving the port — `/health` answers, the fix is not
  running, and every symptom persists. Confirm the **PID and start time changed**
  (`ps -eo pid,lstart,args`), not merely that health responds; a long health check and a running old
  binary are indistinguishable otherwise.
- **Supervise the tunnel, and restart it between runs.** A `kubectl port-forward` (or any single
  forwarder process) dies silently and looks exactly like the bridge being down from the harness's
  side. Run it in a restart loop rather than once in the background.
- **Restarting the bridge kills every connected client.** The harness reports a connection error
  that reads as a crash. Batch restarts between runs; never mid-turn.
- **The declared model `limit` is not the provider's ceiling.** Measured: a config declaring 32k
  served a **92k** prompt. But growth compounds, because the harness transcript and the page
  conversation both accumulate, and latency turns sharply nonlinear past ~50k (46k → 12 s,
  64k → 163 s, 80k → 240 s), until one turn exceeds the budget and kills the run. Treat "the turn
  got slow" as a context-growth symptom before blaming the site.
- **On a reused conversation, send the DELTA — and the delta is not just the last user message.**
  The page already holds every previous turn and the harness re-sends the whole `messages[]`, so a
  full transcript pays for history twice. Project the array to: **all `system` messages** (the
  tool-call preamble must be restated every turn) **plus everything after the model's last
  `assistant` message** — that carries the fresh user input *and* the tool results it just asked
  for. Sending only the newest user message drops the tool results and stalls the loop; this exact
  projection measured 4.2k → 22k over four turns where the full transcript went 46k → 92k, and let
  a single turn return **6,333 completion tokens** in 133 s. Ship it as an opt-in flag so the plain
  path is unchanged, and keep the leading-system rule when the client omits a system role.

## Harness integration

A custom provider in `opencode.json` is the whole integration — `npm: "@ai-sdk/openai-compatible"`,
`baseURL`, and a `models` map with an explicit `limit` per id. A plugin is only needed for runtime
model discovery. Keep a **second** config file (`OPENCODE_CONFIG=test/opencode.test.jsonc`) so the
end-to-end gate exercises the bridge without touching the operator's normal provider config.

## Gates worth having

- fixture parse with the thinking-leak negation;
- SSE framing: chunk objects, deltas concatenating to the non-stream answer, exactly one `[DONE]`;
- error mapping per row;
- **stale-turn**: two sequential requests with distinct markers — the second response must contain
  marker 2 and must not contain marker 1;
- **isolation**: the human's shared browser page URL is unchanged across a run;
- **end-to-end**: a real `opencode run` through a test config prints the marker;
- **tool-level end-to-end — the one that decides the feature**: the harness must read a file, edit
  it, and the edit must be **on disk** afterwards. An agent that says "I edited it" proves nothing;
  an agent that could not call a tool leaves the file untouched. Pair it with a negation (a plain
  question with tools supplied returns prose and **no** `tool_calls`) and a repetition check (N
  sequential tool turns in one session, all landing), because one clean turn only proves the first
  request — a channel that loses the key or the ids halfway through passes a single-turn gate.
  A host-side gate needs the bridge reachable, so port-forward it and point a second harness config
  at `127.0.0.1`; do not run the harness inside the container to avoid that wiring.
