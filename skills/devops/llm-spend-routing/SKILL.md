---
name: llm-spend-routing
description: "Use when picking LLM subscriptions or routing agent spend."
version: 1.0.0
author: Hermes Agent
license: MIT
metadata:
  hermes:
    tags: [LLM, Cost, Routing, Gateways, Subscriptions]
    related_skills: [opencode-coding-agent, hermes-config, premise-measurement]
---

# LLM Spend & Route Planning

Audit every route live, classify lanes by meter, then propose a cost-ordered
waterfall that fits inside the budget ceiling the user stated.

## When to use

- "Is this subscription worth it / should I renew X?" — evaluating plans, credits,
  free tiers or stealth models against what the user already pays for.
- "Can I still use model Y?" after a plan lapsed, a key went dry, or a free model
  changed.
- Splitting agent traffic across providers/gateways, or fixing 429 churn and
  unstable failover.

## Procedure

1. **Inventory the routes, not the brands.** The reachable set comes from the
   user's own config, not from memory:
   - `config.yaml` → `custom_providers:` gives each route's `name`, `base_url` and
     model ids. Keys in the file may be redacted, so resolve the real key from the
     agent credential store (`~/.local/share/opencode/auth.json`, `~/.pi/agent/`,
     a project `.env`).
   - The user's gateway (a multiplexer such as `llm-gateway`) usually fronts several
     upstreams. The SAME model id can resolve to different upstreams depending on
     the route, so a route is (base_url + key), never the model name alone.
   - Enumerate `/v1/models` on EACH route; never carry ids from one route to another.
     Gateway ids are namespaced by the gateway (`Vendor/model-short`), while the direct
     upstream usually serves the bare id — so a prefixed id 404s when pinned against the
     vendor's own endpoint.
2. **Probe every (route, model) pair you intend to rely on** with one tiny
   completion — `scripts/probe-routes.sh` does a whole list and classifies each
   verdict. Docs and dashboards lag the service; a probe costs seconds and is the
   only ground truth.
3. **Classify each lane by its LIMIT TYPE**, not its brand — see the meter table
   below. The limit type, not model quality, decides where a lane belongs in the
   waterfall.
4. **Read the terms page for the exact grant** behind any "free" claim: allowance,
   covered model list, reset clock, rollover, expiry window, whether it runs only
   during promos. Quote the condition in the plan.
5. **Report, then propose.** Deliver (a) a verified status list of what works and
   what is dry right now, (b) a numbered lane-by-lane waterfall — cheapest/free
   first, metered last — with which workload class each lane takes, (c) the total
   against the stated ceiling, (d) one recommendation plus the runner-up and the
   trade-off between them.
6. **Prefer the smallest change.** Recommending a new subscription when an existing
   route already serves the same model is a money error; the pitfalls below exist
   to prevent exactly that.

## Meter taxonomy (place lanes by this)

- **Subscription bucket** (monthly dollar/token allowance, per-model caps, plus
  5-hour / weekly / monthly sub-limits) — sustained agent work; the sub-limits,
  not the headline allowance, are what a long run actually hits.
- **RPM-capped / per-day free quota** — bursty tool loops and cheap-class work;
  pool multiple keys to raise the burst ceiling.
- **Energy-metered** (pay per Wh of GPU energy) — cache-heavy, long-context,
  single-strong-model orchestrator traffic. A small high-activation model can cost
  MORE per unit of work than a flagship on this meter; compare per workload, not
  per token.
- **Prepaid credits / pay-as-you-go** — overflow and one-off heavy jobs.
- **Free promo / stealth ids** — first lane, biggest volume, zero cost, but check
  the expiry and whether the id is gated to one client.

## Pitfalls

- **A dry key is not an unavailable model.** Billing errors are per-KEY: a direct
  key can be out of funds while a gateway the user already runs serves the same
  model fine, and the reverse. Test every configured route before advising a
  renewal. Read the error string — billing vs plan-denied vs wrong-transport are
  three different findings (see `opencode-coding-agent` rule 24).
- **Per-model buckets.** One dry or rate-limited bucket says nothing about the
  neighbouring ids; probe each id. Likewise `-free` does not imply one access
  class — some free ids are client-gated, others answer any OpenAI-compatible
  client.
- **A model id is route-scoped.** `model_not_found` on a route whose key is fine is
  usually a namespace mistake, not a retired model: the gateway's prefix belongs to the
  gateway. Diff the two `/v1/models` listings before concluding an id is gone, and pin
  bare ids on direct routes.
- **A "free daily allowance" is usually promo-window only.** Terms pages describe
  such allowances as running *during promos*, covering only the models listed on
  the dashboard, resetting at 00:00 UTC, non-rolling. Present it as upside in a
  plan, never as a guaranteed floor.
- **Distinguish plan choice from routing quality.** 429 churn, poor failover and
  missing key rotation are gateway/router defects, not reasons to buy a different
  subscription. See `references/gateway-routing.md`.
- **Scripted and interactive use are metered differently.** Do not route scripted harness
  traffic through a pty or wrapper to get the interactive meter rate. It disguises automated
  use as a person, which is a terms and account-flag risk, and the meter is designed to tell
  them apart. Offer the legitimate levers instead: cheaper models, the API-key route, or
  using the harness only for light work.
- **Re-probe every time.** Free ids, plan model lists, prices and limits change
  weekly; last month's conclusion is not evidence today.

## Reporting preferences (this user)

- The budget ceiling is stated up front — the recommendation must total under it,
  and the arithmetic must be spelled out (lane → cost → running total).
- Verified numbers with the probe result behind them; no paraphrase of marketing
  copy, and never present a doc-derived claim as a tested one.
- Numbered lanes and one clear recommendation, with the runner-up and when to pick
  it instead.
- Ask before substituting a provider or model; the spend is theirs.
- Keep it tight: status, waterfall, total, recommendation. No narration of how the
  research was done.
- Explain limits in plain words first: say what it means for the user's limit, then the
  number, with no unexplained jargon or multipliers. If the user says they don't follow a
  number, restate it in one sentence about their limit rather than adding detail.
- Do not frame a plan as a cost saving when the sources show a multiplier that cancels it out.
  Say the net is unknown and give the one-step measurement that settles it.

## Support files

- `scripts/probe-routes.sh` — probe a list of (route, model) pairs with one tiny
  completion each and print a classified verdict per pair.
- `references/subscription-metering.md` — how subscription windows are weighted by caller and
  path (scripted vs interactive), the plugin's measured rates, and plan rules. Read before
  advising on a Claude subscription's limits.
- `references/gateway-routing.md` — what a router must do to fix 429 churn and
  key-pool rotation, how to audit the gateway already running (version endpoints,
  upstream OSS project, feature axes), how each gateway sources its model/price
  registry, and how to shortlist a second one without a big-bang swap.
