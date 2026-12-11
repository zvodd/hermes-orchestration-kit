# Ground-truth fixture probes

For feasibility questions whose answer is a quality number rather than a
boolean: *does this reader preserve structure*, *does this extractor find
anything on this content class*, *which of these two candidates is better*.

Debating these wastes turns; measuring them takes one probe.

## The shape

```
synthesize input  ->  keep ground truth  ->  run each candidate  ->  score  ->  verdict
```

## 1. Build the fixture

**Render it yourself, with the ground truth retained.** The point is a fixture
where you know the exact expected output, and where the hard cases are present
on purpose rather than hoped for.

For screen-capture / editor content (Python + Pillow; DejaVu Sans Mono is
usually at `/usr/share/fonts/truetype/dejavu/`):

- dark background, a **line-number gutter**, a tab bar and a status bar (so
  chrome-versus-content confusion is testable)
- **real indentation** (tabs or spaces), braces, quotes, underscores
- **planted ambiguities**: `l/I/1`, `O/0`, `rn/m`, `{}` versus `()`
- write the exact source text that produced the image to a ground-truth file

For video/temporal pipelines, render a frame sequence and encode it with
ffmpeg, keeping the per-frame truth (e.g. "the pane holds 20 distinct states;
a line appears every 3 frames"). Include the noise the real content has — a
ticking status bar, a blinking cursor — because that noise is what breaks naive
change detection.

## 2. Score it

Normalize before comparing (tabs to spaces, strip trailing whitespace, drop the
known chrome), then report two things: **exact matches** and **the property
that decides the design**.

```python
def score(name, raw):
    body = strip_ui(raw)                       # drop known chrome lines
    body = re.sub(r"^\s*\d{1,3}\s{2,}", "  ", body, flags=re.M)  # gutter columns
    g, b = norm(gt), norm(body)
    n = min(len(g), len(b))
    print(f"{name}: exact={sum(1 for i in range(n) if g[i] == b[i])}/{len(g)} "
          f"indent_kept={sum(1 for l in b if l.startswith('  '))}/"
          f"{sum(1 for l in g if l.startswith('  '))}")
```

Use the same harness for every candidate, and print the first few lines of each
output verbatim.

## 3. Treat emptiness as a verdict

Always count the artifacts; never trust the exit code:

```bash
for d in out_a out_b; do
  printf "%-8s items=%s\n" "$d" "$(ls /tmp/$d/thumbs 2>/dev/null | wc -l)"
done
```

## Worked example A — transcription fidelity for source code

Question: which reader should transcribe source code from screen captures?
Fixture: a dark-theme editor frame, gutter, real indentation, planted `l/I/1`
and `O/0`.

| reader | exact lines | indentation kept | notes |
|---|---|---|---|
| vision model | 16/18 | **9/9** | only miss was the planted `O` read as `0` |
| line-based OCR | 0/18 | **0/9** | also read the tab bar as if it were code |

**Transferable conclusion:** line-based OCR is structurally wrong for source
code — it discards leading whitespace, which *is* the structure — and it cannot
tell chrome from content. Use a vision model as the primary reader for code and
keep a line-based engine as a cheap fallback for non-code frames. Character
counts (254 vs 249) were nearly identical, which is exactly why exact-line and
indentation counts are the metrics: totals hide the failure.

Follow-up probe worth running when the reader supports it: ask for the **gutter
line numbers and the tab label** as structured output. If they come back
reliably, every captured line carries an absolute position and its owning file,
and downstream reconstruction becomes a lookup keyed by `(file, line_number)`
rather than an alignment problem. Check with an equality test against the
expected range, not by eye.

## Worked example B — extraction viability on screen-capture content

Question: does the existing extractor find anything on this content class?
Fixture: a 60-frame synthetic "typing session" (dark editor, one line per three
frames, ticking status bar, blinking cursor), encoded to mp4.

| strategy | frames kept |
|---|---|
| scene-detect, default threshold | **0** |
| scene-detect, threshold 0.05 | **0** |
| fixed-interval sampling | 30 |

**Transferable conclusion:** scene detection targets *camera cuts*; content with
no cuts (screen capture, editors, slides, static framing) yields nothing
regardless of sensitivity, and lowering the threshold does not rescue it. For
that content class, gate on **change within a region of interest** (sample at a
few fps, diff the ROI, keep the last frame of each stable run) or on plain
fixed-interval sampling. The ROI diff additionally yields *complete* states
rather than mid-keystroke ones.

## Worked example C — is the junk an extractor problem or a content problem?

Question: web articles convert with a trailing wall of citation junk (Wikipedia
reference lists — leading `↑` backlinks, `Retrieved <date>`, `Archived from the
original`, `n.d.`). Is a better extractor the fix?

Fixture: one real article saved to `tests/fixtures/web/<page>.html` (286 KB),
then run through every candidate offline.

| extractor | chars | `↑` | `Retrieved` | `n.d.` |
|---|---|---|---|---|
| trafilatura, balanced | 25,874 | 29 | 29 | 5 |
| trafilatura, `favor_precision` | 23,332 | 29 | 29 | 5 |
| trafilatura, `favor_recall` | 26,099 | 29 | 29 | 5 |
| Jina Reader (`r.jina.ai`) default | 33,520 | 29 | 29 | 5 |
| Jina Reader, `x-engine: readerlm-v2` | 35,665 | 29 | 29 | 5 |
| Defuddle CLI | 38,516 | **0** | 29 | 5 |

**Transferable conclusion:** marker counts were *invariant* across five of six
candidates while lengths moved by 15 KB. That invariance is the tell that the
reference list is not extraction noise — it sits inside the article's main
content container, so every extractor correctly treats it as content. Tuning
recall/precision and swapping in a trained HTML→Markdown model therefore
changed nothing. Only Defuddle dropped the `↑` backlinks, and it still kept the
reference section, so a **section-level drop policy** (headings such as
References / External links / See also) is what actually finishes the job.

Second conclusion: the purpose-built 1.5B HTML→Markdown model produced the
tightest junk-to-length ratio of all and the longest output. "Use the specialised
model" is a hypothesis to be scored, not an upgrade to assume.

When an extractor exists only as a JS CLI and the stack is Python, pipe saved
HTML on **stdin** rather than passing a URL, so the caller keeps control of
fetching and any SSRF/allowlist guard stays in force:

```bash
npx --yes defuddle@<pinned> parse saved.html --markdown
```

## Pitfalls

- **Pick the metric that can actually fail.** Structure can be destroyed while
  totals look fine.
- **Do not crop away signal before testing it.** Assumed noise is sometimes the
  best structured output available.
- **Fixtures are throwaway, the harness is not.** Keep the generator and the
  scoring script as re-runnable regressions; keep rendered artifacts out of the
  repo.
