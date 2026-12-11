# Workspace composition and containment

Depth for "give me a workspace": how one is composed, and what containment is worth having.
Load when designing or reviewing ephemeral agent workspaces.

## 1. The layer model

```
Layer 0  BASE IMAGE      one image, built once, genuinely full-featured
Layer 1  FLOOR: CUA      cua-spacesd + viewer + window list — non-optional
Layer 2  MIXINS          godot | browser profile | xpra | node | python-ml | … opt-in
Layer 3  POLICY          egress scope, git ref policy, resource caps — declarations only
```

Only Layers 2 and 3 vary per workspace. If a change makes the *session technology* vary, it is a
new base image and the composability has been lost.

**Recipes that nothing consumes are documentation, not composition.** The common failure is a
directory of `recipes/*.yaml` describing bases and mixins while the actual truth lives in
hand-written `Dockerfile`s — they drift silently and the recipe becomes a lie. Either compile the
recipe into the Dockerfile + manifests, or delete the recipe. A one-command front end
(`<tool> new <name> --mixins a,b --lockdown`) is what makes "always has CUA" enforceable: the tool
rejects a recipe with no session instead of relying on the next author remembering.

## 2. Threat model — get this from the owner, do not assume it

The owner's position, stated plainly: the accounts inside a workspace are **disposable**.

| Threat | In scope | Answer |
|---|---|---|
| Prompt injection turns the agent against something | **yes** | scope what it can reach |
| Runaway agent destroys work / force-pushes | **yes** | disposable container layer, per-workspace state, `agent/*` refs only |
| Lateral movement onto the LAN or other workloads | **yes** | default-deny in the pod netns + `host:port` allows |
| Workspace secrets exfiltrated | **no** | disposable by design |
| Arbitrary egress / C2 attribution | **no** | internet is allowed by design |
| Kernel escape | **no** | no `/dev/kvm`; state it rather than implying coverage |

Designing credential custody or VPN-only egress against this owner is **wrong**: it costs days,
fights the features he wants, and answers a threat he has explicitly dropped. The one carve-out is
real infrastructure credentials — a forge account token, a cloud key, a cluster kubeconfig — which
are not disposable and must never be inside the workspace.

## 3. Inbound and outbound are separate questions

"Give it LAN access but not LAN access" dissolves once split:

- **Inbound** (the human drives the workspace) needs **no pod egress at all**. It is an exposure
  question — which NodePort, which auth.
- **Outbound** is the whole risk surface, and it wants default-deny with a few `host:port`
  exceptions.

Most of the apparent conflict comes from treating these as one policy.

## 4. Gateway sidecars — how work gets in and out

One rule: **the workspace container holds no credential and needs no LAN egress; a sidecar does the
network work and hands the result over on loopback.**

### git-gateway

- Holds a repo-scoped, write-limited forge token; serves git on `127.0.0.1:9418` over a **local bare
  mirror**, so clone/fetch/push never touch the forge from the agent's side.
- Pushes `refs/heads/agent/*` only; refuses `main`, tags, force-updates. That converts "review the
  agent's work before it lands" from a habit into structure — and it is also the review gate that
  stops a runaway agent rewriting a branch.
- Fetch direction brokered too, so cloning a private repo never needs a credential in the workspace.

### artifact bridge (share / SMB)

- Use the **userland `rclone` client** (`rclone smb:`), not a kernel cifs mount: no `privileged`, no
  `/dev/fuse`. On a node where unprivileged pods cannot touch `/dev/fuse`, this is the difference
  between a sidecar and a privileged pod.
- Sync into a **volume both containers mount**, so the workspace sees a normal folder — visible in
  the desktop's file manager, usable for browser upload/download, scriptable with `cp`.
- Two shapes: `mirror` (`in/` pulled, `out/` pushed — no conflict semantics) is the right default
  for "send me artifacts"; `bisync` feels like a live folder but can conflict. Add an on-demand
  sync wrapper so nobody waits for a timer.
- A true POSIX mount is possible only with a privileged sidecar plus bidirectional mount
  propagation. Treat that as an escalation, not the starting design.
- Make the remote type a recipe field (`smb:` / `webdav:` / `s3:` / `http:`) so the bridge ships
  against whatever is reachable and switches backends by changing one line.

### egress-gateway (VPN exit) — one per workspace

One gateway pod = one outbound exit identity. Workspaces **point at** their own; none of them owns
a tunnel and none is `privileged`. Spin the gateway, the guard and the workspace as a unit, so
"workspace N" always means the same three pods and a fresh one is a script run, not hand-editing.

- **One device key drives several concurrent exits — do not ask the owner for one config per
  workspace until you have tried it.** Measured: three gateways built from one manifest, all pointed
  at a single Secret holding one WireGuard device key, three countries, three distinct exit IPs, all
  Ready at the same moment. The account's simultaneous-connection slots are the ceiling (each
  connection on a different *server*), not the credential, so "one exit per workspace" is a country
  choice. Asking for N configs when one works costs a round and makes the design look heavier than
  it is; prove the multi-exit case with the key you have before requesting more.
- **Pick the exit by the latency the workload will actually feel.** Country-level entry hostnames do
  resolve before anything is wired, and a rough ordering is cheap to get, but a TCP connect or a
  proxy handshake times only the local hop — inside a cluster it reports single-digit milliseconds
  whatever the exit does, and `ip route` shows the pod bridge rather than the tunnel. Rank
  candidates by a **full HTTPS fetch through each proxy** and quote that. A "sub-300 ms" budget then
  becomes meaningful: filter the countries that pass, choose one at random, pin it with
  `SERVER_COUNTRIES` (provider mode picks a random *server* inside that country), and record the
  choice per gateway so a restart does not silently move the exit.
