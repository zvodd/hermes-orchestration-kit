# Agent hardening — bounded-but-powerful profile (Hermes + Control Broker context)

Reference for locking down a powerful agent (Hermes or a bespoke broker) while
keeping it useful. Distilled from source-grounded research into Hermes' own
knobs plus the 2026 agent-sandboxing literature. All Hermes knobs verified
against this install (/opt/hermes sources).

## Design doctrine (applies at any layer, harness or broker)

1. **Identity**: agent = its own principal; no standing cloud creds; creds die
   with their lease (dynamic/OIDC short-lived, not .env files).
2. **Gate placement**: evaluate policy at plan/creation time, never post-fact.
   A decision engine the agent can route around is not a gate — enforce at the
   network/OS layer, not by prompt-level allowlists (indirection defeats
   app-level checks; subprocesses are invisible to them).
3. **Never mount docker.sock anywhere agent-reachable** — it is host root.
   Secure the control plane; microVM (Firecracker-class) or gVisor/Kata for
   untrusted generated code; plain containers only for reviewed/trusted code.
4. **Nothing irreversible without approval**: PR-first GitOps (reconciler is
   the only cluster writer, humans merge); pinned-plan IaC apply (the approved
   plan file, byte-identical, never a re-planned apply).
5. **State hygiene**: write-blocks outside the workspace; agent cannot edit
   its own config/approval layers; immutable append-only checkpoints; supply-
   chain scans on anything the agent installs (registry skills = gun-shaped).
6. **Blast-radius caps**: platform-authored defaults (Terraform modules, KRO
   ResourceGraphDefinitions, Gateway API role personas) so the agent
   instantiates pre-shaped nouns instead of improvising raw YAML; budget
   guards reject before resources exist; sandbox TTLs.

## Hermes knobs that already exist (verified in /opt/hermes)

- `approvals:` block — `mode: manual|smart|off`, `timeout`, `cron_mode` /
  `single_query_mode` / `unattended_mode` (default deny = fail closed),
  `smart_policy` (extra guardian rules, cheap policy extension), `deny:` globs
  (NEVER bypassable — evaluated before yolo/container fast paths),
  `command_allowlist: []` (permanent always-approve; add patterns deliberately).
- Filesystem write guards: hard deny of /etc, /boot, docker.sock and Hermes'
  own config.yaml; approve-once gate on AGENTS.md / CLAUDE.md / .hermes/
  (extend via `protected_instruction_extra_patterns`).
- Egress: iron-proxy default-deny firewall (`proxy.enabled` +
  `enforce_on_docker: true`), strips sandbox API keys and swaps at the
  boundary; SSRF guard blocks metadata IPs always.
- Delegation: `max_spawn_depth`, `max_concurrent_children` (set EXPLICITLY —
  only floors are enforced, no ceiling by default), `child_timeout_seconds`,
  subagents auto-deny dangerous commands by default.
- Runaway stoppers: iteration budget 250, tool budgets, code_execution
  timeout, `cron.allow_agent_scheduling: false`, skills_guard hard-blocks
  dangerous plugin/skill installs even with --force.

### Gaps to route around (broker's job, not Hermes config's)

- No positive terminal command allowlist — only deny + smart mode. Use a
  `hooks.pre_tool_call` shell matcher as the workaround (hook JSON may
  block/allow per call, and may call `request_tool_approval` to escalate
  deliberately to the human gate; honors unattended fail-closed).
- **Local backend has no egress firewall** — execute_code on the host can hit
  the network; iron-proxy covers Docker/SSH/Modal only. An external broker's
  egress proxy must be the authoritative layer when anything runs outside
  Docker.
- No declarative per-agent terminal backend split (subagents share the
  parent's environment by design; `register_task_env_overrides` is unofficial).

## Ready-to-paste bounded profile (config.yaml)

```yaml
toolsets:
  cli: [web, terminal, file, skills, todo]
approvals:
  mode: smart
  cron_mode: deny
  single_query_mode: deny
  unattended_mode: deny
  smart_policy: "Always ESCALATE any command touching ~/.hermes, /etc, git remote mutations, or docker run --privileged."
  deny: ["git push --force*", "sudo -S*", "curl * | sh", "docker run * --privileged*", "rm -rf /*"]
terminal:
  backend: docker
  docker_mount_cwd_to_workspace: false
  docker_run_as_host_user: true
  home_mode: profile
delegation:
  max_spawn_depth: 2
  max_concurrent_children: 4
  child_timeout_seconds: 1800
  subagent_auto_approve: false
security:
  tirith_fail_open: false
  allow_lazy_installs: false
  protected_instruction_files: true
browser:
  restrict_evaluate: true
proxy:
  enabled: true
  enforce_on_docker: true
code_execution:
  timeout: 300
  max_tool_calls: 50
```

Rich-browser rule (NVIDIA red team): optional `browser.restrict_evaluate` is
opt-in default-off — enable it whenever the agent drives a browser at all.

## Brokering pattern: credentials with USE but not POSSESSION

- Broker/proxy holds the real secret; agent traffic carries an opaque
  placeholder; credentials are injected on the outbound leg for allowlisted
  destinations only; responses scrubbed so echoed secrets never come back.
  (Convergent design: Daytona Secrets, Hermes iron-proxy, Anthropic Managed
  Agents credential proxy, Browserless Authenticated Profiles + Autologin.)
- Git: broker wires the remote/token at session init or pushes on the
  agent's behalf; agent never handles deploy tokens.
- Browser: login state lives server-side (CDP against an already-logged-in
  session); agent gets the wire, not the password.
- Shell: short-TTL signed SSH certificates instead of long-lived keys.

## Fail-side defaults

- Approval timeout must fail-closed (deny); long timeouts on chat platforms.
- Kill switch test: revoking the agent's credential/role must stop in-flight
  work in <1 minute; credential issuance halts before processes are killed.
- Immutable audit records, readable by owner; agent can read only its own ops.
