# Exposing services on the node (front door, discovery, verification)

How services on `<node>` become reachable, and the recipe that stops
per-service reverse-proxy work. Load this when adding a service to the node,
when the user asks "what endpoints are there" / "give me the links", or when
remote access to a node service doesn't work.

## How remote access actually works here (the `*.example.com` model)

- The user's reverse proxy is **Caddy on `192.168.0.38`** (the host's second NIC),
  holding a **wildcard Let's Encrypt cert `*.example.com`** (issued via DNS-01) and
  serving site blocks for individual names. Its **admin API (port 2019) is not
  reachable from the agent** — any config change goes through the user.
- Public DNS publishes a **wildcard A record `*.example.com` -> `192.168.0.38`** —
  a *private* IP in public DNS. It resolves for anyone; it only *works* for
  clients that can route to 192.168.0.0/24 (on-LAN, or netbird peers, where the
  LAN route is carried). Verify with DoH: `curl -s -H 'accept: application/dns-json'
  'https://cloudflare-dns.com/dns-query?name=<host>&type=A'`.
- Netbird's own names (`<peer>.overlay.example.net`) are **NXDOMAIN in public DNS** —
  only netbird's MagicDNS answers them, so they fail on any client whose resolver
  isn't netbird's (e.g. Android Private DNS set to a public resolver). When the
  user says "example.com works but the netbird name doesn't", this is the whole
  explanation: same tunnel, different resolver path. Test with the raw 100.x IP to
  separate "no route" from "no DNS".
- A wildcard cert/DNS `*.example.com` covers **exactly one label**:
  `proj_index.example.com` is covered, `proj_index.something.example.com` is not. Name
  service hosts accordingly — single-label names get TLS and DNS for free.

## talos-edge: one Caddy block, every service

The front door is a **host-header dispatcher** (`talos-edge`, NodePort 30810,
namespace `default`, in-cluster DNS `talos-edge.default.svc.cluster.local:8080`).
The Caddy side is a single wildcard block, added once:

```
*.example.com {
    reverse_proxy 192.168.0.112:30810
}
```

Caddy prefers the most specific host match, so existing per-name site blocks keep
working; only names with no block of their own fall through to the dispatcher.
After that, **a new Deployment + Service on the node is reachable at
`<service>.example.com` with no Caddy, DNS or restart step at all** — the dispatcher
rebuilds its name -> Service map from the cluster API every 10 s.

The user explicitly rejects per-service reverse-proxy config ("has to manually be
configured for each service which will do my head in"). Never propose a design that
adds one proxy entry per service; propose a wildcard/dispatcher design and keep
their box's edit count at one.

Implementation notes (source `edge/app.py` + `gen_manifest.py`, manifest
`edge.yaml`, all in the talos repo via `agent/node-manifests`):

- Routing is the **first label of the Host header** -> `Service` name, looked up
  across namespaces with a preference list (`EDGE_NS_ORDER`); backend is addressed
  by in-cluster DNS and the Service's `port`, never by NodePort (avoids the
  kube-proxy hairpin problem).
- Pick the port named `http`/`https`, else the first — and let a Service opt into
  a **TLS backend** with the annotation
  `talos.example.com/backend: https-insecure` (self-signed is the norm here).
  `desktop-pod-terminal` needs it (KASM serves HTTPS on 6901); without it a TLS-only
  backend looks like a dead service (502).
- **Relay bytes, do not re-frame.** Rewrite the request line, keep every other
  REQUEST header (including `Connection`/`Upgrade` — stripping them makes WebSocket
  upgrades fail), preserve the original `Host`, then stream both directions until
  EOF. On the RESPONSE side forward the status line and headers but **NOT verbatim**:
  `Connection` / `Keep-Alive` / `Proxy-Connection` must be dropped and replaced with an
  honest `Connection: close`, because the edge always closes after relaying. Status
  `101` is the exception — there those headers carry the upgrade. Getting this split
  right is what makes `101 Switching Protocols`, chunked bodies and SSE work *without
  lying to the client*; see the keep-alive pitfall in the diagnosis section below.
- Unknown name -> 404 page listing every valid name; bare/foreign host -> the hub
  page. `/healthz` for probes.
- Verify a change with a Host header, no DNS needed:
  `curl -s -o /dev/null -w '%{http_code}' -H 'Host: proj_index.example.com' http://192.168.0.112:30810/`.

### Editing the dispatcher: find the canonical source first

