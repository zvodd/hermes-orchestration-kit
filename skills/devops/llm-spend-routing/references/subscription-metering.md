# Subscription metering (Claude Pro/Max through a harness)

Topical depth for subscription limits. Source: Nous's plugin catalog page for the Claude
subscription plugin, which documents its own measurements. Anthropic has not documented the
weighting, and it can change. Re-measure before quoting a number as current.

## What the meter keys on

- Claude Code tags each request with a caller name. Subscriptions meter the 5-hour window
  by that name.
- `claude -p` (scripted use) defaults to the name `sdk-cli`, which draws the window about
  2x faster per token than the interactive CLI or a client's own name.
- The Hermes plugin sends the name `hermes-agent` and overwrites any inherited name.
  Nous measured the same work at about 1.7x less window use under `hermes-agent` than under
  `sdk-cli`.

## Rates, plain form

| Path | Window use per unit of work |
|---|---|
| Interactive Claude Code in a terminal | about 1.0 (baseline for this table) |
| Hermes plugin (`hermes-agent` name) | about 1.7x the interactive rate |
| Scripted `claude -p` / `sdk-cli` name | about 2x per token (the plugin no longer uses it) |

Compared directly, the plugin meters at the `claude -p` rate, and interactive use is
metered at about 0.58x that rate. Plan for roughly 60% of interactive Claude Code's
throughput per 5-hour window.

## Token count vs meter

- Nous saw Hermes send about 0.6x the tokens native Claude Code sends on identical coding
  tasks. That partly offsets the rate difference. The docs give no clean net figure, so
  the real cost for one user is unknown until measured.
- To measure: run one real task, read Hermes's `/usage`, and compare with Claude Code's
  `/cost` on the same task.

## Plan and account rules

- Pro: Fable models bill to usage credits from the first request. Max includes Fable up to
  about half of weekly limits.
- Turn off extra usage in the Claude account to stop overage billing. The plugin adds no
  spending cap, and the cost Hermes shows is a list-price estimate, not the plan charge.
- Hermes needs version 0.21.4 or newer for the plugin.

## How to explain this to the user

- Lead with what it means for their limit, in plain words: "Hermes uses about 1.7x as much
  of your 5-hour limit as Claude Code's terminal does for the same task."
- Do not present the 1.7x as a token multiplier. It is a weighting of the window.
- Do not present the 0.6x token figure as a cost saving without the caveat above.
