# Fixture and scoring recipes

Companion to the `premise-measurement` skill. The deliverable of this class of
work is a NUMBER scored against ground truth, so both halves — a fixture hard
enough to falsify, and a harness that scores it without judgement — need to be
built deliberately.

## The shape

```
render a fixture  ->  run the REAL tool on it  ->  score against ground truth
                      (defaults first!)            (axes, not one number)
```

## 1. Fixture generation

Reproduce the properties that could actually break the tool:

- the **ambiguity** — visually similar glyphs, near-duplicate rows
- the **noise** — chrome, blinking cursor, ticking clock, compression artifacts
- the **structure** that must survive — indentation, ordering, alignment
- the **volume** — enough repeats that a per-item cost becomes visible

Rendered text frames, with deliberate chrome and gutter numbers:

```python
from PIL import Image, ImageDraw, ImageFont

W, H, GUTTER = 1000, 560, 60
BG, FG, DIM = (30, 30, 38), (220, 220, 220), (110, 110, 120)
mono = ImageFont.truetype("/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf", 20)

img = Image.new("RGB", (W, H), BG)
d = ImageDraw.Draw(img)
d.rectangle([0, 0, W, 30], fill=(48, 48, 58))                 # toolbar (noise)
d.text((12, 6), "server.go  x   main.go  x", font=mono, fill=DIM)
d.rectangle([0, H - 26, W, H], fill=(20, 20, 26))             # status bar (noise)

y = 44
for n, line in enumerate(lines, start=1):
    d.text((8, y), f"{n:>3}", font=mono, fill=DIM)            # gutter number
    d.text((GUTTER, y), line, font=mono, fill=FG)             # content line
    y += 26

img.save("frames/0001.png")
```

For a video, render numbered frames, then encode:

```bash
ffmpeg -y -framerate 10 -i frames/%04d.png \
  -c:v libx264 -pix_fmt yuv420p -crf 18 fixture.mp4
```

Vary one property per frame-generation loop (add a line every N frames, shift by
a fixed offset) so the ground truth is computable rather than guessed — e.g.
`frames worth keeping = last frame of each state run`. Write the ground truth to
a file next to the fixture (the exact source text; the exact expected retained
count) so scoring needs no judgement later.

## 2. Scoring harness

Normalize first, then score several axes. For text extraction:

- **exact-line matches** — strictest, and the one that exposes hallucination
- **indentation preserved** — count indented lines that kept their leading
  space: often the axis that disqualifies a tool for code, and it is invisible
  in a character-level accuracy score
- **characters preserved** — catches truncation and duplication
- **noise ingested** — did chrome end up in the output as if it were content?

For frame/keyframe selection: retained count against the ground-truth count,
plus whether retained items are the COMPLETE states (the last frame of a run)
rather than mid-change ones.

Strip fences and tool decoration in the harness, never by hand:

```python
m = re.search(r"```[a-zA-Z]*\n(.*?)\n?```", body, re.S)
if m:
    body = m.group(1)
body = re.sub(r"^\s*\d{1,3}\s{2,}", "  ", body, flags=re.M)   # drop gutter columns
```

Report both numbers when comparing tools — accuracy AND the structural axis —
because the interesting failures are the ones that pass one and fail the other.

## 3. Probing a vision model

Ask for **raw JSON with named fields**. A prose answer cannot be scored.

```python
prompt = ('This is a frame from a recording. Reply with ONLY raw JSON, no '
          'markdown fence: {"tab": "<filename from the toolbar>", '
          '"line_numbers": [<gutter numbers in order>], '
          '"lines": ["<verbatim content line>", ...]}')
```

- Ask for **line-level structure, never a text blob** — a blob cannot be
  aligned, compared, or merged, and it forces a lossy second step later.
- Ask for the boilerplate you were planning to crop away; it may be the
  addressing scheme rather than noise.
- POST the image as a `data:image/jpeg;base64,...` URL to any OpenAI-compatible
  `/v1/chat/completions` with `temperature: 0` and a `max_tokens` sized to the
  expected output, so the result is deterministic and untruncated.
- Verify the structured fields against the fixture's known values (the exact
  gutter range, the exact filename) — that IS the measurement.

## Pitfalls

- A fixture that is too clean makes every tool look good.
- One instance is an anecdote; render several and report the spread.
- Re-run the harness after any later change to the tool — the same fixture is a
  regression test for the premise.
- Do not tune the tool during measurement and then report only the tuned number;
  the default's behaviour is usually the finding.