The source of truth is the **git-tracked** `node-manifests/edge/app.py` -> `gen_manifest.py`
-> `edge.yaml`; stale copies in adjacent project working dirs are not deployed. Before
editing, prove which file matches live:

```bash
kubectl -n default get cm talos-edge-src -o jsonpath='{.data.app\.py}'
```

Compare candidates with `textwrap.dedent()` — the generated ConfigMap indents the
source, so a raw hash comparison reports false drift. Check the live Deployment's
resources/env too before claiming the repo manifest has drifted. Edit only the
git-tracked file, regenerate, apply, `rollout restart`.

### The dispatch map is allow-all EXCEPT for the denylist

The dispatcher filters Services with a shared contract: `talos.example.com/expose:
"false"` on a Service removes its name, `"true"` opts back in, and the built-in
denylist covers `talos-edge`, `kubernetes`, `kube-dns`, `*-tcp` and `egress-gateway*`.
Excluded names get the hub 404 page. This matters because flannel does not enforce
NetworkPolicy here and a wildcard name is otherwise routable by any LAN/netbird
peer. Extend `EDGE_NS_ORDER` with every namespace that can own an exposed name;
unlisted namespaces rank equally and collide alphabetically. Keep servicedash's
`NODE_DOMAIN_SKIP` in sync. Exclusion removes only the DNS-name route — direct
NodePort access and internal ClusterIP traffic are unchanged.

### Replacing the dispatcher (Traefik or any other proxy)

Traefik cannot select an upstream from the request Host out of the box: a router
binds a fixed service, and dynamic config comes from Ingress/IngressRoute objects,
labels or files. A drop-in replacement therefore needs **one route per Service**
(plus CRDs and RBAC) — reintroducing the per-service config this design exists to
eliminate — or a watcher that generates those routes, i.e. another custom program.
Answer "is Python fast enough?" with measurements first (`nr_throttled`/`nr_periods`,
`memory.current`/`memory.max`, restart count): a thin relay on this node is
rarely CPU-bound, while thread-per-connection memory is the real limit.

If a replacement is chosen, preserve these behaviours or apps break:

| behaviour | why it matters |
|---|---|
| first Host label -> Service name; Service port named `http`/`https` else first | existing `<name>.example.com` links and non-8080 backends |
| forced `X-Forwarded-Proto: https` | Caddy-to-proxy hop is plain HTTP; OAuth redirects and secure cookies depend on it |
| original `Host`, `X-Forwarded-For`, `Connection`/`Upgrade` on 101 | WebSockets (KASM noVNC, terminals) |
| SSE flush (Traefik `responseForwarding.flushInterval`, small) + long/zero idle timeouts | streams sit quiet for minutes |
| insecure TLS to self-signed backends | KASM/Vault-style origins |
| `/healthz`, hub page, 404 listing, expose denylist | probes and the existing dashboard/skip list |

Cut over without touching Caddy or DNS: deploy the replacement behind another
Service on a spare NodePort, loop the Host-header route probes, then flip the
selector on the Service that owns NodePort 30810. Flipping it back is the rollback.

## servicedash: live inventory (source of truth for "what's running")

`servicedash` (NodePort 30809, also `https://servicedash.example.com`) renders a single
self-refreshing page from the cluster API: one card per project for every exposed
Service (NodePort **or ClusterIP**), every workload with ready count + image + age,
and every pod with phase/restarts so anything unhealthy is visible. A ClusterIP
Service has no LAN/NodePort fallback, so its card leads entirely with its
`*.example.com` link — the edge reaches it over in-cluster DNS. Cards group by
Service name unless the Service carries `talos.example.com/project: <name>`, which
merges siblings into one card (extra ports become labelled fallback lines). The
same `talos.example.com/expose` opt-out used by the edge hides cards here too.
Nothing is hard-coded — prefer pointing the user here over hand-maintaining a
tile list.

- **Lead each card with `https://<service-name>.example.com`** (user rule 2026-11-21: the
  DNSified link is the one people type; netbird and LAN IP:port stay underneath as
  labelled fallbacks — all three are fine, DNS first). The name is derivable from the
  Service name alone, which is exactly what `talos-edge` dispatches on, so the page and
  the front door can never disagree. `NODE_DOMAIN=example.com` sets it; `NODE_DOMAIN_SKIP`
  (default `talos-edge`) lists names that must stay IP-only — the edge's own name
  recurses back into it and hangs.
- Derive the scheme from the port (`name: https` -> `https://`), or a TLS-only backend
  (vault 31801) gets advertised as a dead `http://` link.
