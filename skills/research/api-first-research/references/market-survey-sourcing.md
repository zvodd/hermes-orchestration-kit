# Market & vendor survey sourcing

Depth for the affiliate-noise workflow in SKILL.md. Use when the deliverable is
a comparison of providers or products the user may actually buy or depend on.

## Evidence classes — tag every claim

| Class | Meaning | Weight |
|---|---|---|
| Live probe | You called it and recorded the result, with a UTC timestamp | Strongest, but expires — always date it |
| Vendor | The provider's own pricing / product / ToS / AUP page, fetched now | Authoritative for what they promise; silent on whether it works |
| Tracker | Directory, listicle, comparison blog, forum | Lead only |
| Unverified | Everything else, including your own prior knowledge | Say so, or drop it |

When a probe and a vendor page disagree, print both and say which you weight.
Disagreements are findings, not noise to be smoothed over.

A vendor claim about its own *behaviour* ("zero logs", "we delete your data",
"SEV-SNP encrypted") is a promise, not evidence. Name it as a vendor claim and
list it under what you could not verify. Do not upgrade it because the page was
fetched live — fetching proves you read it, not that it is true.

## Vetting checklist for a provider

1. **Ownership and jurisdiction** — a named company, a country, years in
   operation. Check the site footer and the ToS; they carry the current owner
   and disclose acquisitions.
2. **AUP/ToS first** — scan it for banned categories and abuse procedures.
   Standard clauses to look for: third-party port/vulnerability scanning and
   brute-force bans, Tor/VPN policy, and a list of content that triggers
   termination. A permissive-but-explicit posture (Tor permitted, criminal
   infrastructure prohibited) is a better signal than vague "anything goes".
3. **What the payment page does not advertise** — reference-number-only
   invoices, cash by post, in-house processing instead of a third-party
   processor. These are real signals of intent.
4. **Availability / stock** — chronic out-of-stock is a capacity signal worth
   knowing before the user depends on it.
5. **The signup form is the privacy policy.** If "anonymous" hosting asks for
   full name, address and phone, it is not anonymous hosting regardless of the
   marketing copy.
6. **Directory annotations** on the vendor, and the authorship bias of every
   comparison you cite.

## The two source failure modes

- **Competitor-authored comparisons.** Facts about rivals are usually accurate
  and often more detailed than the rivals' own pages; the *judgments* are not.
  Cite the facts, name the bias in-text, and never let it carry a
  recommendation on its own.
- **Stale reputation.** Reputation content outlives the company. Acquisitions,
  rebrands and project archivals leave the old praise ranking in search results
  forever. Confirm the current owner/status from a primary page before repeating
  any "X is the good one" claim.

## Report shape the user expects for a deep dive

- **Header** — date, plus one line stating what was *probed* vs merely *read*.
- **TL;DR** — the picks, each with its single decisive caveat.
- **Body grouped by fitness**, not alphabetically and not by brand size.
- **"What changed recently"** — the section that makes the report worth
  reading; most published lists are stale, and naming what died and when is the
  actual value add.
- **Fine print** — terms, limits, lock-in; this is what decides real-world
  usefulness.
- **"What I could not verify"** — explicit gaps, including every unverifiable
  vendor claim and every allegation carried from a biased source.
- **Sources split by class** — vendor/primary, tracker/third-party, and live
  probes listed separately so the reader can tell which is which.

Prefer labelled bullets for chat delivery (tables collapse on mobile); keep a
dense table inside the markdown file where it genuinely helps.

## Sequencing that saves time

Fetch the candidate set and the vendor pages in wide batches (one `curl` loop,
several URLs per call, print each file's byte size so an empty fetch is
obvious), then run the live probe over the shortlist once, after the set has
narrowed. Probing every candidate first wastes the probe and dates it too early
relative to the write-up.
