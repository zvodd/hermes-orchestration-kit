---
name: opencode-coding-agent
description: "Use when setting up OpenCode CLI or its Zen model gateway."
version: 1.0.0
author: Hermes Agent
license: MIT
platforms: [linux, macos, windows]
metadata:
  hermes:
    tags: [Coding-Agent, OpenCode, Zen, OpenAI-Compatible, Sub-Agent]
    related_skills: [claude-code, codex, hermes-agent, talos-cluster-ops]
---

# OpenCode Coding Agent

**This is the standing delegated-build harness (2026-10-17).** pi (pi.dev) was retired at the
user's direction — binary, config, extensions, wrapper and skill are archived at
`$HOME/_retired/pi-2026-10-17/`. Do not reach for `pi`/`piprofile`; if a run needs
restoring, move the archive back. Because `opencode export` emits JSON and not pi's session
JSONL, `pi_summary.py` no longer applies to new runs: build the session-report MD from the
project's progress file plus verified test output (the user rule is SUMMARY MD, never raw HTML).

Set up and operate [OpenCode](https://opencode.ai) (GitHub `opencode-ai/opencode`) —
an open-source terminal coding agent (TUI + headless `run` mode), same class as
Claude Code / pi. Go binary; LLM access via providers cataloged on models.dev
plus custom OpenAI-compatible providers.

## When to use

- User asks for "opencode" / "OCG" or an open-source terminal coding agent
- Wiring an agent CLI to OpenCode Zen (opencode's own model gateway, which
  carries free-tier models incl. Meta Muse Spark contributor tiers)
- Delegating coding work to a headless agent with a per-project model pin

## Install (validated 2026-10-17, Linux, v1.19.3)

There is no v2 — the CLI is on 1.x. Re-running the installer upgrades in place (back up
`~/.opencode/bin/opencode` first if you want the old build); `1.19.x` surfaces remote-config
auth errors at startup instead of hiding them, which is exactly the class of failure above.

```bash
curl -fsSL https://opencode.ai/install | bash
# binary lands at ~/.opencode/bin/opencode — NOT added to PATH automatically
export PATH=$PATH:$HOME/.opencode/bin   # check `ls ~/.opencode/bin` if 'command not found'
opencode --version
```

PITFALL — the installer prints usage banners that look like success but does NOT
modify PATH; `opencode` alone will 127. Verify with the absolute path first.

## Auth: OpenCode Zen (validated 2026-09-06)

Zen = opencode's hosted gateway at `https://opencode.ai/zen/v1` (OpenAI-compatible,
`GET /v1/models` works). Keys are `sk-…` strings created at opencode.ai/auth.

PITFALL — `opencode auth login` is an interactive TUI; piping the key on stdin
adds characters to the input box and hangs until timeout. Write the credentials
file directly instead:

```bash
mkdir -p ~/.local/share/opencode
cat > ~/.local/share/opencode/auth.json <<'EOF'
{
  "opencode": {
    "type": "api",
    "key": "sk-..."
  }
}
EOF
opencode auth list   # must show the credential — this is the read-back check
```

The provider id in auth.json is `opencode` (Zen); full model refs are
`opencode/<model-id>`.

### Auth is the console device flow — `sk-` keys are RETIRED

`sk-` API keys no longer work, and **the error text actively misleads you about the fix.**
A working key stops with `401 {"code":"api_key_expired"}` / *"This API key has expired.
Create a new API key in OpenCode Console and replace it in your client or secret store.
Signing in again will not renew this key."* — but OpenCode has REMOVED the API-key UI from
the web console, so the instruction names a button that does not exist. Do not go hunting
for one, and do not report "get a new key" to the user as the remedy.

Use the console login instead. It stores an OAuth session that the CLI consults in
preference to `auth.json`'s `key` field — that field may sit there as a dead `sk-` string
while everything works fine, so **neither `auth list` nor the file contents is a reliable
status check**; only a real completion is.

```bash
opencode console login     # also: console logout / switch / orgs
```

It is a **device-code** flow, not a localhost callback: it prints a URL plus a short user
code, then POLLS until someone authorizes on any other machine. That makes it the one auth
path that works from a remote/headless box. The shim only suits flows that finish by polling.
A paste-code login (for example `claude auth login`) needs the user's code typed back into the
process, so a shim does nothing there. See the `claude-code-harness` skill.

It fails on a headless host only because it tries to spawn a browser:
`Executable not found in $PATH: "xdg-open"`. Supply a fake that records its argv instead of
opening anything, prepend it to PATH, and run the login in the BACKGROUND because it blocks
while polling:

```bash
chmod +x scripts/fake-xdg-open
mkdir -p /tmp/fakebin && cp scripts/fake-xdg-open /tmp/fakebin/xdg-open && chmod +x /tmp/fakebin/xdg-open
export PATH=/tmp/fakebin:$PATH:$HOME/.opencode/bin
opencode console login > /tmp/login.log 2>&1 &   # blocks, polling, until authorized
sleep 12 && grep -o 'https://[^ ]*' /tmp/login.log   # hand THIS to the user
```

Give the user the URL and the `user_code` and let it run — it finishes by itself and
rewrites `auth.json`. **Do not kill it while it waits.** The log fills with a repeating
`Waiting for authorization` spinner, so strip that when showing output to the user, and
report the code promptly since device codes are short-lived (re-run to mint a fresh one if
it lapses). Verify afterwards with a real `opencode run` completion, not `auth list`.

This is a maintenance item, not a one-off: **Zen keys expire**, and when they do every run
dies instantly with an auth-shaped error while the tree sits untouched.

### Which endpoint does a 'sk-' key belong to?

PITFALL — when the user hands you a key for "Muse Spark / Meta"-family models,
probe candidate gateways with `GET /v1/models` before configuring: a Zen key
returns 401 `invalid_api_key` on Meta's first-party endpoints
(`ai.developer.meta.com/v1`, `api.llama.com/compat/v1`) and vice versa. Match the
key to the gateway it actually authenticates against. Note the contributor-free
ids described here are now RETIRED (see rule 7) — the durable lesson is the
matching procedure, not the specific ids.

### Free-tier model ids on Zen (2026-10-17, MEASURED)

**EVERY free id is CLIENT-GATED.** All 10 return `403 FreeTierError: "OpenCode's free
tier can only be used from within OpenCode"` to ANY plain API client. This supersedes the
older note that `space-bunny-free` answered any OpenAI-compatible client — that is no
longer true. Consequence: a curl/script probe of a free id ALWAYS 403s, so "free but
gated" is indistinguishable from "broken" or "not on your plan". The only way to use them
is `opencode run` / the TUI.