- Reads the API from a ClusterRole `servicedash-reader` (get/list on services,
pods, nodes, endpoints, namespaces, deployments, statefulsets, daemonsets,
replicasets) bound to a dedicated ServiceAccount.
- The node registers **only its netbird address as `InternalIP`**, so the API can't
tell you the LAN address: `NODE_LAN_IP=192.168.0.112` supplies it, and
`NODE_DNS_NAME` supplies the netbird MagicDNS name for the fallback links.
- A new exposed Service appears on its own; no edit here either. If it should
  share an existing project card, add `talos.example.com/project` to its manifest.
- The rendered HTML posts its height to the parent frame at `https://lol.example.com`
  on load and via `ResizeObserver`; preserve that when editing the page template.
- Before advertising a DNS link, confirm the name resolves and answers here (wildcard
  `*.example.com` -> Caddy -> edge): `curl -s -o /dev/null -w '%{http_code}' -k
  https://<name>.example.com/`. `http://` only 308-redirects to `https://`, so link https.

## Deploying a small server without building an image

Both `servicedash` and `talos-edge` are **stdlib Python served from a ConfigMap
into a stock `python:3.13-slim`** (`command: ["python", "/app/app.py"]`, source
mounted at `/app`, `emptyDir` at `/tmp`, read-only root, non-root uid 65534, caps
dropped). No registry, no kaniko, no image tag to bump — the whole app is
greppable text in the repo, and the cluster API is the data source.

Workflow: edit `app.py` -> `python3 gen_manifest.py` (re-indents the source into
the ConfigMap and emits the full manifest) -> `kubectl apply -f <name>.yaml` ->
`kubectl rollout restart deployment/<name>`. **A ConfigMap update alone does not
restart the pod**, and the pod keeps running the source it started with, so the
rollout restart is mandatory — verifying with curl straight after `apply` will
otherwise test the OLD code and look like a failed change.

For a render/route change, check it OFFLINE before rollout: import the module with
`importlib`, swap its API function for a stub returning the live
`kubectl get svc -A -o json` payload, call `render()`/`routes()`, and assert card
or route counts plus absence of excluded names. Keep filtering/grouping in pure
helpers so no fake API server is needed. Offline render + one Host-header curl
after rollout is enough; do not add a heavy gate suite for a ConfigMap edit.

## NodePort hygiene

- **Check before assigning**: `kubectl get svc -A | grep NodePort`. NodePorts are
  cluster-wide; a taken port makes `apply` fail with
  `Invalid value: ... provided port is already allocated` while the rest of the
  manifest applies — the Service silently does not exist afterwards.
- Reserve 31000-31999 for ephemeral-env ports; app ports 30xxx stay greppable.
- A **Service with no backing pods** (leftover after a Deployment was removed)
  answers `connection refused` on its NodePort and must not be advertised as live:
  check `kubectl get endpoints <svc>` / `kubectl get pods -A | grep <name>` before
  listing an endpoint for the user, and flag or delete dangling Services.

## Host-netns diagnostics (the probe pod pattern)

To see the node's real network stack (`ip`, `nft`, `iptables`, reachability of the
node's own addresses), run a throwaway pod with **`hostNetwork: true`** plus the
control-plane toleration:

- `privileged: true` is required for `iptables`/`nft` — without it they fail with
  `Permission denied (you must be root)` and you get an empty ruleset that looks
  like "no firewall rules".
- Use `nicolaka/netshoot` (has iproute2, iptables, nft, curl, ping, tcpdump,
  conntrack); `curlimages/curl` for a plain HTTP check.
- Useful probes: `ip -brief addr` / `ip route`, `curl` the NodePort on the LAN and
  netbird addresses, `nft list ruleset | grep -i wt0` (counters show whether peer
  traffic is arriving at all), `conntrack -L | grep <peer IP>`.
- A kiosk/service curl from *outside* proves nothing about the node's own stack;
  always separate "is the node serving" from "is the path to the node alive".
- Delete the probe pod afterwards — bare `kind: Pod` leftovers accumulate and the
  user prunes them (see the pruning section).

## Verifying a proxy/dispatcher change (do this, don't assume)

1. Route table: loop every service name through the dispatcher with a Host header
   and record the status codes (expect 200/308 for real UIs, 401 for auth-gated
   ones like KASM, 404 only for names with no Service).
