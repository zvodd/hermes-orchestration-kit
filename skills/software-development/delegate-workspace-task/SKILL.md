---
name: delegate-workspace-task
description: Use when running or steering agents in a CUA workspace.
version: 0.3.0
author: Hermes Agent
license: MIT
metadata:
  hermes:
    tags: [delegation, talos, cua, workspaces, cliproxy, agents]
    related_skills: [code-task-delegation, agent-desktop-containers, talos-cluster-ops, termctl]
---

# Remote agent workspaces

## When to Use

The node is Hermes's **execution plane**: Hermes plans, briefs and verifies on the box that
holds its state, and the work that has to actually *run* is placed here. This skill owns that
placement — which workspace or pod, which files go in, how the result comes back; the harness
choice is `code-task-delegation`.

Start here for any agent that needs a Talos workspace, its files, tools, or desktop. Load only the specialist reference needed for the next step, not the whole stack.

## Pick the execution path

| Need | Path | Load if needed |
|---|---|---|
| Another Hermes thinker or local worker | `delegate_task`; no Talos placement argument | `code-task-delegation` for harness choice |
| Bounded CLI task on Talos | Run the harness **inside** the chosen pod; use `kubectl exec` for short jobs, structured harness output for status | `codex`, `antigravity-cli-harness`, or the specific harness docs |
| Live CLI steering on Talos | CUA `ProcessService` provides guest PTY bytes; workspace-local `termctl` provides readable screen snapshots for a session it owns | `termctl`; `cua-spacesd-api.md` in `agent-desktop-containers` |
| AutoClaw or other visible app | Use the local CDP adapter when available; CUA for desktop state, login, and human takeover | `autoclaw-cua-workspace-setup.md` in `talos-cluster-ops` |
| Pod, image, networking, or mount problem | Check the live workload and its actual container | `talos-cluster-ops`; `agent-desktop-containers` for image/design details |

**One agent per workspace, and its model route stays inside its own harness.** GUI work runs on
the CUA desktop (AutoClaw, its own subscription); CLI work runs the chosen harness *inside* the
pod. Do not stand up a model gateway (CLIProxyAPI and friends) to serve our subscriptions into
DSH, pi or another harness — the harness owns the tools and the gateway only moves tokens, at
the cost of a live service holding OAuth stores and manual callback plumbing. If worker
placement is not the problem, the harness choice belongs to `code-task-delegation` and the run
happens on the Hermes box.

Hermes owns planning, dispatch, and independent verification. Do not switch the shared terminal backend or fall back to a local checkout silently. CUA GUI streaming, native guest process execution, and model inference are different interfaces. A fully remote Hermes worker requires a separate Hermes process/config; do not assume the built-in delegation tool already does that.

## Giving an in-pod harness a model route (measured 2026-11-20)

When the work runs inside a workspace pod, the pod usually **cannot reach a proxy on the Hermes
host** (node → `172.16.14.x` times out, no return route), so `hermes proxy` / localhost:8645 is
unusable from in there. Two shapes work:

- **Bridge the token, not the service.** Mint the bearer on the Hermes side (poking `hermes proxy`
  refreshes the OAuth one), then ship it into the pod as a 0600 file for the run and hand it to the
  harness as an env var. Keep the blast radius small: short-lived and narrowly scoped (the Nous
  inference bearer is `inference:invoke`, ~1h). Re-mint every round; never persist it.
- **Pick the harness by what the endpoint speaks, and test it — do not assume.** Measured against
  `inference-api.nousresearch.com`: it serves **`/v1/messages` (Anthropic) natively**, so **Claude
  Code** works (`ANTHROPIC_BASE_URL` + `ANTHROPIC_AUTH_TOKEN` + `ANTHROPIC_MODEL`, run as a
  **non-root** user — Claude Code refuses root, so `runuser -u <user> --`). **codex-cli 0.170 does
  not work**: it dropped `wire_api = "chat"` (responses-only now) and its Responses payload sends
  tool type `"namespace"`, which the gateway rejects with
  `400 tools: unsupported tool type "namespace"`. A Responses-API endpoint existing is not enough —
  probe one real turn before designing around a harness.

## Round-loop hygiene (all measured, all cost real time)

When the same workspace runs a repeating round (cron-driven or otherwise), the failures that matter are
the ones that make a round *look* fine:

- **Stage every script the round uses, every round — not just the runner.** Copying `round.sh` and the
gate but not the exporter left a stale exporter in the pod for hours; it silently republished builds
that were dead. If a script is versioned in the orchestrator's repo, it must be pushed into the pod on
EVERY round.
- **Delete the previous round's result files before launching.** Otherwise a round that dies before
  writing a report is "verified" against a report from hours earlier — five wedged rounds each looked
  successful while publishing nothing. Distinguish "no report" from "old report" explicitly.
