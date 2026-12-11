# Verifying output produced by a headless agent run

A headless `opencode run` (or pi) reporting "Done. Article written, 40+ cited URLs"
is a **self-report**. The file exists, but its numbers and citations are the model's
word. Treat the artifact as a draft and verify it before the user ever sees it.
Why this matters more here than for a chat answer: the citation *is* the product,
and the failure mode is not an obvious blank — it is a plausible slug that 404s and
a credible-looking number that is simply wrong, neither of which jumps out on read.

## 1. Pull the anchor data yourself
Re-fetch the primary numbers in your own tool call; do not accept the ones quoted in
the artifact. Save the raw JSON alongside the project so the check is reproducible,
and cross-check against a **second** independent source rather than one endpoint.

Keyless sources that work from this box:
- **CoinGecko** — `api.coingecko.com/api/v3/coins/markets?vs_currency=usd&ids=<ids>&price_change_percentage=24h,7d,30d,1y`
  and `/api/v3/global`. One call returns price, ATH, **ATH date**, % from ATH and
  multi-window change — the ATH *date* is what dates a market cycle, so a piece
  built on "which cycle are we in" needs it, not just the price.
- **CoinPaprika** — `api.coinpaprika.com/v1/tickers/<id>-<symbol>` (e.g. `btc-bitcoin`,
  `xrp-ripple`). Use as the independent second read on a headline price.
- ETF flows have no free JSON API — reader-extract from Farside or CoinGlass.

**CoinGecko free-tier limits:** `market_chart` history is capped at **365 days** (a
longer `days=` value fails with error 10012 "exceeds the allowed time range"), and the
endpoint rate-limits hard per IP (error 429). Space calls ~7s apart, cap at `days=365`,
and never retry-loop — the `markets`/`global` snapshot endpoints are not history-capped,
so prefer them, or switch to CoinPaprika. To reason about long-horizon pattern, prefer
dated ATH/peak records over trying to fetch a multi-year series.

## 2. Recompute the arithmetic
Models do arithmetic loosely, and in a quantitative piece the arithmetic carries the
whole argument. Recompute day-counts, deltas and multiples with a tool rather than
re-reading them — cheap to check, expensive to have wrong.

## 3. Sweep EVERY cited URL
```bash
# extract links to urls.txt, then status-check each
while read -r u; do
  echo "$(curl -s -o /dev/null -m 20 -w "%{http_code}" -A "Mozilla/5.0" -L "$u") $u"
done < urls.txt
```
Read the result: `200` live · `403` bot-walled but real (page exists, not fabricated) ·
`404/410/000` dead → repair the claim or replace the link. Sweep all of them: a
hand-checked sample passes while the invented citation is the load-bearing one.
The repair is usually a **sibling path, not deletion**: a plausible-looking
`…/tutorials/scripting/signal.html` 404s while `…/getting_started/step_by_step/
signals.html` is the live page. Find the URL that returns 200 and keep the
citation — dropping it loses the grounding the artifact exists to provide. Fix it
in the delivered file too, not only in the QA note.

## 4. Confirm the load-bearing claim
Find the one claim the answer rests on and read a primary or third-party account of
it. An aggregator restating another aggregator is not confirmation.

## 5. Record the QA and repair the artifact
Write `<slug>-verified.md` next to the artifact: what was confirmed against which
source, what was corrected, what is still soft. Fix defects in the delivered file
itself too — do not leave a known-dead link or a known-wrong figure in the copy the
user receives while noting it only in the QA file.

## 6. Citations to a source YOU staged: verify by TEXT, not by line number

When you hand the agent a staged source (a transcript, a spec) and it cites
`lines 66–73`, those numbers are only meaningful against the exact file you
staged — and a header you prepended or a wrap width you chose changes them. Two
traps:

- **Do not declare the citations wrong from one arithmetic check.** If you
  prepended a header, the agent may number from the file INCLUDING your header
  while you check by adding an assumed offset — every citation then appears to
  land on the wrong paragraph and none of them are wrong. Test both
  interpretations (with and without the offset) before reporting a defect; on a
  real run the citations were all correct and the checker was the bug.
- **Match the quoted sentence, not the range.** A citation whose quoted text
  appears in the cited range is verified; a range that merely lands near the
  right paragraph is not. Prefer to require the agent to quote the sentence next
to the line number — a quote is checkable, a number is not.

## 7. Gate a DOCUMENT deliverable mechanically too

A prose artifact can carry mechanical gates, and they are what catch a run that
wrote 200 confident lines and skipped the required structure. Gate the SHAPE, and
gate any code the document ships:

- required sections/keywords present (a `grep` per heading the brief demanded);
- N BAD/GOOD example pairs, ≥N checklist items, ≥N source URLs each with an
  access date;
- every code sample in the artifact parses under the real toolchain — for a Godot
  guide, run each `examples/**/*.gd` through the engine's `--check-only --script`
  and grep the OUTPUT (that check exits 0 even on a parse error);
- every `res://`-style path the samples reference resolves on disk;
- the anti-pattern the document warns about does not appear in its own examples.

Stage the harness BEFORE the launch and make the brief a contract against it,
exactly as for a code build — a document brief without a harness gets a document
nobody can check.