- **Verify each workspace leaves by a different address.** A gateway that boots is not a gateway that
  routes; assert the exit IP per workspace from inside, through the tunnel.
- **A pre-provisioned gateway sitting at `replicas: 0` is installed-but-inert**, and reads as
  working in every manifest review. Flip it in the same round that wires the workspace and leave a
  comment at the replicas line saying why it must stay non-zero.

### Making the tunnel the only path, not an opt-in

A gateway plus `HTTP_PROXY`/`ALL_PROXY` env vars covers only software that honours them; a browser
honours none of them. To make egress-through-the-VPN a property of the workspace, redirect in the
pod's own netns:

```
table inet guard
  chain redirect_tcp            # nat, hook output, priority -100
    oifname "lo" return                                  # local sidecars
    ip daddr { 10/8, 172.16/12, 192.168/16, 100.64/10, 169.254/16 } return   # also the loop guard
    meta l4proto tcp redirect to :12345                  # redsocks -> gateway SOCKS5
```

- **Excluding private destinations is the loop guard.** The gateway's own ClusterIP is private, so
  the redirector's upstream connection can never be redirected back into the redirector. It is the
  same exclusion that keeps the tunnel reachable at all — see the allow-list rule.
- **A tunnel-using client needs no per-app proxy flag once the netns redirect exists.** Tor is the
  clean case: its guard connections are ordinary public TCP, so the redirect carries them and the
  workspace's UDP drop is irrelevant because Tor is TCP-only. Do not bolt proxychains onto a pod
  that already runs redsocks — it adds a second hop and hides the real proof. Bootstrap the client
  and read its own verdict endpoint (e.g. `IsTor`) to prove the route.
- **`redsocks` is TCP-only, and that is the only reason UDP has to be dropped.** Do not repeat the
  claim that the *tunnel* cannot carry UDP: gluetun's SOCKS5 accepts **and relays** UDP ASSOCIATE
  (a DNS query sent over the association came back with its transaction id intact). The limit is the
  redirector on this pod. Drop UDP/443 so QUIC falls back to TCP (which is redirected) and drop the
  rest so nothing leaks out on the node's real IP unproxied — then say plainly that QUIC, WebRTC,
  VoIP and NTP do not work in a workspace.
- **UDP is reachable without a privileged container.** A pod with `NET_ADMIN` plus a `/dev/net/tun`
  mount can create a TUN device with `privileged: false` — measured. That is the upgrade path: a
  tun2socks-style client carries TCP *and* UDP to the same gateway, and keeps the VPN credential in
  the gateway pod where the agent cannot read it. Terminating WireGuard inside the workspace would
  also work but puts the key where the agent can reach it — a worse trade than it looks.
- **The UDP relay binds to the gateway's POD IP, not its ClusterIP**, so a scoped pod must allow UDP
to the pod CIDR on the proxy port specifically. A client that sends to the address the server
returned is correct; the allow-list has to anticipate that address shape.

### Capacity: quote requests and usage separately before promising N workspaces

Requests bind first on these nodes, and memory is usually not the limit. Measure both, then do the
arithmetic out loud: a workspace at 500m/1Gi **requests** while actually using ~1.4–2.1 GiB, a
gateway at 50m/64Mi, a guard declaring nothing at all. Three workspaces with their gateways land
around 88% of schedulable CPU requests on a 4-core node — fits, no headroom, and memory is barely
touched. The lever for a fourth is lowering the workspace **request** (actual usage is far below its
limit), not raising node capacity. Give the guard a token request so it cannot be squeezed out.

- **Measure usage through the kubelet proxy API when metrics-server is absent:**
  `kubectl get --raw /api/v1/nodes/<node>/proxy/stats/summary`, with
  `pods[].cpu.usageNanoCores / 1e6` as millicores. Quote usage against requests, never requests
  alone — a node can sit at ~99% of CPU requests while using a few percent of the CPU.
- **Prefer one flat ceiling for every workload over per-service tuning unless the owner specifies
  otherwise:** lower every request above the ceiling to it, leave already-lower requests alone,
  and keep limits and memory requests unchanged. Apply with `--type=strategic`; a JSON merge patch
  replaces the container list and fails with `containers[0].image: Required value`. Sync the live
  change back into each project's manifest repo so git does not drift from the cluster.

## 5. Egress enforcement when the CNI cannot help

Flannel stores NetworkPolicy objects and ignores them. Containment therefore lives in the pod's
network namespace, applied by a `guard` sidecar that is the only container with `NET_ADMIN` — that
capability IS the boundary, because the agent cannot rewrite rules it cannot reach.

```
default: allow-internet          # egress filtering is out of scope by decision
deny:    cluster service and pod CIDRs, the overlay CIDR, the whole LAN
allow:   <host>:<port> …         # only what the gateways need
```

- **Write `host:port`, never a subnet.** A NAS that serves a file share also serves its admin UI and
  SSH on the same address; a subnet entry trades a share for the box.
- If the sidecars hold the only exceptions, consider scoping further by socket uid / cgroup so the
  workspace process gets loopback only. Start pod-wide, tighten once the flow is proven.

## 6. Verify the containment from the wrong side

Probe from **inside** the agent container, and quote the results: the LAN router's admin address,
any cluster API/registry address, the overlay address of the node itself, and a sibling workload's
port must all fail, while the one allow-listed endpoint succeeds and a viewer still attaches from
outside. A manifest that looks right is not evidence — the numbers from inside are.