- **A round must not dirty the tree it commits from.** A step that rewrote a tracked config
  *after* the commit left the working tree modified, and the next round's `checkout -B <branch>
  origin/<base>` aborted: `error: Your local changes to the following files would be overwritten by
  checkout`. Five consecutive rounds did nothing. Do side-effecting steps *before* the commit (so their
  output is committed) and flush tracked modifications at round start, naming what was discarded.
- **Mark jank rounds WIP — don't hide them and don't block them.** A round that fails its own gate, or
  whose driver DIED rather than running out its budget, still commits, but with a `WIP:` subject prefix
  and a body naming the reason (gate rc / harness rc), `status: committed-wip`, and `wip: true` in the
  report — so `git log --grep='^WIP'` finds every unverified round at a glance. Budget exhaustion
  (harness rc **124**) is the *normal* end of a full round and is NOT jank; only an unexpected rc is
  (measured: a round committed 40 files with `gate_rc=1, harness_rc=1` — a driver that died mid-work —
  and the loop reported it as plainly "committed"). Blocking the commit instead would throw away work
  the next round could finish; presenting it as clean would poison a playtest.
- **A branch switch invalidates Godot's class cache — a false "parse error" looks like broken code.**
  `.godot/` is gitignored but holds `global_script_class_cache.cfg`. Switch or merge branches so the tree
  gains a new `class_name` while the cache still lacks it, and every script referencing that class fails
  with `Parse Error: Could not find type "X" in the current scope` — which reads exactly like a merge
  that broke the build. Measured: a merge was suspected of breaking boot; the file WAS present and
  tracked on both branches, the cache simply had 0 entries for the class, and `rm -rf .godot` +
  `godot --import` flipped GATE3 from FAIL to PASS with error_lines back to 0. After any branch switch
  or merge in a Godot repo, delete `.godot/` and re-import before believing a parse error — and before
  blaming a merge. (Rounds switch branches every round, so this is a round-loop hazard too.)
- **Run git as the same user the round runs as — root leaves damage that reads like corruption.**
  As root, git ignored the workspace user's `<home>/.git-credentials` (`could not read Username for
  'https://...'`), and worse, it left **root-owned objects in `.git/objects`**, after which every later
  round by the unprivileged user failed to commit with `error: insufficient permission for adding an
  object to repository database .git/objects`. Measured: nine root-owned object files were enough to
  block all commits on that repo. Files written in with `kubectl cp` land as root the same way and the
  workspace user cannot stage or overwrite them. Use `runuser -u <user> -- env HOME=<home> git …`, and
  after ANY admin git or file write into a workspace repo, reclaim ownership:
  `chown -R <user>:<user> <repo>/.git` (plus the files you added).
- **A round step that SKIPs is not a round failure — verify the ARTIFACT, never the status line.**
  An exporter/helper that bails early with exit 0 for a project it cannot classify yields `rc=0`, a
  normal-looking report and **no release, every round**, indefinitely. Measured: an Android exporter
  assumed the repo root was the Godot project root and skipped a repo whose project lives in a
  subdirectory; nothing surfaced for hours because the round's own rc was clean. Require the skip
  reason in the round report, and confirm a round by fetching the published artifact (a release whose
  tag points at the built SHA), not by its exit code or its summary line.
- **Your own load is part of the round's environment.** A model smoke test, probe or extra agent
  hitting the same provider while a round is live draws the same fair-share `429` and kills the ROUND
  (harness rc non-zero minutes in, WIP commit) — which reads as the round's own defect. Check whether a
  round using that model is in flight before probing it, or probe a different model.
- **Standing orders reach a worker through the BRIEF; a repo's `AGENTS.md` write is approval-gated.**
  Ownership/chown, no-generated-junk-commits, class-cache and gate-honesty rules belong in the brief the
  worker is told to read, and codex/pi pick up `AGENTS.md` natively if the owner approves one. An
  `AGENTS.md` write is blocked without explicit consent (silence is not consent) — put the text in the
  brief and ask the owner; never smuggle the same content in through the shell.
- **Prove the tree can be recovered, not just that the fix reads correctly**: dirty a repo the way the
  failing step did and run the recovery fragment; require the dirty count to go to 0.

## Handoff checklist

1. **Pin the job:** workspace and current pod, repo and base SHA (including dependency repos), owner-approved model and billing route, brief and explicit input/output paths, timeout, and one or two checks that can fail. Use workspace-relative paths in the brief.
2. **Stage only what is needed:** fetch tracked source by Git into an isolated job worktree under the persisted projects mount; verify SHA and cwd. Transfer non-Git inputs explicitly (`kubectl exec -i` for small files, a staged archive with manifest for larger handoffs), verify hashes, and keep job inputs uncommitted. Stage inside the worktree when the harness cannot read external paths. Never sync HOME, auth files, or caches as a substitute for listing inputs.
3. **Run and own the job:** pass `-c workspace` for these deployments, pin pod identity for the attempt, and use a restricted worker. Do not copy a kubeconfig, forge admin credential, or proxy management key into the workspace. The existing Godot desktop pod is privileged for GPU support and `cua` has passwordless sudo; a worktree is not containment. Don't queue arbitrary unattended work there without a suitable worker environment.
4. **Collect and verify:** retrieve the diff or authorized branch commit and named logs/artifacts. Rerun the relevant check yourself. For a visual Godot task collect a real frame from the job checkout; headless import is not visual proof. Hermes owns integration and publishing.

## Proven baseline and limits

- `bash $HOME/proj_workspaces/deploy/tools/probe-remote-handoff.sh` exercises attachment upload by hash, guest uid/cwd, artifact return, and exit-status propagation without a model or repo modification.
- The native CUA process probe verifies stdin, PTY resize, exit status, and signals. It does **not** verify reconnect from the controller or session survival after disconnect.
- `kubectl exec` is not a durable runner. For long work, require a workspace-side supervisor with a stable run ID, persisted status/logs, timeout and cancellation. On disconnect reconcile the old ID before retrying. Do not claim this job lifecycle or a full Pi/DSH run is already deployed.
