# The front door: how `*.example.com` actually resolves

## The chain

```
192.168.0.38    Caddy        TLS termination, wildcard *.example.com cert.
                             ONE site block for *.example.com -> 192.168.0.112:30810.
                             Lives OUTSIDE the cluster (the host app), no docker
                             socket from the agent container, so you cannot read
                             its Caddyfile from here.

192.168.0.112   talos-edge   NodePort 30810. A small Python ThreadingHTTPServer.
                             Takes the FIRST LABEL of the Host header
                             ("reader-app" from reader-app.example.com) and proxies to
                             a Service of that name on that Service's chosen port
                             (named http/https, else first) — NOT a fixed 8080.
                             Rebuilds its Host->Service map from the cluster API every 10s.

                <pod>        The Service that matched.
```

**Consequence: `foo.example.com` works the moment a Deployment + Service named `foo`
exists** (unless its name is denylisted). No Caddy edit, no DNS change, no restart;
a ClusterIP Service is enough. Do not add per-service Caddy blocks — that is an
explicit standing decision. `servicedash` (NodePort 30809) auto-lists every
exposed Service, ClusterIP included, as one card per project.

There is no `relayserver` — if the user mentions one it is the name of the Caddy
container on .38, not anything in the cluster.

**Expose surface:** the dispatcher denies `talos-edge`, `kubernetes`, `kube-dns`,
`*-tcp` and `egress-gateway*` by default and honours
`talos.example.com/expose: "false"` on any Service (`"true"` overrides). Excluded
names get the hub 404. See `service-exposure-and-edge.md`.

## The trap: on this node a 502 is usually an OOMKill, not a network fault

Seen twice in one session, costing hours both times:

| pod | limit was | symptom |
|---|---|---|
| `talos-edge` | 128Mi | sporadic 502s across EVERY service at once |
| reader-app API | 1Gi | intermittent 502s on one service |

Because Caddy sends every host to the single edge, an edge flap breaks all
services simultaneously — which reads as "the front door is randomly flaky"
rather than "a container is out of memory".

**Check this BEFORE measuring DNS, connect times, latency or load:**

```bash
kubectl get pods -A -o jsonpath='{range .items[*]}{.metadata.name} \
  {range .status.containerStatuses[*]}{.lastState.terminated.reason}{end}{"\n"}{end}' \
  | grep -i oom
```

`OOMKilled` + `exit 137` is the answer. Raising the limit is the fix.

### Sizing notes

- **`talos-edge` holds a THREAD PER RELAYED CONNECTION.** SSE streams (`/mcp`,
  `?stream=1`) are held open for up to `RELAY_TIMEOUT` (300s). Memory, not CPU, is
  its binding constraint — 512Mi now. CPU was measured at 11 throttled periods in
  79,772, i.e. never the problem.
- **An app that runs work in-process needs headroom.** reader-app's API is not a thin
  proxy: its blocking path runs the whole pipeline (Kokoro ONNX + Whisper alignment)
  inside the request. 1Gi OOMKilled it; 2Gi holds.
- The node is **memory-overcommitted** (limits ~220% of capacity), so limits are
  load-bearing — do not set them optimistically low.

## Related: the edge relays response headers verbatim

It forwards the upstream's `Connection: keep-alive` and then closes the socket. Go's
transport retries an idempotent GET on a dead pooled connection but NEVER a POST, so
GETs looked fine while POST-heavy MCP sessions died mid-flight. Fixed by sending an
honest `Connection: close` — **except on status 101**, where stripping it would kill
WebSockets (a web terminal, a VNC viewer).

Also: `socket.create_connection(timeout=...)` applies to EVERY later operation on
that socket, not just the connect — one knob silently became the relay idle budget
and reported relay stalls as "cannot reach <host>".
