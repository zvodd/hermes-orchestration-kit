# 05 — Reference architecture

The skills in this kit are not a pile of tips. They describe **one working
topology**, and most of the hard-won detail in them only makes sense against that
map. This document is the map: a small agent host, one small K8s node, a name-based
front door, container desktops an agent can drive, and the operator surfaces that
make all of it legible.

Read it before adapting anything. Every layer below is present in the payload as a
skill or a reference; the component→skill table at the end says which.

```
                          ┌──────────────────────── agent host ────────────────────────┐
  chat surface ─────────▶ │ Hermes gateway · skills · memory · cron · terminal backend  │
  (Telegram/desktop)      │ persistent home on the storage host ($HERMES_HOME)          │
                          └───────────────┬─────────────────────────────┬───────────────┘
                                          │ kubectl (LAN route)         │ outbound only
                                          ▼                             ▼
                          ┌──────── one small K8s node ────────┐   model / forge APIs
   wildcard DNS ────────▶ │ front door (host-header dispatch)   │
   *.example.com          │   └─▶ Service ─▶ pod                │
                          │ workspaces: CUA desktop + phone UX  │──▶ egress gateways (SOCKS5/HTTP)
                          │ operator: dashboard, file share     │
                          │ content: doc site, readers, tools   │
                          └─────────────────────────────────────┘
```

## Layer 0 — the agent host

Hermes runs in a container on the storage host, with its whole state on a
persistent mount (`$HERMES_HOME`) that survives restarts and reinstalls. That is
what makes the rest of the design possible: skills, memory, cron state, project
directories and credentials all live on one filesystem the agent can read.

