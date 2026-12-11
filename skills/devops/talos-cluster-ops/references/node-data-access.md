# Reaching node data: /var on Talos, and serving it out

Two separate problems: **reading** files that live on the node, and **exposing** them to a
desktop client. Do the first with `talosctl`; only build a pod when you need write access or a
network protocol.

## Read a file (no cluster objects, no writes)

`talosctl` is already on the box and the config lives with the node repo:

```sh
alias t='talosctl --talosconfig $HOME/proj_node/node-manifests/talosconfig --nodes 192.168.0.112'
t ls /var/lib/workspaces/cua/projects      # browse
t read /var/lib/workspaces/cua/projects/<file>   # print one file
t copy /var/lib/workspaces/cua/projects /tmp/out # pull a whole tree out
t usage --path /var/lib/workspaces        # how big is it
t mounts                                  # what is on /var
```

- Talos has **no shell** — there is no `talosctl exec`. `ls`, `read`, `copy`, `logs`, `etcd`, etc.
beyond that, you use a pod.
- **`/usr` and `/etc` are immutable; `/var` is not.** `/var` is writable and is where kubelet
  state, container logs and any hostPath data (workspace projects, app config) actually live.
  So `/var` is the right target, and it is also why hostPath volumes work at all here.
- `talosctl` talks to the node on **50000/tcp**, not the Kubernetes API. It works from anywhere
  with LAN reach; the pod route below works from anywhere with only a kubeconfig.

## Write, or serve over a protocol

Anything with a kubeconfig can reach the same data through a pod. Existing workload pods already
mount the workspace tree (`/var/lib/workspaces/cua` → `/home/cua/projects`), so for a quick
read/write session just exec into one:

```sh
kubectl -n desktop-pod exec -it <pod> -c workspace -- bash
```

For a **throwaway** view of all of `/var`, run a privileged busybox with
`hostPath: /var` mounted at `/host-var`. Delete it when done — do not leave a privileged
hostPath pod lying around.

## Serving a node folder over WebDAV (for `rclone mount`)

`hacdias/webdav` is the right shape: one Go binary, YAML config, users + basic auth, no database,
no UI. Every pitfall below cost real time on the first attempt.

1. **Tolerate the control-plane taint.** On this single-node cluster every workload needs
   `node-role.kubernetes.io/control-plane=:NoSchedule` tolerated or the pod sits `Pending` with
   `1 node(s) had untolerated taint(s)`. Copy the tolerations from an existing Deployment rather
   than inventing them.
2. **Readiness probe must be `tcpSocket`, not `httpGet`.** WebDAV answers **401 without
   credentials**, so an http probe on `/` never turns the pod Ready and you get `0/1` forever.
3. **`runAsUser: 0`** for the server container, or match the uid that owns the hostPath tree —
   otherwise every request is a permission error that looks like a WebDAV bug.
4. **hostPath the parent directory**, not the leaf, so one mount can expose several siblings
   (`/var/lib/workspaces/cua` gives `/projects` and `/config`).
5. **NodePort** (`type: NodePort`) for LAN clients; the node IP plus that port is the URL.
6. **Verify for real, in this order** — a 207 on PROPFIND alone does not prove write access:
   ```sh
   curl -X PROPFIND -u u:p -H 'Depth: 1' http://<node>:<port>/            # expect 207 + hrefs
   curl -T file -u u:p http://<node>:<port>/projects/probe.txt            # expect 201
   curl -u u:p http://<node>:<port>/projects/probe.txt                    # read it back
   curl -X DELETE -u u:p http://<node>:<port>/projects/probe.txt          # expect 204
   ```
7. **Client side** — obscure the password rather than pasting it into the config in clear:
   ```sh
   rclone config create talos webdav url=http://<node>:<port> vendor=other \
     user=<user> pass=$(rclone obscure '<password>')
   rclone mount talos:/projects /mnt/ws --vfs-cache-mode writes
   ```
8. Credentials live in the ConfigMap; rotate them there and `kubectl rollout restart` the
   Deployment. Say plainly when the endpoint is plain HTTP on the LAN.

Ready-to-edit manifest for steps 1-5: `deploy/webdav/webdav.yaml` in this kit (the deployed
shape, with the placeholder password replaced).

## What survives what

| Location | Survives pod delete | Survives restart/reboot |
|---|---|---|
| hostPath mounts (`projects/`, `config/`) | yes | yes |
| container home `~` and the rest of the writable layer | **no** | yes, while the same pod lives |
| containerd layers of a deleted pod | not guaranteed — GC reclaims them | — |

