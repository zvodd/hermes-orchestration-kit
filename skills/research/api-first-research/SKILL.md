---
name: api-first-research
version: 1.0.0
author: Hermes Agent
license: MIT
description: "Use when web_search returns empty or affiliate noise."
platforms: [linux, macos, windows]
metadata:
  hermes:
    tags: [Research, GitHub-API, Formats, Search-Fallback, Reverse-Engineering]
---

# API-First Research

**Trigger:** the web_search backend returns **zero results**, pure forum
noise, or a page of SEO/affiliate listicles for a niche-technical or
market-survey query — a binary file format, an internal struct, a specific
decoder function, an error string from an obscure tool, "best <thing> 2026",
"top N <provider>", "cheapest <thing> that accepts X".

Stop rephrasing the web search. For content like this the source lives on
hosting platforms whose APIs answer directly, with no search engine in the
middle. Validated 2026-09-02: repeated web searches for GameCube disc-image
specs (cISO/NKit) all returned empty; the full specs were decoded from
GitHub source in ~20 minutes using the ladder below.

Scope boundary: `blocked-page-recovery` handles a *known* URL failing to
fetch (403/429/paywall); this skill handles the search engine itself finding
nothing for the topic.

## The ladder (cheapest first)

0. **Direct vendor fetch** — if you know the manufacturer (Mean Well, Victron,
   Delta…), fetch `vendor.com/products/<SERIES>` and grep the model table; it
   beats every search engine for specs. See the quirks note above.
1. **GitHub repo search** — `https://api.github.com/search/repositories?q=<terms>`
   (urllib/curl, no auth; ~10 search req/min unauthenticated). Try 3-5
   synonym phrasings; the winning query is rarely the first. Ask "who would
   have written this": for media formats, the emulators and loader tools
   that popularized the format are the authors of record.
   **A repo name you were handed may be a RENAME, not a wrong link.**
   `GET /repos/<owner>/<old-name>` still answers for a renamed repo and returns
   the same `id`/`node_id` as the current name — compare ids rather than
   assuming a different project, a fork, or a typo. Resolve the name before
   reading anything, so you fetch the branch that actually exists.
2. **Tree dump, not code search** — GitHub's REST code-search endpoint 401s
   without a token. Instead dump the whole repo tree in ONE call and glob
   client-side:
   `GET /repos/<owner>/<repo>/git/trees/<branch>?recursive=1`
   Filter paths in Python BEFORE printing (thousands of nodes flood
   context; check `truncated: true` on huge repos). This found the target
   header file instantly after name-based searching failed.
3. **raw.githubusercontent.com** — file contents, 200/404, no rate wall:
   `curl -sL https://raw.githubusercontent.com/<o>/<r>/<branch>/<path>`
4. **Tarball when clone auth breaks** — `git clone` of the same repo may
   prompt for credentials where raw works; use
   `https://codeload.github.com/<o>/<r>/tar.gz/refs/heads/<branch>`.
5. **Cross-repo string search** — grep.app API (429s hard, back off ~60s)
   or github.com's web search UI
   (`https://github.com/search?q=repo:<o>/<r>+<term>&type=code` works
   unauthenticated where the API does not).

## Search-backend quirks (check BEFORE escalating to APIs)

SearXNG (the configured backend) returns `success: true` with **zero results**
for some *well-formed* queries — typically long, multi-clause, natural-language
ones, and in bursts after a run of 30–50 searches. A 0-result burst is not an
empty topic. Ladder: (1) retry as 2–4 short keywords (`LRS-600-12 price`);
(2) if still empty, go **straight to the vendor's own search/product URL** with
`curl -sL -A "Mozilla/5.0"` or the `https://r.jina.ai/<url>` reader prefix —
distributor sites (power-supplies-australia, admtech, altronics, rs-online)
answer plain curl fine, and their product tables carry the specs and prices a
search engine would only summarise. Direct fetches also double as evidence for
`grounded-citations`.

## Rate-limit discipline

Unauthenticated GitHub REST ≈ 60 core req/hr, ~10 search req/min. Batch:
one recursive tree call beats dozens of per-file calls; cache downloads
under the project dir. A 403 with `X-RateLimit-Remaining: 0` is the hourly
wall, not a permission error — back off or switch to raw/codeload.

**Land every API response in a FILE and parse the file — never pipe it through a
command's stdout.** A multi-KB JSON body read back through a shell tool's captured
output gets truncated mid-string, and `json.loads` then fails with
`Invalid control character` or `Expecting ':' delimiter` — a parse error that reads
exactly like a malformed response from the API. It is not: the same URL answers
cleanly when written to disk. Use `curl -sS -o /tmp/x.json '<url>'` then open the
file in Python, and parse in Python rather than `jq` (a minimal host may not have
it). Symptom to recognise: the failure position moves between runs on an unchanged
query, or a field you can see in the truncated head is missing from the error's
`char` offset.

## Affiliate-noise query spaces (market and vendor surveys)

"best <thing> 2026", "top N <provider>", "cheapest <thing> that accepts X"
return a page of affiliate content in which the ranking *is* the advertisement.
The search layer is not useless here — it locates the candidate set — but it
must not supply the facts. Route around it:

1. **Log the listicles as leads, not sources.** Register them in the citation
   ledger tagged tracker-class; never let one be the sole basis for a claim,
   and never report a listicle's ranking as a finding.
