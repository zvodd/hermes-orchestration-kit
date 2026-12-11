# Exposing a service on the node, and what actually schedules

Two things that look like arbitrary limitations until you know the mechanism: **how a service becomes
reachable**, and **why a pod stays Pending**. Both bite the first time you deploy something.

## `*.example.com` is a wildcard — exposure is a Service, not a proxy edit

Any name under the domain resolves to the gateway node, which holds a Let's Encrypt wildcard cert. A
host-dispatch service running **on the node** (`default/talos-edge`) reads the live Service list from
the Kubernetes API every ~10s and forwards by `Host` header to
`<service>.<namespace>.svc.cluster.local`, preferring a port named `http`/`https`.

Consequences — the whole exposure recipe:

- expose with a plain **ClusterIP** Service. A NodePort is a second, unnecessary door.
- name the port `http` (that is what the dispatcher looks for) and pick a service name that is a
  valid DNS label; the name IS the public hostname.
- **no DNS record, no per-service proxy block, no mounted certificate** is needed. The name starts
  answering the moment the Service exists — before that it returns the dispatcher's own 404 page.
- backends that speak TLS only opt in with an annotation; a normal HTTP service needs nothing.

### `/healthz` through the public name is the EDGE's, not yours

The dispatcher answers `/healthz` **itself** with a plain `ok`. So a `200` there proves nothing about
the backend — a smoke test once "passed" while the Service did not exist yet, and an app whose
connection test hit `/healthz` could never succeed against a perfectly healthy backend.

Verify the BACKEND instead, with a response only it could produce:

- a body shape only the app returns (JSON where the edge returns plain text), or
- statuses only the app produces: `401` unauthenticated, `200` with the owner token, and — as the
  control — a name with no Service returning the edge's `404`. The `404` control is what
  distinguishes "my app said no" from "nothing is listening".

Keep an in-cluster `/healthz` for the pod's own readiness probe (that path never touches the edge).

## Scheduling is governed by REQUESTS, not limits

On this single node the allocatable CPU is ~3.95 cores, and the running pods hold roughly **95% of it
as requests** while their *limits* are over-committed many times over. The practical effects:

- a pod that **requests** 1 CPU or more never schedules: it sits Pending with
  `OutOfcpu — Node didn't have enough resource: cpu`. A limit of 4 CPUs is irrelevant to this.
- therefore: request in tens of `m` for services (a 25m request schedules where 1 CPU does not), and
  leave **in-cluster build pods (kaniko and friends) with NO resources block at all** — an
  unspecified request schedules, and the build is bounded by its own deadline instead.
- for a heavy build, prefer exec-ing into an **already-scheduled** pod that has the toolchain
  mounted over creating a new one. Creation is the step that fails.
- before blaming a manifest, read the node's own numbers:
  `kubectl describe node <node> | sed -n '/Allocatable/,/Events/p'` and the request/limit totals at
  the bottom (`Allocated resources`).

## Deploying a new image: timing and volume rules

- A freshly built image is **large** (a runtime with ffmpeg + node + a package manager lands around
  400 MB) and the first pull from the in-cluster registry takes **minutes**. A 300 s rollout wait
  times out on a rollout that is perfectly healthy — wait ≥900 s, or you will chase a phantom.
- the Deployment should be single-replica **`Recreate`** when the service owns a `hostPath` volume:
  two replicas means two writers on one volume.
- `imagePullPolicy: Always` with a mutable tag is fine for dev, but the tag then lies about what is
  running — read the actual image back from the Deployment to confirm a rollout took.
- After `rollout restart`, wait until the terminating pod is gone and the replacement is 1/1
  Ready before curling the public URL. A terminating pod still answers requests, so an
  immediate check silently tests the OLD image — a 404 or a missing-import 500 then reads as a
  build fault instead of a rollout-timing artefact. Re-check `kubectl get pods` and re-probe.
- **A package present in a running pod is not proof it is in the image.** Pods here commonly gain
  packages from a runtime `pip install`; that only changes the writable layer, so a freshly
  created pod from the same tag crashes with `ModuleNotFoundError`. Check imports against a
  freshly started pod or read the Dockerfile, and install the dependency in the image
  (`RUN python3 -m pip install --break-system-packages ...`). Bump the image tag whenever the
  Dockerfile changes; a runtime install is not a deployment.

## Probing from inside a pod

Runtime images here are minimal (debian-slim + specific extras). Egress works, but a shell HTTP
client may simply not be installed — probe with `python3` and `urllib` instead of assuming `curl` or
`wget` exists, and check tool presence with `command -v` before concluding anything about a network
failure.

**Test direct egress before blaming an upstream.** A cluster proxy can return a WAF `403` for a host
that answers `200` directly from the node. Probe the same URL both with and without the proxy in one
`python3` snippet; if direct works, add that host to the pod's `NO_PROXY` while leaving other services
on the proxy — do not report the endpoint as blocked. Distinguish the two paths in the result so the
next session knows which one was measured.

**A service that builds its registry at process start will not see out-of-band writes.** Sessions or
config written by `kubectl exec` or a helper script are invisible to a running server until it
restarts. Restart the deployment after such writes and re-probe the public URL; a `200` from the old
process proves nothing about the new files.

## Measuring usage when metrics-server is absent

`kubectl top` needs the Metrics API, which this node does not run. Read cAdvisor through the
kubelet proxy instead: `kubectl get --raw /api/v1/nodes/<node>/proxy/stats/summary`. Join each
`pods[].cpu.usageNanoCores` to the Deployment's `resources.requests.cpu` and quote USE vs REQUEST
per pod; comparing requests alone cannot show over-commitment. Sample while the workload is idle
and say so — a desktop at rest using 2m against a 500m request is the point, not a measurement error.

**Cap requests, not limits, when the owner asks to rein in CPU.** A limit is a ceiling and can stay
large for bursts; a request is a scheduling reservation. On this node the owner's standing rule is
per-pod CPU requests at or below **250m unless already lower**. Patch only the requests block, and
verify the node's `Allocated resources` afterwards.

**Use a strategic merge patch for a container's resources.** `kubectl patch ... --type=strategic -p
'{"spec":{"template":{"spec":{"containers":[{"name":"<c>","resources":{"requests":{"cpu":"250m"}}}]}}}}'`
merges by container name and preserves memory requests and limits. `--type=merge` (JSON merge)
REPLACES the container list with that one partial object, producing `containers[0].image: Required
value`; use `--type=strategic`.

## Cleaning up orphaned pods and rollout history

- List leftovers with `kubectl get pods -A --field-selector=status.phase=Failed`. Restart-related
  orphans show `ContainerStatusUnknown`, exit 137, and "container could not be located when the
  pod was terminated". Before deleting, check each owning ReplicaSet's `spec.replicas` against the
  count of Running/Pending pods it already has; delete only when active >= desired, otherwise the
  RS recreates what you just removed.
- Old ReplicaSets with `spec.replicas: 0` and no pods are inert rollout history. Delete them with
  `kubectl -n <ns> delete rs <names...>`; re-check afterwards because a just-patched Deployment
  leaves one more zero-replica RS as it scales down.
- A Service is an independent object: deleting a Deployment does NOT delete its Services. Delete
  each explicitly, then verify `kubectl get all -A | grep <name>` is empty. When retiring a
  workload, delete its scope ConfigMap and any one-off migration pod in the same pass.
