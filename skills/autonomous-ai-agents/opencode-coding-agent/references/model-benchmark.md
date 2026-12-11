# Benchmarking coding models objectively

Use when the owner asks which model is best / which should be the default. Model catalogs,
gating and pricing drift constantly, so this is a RECURRING task, not a one-off — re-run it
rather than trusting a previous verdict or a published tier-list.

## The core discipline

**Score by running the tests yourself. Never accept the model's self-report.** The whole
value of the harness is that the verdict is a measurement.

**Never tune a default off a published tier-list.** A popular web list called the fastest
measured model "slow (minutes to timeouts)" and the slowest one "very fast" — two of its
four speed ratings were backwards. Measure.

## The three tasks

They are cheap, objective, and discriminating (one candidate scored 0/3 while four others
scored 3/3, so they separate rather than saturate).

**task_a — agentic bug fix.** A small module with a seeded, non-obvious defect plus a test
suite that fails on it. Seed something that is CORRECT-looking and documented wrong, e.g. a
`variance()` docstring saying "population variance" whose body divides by `n-1`; the tests
must fail on the seeded tree (`2 failed, 4 passed`) and pass when fixed (`6 passed`).
Prompt: *"The test suite is failing. Find and fix the bug in calc.py so all tests pass. Run
pytest to verify, then report the result."* Tests the read → diagnose → fix → verify loop.

**task_b — implement to spec with edge cases.** A `SPEC.md` describing a function with
precise, checkable rules and a test file written by the HARNESS (never by the model).
A good shape is a duration parser (`"1h30m"` → 5400) whose spec pins unit order, single-use
units, positive integers only, and `ValueError` on everything else — including non-string
input. ~27 assertions, parametrised.

**task_c — harder, to separate the top performers.** Multi-step logic with a real algorithmic
trap. A spreadsheet evaluator works well: `evaluate(cells)` resolving `"=A1+2"` chains,
LEFT-TO-RIGHT with no operator precedence (`=1+2*3` is 9, not 7), raising `ValueError` on
reference cycles and `KeyError` on unknown refs, and — the discriminator — a DIAMOND
dependency must NOT be reported as a cycle. ~12 assertions.

## Running it

Per candidate: reset the tree, `timeout 420 opencode run --auto -m opencode/<id> "<prompt>"`,
then run pytest and record pass/fail plus wall time. Print before/after per task:

```
space-bunny-free   pre[2 failed, 4 passed]   21s  post[6 passed]   <the model's claim>
```

Record wall time as a first-class result — it is what the owner feels.

## Pitfalls that invalidate the whole run

- **Re-verify the reset source.** A benchmark that re-seeds between candidates must confirm
  its seed file still CARRIES the defect. Snapshot it once at the top and a later candidate's
  fix silently becomes the seed, so every subsequent candidate is scored green on a tree that
  was never broken. Assert the seeded tree fails before the first candidate runs.
- **A candidate reporting "no bug found" is evidence your FIXTURE is wrong, not a model
  failure.** A model that reads the code will notice a harness that silently self-repaired.
  That is the cheapest tell you will get — treat it as a harness alarm.
- **Probe reachability with the CLI, not a bare HTTP client.** Free/gated ids refuse any
  plain API client (`403 FreeTierError`), so a curl probe of the whole tier returns a uniform
  false negative. And a wrong client UA can be blocked by the CDN before the request ever
  reaches the provider — an entire tier reads as dead in under a second. Reachability =
  one real `opencode run` completion.
- **Give each probe a generous timeout.** A short budget reports a model as "slow" when it
  was in fact answering an error at 77-82 s. Re-run before calling anything slow or dead.
- **Expect instability.** One id completed a probe and then failed every task minutes later
  with `Model access is disabled`. Never promote a model to default on a single good probe.

## Reading the results

Correctness first, then speed. In the measured run, the winner was also ~3.5x faster than
its nearest rival (85 s vs 271 s total across the three tasks) — that combination is what
makes a default obvious. A model that is fast but fails a task is not a candidate; a model
that is correct but slow is a fallback.

Report the ranking as a table with per-task timings so the reader can see the shape, not
just the conclusion. Persist it to the skill afterwards: the ids and their verdicts are
drifting state, but the METHOD is not.

## Bound the evaluation

When the owner narrows the field mid-run, kill the broad sweep and re-run focused on the
survivors. When they say enough, stop and write up what you already measured — a finished
table is worth less than a timely verdict.
