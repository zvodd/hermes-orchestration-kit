# Acceptance gates for a DEPLOYED NETWORK SERVICE

Distinct from gating a build artifact. The interesting failures here are **wiring**
failures — auth that is not actually enforced, a job that never reaches the worker, an
artifact URL that 404s, a refusal path that only covers the first URL. None of those are
visible by importing the code, so the gate must drive the RUNNING service over its real
transport (HTTP, SSE, MCP Streamable HTTP) and assert on what comes back.

Load this when writing or reviewing a gate for a server/API/service deliverable.

## Prove it in BOTH directions before the launch

A gate you have only ever seen FAIL may be structurally unpassable, and one you have only
ever seen PASS is measuring nothing. Get both answers cheaply:

1. Write a throwaway **stub server** outside the project tree that implements the contract
   minimally but honestly — bearer auth, real bytes at the download route, a forced-async
   branch, the refusal cases.
2. Run the gate against the stub: it must reach **PASS with exit 0**.
3. Run the gate against the real, un-implemented service: it must reach **FAIL with exit 1**.

Only then is it a contract. Hand it to the implementing agent with both transcripts quoted.

**For a REGRESSION fix the cheap proof is to revert only the artifact under test — and
`git stash` is the WRONG tool for it.** Stashing reverts the GATE along with the source, so
you run the OLD gate against the OLD code, it passes, and you conclude the new checks are
vacuous while having tested nothing. Measured exactly that way: a stash-based revert
"passed" on the broken tree, and the false conclusion drawn was that the new assertions were
worthless — the opposite of the truth, and it very nearly shipped as a finding.

Revert the SOURCE only and keep the new gate in place:

```
cp tools/gate_x.py /tmp/gate_x.new.py       # park a copy of the NEW gate
cp tools/gate_x.py /tmp/gate_x.bak
git checkout -- src/<file under test>       # revert ONLY the artifact under test
test -f tools/gate_x.py && python tools/gate_x.py    # new gate vs old source: must FAIL
# restore the source, then confirm the SAME script PASSES
```

A gate is proven only when one unmodified script returns opposite verdicts on the two trees.
Corollary for any destructive revert: **never chain a fallback onto a recovery command.**
`git stash pop || git checkout -- .` wipes the working tree when the pop finds nothing
(already popped, or an empty stash) — which is how a completed fix was destroyed minutes
after it was verified. If work is lost that way, do not redo it blind: a popped stash's
objects usually survive as unreachable blobs, and
`git fsck --unreachable --no-reflogs | awk '$2=="blob"{print $3}'` then
`git cat-file -p <sha>` finds the content again — search for a distinctive string from the
lost file rather than re-running the round.

## Auth: always assert a POSITIVE path

The sharpest trap in this class. "POST without a token → 401" and "POST with a WRONG
token → 401" BOTH pass when the service rejects *everything* — including the correct
credential. The suite then reports auth as green while nothing works, and the real
failure surfaces several calls later as an opaque protocol error, which reads as an
implementation bug and sends you debugging the wrong layer.

So pair every negative auth check with a positive one: **with the CORRECT credential →
success**. That is what makes "auth is enforced" distinguishable from "everything is
rejected". Corollary: when you are the one supplying the credential, get it from the
running process rather than assuming (`tr '\0' '\n' < /proc/<pid>/environ | grep TOKEN`,
`kubectl get secret … -o jsonpath=… | base64 -d`).

## Widening an exemption: gate the boundary in BOTH directions

The inverse trap, and the one a feature round creates. A milestone that legitimately needs
a route to answer without a credential — a public converter UI, a webhook, a health probe —
typically does it by extending an exemption list (`EXEMPT_EXACT = {"/healthz", "/"}` +
`/ui/convert`). That list is the thing that silently grows, and an exemption added for a
page that spends no compute is one careless edit away from exposing the endpoint that
spends the user's credits.

So when the round touches auth at all, the gate must assert the whole boundary, not just
the new route:

- the new route answers **without** a token (the feature works);
- every previously-protected route **still returns 401** without one — including with a
  WRONG token, so "rejects everything" cannot pass as "protects the right things".

