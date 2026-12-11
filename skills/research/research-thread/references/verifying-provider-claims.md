# Verifying "does this service actually work?" claims

Use for provider roundups, availability checks, and any question where a list of
sites must be proven functional rather than merely cited.

## Three evidence tiers — label each claim with its tier

1. **Vendor claim** — the provider's homepage, docs, pricing or terms. Tells you
   what they say, including self-admitted limits. Terms/ToS pages are often the
   best source for the real mechanism and its risks; fetch them, do not infer.
2. **Live probe** — what happens right now: HTTP status of the homepage, an API
   call that creates a resource, a browser render of the generation UI. This is
   the only tier that proves the service is alive today.
3. **Independent test** — a third party actually exercising the core function
   (e.g. sending mail to a generated address and confirming receipt), or a
   security/privacy firm's analysis. Strongest tier, and rare — say plainly when
   you have only tiers 1 and 2 rather than implying end-to-end verification.

## Probe recipe

- Batch homepage status checks with `curl -sL -o /dev/null -w '%{http_code}' -m 20 -A "Mozilla/5.0" <url>`.
  Print every status. A `403` is a bot wall, not a dead service; a `000` is a
  connection failure. Report both verbatim instead of writing "unavailable".
- Hit the public API directly even when the homepage 403s — many services gate
  the marketing page but leave the API open. A returned domain list or freshly
  created resource is concrete proof.
- Render JS-driven pages in `browser_exec` and read `document.body.innerText`;
  reader-fetch them too, since the reader often captures a generated value the
  first browser snapshot showed still as "Loading…".
- In `browser_exec` code, do **not** import `hermes_tools` — that module belongs
  to `execute_code`. The browser harness pre-imports its own helpers (`new_tab`,
  `js`, `page_info`, `wait_for_load`), so just call them.
- Distinguish mechanisms that look identical from the outside: genuine pooled
  accounts, plus-addressing/dot variants of managed accounts, and lookalike
  domains. They carry different privacy, longevity and blocklist risks, so the
  answer should separate them rather than rank them as one category.
- Never present a tier-1 marketing number as measured fact. Prefix it with the
  vendor's own claim and reserve the raw numbers section for tier-2/tier-3
  results.

## Deliverable shape for this user

Short chat answer first: a ranked table, the one-sentence correction or caveat,
a "what I'd actually use" line, and direct test links. Then the full cited
article via `MEDIA:` to a durable path under `proj_research/answers/`. Keep the
public-inbox / shared-account warning explicit — it is the fact most likely to
cost the user something.
