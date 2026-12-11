# Live resource trimming and pod hygiene

Use when the owner flags over-committed CPU requests, stale Failed pods, or rollout debris on the
LAN cluster.

## Measure before changing anything

- When metrics-server is absent, read real per-pod CPU from the kubelet proxy API:
  `kubectl get --raw /api/v1/nodes/<node>/proxy/stats/summary`.
  `pods[].cpu.usageNanoCores / 1e6` is millicores; compare it with
  `spec.containers[].resources.requests.cpu`. Requests bind scheduling, limits are only ceilings —
  over-requesting is what makes a new pod sit `Pending/Insufficient cpu` while the node is idle.
- Quote usage and requests separately. Do not infer load from requests or from a single `top`-style
  number without naming the sampling window.

## Apply a flat ceiling

- Prefer ONE flat ceiling across workloads over per-service tuning unless the owner specifies a
  different shape: lower every request above the ceiling to it and leave already-lower requests
  untouched. Keep limits and memory requests unchanged.
- Apply with `kubectl --type=strategic patch`; a JSON merge patch replaces the container list and
  fails with `containers[0].image: Required value`. Verify the patched deployments roll out and
  that memory requests/limits survived.
- Sync live resource changes into each project's manifest repo and push, so git does not drift
  from the cluster.

## Remove debris safely

- Before deleting Failed pods, verify each owning ReplicaSet already has its desired replicas
  active (`.spec.replicas` versus Running/Pending pods owned by that UID), or deletion may trigger
  recreation. Then `kubectl -n <ns> delete pods --field-selector=status.phase=Failed`.
- Zero-replica ReplicaSets are stale rollout history with no pods; delete them per namespace with
  `kubectl -n <ns> delete rs <names...>`. Re-check after any rollout patch — a newly idle old RS
  can appear in the same round.
- Report the before/after counts: Failed pods, stale ReplicaSets, node request total and
  percentage, and which workloads were patched.

## Remove a whole workload (owner asked to drop a service)

- Capture the COMPLETE live spec before deleting: an untracked manifest often omits
  hand-added resources (a Service is the common case). Use
  `kubectl get all,cm,secret -n <ns> -o yaml`, merge any missing docs into the repo
  manifest, commit it, THEN delete the Deployment/Service/namespace. Deleting only
  a pod is not removal — the Deployment recreates it.
- Keep hostPath state under `/var`; a namespace delete does not touch node disk.
  Verify afterwards from the host with
  `talosctl --talosconfig <path> --nodes <ip> ls /var/lib/<app>`.
- State the one-command restore (`kubectl apply -f <manifest>.yaml`) in the report.

## Replace a dedicated workspace rather than patching it in place

- Build the replacement as its own Deployment/Service with its own viewer-token Secret, its own
  guard ConfigMap and its own `/var/lib/workspaces/<new>/{projects,config}` hostPath. Reusing the
  everyday workspace's token or ruleset silently widens another workspace's scope.
- Migrate the old hostPath state with a one-off helper pod mounting both old and new paths
  (`cp -a /old/. /new/`, then `chown -R <uid>:<uid> /new`) and confirm the copied file count BEFORE
  creating the replacement pod, so its initContainer does not race the copy.
- When deriving the new manifest from the old one, assert Service `labels` AND `selector` values —
  an inline `labels: { app: old }` survives a word-boundary rename and leaves the new Service with
  empty `Endpoints` while the old pod is still terminating. Patch live and in git, then check
  `kubectl get endpoints <svc>` names the NEW pod IP before deleting the old workload.
- Delete the old Deployment/Services/ConfigMap only after the replacement is verified. Leave the
  old hostPath tree intact as a backup and mark the old manifests RETIRED in git rather than
  deleting them, so the retirement is reversible.
