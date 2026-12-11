---
name: talos-cluster-ops
description: Use when working on the user's LAN Talos/K8s node or kiosk.
---

# Talos Cluster Ops (user's LAN node)

For running an agent on an existing workspace, start with `delegate-workspace-task`. Use this skill for cluster changes, live diagnosis, and service-specific references. For live
resource trimming and pod hygiene, see `references/resource-trimming-and-pod-hygiene.md`.

Reaching files that live on the node, and serving them to a desktop client:
`references/node-data-access.md` (`talosctl` ls/read/copy for read-only `/var` access, and the
WebDAV-over-NodePort recipe for `rclone mount`, with the taint / readiness / ownership pitfalls
that block a naive first attempt).

Exposing a new service on the node and getting it to actually schedule:
`references/service-exposure-and-node-capacity.md` (the `*.example.com` wildcard + host-dispatch
recipe — a ClusterIP Service is the whole exposure step, no DNS or proxy edit; why `/healthz`
through the public name is the EDGE's own answer and proves nothing about your backend; why a pod
requesting 1 CPU stays Pending `OutOfcpu` while limits are over-committed; and the image pull /
rollout timings that make a healthy deploy look stuck).

## Purpose and scope (user-stated, binding)

**This node is Hermes's execution substrate — its slave server.** Hermes runs where its
state lives and has no container runtime of its own; everything that must actually *run*
is staged here:

- **staging deployments** — an app under development gets a Deployment + Service named
  after the app, so it has a real URL to playtest through the front door and can be
  rebuilt/rolled back from the manifests repo;
- **dev workspaces** — disposable CUA desktops or build pods where a worker agent builds
  and tests, with a real toolchain and its own persistent disk;
- **operator surfaces** — the dashboard and the file share, for looking at the above.

**The OS is Talos Linux** and that is not incidental: an immutable, API-managed node with no
package manager and no SSH. Node state is read with `talosctl` (`ls`, `read`, `dmesg`, `service
restart`), never by shelling in, and "install a daemon on the node" is not an available move —
it is a machine-config edit plus a reboot, and usually the wrong answer. Provisioning the node
itself (image, machine config, upgrade) is out of scope here; what follows assumes `kubectl` and
`talosctl` already work.

The long-term direction is ephemeral agent workspaces (the "bullpen" plan,
Daytona explicitly skipped). Keep infra changes minimal and matched to the
actual ask — "don't go too overboard with it". The physical-monitor kiosk pod is
**gone (removed at user request)**; nothing drives the host display any more, so
do not build output sinks or display plumbing on the node unless asked.
`servicedash` (30809) survives as an ordinary web page, not a kiosk home page.

## Cluster facts (verify live before trusting)

- Single control-plane node `<node>` @ `192.168.0.112`; Talos v1.14,
  Kubernetes v1.37, flannel CNI, containerd 2.x.
- **flannel does not enforce NetworkPolicy — measured.** The CNI is
  `ghcr.io/siderolabs/flannel:0.28.9` and there were **zero** NetworkPolicies; a
  `default-deny` object here is stored and ignored, which silently invalidates any
  "isolate the workload with NetworkPolicy" design. Per-pod traffic scope has to live
  in the **pod's own netns** (a sidecar with `NET_ADMIN` and nftables/iptables), and
  being the only container with that capability is what makes it a boundary. Check
  the CNI before promising isolation: `kubectl get ds -n kube-system kube-flannel -o
  jsonpath='{.spec.template.spec.containers[0].image}'`. Working ruleset, the `nft delete
  table` batch-abort and the kube-dns trap: `references/pod-network-scoping.md`.
- **Pods have unrestricted egress by default — internet AND the whole LAN.** Measured
  from inside a workspace pod: `1.1.1.1:443`, `8.8.8.8:53` and github all answer; so do
  the **LAN router's admin page** `192.168.0.1:80`, the **kube-apiserver**
  `192.168.0.112:6443`, the registry `:5000`, other pods' NodePorts, and the
  **netbird IP** `100.121.29.183:<nodePort>`. Assume a pod can reach anything the node
  can, and scope it down deliberately rather than believing the cluster isolates it.
  Workspace pods run as the default ServiceAccount with no token automount and no
  capabilities, so the reachable-but-unauthenticated apiserver is the smaller gap;
  the LAN is the larger one. ThinkCentre, Intel iGPU
  (i915) driving the physical 1080p monitor for the kiosk.
- **Hard capability limits that decide designs before you design**: 4 vCPU
  (i5-6400T) / 16 GB RAM; **no `/dev/kvm`, no kvm module, no `vmx` CPU flag**
  (`talosctl ls /dev`, `read /proc/modules`, `read /proc/cpuinfo`) ⇒ no
  VM/microVM sandboxes at all (no Firecracker/Kata/E2B, no CUA VM mode) —
  containers only. **Pods get no `/dev/dri`** — the iGPU belongs to the host, so
  every GUI/Electron pod renders in software, and an AppImage cannot self-mount
  (extract it at build time). **`/dev/fuse` is subtler than "absent" (measured
  2026-10-22, four probes):** the Talos kernel has `fuse`/`fuseblk`/`fusectl`
  BUILT IN (`/proc/filesystems`) and the host node `/dev/fuse` exists
  (`crw-rw-rw- 10,229`) — but the container **device cgroup** blocks it. An
  unprivileged pod mounting the hostPath gets `fusermount: failed to open
  /dev/fuse: Operation not permitted`; a **privileged** pod mounts fine
  (`rclone mount` → `fuse.rclone` in `/proc/mounts`, contents readable). k8s
  has no `--device` for unprivileged pods, so a real FUSE mount costs
  `privileged: true` somewhere (or fall back to `rclone bisync`). See
  `references/gui-desktop-workloads.md`. Any tool that assumes a StorageClass
  (Portainer, Coder, vcluster, most Helm charts) cannot install as-is on this node.
- **Nix DOES run in pods here via `nix --no-daemon` — measured 2026-11-20.** Single-user Nix 2.35.6
installed as the pod's own `cua` user; `nix profile install nixpkgs#hello` runs. `/nix` must be a
**real directory** — a symlink into the persisted mount is rejected (`the path "/nix" is a symlink;
this is not allowed for the Nix store`), which reads like the old registration failure and is not it.
Persist with `mount --bind <persisted>/nixroot /nix` (the pod is privileged). This **supersedes the
2026-10-22 probe verdict**; full recipe, the probe history it replaces, and the kaniko-image caveat:
`references/nix-and-pod-provisioning.md`.
- **Capacity check before adding any workload**: `kubectl describe node
  <node>` → "Allocated resources". **CPU requests bind first here, not
  memory** (they sit far higher than the memory request ratio), so request small
  (≈250m) and let the limit carry the burst. The node reports `Metrics API not
  available`, so there is no `kubectl top` — but do NOT answer "what is eating
  CPU" from the request table either: requests are reservations, and the gap is
  routinely ~10× (workloads holding 92% of the requests while using ~9% of the
  cores), which is exactly why a new pod goes Pending on an otherwise idle node.
  Measure actual usage with `scripts/cpu_audit.py`; method and interpretation in
  `references/capacity-and-cpu-audit.md`.
- Cluster creds + manifests live in gitea repo **`agent/node-manifests`**
  (LAN-private). It contains live `kubeconfig` and `talosconfig` — never
  make this repo public or commit new secrets to it. Clone:
  `git clone git@git.example.com:agent/node-manifests.git` (the old
  `ssh://git@git.example.com:30059/...` remote is retired and no longer answers)
- **`ACCESS-SHEET.md` in that repo is the user's live access document** — ports, `*.example.com`
  names, per-service credentials, removed services. It is only worth anything re-verified against
  the cluster: rebuild the port map from `kubectl get svc -A` + `curl` probes on `192.168.0.112`,
  read each credential out of its Secret, and diff against `kubectl get deploy -A`. Deliver it as
  an MD file of http(s) links, never bare IPs, and push the commit.
- **Never hand-type a credential into the sheet — generate it.** Two traps make a hand-written
  credentials table look complete while being unusable: secret-shaped strings (`sk-…`) get masked
  in tool traffic, so a key lands in the file already elided; and Secret values created from
  `echo`/stdin carry a **trailing newline**, which splits the markdown table row so the value
  vanishes from the rendered sheet. `scripts/gen-access-creds.py` in the repo writes the whole
  section from the live Secrets/ConfigMaps/pod config (`--check` = drift check), whitespace-
  normalising and pipe-escaping every cell. Verify by hashing the sheet's values against the
  source, not by reading them — the agent's own view of them is redacted.