**Anything worth keeping must live under a hostPath.** Home-directory scratch is ephemeral by
design. This is the answer to "did my files survive?": prove where they lived by listing the host
side — a workspace's persisted directory contains only the directories that were mounted, so a
path that does not appear under `/var/lib/workspaces/<workspace>/` was never persisted. When that
is the case the reboot is not the cause; the pod deletion that predates it is.

Before declaring data lost, search the container layers — they outlive the pod independently:
run the privileged busybox pod from above with
`find /host-var/lib/containerd -iname '*name*'`, and enumerate any surviving home directories with
`find /host-var/lib/containerd -maxdepth 8 -type d -path '*/fs/home/*'`. An absence there is
conclusive: it was reclaimed.

## Shared / saved resources: `/var/lib/workspaces/shared/`

Things worth keeping across workspace recreations do NOT belong in a single
pod's `projects/` or `config/` — those are per-workspace and die with the
pod's stated purpose. A resource that outlives one workspace (a tool tree, a
saved config, a pulled-down SDK) goes in a **shared** area:

```
/var/lib/workspaces/
  shared/                 # cross-workspace, webdav-visible
    <resource>/           # ONE named resource per thing (midtonehat, …)
  <workspace>/projects/   # private to that pod
  <workspace>/config/     # private to that pod
```

- **Create `shared/` with a throwaway privileged hostPath pod** (busybox,
  `hostPath: /var/lib/workspaces`, tolerations + `privileged: true`; delete it after) — nothing
  else mounts that parent, so there is no simpler mkdir from inside a pod.
- **Pull a tree off the ephemeral overlay before it dies.** `/root/*` and any un-mounted
  `$HOME` dir are on the container's writable layer, reclaimed on pod delete — if the user
  points at something there, copy it out to the persisted tree in the same breath, then
  de-root it.
- **De-root anything saved from a container:** whatever owned it (`root`, another uid) becomes
  the workspace uid that should keep it — `chown -R 1000:1000` and `go+rX` so a non-root
  client and webdav can both read it. Gate on `find <dst> ! -user <uid>` returning nothing.
- **Verify the saved path is actually reachable over webdav**, not just present on disk:
  PROPFIND the exact URL (`/lib/workspaces/shared/<name>/` returns 207) and read one file back.
  If hrefs come back empty, check you're hitting `/lib/...`, not `/dsh/...` — webdav's `/data`
  is node `/var`, so the URL is `/lib/workspaces/...`.

### Credentials saved by a previous workspace

When the owner says a credential or config is "from the previous workspace", the source of truth
is the Talos node's `/var/lib/workspaces/`, NOT files on the agent host. Look for the tool's config
directory (for DSH: `<workspace>/.dsh/`) and read `.credentials.yaml` — tool secrets are commonly
stored under `refs:` as named entries rather than in a plain `.env`. Verify a found key against
the endpoint it was configured for: two similarly named keys can be accepted by different hosts
and rejected by each other's.

Mount `/var/lib` read-only in a throwaway busybox pod to search and stream the tree out, then
delete that pod. When told to copy the whole config over, copy the entire config directory — do
not try to extract a single key. Preserve the original tree in the destination's persisted config
mount, merge the needed `refs:` entry into the live profile's credentials file, and export the
value from a `0600` env file that the launcher sources. Chown everything to the workspace uid
afterwards. A UI that cannot save a setting is often the profile living outside a hostPath mount
and root-owned from `kubectl cp`, not an application bug.

## Pod lifecycle traps after a node power loss

- Pods can come back in `Unknown` phase with containers `terminated`/`exitCode 255`. **Delete the
  pod** so the Deployment recreates it — it will not recover on its own, and `describe` shows only
  stale container state.
- A **retired hostPath whose directory no longer exists blocks the entire pod**:
  `MountVolume.SetUp failed … hostPath type check failed … is not a directory`. Every container
  stays unready and the workload looks dead for a reason unrelated to its own image. Use
  `type: DirectoryOrCreate` for any mount that is optional now, or drop the volume.
- **Memory limits are a hard ceiling for desktop workloads** (browser + 3D + software rendering).
  An OOMKill wipes the container overlay and takes in-pod toolchains, package managers and session
  state with it, so it surfaces downstream as "the service died". Raise the limit and re-provision
  before blaming the application.