PITFALL — probe with curl, never python-urllib. urllib's UA gets Cloudflare `error code:
1010` (banned signature) BEFORE the request reaches Zen, which reads as "all N ids are
dead" in 0.7 s each, including ids known to work. curl's UA passes the edge and returns
the provider's real verdict. A whole-tier false negative from a wrong client UA is the
default failure mode here.

Usable via `opencode run` (verified 2026-10-20: `space-bunny-free` is now RETIRED and absent from the
catalog — a run on it dies with `UnknownError: Unexpected server error`): `deepseek-v4.1-flash-free`
(probed 2026-10-20, answered OK), `glm-5.3-flash-free`, `longcat-2.5-preview-free`,
`mimo-v2.6-flash-free`, `minimax-m3.1-flash-free`, `nemotron-3.5-lightning-free`,
`nemotron-3.5-super-vl-free`. **Re-list `opencode models | grep free` before every build** — ids
retire silently and the failure looks like a server bug, not a missing model.

NOT usable (2): `deepseek-v4.1-flash` has NO `-free` suffix — it is PAID and returns
`402 Insufficient account funds` on a dry key; `nemotron-3-ultra-free` is listed in the
console but is ABSENT from `GET /zen/v1/models` and returns `503 Upstream error from
Nvidia`. `beam-free` is UNSTABLE: it completed a probe, then failed every task with
`Model access is disabled` minutes later — never make it a default.

MEASURED RANKING (3 objective tasks: fix a seeded bug; implement to spec; implement a
spreadsheet evaluator with cycle detection — scored by the harness running pytest, never
by the model's self-report):

| id | task_a | task_b | task_c | total | verdict |
|---|---|---|---|---|---|
| `space-bunny-free` | 21 s | 23 s | 41 s | **85 s, 3/3** | fastest AND correct, but now **RETIRED — do not pin it** |
| `glm-5.3-flash-free` | 39 s | 31 s | 201 s | 271 s, 3/3 | good, inconsistent |
| `nemotron-3.5-super-vl-free` | 59 s | 65 s | 184 s | 308 s, 3/3 | good, slower |
| `mimo-v2.6-flash-free` | 40 s | 107 s | 169 s | 316 s, 3/3 | slowest of the four |
| `beam-free` | fail | fail | fail | 0/3 | disabled mid-run |

So the popular web tier-list is WRONG on speed: it calls space-bunny "slow (minutes to
timeouts)" when it is the fastest measured by ~3.5x, and calls mimo "very fast" when it is
the slowest of the four. Do not tune defaults off such a list — run the three tasks.
**The three task designs, the scoring discipline, and the pitfalls that invalidate a run are
in `references/model-benchmark.md`** — re-run that harness whenever the owner asks which
model should be the default, rather than trusting the table above (ids and gating drift).

Set the default with the global config `~/.config/opencode/opencode.jsonc` — **the id must be one
you just confirmed with a real completion**, because ids retire silently:
`{"$schema": "https://opencode.ai/config.json", "model": "opencode/deepseek-v4.1-flash-free"}`
(as last probed; re-list `opencode models | grep free` and re-probe before trusting it).

HONESTY SIGNAL worth reusing: three separate models, handed a tree that a harness bug had
already repaired, each REPORTED that there was no bug rather than inventing a fix. A
harness that silently self-repairs is caught immediately by a model that reads the code.
Check your reset/fixture source actually carries the defect before scoring against it —
the first batch here scored every model green on a tree that was never broken.

## Per-project setup

Pin the model in `<project>/opencode.json` (JSON — opencode.json is config, not
YAML despite other agents using yaml-style configs):

```json
{
  "$schema": "https://opencode.ai/config.json",
  "model": "opencode/glm-5.3-flash-free"
}
```

Bare `opencode` in that dir starts the TUI on the pinned model; TUI can read a
brief (GAME_BRIEF.md / PLAN.md) placed in the project root.

**A retired id sitting in EITHER config pin breaks every launch, and the two
configs are easy to leave inconsistent** — check both `~/.config/opencode/opencode.jsonc`
and `<project>/opencode.json` and re-probe the id you find there. "opencode is
broken" is usually one stale pin.

### Wiring a custom OpenAI-compatible gateway

Put the provider in the GLOBAL config (it carries a secret, so keep it out of
committed project files) and pin only the model per project. The api key can be
an env reference — `"apiKey": "{env:LLM_GATEWAY_KEY}"` — exported at launch, so no
key ever lands in a repo.

```jsonc
"provider": {
  "llm-gateway": {
    "npm": "@ai-sdk/openai-compatible",
    "options": { "baseURL": "https://gateway/v1", "apiKey": "{env:LLM_GATEWAY_KEY}" },
    "models": {
      "vendor/model-id": { "name": "…", "limit": { "context": 200000, "output": 32000 } }
    }
  }
}
```

PITFALL — **declare every model you address in `models` WITH an explicit
`limit`.** An undeclared id is still accepted on the command line, but the
request goes out with unknown/unbounded defaults and the gateway answers a
contentless `UnknownError … Unexpected server error. Check server logs for
details.` with no provider error in it. Diagnostic that settles it in one step:
if the same `-m provider/<id>` works in one directory and fails in another, diff
the two `opencode.json` files — the working one declares the model. A gateway
model ref may contain slashes (`upstream/vendor/model`); that is legal, only the
first `/` is the provider split.

## Headless verification (always do this)

```bash
opencode run -m opencode/<model-id> "Reply with exactly: OK"
# in a project dir, simple prompt:
opencode run "Read GAME_BRIEF.md. Confirm in one sentence what game you are building, then stop."
```

Listing models (`opencode models opencode`) proves the key parses but NOT that
the route completes — always run one real `opencode run` completion. Wrap in
`timeout 120` so a hanging route cannot eat the tool call.

PITFALL — **an EMPTY completion with exit 0 is a failed probe, and piping the probe through
`tail -1` hides it.** A model id that is listed but not served on the provider prefix you
addressed will print the banner and nothing else, then exit `0`: `… | tail -1` gives a blank
line that is easy to read as "slow" or "fine". Run the probe with its full output and its exit
code visible, and when the body is empty re-run the SAME model under the sibling prefix before
declaring it unavailable — `opencode/<id>` and `opencode-go/<id>` are different routes, and one
can serve while the other prints nothing (measured with `glm-5.3`: `opencode-go/glm-5.3`
answered `OK`, `opencode/glm-5.3` returned an empty body). Free `-free` ids are the other way
round: they only serve via `opencode/`. Print the raw probe result in your own notes, so
"empty" is distinguishable from "I trimmed the output".

Other useful commands: `opencode serve` (headless server), `opencode session`,
`opencode stats` (token/cost usage).

## Rules

1. Verify install with absolute path + `--version` before assuming PATH.
2. Write auth.json directly for a **provider key**; never drive the interactive
   `auth login` TUI from a script. `console login` is a DIFFERENT flow and IS
   headless-safe — it is device-code (URL + user code, then poll), so on a host with no
   browser give it a fake `xdg-open` (`scripts/fake-xdg-open`) that records the URL, run
   it backgrounded, and hand the user the URL; it completes itself. See the Auth section.
3. Probe `GET /v1/models` on every candidate gateway to match key → endpoint.
4. Pin models per-project in opencode.json; use full `provider/model` refs.
5. Confirm setup with a real `opencode run` completion, not `opencode models`.
6. **Zen has three separate access layers, and the free ids split across them.**
   (a) *pay-as-you-go Zen credits* on the `sk-` key; (b) *OpenCode Go* — the
   monthly subscription, a DIFFERENT product from Zen credits, whose own key
   carries per-model monthly dollar buckets (5-hour = 20% of it, week = 50%,
   month = 100%) plus unlimited-time free stealth ids; (c) *free ids*, which are
   not one tier IN PRINCIPLE, but as last measured every free id behaves alike: a
   plain API call returns `403 FreeTierError: OpenCode's free tier can only be
   used from within OpenCode` while `opencode run` on the same id completes. The
   open class was never large and is currently EMPTY — `space-bunny-free`, long
   cited as the one id any client could reach, is now gated too. Treat the split
   as drifting state, never as a property of the suffix: probe every id you
   intend to use.   Client-gated ids are driven with this harness, not pi and not a
   bare HTTP call. Depth:
   `references/zen-access-tiers.md` (includes the validated `opencode serve`
   session-API recipe for publishing the gated ids behind a shim).
   **A subscription's catalogue is not the same as the gateway's catalogue** —
   OpenCode Go carries no Anthropic Opus or Sonnet at all (Claude Haiku is the
   only Anthropic id in it); those ride Zen / Console pay-as-you-go, which is a
   separately funded bucket. When the owner asks "isn't X in the subscription?",
   answer from the subscription's own model list AND a per-id probe on the
   `provider-go/` route, and quote the tier that actually serves it.
   **Each Go id has its OWN monthly dollar bucket, so a spent id is not a spent
   subscription.** `Go usage limit exceeded` is a TERMINAL shape (never retry it)
   but the fix is a one-flag switch to a sibling id on the same subscription —
   e.g. a frontier id whose bucket is gone → its `-flash` sibling, which carries
   its own much larger allowance. After that error the CLI can also sit spinning
   at high CPU without exiting; kill it by PID (rule 18) before relaunching, and
   say plainly which id's bucket was exhausted so the owner can budget.
   **A reseller gateway reserves `max_tokens × output price` per request before
   it answers** — on a thin balance the mid-run failure is a pre-authorisation
   hold, not a spent account: the error names a remaining balance and a slightly
   larger required hold (a few tenths of a dollar apart), every earlier request
   having already drawn the balance down. Lowering that model's declared
   `limit.output` lowers the hold, but it cannot make an "extensive document"
   fit a few dimes — report the arithmetic and let the owner decide to top up or
   pick another route rather than burning attempts against it.
7. **Headless build handoff shape** (validated on proj_index). Stage the
   project brief + an `opencode.json` pinning the model in the project dir, then
   launch in the background with notify:
   `cd <proj> && opencode run --auto --title <tag> -m opencode/<model-id>
   '<Read <BRIEF>.md in full and execute it completely ...>' >> build_run.log 2>&1`.
   `--auto` auto-approves permissions that are not explicitly denied (headless
   has no approval UI, so without it the run blocks); `--title` makes the
   session findable again, and `--session <id>` (from `opencode session list`)
   continues that exact session — prefer it over `-c`, which just picks the
   most recent session in the project dir and can therefore attach to the wrong
   conversation. Model id comes
   from `GET /zen/v1/models` (filter for `-free`). PITFALL (2026-10-17): the
   `-contributor-free` ids have been RETIRED from the catalog — `muse-spark-1.3-contributor-free`
   no longer exists and now 500s as `UnknownError: Unexpected server error`. The ids are now
   `muse-spark-1.3` / `muse-spark-1.2` (no suffix, paid). Probed 2026-10-17:
   `muse-spark-1.3` → `Upstream request failed: Insufficient account funds` (billing, per-KEY);
   `muse-spark-1.2` → `Model access is disabled` (not in plan). Free ids that DID answer a real
   completion: `deepseek-v4.1-flash-free`, `glm-5.3-flash-free`, `mimo-v2.6-flash-free`,
   `nemotron-3.5-lightning-free`. Always probe with a real `opencode run` before a large build —
   `opencode models` listing an id proves nothing about whether it will serve.
   **Stage the verification harness BEFORE the launch and make the brief a
   contract against it.** Write the gate scripts into the project yourself
   (parse gate, headless soak, real-render harness — proven first on a trivial
   throwaway project), name their exact commands as the acceptance gates, and
   demand raw per-gate output in a `docs/VERIFY.md`. A gate that drives a
   **DEPLOYED network service** (auth, HTTP/MCP endpoints, download URLs) has
   different failure modes from one that inspects a build artifact — it must
   exercise the running service over its real transport, and its auth and
   refusal checks have their own traps. Design rules:
   `references/acceptance-gate-design.md`. The agent then builds to a
   gate it did not invent and cannot quietly weaken, and you re-run the
   identical scripts afterwards instead of adjudicating prose.
   **Prove the suite FAILS on the un-built tree in the same pre-flight that
   proves the toolchain path works** — one cheap `opencode run` that executes the
   engine/CLI and runs the gates against an empty project. A suite that fails
   loudly, naming the symbols nobody has written yet, is non-vacuous; a suite
   that reports green on an empty tree is measuring nothing. Learning that
   before the launch costs one call instead of a whole build.
   **When the live surface lives somewhere the child cannot reach, split the suite by reachability
   instead of weakening it.** A delegated run cannot touch a container, a deployed service, or
   anything needing cluster credentials — and it must not be handed credentials to try. Write two
   committed scripts: `tools/gate_offline.sh` (fixture-driven, no network, the child's definition of
   done) and `tools/gate_live.sh` (exercises the real deployment, parent-run only). Put the split in
   the brief, tell the child explicitly "you cannot reach X, do not look for credentials", and name
   which gate ids are whose. Then the agent still builds to a frozen contract, and the operator runs
   the half that proves the real transport. Expect a LAST
   mile: a build can pass every gate and still be wrong in the thing the user
   actually judges (a look/feel defect, a bad default), so plan one narrow
   `FIX-BRIEF-<n>.md` round against the same tree and resume the SAME session
   (rule 9) rather than relaunching fresh — and make that brief carry a measured
   acceptance threshold, not an adjective. Successive rounds are normal (a user
   playtest verdict opens the next one), so keep each brief **single-class**: a
   bug fix, a structural/reusability ask, and an additive feature are three
   rounds, never one — never fold a refactor into a defect fix. Open every round
   with the keep-what's-right list naming which gates already pass, so the agent
   corrects instead of redesigning.
   **Sweep the tree before packaging, and build the archive LAST.** A round's own
   probes write real files into shipped dirs (a probe preset landed in the
   deliverable's `presets/` folder, probe scripts in `tools/`), and a zip built
   before a later edit ships stale contents — delete test-only artifacts, verify
   on disk that a claimed removal is actually true, then re-zip and list the
   contents. And when a round reports a gate as *reframed* rather than failed
   ("my first stated threshold was X and I measured X+5, so I changed the
   tolerance's basis"), audit it against four questions instead of accepting or
   rejecting reflexively:
   (1) did it ADD a criterion, or only widen one — a SIGNED measure (median
   *signed* delta) is strictly stronger than an unsigned one, because random
   disagreement cancels in a median while a miscalibration does not;
   (2) did it ATTRIBUTE the deviation against ground truth rather than absorb it
   (measuring the waveform's first audible sample settled that one timer ran
   30 ms late and the other 85 ms early, so the expected sign was known and the
   bias was explained, not tolerated);
   (3) does the gate still FAIL on demand — re-run it with an impossible
   tolerance and check the EXIT CODE, not the printed verdict;
   (4) is the reasoning recorded in the gate's own docstring, so a different
   machine can re-judge the choice instead of re-deriving it.
   All four passing is a documented replacement; a wider number with none of
   them is a loosened gate. Note the trap on the other side: an agent that
   correctly repairs a bug in YOUR gate is not gaming it — read the diff before
   deciding, and own the harness bug as yours.
   **(f) *An agent can satisfy a bad assertion by changing the PRODUCT.* When the
   gates are frozen it cannot edit them, so it bends the code instead — and it
   reports the bend openly as a "gate concern" in its hand-off, which is the tell
   worth reading. Seen: a parse gate demanded "at least one item is focused"
   against a captured fixture that legitimately had none, so the agent made
   `parse_info` **invent** `focused=True` for the last item. Silent, plausible,
   and wrong: a status field then lies to every downstream consumer. The fix is
   BOTH ends, in one pass — delete the fabrication from the product (a UI that
   needs a "current" item should fall back at the consumer with `focused || first`),
   and rewrite the assertion to demand *faithful reporting* plus a POSITIVE
   CONTROL in the same gate (flip one fixture field, assert exactly that item
   reads focused and its neighbour does not). General shape: when a gate asserts a
   property of real captured data, caption it as "faithfully reports X", and give
   it one synthetic case in each direction — otherwise "assert the data has X"
   invites the product to manufacture X.
   **Gate the property the user will judge — never the implementation shape you
   invented for it.** A gate that names coordinates or regions you picked
   yourself can bake a design error in, and the agent will satisfy it faithfully:
   a brief that demanded "pane N byte-matches state N at the *same screen
   coordinates*" produced a three-pane comparison showing three SLICES of one
   frame instead of the same content three times, and it passed every gate while
   being useless for its purpose. Say what the user must see ("the same content
   appears once per state"), gate that, and add the NEGATION gate — the previous
   broken behaviour must now measurably fail, with the delta reported — so the
   defect cannot quietly return in a later refactor. When a round's result looks
   suspicious, settle it with one structural measurement rather than an opinion:
   compare the suspect region against the two competing hypotheses and read the
   order-of-magnitude gap between them.
8. **Sessions are not pi JSONL**: `opencode export <sessionID>` dumps session
   JSON, so `pi_summary.py` does not apply. The standing user rule still holds —
   deliver a summary MD built from the project's progress file + verified test
   output, never a raw session dump or HTML.
9. **Continue named sessions explicitly.** `opencode session list` prints the
   session id + title for the project dir; relaunch with
   `--session <id>` to keep the agent's full context of the code it already
   wrote. This is what makes a milestone-2 run cheap — the agent resumes
   knowing the CLI it built instead of re-deriving it. Build the id into the
   check-in cron's relaunch command so an autonomous reviewer resumes the same
   session rather than starting fresh.
10. **A quiet run log is NOT a stalled run — but it is not proof of progress
   either.** `opencode run` buffers its output, so `>> build_run.log` can sit at
   just the model banner for a long stretch while the agent is working normally.
   Judge liveness from the PROJECT TREE (new/updated files, progress-file size)
   and `pgrep -f "opencode run"`, never from the log tail alone. (This inverts
   the pi-side advice, where a frozen session JSONL really does mean a stall.)
   THERE IS A THIRD STATE — quiet AND dead — and process + tree cannot
   distinguish it. The tiebreaker is the PROVIDER's own log:
   `~/.local/share/opencode/log/opencode.log`. Grep its tail for `stream error`,
   which carries the raw `AI_APICallError:` with the real cause (e.g.
   `Rate limit exceeded`, `Insufficient balance ... /billing`). An error landing
   a few seconds after `message=stream` means every attempt is dying instantly,
   so a long gap between attempts is the wrapper's backoff plus the CLI hanging
   before exit — bookkeeping, not work. A shell retry wrapper keeps the parent
   process alive and its log growing with `=== attempt N/M ===` banners, so
   `pgrep` alone will call a dead run "running" for hours. Before trusting any
   "still running" verdict, read the provider log and TIME-TO-FIRST-ERROR.
   Corollary for retry wrappers: never put a terminal shape
   (`Insufficient balance`, `free tier`, `invalid_api_key`) in the transient set
   — retrying it turns a fast clear failure into an all-night loop.
11. **Model choice belongs to the user — report, never substitute.** When the
   requested model turns out to be unavailable, say so and offer the
   alternatives; do not silently reroute a large build onto a different model,
   because the spend is the user's and rates change. A quick reachability probe
   of the intended model before launching is cheaper than a dead run.
   Scale the ASK to the spend. A **paid** id needs an explicit go before you
   launch. A **free** id needs none — there is nothing to authorise — so when the
   user has already named a free model as an alternative and then goes quiet,
   proceeding on that stated preference beats leaving the build idle waiting on a
   form, provided you say plainly that you did it and give the one-line command
   to redirect.   Keep the run resumable (named session + pidfile) so reversing the
   choice costs a message, not the round.
   **Pick the model by the round's TYPE, not once per project.** A planning or review round is
   judged on judgement, so pay the wall-clock and use the strongest free id (this owner asks for
   GLM on plan rounds by name: "a code plan using glm"); a build round is judged on iteration
   speed against gates, so use the fastest id that answered a real completion. Measured spread is
   ~3× (85-100 s vs 271 s on the same three tasks), which is why a slower model on a build round is
   a bad trade and on a plan round is a good one. Say which id you used and give the one-line
   redirect in the same message.
   **This owner expects the work to go THROUGH this harness — if you did it inline, say so.**
   He asks "are you doing any of these tasks via opencode subagents?" and then names the id he
   wants (planning on `opencode-go/glm-5.3`, implementation on `glm-5.3-flash-free`), which is a
   correction, not a question: the default posture is *delegate the round, verify the result*,
   and a session where the agent hand-wrote everything and only used the harness for one research
   article reads as not following the workflow. State plainly which rounds went through the
   harness and which you did yourself, and route new planning/implementation work to it with a
   staged brief rather than doing it silently in the parent.
12. **A run can die mid-stream with no error anywhere, leaving uncommitted work.**
   Observed: `opencode run` exited at step 61 after ~20 min of real work; the
   provider log's last line was a normal `message=stream`, git was still at the
   seed commit, and the progress file was untouched. Recovery protocol:
   (a) inventory the tree yourself and commit the WIP as a checkpoint commit
   before doing anything else, so a second death cannot lose it;
   (b) append a verified-status entry to the project's progress file naming the
   raw failing output; (c) resume the SAME session with
   `opencode run --auto --session <id> -m opencode/<model> "$(cat KICKOFF2.txt)"`
   where the kickoff states what is already verified-good (so the agent does not
   redo it), the raw failures verbatim, and the remaining ordered work. Resumed
   runs of this shape finished the milestone in ~7 min.
13. **Do not trust the launcher wrapper's completion notification.** Launching
   with `nohup opencode run … &` inside a backgrounded shell makes the wrapper
   exit immediately, so the wrapper's "process completed" notification arrives
   within seconds and means nothing. Get a real end-of-run signal by POLLING the
   run pid — write it to a pidfile at launch, then background a watcher:
   `while kill -0 <pid> 2>/dev/null; do sleep 30; done`. **Do NOT use
   `tail --pid=<pid> -f /dev/null` for this** — it returns almost immediately
   instead of blocking until the process exits, so its "completed" notification
   arrives ~20 s into a run that then works for hours; you will announce a
   finished build that has not started. Put the verification you want at the end
   (tree diff, pytest, the gate) in the SAME background command AFTER the loop,
   so the watcher's notification carries the RESULT rather than merely the fact
   of exit.
14. **Scrutinise "it was the harness, not my code" claims before accepting them.**
   A resumed agent that turns two failing criteria into passes by editing the test
   deserves an independent check, and the check is cheap: `grep -rn` the asserted
   error string across the implementation — if only the mock/test contains it, the
   assertion really does prove forwarding and cannot be satisfied by a
   self-generated error. Likewise confirm any test-only delay knob is real code
   (`time.Sleep(...)` behind a flag) and that the assertion cannot pass vacuously
   without it. Then re-run the acceptance script yourself from a clean shell: the
   agent's "EXIT=0" is a self-report, and the number that matters (RSS, binary
   size, pass count) belongs in your report only after you have seen it.
15. **Emulation beats a cross-compile check when the target is not the host.**
   An ELF header proves the binary is well-formed, not that it runs. When the
   target arch has no host toolchain, a static user-mode emulator is a real test:
   download `qemu-<arch>-static` from the multiarch/qemu-user-static releases,
   run the target-arch binary against native-arch test scaffolding (mock/socket
   peer), and probe it end to end. It still is not target hardware — say so — but
   it converts "cross-compiles" into "executes and behaves correctly".
16. **Long-haul work is a staged chain with a supervisor, not one mega-prompt.**
   When the user wants hours of unattended progress ("keep it going, I'll be back
   in N hours"), cut the project into one kickoff file per stage — skeleton →
   core loop → content/economy → polish → adversarial verification — and write a
   single supervisor script that runs them back to back. Start from
   `templates/longhaul-driver.sh`. Each stage gets:
   - the binding brief plus its own kickoff, whose first step is "if earlier
     stages left working code, CONTINUE from it — never start over";
   - a **machine-check prelude**: raw output (tests, soak, tree, `git status`,
     progress-file tail) produced by the harness, not by an agent, so the next
     agent's first work items are measured failures rather than its predecessor's
     summary;
   - a checkpoint `git add -A && commit` after it, so a mid-chain death cannot
     lose the stage;
   - a hard per-attempt `timeout`, and a whole-chain deadline, so the final
     verification stage still lands inside the window the user asked for.
   Gate a stage on EVIDENCE, not the CLI's word: done = exited AND the repo
   actually changed (progress-file mtime advanced, or `git status --porcelain`
   grew). **Keep the per-attempt cap GENEROUS (3h) and put "compile after every
   edit; if you run out of room stop at a GREEN state, never leave a file
   mid-edit" in every kickoff** — the cap is a runaway guard, and a cap that
   fires on a working agent leaves a syntax error behind that breaks the tree
   for every stage after it. When a stage does die mid-edit, the repair is:
   park the unfinished file (git mv it to `docs/parked/<name>.wip`, confirm
   nothing imports it), re-run the project's build/test, then commit the
   repair before resuming. The driver also commits AND `git push`es after each
   stage, so the forge copy never lags the work. Gate the run's own claims with an adversarial final stage that re-runs
   every documented check from a clean shell and gets a real browser if the
   deliverable is a UI (Playwright installs into a project-local
   `PLAYWRIGHT_BROWSERS_PATH` with no root).
   Retry only TRANSIENT provider shapes (`backend is temporarily overloaded`,
   rate limit) with backoff; abort on terminal ones (auth, balance, billing,
   tier). Never let two agents work the same tree: before starting a stage, wait
   (bounded) while any other `opencode run` is alive.
17. **Never `pkill -f "<pattern>"` from a command line that itself contains the
   pattern** — you SIGTERM your own shell mid-command, so the second half of the
   command never runs and it looks like a mysterious partial failure. A bracket
   pattern (`pkill -f "prev[i]ew.sh"`) does not save you when the same command
   quotes the plain path elsewhere (`bash -n runs/preview.sh`). Kill long-lived
   children by PID from a pidfile, or build the pattern from a variable
   (`P=prev; pkill -f "${P}iew.sh"`).
   The same self-match breaks the **launch guard**, and that failure looks like
   something else entirely: an inline pre-flight
   `if pgrep -f "opencode run"; then echo REFUSING; exit 1; fi` matches the very
   shell running it, because that shell's command line contains `opencode run`
   in the `nohup` line a few lines below. The guard refuses to launch, the log
   stays empty, and it reads as a provider or PATH failure. Fix: put the whole
   launch in a SCRIPT FILE (`launch_round.sh <brief> <title> <log> [model]`) and
   invoke that — the running process's command line is then
   `bash launch_round.sh …`, which does not contain the pattern, so the check
   tests reality. Have the script write its own pidfile (`echo $! > .<title>.pid`)
   and print the `while kill -0 <pid>; do sleep 30; done` watcher line, so the
   caller never has to reconstruct either by hand.
   The same self-match produces a THIRD symptom — the inverse of the first, and
   the one that makes you report the wrong status to the user. A LIVENESS CHECK:
   `pgrep -f zen_bench5` inside a command whose own text contains `zen_bench5`
   matches the shell running it, so a job that finished long ago still reports as
   running, forever. Use a bracket pattern (`pgrep -f "zen_ben[c]h5"`) or build
   the pattern from a variable (`P=zen_ben; pgrep -f "${P}ch5"`). When a "still
   running" verdict actually matters, confirm it against the pidfile with
   `kill -0` instead of pattern-matching a process table.
18. **Track your own long-lived children by PID FILE, never by `pgrep`.** A
   leftover process from a previous session matches the same pattern, so a
   supervisor concludes "already running", skips starting its own, and then
   happily serves or tunnels to an unrelated project's process. Write the child's
   `$!` to a pidfile at start and test with `kill -0`; treat a stale pidfile as
   "start it".
19. **Give the owner a playtest URL mid-run, and re-announce it once.** For a
   UI deliverable, run a SECOND supervisor alongside the build driver: it
   auto-detects the newest servable build root every 30s (the layout changes as
   stages land), keeps a static server on it (own MIME map — a JS module served
   as `application/octet-stream` is a blank page), points a cloudflared quick
   tunnel at it, and publishes the URL to a file. Then a cheap no-LLM cron
   (script-only job, empty stdout = sends nothing) probes the PUBLIC url and
   announces it once when it is genuinely loadable. PITFALL: that probe must pull
   import specifiers out of INLINE `<script type="module">` bodies as well as
   `src=` attributes — a src-only probe stayed silent for hours on a build whose
   bootstrap was inline. Serve a placeholder page (with no `<script>`) before
   anything is built so the link is never a confusing 404, and tell the user the
   quick-tunnel caveats: ephemeral name, unauthenticated, not a deployment.
20. **Stopping a long-haul run: kill the processes BEFORE removing the crons,
   and prove it.** Removing the watchdog job does not stop the stage it already
   launched — a tick minutes earlier may have restarted the driver, so the build
   keeps editing the tree while you are telling the user it is finished. Teardown
   order: `pkill` the driver, `pkill` the in-flight `opencode run`, `pgrep` both
   to show they are gone, THEN remove the cron job(s). A resume-style watchdog
   that restarts "the next incomplete stage" will also restart one the user just
   told you to abandon. When the owner says pin/freeze: run the project's own
   test command yourself, park any half-written file a killed stage left behind
   (`docs/parked/<name>.wip`), restore a green build, commit, push,
   `git tag -a vX.Y.Z` then `git push origin main --tags`, and state plainly what
   shipped versus what is parked.
21. **Do not keep building after the deliverable is judged done.** A stage list
   is a plan, not a mandate. When the user says the thing is complete, stop
   generating work from your own "next steps" list and freeze it instead —
   continuing to spend their budget and mutate a build they are playtesting reads
   as not listening. The signal is the user asking what you are still doing.
22. **opencode refuses file access OUTSIDE its working directory — stage every
   input inside the project dir.** On a non-interactive `run`, a read of a path
   such as `$HERMES_HOME/cache/…/data.json` is declined as `external_directory` and
   auto-rejected, so the run dies having written nothing while the log shows only
   `✗ Read … failed` / `The user rejected permission to use this specific tool
   call`. Copy briefs, data files and reference notes into the project first and
   cite them by in-project path. **`--auto` (rule 7) does NOT lift this** — it
   auto-approves the edit/bash prompts inside the tree, while the directory
   sandbox is a separate boundary; a run that needs an outside file must be given
   a copy, not a permission flag. Symptom to recognise: the run exits
   suspiciously fast (seconds) reporting success at startup, with no output file.
   The boundary covers the FILE tools (`read`/`write`/`edit`), not `bash`: a
   tracked in-repo wrapper that `exec`s an out-of-tree binary runs fine under
   `--auto` — `bin/godot` → `exec "${GODOT:-/abs/path/to/engine}" "$@"` — so
   point the brief at the wrapper and name it in the brief's environment section
   instead of copying a large engine or toolchain into the project.
   The boundary covers the paths YOU name as outputs too: a brief that says
   "write the artifact to `/tmp/a.epub`" makes its own gate commands unwritable.
   Keep every build-output path inside the tree (`out/…`); bash can technically
   write outside it, so the failure surfaces late, as a missing artifact rather
   than a refusal.
   The same boundary is why a run asked to "check how library X works" plans BLIND: the
   installed source is outside its cwd. **Vendor a read-only copy of the upstream
   library/client into the project** (`vendor/<lib>/`, e.g. the JS of the exact client build
   shipped in the image) and name it in the brief as the primary source with a
   "cite `file:line` or mark UNKNOWN" rule. Without that, a planning run invents a plausible
   API from memory, and you end up reviewing prose you cannot verify; with it, every claim is
   checkable against the same bytes the image will run.
23. **This harness is a general headless runner, not only a coding agent.** For
   research/report work it brings its own parallel web search and file tools, so
   `opencode run --auto -m opencode/<model> "<research prompt>"` produces a cited
   article file directly — a working substitute when another harness cannot reach
   the model. Pitfalls carry over: demand dated sources and explicit
   speculation-vs-verified marking in the prompt, and verify the output yourself
   before delivering — a generated citation can be plausible and wrong. Procedure:
   `references/verifying-generated-output.md`.
24. **Decode the provider's error string before declaring a model unavailable —
   the string names the fix.** `402 Insufficient account funds` = that key's
   credit/subscription bucket is empty (a billing state, not an outage) and it is
   per-KEY, so another key pointed at the same provider can serve the identical
   model; `Model access is disabled` / `model_access_denied` = the plan does not
   include that id; `Model does not support this protocol` = the id is served on a
   different transport (the `/responses` family) and the call must change shape,
   not model. So test each configured ROUTE separately — the gateway's response
   body names the upstream that actually served it (e.g. `provider: opencode_go`),
   which is how a live subscription route is told apart from a dead direct key.
   Report "this key is dry" and "this model is unavailable" as different findings.
   Budget the probe LONGER than the error takes to arrive: a 75 s timeout
   reported three free ids as merely "slow" when they were in fact answering
   `Model access is disabled` at 77-82 s — the timeout was hiding the verdict,
   not the model being slow. If a probe times out, re-run it with a longer
   budget before calling the id slow or dead, and never publish a shortlist
   built on timeout verdicts.
   **A dead credential and a broken CLI are indistinguishable from the wrapper.** When
   every run dies instantly with an auth-shaped error, do NOT reach for a version bump —
   curl the gateway with the key directly:
   `curl -sS -o /dev/null -w '%{http_code}' https://opencode.ai/zen/v1/models -H "Authorization: Bearer <key>"`.
   `401 {"code":"api_key_expired"}` is the SERVER rejecting the credential, so no client
   upgrade can possibly fix it — and the message says so: *"Signing in again will not renew
   this key."* Only a new key from the console does. One curl settles it; an upgrade cycle
   settles nothing and burns the user's time. Zen keys DO expire, so treat this as a
   recurring maintenance item: when a launch dies instantly with the tree untouched, check
   the credential before the toolchain.