Name this in the brief as an explicit NEGATION check and say why ("the UI exemption must
not have leaked"), so the implementing agent knows the boundary is under test and cannot
quietly widen it to make its own feature work. Verify the exempted paths are the ones you
intended by reading the list, not by inferring from the passing tests — a test suite
written by the same round will happily encode the widened boundary as correct.

### Where the capability GOES when a browser element fetches it

The design question the exemption discussion forces, and the one that decides whether a
media route works at all. **An element-driven fetch cannot carry a header.** `<audio src>`,
`<img src>`, `<video>`, `<script>`, a CSS `url()` — none of them can send
`Authorization: Bearer …`, so a resource the browser loads natively must carry its
capability in the PATH. That is not a preference; it is the only transport available.

This is why the common shape is `/dl/<unguessable-token>/<file>` — the path segment IS the
credential, and the browser can use it with no JS at all. The alternative, fetching with
`fetch()` and feeding the element a `blob:` URL, buys header support at a real cost: the
whole file must download before playback starts (no progressive play), it lives in memory
on top of the decoded media, and it leaks unless every `URL.revokeObjectURL` is called on
the way out. For a small file it is fine; for a large one it is worse than streaming.

Three traps to check before briefing either shape:

- **Do not gate a per-item resource with a GLOBAL credential.** If the service has one
  shared token, "pass the token to the player" means handing every reader the master key —
  the same secret that unlocks the admin/expensive routes and every other item. Trading
  "this one item is readable by whoever holds its unguessable id" for "every reader holds
the key to everything" is a REGRESSION, and it is the trap that looks like hardening.
- **Protecting the asset while the page that links it is open is theatre.** If the HTML is
  exempt, anyone with the id has the page, and the page knows the id. Gating the media but
  not the page it hangs off accomplishes nothing; decide the exposure once, at the page.
- **Path-capability and header-auth are equivalent in strength when the path segment is
  unguessable** — both are capability URLs. Choose on transport, not on a security feeling.
  Reach for header + blob only when the credential must be individually revocable or must
  stay out of URLs (they are logged, bookmarked, and sent as referrers).

So when the user proposes a fetch strategy, answer the axis that actually decides it —
*is the capability in the path or in a header?* — rather than arguing URL vs blob.

### A frozen progress bar during the longest stage reads as a hang

Related, and it burns user trust faster than a real hang because the user cannot tell the
difference. A pipeline whose slowest phase reports no progress (measured: ~0.7 s of the
whole build reported, ~238 s inside one alignment stage that called `report()` zero times)
leaves the bar pinned at 50% for minutes on a job that is working perfectly. The user
reports it as hung and is correct to — from outside, it is indistinguishable.

When a milestone adds a progress surface, require that **the longest stage reports**, even
crudely (once per item it already loops over). Pair it with the completion gate above: a
queue that never drains and a bar that never moves are the same defect seen from two ends.


## Gate a BATCH against a poisoned item

A pipeline that processes N items (chapters, rows, files, messages) must be gated with an
input that breaks exactly ONE of them. Otherwise the suite only ever proves the happy path,
and the first real-world input that contains one bad unit destroys the whole run.

Measured: a document pipeline split text into sentences and synthesized each one, and a
single sentence consisting of a bare `|` (a table separator from a scraped page) raised
`ValueError: produced no phonemes` — which propagated as a build error and killed the
ENTIRE book. Every scraped article with a table was therefore unconvertible, and the job's
only symptom was a terminal failure naming one obscure sentence id.

The diagnostic that finds this class fast: **when one item's failure aborts the batch, and
a SIBLING stage in the same function already degrades gracefully, you are looking at an
inconsistency rather than a design choice.** Here the aligner path twelve lines below
carried the comment *"a bad clip must not kill the build"* and marked the item degraded and
continued, while the synthesis path re-raised. Same contract, one place.

So write the gate to feed the pipeline an item that cannot succeed — empty, punctuation-only,
a 404 reference, a malformed row — and require that the run COMPLETES with the bad item
recorded as a note or a degraded marker. Assert both halves: the batch finished, AND the
bad item is visible in the output. A pipeline that silently drops bad items is a different
bug from one that dies on them; only the second is obvious, and the first corrupts output
quietly. Pair it with a rule in the brief that a per-item failure degrades rather than
aborts, unless the brief says otherwise on purpose.

## Isolate every section

Wrap each block — auth boundary, tool calls, downloads, refusals — in its own
`try/except` that records a FAIL and CONTINUES. One unhandled exception otherwise aborts
all remaining checks and the summary under-reports the real state, which is exactly when
you need the information most.

## Assert the bytes, not the status

A `200` with a plausible byte count survives a stale image tag, a wrong volume mount and a
cache. Check the payload itself — magic number (`PK` for a zip/EPUB), or a hash compared
against the artifact's own recorded digest. "It returned 200" is not evidence the right
bytes came back.

## Make the service's own URLs safe to consume

- **Resolve returned URLs against the base.** Artifact/download URLs routinely come back as
  bare paths (`/dl/<token>/<file>` — the natural shape for a same-origin download route).
  `urlopen` on a relative path raises `unknown url type`, and unhandled that aborts the
  whole gate. Accept absolute and relative; join the latter onto the base URL.
- **Tamper a secret to prove it is secret.** Replace the token inside a download URL with
  same-length garbage and require 403/404. A route that serves any token is "unguessable"
  only in the author's imagination.
- **Fetch every URL the service ADVERTISES, with the method a real client would use.** A
  response body that hands back a link (`watch_url`, `poll_with`, `download_url`, a
  `Link:` header) is making a PROMISE, and nothing in the codebase enforces it. Measured: a
  job-following flow advertised `/ui/convert?stream=1&job_id=…`, the page's own JS fetched
  it with `fetch(url)` — which defaults to **GET** — and the route was registered
  `methods=["POST"]`, so every attempt 404'd. The service was correct on both sides and the
  feature was silently dead; the page printed "watching job …" and gave up.
  So for each advertised URL: read how the CONSUMER calls it (the `fetch`/client call site,
  not the route table), then call it that way and assert a real response. Two half-checks
  both pass while the pair is broken — a unit test that exercised the handler in-process,
  and a gate that asserted the `202` was returned — which is exactly why this needs its own
  assertion. **A route's `methods=[…]` list and the call sites that use it are two files
  that never get diffed together.**

### Fetch it with the CREDENTIALS a real client would use

The same trap on a different axis, and it hides even better because every check passes.
A gate is usually written by the person holding the service token, so it sends that token
on every request — including requests the real consumer makes from a context that has no
token at all. Measured: the gate asserted the player's audio URL returned `200 audio/mpeg`
and it did, because the gate authenticated; the page was deliberately EXEMPT so the browser
had no credential to send, and every real load was a `401`. The feature was dead while the
gate was green.

So for each resource a page or element loads, ask **what credential does the CONSUMER
have?** — not what the gate has. A browser `<audio>`/`<img>`/`<script>` sends nothing; a
fetch from an exempt page sends nothing; a webhook caller sends whatever the third party
configured. Assert those fetches **with no Authorization header at all**, and keep any
token-authenticated check as a SEPARATE assertion rather than the only one. Where a route
was deliberately opened for anonymous use, "reachable with no credential" IS the contract.

Corollary: an auth assertion is only meaningful when its credential matches the caller's
real context. "Returns 200 with the right token" says nothing about whether the intended
user can reach it — the two are different claims and both need their own check.

### When a round deliberately changes a contract, update the assertions about the OLD one

A fix round that moves something on purpose — a route, an address, a status code, a field
name — leaves every gate assertion about the previous contract behind, and those now assert
the opposite of the brief. Measured: a milestone moved a resource off an authenticated path
onto an exempt one for a documented reason, and the gate still required the OLD path, so it
failed on a correct implementation and would have passed on the bug it existed to catch.

The failure reads like a real defect, which is what makes it expensive: you investigate the
service. Check the gate first when a check fails immediately after an intentional change.
Then fix the assertion to encode the NEW contract — this is not loosening a gate, it is
correcting one that is now pointing the wrong way — and re-prove both directions, including
that it still FAILS when the new contract is violated. Say in the brief that assertions
naming a changed interface must be updated in the same round.

### Verify the fixture actually carries the defect before you score against it

A harness that resets a tree between runs is only as good as its reset source. If that file
was captured AFTER a passing run, every candidate starts from a green tree and the whole
batch scores as solved — a completely false result that looks like strong evidence.
Measured: a reset copy of the buggy file had already been fixed, so four models all
"passed" a bug-fix task none of them had to perform.

Before trusting a comparative run: assert the seeded fixture FAILS the suite and that the
intended fix PASSES it — both directions, every time, as a precondition of the run rather
than a one-off check at authoring time. The tell that saved this one was a model reporting
"no bug found" — **when several candidates score identically perfect, suspect the fixture
before believing the models.** An honest agent reading a clean tree says so; that report is
the signal to check the reset source, not a model failure to explain away.

**A fixture that lacks the construct which TRIGGERS the defect is the same failure one level
down, and it is harder to notice because every check is real.** Measured: a gate asserted
that every generated chapter parsed as XML and passed 29/29 — while the generator was
emitting malformed markup — because its fixture contained no inline emphasis, and the bug
fires only when emphasis ends immediately before punctuation. The assertion was sound; the
input could never reach it. So when a gate guards a property of GENERATED output, the
fixture must contain each construct that can perturb the structure being asserted, and you
prove coverage by running the gate against the BROKEN generator rather than by reading the
check and agreeing with it.

The mechanism generalises well beyond markup: **when two independent range systems emit tags
or annotations over the same text, they interleave the moment one system's boundary lands
strictly inside another's.** Here three did — per-sentence spans, per-word spans, and inline
emphasis from a Markdown parse — each internally correct, the composition not. No unit test
of any one system can see it. So assert nesting as a PROPERTY of the whole document, and
remember that browsers recover from malformed markup silently: a rendering check cannot
detect this, and the file only fails in strict consumers (validators, e-readers, XHTML
parsers). That asymmetry is the whole danger — the browser shows a clean page while the
artifact is invalid.

## Refusals are the security gate — drive them over the real transport

For an SSRF guard, loop through the classes rather than one: loopback, link-local /
cloud-metadata (`169.254.169.254`), RFC1918, IPv6 loopback, and a non-http scheme. Accept
EITHER a structured refusal payload OR a raised tool error as a refusal, and print which
one you saw — the two mean different things about how the guard is wired.

## Verify the installed SDK's API surface; never code from the docs

The client library's real shape is usually not what the README shows, and a wrong guess
costs a full round. Two minutes of introspection beats it:

```python
import inspect, mcp.client.streamable_http as m
print([n for n in dir(m) if not n.startswith('_')])
print(inspect.signature(m.streamable_http_client))
```

Worked example: the MCP Python client's transport is `streamable_http_client` (NOT
`streamablehttp_client`); it yields a tuple-like `TransportStreams` rather than a 3-tuple;
and auth headers go on an `httpx` client built by `create_mcp_http_client(headers=…)` —
there is no `headers=` kwarg on the transport. Accept both tuple and attribute forms of
the yielded streams so an SDK bump does not silently break the gate.

