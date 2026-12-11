# 01 — The lean skill set

## The problem

Every enabled skill costs context. Hermes loads skill names and descriptions into
the turn so the model knows what is available; on a stock install that is a long
list, most of it irrelevant to any given piece of work. A large skill library
does not make the agent more capable — it makes it more distracted, and it makes
skill selection (the thing that actually matters) harder.

## The feature

Hermes has a first-class way to trim this without touching the files:

```yaml
# $HERMES_HOME/config.yaml
skills:
  disabled:
    - xlsx
    - notion
    - podcast-generation
    # ... names, not paths
```

Disabled skills stay on disk. They simply stop being candidates. Re-enabling is
deleting a line. That reversibility is why "disable" beats "delete" and beats
"uninstall the bundle".

Two other knobs worth setting at the same time:

```yaml
skills:
  creation_nudge_interval: 15   # prompt to write a skill after N tool-heavy turns
```

The nudge matters more than it looks. The workflows in this kit exist because
they were written down the moment they were worked out. Without the nudge, the
lesson dies with the session.

## How the cut in this kit was chosen

`config/disabled-skills.txt` holds 69 names, removed for one of four reasons:

1. **Wrong input type.** Document, spreadsheet and office-file tooling (`docx`,
   `xlsx`, `pdf`, `nano-pdf`) — an orchestration agent reads markdown and code.
2. **Wrong subsystem.** Apple/macOS-only skills, smart-home, chat-app bridges,
   calendar and meeting pipelines.
3. **Generation, not orchestration.** Image/audio/video/music generation,
   3D-scene tooling, infographics. These are project work, not agent work.
4. **Bound to one machine.** Anything whose instructions only make sense on a
   particular host or with a particular vendor account.

Nothing was disabled because it is bad. The test is simply: *would this skill
ever be the right tool for a task this agent is asked to do?*

## Trimming your own

Do it by evidence, not by vibes:

```bash
# What has actually been used? (Hermes keeps a usage ledger next to the skills)
sort -t: -k2 -rn "$HERMES_HOME"/skills/.usage.json 2>/dev/null | head
```

If a skill has no uses across dozens of sessions and its domain is nowhere in
your work, disable it. Keep the list in a file you commit — the same discipline
as the rest of this kit — so a rebuild reproduces it rather than re-deciding.

Rules of thumb:

- Keep skills that encode **how you verify things** (`premise-measurement`,
  `ground-truth-probes`, `project-triage`) even if rarely invoked; they change
  behaviour rather than adding options.
- Keep the **delegation spine** (`opencode-coding-agent`,
  `delegated-project-protocol`) if you use background runs at all.
- Disable anything **duplicated** by a tool you already have. Two overlapping
  skills double the chance of picking the stale one.

## After changing the list

Config changes reach new sessions immediately; a running gateway keeps the old
config in memory until restarted. Restart from a shell **outside** the gateway
process — a gateway cannot restart itself, it is blocked and self-terminates.