2. **Fetch the vendor's own pages for every candidate** — pricing, store,
   product, terms, acceptable-use. Prices, limits and what a provider promises
   are vendor-class facts; a third party's summary of them is not. The AUP/ToS
   is usually more decisive than the price list — read it *before* the pricing
   page, because a prohibited-use clause can disqualify a host outright.
3. **Cross-check against a purpose-built directory** that annotates its entries
   (scam flags, pirated-billing-software flags, "rejects VPN/Tor orders",
   stock status). The annotations are the value; a bare ranked list is not.
4. **Name the authorship of every comparison you cite.** A provider-authored
   ranking that puts itself first is still usable for the *facts* it states
   about competitors, but its judgments are compromised — say so in the report
   rather than laundering them as neutral.
5. **Re-verify ownership and status before repeating a reputation.** An
   acquisition, rebrand or archival silently invalidates years of "X is the
   trustworthy one" content; check the vendor's own footer or terms for the
   current owner instead of trusting how recent a recommendation looks.
6. **Probe the shortlist live** and separate measured from claimed:
   `scripts/probe_domains.sh <domain>...` records HTTP status, TLS issuer and
   resolved IP country at a timestamp. Date every probe, and state plainly that
   reachability is all it proves — not service quality, retention practice, or
   willingness to honour a takedown.
7. **Disclose the method in the deliverable** — what was probed vs merely read,
   and whether any account was created or order placed. When no order was
   placed, pricing and stock claims are page reads and must be labelled as such.

Depth, the vetting checklist, and the report shape the user expects for a deep
dive: `references/market-survey-sourcing.md`.

## Before building it, find the tool that already does it

A problem that feels novel is often solved in another community that has its
own vocabulary — and a search in *your* framing finds nothing because the tool
is named for its **output**, not its mechanism.

**Search in the vocabulary of the output, not the category you invented.**
Scanning a model hub for "boilerplate classifier" returns nothing usable, while
`HTML to markdown`, `web to text`, `readability` and `content extraction`
return several mature, heavily-used projects doing exactly that job. If a tool
search comes back empty or all zero-download results, do not conclude the class
is unpopulated — re-run it using what the thing *produces* as the query.

- **Ask who ships this feature, not what it is called.** Clipper extensions,
  reader modes, RSS clients and docs generators each embed a production-grade
  extractor; the library usually has its own name and repo. The user may already
  know it by the *product* it ships inside.
- **Cross-check any "does not exist" finding before reporting it.** Confirm with
  two phrasings yourself. A delegated researcher's negative is an artifact of
  its query surprisingly often, and a negative is the easiest claim to be wrong
  about — it silently redirects the whole design.
- **Weigh maturity before novelty.** Star count and last-push date decide
  whether a candidate is a dependency or a liability (a 2-star port of a
  9,000-star project is not the same option), and a non-commercial licence can
  disqualify a model regardless of quality. Check the licence field, not just
  the benchmark table.
- **Prefer the established tool over a custom build, then measure it.** Adopting
  a purpose-built tool is still a hypothesis: run it against the same fixture as
  the incumbent before claiming it is the fix (see `ground-truth-probes`).

## Implementation-as-spec (binary formats)

Forums and wikis describe formats second-hand and often wrongly. The
canonical decoder source IS the spec:

- Read the READER path first — writers show what a well-formed file should
  contain; readers show what real files actually contain.
- Decode every header offset/constant from source; note endianness per
  field, not per format (one "CISO" magic covers two incompatible formats:
  GC/Wii block-map vs PSP deflate — the block_size field disambiguates).
- Watch language semantics when porting constants: C#/Java `uint`/`int`
  overflow → Go `uint32` wraparound (junk PRNGs depend on it).
- License: MIT/Apache sources are freely portable; GPL (e.g. Dolphin)
  means port the ALGORITHM, never paste the code.

### Documented behaviour vs actual behaviour (any tool, not just formats)

The same "read the implementation" rule applies whenever a design will depend on
what a tool *requires* — a runtime dependency, a flag, a credential mechanism.
**READMEs lag the release they describe, so a README can carry a requirement that
no longer exists.** One project's README told Linux users to install a Python
TLS-fingerprint bridge; the source on the same branch logged `the TLS bridge was
removed` and ignored the flag entirely. Building from the README would have added
a dependency and a whole packaging step for nothing.

- Pin the version first — check the README's claim against the release/tag you
  are actually deploying, then read the file that implements the claim (the
  transport layer, the crypto module, the config loader) for the constant, the
  accepted prefix, the env-var name.
- **Read the credential/state mechanism from source, not the summary.** "It
  needs a keyring" is usually "it reads a file and decrypts it with a password
  the keyring happens to hold" — which means the keyring is a *default delivery
  path*, and an env override that injects the same password removes the
  dependency completely. Grep for that override before designing around the
  dependency; it is the cheapest possible architecture win.
- Look for a **refresh path** while you are in there. A tool that only *reads*
  shared state cannot keep it fresh — if the dependency's owner process has to
  stay running, that is a constraint on the design, and it is much cheaper to
  find in source than to discover as a stale token later.
- **Corroborate a crypto constant with independent sources.** A version prefix,
  a hardcoded fallback password, an iteration count: two or three independent
  write-ups (forensics blogs, a maintained client library) beat one blog post.
  State the evidence class in the deliverable — source-read, live probe, or
  third-party corroboration.
