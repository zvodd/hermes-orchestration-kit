# front-door — one wildcard, every service, no per-service proxy config

Two halves, and they must be understood as one thing:

```
browser ──TLS──▶ Caddy (wildcard cert, ONE site block)   ← Caddyfile.example
                        │  reverse_proxy <NODE_IP>:30810
                        ▼
                 talos-edge  (this directory)             ← edge.yaml / app.py
                        │  Host: <label>.example.com  →  Service <label>
                        ▼
                      pod
```

**The problem it kills:** a reverse-proxy entry and a DNS record per service. Here the
proxy knows exactly one upstream (the dispatcher), and the dispatcher learns the
Service list from the Kubernetes API every 10 s. Stand up a Deployment + Service named
`wiki` and `https://wiki.example.com` answers — no proxy edit, no DNS change, no restart.

## What is in here

| File | What it is |
|---|---|
| `app.py` | The dispatcher. stdlib only (no image to build) — mounted from a ConfigMap into `python:3.13-slim`. Rewrites the request line from the Host header and relays bytes, so chunked bodies, SSE and WebSocket upgrades pass through untouched. |
| `gen_manifest.py` | Regenerates `edge.yaml` from `app.py` (the source is inlined into a ConfigMap). Edit `app.py`, not the YAML. |
| `edge.yaml` | Generated: ServiceAccount, ClusterRole(+binding), ConfigMap, Deployment, Service on NodePort **30810**. |
| `Caddyfile.example` | The proxy half: one `*.example.com` block, DNS-01 wildcard cert, websocket/SSE-safe settings, plus an nginx equivalent. |

## Apply

```bash
# 1. the proxy half: one block on whichever host terminates TLS (may be a NAS app,
#    a VM, anything outside the cluster). See Caddyfile.example.
# 2. the dispatcher:
python3 gen_manifest.py            # regenerates edge.yaml from app.py
kubectl apply -f edge.yaml
# 3. point EDGE_DOMAIN at your zone (default example.com) in edge.yaml, and keep
#    EDGE_NS_ORDER to the namespaces whose Services may be dispatched.
```

## The rules that decide whether it works

- **The Service name IS the hostname.** `<label>.<zone>` → Service `<label>`, resolved
  through in-cluster DNS (`<name>.<ns>.svc.cluster.local`), never through a NodePort.
  Renaming a Service moves a URL.
- **Allow-all minus a denylist.** The dispatcher refuses a small built-in set
  (the dispatcher itself, `kubernetes`, `kube-dns`, `*-tcp`, `egress-gateway*`) and
  honours two per-Service annotations: `talos.<zone>/expose: "false"|"true"` and
  `talos.<zone>/backend: "http"|"https"`. Everything else is exposed by existing.
- **TLS terminates at the proxy, not here.** The dispatcher speaks plain HTTP, so a
  TLS-only origin behind it 502s. (That single fact explains most "the new service
  doesn't work through the front door" reports.)
- **A 502 storm across EVERY service is one pod, not the network.** Caddy sends all
  hosts to this one dispatcher, so its OOMKill (128Mi is too small) presents as
  "everything is randomly flaky". Check `lastState.terminated` for `OOMKilled` first.
- **The name is the whole exposure surface** — which is why every passwordless admin
  UI behind it needs its own gate (`deploy/headlamp/` is the pattern).

## Verify

```bash
# the dispatcher directly, bypassing DNS and the proxy:
curl -s -o /dev/null -w '%{http_code}\n' -H 'Host: wiki.example.com' http://<NODE_IP>:30810/
# the whole chain (cert + proxy + dispatcher + backend):
curl -sI https://wiki.example.com/ | head -1
```

A 404 from the dispatcher's own hub page means the **Host label matched no Service** —
check `kubectl get svc -A`, not the proxy.