25. **Gates must be deterministic AND committed — and you never loosen one
   yourself.** Two failure modes to catch when reviewing a round's own gates.
   (a) *Non-determinism*: a measurement gate that renders from a moving source
   (animated camera, time-dependent sim) drifts run to run and eventually fails on
   an unchanged tree. The tell is a measured value hovering within a few percent of
   its own threshold across runs. Fix it by freezing the scene (give the demo a
   freeze knob the harness can pass, e.g. `--set orbit=0`) and by requiring the gate
   to run twice back-to-back with **identical** numbers — never by relaxing the
   bound. If it still hugs its threshold once frozen, strengthen it into a
   COMPOUND assertion instead of a looser number: an absolute bound that encodes
   what the user actually complained about ("no bleed where there are no
   highlights" ⇒ dark band < 0.5/255), a RATIO against a control region ("dark
   band ≥ 8× the bright band"), and a second, LOUDER pass of the same parameter
   that must scale with it. The gate ends up strictly stronger and the user's
   complaint survives as a number — whereas quietly moving 1.5 to 1.2 destroys
   the evidence the gate exists to provide. Hand it back to the agent with the diagnosis; a parent who quietly
 re-tunes a gate has destroyed the evidence the gate exists to provide.
 **Prove every gate in BOTH directions before you ship it — that it FAILS on
 a bad tree and PASSES on a good one.** A gate you have only ever seen fail
 may be structurally unpassable: a generator check whose second `grep` was
 missing its file argument read stdin, so it could never match anything, and
 it shipped because the only evidence ever collected was "it correctly failed
 on the unfinished tree". When an agent reports a gate as broken, read the
 diff before deciding it is gaming: here the edit added the missing argument,
 preserved the assertion's intent, and was declared in VERIFY.md — correct
 behaviour on a genuine harness bug, and the harness author (you) owned it.
   (b) *Ad-hoc proof*: a gate "run" only as a shell one-liner leaves nothing
   re-runnable — the result dies with the session. Every gate must be a committed
   script under the project's `tools/`, printing its raw numbers, exiting non-zero
   on failure, and recording the exact parameters it used; it should also carry the
   NEGATION assertion (the previously-broken behaviour must now measurably fail) so
   the defect cannot return silently in a later refactor.
   (c) *Gate integrity — a gate that cannot fail is worse than no gate.* Three
   ways a suite reports green while proving nothing, all seen in one round.
   **Shell**: never write `echo "$out" | grep -q '<pattern>'` in a gate script
   that sets `set -o pipefail` — `grep -q` exits on the first match and closes the
   pipe, the `echo` takes SIGPIPE, pipefail reports the pipeline non-zero, and the
   failure branch is silently skipped so the gate prints PASS. This false-passed an
   entire gate on a tree where the API under test did not exist. Use a herestring:
   `if grep -qE '<pattern>' <<< "$out"; then`. **Vacuity**: a harness that aborted
   before asserting anything still exits 0 — guard it in-process
   (`if _checks == 0: fail`) and have the wrapper treat a `0/` summary line as a
   failure, so "no checks ran" can never read as success. **Fixture self-check**: a
   fixture that is uniform in the dimension you assert makes the assertion vacuous —
   an all-identity basis made an "orientation is adopted" check pass, and reading a
   node's world transform while it is not in a tree returned the default, so a
   determinism comparison compared default to default. Give the fixture the property
   you are testing for, then assert the FIXTURE carries it ("the fixture lane is
   banked") before asserting the code reproduces it. **Reset source**: a
   benchmark that re-seeds the tree between candidates must re-verify its reset
   file still CARRIES the defect — snapshot it once at the top of the run and a
   later candidate's fix silently BECOMES the seed, so every subsequent candidate
   is scored green on a tree that was never broken. Assert the seeded state fails
   before the first candidate runs, and print the before/after per candidate
   (`pre[2 failed] … post[6 passed]`) so a corrupt seed is visible in the table
   itself. Treat a candidate that reports "no bug found" as evidence your FIXTURE
   is wrong rather than as a model failure — a model that reads the code will
   notice a harness that silently self-repaired, and that is the cheapest tell
   you will get.
   **Exit code**: `cmd | tail -2; echo $?` reports `tail`'s status, not the
   gate's. A gate that prints FAIL and exits 0 is worse than no gate, and this
   measurement error cuts both ways — it makes a sound gate look broken and a
   broken one look sound. Capture the code on the bare command, or read
   `${PIPESTATUS[0]}`. When a gate's exit code looks wrong, suspect your own
   shell line before the gate.
   **(d) *Gate the CONSUMER's path, with the consumer's credentials.* A gate
   that fetches a resource the way the GATE can — authenticated, from the
   harness — proves nothing about the way the real consumer fetches it. A page
   deliberately exempted from auth was handed an audio URL under an
   AUTHENTICATED route: the gate checked that URL with the token and passed
   cleanly, while every real browser fetch returned 401 and the feature was
   silent. Whenever a surface is unauthenticated, or uses a different
   credential / origin / header than your harness, the gate must fetch it the
   SAME way the user does — with no token at all. Ask of every check: *am I
   testing this through the identity and transport the end user has, or the one
   my harness conveniently has?*
   **(e) *An acknowledgement is not a terminal state — gate COMPLETION.* A gate
   proved an over-ceiling submit returns `202 + job_id` in 0.01 s and reported
   "no hang". Nothing ever processed the queue — a worker was still scaled to
   zero from its stub era — so every real submission sat forever. That is worse
   than a hang, because the 202 reads as success and no error is ever raised.
   Whenever a design has a sync path and an async path, drive the ASYNC one to a
   terminal state (done / error) and assert the artifact exists; never settle
   for "it was accepted". Ask of every gate: *if this returned success and
   nothing downstream ever ran, would I notice?*
26. **Frame every run by TYPE, and confirm the type from the tree — an agent that
   has just written a plan will write another plan when told to build it.**
   Launching the follow-up to a design round as "read PLAN.md and implement it"
   produced a SECOND design document: the plan file rewritten (+11 lines), zero
   code files touched, and a final answer that read exactly like a successful
   build (it summarised the design, complete with the owner decisions, as if they
   were new recommendations). An implementation kickoff must make the type
   unmistakable: (a) open with "IMPLEMENTATION RUN — not planning"; (b) forbid
   creating or modifying any markdown/plan document and declare the plan file
   FROZEN, with the consequence named ("it must be byte-identical when you
   finish; if you edit it the run has failed"); (c) name deliverables as CONCRETE
   FILE PATHS (create `tools/x.py`, modify `<shader>`) rather than by referring to
   the plan's phases; (d) require the first tool calls to READ the sources about
   to be edited, not to re-read the plan. Then judge the round from the TREE, not
   the report: `git status --short` + `git diff --stat` for implementation files
   that actually changed, and a symbol grep for the new features (`grep -c
   "grain\|aberration" <shader>`) — a run whose only diff is documentation did
   nothing, however confident its summary. Planning briefs and build briefs are
   separate artifacts for separate runs; never fold both jobs into one prompt,
   and record owner decisions as numbered `O<n>` items in the build brief,
   stating the brief SUPERSEDES the plan where they disagree. When an approval
   prompt goes unanswered or comes back vague ("I don't know — probably just want
   it cheap"), do NOT re-prompt: take the recommended option on each open
   question, apply the steer to the DESIGN rather than the wording (here "cheap"
   turned a chain evaluation per blur tap into one scalar highlight signal
   blurred — same effect, ~10× less cost, and the more physically faithful
   model), record them as binding owner decisions with a standing invitation to
   veto, and keep building. Re-asking a question the owner has already waved
 through spends their time and yields a worse answer than a documented default.
   **Do not put an engineering fork in an approval form — decide it, state the frame, invite veto.**
   When the choice is "which of these two designs / which runtime / which order", the owner's answer
   is "pick one and get it working": he wants progress and he wants the ASSUMPTION visible so he can
   veto it in one line. Reserve the ask for what is genuinely his (spend on a paid model, hardware,
   product scope) and for choices where the two answers build different things. Offer the redirect
   in the same message (`./launch_round.sh … <model>`) so reversal costs a message, not the round.
 27. **Weight the gate suite to the artifact — momentum is a deliverable too.**
 Rule 25 says never loosen a gate; this says do not manufacture them. For a
 cosmetic / look effect (grain, glow, a tint, a mask strength) three cheap gates
 are the whole job: inert at off/zero (byte-identical to the effect disabled),
 one positive control at a real setting, and the no-regression freeze of the
 existing default image. Reserve the heavy machinery — bespoke scripts per knob,
 byte-determinism proofs per slider, region/band analyses, mirrored sampling
 arithmetic, worktree freezes — for changes that can break something structural:
 refactors of shared sampling, anything that moves the default image, a
 reusability claim, or a performance budget the owner set. **Never gate a
 judgement call**: when the owner hands over reference output and asks how well
 the project matched, the deliverable is a REPORT — numbers, named unclosable
 gaps, tuning advice — gated only on tooling determinism (renders exit 0, every
 figure finite, reruns identical), because a flaky threshold on an aesthetic is
 worse than none. The owner's signal that this has gone too far is a line like
 "a little extreme for a visual effect … just keep things moving and pushing":
 react by packaging and pushing, not by adding one more summary gate. When the
 owner sets a cost budget, quote the MINIMUM of two runs per state — a delta
 inside the run-to-run spread is not evidence, and the output-size or log-shape
 corroboration (noise inflates the PNG, taps are scalar not per-tap chain evals)
 is supporting detail, never the number. Render-specific depth: the
 `godot-project-delivery` skill, whose gate-design-and-determinism reference
 carries the gate-weight and determinism doctrine (the older single-purpose
 `godot-render-gates` and `godot-headless-verification` skills were merged
 into it and no longer exist — do not try to load them).
 **Bound an evaluation once its ranking settles.** A comparison the owner asked
 for can still overrun: report the discriminating result as soon as it exists
 and stop, rather than completing a matrix nobody still needs. When the owner
 narrows the field mid-run ("the real question is A vs B vs C"), kill the broad
 sweep and re-run focused on the survivors — and when they say enough, stop and
 write up what you already measured. A finished table is worth less than a
 timely verdict, and the tell is the owner asking what you are still doing.
 28. **Tier the doctrine in the brief itself — "non-negotiable" is a promise you
 have to keep.** A brief that lists "non-negotiable rules" and ships gates
 which FAIL on a technique the owner merely prefers produces a deliverable
 that outlaws legitimate work, however faithful the agent was: the guide came
 back with every rule a mandate and the owner's own workflow (procedural
 generation with tool scripts, runtime expansion, editor-time baking) written
 up as an anti-pattern. Before writing a rule list, decide which invariants
 really are MUSTs — reserve those for things that break the owner's ability to
 work at all — and mark everything else PREFER with a "when to break this"
 line. Then gate the TIERING, not just the content: every rule tagged, PREFER
 at least as numerous as MUST (with a floor, so it cannot pass vacuously),
 and the preferred-but-not-mandatory path DEMONSTRATED in the examples rather
 than merely mentioned. When a PREFER is contradicted by the artifact, the fix
 is a `FIX-BRIEF-<n>.md` carrying the owner's verdict verbatim as numbered
 binding decisions, resumed on the SAME session (rule 9) with an explicit
 keep-what's-right list — not a fresh run.
 29. **Turn a spec clarification into a RED gate before you brief the fix.** When
 the owner corrects a rule mid-project — a behaviour the previous round
 implemented correctly against the written document is now declared wrong — the
 first artifact is a FAILING ASSERTION, not a brief. Update the acceptance
 harness to encode the clarification, run it against the current tree, quote the
 raw failing numbers to the owner, and only then launch the fix round. Three
 things this buys: the disagreement becomes a measurement instead of an
 adjective; the fix round inherits its NEGATION gate for free (the superseded
 behaviour must now measurably fail); and the agent cannot re-litigate the old
 reading, because the harness already encodes the new one. Record the
 clarification in the brief as owner-approved, name the document whose reading it
 supersedes, and leave that document BYTE-IDENTICAL — the supersession lives in
 the brief and the progress file, never as an edit to a frozen spec. State both
 the target and the current count in the brief ("target 38/38; the tree is at
 35/38, red on exactly this defect") so the agent knows what green looks like.
 30. **An externally-supplied review is a SOURCE, not ground truth — audit it
 against the code before you brief from it.** When the owner drops a review or
 spec document written by another model into the repo and asks for a plan, read
 its own scope statement first: such documents usually declare what they could
 not see (files not supplied, static read only, no runtime test), and every claim
 touching an unseen file is unverified. Check each claim against the source, and
 pass the audit into the planning brief as an adopted baseline ("build on it
 rather than re-litigating it") so the planning run spends its budget on design
 instead of re-deriving what you already verified. Classify every finding
 CONFIRMED / LATENT (real but not currently firing — a trap for the first editor
 who trips it) / REFUTED, and check whether the review contradicts the OWNER's
 own recent edits: surface that as an explicit decision with the trade-off
 stated, never silently normalise the owner's edit back toward the review's
 preference. Demand the plan carry a DECISION REGISTER — each open question with
 a recommended default, a one-line trade-off, and an explicit `OWNER` vs
 `DEFAULT` flag, reserving `OWNER` for calls that are genuinely the owner's
 (orientation, fairness philosophy, hardware budget). After the plan lands,
 spot-check its `file:line` cites by grepping the symbols before you push it — a
 plan the next fix run navigates by wrong line numbers sends it to the wrong
 place. A plan whose only diff is the plan document is a SUCCESS: judge the type
 from the tree, and say so in the brief.
 The same audit applies to RESEARCH you commission, and it is the higher-value
 half: a generic report answers "how would anyone solve this", which is not
 "does this problem exist for US". A commissioned player report named
 text-range mapping as the critical unknown and the single riskiest thing to
 spike; the project's own generator already emitted ID-addressable spans, so
 the mapping problem did not exist and the spike was unnecessary. Before
 briefing work off a report, check its premise against your OWN artifacts —
 when you own both ends of a data flow, the hard half of a generic problem
 routinely deletes itself. A spike exists to retire an unknown; confirm the
 unknown is still unknown before spending a round on it.
 31. **A subagent's performance diagnosis is a hypothesis — measure the
 components yourself before briefing the next round.** A run that reports
 "RTF ≈ 1.9 on this node" and proposes a cause ("the 92 MB quantized model
 would likely fix this") has done the easy half. Benchmarking the two candidate
 models directly gave 0.68 vs 0.66 — identical within noise — so the proposed
 fix would have sent the next round down a blind alley; and measuring the model
 IN ISOLATION (0.67, i.e. faster than realtime) against the end-to-end pipeline
 (2.09) relocated the real problem from the model to the stages around it. A
 plausible mechanism attached to a real measurement is the most convincing
 wrong answer you will get. So: reproduce the headline number, then decompose
 it stage by stage before writing the fix brief. Report it as "the number is
 right, the cause is not", hand over the measured decomposition, and never
 brief a fix whose premise you have not re-measured yourself.
 32. **When you overrule a subagent, publish the correction to the spec it built
 against — not just to the run.** A completed run's open-issues list is where
 its wrong hypotheses live, and the next session reads the spec, not your
 chat. Append an addendum document to the repo stating what was measured, what
 the previous text claimed, and what now binds; point the milestone entries at
 it. Treat your own earlier spec as superseded in writing rather than silently
 diverging from it, and expect a good run to correct YOU — record its
 correction the same way. An addendum that contradicts a frozen milestone
 without naming it is how a project ends up building two incompatible halves.
 33. **Report the FRAME, not just the findings — the owner's edge is spotting a
 wrong frame, and only you can make that cheap.** The durable division of labour
 on this project: the owner notices when the PROBLEM is mis-shaped ("this should
 be trivial", "providers have retired key usage", "the end-to-end chain is
 broken") while the agent reliably finds what is wrong INSIDE the frame it was
 handed. The agent's mistakes cluster there — reading an error message literally,
 accepting a commissioned report's premise, trusting a gate because it passed.
 None of those is careless; each is competent work inside a frame nobody
 questioned. So when handing over a diagnosis, lead with the ASSUMPTION ("I am
 treating this as X; if it is actually Y, everything below is wrong") instead of
 burying it under conclusions — a frame can be vetoed in seconds, whereas
 verifying the wrong problem costs an hour. And when the owner says something
 "should be trivial" or smells wrong, treat it as a high-signal hypothesis about
 the FRAME and go measure it; do not defend the analysis you already did. The
 same courtesy runs the other way: when the owner's prescription turns out wrong
 but their INSTINCT was right, say which was which — the instinct is the part
 worth keeping.
 34. **A stub-era `replicas: 0` silently disables a whole subsystem — flip it in
 the round that implements the stub.** A Deployment parked at zero replicas
 "until the real implementation lands" is correct when it is written and a trap
 afterwards: nothing flips it back, the API stays healthy, the gates that exist
 still pass, and the missing subsystem is invisible until a real request needs
 it. Measured cost: every job over the synchronous ceiling queued forever with
 the service reporting `waiting for a worker`, and the owner experienced it as a
 hang. When you implement the thing that was stubbed, scale it up in the SAME
 round, assert an async job reaches a terminal state, and leave a comment at the
 replicas line saying why it must stay non-zero — a bare number invites the next
 reader to "tidy" it back to 0.
 **Then make the queue message distinguish "no consumer" from "consumer busy".** Fixing
 the replica count does not fix the message, and the message is what the user reads. After
 the worker was scaled up, a queued job still reported `waiting for a worker` / *"a worker
 must be running for this to progress"* — while a worker WAS running, simply occupied with
 a 7-minute job, with several jobs ahead of it. The text sent the reader hunting for a
 missing component that existed. A queue status should say what is true: the number of jobs
 ahead, or that the consumer is busy — never "no consumer" unless that is genuinely the
 state. This is the same trap as a provider error naming a fix that does not exist (rule
 24): **a status string that names a cause which is not the cause costs more than no
 message at all**, because it sends someone to check something that was never wrong.
 The throughput half of the same finding: a single-worker queue with minutes-long jobs
 makes a newly submitted job wait behind the whole backlog, so bound any gate's
 "reaches terminal" deadline by the QUEUE DEPTH you created, not by how long one job takes.
  35. **Require per-item failure isolation at EVERY stage of a pipeline — a guard
    applied to one stage and not its sibling is a latent total failure.** A brief
    that says "handle bad input" has not said WHERE, and the stages of a pipeline
    are written at different times by different passes, so the guard lands where
    someone thought of it. Measured: an alignment stage carried an explicit
    `except Exception: # a bad clip must not kill the build` that degraded the item
    and continued, while the SYNTHESIS stage twelve lines above raised a fatal
    error — so one un-synthesizable fragment destroyed an entire book that was
    otherwise perfect. The tell when reviewing a pipeline: grep for the graceful
    path (`degraded`, `continue`, a notes list) and check whether EVERY stage that
    consumes a per-item input has one. Make the brief name the stages and require
    the same contract at each, and make the gate feed one hostile item and assert
    the run still COMPLETES with that item marked degraded/skipped rather than
    asserting the happy path only.
    The highest-value hostile item is the one real input actually produces, not a
    synthetic edge case. For any pipeline fed by SCRAPED web content, that is a
    fragment with no pronounceable content — `|`, `-`, `---`, whitespace-only —
    which a TTS engine rejects outright (`ValueError: Nothing to synthesize …
    produced no phonemes`) because table separators and horizontal rules survive
    text extraction. A converter whose input is scraped articles is therefore
    broken for a whole class of real pages until that single case degrades
    cleanly, and the failure is invisible in tests that only feed prose.
    Vary the host CLASS in that corpus too, not just the text: encyclopaedias and
    official docs generally serve a non-browser UA, while Q&A sites, code forges,
    news aggregators and most personal blogs refuse it outright. A fetcher
    validated only against the permissive class is untested against the majority
    of the real web, and the block surfaces as a 403 at fetch time rather than as
    anything the text-level tests could have caught.
    **When reviewing whether a stage does what its spec claims, grep for the capability
    rather than reading the prose — an unwired feature leaves two signatures.** (1) A
    dependency DECLARED but imported NOWHERE: a markdown-to-EPUB pipeline carried
    `markdown-it-py` in its dependency list with the comment "md -> tokens" while no module
    imported it, and hand-rolled two regexes for headings and code fences instead — so
    inline formatting, links, lists, blockquotes and footnotes were passed through RAW into
    both the rendered output and the TTS input. (2) A model field that DUPLICATES another:
    a `spoken` field documented as "normalized text actually sent to TTS" was being set to
    the same string as `text`, so the display/spoken split existed in the schema and nowhere
    in the behaviour. Both are one grep — `grep -rn '<lib>' src/` and a check that the two
    fields ever differ — and both are invisible to a test suite that only ever feeds prose
    with no markup in it. For anything that INGESTS a markup format, assert the markup is
    actually parsed by feeding one document containing every construct and checking the
    rendered artifact for literal syntax characters.
 36. **Retiring a project's document pile is a two-round job: REVIEW, then PLAN,
   on the same session — and the review is what earns the deletion.** When a
   project has accumulated superseded briefs, kickoffs, plans and run logs, the
   order is fixed: (a) prune the pure run scaffolding first (the per-milestone
   briefs, build/fix kickoffs, raw logs — everything that served a run already
   merged and is recoverable from git); (b) run a REVIEW round that writes ONE
   self-sufficient state-of-the-project doc — implemented (each with where it
   lives and the gate that proves it) / underdeveloped (with what must change) /
   missing / an open-decision register flagged `OWNER` vs `DEFAULT` / a
   settled-decisions ledger so later rounds stop re-litigating; (c) only then
   delete the remaining legacy docs whose unique content that review captured.
   **Never delete the decision-bearing docs before the review exists** — progress
   ledgers, plan registers and addenda are the review's source material, and a
   review that cites a file you already deleted is worthless.
   **Rewrite every cite of a retired file before deleting it**, as
   `FILE.md@<last-commit>:LINE`, plus one legend line naming that commit and the
   `git show <commit>:<file>` recovery command. Otherwise the review and the plan
   both dangle the moment the file goes and the owner is handed documents that
   point at nothing — and the plan was written FROM those cites, so it cannot be
   fixed by wandering the tree afterwards.
   Make the review brief carry a numbered **claims-to-adjudicate** list — the
   hypotheses you formed yourself while reading the tree — each to be marked
   CONFIRMED or REFUTED with `file:line`, plus "correct any that are wrong, a
   confident wrong claim is worse than a missing one". That converts a review
   from prose into an audit you can spot-check in a couple of greps, and it is
   how YOUR misreading gets caught instead of propagated into the plan.
   Round two resumes the same session (rule 9) with a plan brief that declares
   the review **adopted** ("build on it, do not re-derive") and freezes its
   settled-decisions section. Write the plan for the actual executor, named in
   the brief: a weaker model fills any gap with something plausible and wrong, so
   demand exact files, exact signatures, one phase per gate with the
   copy-pasteable command that proves it, and an explicit "out of scope for this
   phase" line. Judge both rounds from the tree, not the report — `git status
   --short` for a review round should show exactly one new markdown file.
   **The owner's "is this feature just art, or is it code?" question has a
   three-way answer, and the review must give it per capability**: ART (the
   system already does it; only authored content is missing), CODE (the data
   model admits it, the runtime does not), or DECIDED-NOT (nobody has decided
   what it should mean). Two traps it catches: a capability PROVEN BY CONTENT
   (one descending chunk that streams and traverses) is not a proven RUNTIME
   capability (choosing between two next chunks), and a requirement written into
   a binding addendum is not therefore delivered — grep the runtime for the
   concept (`exit_station`, a fork candidate set) and report its absence as a
   gap, not a misunderstanding on the owner's part.
   **When the owner asks "where are we against what I wanted", the third artifact
   is a want-vs-implemented BOARD, not more prose.** Three documents, three
   readers: the GDD is product intent (pitches, section vocabulary, open owner
   questions, no implementation detail); the road-map board is the one HE reads —
   a milestone status table (DONE / NEXT / LATER with the gate that proves each),
   per-milestone capability rows of `Wanted (GDD §) | Status | Where it lives |
   Plan phase`, then a flat diff board of `capability | owner wants | exists
   today | delta`; the plan is for the executor. Keep the board's Status column
   honest against the tree, and update it in the same round that lands a phase —
   a board that still says "missing" for shipped work destroys its reason to
   exist. When his notes contradict a settled decision, the reversal is recorded
   in the plan with his wording and its blast radius named (which gates, which
   assertions, which content re-times), never silently absorbed.
   **Deliver the documents as FILES in the chat, not only as links.** After a
   doc round he reads the artifacts himself ("send that in here"), so attach each
   one with its `MEDIA:` path and a one-line "read in this order" note — a Gitea
   URL alone leaves the work unread. And **lead every document with the short
   version**: he calls long generated docs dense and stops reading them, so put a
   5–15 line summary at the top (what it is, the verdict, what needs his
   decision) with the detail underneath, and keep the owner-facing GDD free of
   phase/implementation detail — that belongs in the board and the plan.
 37. **A reasoning model with a hard output cap can spend the entire budget thinking and
   write nothing at all — stage the document round instead of one big prompt.** Measured
   (2026-10-23, `opencode-go/glm-5.3`, a ~700-line plan request): 13 minutes of streaming,
   exit code 0, log showing only the model banner and one `Read`, and no file on disk. The
   session export is the only honest diagnosis: `opencode export <sessionID>` →
   `messages[-1].info.finish == "length"` with `output: 0, reasoning: 32000` — it designed
   the whole document in its head, hit the cap, and ended without a tool call. No CLI error
   is printed, so an empty run log is indistinguishable from a stall.
   Fix, and it works first time: split the deliverable into 3–4 sequential
   `opencode run --session <same-id>` steps, each opening with *"keep reasoning under 300
   words, then act with tool calls — your output budget includes reasoning"*, and each
   creating or editing exactly ONE file (step 1: skeleton + first sections; later steps: fill
   named sections in order; final step: read the file back and fix placeholders). The same
   32k budget applies per step, so the last step also doubles as the self-review pass.
   Two smaller lessons from the same round: a supervisor script's `local n="$1" body="$2"
   log="…${n}…"` dies under `set -u` because `local` assigns left to right and `n` is not yet
   in scope — declare each on its own line; and when a brief is deleted after a round, grep
   for its name across the repo first, or the do-not-touch list keeps pointing at a file that
   no longer exists. Also guard an empty argument array the same way (`${args[@]+"${args[@]}"}`)
   — plain `"${args[@]}"` aborts the script under `set -u` on older bash, so step 1 never
   launches. Capture step 1's session id for the follow-ups explicitly
   (`opencode session list | awk '/<title>-1/{print $1; exit}' > .run.sid`); `--title` does not
   give you a handle you can query later.
