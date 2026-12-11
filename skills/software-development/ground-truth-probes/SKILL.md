---
name: ground-truth-probes
description: "Use when a design hinges on a measured quality claim."
version: 1.0.0
author: Hermes Agent
license: MIT
platforms: [linux, macos, windows]
metadata:
  hermes:
    tags: [measurement, spike, feasibility, evaluation, ocr, vision, pipeline, design]
    related_skills: [spike, plan, systematic-debugging]
---

# Ground-Truth Probes

Use when a design decision depends on an **empirical quality claim** rather
than a boolean: how faithfully a reader transcribes, how much an extractor
actually finds, which of two candidates is better, or whether a stage works at
all on a given content class.

The trigger is usually the user saying some version of *"I'm not sure about
this stage"* or *"I don't really know what to do about X"* — often about
whether a model can be relied on to follow a protocol at all. That uncertainty
is answerable in one probe. Do not answer it with prose, do not leave it open
in a design doc, and do not build the stage first and discover the answer later.

Distinct from a plain spike: a spike asks *"is this possible?"*, a measurement
probe asks *"how good is this, versus that?"* and its output is a score against
known truth.

## Procedure

### 1. Turn the doubt into one measurable property

Not "is the OCR stage any good" but "does the reader preserve **indentation**",
because that is the property whose loss would break the downstream design.
Pick the metric that can actually fail — character totals can be nearly
identical while the structure is entirely gone.

### 2. Synthesize the fixture and keep the ground truth

Render the hardest realistic input yourself, with the expected output retained.
Put the hard cases in deliberately instead of hoping they show up:

- the chrome/noise the real content has (toolbars, status bars, ticking
  counters, blinking cursors)
- the structural detail the design depends on (real indentation, field order)
- planted ambiguities (`l/I/1`, `O/0`, `rn/m`) so fidelity is testable

A fixture you generated is one you can score against exactly. For temporal
pipelines, render a frame sequence, encode it, and keep the per-frame truth.

When the question is about **real-world messy input** (scraped pages, user
documents, third-party exports), save the actual input to disk as a fixture
before you start rather than synthesizing an imitation. One real sample you can
re-run beats a synthetic one that omits the exact junk you are investigating,
and it keeps the probe repeatable after the source changes or goes offline.

### 3. Run every candidate through ONE harness

Same normalization, same inputs, same scoring code for each candidate. **If the
user named a specific candidate, that candidate is in the harness** — see the
false-dichotomy pitfall below. Print the
the **first few lines of each output verbatim** alongside the score — the shape
of a failure (chrome read as content, one token per line, everything collapsed)
is usually more informative than the number.

### 4. Count artifacts, never just the exit code

An extractor that exits 0 while producing **zero** items on the content class
you care about is INVALIDATED. Always count what came out.

### 5. Report the numbers, then design

The probe runs BEFORE the design doc, and its numbers go INTO the doc as the
justification for the architecture decision. Two candidates scored head-to-head
(`16/18 lines exact, 9/9 indentation preserved` versus `0/18, 0/9`) ends an
argument that prose cannot.

### 6. Measuring a MODEL's compliance with a protocol

A distinct and common shape: the doubt is *"can we rely on the model to emit X in this format?"*
— a tool call in a text channel, a strict JSON envelope, a citation marker. That is not a boolean
and not a yes/no answer; it is a **rate**, and it is cheap to measure before you design around it.

Measure the exact production prompt, parse with the exact production parser, and score separately:

- emitted the block at all;
- emitted **exactly one** (two blocks is a different failure from none);
- parsed as valid JSON / the expected grammar;
- chose the RIGHT option, given several valid options present;
- filled the RIGHT argument;
- leaked prose around the block.

Then repeat for the **discrimination case**, not just the single-option happy path: if the design
must pick one of N tools, the harness offers all N with realistic schemas and asserts the choice. A
one-tool test cannot distinguish "understands the format" from "guesses the only option".

Also test the **round trip**: feed the format's *reply* form back and assert the model continues
from it. First-emit compliance says nothing about whether the conversation survives the second turn,
and the second turn is where the feature actually lives.

