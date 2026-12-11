# Router capability check: when the pain is 429 churn, not model choice

Symptom this file addresses: several keys on one provider, but requests still fail
or stall instead of rotating; or failover to a second provider is unreliable. That
is a ROUTER defect, and it is fixed by configuration, not by buying a different
subscription.

## What a sufficient router must do

- **Per-deployment RPM bucket, enforced proactively.** The router must count
  requests per key and hold traffic back *before* the limit is hit. A router that
  only reacts to a returned 429 converts a smooth key pool into a retry storm.
- **Key pool = multiple deployments of one model name.** N keys under the same
  model alias give rotation for free; label them so a benched key is identifiable.
- **Cooldown on failure** (`cooldown_time`, a repeated-failure count, a failure-rate
  threshold) so a key that just 429'd or 5xx'd is parked rather than retried
  immediately, including 5xx from an unstable upstream.
- **Fallback chains** expressed as model-group → backup groups, so a tier (cheap
  burst pool → mid provider → premium) is declared once in config instead of in
  every caller.
- **Env-var indirection for keys** (`os.environ/NAME` style) so the config can be
  committed without secrets.
- **An OpenAI-compatible surface** so existing clients point at it unchanged.

## Piloting it

- Mount the router as an L2 *in front of* the gateway the user already runs; do not
  replace a working primary in one step. Move one virtual model / one caller at a
  time and keep the old path live until the new one has real traffic behind it.
- Verify the claimed behaviour rather than trusting the feature list: check whether
  the router tracks remaining RPM autonomously (counter / token bucket) or only
  reacts to errors, and check whether cooldowns survive a restart.
- Check the gateway's own changelog/release notes before blaming a provider: a
  maintained gateway picks up upstream API changes (new required headers, auth
  tweaks) quickly, and "the provider is broken" is often "the gateway is a version
  behind".

## Before proposing a new router, audit the one already running

The user's gateway is frequently ALREADY a LiteLLM alternative, and a release or
config change — not a new deployment — is the whole fix.

- Hit the gateway's own status endpoints first. Many expose version state
  (`GET /version` style, returning app/version/latest/update_available); an
  `update_available: true` turns "add a layer" into "bump the binary".
- **Search the brand name to find the upstream project, not a product page.** A
  self-hosted gateway is usually an OSS release, and its current feature docs live
  in that repo (e.g. a gateway branded `llm-gateway` is `ACME/LLMGateway`). The
  operator's own docs site then carries the per-feature pages: rate limits, key
  rotation, failover, virtual models.
- Check the same question on the client side: the agent may pool credentials for
  one provider natively (Hermes: `agent/credential_pool.py`, config key
  `credential_pool_strategies`) — cross-PROVIDER pools are a separate and
  not-yet-shipped capability, so single-provider key pools need no proxy at all.
- Features that close the 429-churn gap when present: multi-key rotation that is
  session-sticky (keeps prompt caches warm while spreading load), rate limits
  scoped to user-path / provider / model with per-window request and token
  counters, a saturated provider treated as an unavailable target (load balancing
  and failover route around it instead of the caller getting a 429), virtual-model
  aliases with round-robin or cost-based selection, and failover with circuit
  breakers.

## Every gateway needs a model/price registry — compare HOW it is sourced

A router that prices requests must get a model→price table from somewhere. The
honest comparison is the source, whether a stale table can affect ROUTING, and the
override knob:

| Sourcing | Can a bad table break routing? | Typical override |
|---|---|---|
| Fetched at startup from the project's GitHub `main`, cached to disk | No — the map is consulted after the response, so a stale one yields $0 spend and "not mapped yet" rather than failed calls | pin the local bundled copy; point the map URL at your own file; per-deployment price overrides |
| Downloaded from a vendor CDN on a timer, held in memory | Not documented as blocking; unknown ids can still be rejected by allowlists | override the pricing URL and the sync interval |
| Community registry sync (models.dev-style) | Estimates only; routing is channel-based | env toggle / management UI |

Three rules follow:

- Never accept a diagnosis that does not separate "the pricing table is stale" from
  "the gateway cannot serve requests". They have different fixes and only the
  second is an outage.
- A custom pricing file usually must be a fork of the FULL upstream file, not a
  small file of your own models — a short file fails validation and silently falls
  back to the bundled copy. If you override at all, alert on which source actually
  loaded.
- Provider model discovery (calling a provider's `/v1/models` through the gateway)
  is real but usually limited to a fixed provider list plus a wildcard deployment,
  so the user's own custom OpenAI-compatible upstreams are typically NOT covered.
  Do not promise live discovery for them.

## Shortlist shape when a second gateway really is wanted

Score candidates on: language/form factor (a single static binary is the lowest
upkeep), whether multi-key pools are first-class, whether consecutive-429 rotation
is error-CLASSIFIED (rotate on 429 with backoff because quotas are often
account-shared; treat 401/402/403 as a dead key with no backoff; retry 5xx on the
same key), virtual-model aliases, session affinity, and the infrastructure it drags
in (a default of SQLite and no Redis beats Postgres+Redis for a LAN).

- Prefer the incumbent unless it lacks one of the axes above; a working primary is
  worth more than a faster binary.
- Check the candidate's recent commit cadence and whether its repository is
  ARCHIVED before recommending it — a quiet-but-alive project and an abandoned one
  look identical in a feature list.
- Vendor-published benchmark comparisons between gateways are marketing; quote them
  as vendor claims, never as measured fact.
- Specialist pool managers (multi-credential schedulers with weights, cooldown,
  blacklisting, session affinity) are a different product shape from a routing
  gateway: pool-first tools win on lifting per-key rate limits, while aliases and
  cross-provider failover belong to the gateway. Pick per axis.

## Reporting it

State plainly which of the two fixes each finding needs — a routing/config fix, or
money — because they have different costs and the user is deciding on the latter.
