# Hermes Agent — Orchestration Starter Kit

A package of configuration, skills and protocols for turning a stock
[Hermes Agent](https://hermes-agent.nousresearch.com/docs) install into an
agent that **delegates long work to coding agents, verifies what they produced,
and reports back in a form a human actually reads.**

## How the setup is shaped

One agent thinks; one small node executes. Hermes runs where its state lives — a
persistent home on the storage host — and has **no container runtime of its own**. So
the K8s node is its execution substrate: a slave server in the useful sense. It holds no
opinions about who calls it, it is cheap to rebuild, and its job is to run what the agent
stages.

```
you  ⇄  Hermes  — plan · brief · verify · publish     control plane: state, skills, memory, cron
             │  kubectl · files · git
             ▼
      one small K8s node                              execution plane ("the slave")
             ├─ staging deployments   an app under development, with a real URL to playtest
             ├─ dev workspaces        disposable CUA desktops / build pods a worker drives
             └─▶ one wildcard front door: <name>.<your-zone> · file share · dashboard
```

Two consequences shape every skill in here:

- **Nothing is staged until the user can open it.** Putting an app on the node means a
  Deployment + Service named after the app, reached through the front door — not a
  `localhost` port on the agent's box, which the user's browser cannot see anyway. The
  node gives it a name, a certificate and a place to survive the session.
- **Work that has to run happens on the node, not in the chat.** A coding harness gets a
  workspace (or a pod) with a real toolchain and its own disk; Hermes briefs it, watches
  it, verifies the artifact and publishes. That is the delegation loop in `docs/02`,
  and `deploy/` is what the node actually runs.

Six things, in order of how much they matter:

1. **A lean skill set.** Hermes ships a large bundled skill library. This kit
   disables the chat/docs/media/ops noise and keeps the delegation + dev +
   forge + research spine. Disabling is a first-class config feature
   (`skills.disabled`) — nothing is deleted. → `config/disabled-skills.txt`,
   `docs/01-lean-skill-set.md`
2. **A delegation protocol.** Plan → brief → background run → mandatory review →
   revision loop, with the exact shapes that make a delegated run reviewable.
   → `skills/autonomous-ai-agents/delegated-project-protocol/`
3. **Markdown reports instead of raw dumps.** A session log is an archive; the
   deliverable is a compact `.md` digest. → `scripts/session_summary.py`,
   `docs/03-reports-and-cron.md`
4. **Cron that only speaks when something changed.** Deterministic monitor
   scripts gate the check-in job, so an unattended run does not spam the chat.
   → `scripts/check-run-status.sh`, `scripts/watch-for-output.sh`
5. **Memory with a spine.** A dozen conventions that stop the agent scattering
   files, silently switching models, or sleep-polling a chat to death.
   → `memories/*.seed.md`
6. **A reference architecture, and the recipes it runs on.** The topology all of
   the above assumes — agent host → one small K8s node → host-name front door →
   driveable container desktops (CUA + a phone client) → operator surfaces
   (dashboard, file share, doc site) — with a component→skill map and the
   capability probes that decide designs. → `docs/05-reference-architecture.md`,
   `deploy/`

## Before you start (manual, one-off)

`install.sh` copies files; it cannot create accounts or provision a server. Have these ready:

- [ ] **a server for Hermes** — a container on a homelab box, NAS or small VPS, with a
      persistent home directory
- [ ] **a forge account for the agent** (Gitea or GitHub) and an API token for it
- [ ] *optional:* **Kyllene** (https://kyllene.app/) on your phone, pointed at your dashboard
- [ ] **a Talos Linux server** (single-node K8s) — this is the execution plane the kit is built
      around; without it you have the skills, not the setup

### 1. Where Hermes runs: its own server, reached with Kyllene

Run `hermes-agent` and its gateway on a **separate machine from the code it works on** — a
container on a homelab box, NAS or small VPS is the usual shape. It wants a persistent
`$HERMES_HOME`, outbound network, and `kubectl`; it should not live on the workstation you
also edit on, because the point of the setup is that the agent keeps working when your laptop
is closed. (This install does exactly that: the agent is a container on a storage box, and
the K8s node it stages onto is a different machine again.)

Serve the gateway's dashboard (`hermes dashboard`) on a URL you control, and reach it with
**Kyllene — https://kyllene.app/** — the free, open-source Hermes client for Android (with
Wear OS and desktop builds): chat, approve commands, follow a run, one model per chat. It
connects straight to your dashboard over Wi-Fi, Tailscale or https, the same way Hermes
Desktop's "remote gateway" mode does; there is no Kyllene server and no account. It handles
a dashboard username/password, SSO/OIDC browser sign-in, and Cloudflare Access with a
service token.

Nothing in this kit depends on Kyllene — a browser or Hermes Desktop works fine — but it is
the recommended way to approve what the agent is doing when you are not at a desk.

### 2. A git forge the agent can push to — with its own account

The kit was built against **Gitea**, but any forge with an API token works. This part is
manual and is done once, by you, before the first publish round:

1. **Run the forge** (a container and a database is enough) and put it behind the same TLS
   proxy as everything else — e.g. `https://git.<your-zone>`. Give it a DNS name you can
   reach from the agent host.
2. **Create an account for the agent, separate from yours.** It pushes as itself, so a bad
   push is attributable and its access is revocable without touching your account. Add it
   as a collaborator on the repos (or a member of an organisation) it should reach.
3. **Generate an API token for that account** (Settings → Applications → Generate token).
   Repository read/write is the baseline; add user/admin scope only if the agent must
   create repos. Note that **push-to-create is off by default** in Gitea — either
   pre-create the repos or grant the scope that can create them.
4. **Give the token to Hermes**: set `GITEA_API_TOKEN` in `$HERMES_HOME/.env` (a key in
   `config.yaml` ends up in dumps and chat; the env file does not). Record the forge URL
   and the remote shape once, e.g. `git@git.<your-zone>:<owner>/<repo>.git`.
5. **SSH is optional.** HTTPS + token is enough for push; add the agent's public key to the
   forge account only if you prefer SSH remotes.

Why this is a prerequisite rather than a detail: every publish round ends in `git push`,
and the review step of the delegation loop reads the repo, not the chat. Without a forge
the agent can still work — but nothing it makes survives the session.

### 3. A Talos Linux server to run things on (required)

This is not a nice-to-have. The kit's whole claim is the loop — stage an app so the operator
can open it, and put delegated work in a workspace that has a real toolchain and a disk —
and **both halves of that loop happen on the node**. Take it away and what is left is a skill
library and a config posture: useful, but not this setup, and nothing the agent builds outlives
the shell it was built in.

The execution plane is **one Talos Linux machine** — a small bare-metal box or VM (4 vCPU /
16 GB class) booted from a Talos image, given a machine config, and running as a single-node
Kubernetes cluster. The recipes and the `talos-cluster-ops` skill are written against exactly
that: `talosctl` for anything node-level, the control-plane taint on every workload, no
StorageClass, and a local registry on a NodePort.

If you are only after the delegation/reporting protocol, the skills do install without it —
that is the one legitimate reason to skip this section, and it should be a deliberate choice.

What to have ready before you start:

- **a machine you are willing to wipe.** Talos is an immutable OS installed to disk; there is
  no package manager and no SSH to fix things on. That is the point — and the constraint.
- **`talosctl` on the agent host** (one binary), plus the machine config kept in the manifests
  repo so the node is reproducible rather than snowflaked.
- **a kubeconfig** — `talosctl kubeconfig` writes it; keep it on the agent host, and in the
  manifests repo only if that repo is private.
- **network**: outbound for images, plus `deploy/registry/` for whatever you build.

A generic node (k3s, kubeadm) will run the YAML, but the probes, the taint handling and the
pitfalls are Talos-specific — `talosctl` reads, the factory image, machine-config edits. On
anything else, expect to translate before you debug.

Provisioning the node is out of scope for this kit (see <https://www.talos.dev/> for the
install); what ships here starts at `kubectl`.

## Install

```bash
git clone <this repo> ~/hermes-orchestration-kit
cd ~/hermes-orchestration-kit
./install.sh --dry-run     # see what it would do
./install.sh               # copy skills + memory seeds, merge config
```

`install.sh` never overwrites: it backs up `config.yaml`, copies each skill file
only if absent, and writes memory seeds *next to* an existing `MEMORY.md` rather
than over it. Then:

```bash
cp scripts/session_summary.py               ~/.local/bin/
cp scripts/check-run-status.sh               "$HERMES_HOME"/scripts/
# restart the gateway from a shell OUTSIDE the gateway process
```

`install.sh` also provisions **termctl** — the persistent-PTY driver the `termctl` skill uses to
steer an interactive harness (a coding-agent CLI, opencode, a REPL) across turns. The driver's Python ships inside the skill; `scripts/termctl-setup.sh` builds the
venv (`pyte`, `mcp`) and drops a `termctl` launcher in `$HERMES_HOME/bin`. Skip it with
`--no-termctl`, re-run it with `--force` after a kit update.

```bash
"$HERMES_HOME"/bin/termctl --list        # then: start | screen | send | keys | wait | stop
```

## What is in here

```
config/    disabled-skills.txt (the curated cut) + config.patch.yaml
skills/    33 curated skills, scrubbed of any project- or host-specific content
scripts/   session_summary.py, change-gated cron monitor templates,
           termctl-setup.sh (venv + launcher for the persistent-PTY driver)
memories/  MEMORY.seed.md, USER.seed.md
docs/      the reasoning behind each part
deploy/    the container recipes it runs: front-door (host-header dispatcher +
           the one Caddy block), workspace-cua, deskview, headlamp, webdav,
           registry (plain YAML, placeholders marked, credentials excluded)
install.sh idempotent, dry-run-able, non-destructive
```

**Skills included** (grouped as they land in `$HERMES_HOME/skills/`):

- `autonomous-ai-agents/` — `code-task-delegation` (the harness mux),
  `opencode-coding-agent`, `pi-dev-harness`, `antigravity-cli-harness`,
  `merge-reconciler`, `delegated-project-protocol`
- `software-development/` — `plan`, `spike`, `systematic-debugging`,
  `test-driven-development`, `requesting-code-review`, `simplify-code`,
  `codebase-inspection`, `premise-measurement`, `ground-truth-probes`,
  `project-triage`, `git-forge-publishing`, `python-debugpy`,
  `termctl`, `agent-desktop-containers`, `delegate-workspace-task`
- `research/` — `api-first-research`, `grounded-citations`, `arxiv`,
  `research-thread`, `rss-feeds`, `research-share-server`
- `web/` — `blocked-page-recovery`
- `devops/` — `hermes-config`, `expose-local-service`,
  `llm-spend-routing`, `talos-cluster-ops`
- `session-recap/`

`git-forge-publishing` also carries `references/forge-*.md` (auth, repo lifecycle,
issues, issue-to-PR, code review, a CLI cheatsheet) and two PR-body templates —
the GitHub-CLI material folded in when the five separate `github/*` skills were
retired. Each reference opens by saying which parts transfer to a non-GitHub
forge and which do not.

**Deliberately excluded:** game/engine pipelines, image/audio generation,
document and office-file tooling, smart-home, social media, ML training and
inference, personal-calendar skills, and every skill whose value is bound to one
particular machine. They are fine skills; they are not this kit's job.

## Scrub note

Every file here was passed through a scrubber. What it removes is **instance
identity**: hostnames and the wildcard domain, node names, LAN and overlay
addresses, agent-host subnets, account and bot handles, chat ids, repo slugs,
gateway URLs, project codenames, and any literal credential that appeared in a
worked example. Those become placeholders (`<node>`, `<NODE_IP>`, `<LAN>.`,
`git.example.com`, `$HERMES_HOME`, `proj_<name>`, `<vnc-password>`).

What it deliberately **keeps** is product identity: Talos, `talosctl`, netbird,
Headlamp, CUA, WebDAV, Godot, the public images and package names. They are
nobody's secret, and rewriting them turns a runnable command into a broken one —
that trade is the whole point of the distinction. Private LAN, overlay and bridge
addresses are also left as they are: a private address is only reachable on that
network, so it is not an exposure, and keeping them means the worked examples stay
copy-pasteable. Model alias names in the
examples (`fast-model`, `alt-model`, `zen-free-model`) are placeholders; map them
to your own routes. If you fork this for your own machine, put your real
identifiers back or keep using the placeholders; nothing depends on a specific one.

## Honest limits

- The skills are opinionated working notes, not tutorials. They assume a Unix
  host, a bash-capable terminal tool, and a git forge.
- `install.sh` merges config with PyYAML; if your Python lacks it, it stops and
  tells you to merge `config/config.patch.yaml` by hand.
- Nothing here is required for Hermes to work. Take the parts that fit — but note what
  degrades: without a Talos node the staging + workspace loop is gone and the kit is a skill
  pack; without a forge nothing the agent makes survives the session.

MIT.