- **When a sheet credential is WRONG, fix the generator and re-run it — never hand-patch the row.**
  A row that names a Secret after a service can still carry a *different* credential (the `dsh-tor`
  row published the CUA API token as the DSH Web UI token, so the documented URL 401s), and
  per-start tokens are in no Secret at all. Sequence: edit the row's label/obtaining text in
  `scripts/gen-access-creds.py`, fix the hand-written port-map rows and section prose that repeat
  the claim, re-run the script, confirm `--check` reports no drift, then commit + push. Rule for
  any hand-over: **probe the credential with a real request before quoting it** — a token's
  provenance (the Secret's name, a previous note) is not evidence it authenticates the thing.
- Gitea API token (agent acct, repo-create capable) is in
  `$HERMES_HOME/.env` as `GITEA_API_TOKEN`.
- **Power:** 20 V DC in via the Lenovo rectangular "slim tip"; OEM brick is
  **65 W (20 V 3.25 A)** while the box measures ~11-15 W idle and ~54 W at
  full stress — the node needs nowhere near a big supply, so size any
  replacement at 90-160 W and stop.

## Tooling (install to ~/.local/bin, $HERMES_HOME exec bits work)

- `kubectl`: `curl -sL -o kubectl
  https://dl.k8s.io/release/$(curl -sL https://dl.k8s.io/release/stable.txt)/bin/linux/amd64/kubectl`
- `talosctl`: GitHub release of `siderolabs/talos` ships it as a **bare
  binary attachment** `talosctl-linux-amd64` — download that directly; the
  `.tar.gz` attachment name 404s / is not gzip and the tar step fails.
- talosctl usage: `HOME=$HOME talosctl --talosconfig <path>
  --nodes 192.168.0.112 <cmd>`. `talosctl disks` is deprecated (use `get
  disks`); there is no `df` subcommand — read `/proc/mounts` via `talosctl
  read`.

## Talos constraints (the ones that shape every design)

- **Immutable OS**: no SSH, no package manager — ALL node work via
  kubectl/talosctl. Never apt-install "on the node".
- **`/var` (sda4, xfs) is the only persistent partition** (~108 GB free on
  a 250 GB disk). Everything persistent = hostPath under `/var`. A Talos
  UPGRADE preserves /var; a full REINSTALL wipes it — before any reinstall,
  back up registry images off-node (`regctl`/`skopeo copy`) or plan to
  re-run the kaniko build (fully reproducible from the repo).
- **No StorageClass / PV operator installed** — for single-node persistent
  storage use a hostPath volume under /var (`type: DirectoryOrCreate`);
  don't add a provisioner unless the user asks.
- Kernel **cmdline** args (e.g. `talos.dashboard.disabled=1`) need an
  installer/upgrade re-run to apply — a reboot alone does not.
- `default` ns is labelled `pod-security.kubernetes.io/enforce=privileged`
  (privileged pods allowed); control-plane taint needs a toleration on
  every pod; `hostPort` is blocked by PodSecurity — use NodePort Services.
- **Bare `kind: Pod` manifests do not survive reboots** — no controller
  recreates them. Anything that must stay up across reboots/upgrades (the
  kiosk included) must be a Deployment, or expect to re-apply it manually.
- **Unconfigured extension services hang boot**: an extension installed via
  schematic but with no service config leaves phase-9 `startAllServices`
  retrying forever and the node clean-reboots in a loop. Diagnosis: `talosctl
  services`/dmesg for `Waiting for extension service config`. Fix by
  regenerating the schematic WITHOUT the extension (Talos Image Factory) and
  `talosctl upgrade --image factory.talos.dev/metal-installer/<new-schematic>:vX
  — in-place upgrade preserves /var.
- ConfigMap changes do NOT restart pods — `kubectl rollout restart` or delete
  the pod explicitly after editing one.

## Network topology (matters for any cross-host wiring)

- Agent/the host side lives on `172.16.5.0/24` (agent container =
  `172.16.5.2`; it was `172.16.14.2` until 2026-11, so any tunnel/IP recorded
  before then is stale — re-derive it, never reuse it); the Talos node is on `192.168.0.0/24`. Agent→node works
  (routed); **node→172.16.14.x times out** (no return path / firewall on the
  the host bridge) — services bound on the the host/agent side are UNREACHABLE
  from pods and the kiosk regardless of bind address. `*.example.com` resolves
  to `192.168.0.38` (the reverse-proxy host — the host's second NIC) and IS
  reachable from the node. When a kiosk/pod needs a the host-side service,
  either get the user to add routing/proxying on their infra, or fall back
  to a Cloudflare quick tunnel (kiosk has internet; verify with a pod-side
  curl first).
- **The NAS has two LAN adapters and they are not interchangeable:** `192.168.0.37`
  carries the **SMB shares** plus its admin UI (`:80`, `:443`) and **SSH (`:22`)**;
  `192.168.0.38` is the **reverse-proxy/gateway** NIC that `*.example.com` resolves to.
  Probing `:445` on `.38` returns connection-refused and looks like "SMB is off" — it
  is on `.37` and **reachable from pods**. Because both roles sit on different hosts
  from a DNS point of view, a LAN allow-list must be written as **`host:port`**, never
  as a subnet: allowing `192.168.0.37` hands a workload the NAS admin UI and SSH in
  exchange for a file share, while `192.168.0.37:445` hands it exactly the share.
- **Netbird overlay** (user-directed): the node runs a netbird client pod
  (see `references/netbird-and-vpn-egress.md`) — node identity `<node-name>.overlay.example.net`
  (renamed by the user; it was `<node>.overlay.example.net`) /
  `100.121.29.183` (MagicDNS resolves on any netbird-logged-in device;
  the Hermes agent container is NOT a netbird peer and cannot resolve or
  reach 100.x). User's stance: physical-LAN paths are preferred between
  node and the host; netbird exists for remote peers (phone, off-LAN
  devices). Access sheet with all clickable links lives in the repo
  (`ACCESS-SHEET.md`) and is what the user wants delivered as an MD file
  with http(s) URLs, not bare IPs.
- **Netbird onboarding pattern** (for adding peers like this node): a
  privileged `hostNetwork` Deployment running `netbirdio/netbird:latest`
  with `up --setup-key $(NB_SETUP_KEY)`, state on hostPath
  `/var/lib/netbird` (persistent), setup key in a Secret, own namespace
  labelled `pod-security.kubernetes.io/enforce=privileged` (a NEW namespace
  defaults to `baseline` and silently blocks the pod — label it first).
  Diagnosis of peer trouble: `netbird status -d` — a peer stuck
  `Connecting` with `SentOffer: N` counting but `RemoteOffer: 0` and zero
  bytes transferred means the OTHER side never answers signaling: check the
  peer's app is actually Connected, then NetBird admin-console ACLs
  (default groups often have no allow rule between new peers). WG path
  health check from the node: `ping` the peer's 100.x IP (icmp works when
  the session is up).
- **Cloudflared egress quick-tunnels**: USER POLICY (2026-10-06) — **no node service is
  tunnelled**; quick tunnels are deprecated and all of them are removed. Keep the tooling
  for one-off publishing *from the Hermes container itself* (the user explicitly kept that
  option), never for a service on this node: the netbird overlay + LAN is the boundary.
  If a tunnel is ever needed again, the pattern is: run `cloudflare/cloudflared` Deployments with
  `tunnel --url <origin> --protocol http2 --no-autoupdate`. PITFALL: the
  origin must be the **service DNS name** (`dashboard.default.svc.cluster
.local:80`) — pointing at `nodeIP:NodePort` from inside a pod gives
  connection refused (kube-proxy hairpin). Quick-tunnel URLs rotate on pod
  restart; for stable names register a named tunnel with a token. Kiosk has
  internet, so tunnel URLs work from it and from phones.

## kube-proxy / NodePort (critical pitfall)

- kube-proxy ran the **nftables proxier** and it silently failed alongside
  netbird: it adopted the netbird IP as its node IP and its NodePort NAT
  rules never functioned (verified: zero rules for the port in the ruleset,
  while a plain hostNetwork listener on the same IP:port served 200).
  Symptom: NodePort `connection refused` from every peer while WG/ping to
  the node is fine. **Fix: switch kube-proxy to `mode: iptables`** (ConfigMap
  `kube-proxy-config-<hash>` in kube-system, `mode:` line; config saved as
  `kube-proxy-iptables.conf` in the repo) and restart the DS — iptables
  proxier binds NodePorts on ALL node addresses (LAN + netbird), verified.
- When debugging "can't reach NodePort": first establish whether the WG/
  route path is alive (ping the peer IP), then test a plain hostNetwork
  listener on the same IP:port — if the listener works and the NodePort
  doesn't, it's kube-proxy's rules, not the network.
- **Netbird's client firewall silently drops peer → NodePort traffic** (root-caused +
fixed 2026-10-06). `netbird-mangle-prerouting` marks peer→node packets `0x1bd20`
(meaning "for this host"), kube-proxy's `KUBE-MARK-MASQ` then sets its masquerade bit
`0x4000` into the same field → `0x1fd20`, and netbird's `netbird-acl-forward-filter`
recognises locally-destined traffic on the **exact** value (`meta mark 0x0001bd20
accept`), so it misses and the chain's catch-all `iifname "wt0" drop` eats the packet.
Symptom: ICMP to the netbird IP answers, every TCP NodePort from a peer hangs with no
RST, no log, empty conntrack. Upstream netbird issue **#6022** (kube-router's bit
`0x10000` there, kube-proxy's `0x4000` here).
**Fix — the daemon profile is the only switch that is honoured:**
`"DisableFirewall": true` in `/var/lib/netbird/default.json` (via `kubectl exec … sed`),
then restart the deployment and delete the **stale** `netbird-acl-forward-filter`,
`netbird-acl-input-filter`, `netbird-rt-fwd`, `netbird-acl-input-rules` chains once.
On 0.80 BOTH `--disable-firewall` in args AND env `NB_DISABLE_FIREWALL=true` are
ignored (profile stays `false`, chains come back at every connect) — do not waste a
cycle on them. The client never cleans up chains from a previous run, and a
still-running old client re-adds them within seconds, so delete AFTER the restart.
Verify from a real peer (`curl` the NodePort) and confirm `nft list table ip netbird`
shows no `acl-*` chain. Trade-off: netbird's local ACL enforcement is off on this node
(fine while the policy is allow-all; the other peer's client still enforces). Full
write-up + revert steps: `NETBIRD-PEER-ACCESS.md` in the node-manifests repo.
- Decisive diagnostic for "packets arrive but die": arm `meta nftrace set 1` on the
suspect packet and run `nft monitor trace` — it prints the chain-by-chain verdict and
the exact drop. Counters at each hook priority only tell you where the packet *wasn't*.
- Two services both managing the host firewall (netbird + kube-proxy) is
  the standing hazard on this node; prefer the iptables proxier and verify
  NodePort bindings after ANY netbird/firewall change.

## Image supply pattern (in-cluster build → local registry)

- Registry: `registry:2` Deployment, `hostNetwork: true`, port 5000, data
  on hostPath `/var/lib/registry` (persistent; verified across pod delete
  AND spontaneous container restart). If re-creating it, keep the volume —
  an unpersisted registry silently loses images; prove persistence by
  pushing a blob, deleting the pod, and re-reading `/v2/_catalog`.
- Node-side mirror for `192.168.0.112:5000` is set in the Talos machine
  config (`regpatch.yaml` in the repo, http endpoint, no TLS) — pulls of
  local images work without TLS setup. Re-apply after any reinstall.
- Builds: kaniko **in-cluster** (Pod with initContainer materializing the
  Dockerfile from a ConfigMap). Use the community image
  `ghcr.io/osscontainertools/kaniko` — Google's `gcr.io/kaniko-project` is
  unmaintained.
- **Deploying a host-built binary as an app image.** There is no docker socket
  on the Hermes host, and pods cannot reach `172.16.14.x` to fetch a build
  context over HTTP — so stage the context onto the node and let kaniko build
  from that directory:
  1. `kubectl apply` a throwaway **busybox** Pod with
     `hostPath /var/lib/<app>/build-ctx` mounted at `/ctx`. Busybox because
     `kubectl cp` needs `tar` inside the target container; distroless images
     do not have it.
  2. `kubectl cp <Dockerfile> default/<pod>:/ctx/` and the same for the
     prebuilt binary, then verify with `kubectl exec <pod> -- ls -la /ctx`.
     `kubectl cp` is the workaround for the missing docker socket — it goes
     through the API server, so it works even though the host is unroutable
     from the node.
  3. kaniko Pod mounting the same hostPath, args `--context=dir:///ctx
     --dockerfile=/ctx/Dockerfile --destination=192.168.0.112:5000/<app>:<tag>
     --insecure --insecure-pull --skip-tls-verify`, then poll for phase
     `Succeeded` and read its logs.
  4. Delete both pods, then apply the app Deployment + Service.
- Keep the app Dockerfile **single-stage** for kaniko: take a runtime base
  (`debian:bookworm-slim`), install the runtime deps (ffmpeg/python/etc.) in
  it, and `COPY` in the binary built on the host. Multi-stage `COPY --from` is
  kaniko's most fragile feature and buys nothing once the binary is prebuilt.
- The **registry has no Service** — it runs `hostNetwork` on the node, so pods
  reach it directly at `192.168.0.112:5000` (hence kaniko's `--insecure`), and
  the `regpatch.yaml` mirror makes the image pullable by tag without TLS.
- An app Deployment with a single hostPath volume must set
  `strategy: Recreate` — the default RollingUpdate would start a second pod
  writing the same host directory.
- App NodePorts so far: 30080 (KASM terminal), 30085 (dashboard), 30086
  (headlamp), 30090/30444 (chromium-gui — its Service is now dangling, no pods),
  30800/30801 (openhands, REMOVED 2026-10-19), 30808 (proj_index),
  30809 (servicedash), 30810 (talos-edge), 30811 (docserver), 30812 (atopile),
  30813 (desktop-pod-desktop), 30814 (reader-app), 30815 (cliproxy). **Check for a free port with
  `kubectl get svc -A -o jsonpath='{range .items[*]}{range .spec.ports[*]}{.nodePort}{"\n"}{end}{end}' | sort -n`
  before assigning one** — a taken port fails the apply with "provided port is
  already allocated" and the Service silently does not exist afterwards. (Awk-ing
  the `get svc` table picks the wrong column; the jsonpath is unambiguous.) Keep new
  app ports in their own range rather than reusing, and reserve 31000–31999 for
  ephemeral-env NodePorts so they stay greppable.
- kaniko `COPY *.whl /tmp/thing.whl` (glob + a file destination) renames the
  artifact and pip then rejects it (`Invalid wheel filename`) — `COPY *.whl /tmp/`
  and glob inside the `RUN`. Pass `--cache=true --cache-dir=/cache` with a
  hostPath cache so apt/pip layers survive a rerun of the build pod.
- **kaniko resolves `COPY` sources from the build-context ROOT**, not from the
  Dockerfile's own directory: a file staged as `files/xdg-open` must be
  `COPY files/xdg-open …`. `COPY xdg-open …` dies with
  `failed to get fileinfo for /ctx/xdg-open: no such file or directory`, which
  reads like a broken context. Stage the Dockerfile at the top of the directory
  `--context=dir:///ctx` names and mirror its relative paths exactly.
- **An upstream release image plus one small addition is a legitimate build** and
  is far cheaper than building the project from source: `FROM <published-image>:<pinned-tag>`
  + `COPY files/<thing> /usr/local/bin/<thing>` + `RUN chmod 0755 …` builds in ~15 s on
  kaniko. Pin the upstream tag explicitly (Docker Hub
  `/v2/repositories/<org>/<repo>/tags?ordering=last_updated` shows the current one) instead of
  `latest`, and let the derived tag record its parent (`v8.0.40-xdg1`).
- **Sort each fix into "live-applicable" or "image-only" before rebuilding.** A kaniko round costs
  ~4 minutes of wall clock, so rebuilding per tweak burns a whole session (seven tags in one pass is
  the failure mode). Anything under `$HOME` — launcher scripts, i3/xfce configs, seeded autostart
  entries, profile state — can be written straight into the running pod and is preserved, because
  `~/.config` is the hostPath: apply with `kubectl exec`, verify, then mirror the same text into the
  entrypoint so future instances get it. Only what lives under `/usr` (apt packages, patched
  `.desktop` files, PATH symlinks) actually needs a rebuild — batch those and bump the tag once.
- **A rebuilt image under the SAME tag is not picked up**: containerd keeps
  serving the cached digest for an `IfNotPresent` tag, so the pod runs old code
  and your fix looks like it did nothing. Bump the tag or set
  `imagePullPolicy: Always` (cheap against the in-cluster registry).
- **Bumping an app's image version**: edit the Deployment's
  `spec.template.spec.containers[].image` (`kubectl set image deploy/<app>
  <container>=<image>:<tag>`, or Headlamp's **Deployment** editor). The
  `imageID: <image>@sha256:...` line visible in Headlamp is kubelet-reported
  **Pod status** — read-only and derived; it updates itself when the new
  ReplicaSet's pod pulls, and a Pod's image field cannot be edited at all.
- **Verify a tag exists before pinning it** via the registry *manifest*
  endpoint, not `tags/list` (which paginates 100/page and will report tags that
  do exist as missing): `curl -D- -o /dev/null -H "Authorization: Bearer
  <ghcr-token>" .../v2/<org>/<repo>/manifests/<tag>` → `200` + a
  `docker-content-digest` header.
- Before a multi-minor upgrade of an app with hostPath state, tar its state
  dir: schema migrations are not guaranteed reversible, and the rollback (set the
  old tag back) only restores the binary.
- Pin the dependency closure (`constraints.txt` frozen from the venv that was
  actually tested) when `pip install`ing a wheel: an unpinned install of a
  moving-target project drifted to `more-itertools 11`, which removed
  `zip_equal`, and the app died on import.
- Pushing test images INTO the registry from a pod: raw curl/wget blob
  uploads fail on digest/PUT semantics — use `regctl image copy` (its
  binary isn't on PATH in the distroless image; call it via `--host` or
  absolute path). **A registry 404 on a manifest is often just a missing `Accept`
  header**: kaniko pushes a single `application/vnd.oci.image.manifest.v1+json`,
  so the index/`manifest.list` header alone still 404s — send the full list
  (`application/vnd.oci.image.manifest.v1+json`,
  `application/vnd.docker.distribution.manifest.v2+json`,
  `application/vnd.oci.image.index.v1+json`,
  `application/vnd.docker.distribution.manifest.list.v2+json`) and confirm with
  the returned `Content-Type` + `Docker-Content-Digest` before concluding an
  image is missing. `curl -f` turns that 404 into a silent empty result.

## Pruning discipline (user-directed)

User wants a MINIMAL node ("drop the random shit"). Procedure: `kubectl
get pods -A` + `get svc`, list what runs, delete leftovers of past
debugging in the SAME session, and ask once about anything you did NOT
provision yourself (another project's workload such as `proj_index` stays
until the user says). Deleting a Deployment leaves its Service orphaned —
delete the Service too, then sweep the objects only it used: its ConfigMaps and
Secrets (VPN credentials, API keys) and any `*-proxy` Service its sidecars
registered. Those never show up in `get pods` and will otherwise sit there for
months. When the object was never tracked in git, capture its spec first
(`kubectl get deploy,svc <name> -o yaml > <name>.yaml.captured`, commit it) so
the deletion is reversible, and keep hostPath state + Secrets by default — then
state explicitly in the report what was kept and the one command that restores
it. Pruning is reversible: manifests live in
`agent/node-manifests`, so `kubectl apply` restores anything. The node also
reboots itself cleanly every few days (all pods recover; cause
undiagnosed) — never trust an `AGE` column for long-running inference;
check uptime first.

## The standard deploy path (use this, don't re-derive it)

`agent/node-manifests` carries **`talos-deploy.sh`** + **`DEPLOY.md`** — the one command path
from a project directory to a reachable URL:

```
talos-deploy.sh build  <project-dir> <image-name> [tag]
talos-deploy.sh apply  <manifest.yaml>
talos-deploy.sh verify <service-name> [path]
talos-deploy.sh ports | status
```

**Exposure is already automatic — the build/deploy sequence is the only thing you supply.**
`talos-edge` maps the first label of the `Host` header to a **Service name** (rebuilt from the
cluster API every 10 s), so a Deployment + correctly-named Service is reachable at
`<name>.example.com` with no Caddy edit, no DNS change, no restart; `servicedash` lists it on its
own. Therefore "make it available" == "get a Deployment + Service running".

**The deliverable is a REACHABLE URL, not a manifest.** A project with a `deploy/` directory
and a hand-written Deployment is not delivered — the user's question is always "can I open
it?". Finish every deploy by fetching through the front door (`talos-deploy.sh verify <name>`)
and quoting the real status code, and treat "it isn't actually on the node" as a gap to close
in the same session, not a note to leave. Manifests written but never applied read as a
completed task to everyone except the person who tried to use it — and the user will find out
by asking.

**Carry the links into EVERY subsequent report, not just the deploy.** User-stated
preference: any status update about a project should end with its URL(s) — the live URL, the
page/player link, or at minimum the repo — so they never have to dig through notes or
bookmarks to find it. Verify each link resolves (`curl -s -o /dev/null -w '%{http_code}'`)
before quoting it, and label which are live versus pending deploy, so a link that 404s
because the feature is not shipped yet is not mistaken for a broken deployment. A short
fenced block is the right shape:

```
Live      https://<name>.example.com/
Page      https://<name>.example.com/<path>
Repo      https://git.example.com/agent/<repo>
```

Private Gitea links are FINE to hand over — the user is always authenticated there, so do
not caveat or omit them. Note for your own verification: Gitea answers **404, not 403**, for
a private repo seen without credentials, so an unauthenticated curl is not evidence the repo
is missing — check it through the API with `GITEA_API_TOKEN` before concluding anything.

**Percent-encode `_` (as `%5F`) in any URL that carries a token, before putting it in chat.**
The chat renders markdown, and `_…_` inside a URL is eaten as italics: the *href the user clicks
is not the string you typed*, so a tokenized link silently 401s while the token in the adjacent
code block is correct — measured on the dsh-tor web UI token, and it cost the owner two rounds of
"that doesn't auth". `%5F` is decoded by the server (verified 200 + cookie on both the
`*.example.com` and NodePort forms); `-` in a token is safe, `_` is not.

**When the owner asks for access, lead with the clickable link itself — detail goes AFTER it.**
An access answer that opens with a wall of addresses, tokens and verification prose and ends
with the URL reads as not answering ("can I just have a fucking link please"). One tapped link
first (percent-encoded, verified), then the token block, then the explanation; keep the raw token
in a code block for clients that mangle hrefs.

PITFALL — **a build succeeding is not a deploy succeeding.** The image can build clean, the
manifest apply clean, and the Service still be dead. Always read the POD LOG after the first
rollout rather than assuming the readiness probe's absence is just slowness.

PITFALL — **never name an app env var `<SERVICE>_PORT`.** Kubernetes injects service-link env
vars for every Service in the namespace, so a Service named `foo` sets
`FOO_PORT=tcp://<clusterIP>:<port>` inside every pod. An app reading `FOO_PORT` parses that
string as an int and dies at startup (`ValueError: invalid literal for int() ... 'tcp://10.x.x.x:8080'`).
Cost a crash-loop on the first `reader-app` deploy. Rename the variable (`FOO_HTTP_PORT`) AND/OR
set `enableServiceLinks: false` on the pod spec.

PITFALL — **`kubectl cp` ships the whole project, including `.venv*` and model/build dirs.**
Stage the build context with a tar pipe plus excludes instead
(`tar cf - --exclude=.git --exclude=.venv312 --exclude=out . | kubectl exec -i <pod> -- tar xf - -C /ctx`).
On `reader-app` that was the difference between ~1.5 GB and 400 KB of context.

PITFALL — **a Dockerfile is not always at the project root.** `reader-app` keeps it at
`deploy/Dockerfile`; discover it (`Dockerfile`, `docker/Dockerfile`, `deploy/Dockerfile`)
rather than assuming, and interpolate the found path into the kaniko `--dockerfile` arg.

PITFALL — **never let a committed manifest carry a live Secret, and make the apply path
STRIP the placeholder.** A manifest that is also the source of truth for a Secret will
clobber the real value back to `REPLACE_ME` on every `kubectl apply`. The pattern that
works: the manifest keeps an obvious placeholder, the apply script creates the Secret only
if it is absent (generating a token on first run), and it filters the Secret document out of
the stream before applying —
`python3 -c "…re.split(r'^---\s*$', text, flags=re.M)…" | kubectl apply -f -`.
Leaving an existing Secret alone also matters for rotation: regenerating it silently breaks
every client already holding the old token. Test the filter offline and assert the
placeholder never appears in what would be applied.

PITFALL — **do not run a workload whose entrypoint does not exist yet.** A Deployment
shipped for a process still stubbed as `NotImplementedError` only crash-loops and pollutes
the cluster (restart counts, noisy events, a permanently-not-ready pod). Keep the wiring in
the manifest with `replicas: 0` and a comment naming the milestone that turns it on, so the
Service/selector/labels are already correct when it is scaled up.

**The debt that creates lands LATER, so pay it at the milestone.** A `replicas: 0`
leftover from a stub era does not announce itself when the real implementation ships:
the sync path keeps working, every gate that exercises the sync path stays green, and
only the ASYNC path is broken — jobs queue forever against a worker that is not
running while the UI waits in silence. A `202`/queued response looks like success, so
nothing surfaces the fault until a user submits something big enough to go async. So:
when a component graduates from stub to real, flipping `replicas: 0` is part of THAT
milestone's definition of done, and the acceptance gate must drive the async path to a
terminal state rather than assert it was accepted. The tell is
`kubectl get deploy <app>-worker` showing `0/0` READY — and note `kubectl scale` fixes
the RUNNING cluster while the committed MANIFEST is what a redeploy restores, so fix
both or the next apply silently re-breaks it.

PITFALL — **an image that declares only `CMD` has no entrypoint to prepend args to.** Setting
`args:` alone REPLACES `CMD`, so the container dies in `runc` with
`exec: "--config": executable file not found in $PATH` — and `kubectl logs` is **empty**, so it
reads like an app crash with no output. `FROM debian; CMD ["./app"]` images are in this class:
restate the binary as `command: ["./app"]` alongside `args: [...]`. The tell is
`containerStatuses[*].lastState.terminated.reason: StartError` (exit 128) with a blank log;
read `-o jsonpath='{…lastState}'` before blaming the app's config.

PITFALL — **a seed/fix-perms initContainer needs its OWN `volumeMounts`.** Declaring them only
on the app container leaves the init container writing into its own layer: the `cp` fails, the
pod reports a bare `Init:Error`, and the log is a one-liner like
`cp: can't stat '/seed/config.yaml': No such file or directory` that points at the ConfigMap
rather than at the missing mount. Mount every hostPath and ConfigMap the init step touches, on
the init container itself, and confirm with `kubectl logs -c <init>` — not the pod phase alone.

PITFALL — **a Secret mounted with k8s' default mode is unreadable by the container's non-root uid.**
Secret volumes are created root-owned with whatever mode you set, so `defaultMode: 0400` plus
`runAsUser: 1000` yields a file that exists, looks right in `ls -l /run/<x>/`, and cannot be
opened. The consumer then reports a MISSING credential, not an EACCES — git says
`could not read Username for 'https://…'`, an app says "no credentials found" or renders an empty
config, and the entrypoint's `[ -r … ]` guard silently takes its fallback branch. Use `0444` for a
file an unprivileged process must read, or `0440` plus a matching `fsGroup`. Check it from inside
the pod (`kubectl exec … -- ls -l /run/<x>`) before debugging the consumer.

PITFALL — **an apply script that sources a secrets file must `set -a` first.** `. ./.secrets.env`
sets shell variables that are NOT exported, so a follow-on `python3 - <<PY` render dies with
`KeyError: 'CLIENT_KEY'` while the same lines work typed into an interactive shell. Use
`set -a; . ./.secrets.env; set +a`, or export explicitly.

PITFALL — **an app's config path is not always `./config.yaml` next to the workdir.** When the
config directory is a hostPath (which is what you want when the app writes its own config or
ships a control panel beside it), pass `--config /app/config/config.yaml` explicitly; the
default relative path then resolves inside the mount point and the app dies with
`failed to read config file: open …/config.yaml: no such file or directory`.

PITFALL — **a rebuild under the SAME tag is invisible unless something forces a pull** —
see the image-supply section above; bump the tag per round and treat the tag as part of the
round's identity.

**Desktop-oriented CLI tools run headless here — "it opens a browser" is not a blocker.** Bake
an `xdg-open` shim at `/usr/local/bin/xdg-open` that prints the URL to stdout and exits 0, and
finish OAuth through the app's own management API by posting the pasted redirect URL back.
Recipe, endpoints and the localhost-redirect trap: `references/headless-oauth-and-browser-shim.md`;
shim to copy: `templates/xdg-open-faux.sh`. Prefer baking it into the image over `--no-browser`:
the flag only covers the CLI paths, while the server's own management/TUI paths call the
browser-opener directly, and a container image ships no `xdg-open` at all.

## hostPath pitfalls (both verified the hard way)
- **Never use `subPath` on a hostPath volume here.** The mount comes up as an
  empty, root-owned *overlay* directory instead of the host directory (`mount`
  shows `overlay on /s`; the inode differs from the host path), so the app can
  never write state — measured as `sqlite3.OperationalError: unable to open
  database file` plus a `PermissionError` on the app's own home directory.
  Mount each host directory as its own hostPath volume instead.
- hostPath dirs are created root-owned and `fsGroup` does NOT chown them: add a
  root `fix-perms` initContainer that `chown -R <uid>:<gid>`s the mounted dirs,
  then run the app container as its own non-root uid. Write-test as that uid
  (`touch` in a probe pod) before blaming the app.
- SELinux is on (`selinux=1` in cmdline) but **permissive** (`enforce=0`) — EACCES
  on hostPath is DAC/ownership, not MAC.
- **A namespace with no PodSecurity label enforces `baseline`, which FORBIDS hostPath** —
  the pod is never created at all and the only symptom is
  `ReplicaFailure: FailedCreate … violates PodSecurity "baseline:latest": hostPath volumes`
  (a `kubectl get pods` shows nothing, so it reads like a scheduling problem). Label the
  namespace first: `kubectl label ns <ns> pod-security.kubernetes.io/enforce=privileged`.
  Hit on ns `desktop-pod`; `default` was already labelled.
- **Do not mount a hostPath at a SUBDIRECTORY of a directory the image populates at
  startup.** Mounting `~/.config/AutoClaw` makes kubelet create `~/.config` itself as
  `root:root`, and the desktop-pod images' `cp -rp /home/desktop-pod-default-profile/. /home/desktop-pod-user/`
  then dies with `cannot create directory '/home/desktop-pod-user/./.config/xfce4': Permission
  denied` → CrashLoopBackOff. Mount the WHOLE `~/.config` as one volume and chown the
  mountpoint in the init container.
- **Running an AppImage here**: there is no `/dev/fuse` in an unprivileged pod (see the
  capability limits above — a privileged pod CAN mount FUSE, but the app container need not),
  and `--appimage-extract` (and
  `--appimage-extract-and-run`) work WITHOUT FUSE — the runtime handles the flag before it
  tries to mount. Extract to a fixed dir (`/opt/<app>/squashfs-root`) rather than letting it
  self-mount under a random `/tmp/.mount_*`, both for a stable path and because path-discovery
  in downstream tools breaks otherwise. `chrome-sandbox` ships **non-setuid** in the AppImage
  and there is no usable userns, so Electron needs `--no-sandbox`.
- **Only `~/.config` may be a hostPath under the home dir.** A hostPath at
  `~/.local/share` (or any other sibling) makes kubelet create `~/.local` itself as
  `root:root`, and the desktop-pod startup `cp -rp /home/desktop-pod-default-profile/. /home/desktop-pod-user/`
  dies with `cp: preserving times for '/home/desktop-pod-user/./.local': Operation not permitted`
  → CrashLoopBackOff. Only `~/.config` may be a volume (its own root is chowned in the init container);
  everything else in the session lives in the container layer, so recreate it at runtime from a
  persisted launcher instead of trying to persist it.
- **A desktop GUI app's login does not survive a pod restart unless the image has a keyring
  daemon.** `kasmweb/*-desktop` ships libsecret but **no `gnome-keyring-daemon`**, so a
  Nextcloud/GNOME-ish client stores its token in memory, comes back unauthenticated after the
  restart, and silently stops syncing (empty folder, no error). Prove it with a probe file plus
  a `PROPFIND` before blaming the server. For repeatable multi-instance desktops sync headless
  instead — an `rclone` sidecar (same pod, shares the folder volume, creds from a Secret) needs
  no build and no keyring. Point the rclone webdav remote at the ACCOUNT ROOT and use the
  instance name as the copy suffix: pointing it at `<url>/<instance>` makes `rclone mkdir nc:`
  a silent no-op and every copy 404s.
- **Check whether a product already ships the whole stack before building one.** `trycua/cua`
  (`ghcr.io/trycua/linux`) is an XFCE-on-Xvfb container with a per-window stream API
  (`StreamService/ListTargets` → `window_stream`), an MCP agent driver (`/mcp`, 63 tools) and a
  browser viewer; it runs unprivileged on this node (measured: ~2 m CPU idle, ~236 m with one
  viewer attached). Prefer it over hand-rolling a renderer plus control API — the viewer-ticket
  and HTTPS rule, the `/dev/uinput` focus caveat, the licence note and the probe commands are in
  `references/gui-desktop-workloads.md`.
- **A GUI app started from `kubectl exec` has NO launcher in the session.** Launching it once
  leaves the user with no icon, no menu entry and no way back after closing the window — they
  will ask "how do I reopen this?" and there is nothing to click. Any GUI app in a Kasm desktop
  is not delivered until it has an icon: write `~/Desktop/<app>.desktop`,
  `~/.local/share/applications/<app>.desktop` and `~/.config/autostart/<app>.desktop` (the first
  two for relaunching, the third because `~/Desktop` is not persisted but `~/.config` is on a
  hostPath). Point `Exec=` at a small wrapper in the persisted app dir, not at the AppRun path
  with args — and keep `xfce4-panel -r` OUT of the install script: it blocks a non-interactive
  `kubectl exec` forever with no output, which reads as a hung pod.
- **`kubectl exec` does NOT inherit a running desktop session's environment.** `DISPLAY` and
  `DBUS_SESSION_BUS_ADDRESS` come back empty in an exec'd shell even though the session has
  them, so a GUI launch from exec fails with "cannot open display". Read them off the live
  process: `tr '\0' '\n' < /proc/$(pgrep -u <user> -x xfce4-session)/environ | grep -E '^(DISPLAY|DBUS_SESSION_BUS_ADDRESS)='`.
  `kasmweb/*-desktop` images already carry the full Electron runtime lib set (libnss3,
  libatk-bridge, libgtk-3, libgbm, libasound, libcups, libdrm, libxkbcommon, libatspi) plus
  curl/wget/tar — check before building an image for a GUI app.

## Netbird and VPN egress — the always-on rules

Full procedure, peer-diagnosis steps and the Gluetun sidecar recipe live in
`references/netbird-and-vpn-egress.md`. What must hold every time:

- The netbird client is a privileged **`hostNetwork`** Deployment in ns `netbird`
  (state hostPath `/var/lib/netbird`), so `wt0` lives in the host netns and
  NodePorts answer on the netbird IP. The node registers **only** its netbird
  address as `InternalIP` — the LAN address is not discoverable from the API, so
  service-facing apps take it explicitly (`NODE_LAN_IP`).
- **This node advertises no netbird network routes, so `*.example.com` does not work
  from an overlay-only device.** `netbird routes list` → *No networks available*, and
  `*.example.com` resolves to the **LAN** address `192.168.0.38`, which a peer that is
  only on the overlay has no path to. What always works from any peer is the raw node
  address, because NodePorts bind on `wt0` too:
  `http://100.121.29.183:31074` (deskview), `:31060` (xpra). So when the owner reports
  a mobile client that "sometimes works", the question is whether that device was on
  the LAN — and the bookmark to hand him is the **IP form**, not the `.example.com` name,
  unless some other peer is advertising `192.168.0.0/24`.
- Diagnose remote-access trouble from the node outward, and never from a single
  symptom: `netbird status` first, then prove the node serves (hostNetwork pod,
  `curl` the NodePort on the netbird IP), then ping every peer. A peer stuck
  `Connecting` with zero handshake and 100% loss is an offline client, not the node;
  a name that fails while the raw 100.x IP works is DNS, not routing.
- Gluetun runs as a sidecar here (`/dev/net/tun` + kernel WireGuard exist), and
  sharing the pod netns makes the VPN mandatory rather than advisory. Move its
  control server off `:8000` (the app's port) and never to `:9999` (its internal
  healthcheck) — `:9998`; keep the UI reachable with `FIREWALL_INPUT_PORTS`; exempt
  `*.example.com` from DNS-rebinding protection or local names stop resolving.
- As a gateway it composes cleanly with an unprivileged workspace that merely `REDIRECT`s to
  it: `SOCKS5_ENABLED=on`, `SOCKS5_LISTENING_ADDRESS=:8388`, `HTTPPROXY=on` (note: **not**
  `HTTP_PROXY` — the underscore form is silently ignored and nothing binds on 8888). **Prefer
  `VPN_SERVICE_PROVIDER=airvpn` with `SERVER_COUNTRIES` and set NO endpoint/port**: provider mode
  owns server selection, and the owner's other (off-node) gluetun instance holds one AirVPN
  WireGuard port exclusively, so pinning one both collides and is rejected
  (`endpoint port is not allowed: … must be one of 1637 or 47107`). Use `provider=custom` +
  `WIREGUARD_ENDPOINT_*` only when a specific `.conf` endpoint must be reproduced. AirVPN's
  country list is fixed and has **no Australia** — nearest from Perth are Singapore, Taiwan,
  Japan, New Zealand. And **probe readiness on the response BODY, never the status code** — both
  obvious control-server routes return 200 with the tunnel down.

## GUI / desktop workloads in a container

Depth and the probe recipes: `references/gui-desktop-workloads.md`. For the whole class — the
Cua API surface and the mobile per-window client (view gestures never click, aim mode, resize
presets, normalized pointer input) — use the `agent-desktop-containers` skill; this file keeps
only what is specific to this node.
**The display stack is decided: CUA (`cua-spacesd`) plus the deskview web UI.** Do not re-open
it — no X2Go, no xpra, no per-service VNC viewer. The recipes are `deploy/workspace-cua/`
and `deploy/deskview/`; the cost rules that still matter (one viewer at a time, CPU per
attached stream, software H.264 on a GPU-less node) are in the reference.
The rules that must hold every time:

- **The display and the session bus live in the pod, not in your shell.**
  `kubectl exec` does NOT inherit the desktop session env — `DISPLAY` and
  `DBUS_SESSION_BUS_ADDRESS` come back empty while `Xvfb`/`Xvnc` and the session
  `dbus-daemon` are demonstrably running. Read them from a live process's
  `/proc/<pid>/environ` before scripting anything against the session.
- **Probe the network by exec-ing into a pod that already exists**, not with
  `kubectl run --rm` — a throwaway pod must schedule and pull an image first, and
  a slow pull surfaces as `timed out waiting for the condition`, which reads as a
  network failure and isn't one. Verify a third-party API from the pod that will
  actually call it.
- **Pipe a script into `bash -s` for anything multi-line.**
  `kubectl exec -- bash -lc '<multi-line>'` mangles newlines and quotes, and the
  truncated result looks like a broken tool; `kubectl exec -i <pod> -- bash -s <
  probe.sh` is exact. But when the payload itself carries `$(…)`, a `for` loop or
  nested quotes, even a quoted heredoc into `bash -s` can come back with **no output
  at all**, which reads as a silent failure rather than a syntax problem — write the
  probe to a file and run it instead: `base64 -w0 probe.py | kubectl exec -i <pod> --
  bash -c 'base64 -d > /tmp/p.py; python3 /tmp/p.py'`. Prefer a Python probe with a
  table of targets over a shell loop; it survives quoting and prints every result.
- **`pkill -f <pattern>` inside an exec'd script kills the script itself.** pkill matches the
  whole command line and the `bash -lc` payload contains the pattern too, so the call returns
  exit 143 with no output and reads as "the pod hung" or "nothing happened". Bracketing the
  pattern (`[g]oogle-chrome`) only helps when the string appears nowhere ELSE in the script — it
  fails the moment the same text is in a path (`~/.config/google-chrome`). Kill by exact process
  NAME instead: `for n in chrome google-chrome google-chrome-stable; do pkill -x "$n"; done`.
- **Idempotent config seeding: grep for the LINE SHAPE you append, not a token it shares.**
  `grep -q 'AutoClaw-start.sh' i3/config || echo 'exec … AutoClaw-start.sh' >> i3/config` looks
  right but silently does nothing when another directive already mentions that token (a
  `bindsym … exec AutoClaw-start.sh` keybinding) — the startup line never lands and the app only
  runs when a human clicks it. Anchor the check to the shape: `grep -q '^exec .*AutoClaw-start'`.
- **One Pod, two containers sharing a hostPath beats two Pods sharing a live
  daemon.** Containers in a pod share volumes by construction, so "the app and
  the tool must see the same state" is a volume question, not a bus question.
  Reach for a shared D-Bus socket / keyring / daemon across pods only after
  proving no env-var escape hatch exists (see the planning section below).
  EXCEPTION — **an X display cannot be shared between containers at all**, so anything that
  synthesises input with `xdotool` must run in the SAME container as the X server; a tidy
  "desktop container + API sidecar" split silently cannot click anything. On the CUA images the
  driver is in-process with the desktop, which is why this has not bitten there — keep it that way.
- **Focus before you click in any agent- or phone-driven control path**, and poll captures on a
  human cadence. A synthetic click with no pointer history lands on whatever the session last had
  focused, so activate the window first (`WindowsService/Activate` on a CUA workspace, i.e. what
  deskview's window picker does) and then send the click. Polling a capture every second
  self-throttles the container (measured 669 CFS throttle events) so even cheap endpoints feel
  broken; capture with `xwd|convert` (~0.2 s) rather than `import -window` (~1.3 s).
- **Before writing a viewer, fork the reference client, not the idea.** The CUA stack ships
  working clients (`libs/cua-spacesd/examples/browser/window-stream-client.html` upstream, and our
  forked deskview in `deploy/deskview/`), and the wire rules are unforgiving: gRPC-Web framing,
  the media subprotocol carrying the ticket, per-window canvases, and pointer maths that treats
  `clientX` as a DESKTOP coordinate. A server-side capture-and-poll page is a monitoring tool, not
  a client, and it makes correct touch input impossible.


## Driving AutoClaw in the workspace (GUI-only agent)

AutoClaw 2.0.3 is Zhipu's `zwork`: an Electron shell over an embedded
**`@earendil-works/pi-coding-agent`**, extracted at `/opt/autoclaw-app/squashfs-root` and run
as the desktop session's own app.

**When the owner names a GUI agent, he means DRIVE it.** Handing back "here are the clicks, you do
it" reads as not doing the job — exhaust the scriptable route (CDP, a DOM read, the app's own
SQLite) first, and ask for a human step only when the app genuinely cannot complete it on its own
(a captcha with no bound callback listener is that case). Say which part you drove and which one
needs him. The workspace image ships no `node`, but
`ELECTRON_RUN_AS_NODE=1 /opt/autoclaw-app/squashfs-root/AutoClaw2` **is** Node v24, so the
bundled CLI under `resources/app/node_modules/@earendil-works/pi-coding-agent/dist/cli.js`
will execute with the usual flags (`-p`, `--mode json`, `--provider`, `--model`, `--session`).

**It carries no credentials of its own.** `~/.pi/agent/auth.json` is `{}`: the Z.ai login the app
holds lives inside the app's own config dir under `~/.config/`, not in pi's credential store, and
the managed `model_connections` row exposes only a `credential_version` id — there is nothing to
copy across. So the app's own task UI is the working path, and running the embedded CLI headless
would need a Z.ai **API key** supplied to it directly — the route to take when the GUI login cannot
be completed at all.

- Task UI: **Ctrl-N** opens a fresh task — composer plus `Default proj…` (working directory),
  `Default permissions`, `Agent cluster`, model (`Auto`) and a send arrow. Put the absolute
  working path into the prompt text; the directory picker is the fragile control.
- **Driving the composer end to end.** (1) Overlays at `z-[1500]`: a `role=dialog` panel PLUS a
  full-screen backdrop (`div.fixed.inset-0`) that is NOT `role=dialog` and eats coordinate
  clicks — hide both, or skip the click. (2) `document.querySelector('textarea').focus()` then
  `Input.insertText` with the brief as ONE argument; read back `textarea.value.length`
  (click-then-type inserts nothing). (3) **Submit with a real Enter** — a mouse click on `Send`
  and `.click()` both do nothing; dispatch `rawKeyDown` → `char` (`\r`) → `keyUp`,
  `windowsVirtualKeyCode: 13`. Textarea back to 0 chars = it went. (4) Confirm the TARGET:
  `work_sessions.workspace_id` = the `is_default=1` workspace, and `work_runs.workspace_root`
  = your repo.
- **When the owner asks for a URL to take control, give it and STOP driving.** Hand over the
  browser client plus the password (`https://workspace-legacy.example.com/`, `<vnc-password>`) and
  stop issuing CDP input into a session he is using — a synthetic click arriving in his desktop
  reads as the UI acting on its own. Keep reading state (`body.innerText`, `work_runs.status`)
  if you must; keep clicking to a minimum and say which click was yours.
- Screen automation must run **in the same container as the X server** — this pod is a single
  container, so `DISPLAY=:100` works directly. `wmctrl -l` gives window ids,
  `xdotool windowactivate --sync <id>` then `xdotool key ctrl+n` is the reliable way in;
  `xwd`, `import`, `convert`, `xdotool` and `wmctrl` are all installed.
- **Downscale a capture before handing it to the vision analyser**: a full 1920×1080 PNG times
  out; `xwd -root -silent | convert xwd:- -resize 1100x shot.png` answers in seconds. Copy it
  out with `kubectl cp` and inspect that.
- Moving work in and out: `ws-clone <repo>` already authenticates (Secret `workspace-git` at
  `/run/git`). For a throwaway test the owner may prefer a plain copy, which is also fine:
  `tar czf - --exclude=.godot --exclude=build . | kubectl exec -i <pod> -- tar xzf - -C <dir>`.
  Either way the parent copies results back, runs the gates and does the Gitea push — a
  workspace agent that pushes by itself skips the review gate.
- **PITFALL — restarting the app to make it re-read its state DESTROYS the Z.ai login.** The
  OAuth session is not durable across a process restart: kill `AutoClaw2` and relaunch
  `~/.config/autoclaw-start.sh`, and the app returns on the *"Welcome to AutoClaw → Continue
  with Zai"* screen with no sidebar and no credits. So treat the running app as **stateful and
  single-life**, and **decide every launch flag BEFORE the owner logs in** — adding a debug port
  afterwards costs the session and a manual sign-in.
- **Re-login IS scriptable over CDP — but only while the app's own callback listener is bound.**
  A synthetic `xdotool` click does not pass the Alibaba *"Confirm you are not a robot"* widget; a
  Chrome-DevTools `Input.dispatchMouseEvent` (or an element-level mousedown/mouseup/click on
  `.aliyunCaptcha-checkbox-icon`) does, and the same technique clicks the Z.ai consent page's
  `Continue`. The catch is on the app side: the flow redirects to
  `http://localhost:<port>/auth/callback-zai` and **only a FIRST-BOOT instance holds that
  listener**. Measured: an app restart, a `kubectl rollout restart` of the deployment, and the
  fresh container it produces ALL leave it unbound — ports sampled at 20/40/60 s after a clean
  launch, then once per second through an entire login flow, showed nothing but xpra's 14500,
  while Chrome still reached the redirect URL and got connection-refused. So check `/proc/net/tcp`
  for a callback port BEFORE touching a captcha: with none open the login cannot complete and the
  session is LOST, not recoverable — do not spend rounds on captcha clicking or on "try a restart
  again". Once it is gone, do not promise a re-login: move the work to a path that needs no app
  login, or tell the owner plainly that the instance needs a rebuild. When the listener IS up,
  drive the whole flow by script (captcha element → consent `Continue`) and confirm success from
  the app's own `work_sessions`/`work_runs` counts, never from a screenshot.
- **The project/workspace list is SQLite, not a JSON file:**
  `~/.config/AutoClaw-oversea-official/accounts/<hash>/runtime/runtime.sqlite`, tables
  `work_workspaces` (`workspace_id, owner_id, display_name, root_path, is_default, lifecycle,
  initialization_kind, trust_status`) and `work_workspace_folders` (`workspace_id, folder_path,
  is_primary`). Copy the DB aside before touching it, reuse the existing `owner_id`, and set
  `lifecycle='active'` + `trust_status='trusted'` to match an app-created row. A row inserted
  into a RUNNING app is invisible until a restart — which trips the login trap above — so this
  is the right path only when a human is already going to log in; otherwise use the in-app
  project picker.
- **PITFALL — a task send fails with `workspace_materialization_missing` when the selected
  workspace has no initialization record.** The send path materializes the workspace it is
  pointed at, and a row you INSERT into `runtime.sqlite` is not enough: the app also needs its
  `work_workspace_initializations` entry, and the renderer keeps the workspace it loaded at
  startup (a reload does not re-read it). This image is also half-migrated — both pre-existing
  workspaces still point at `/home/desktop-pod-user/...`, which no longer exists now that the container
  user is `desk`, so the *default* project cannot materialize either. Consequence: do not spend
  rounds on SQLite surgery to conjure a project. Either add the folder through the in-app picker
  (which writes the init record properly) or hand that one action to the owner, and keep the
  absolute path in the prompt text as a second belt.
- **The model connection is a managed proxy, not a token you can reuse:**
  `model_connections` shows `provider=zwork-managed`, `protocol=openai-completions`,
  `base_url=https://autoglm-api.autoglm.ai/autoclaw-proxy/proxy/autoclaw`, and a
  `credential_version` that is a 36-char version id — the real credential lives behind the
  app/proxy. So there is nothing to copy into `~/.pi/agent/auth.json`; the embedded pi CLI
  cannot be repointed at the owner's Z.ai credits.
- **Verify a synthetic click deterministically instead of asking the vision model.** Desktop
  introspection is slow and flaky at full resolution — expect a fair share of `vision_analyze`
  calls to time out even on a downscaled crop, so never build a control loop on it. Prefer the DOM
  over CDP when the target is Electron; otherwise measure rather than trust: capture the region
  before and after
  (`xwd -root -silent | convert xwd:- -crop WxH+X+Y +repage a.png`) and diff them with
  `compare -metric AE a.png b.png null:` — `0` means the click did not land on anything. To
  *locate* an element without vision, dump `convert shot.png -colorspace gray txt:-` and parse
  for rows with long runs of bright pixels (the pill/button/card shows up as consecutive rows of
  a wide run; wrapped text shows as narrow repeating bands). Read identity/state with a
  downscaled capture + vision once you know where to look.
- **Drive the app over Chrome DevTools Protocol instead of guessing coordinates.** Launch it with
  `--remote-debugging-port=9222` (`~/.config/autoclaw-start.sh --remote-debugging-port=9222` — the
  launcher `exec`s `AppRun "$@"`, so it passes through), read `http://127.0.0.1:9222/json/list` for
  page targets, and drive them with a small CDP client you write against that JSON endpoint:
  `Runtime.evaluate` for DOM reads (`document.body.innerText`, element rects, `location.href`),
  `Input.dispatchMouseEvent` for a real click, `Input.insertText` to type. **The image has no
  `node`, but the
  Electron binary IS Node** — `ELECTRON_RUN_AS_NODE=1 /opt/autoclaw-app/squashfs-root/AutoClaw2
  script.js` runs any CDP client you write (Node 24 ships global `fetch` and `WebSocket`). Locate
  elements by DOM query and click the centre of their `getBoundingClientRect()`; that replaced a
  dozen rounds of screenshot archaeology in one step and is the only dependable way to hit a
  checkbox, a menu row or a consent button.
- **A running Chrome cannot be handed a debug port** — mirror its profile instead
  (`cp -a ~/.config/google-chrome /tmp/chromeprofile`, `rm -f /tmp/chromeprofile/Singleton*`,
  relaunch with `--user-data-dir=/tmp/chromeprofile --remote-debugging-port=9223 <url>`), so the
  cookies survive and the OAuth consent page renders already signed in; then list its buttons with
  `eval` and click the one named `Continue`/`Authorize`. Start it with `setsid … &` plus
  `< /dev/null`, or the process dies with the `kubectl exec` shell.
- **Verify a GUI action by the app's own database, not by pixels.** AutoClaw records
  `work_sessions`, `work_runs` and `work_commands` in `runtime.sqlite`; if those counts did not
  move, the send never became a task however the screen looked.
- **Display values for scripting — read them from the live session; they differ per pod
  generation.** Retired xpra pod: `DISPLAY=:100`, `XAUTHORITY=/home/desk/.Xauthority`, root
  window the *resized* desktop (~1006x732), not xvfb's 1920x1080 default. CUA pods: user
  `cua`, `DISPLAY=:1`, session bus `unix:path=/run/cua-desktop/bus`,
  `XDG_RUNTIME_DIR=/run/cua-desktop`, root window = the CUA resolution (1280x800 for
  `workspace-godot`). Either way derive click coordinates from `xwininfo -root`, not from the
  framebuffer size in the launch args, and read DISPLAY/DBUS off the live `xfce4-session`
  process rather than hardcoding them.

## Preparing a CUA workspace for a GUI agent

Setup order (toolchain → clone → launcher/autostart → launch with the session env → hand
over the deskview link), the CUA-pod session values, and the trap that the shipped
`/opt/autoclaw-app/launch-autoclaw.sh` targets the retired xpra user:
`references/autoclaw-cua-workspace-setup.md`.

## Desktop app pitfalls that are not about the display stack (measured)

- **Chrome needs `--no-sandbox` and a PATH alias, not just a patched `.desktop`.** Without user
  namespaces it dies `Failed to move to new namespace … Operation not permitted` /
  `Zygote process exited prematurely`. Patching `Exec=` in `google-chrome.desktop` is NOT enough:
  **XFCE `exo-open` resolves the browser helper by BINARY NAME**, so `WebBrowser=google-chrome`
  execs `/usr/bin/google-chrome` and the patch is bypassed. Write a user helper in
  `~/.local/share/xfce4/helpers/*.desktop` with `Type=X-XFCE-Helper`,
  `X-XFCE-Category=WebBrowser`, `Exec=/usr/local/bin/chrome %U` and point
  `~/.config/xfce4/helpers.rc` at it; also symlink `google-chrome`/`google-chrome-stable` to the
  wrapper in `/usr/local/bin` (which precedes `/usr/bin`).
- **A killed Chrome leaves `Singleton*` in the profile dir**, so the next launch shows "The
  profile appears to be in use" instead of a page. `rm -f ~/.config/google-chrome/Singleton*`
  at container start (nothing can hold the lock then).

## Exposing a service (front door — user-directed)

The user rejects a reverse-proxy entry per service ("has to manually be configured
for each service"), so the node's front door is a **host-header dispatcher**
(`talos-edge`, NodePort 30810): ONE wildcard block on their Caddy
(`*.example.com { reverse_proxy 192.168.0.112:30810 }`) makes every Service on the
node reachable at `<name>.example.com` — existing site blocks keep working, and a new
service needs no proxy, DNS or restart step. Names must stay **single-label**
(`proj_index.example.com`, never `a.b.example.com`): the `*.example.com` cert and DNS
wildcard cover exactly one level.

Reachability facts to hold on to: their Caddy lives on `192.168.0.38` with the
wildcard cert and its admin API is unreachable from here, `*.example.com` is a
*public* wildcard record pointing at that *private* IP, and netbird names are
private-DNS only. Prefer pointing the user at a generated list/page over a
hand-written one. Full recipe, the live inventory page and the no-image-build app
pattern: `references/service-exposure-and-edge.md`. VPN/netbird depth:
`references/netbird-and-vpn-egress.md`.

**The access sheet the owner asks for (`ACCESS-SHEET.md`, `agent/node-manifests`) is generated from
live state, never hand-edited from the last copy.** What it must carry, because he asks for these
by name: the raw **LAN IP**, **both DNS entries** (the `*.example.com` wildcard with the address it
resolves to, and the netbird MagicDNS FQDN with its 100.x address), a full table of **every
NodePort with its container/target port** and the service it belongs to, and a **status code per
service that you actually probed** with the date of the sweep. Rebuild it by enumerating
`kubectl get svc -A` (`port→targetPort@nodePort` via jsonpath, not a parsed `get svc` table) and
`curl`-ing each name through the edge; deleted services must move to a "removed" section or a
dead link gets mistaken for a broken deployment. Quote measured status codes, and when a service
is down say which part is measured and which part is not diagnosed.

**Throwaway-service passwords (user-stated):** for a service reachable only over LAN + netbird,
this user wants a **short, memorable single-word password** (bird names are the running choice —
`kestrel`) rather than a generated 12–16 character string, and finds letter sequences like
`l X a L` unreadable. So: lower-case word from an alphabet without `l/I/1/O/0`, and never reuse
such a password on anything that could be exposed beyond the overlay. Generate once, put it in a
Secret, and update the Secret (the pod picks it up without a restart) rather than rebuilding.

PITFALL — **a 502 or intermittent drop from the front door is an OOMKill until proven
otherwise.** On this node that has now been the answer TWICE, and both times it cost hours
because a container quietly running out of memory is indistinguishable from a flaky
network: requests fail *sometimes*, the failures move between services, and everything
recovers on its own. Check memory FIRST, before probing hops, DNS, or the proxy:

```
kubectl get pods -A -o jsonpath='{range .items[*]}{.metadata.namespace}/{.metadata.name}\
  {range .status.containerStatuses[*]}{.lastState.terminated.reason} exit={.lastState.terminated.exitCode}{end}{"\n"}{end}'
```

`OOMKilled exit=137` is the tell. `CrashLoopBackOff` with a banner-then-nothing log and no
traceback is the same thing seen from the other side — the process never got to raise.
**Check the AGE of that `lastState` before believing it**: a 502 whose last OOMKill is days old
is NOT an OOM today, and reading the reason without its timestamp sends you down the memory
path while the real fault is elsewhere. Two shapes that rule those alternatives in: a 502 where
`/healthz` still answers 200 means the REQUEST HANDLER dies (the process is fine — the
connection closes with no response and no traceback), and a 502 from `talos-edge` for a name
whose Service does not exist is a routing miss, not a crash. Check the handler and the Service
list before raising anything's memory limit.
Also read the events: `Readiness probe failed: context deadline exceeded` followed by
`Liveness probe failed: connection refused` is a pod dying under memory pressure, not a
slow app.

Two limits that were wrong here and the reasoning that fixes them:

- **`talos-edge` (the dispatcher) at 128Mi.** It is a `ThreadingHTTPServer` holding a
  THREAD PER RELAYED CONNECTION, and SSE streams (`/mcp`, `?stream=1`) stay open for the
  whole `RELAY_TIMEOUT`. Longer-lived relays ⇒ more concurrent threads ⇒ more memory. 512Mi.
- **An app that is not a thin proxy.** `reader-app`'s API pod at 1Gi OOMKilled because its
  BLOCKING path runs the entire pipeline **in-process** — an ONNX TTS model plus Whisper
  alignment — for anything under its char ceiling. Size an app's memory limit for its
  WORST in-process path, not its steady state, and remember the synchronous path is
  usually the fat one because it deliberately avoids the worker.

Because Caddy sends **every** `*.example.com` host to the single edge, one OOMing dispatcher
502s every service at once — which reads as "the whole front door is flaky" rather than "one
container is out of memory". And the node is memory-overcommitted on limits (~220% vs ~53%
requests), so limits are what get hit first: check `kubectl describe node … "Allocated
resources"` before adding a workload, and do not raise one limit without looking at the rest.

PITFALL — **when GETs pass through the front door and POSTs fail, suspect connection
pooling before the application.** The dispatcher relays the upstream's `Connection:
keep-alive` while closing the socket itself, so a client pools a dead connection; Go's
transport silently retries idempotent GETs on it but NEVER a POST, so only POST-heavy
sessions (MCP, webhooks, form submits) break. Diagnose by probing every hop — local,
NodePort direct, edge-with-Host-header, public URL — and by running the SAME probe
against an UNRELATED service on the same path: flakiness that moves between services is
the shared path, not the app. A single hand-run `curl` can pass while the real client
fails, because the client is what does the pooling. Full mechanism and fix in
`references/service-exposure-and-edge.md`.

PITFALL — **a WebSocket that works on the NodePort and half-works through the edge is the RELAY,
not the client.** After a `101` upgrade the dispatcher used to pump only upstream→client, so every
client→server frame was silently dropped: video/SSE arrived while input and acknowledgements
vanished, which reads exactly like a broken front-end. Anything interactive behind the edge looked
"rendered but dead". The fix is a daemon thread pumping `self.rfile → upstream` on the upgrade path
(committed in `edge/app.py`; the repo copy had also drifted behind the live ConfigMap, so capture
the live source before editing). Diagnostic that isolates it in one call: drive the SAME session
against `<nodeIP>:<nodePort>` directly and through `https://<svc>.example.com` — if only the direct
path accepts input, stop auditing the app.

PITFALL — **a tunnel that dies at a suspiciously round N seconds through the edge but survives the
NodePort is a poisoned GLOBAL socket timeout, not the app.** `_resolve()` saved
`socket.getdefaulttimeout()`, set 5 s, and restored it in a `finally` — and it runs in request
threads of a `ThreadingHTTPServer`, so two concurrent relays race that pair and the default stays
5 s forever. Every socket accepted afterwards inherits it, so the client→upstream pump's blocking
`rfile.read1()` raises after 5 s of quiet and tears the tunnel down. Never touch
`setdefaulttimeout()` from a request thread, and relax BOTH sockets to 1 h once a `101` is up.

PITFALL — **a ConfigMap-served static site must use `ThreadingHTTPServer`.** A single-threaded
`http.server` blocks on the first keep-alive connection, so kubelet probes time out and the pod sits
`0/1 Running` while its own access log shows `200 /index.html`. The pair "probe deadline exceeded"
plus "200 in the log" always means concurrency, never a missing file.

## Running services (state, not design)

**Live state is NOT kept here — read `ACCESS-SHEET.md` in the node-manifests repo** (every port, the
`*.example.com` name, per-service credentials, and what has been removed). Re-verify it against the
cluster whenever you touch infra: `kubectl get svc,deploy -A` plus a `curl` probe of
`192.168.0.112:<port>` and a read of each credential out of its Secret — the sheet's normal
failure mode is an omitted or deleted service, never a wrong port. This section keeps only the
**design facts a pointer cannot carry**; services that are gone, with their archaeology, are in
`references/retired-services.md`.

- `docserver` (30811) — read-only doc site over Gitea repos (`agent/example-docs`,
  `agent/site-docs`): push, then `POST /refresh?token=…` and it `git pull`s and
  reports the commit movement. Source `docserver/` in the repo, manifest from `gen_manifest.py`;
  Secret `docserver-git` holds the Gitea token + refresh token. It **works** as of 2026-11-28 —
  the old "502 / connection reset / no git in the image" write-up was stale. See the
  `research-share-server` skill.
- USB passthrough, persistent ADB, and browser `scrcpy`: `references/usb-adb-and-scrcpy.md`.
- **Workspaces are CUA (`cua-spacesd`), not xpra** — the xpra/AutoClaw era, its AppImage trap and
  the N-instances pattern are in `references/retired-services.md`, with the two rules that are
  still binding: workspaces are built from **composable mixins** (a new workspace is a recipe
  listing `recipes/mixins/*.yaml`, not a new Dockerfile) and **agent work moves by git over HTTPS
  via `ws-clone`, never a bind mount** (a shared folder loses the review gate and fights `.godot/`
  import caches).
- **Cua-based workspaces** (ns `desktop-pod`) — `workspace-cua` (NodePort **31080**, image built from
  `ghcr.io/trycua/linux:24.04-slim` + our Godot/Chrome mixins, token from Secret
  `workspace-cua-token` via `CUA_ENV_TOKEN_FILE`) and `deskview` (NodePort **31074**, our forked
  mobile window picker, a ConfigMap-served static site reachable at `https://deskview.example.com`).
  These are the successor to the xpra desktops for agentic work; the Cua section of
  `references/gui-desktop-workloads.md` carries the API, the token-mounting traps and the
  secure-context/BGRA rules for its clients.
- `dsh-tor-web` (**31087**, = 31086; `dsh-tor.example.com` is port 3211, not this) — DSH web UI: the
token is minted per `dsh web` start, so it is **not** the Secret `workspace-dsh-tor-token`;
live URL comes off `/home/cua/.config/dsh-tor/webui.log`. Detail: `references/dsh-tor-web-ui.md`.
- **`dsh-tor` (ns `desktop-pod`) — CUA + Tor Browser workspace with a DeepSeek Harness (`@deepseek-ai/dsh`)
  Web UI.** NodePorts **31085** (cua-spacesd, gRPC-Web → `400` on `/`), **31086** (dsh web,
  in-pod listener) and **31087** (dsh web, its own Service → `https://dsh-tor-web.example.com`).
  Manifests `workspace-dsh-tor.yaml` / `workspace-dsh-tor-guard.yaml`; egress goes through the
  `guard` sidecar, which is container 0 — `kubectl exec -c workspace` for anything in the desktop.
- **`dsh web` mints a NEW auth token on every process start and no Secret holds it** — so a
  hand-over must come from the app's own startup line, never from the Secret that carries the
  workspace's name: `kubectl -n desktop-pod exec deploy/workspace-dsh-tor -c workspace -- grep -a 'dsh
  web: https' /home/cua/.config/dsh-tor/webui.log | tail -1` (the LAST line wins; earlier lines in
  that log are already-dead tokens). The `?token=…` query string is the whole auth; success is
  **`303` + `Set-Cookie`**, and `401 dsh web authentication required` means the token is stale.
  Record the retrieval COMMAND in any doc, never the value.
- `dsh web` also refuses to bind a wildcard address (give it the pod IP) and refuses every `/api/*`
  call whose browser **Origin** is not a `--trusted-host` — the page rendering while `/api/*`
  returns **403** is that origin fence, not a network scope problem, and it is why the UI wants its
  own single-label Service in `--trusted-host`/`--public-url`.
- **`egress-gateway*`** (ns `desktop-pod`) — the shared VPN/SOCKS5 exit for workspaces, deliberately NOT
  a sidecar: a privileged Gluetun pod exposing SOCKS5 `8388` + HTTP `8888` as a **ClusterIP**
  Service, so no workspace pod carries `privileged` and none needs a LAN route. Workspaces only
  `REDIRECT` to it. There are **three exits and all three are running** (AirVPN Singapore
  `egress-gateway`, Japan `-2`, Taiwan `-3`) — list them live instead of trusting a replica count.
  Fragment set: `proj_workspaces/fragments/gateway/` (`egress-gateway.yaml`, `apply.sh` parsing an
  AirVPN WireGuard `.conf` into Secret `egress-gateway-wg`, `verify.sh` comparing direct vs SOCKS5
  vs HTTP exit IPs, README of the traps). Reuse the fragment rather than designing it again.
- `netbird-client` — privileged hostNetwork Deployment in ns `netbird`
  (see topology section for the pattern).
- `headlamp` (ns `headlamp`) — K8s web dashboard, NodePort 30086,
  `ghcr.io/headlamp-k8s/headlamp:v0.45.0`; NEEDS the control-plane toleration
  or it sits Pending. **Two flags decide whether the UI shows anything at
  all**: `-in-cluster=true` — without it `/config` returns `{"clusters":[]}`
  and the UI can only ever render the "paste your authentication token"
  screen (this is what "the dashboard shows me nothing" means) — and
  `-unsafe-use-service-account-token=true` (Headlamp >= v0.43, opt-in SA-token
  auth) which removes the login prompt entirely. The pod SA is `default` in ns
  `headlamp`, bound to cluster-admin by `headlamp-admin`. Diagnose by curling
 `/config` and `/clusters/main/api/v1/namespaces/default/pods`; verify from a
 real browser before declaring it fixed. Because that is cluster-admin (it can read
 every Secret and exec anywhere), it is **gated**: an nginx `auth-proxy` sidecar in the
 same pod does HTTP basic auth, and the Service's `targetPort` points at the sidecar
 (8080) so the NodePort stays 30086. Recipe that works: `htpasswd` (APR1 via
 `openssl passwd -apr1`) in a Secret, `auth_basic_user_file` in the nginx config,
 `proxy_buffering off` plus the Upgrade/Connection headers (Headlamp streams logs/exec
 over websockets + SSE), and flip the Service with a strategic-merge patch on its
 `ports` entry. Same shape works for any passwordless admin UI here. Never tunnel it.
 Verify ghcr tags against the registry tag
 list before pinning — a guessed patch version 404s as
 `ImagePullBackOff: not found`. Manifest `headlamp.yaml`.
- `adb` / `adb-tcp` (default ns) — NodePorts **30821** (`https://adb.example.com/`) and **30822**
  (ADB TCP `5037`): privileged USB `adb-tools` + APK decompile sidecar (`android-adb:v1`) paired
  with `ws-scrcpy-web:0.5.13`; state `/var/lib/android-adb`, source `proj_android_adb`. See
  `references/usb-adb-and-scrcpy.md`.
- `openhands` / `openhands-gitea` — **REMOVED 2026-10-19** (two large CPU reservations for
  ~23m of real use). Retired; the only transferable lesson is that it was an unauthenticated
  single-tenant app, so exposure was its whole auth boundary. `references/retired-services.md`.

- `servicedash` (30809) is the "everything running" page and needs **no tile maintenance**: it
  reads NodePorts and Services from the API, so a new service shows up by itself (it replaced a
  static ConfigMap-tile `dashboard`, 30085, `update_dashboard_tiles.py`, whose hand-maintained
  list rotted). `talos-edge` (30810) is the host-header dispatcher; `proj_index` (30808) belongs to
  another project — leave it alone unless directed. All three: `references/service-exposure-and-edge.md`.
- `atopile` (30812) — **REMOVED 2026-11-27** as redundant: `references/retired-services.md`.
- `reader-app` (default ns) — NodePort **30814**, article/Markdown → EPUB 3 with Media
  Overlays + a Readium Guided Navigation Document, served as an MCP server (Streamable HTTP)
  with a bearer token in Secret `reader-app-secrets`. State on hostPath `/var/lib/reader-app`.
  Source `proj_reader-app` (repo `agent/reader-app`); deploy via its `deploy/apply.sh`, which
  generates the token and applies with the Secret stripped from the manifest. The **worker**
  Deployment is a separate process so long TTS jobs cannot block protocol handling.
- `cliproxy` / `cliproxyapi` (default ns) — **CLIProxyAPI** (upstream
  `router-for-me/CLIProxyAPI`, published as `eceasy/cli-proxy-api`), NodePort **30815** →
  `cliproxy.example.com`; an OpenAI / Claude / Gemini-protocol gateway that fans out onto CLI
  subscription accounts (Codex, Claude Code, Antigravity, Kimi, xAI, Devin, Meta). Image =
  the pinned upstream release plus a faux `xdg-open` (recipe:
  `references/headless-oauth-and-browser-shim.md`). State hostPath
  `/var/lib/cliproxyapi/{config,auths,logs}`; **config is a FIRST-BOOT SEED only** — an
  initContainer copies it from a ConfigMap when the hostPath file is absent, after which the
  hostPath copy (written by the management API) is authoritative, so a redeploy never clobbers
  live config. Source `proj_cliproxyapi`, repo `agent/cliproxyapi`
  (`deploy/build.sh`, `deploy/apply.sh`, `scripts/login.sh`). Client key + management key are
  generated into a gitignored `.secrets.env` (tool output redacts `sk-…` strings, so point the
  user at that file rather than pasting them). Management rides `allow-remote: true` — required
  because requests arrive from `talos-edge`, not localhost — so never port-forward the NodePort.
  Prefer OAuth Login in the HTTPS management panel for account handoff; paste a localhost callback only into the panel if requested, never into chat. Verify the provider appears in Auth Files and make a real model request before calling auth complete. Use the private HTTPS hostname from CUA workers: the direct ClusterIP may be blocked by the LAN guard. Neither the management key nor upstream OAuth files belong in a worker.
- `kiosk-poc` — **REMOVED 2026-10-19**; nothing drives the host display any more. See
  `references/retired-services.md` (it also carries the one lesson: never `kill -9` Xorg).

## Planning work on this node (user-directed deliverable)

When the user asks for options/recommendations about node infrastructure —
including **hardware, power and purchasing questions** (a dead PSU, a needed
adapter, "what should I buy") — the deliverable is a **deep-dive markdown
document, not a chat summary**:
1. Verified inventory of what actually runs (pods, images, ports, exposure).
2. Hard-constraint list, with each constraint marked `[verified]` and how it
   was checked; mark unverified guesses as *assumption* or *needs spike*.
3. Option matrix with an explicit **verdict per option**, including "cannot
   run on Talos" for Docker-only tools rather than silently omitting them.
4. Enabling-infrastructure table (what unblocks what, cost, recommendation).
5. Phased roadmap with a measurable definition-of-done and effort per phase.
6. A short "decisions I need from you" list.

**Elicit the threat model before designing controls, and never ship a control that fights a
feature the owner asked for.** He decides which threats exist: once he says the accounts inside
a workspace are disposable, exfiltration is not a threat and credential custody becomes wasted
machinery; once he says he will remote in and drive the browser himself, isolating that browser
in a sidecar optimises a threat he does not have while making the thing he actually wants harder.
Ask which threats are in scope, restate your framing for veto *before* building on it, and in the
doc list the controls you deliberately did NOT add with the reason — otherwise the document
implies coverage it does not have, which is worse than a smaller design that is honestly scoped.

Save it in `$HOME/.hermes/plans/` **and** commit it to
`agent/node-manifests`, then deliver the file itself in chat (`MEDIA:` path) —
the user reads it as a document. The **canonical copy lives in the project dir as
`BRIEF.md`** (revisions become `FIX-BRIEF-<n>.md`), and the project repo is where
the user actually reads it — the `.hermes/plans/` copy and the node-manifests commit
are the archive, not the deliverable. See `references/node-capabilities-and-options.md`
for the standing constraint/option table to start from.

Do not answer such a request with a chat-only summary, and do not present
untested SaaS or sandbox products as if evaluated: say what the gate is and
that it needs a spike.

**At a milestone the user asks for a package, not a summary** ("can we do a checkpoint and write
up a brief … package this into a repo either as a deployable or a write-up alongside artifact").
The shape that lands: (1) the repo actually deploys — `deploy/build.sh` + `deploy/apply.sh`, with
apply re-run in front of them to prove it is idempotent and to quote the real URL/password;
(2) `CHECKPOINT.md` — what runs, what was *verified and how*, the measured numbers, and the known
gaps listed as gaps; (3) `NEXT-STAGE.md` — the next design as components plus an API surface,
with the open forks NAMED and left undecided; (4) `README.md` linking all three. Deliver it as
`MEDIA:` attachments plus Gitea links, and keep the dated log in `PROGRESS.md`.

**Checkpointing and pruning docs is part of that milestone, and he asks for it by name.** When a
design is overturned, **delete** the superseded document instead of annotating it with "superseded"
— a 300-line design that reads as current is worse than no document, and git history keeps it.
Then: one entry point (`README`) with a doc index that says *when to read* each file; a dated
`CHECKPOINT-<date>.md` carrying what runs, what was verified **and how**, the numbers, the traps
that cost cycles, and the outstanding items in priority order; dated logs (a `PROGRESS.md`) opened
with a banner saying they are history and are never rewritten; completed briefs and their gate
evidence moved under `docs/archive/` with an index. Also untrack runtime litter that crept into git
(`*.log`, `*.pid` from a build or gate run) and ignore it — committed kaniko output is not source.
He will say "all of those are retired / redundant": take that as the decision and delete, rather
than asking again file by file. When deleting a doc that a skill or another doc points at, move the
load-bearing lesson into the skill first so no pointer dangles.

**Grep the tool's source for an env-var escape hatch before designing around any
runtime dependency it claims.** "It needs a keyring / a daemon / a bus" is
usually "it reads a file and decrypts it with a password that thing happens to
hold" — and a documented dependency is often only the *default* delivery path,
with an env override that injects the same material. Finding that override turns
an architecture problem into a Secret plus a hostPath. Related: **verify
load-bearing behaviour in the source, not the README** — a README can still
instruct you to install a dependency the current release deleted. See
`api-first-research`.

For a purchasing/options doc, prices and specs are fetched facts — run the
`grounded-citations` ledger as you research, cite inline, render the Sources
block and `verify` before delivering; mark anything you could not source as
`[unverified]`. Buying advice that cannot be checked against a source is the
failure mode the user will catch. Ledger mechanics that cost time when you get
them wrong:

- `sources.py add` takes **one URL per call** — a multi-URL `add`, or
  `--title` interleaved between URLs, exits with `unrecognized arguments`.
  Registering 15-20 sources means `write_file` a small loop script into the
  scratch dir and run the file; a long inline heredoc can stall on an approval
  prompt in a non-interactive chat.
- The script imports a sibling `_hermes_home` helper that lives in another
  skill's `scripts/` dir; on `ModuleNotFoundError: No module named
  '_hermes_home'`, re-run with `PYTHONPATH=<dir containing _hermes_home.py>`.
- `render` stores URLs normalized (trailing `.html` / `/` stripped) —
  spot-check the rewritten links with `curl -s -o /dev/null -w '%{http_code}'
  -L <url>` so the delivered Sources block has no 404s.
- Prices and stock are perishable: present them as "list price seen, re-check
  before buying" with vendor + SKU so the user can re-look them up.

## AutoClaw workspace — how to drive it, and the trap (live instance: `workspace-godot`, NodePort 31081, CUA)

AutoClaw 2.0.3 (`/opt/autoclaw-app/squashfs-root`, product "zwork", Zhipu) is an Electron app **built on
`@earendil-works/pi-coding-agent` 0.83.0** — its agent core has a full headless CLI at
`<app>/node_modules/@earendil-works/pi-coding-agent/dist/cli.js` (`-p`, `--provider`, `--model`, `--session`).
Node needs no install: `ELECTRON_RUN_AS_NODE=1 /opt/autoclaw-app/squashfs-root/AutoClaw2 dist/cli.js …`
(v24.18.0). Credentials live in `~/.pi/agent/auth.json` (ships empty) — a Z.ai API key is the only
**restart-proof** way to have it work unattended; its OAuth flow is not.

- **NEVER restart AutoClaw to gain debug access.** Its OAuth callback listener (`localhost:18432`) and
  service ports exist only in the instance that booted with the container and logged in; after a
  restart it comes back logged out and never rebinds (measured: 20/40/60 s, a 1 s watcher through the
  whole flow, singleton files cleared, full D-Bus session env). Restarting therefore costs the session
  permanently. If CDP is wanted, put `--remote-debugging-port=9222` in `~/.config/autoclaw-start.sh`
  (hostPath, persists) at BUILD time, so no restart is ever needed.
- **Drive the UI over CDP, not xdotool.** `--remote-debugging-port=9222` exposes the renderer:
  `Runtime.evaluate` on `document.body.innerText` / element rects, `Input.insertText` to type. Synthetic
  X clicks do not work; DOM-level events do — the Alibaba captcha (`.aliyunCaptcha-checkbox-icon`) clears
  with `el.dispatchEvent(new MouseEvent(...))` for mouseover/mousedown/mouseup/click, while
  `Input.dispatchMouseEvent` and `xdotool` miss it.
- **Native GTK dialogs are a hard stop**: the project-create flow's "Select Folder" chooser ignores
  `xdotool key/type` even with `windowactivate --sync`. Needs a human click (or AT-SPI). Plan for it.
- **Prove a task started from the app's DB**, never a screenshot:
  `accounts/<hash>/runtime/runtime.sqlite` → `work_sessions` / `work_runs` / `work_commands`.
  An empty delta means nothing ran.
- Do **not** SQL-insert `work_workspaces` rows to shortcut project creation: the renderer keeps the
  workspace it loaded at startup. On the current CUA image the default root is
  `~/.config/AutoClaw-oversea-official/accounts/<hash>/projects/Default` — it exists but is empty,
  so symlink it to the repo (recipe: `references/autoclaw-cua-workspace-setup.md`), never edit the DB.
- Full write-up: `AUTOCLAW-WORKSPACE-POSTMORTEM-2026-10-26.md` in `agent/node-manifests`.

**Standing direction (user-stated 2026-10-27): the CUA workspace is the template for agent
workspaces going forward.** `workspace-cua` (31080, `cua-spacesd`) is the pattern to clone;
xpra desktops (`workspace-legacy`, 31060) are legacy and should not be the base for new
work. The reason is mobile access, not preference: `deskview` (31074) is the only usable
phone client and it speaks gRPC-Web + rcdp v2/H.264 to `cua-spacesd` — pointing it at an
xpra server cannot work (different daemon, protocol and auth), so an xpra-hosted workspace
is simply invisible on a phone. Moving a GUI agent to mobile therefore means putting that
agent in a CUA workspace, not building a second viewer.

- **A run that stops mid-task is usually `waiting_approval`, not stuck.** The app parks the run in
  `work_runs.status` (`running` → `waiting_approval` → `completed`), so poll that column to see the
  real state instead of reading the screen. Approve it by **DOM-clicking the dialog's `Allow`
  button** (`element.click()`), not by a CDP `Input.dispatchMouseEvent`: the trusted click hit-tests
  as `BUTTON Allow` and does nothing, while the DOM click resumes the run immediately (same
  behaviour as that app's `关闭` close button). The `Reuse this decision for similar high-risk
  actions` checkbox is a POLICY switch for every later risky action in the conversation — leave it
  to the owner unless he asks. A stalled run costs nothing but time: nothing in the repo changed
  while it waited.
- **Everything AutoClaw's build created lives untracked in the tree, so a "7 files changed" banner is
  usually its own scratch.** `tools/_scratch_*.gd` (mtime inside the run window, `git ls-files`
  empty) are throwaway probes the agent writes and then deletes with `rm -f tools/_scratch_*.gd` —
  which trips the "File delete command" high-risk gate. Check mtimes against the run start and
  `git ls-files` before treating the banner as scope creep.

## Credentials are not delegable (user-binding)

The kubeconfig/talosconfig in `agent/node-manifests` stay with the Hermes
session. A delegated agent may be handed a **dossier of verified live facts**
(addresses, versions, what already exists) and nothing else — never copy a
kubeconfig into a project directory, into a command argument, or anywhere a
sub-agent can read it. Deployment and smoke-testing are done by the parent.

**Audit a workspace's credential SCOPE before trusting the word "scoped".** A token
mounted as `<repo> access` is often an account-wide personal token that reaches every
repo the owner can see — and on this node the `agent/node-manifests` repo carries the
cluster-admin `kubeconfig`, so *repo read* silently becomes *node root*. Probe it from
inside the pod rather than from the Secret's name: `GET /api/v1/user` (identity,
`is_admin`), `GET /api/v1/user/repos?limit=50` (how many it sees), then read one repo
that should be out of scope and require a **404**. Do it before designing anything
that assumes the workspace is limited.

## Delegating cluster work to the coding agent

Hand ops runs to the **opencode CLI** (see the `opencode-coding-agent` skill for the launch
protocol — pi was retired 2026-10-17) with a **dossier of verified live facts + explicit
acceptance gates**: cluster addresses/versions, tool paths, what already exists (pods, PVs,
StorageClasses), the storage design decision, and a measurable done-test
per job. Add guardrails: never `kill -9` Xorg (holds DRM master on the
host VT), don't touch machine configs unless briefed, log to
PI-PROGRESS.md. After the run: verify every gate YOURSELF from the parent
(curl endpoints, kubectl get, read-back), generate the summary MD per the
user's summary rule, and remove the check-in cron.