2. Deep path check for apps that do not serve at `/` (a UI mounted under a sub-path).
3. **WebSocket proof**: WebSockets are what break silently, so exercise them —
   stand up a throwaway echo Service (a ~15-line stdlib WS server emitting a `101`
   handshake and one text frame), connect through the proxy, assert you see
   `101 Switching Protocols` with `Upgrade`/`Sec-WebSocket-Accept` intact *and*
   the frame payload, then delete the echo. An application-level 403 from the real
   app (a terminal socket rejecting an unauthenticated connection) still proves the relay
   carried the request — a 502 means it did not.

## Diagnosing an intermittent failure through the front door (hop isolation)

When a service works "sometimes" through `*.example.com`, do NOT start debugging the
application. Localise the fault to a layer first, because the app is the least likely
culprit and the hardest to exonerate by reading code.

**Run the identical probe at every hop.** Each one proves a different thing, and the
first hop that fails is your layer:

| hop | command | proves |
|---|---|---|
| local process | `curl localhost:<port>/healthz` | the code |
| **NodePort direct** | `curl http://192.168.0.112:<nodePort>/healthz` | pod + Service + kube-proxy |
| **edge, LAN, Host header** | `curl -H 'Host: <name>.example.com' http://192.168.0.112:30810/healthz` | the dispatcher, incl. SSE/WS relay |
| **public URL** | `curl https://<name>.example.com/healthz` | the Caddy hop as well |

Loop each 10-30 times rather than trusting one request — an intermittent needs a rate,
not a sample. A hop that is 10/10 while the next is 15/30 has found the boundary.

**Add a cross-service control test.** Run the same loop against an UNRELATED service
through the same path (`proj_index.example.com`, or any other NodePort). If that one is also
flaky, the shared path is at fault and the app is exonerated — this single comparison
saves more time than any amount of reading the app's logs. Flakiness that MOVES between
services across runs is the signature of a shared-path problem.

**Read the error body, not just the status.** The dispatcher answers with a
self-describing body, which is what actually named the fault:

```
talos-edge: cannot reach <svc>.<ns>.svc.cluster.local:<port> — timed out
```

**The mechanism, and why that message lies.** The string comes from
`socket.create_connection((fqdn, port), timeout=CONNECT_TIMEOUT)` — and in Python that
timeout is set on the SOCKET, so it governs every later operation on it too, including the
`upstream.recv()` calls in the relay loop. One knob was therefore both the connect budget
AND the relay idle budget: a backend merely a moment slow to emit a byte raised
`socket.timeout`, which the outer handler reported as "cannot reach <host>" — a relay stall
described as a connection failure. A DNS spike, a conntrack hiccup, a slow backend and a
genuinely dead one all produced the same opaque string.

**The fix applied** (`edge/app.py`; regenerate with `gen_manifest.py`, apply, then
`rollout restart`). Resolve DNS separately with its own budget so a resolver failure says
so; connect with a short budget and one retry (covers a transient DNAT/conntrack miss);
then RAISE the socket timeout before relaying, because SSE streams sit quiet for a long
time:

```python
CONNECT_TIMEOUT = 5     # budget for ONE connect attempt
CONNECT_ATTEMPTS = 2    # one retry
RELAY_TIMEOUT = 300     # idle budget while streaming — the part that was missing
DNS_TIMEOUT = 5         # explicit, so DNS failure is reported as DNS

addrs = _resolve(fqdn)                                  # OSError names DNS specifically
upstream = socket.create_connection((addrs[0], port), timeout=CONNECT_TIMEOUT)
upstream.settimeout(RELAY_TIMEOUT)                      # relax for the relay phase
```

The generalisable rule: **a socket timeout set for connecting also becomes the idle timeout
for every later read on that socket.** Set a short one to connect, then raise it for the
streaming phase — otherwise a slow backend is indistinguishable from an unreachable one.

When you see the opaque message, separate DNS from connect by hand from inside the edge pod
before theorising:

```bash
kubectl exec -n default <edge-pod> -- python3 -c "
import socket,time
for i in range(30):
    t0=time.time()
    try: s=socket.create_connection(('<svc>.<ns>.svc.cluster.local',<port>),timeout=15); s.close()
    except Exception as e: print('FAIL',e)
    else: print(f'{(time.time()-t0)*1000:.1f}ms')"
```

Repeat it against the raw ClusterIP (`kubectl get svc <name> -o jsonpath='{.spec.clusterIP}'`)
to split "DNS" from "connect". If both are clean, the failure was a transient around a
rollout window, not a standing defect.

