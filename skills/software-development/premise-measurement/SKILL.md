---
name: premise-measurement
description: "Use when a plan assumes tool behaviour — measure it first."
version: 1.0.0
author: Hermes Agent
license: MIT
platforms: [linux, macos, windows]
metadata:
  hermes:
    tags: [Validation, Measurement, Feasibility, Planning, Delegation, Fixtures]
    related_skills: [spike, plan, systematic-debugging]
---

# Premise Measurement

Use when a plan, brief, or design depends on an assumption about how a tool
behaves on the ACTUAL content — "scene detection will find the keyframes",
"OCR will read the text", "the model can follow this prompt", "this format is
parseable", "the diff will be small".

Measure the assumption with a synthetic fixture BEFORE briefing or launching a
build. A wrong premise costs an entire build run; a fixture costs one tool call.

Distinct from `spike`: a spike is a throwaway prototype you FEEL; this is a
measurement you SCORE. The deliverable is a number against ground truth, not
something the user clicks. Run it in the planning session, and put the number
into the brief so the build agent cannot re-litigate a settled decision.

## Procedure

1. **Name the premise as a falsifiable claim.** If you cannot state what result
   would kill it, it is not ready to measure. Example: "`--mode scene` retains
   the keyframes of a screencast."
2. **Build a fixture that reproduces the content's HARD properties** — not its
   shape. The ambiguity, the noise, the structure that must survive, the volume.
   Python + PIL for frames/images; ffmpeg to assemble a video. Plant the
   failure you are worried about (a blinking cursor, similar-looking glyphs,
   changing chrome). See `references/fixture-and-scoring-recipes.md`.
3. **Run the REAL tool on it, defaults first.** Most premise kills live in the
   defaults. Probe the default, then vary parameters to find where it starts
   working — record both numbers, because "default gives 0, tuned gives 30" is
   the finding that changes a plan, while "tuned gives 30" alone hides the trap.
4. **Score against ground truth on several axes.** One accuracy number hides
   the failure that matters. Keep the ground truth in a file so the score stays
   reproducible after the tool changes.
5. **Report the number before building on it.** If the premise died, say so
   plainly and re-plan; do not soften it into "needs a bit of tuning".

## Pitfalls

- **A fixture that is too clean makes every tool look good.** Plant the
  ambiguity and the noise, or the measurement proves nothing.
- **Eyeballing "that looks about right" is not a measurement.** Score it.
- **One fixture instance is an anecdote.** If the tool's behaviour varies,
  render several and report the spread.
- **Measure the thing you were planning to discard.** Boilerplate is often the
  addressing scheme rather than noise — a gutter of line numbers gives every
  captured row an absolute position, and a filename in a toolbar gives it an
  owner, which can convert a hard alignment problem into a lookup. Measure
  before cropping it away.
- **Keep the fixture generator committed with the project** so the same fixture
  re-validates the premise after every later change.
- **Do not present an unmeasured assumption as a decision** in the brief. If
  you did not measure it, write it as an open risk with the probe named.

## Worked premise kills

Real measurements from a screencast-to-code project; each one changed the
design before a line was written.

- **The default extraction mode was wrong for the content.** ffmpeg scene
  detection retained **0 frames** of screencast content (it is tuned for camera
  cuts; a code editor never cuts), at both the default threshold and a far more
  sensitive one. Interval sampling retained 30/60. Nothing downstream was worth
  building until the extraction mode changed.

- **The parser choice was wrong, and only one scoring axis showed it.** A
  line-based OCR engine read **0/18 lines exactly and preserved 0/9 indented
  lines** on a rendered editor frame, and ingested the toolbar text as if it
  were content; a vision LLM read 16/18 with 9/9 indentation intact on the same
  frame. Character-level accuracy alone would have hidden the indentation
  failure — which is the axis that disqualifies it for source code. The planned
  "OCR, then repair with an LLM" pipeline became "one vision model reads the
  frame as code."

- **The noise was the addressing scheme.** Asking the vision model for the
  toolbar filename and the gutter line numbers returned both exactly
  (`1..18`). What the design had pencilled in as crop-away noise was the
  identity of every row, turning frame alignment into a lookup. One probe
  removed the hardest part of the plan.

## References

- `references/fixture-and-scoring-recipes.md` — fixture generation (PIL frames,
  ffmpeg assembly) and scoring-harness recipes (normalization, which axes to
  score, probing a vision model for scoreable structured output).
