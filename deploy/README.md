# deploy/ — the container recipes this kit actually runs

Six workloads, copied from the install they were debugged on. They are **not** a
framework and not a Helm chart: plain YAML you apply with `kubectl`, small enough to
read in one sitting, with the comments that explain *why* each non-obvious field is
there.

| Recipe | What it is | Why it is in the kit |
|---|---|---|
| `front-door/` | `talos-edge`: a Host-header dispatcher (stdlib Python) + the one Caddy block that feeds it | This is how every service gets a name and a certificate without per-service proxy config. Two halves, one design. |
| `workspace-cua/` | The CUA (`cua-spacesd`) workspace: image build + Deployment + Service | This is the standard agent desktop. Everything else about GUI work is a client for it. |
| `deskview/` | The phone/tablet web UI for those workspaces (static page + ConfigMap + Deployment) | Without a client a desktop pod is invisible on a phone; this is the shipped one. |
| `headlamp/` | K8s dashboard behind an nginx basic-auth sidecar | The operator surface. Passwordless cluster-admin needs the gate, or it must not run. |
| `webdav/` | `hacdias/webdav` over the node's `/var` | Lets a desktop client `rclone mount` the node's state instead of `kubectl cp`-ing files by hand. |
| `registry/` | Tiny in-cluster registry (`registry:2`, HostPath storage) | The node has no StorageClass and no internet-fast image path; workspace images are built and pushed here, then pulled by digest. |

## Order to stand them up

1. **`front-door/`** first — it is how you will reach everything else. One wildcard
   block on the TLS host (see `Caddyfile.example`) plus `edge.yaml` on the node; after
   that a Service named `foo` answers at `foo.<your-zone>` with no further edits.
2. **`registry/`** — everything else references an image. Note it is `hostNetwork`
   on port 5000 and stores on a HostPath; it is a LAN registry, not a public one.
3. **`workspace-cua/`** — `build.sh` (kaniko in a pod) → push to the registry →
   `kubectl apply -f workspace-cua.yaml`. The Secret `workspace-cua-token` must exist
   first; the CUA daemon refuses a non-loopback bind without a token, and the token is
   mounted as a **file** (`CUA_ENV_TOKEN_FILE`), never an env var.
4. **`deskview/`** — `NAMESPACE=<ns> ./up.sh` builds the ConfigMap from `index.html` +
   `js/` and applies the deployment. Then hand out
   `https://deskview.<domain>/#host=https://<workspace>.<domain>&token=<token>`.
5. **`headlamp/`** — create the htpasswd Secret first (the exact `openssl passwd -apr1`
   recipe is in the manifest header), then apply. The Service's `targetPort` points at
   the **sidecar**, not at Headlamp.
6. **`webdav/`** — change the password in the ConfigMap, apply, then
   `rclone mount node:/ /mnt/node --vfs-cache-mode writes`.

## What you must substitute

- `<REGISTRY>` — `host:5000` of your registry; `<NODE_IP>` — the node, where a host path
  or NodePort is addressed directly.
- `desktop-pod` — the namespace the workspaces live in (one namespace, one name).
- `example.com` — your wildcard DNS zone. The front door dispatches on the first label of
  the `Host` header, so a Service named `deskview` answers `deskview.<your-zone>` with no
  proxy or DNS edit.
- NodePorts: 30810 front door, 30086 dashboard, 31074 viewer, 31080 workspace, 31800 file share. Keep the
  convention (30xxx for services, 31xxx for workspaces) or the port map stops being readable.
- `workspace-cua-token`, `workspace-git`, `headlamp-basic-auth` — Secrets, created by you.
  Nothing in this directory contains a working credential.

The **skills** still quote the install's private LAN/overlay addresses in their worked
examples. That is deliberate: a private address is not an exposure, and keeping them means
the commands can be replayed. Substitute your own where they matter.

## What these manifests assume about the node

**Single-node Talos Linux** cluster (the recipes assume it: `talosctl` for node reads, the
control-plane taint on every workload, no StorageClass); no
`/dev/dri` (software rendering only), no `/dev/fuse` (so no AppImage self-mount and no
Cua Volumes); flannel, so NetworkPolicy buys nothing and isolation has to live in a pod's
own netns. If your node differs, the traps change before the YAML does — see
`docs/05-reference-architecture.md` and the `talos-cluster-ops` skill.