**Check the edge's RESTART COUNT and last exit reason FIRST — before latency, DNS or
connect measurements.** This is the cheapest probe in the whole diagnosis and it is the one
that was skipped, at a cost of hours spent characterising a "flaky network" that was a
container dying. The edge is a `ThreadingHTTPServer`: it holds **a thread per relayed
connection**, and SSE streams (`/mcp`, `?stream=1`) are held open for the whole of
`RELAY_TIMEOUT`. At `limits: 128Mi` that is not enough, and it **OOMKills (exit 137) and
crash-loops**.

```bash
kubectl -n default get pods -l app=talos-edge -o jsonpath='{range .items[*]}{.status.containerStatuses[*].restartCount} {.status.containerStatuses[*].lastState.terminated.reason}{"\n"}{end}'
# OOMKilled + a non-zero restart count is the whole answer; stop measuring latency.
```

**A flapping edge 502s EVERY service at once**, because Caddy sends all of `*.example.com`
there. That is why it presents as a *shared-path* fault and why the cross-service control
test (below) points at the front door rather than any one app — but "the shared path is at
fault" and "the shared container is out of memory" are different findings, and only the
restart count separates them. The tell for an intermittent that is really a crash-loop: it
correlates with a pod whose `AGE` is minutes while its Deployment is old, and it recovers
on its own because the container restarts.

**Memory is the binding constraint here, not CPU.** CPU really is slack — a
`nr_throttled` of a few in tens of thousands of periods is noise — so measure that once and
move on; do not let a clean CPU reading argue you out of the memory hypothesis. Raise
`limits.memory` (512Mi is comfortable for the connection count) in `gen_manifest.py`,
regenerate, apply, `rollout restart`. Raising it is the correct fix, not a workaround: the
container was genuinely undersized for a thread-per-connection relay holding long-lived
streams, and the limit predates the SSE support that made those connections long-lived.

```bash
kubectl exec -n default <edge-pod> -- sh -c '
  echo limit $(cat /sys/fs/cgroup/memory.max) current $(cat /sys/fs/cgroup/memory.current)
  grep -E "nr_periods|nr_throttled" /sys/fs/cgroup/cpu.stat'
```

Related, and the reason this misdiagnoses as network flakiness rather than as a crash: a
restarting proxy produces **sporadic 502s with an EMPTY body**, while the edge's own
`cannot reach …` page has a body. Empty-body 502 = Caddy could not reach its upstream at
all (the pod was down at that instant); a self-describing body = the edge was up and the
fault is downstream of it. Distinguishing those two was the single most useful signal
available, and it is visible with `curl -s | head -c 100` on any failing host.

Two lessons to carry forward: a **502 from the dispatcher means the request reached the
edge and the edge failed downstream** (a 404 means no Service claims that name), and a
pod log showing a COMPLETE successful request cycle with no error is proof the fault was
manufactured in front of it. Correlate the two before editing application code.

### The keep-alive lie: why GETs survive and POSTs die

A second, independent defect in the same relay, and the one that produces the most
misleading symptom. The edge relays the upstream's response headers verbatim — including
`Connection: keep-alive` from uvicorn — while setting `self.close_connection = True`. So it
**tells the client to pool a connection it is about to hang up on.**

The client acts on that header, pools the socket, and its next request goes into a dead
connection. This produces a sharp, diagnostic asymmetry:

- **Idempotent requests (GET/HEAD) mostly WORK** — Go's `http.Transport` retries them on a
  dead pooled connection automatically.
- **POSTs FAIL** — Go never retries a non-idempotent request, so the failure surfaces.

So a service that looks healthy under `curl /healthz` can fail every POST-heavy session
(an MCP Streamable HTTP session is all POSTs). **When GETs pass and POSTs fail through the
front door, suspect connection-pooling before you suspect the application.** The fix is to
stop lying: strip `Connection`/`Keep-Alive`/`Proxy-Connection` from the relayed response and
emit `Connection: close` — except on `101`, where those headers carry the WebSocket upgrade
and stripping them breaks any websocket-backed UI (a VNC viewer, a web terminal).

Beware of the diagnostic that *looks* like it exonerates the edge: a single hand-run
`curl -H 'Host: …'` against the dispatcher can succeed while a real client fails, because
the client is the thing doing the pooling. Exercise the failing CLIENT (the SDK, the
gate script), not just a shell one-shot.

**The proof that the path is genuinely fixed is a clean run with ZERO retries recorded.**
A run that passes only *because* the retry absorbed drops is a finding about the
infrastructure, not a pass for the application — report it as such. (Retry mechanics — what
counts as a transport failure, why retrying cannot mask a functional defect, and printing
every retry — live in the `opencode-coding-agent` skill,
`references/acceptance-gate-design.md`.)