## When the implementing agent cannot reach the target, split the suite

A service may only be runnable where the agent has no credentials — a container, a pod, a
deployment it must not be given access to. Do not solve that by handing over the kubeconfig
(or any credential reaching the user's infrastructure); solve it by splitting the suite by
WHERE IT CAN RUN, and say which half is the definition of done:

- **`gate_offline`** — imports, fixture-driven parsing, framing, error mapping, a clean-env
  boot. No network, no target. This is what the agent runs and iterates against, and it must
  be RED on the un-built tree (naming the missing symbols), so it cannot pass vacuously.
- **`gate_live`** — the real transport against the running service, run by the PARENT inside
  the target. The agent's green offline run is not evidence for this half; the parent runs it
  and the numbers in the report come from that run.
- **a third suite for tooling that lives outside the target** — when the end-to-end consumer
  is a CLI on the host (a coding agent, a client binary), it cannot run inside the container.
  Give it its own script that port-forwards the service out and drives the real CLI. Marking
  it SKIP in the in-container gate is fine and honest; letting the container gate's green
  stand in for it is not.

Two consequences worth writing into the brief: the agent must be told it cannot reach the
target (otherwise it hunts for a kubeconfig and either fails or finds one), and every path the
agent must produce — `bootstrap.sh`, `deploy.sh` — has to be written to be run blind and
idempotent, then exercised by the parent on a genuinely fresh instance. **A fresh-instance run
is the only proof of the "disposable" claim**: create a throwaway pod from the same image, run
only the repo's own bring-up, and gate it. That run also produces the honest spin-up time to
quote.

### `su`/`exec` in a gate does not inherit the shell profile

A live gate driven through `su <user> -c …` or `kubectl exec … -- bash -c …` starts a
non-login shell, so a toolchain installed into a profile (`~/.nix-profile/bin`, a version
manager, a pyenv shim) is NOT on PATH. Inline interpreter one-liners inside the gate then fail
with `node: command not found` / `python3: command not found`, the assertion records a
failure, and it reads as a product bug in exactly the checks that decode the service's output.
Measured: three gates "failed" on a working tree for this reason alone.

So the gate exports its own toolchain PATH at the top, with a comment saying why, and a gate
that needs an interpreter should say out loud which one and where it came from. When several
checks fail at once with a tool-shaped error, read the gate's environment before the service.

## The gate is a contract — the implementing agent must not edit it

Say so explicitly in the brief, and verify it: `git diff --stat <base>..HEAD -- tools/`
returning empty means untouched. If the agent DID edit a gate, read the diff before
judging — repairing a genuine bug in your harness is correct behaviour, and the harness
bug is yours to own. Reproduce its both-directions claim yourself rather than accepting it.

## Separate TRANSPORT failure from FUNCTIONAL failure — retry only the former

A gate driving a service through a shared front door inherits that door's flakiness, and a
verdict about the APPLICATION must not be hostage to it. Classify every failure first:

- **transport** — status `0` (connection refused / DNS / TLS) or a `502` whose body is the
  proxy's own error page (e.g. `talos-edge: cannot reach …`). The request never reached a
  healthy backend.
- **functional** — any real response: 401, 404, a refusal payload, wrong bytes, a missing tool.

Retry transport failures a bounded number of times (3 is plenty). **Retrying cannot mask a
functional defect**, because a functional defect fails on every attempt while an
intermittent drop does not — that asymmetry is what makes the retry safe, and it belongs in
the code as a comment so a later reader does not mistake it for tolerance-widening.

Two conditions on it:

- **Print every retry.** A gate that silently absorbs drops hides a real infrastructure
  fault. The retry log is what turns "the front door is flaky" into a reportable finding
  instead of an invisible tax — emit the retries as their own section naming URL and status.
- **Retry the SESSION, not just the request, for stateful protocols.** An MCP handshake or
  SSE stream is a sequence, and the SDK client has no retry of its own, so one drop mid-session
  aborts everything. Wrap the session attempt and roll back that attempt's check bookkeeping
  before retrying, so a retried attempt is not double-counted in the summary.

Keep the transport retry out of the assert logic: never let it convert a functional failure
into a pass, and never widen a threshold because the path is flaky. If the retries are
frequent, the finding is about the infrastructure, not the application.

## Clean up your probe debris before handing the service over

A gate or a URL sweep drives the REAL service, and every submission it makes is real work
landing in a real queue. Against a single-worker consumer that is not free: a sweep of ten
candidate URLs left nine jobs queued ahead of the owner's own submissions, so their test
sat behind yours and looked slow or stuck for reasons that had nothing to do with the code.

So: use the smallest input that exercises the path (a one-line document, not a 70 K-char
article), cancel what you created when you are done — `cancel_job` exists for exactly this
— and if you cannot, SAY SO when you hand over ("the queue has N of my test jobs in it").
Debris you leave in a shared resource is indistinguishable from a defect to the person who
finds it.

## Run the same script at every hop

For a deployed service, the identical gate should be run locally, against the NodePort
directly, and against the public URL. The three answers are different evidence: local
proves the code, direct proves the pod and Service, and the public URL proves the front
door. When they disagree, you have localised the fault to a layer instead of arguing about
it. The hop-isolation and cross-service control-test technique is in the
`talos-cluster-ops` skill, `references/service-exposure-and-edge.md`.
