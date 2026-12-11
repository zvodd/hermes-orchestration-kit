# Acceptance gates — deriving them, keeping them honest

A gate converts "the worker says it is done" into evidence you can re-derive yourself. It is not a
second opinion and not a summary: it is a cheap, mechanical, repeatable check whose failure mode you
have already thought about.

## 1. Derive every assertion from a spec line

For each check, be able to name the line of the plan/contract/requirement it comes from. If you cannot
cite one, you are asserting your intuition about the codebase and it will eventually fail a correct
artifact.

Worked example: a derived document assigns each caption cue to exactly one section, **once, by the
cue's start time**. A trailing section whose whole span is covered by a cue that began earlier is
therefore legally empty. A gate that asserted "every section has body text" failed the correct output
and reported a defect that did not exist. The correction had two halves, and both matter:

1. Relax the assertion to what the spec says (a section may be empty; its title and range must still
   be well-formed).
2. **Add** the assertion the spec does imply and the original did not have (the document as a whole
   must carry verbatim content, and every paragraph must cite its source cues).

Never resolve a red gate by only weakening it. Weakening alone turns a real defect into a pass; the
pair of moves above keeps the gate honest in both directions. Print the legal-but-odd case so a human
sees it — output the list of empty sections rather than tolerating them silently.

## 2. Classify the failure before you act on it

| Class | Signature | Remedy |
|---|---|---|
| Product defect | The artifact is wrong in the way the gate says | Fix the product |
| Over-strict gate | The artifact is legitimate; the assertion does not trace to a spec line | Correct the assertion, add the stronger one |
| Environment / credential | Fails identically on retry, later in the run, or only in one place; a check outside the gate succeeds | Fix the plumbing; never let it count as a product failure |
| Inherited WIP | The step behaved as if work were already done; its report describes code it did not write | Give the next step a clean tree (see SKILL.md §7) |
| Unrunnable live check | The check hangs or is killed by the runner's global timeout | Bound the work per call; give the check a real budget |

Conflating these burns attempt budgets: the same red line in the same words needs a different fix in
each row.

## 3. Gate hygiene checklist

- **Non-vacuous.** Prove it goes red for the right reason before the first real run. Tamper with a
  fixture by hand (a broken quote, a dangling reference, an invented range) and watch the specific
  assertion fire. A check that has never failed is untested.
- **Re-runnable.** If it creates state — a job, a row, a record — the second run must cope with what
  the first left behind: re-queue a failed fixture, pass a completed one. A gate that dies on its own
  leftovers reports false failures and teaches you to distrust it.
- **Fails loudly on anything unrunnable.** A missing or non-executable check FAILS. A gate that prints
  "not authored yet" and exits 0 closes steps on compile-plus-unit-tests alone.
- **Owns nothing it forbids.** A gate may only demand artifacts the step's own brief authorises that
  step to write. A gate that requires a file another lane owns is unsatisfiable and will fail
  identically until the step is blocked for nothing.
- **Path-agnostic where the address is arbitrary.** A lane that co-locates its acceptance test with the
  package it exercises is fine; the value is that the test exists and runs, not which directory holds
  it. Rejecting a written test for its location cost a full attempt cycle.
- **Names what it checked.** The green line must list the assertions in plain words (how many sections,
  how many verified paragraphs, which counters were compared). "PASS" alone cannot be reviewed.

## 4. Live checks: bound the work, then budget the runner

A live check (a real model call, a real download, a real deployment) is the only thing that proves the
pipeline works on real input, so it must not be skipped, shortened or deleted to reach green. It must
also not be killed by the runner's global timeout, which teaches nothing — on a measured run a live read
check was terminated by the default per-package limit after ten minutes of sequential model calls.

- Bound **each** call with an explicit timeout scaled to its input, so one slow call fails usefully and
  names itself instead of taking the whole check down.
- Use the parallelism the code already exposes rather than adding more.
- Give the runner a budget that fits the work, and keep the per-call bound as the thing that actually
  protects you.

## 5. Red-gate messages must be actionable

A red gate has to say: which assertion failed, on which artifact, with the observed value, and what
would make it pass. Everything downstream — the attempt counter, the note that re-arms the step, the
brief the next worker reads — is built from that text. "FAIL" with a stack trace is not a verdict.

## 6. Report the test input

State the input a claim was made on. A control-sized input passing is a control result: on a measured
run a 19-second control was green while two of three real videos failed on a size-dependent timeout.
When a milestone's claim is about real use, gate it on an input representative of real use, or label
the result as control-only in the same breath as the claim.