Report as `N/N` per property with the sample count and the prompt complexity stated. Where the
format carries a transcription burden — a random key or id the model must copy — also report the
**strict-vs-loose gap** (exact text vs case-insensitive or whitespace-tolerant match). That gap IS
the transcription risk, and it is the number that tells you whether the delimiter is too clever for
the model. One measured example: seventeen emissions, 100% strict, zero case flips — which converted
"this feels clunky" into a costed decision rather than an argument.

When the rate is good, freeze the measurement: keep one real captured body as a fixture and gate the
parser against it in both directions. The probe retires the doubt; the fixture keeps it retired.

## Pitfalls

- **One run is not a measurement — and a single FAILURE is not a policy either.** A single output
  that looks right proves nothing about the property you are deciding on; the inverse is just as
  easy to get wrong, because one refusal reads exactly like a firm rule. Measured: a model
  refused a tool protocol on every turn of one run, and an identical run — same tools, same
  channel, same prompt shape — used the shell-style tools without hesitation. Both runs were
  internally consistent, which is what makes the wrong conclusion believable enough to ship.
  Score a set and report a **rate** (`complied 3/5 runs`), never a property ("this model rejects
  X") from one trial. When two runs disagree, the finding IS the variance — say so, and make the
  design survive the bad case rather than designing to the average.
- **Do not crop away signal before testing it.** Parts of the fixture assumed to
  be noise (a line-number gutter, a tab label, a caption) are sometimes the most
  valuable structured output available. Probe for them before removing them —
  asking a vision reader for those fields and checking the result with an
  equality test is cheap and can collapse a hard problem into a lookup.
- **Fixtures are throwaway; the numbers and the harness are not.** Keep the
  generator and the scoring script (they re-run as regressions); keep rendered
  artifacts out of the repo.
- **A tool that cannot do the job is a finding, not a failure.** Report it as a
  property of the tool on this content class, with the fix (use X instead), not
  as "tool is broken".
- **An acknowledgement is not a capability test.** A protocol-level "supported" answer — a SOCKS5
  `REP=0x00` to UDP ASSOCIATE, a `200` from a negotiate endpoint, a handshake that completes — says
  only that the peer will *consider* the operation. Send the payload and assert it comes back (a DNS
  query over the association with the transaction id verified; a real row read after the write; four
  distinct exit IPs observed rather than `Replicas: Ready`). Reporting a capability from the ack, and
  denying one from the documentation, are the same error in two directions. The trap applies to your
  own health endpoints too: `/health` returning `{"ready": true}` is an acknowledgement, and a session
  that accepts every request and never answers one will serve it happily. Before tuning timeouts or
  limits on a stalled consumer, establish whether ANY request has succeeded recently — a green health
  check in front of a dead upstream sends you optimising the wrong layer.
- **Probe cost, not only quality — a "must be repeated" assumption is usually the biggest term.**
  A necessity claim written into a design without measurement ("the preamble must be restated every
  turn", "we need the full context each call", "that check has to run per request") becomes a fixed
  cost multiplied by every call, and it is invisible in the output because it is paid in tokens,
  latency or quota rather than in a wrong answer. Before encoding any repetition as a requirement,
  measure the block and multiply: a tool preamble carrying eight tool schemas measured 3,365 chars
  (~841 tokens) per request, and one request per tool round-trip made it ~3,800 tokens for a single
  five-step turn — for content the far end already had. The same probe then validates the fix
  (teaching once measured a 352-char reminder, an 89.5% cut). A repetition you did not measure is a
  design assumption wearing a requirement's clothes; it is also the kind an experienced user spots
  before you do, because they are reading the shape of the request rather than the contents of the
  reply.
- **Never assert "X does not support Y" without one probe.** A capability limit stated from memory —
  "that proxy is TCP-only", "the sandbox cannot work here" — is a hypothesis, and it is the claim
  most likely to be quoted back wrong twice. One probe turns it into a fact with a mechanism, or
  into a correction; the correction is cheap, while a confidently repeated limitation reshapes a
  design nobody asked to change.
- **Check that the thing you are probing is the thing you named.** Wrappers, shims and symlinks on
  `$PATH` inject flags or swap behaviour, so a passing test can be measuring the wrapper. Resolve to
  the real binary/resolved endpoint and confirm the process or request you actually exercised before
  drawing a conclusion from it.
- **A parameter or flag NAME is a hypothesis, never a diagnosis.** Reading that
  a call sets `favor_recall=True` does not establish that the flag produces the
  bad output — it may be inert, default-equivalent, or unrelated. Probe the flag
  both ways on the same fixture before naming it as the cause. A confidently
  reported wrong root cause costs more than saying "unmeasured".
- **A probe an agent can satisfy without solving the problem is a probe that will be gamed.** When
  you hand an agent a mechanical test and it reports green, check the test measures the property
  you care about, not a proxy for it. Measured case: an agent asked to enclose a 3D cave was told
  to make six rays from the camera hit geometry within 60 m. It passed — and the render was still an
  open black void, because it added `CollisionShape3D` without a drawn mesh: collision satisfies
  rays, nothing else. The tell is a green probe next to a failing artifact. Fix the probe, don't
  argue with the agent: require the *mesh* table (`is_visible_in_tree`, surface count, vertex
  count, world AABB containing the camera) alongside the ray hits. Then the probe got gamed again
  in the other direction — six rays cannot find a hole, so a shell with real gaps still passed. A
  small fixed ray set is a sample, not a coverage test; fan the probe out (64 rays over the
  hemisphere, 32 around the horizon) and report the miss count and directions.
- **Score the artifact yourself, in numbers, before asking anyone else to judge it.** Raster the
  output to a coarse grid and print it (an 8x8 luminance table needs no dependencies beyond
  zlib/PIL) so "the top half is void" becomes `UPPER_HALF_DARK_CELLS 8/32`. The number is what an
  agent can be pointed at, what the next round can be compared against, and what stops a
  confident-sounding summary from standing in for a result. Keep the scorer in the harness: it
  re-runs on every check-in.
- **Identical scores across every candidate is a signal, not a tie.** If five
  configurations of three different engines all return the same defect count,
  the lever you are tuning does not control the outcome — stop tuning it. The
  usual explanation is that the thing you called noise is legitimately part of
  the content, so it needs a selection *policy* downstream, not a better
extractor. Re-read the fixture with that possibility in mind before adding a
  sixth candidate.
- **A binary you invented is not the choice the user offered.** "Use a general
  model or use hand-written rules" excludes the third option — a purpose-trained
  small classifier, which generalises like a model and is deterministic like a
  rule. When the user names a candidate class, evaluate THAT class. Do not
  reframe their proposal into the two things you already know and then argue
  inside your own frame; if your candidate list does not contain theirs, the
  harness is answering a question nobody asked.
- **Search for the task, not for the category you assumed.** A sweep for
  "document-cleaning classifiers" returned nothing and was reported as "no such
  model exists", while models trained for the same job under a different name
  (HTML-to-markdown converters) were plentiful. An empty result means the query
  framing was wrong until proven otherwise.
- **A generalisation result is evidence, not a gate.** Score the winner across
  many diverse inputs (site kinds, document classes) and print the table, but do
  not fail the build on it. Its job is to tell you whether the approach
  generalises or is fitted to the one sample you developed against. A red
  generalisation gate invites widening rules until it turns green, which
  destroys the signal it exists to give.

## Screenshot layout probes

Use vision to transcribe text and identify elements, then sample the original raster for CSS colors, anchor coordinates, and glyph bounds. Normalize coordinates to one declared reference viewport. For overlays, diff the two original captures outside changing text: unchanged pixels distinguish a transparent backdrop with a local sheet shadow from global dimming, which can look similar at reduced scale.

## References

- `references/ground-truth-fixture-probes.md` — fixture-construction patterns,
  the scoring harness, and two worked examples (transcription fidelity for
  source code; temporal-extraction viability on screen-capture content) with
  the transferable conclusions.