**It is a server, not a desktop app.** The agent lives on a machine that stays up — a
homelab box, a NAS, a small VPS — and the human reaches it from wherever they are: the
gateway's dashboard (served by `hermes dashboard`), Hermes Desktop's remote-gateway mode,
a chat surface, or **Kyllene** (https://kyllene.app/), the open-source phone/desktop client
that talks to that dashboard directly. Nothing here assumes the operator is at the same
terminal, and nothing here should be run *on* the workstation that also holds the code
being built.

Facts that shape everything above it:

- **No docker socket.** The agent cannot start containers on the host it runs on.
  Containers are the *node's* job (layer 1), reached with `kubectl` over the LAN.
- **The host is not a peer of the overlay network.** Overlay names and addresses
  resolve for phones and off-LAN devices, not from inside the agent container.
  When a name is needed from here, pin it with `curl --resolve` rather than
  editing `/etc/hosts`.
- **Nothing listens publicly on the agent host.** Anything the operator should be
  able to open lives on the node behind the front door (layer 2), and the front
  door's DNS only answers on the LAN/overlay.
- **Model access is the agent host's own concern** — subscriptions, gateways,
  routing. A workload on the node does not inherit it; see "credentials are not
  delegable" below.

## Layer 1 — one small K8s node (the execution plane)

The agent host is the **control plane**: it holds the plan, the skills, the memory and the
credentials, and it deliberately has no container runtime. This node is the **execution
plane** — a slave server in the useful sense: it holds no opinions about who calls it, it
is cheap to rebuild, and it exists to run what the agent stages. The pair is the design; a
control plane with no execution plane can plan and verify, but every artifact it makes dies
with the shell that made it.

Two workloads justify it, in this order:

1. **Staging deployments.** An app under development gets a Deployment + Service named
   after the app, so it has a real URL to playtest (front door, layer 2) and can be
   rebuilt or rolled back from the manifests repo. "Staged" means the user can open it,
   not that a process is running on the agent's box.
2. **Dev workspaces.** Disposable container desktops (layer 3) and build pods where a
   coding worker gets a real toolchain and its own persistent disk, so long work does not
   run in the agent's own shell.

Deliberately one node, deliberately small (4 vCPU / 16 GB class), and deliberately **Talos
Linux**: an immutable API-managed OS with no package manager and no SSH, so the node is a
machine config plus a version number rather than a pet. That choice is why the skills read
node state with `talosctl` instead of shelling in, and why "just install a daemon on the node"
is never the answer — no second fleet to look after, and every limit below is a design
constraint rather than a capacity problem.

Its limits decide designs before you design anything (`talos-cluster-ops`):

| capability probe | result here | design consequence |
|---|---|---|
| `/dev/kvm`, `vmx` flag, kvm module | absent | no VM/microVM sandboxes; containers only |
| `/dev/dri` in pods | absent | every GUI/Electron pod renders in software |
| `/dev/fuse` for unprivileged pods | cgroup-blocked | a real `rclone mount` costs `privileged: true`; otherwise bisync |
| CNI | flannel | **NetworkPolicy is stored and ignored** — isolation must live in the pod's own netns |
| CPU requests | bind before memory | request ≈250m and let limits carry the burst |
| StorageClass | none | anything assuming one (Helm charts, Portainer, Coder) does not install as-is |

Two habits that follow: **run the probe, not the memory** (a live probe costs an
hour and settles a week of architecture), and **keep infra changes matched to the
ask** — this node is not the place for a service mesh, an ingress controller or a
second overlay.

Image supply is the one place the node is not standard: there is a local registry
on a NodePort, and builds go in-cluster (or on the agent host with the image
pushed). Pin digests/tags and verify them against the registry — a guessed patch
version is an `ImagePullBackOff` that reads like a cluster fault.

## Layer 2 — the front door

One wildcard DNS record and **one** reverse-proxy site block, outside the cluster.
It forwards every host to a dispatcher Service on the node; the dispatcher takes
the **first label of the `Host` header** and proxies to a Service of that name
(`wiki.example.com` → Service `wiki`), rebuilding its map from the
cluster API every ~10s. Both halves ship: `deploy/front-door/` is the dispatcher
(`app.py` → `edge.yaml`) and `Caddyfile.example` is the proxy block, with an nginx
equivalent for the half that may live outside the cluster.

Consequences worth designing around:

- **A new service is exposed by existing.** Create a Deployment + Service named
  `foo`, reach `https://foo.example.com`. No DNS edit, no proxy edit, no restart.
- **Names are the contract.** Service name == host label. Renaming a Service
  silently moves a URL.
- **Exposure is allow-all minus a denylist**, with a per-Service
  `…/expose: "false"/"true"` annotation as the override.
- **The inventory page is the source of truth** for "what is running" — a small
  service that reads NodePorts and Services from the API and renders one card per
  project, so it cannot rot like a hand-maintained tile list.
- **A front-door-wide outage is usually one pod, not DNS.** Because every host
  goes through the single dispatcher, an OOMKill of the dispatcher presents as
  "every service is randomly flaky / sporadic 502s". Check `lastState.terminated`
  for `OOMKilled` before measuring latency.

NodePorts are the other half of the contract: a documented range per class
(e.g. 30xxx for services, 31xxx for workspaces) so a new workload has an obvious
home and the port map stays readable.

## Layer 3 — workspaces: a desktop an agent can drive, and a phone client for it

This is the part that took the longest to get right, and the part most worth
copying.

**The stack is decided: CUA workspace + deskview client.** There is no protocol
debate left in this design (VNC, RDP, xpra and X2Go have all been retired here);
`deploy/workspace-cua/` is the recipe and `deploy/deskview/` is the client, and both
are small enough to read. If you are adapting this, start from those two files rather
than from a protocol comparison.

**The workspace is a container desktop, not a VM.** CUA (`trycua`) ships the whole
class: `ghcr.io/trycua/linux:24.04-slim` — XFCE on `Xvfb`, Chromium, and
`cua-spacesd` (gRPC + gRPC-Web + HTTP on `3211`, media on a WebSocket and QUIC).
It runs unprivileged on a GPU-less, KVM-less node. `cua-driver` (also exposed as
MCP) is what the *agent* uses: window list, accessibility tree, PNG, click, type.
The video stream exists **for a human watching**, and it is expensive — measure it
in cgroup CPU before leaving a viewer attached (idle desktop ≈2 mCPU; one HTML5
viewer at defaults ≈236 mCPU).

Rules that are not optional:

- **Token as a file, never an env var.** A pod-level token is inherited by every
  process in the session (the desktop's own doctor fails `auth.token_leak`). Mount
  a Secret and point `CUA_ENV_TOKEN_FILE` at it — and mount it *outside* the
  driver's own runtime directory, or you shadow the image's token path and the
  driver comes up unauthenticated.
- **Check capabilities with the right flag.** `doctor --strict` without the
  virtual-effect flag reports every real check as FAILED; `--strict --effects
  virtual` is the honest verdict.
- **One agent per workspace**, and its model route stays inside its own harness.
- **Persistence is hostPath, nothing else.** Home-directory scratch dies with the
  pod; if it is not under the workspace's hostPath, it was never persisted.

**The phone client is a small static app, and it is the reason workspaces are
CUA.** A forked window-picker ("deskview"-style) is served from a ConfigMap by a
`ThreadingHTTPServer` pod — no build, no cache (a stale `app.js` is
indistinguishable from "the feature does not work"), and a handoff link of the
form (`deploy/deskview/`, applied with `up.sh`, which builds the ConfigMap from the
directory):

```
https://deskview.example.com/#host=https://<workspace>.example.com&token=<token>
```

The link **is a credential**: hand it over, then stop driving. Two client rules
carry most of the pain:

- **H.264 needs a secure context.** On plain `http://` `VideoDecoder` does not
  exist, so the viewer dies with "no acceptable codec". Serve it through the front
  door (HTTPS) for full H.264, or fall back to raw BGRA frames over http at low fps.
- **BGRA has a bisected quirk**: a `maxDimension` *above* the window width emits
  zero frames while the session looks healthy. Test the parameter, not the codec.

**Egress is shared, not per-workspace.** VPN/tunnel exits are separate privileged
pods exposing SOCKS5 + HTTP as ClusterIP Services; workspaces only redirect to
them, so no workspace carries `privileged` and none needs a LAN route. Where a
workload genuinely needs a scoped network boundary (a Tor workspace, a hostile
scenario), the boundary is a **sidecar with `NET_ADMIN` and its own nftables
ruleset** — the CNI will not do it for you (layer 1). Container 0 is the guard, so
every `exec` must name `-c <workspace-container>`.

## Layer 4 — operator surfaces

These exist so a human can see and touch the cluster without a shell on the node.
All three are passwordless-by-default admin surfaces, which is exactly the problem
they each solve differently.

**Dashboard (Headlamp).** K8s web UI as a Deployment (`deploy/headlamp/`): needs the control-plane
toleration or it sits Pending, and two flags decide whether it is usable at all —
`-in-cluster=true` (without it `/config` returns `{"clusters":[]}` and the UI can
only render the "paste a token" screen) and
`-unsafe-use-service-account-token=true` (no login prompt). The pod's SA is bound
to `cluster-admin`, i.e. it can read every Secret and exec anywhere, so it is
**gated**: an nginx basic-auth sidecar in the same pod, with the Service's
`targetPort` pointed at the sidecar so the NodePort stays the same. `proxy_buffering
off` plus the Upgrade/Connection headers are required — it streams logs and exec
over websockets and SSE. Verify from a real browser, and **never tunnel it**.

**File share (WebDAV).** `hacdias/webdav` over a hostPath of the node's `/var`
(`deploy/webdav/`), so
a desktop client can `rclone mount` the workspace tree and read state/logs without
`kubectl cp`. The four traps, in the order they bite:

1. Tolerate the control-plane taint, or it is Pending forever.
2. Readiness probe must be `tcpSocket` — WebDAV answers **401** to an unauthenticated GET, so an http probe never turns Ready.
3. `runAsUser: 0` (or match the hostPath owner), or every request is a permission error.
4. HostPath the **parent** directory so one mount covers several siblings; credentials live in the ConfigMap, so rotation is edit + rollout restart.

Prove it with PROPFIND → PUT → GET → DELETE, not a 207 alone.

**Document site (docserver).** The publishing leg for reports: push to a git repo,
then `POST /refresh` makes the pod `git pull` and serve the markdown read-only.
The repos are the source of truth (the pod re-clones on restart), no tunnel and no
rotating URL is involved, and `*.priv.md` is the convention for material that must
not be staged. See `research-share-server`.

## Layer 5 — the boundary: overlay, LAN, and what is not delegable

- **Nothing here is internet-exposed.** The wildcard DNS resolves to a private LAN
  address (or the overlay's CGNAT range) only. The boundary is the LAN + overlay,
  and there is a standing decision against exposing node services through tunnels.
- **The overlay client is a privileged `hostNetwork` Deployment** with its state on
  a hostPath and a setup key in a Secret, in its own namespace labelled
  `pod-security.kubernetes.io/enforce=privileged` (a new namespace defaults to
  `baseline` and silently blocks the pod).
- **Allow-lists are `host:port`, never subnets.** A multi-homed storage host makes
  this concrete: one NIC carries the file shares and the admin UI, another carries
  the reverse proxy. Allowing a subnet hands a workload the admin UI in exchange
  for a share; allowing `host:445` hands it exactly the share.
- **Pods reach everything the node reaches** — internet, the LAN, other pods'
  NodePorts, the API server. Scope deliberately.
- **Credentials are not delegable.** No kubeconfig, forge admin credential or
  gateway management key goes into a workspace. A model route for an in-pod
  harness is bridged as a short-lived bearer minted per run, never persisted; and
  a proxy listening on the agent host is usually unreachable from a pod
  (test the route before designing around it).

## Component → skill map

| component | skill | reference to read first |
|---|---|---|
| agent host config, approvals, skill scoping | `hermes-config` | `references/agent-hardening.md` |
| picking a worker harness + billing lane | `code-task-delegation` | the routing table in `SKILL.md` |
| pi.dev (standard harness) / Antigravity CLI (Google lane) / Codex (fallback) | `pi-dev-harness`, `antigravity-cli-harness`, `codex` | each skill's `references/` |
| running an agent **on** the node, file handoff | `delegate-workspace-task` | handoff checklist in `SKILL.md` |
| the node: cluster facts, deploy path, image supply | `talos-cluster-ops` + `deploy/registry/` | `references/deploying-a-workload.md` |
| front door / exposure / inventory | `talos-cluster-ops` | `references/front-door.md`, `references/service-exposure-and-edge.md` |
| CUA desktop workspaces + phone client | `agent-desktop-containers` | `deploy/workspace-cua/`, `deploy/deskview/`, `references/cua-spacesd-api.md` |
| dashboard (Headlamp + auth sidecar) | `talos-cluster-ops` | `deploy/headlamp/` |
| WebDAV file share | `talos-cluster-ops` | `deploy/webdav/`, `references/node-data-access.md` |
| publishing docs from the node | `research-share-server` | `SKILL.md` |
| driving a TUI harness across turns | `termctl` | `references/unattended-driver.md` |
| verification discipline | `ground-truth-probes`, `browser-ui-verification` (if installed) | — |
| publishing code/docs to a forge | `git-forge-publishing` | `references/forge-auth.md` |

## Adapting this to your own infra

1. **Start with one small node and measure it before you design on it**: KVM, GPU
   device, fuse, CNI, StorageClass, CPU-request headroom. Each probe you skip
   comes back as a redesign.
2. **Buy one wildcard name, not a service catalogue.** One DNS record + one proxy
   site block + host-label dispatch keeps exposure a naming decision.
3. **Make the namespace the workspace.** Every persistent path under one hostPath
   root; every token a Secret mounted as a file.
4. **Gate every passwordless admin UI** with a sidecar and a real `targetPort`
   switch, and read back the URL from outside the cluster afterwards.
5. **Assume pods can reach your LAN** until you have proven otherwise, and write
   allow-lists as `host:port`.
6. **Record retrieval commands, never credential values** — in the docs, the
   access sheet, and any chat hand-over.
7. **Put an inventory page in front of the cluster** so "what is running" is read
   from the API rather than from memory.

## What is deliberately out of scope

Node provisioning (booting/installing Talos itself), the reverse proxy's own config
(it lives outside the cluster and may be a NAS app), the project repos the
workspaces build, and every service's application detail. The kit carries the
**shape** and the traps; the host-specific values are placeholders you replace.
