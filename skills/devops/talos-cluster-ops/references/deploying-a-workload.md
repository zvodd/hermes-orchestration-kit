# Deploying a workload onto the Talos node

The four things that block a first deploy here, and the shapes that work. Each one fails in a way
that reads as something else, so check them in order before debugging the app.

## 1. A new namespace needs the privileged PodSecurity label

The cluster enforces Pod Security Admission at **baseline**, which forbids `hostPath` volumes and
privileged pods. `desktop-pod` carries the exemption label; a namespace you create does not:

```sh
kubectl label ns <ns> pod-security.kubernetes.io/enforce=privileged \
                     pod-security.kubernetes.io/audit=privileged \
                     pod-security.kubernetes.io/warn=privileged --overwrite
```

Symptom without it: `FailedCreate … violates PodSecurity "baseline:latest": hostPath volumes`,
repeating on every ReplicaSet while the Deployment just sits at 0 ready. Set the label on the
namespace at creation so the workload never hits it.

## 2. Every pod needs the control-plane toleration

Single-node cluster and the node is the control plane:

```yaml
tolerations:
  - { key: node-role.kubernetes.io/control-plane, operator: Exists, effect: NoSchedule }
```

Symptom without it: `FailedScheduling … had untolerated taint(s)`, with the pod `Pending` forever
and no container events at all.

## 3. There is no StorageClass — use hostPath, and mind where files actually are

`kubectl get storageclass` is empty, so a PVC **pends indefinitely**. Persistent state goes on
hostPath under `/var/lib/<name>` (writable; Talos is immutable at `/usr` and `/etc`, but `/var` is
not):

```yaml
volumes:
  - name: data
    hostPath: { path: /var/lib/<name>, type: DirectoryOrCreate }
```

- `type: Directory` **hard-blocks the pod** when the path is absent — one wiped directory (an app
data dir that vanished with a reboot) left a pod `0/2` with only a `MountVolume.SetUp failed`
event. `DirectoryOrCreate` is the safe default unless absence must be an error.
- **A hostPath is resolved on the NODE, not on your workstation.** A path that exists on the box
you are working from but not on the node mounts **empty, silently** — `DirectoryOrCreate` hides the
mistake by creating a blank directory. List the mount inside the pod before trusting it. To get
files to a pod, put the binary on a node-local persisted mount once and `kubectl cp` the rest per
run.

## 4. Reachability: NodePort for an address, the relay for a name

- **NodePort** for direct LAN access: `nodePort: 3xxxx`.
- **The wildcard relay** for a hostname without touching any proxy config — name the Service after
  the host label and name the port for the scheme it speaks. Full mechanism:
  `expose-local-service` (§3a).
- **From inside a pod, the node's own IP is usually unreachable** while the relay's DNS name works.
  Anything a workload calls must use the name, not the node address.

## Readiness probes must match the protocol and the auth

A probe that is wrong makes a healthy pod look broken and flaps forever:

- **A TLS backend served by an `httpGet` probe** answers a plaintext request and logs handshake
errors every period — set `scheme: HTTPS` or use `tcpSocket`.
- **An authenticated endpoint returns 401 to an unauthenticated probe** (a WebDAV root, a vault).
  Use `tcpSocket`, not `httpGet` on `/`.

```yaml
readinessProbe: { tcpSocket: { port: 8080 }, periodSeconds: 5 }
```

## Pushing files onto the node over WebDAV

`PUT` into a **new** collection returns `409 Conflict` — WebDAV does not create intermediate
collections. `MKCOL` the parent first, or copy directly into a serving pod with `kubectl cp` (which
also lands on the same hostPath and is the shorter path).
