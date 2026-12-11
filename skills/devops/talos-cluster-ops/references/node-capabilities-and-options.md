# m7 — capability constraints and option verdicts

Standing decision table for "can we run X on the Talos node / how should this
be built". Re-verify the live facts (pods, ports, `/dev/kvm`, StorageClass)
before quoting any of it; the verdicts below are the durable part.

## What the node can and cannot do

| Capability | State | Consequence |
|---|---|---|
| Docker daemon / compose / Dockge | **none** (immutable Talos) | Docker-only tooling is impossible; anything must be a K8s workload |
| Kubernetes | single control-plane node, tainted | every pod needs the toleration; no reschedule target |
| Storage | hostPath under `/var` only, **no StorageClass** | PVC-assuming charts (Portainer, Coder, vcluster) fail until a provisioner is added or a static PV/PVC is hand-made |
| Nested virt | **no `/dev/kvm`, no kvm module, no `vmx`** | no Firecracker/Kata/E2B/Daytona/microVM; no CUA VM (macOS/Windows/Linux-VM) sandboxes. Containers only |
| CPU / RAM | 4 vCPU (i5-6400T) / 16 GB | budget ~2 concurrent heavy tenants; give every new platform a stated RAM cost and a ResourceQuota |
| Network | LAN 192.168.0.0/24 + netbird `100.121.29.183`; node cannot reach `172.16.14.x`; `*.example.com` reachable; normal internet egress | SaaS control planes cannot reach the cluster without a tunnel |
| Ingress / TLS | none — NodePorts, plain HTTP | each service burns a hand-picked port; passwords and agent traffic ride in clear on the LAN |
| hostPath + `subPath` | broken (empty root-owned overlay dir) | mount each host dir as its own volume + `fix-perms` initContainer |

## Visibility options

| Option | Verdict |
|---|---|
| **Headlamp** (installed, NodePort 30086) | **Use it.** Needs `-in-cluster` + `-unsafe-use-service-account-token`; gives pod list, logs, exec, YAML, scale, delete. Unauthenticated cluster-admin on LAN+netbird — never tunnel |
| Portainer CE | Only if a StorageClass exists; needs ns `portainer` + cluster-admin; K8s features trimmed vs BE; overlaps Headlamp almost entirely |
| Portainer-D2K / KubeSolo | The only route to a *synthetic* Docker host (Docker-shaped UX over K8s). Evaluate, don't assume |
| Kubernetes Dashboard (official) | Strictly worse than Headlamp here |
| Dockge | Impossible — needs a Docker daemon |
| Rancher / KubeSphere | Out: 4–8 GB for a 4-core node |
| `metrics-server` + a crash-loop alert CronJob notifying Telegram | Cheap and worth adding: per-pod CPU/RAM, and the node reboots itself every few days |

## Ephemeral-environment options

Disambiguate first: (a) throwaway copy of an app, (b) one env per task/PR
reachable by URL, (c) disposable dev box with terminal/IDE, (d) an agent
driving a whole desktop — these are four different products.

| Option | Needs | Verdict |
|---|---|---|
| **the broker project (recommended)**: namespace per env from a template + TTL label + janitor CronJob + `bullpen.sh up/ls/rm/logs`, hostPath per ns, NodePort from 31000–31999, wrap as CLI/MCP so the agent can drive it | nothing new | Start here: ~0 idle RAM, single-node friendly, and it is the surface a GUI/CLI agent can drive |
| Coder (self-hosted workspace platform) | Helm, Postgres, StorageClass, ~1–2 GB | The right answer when a *UI* with a workspace per task and IDE integration is wanted; a platform, not a script |
| Shipyard (shipyard.build, now StackGen; CLI+MCP in `shipyard/shipyard-cli`) | managed SaaS control plane that must reach the cluster | **Gate, not a plan**: a LAN-only cluster with no Docker needs a tunnel and third-party cluster access. Spike reachability first, never present it as chosen |
| CUA (`trycua/cua`) | container sandboxes only here (no KVM) | Different job — agents driving GUIs, not dev environments. 1–2 sandboxes max on 4 cores; VM/Spaces mode needs a KVM-capable host or a Mac |
| vcluster / Kasm Workspaces platform / Rancher | second control plane / multi-GB stacks | No on this node |
| Docker-in-Docker pod so Docker tooling works | privileged nested runtime, extra RAM | Fights the platform already installed; prefer the synthetic-Docker route |

## Deliverable and safety rules

- Deep-dive MD per the planning section of SKILL.md; commit it to
  `agent/node-manifests` and send the file in chat.
- Every new platform gets: stated RAM/CPU cost, a StorageClass answer, an
  exposure statement (LAN/netbird only vs tunnel), and a rollback (`kubectl
  apply` from the repo).
- Any admin UI that ships passwordless (a dashboard with cluster-admin, an agent app with a
  pod shell) must be gated or kept off the network: reachability IS the auth boundary. No
  public tunnels.
