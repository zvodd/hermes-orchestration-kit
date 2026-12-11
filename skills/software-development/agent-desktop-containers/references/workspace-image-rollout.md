# Workspace image rollout & hostPath app installs (proj_workspaces / node-manifests)

The CUA workspace images and the manifests that use them live in two repos that must move
TOGETHER: `agent/workspace` (`proj_workspaces/deploy/`) owns `Dockerfile.cua` + `Dockerfile.godot`
+ `workspace-cua.yaml` + `workspace-godot.yaml`, and `agent/node-manifests` owns `workspace-dsh-tor.yaml`,
which follows the **cua** image tag (godot's Dockerfile `FROM`s it too). One base change touches
all three workspaces; the `imagePullPolicy: Always` + new tag is what actually ships it.

## Shipping a base image change end to end

1. **Edit `Dockerfile.cua`** (apt layer, new bake layer, header comment noting the change).
2. **Bump the tag everywhere** before building: the cua header, `Dockerfile.godot` `FROM`,
   `workspace-cua.yaml`, `workspace-godot.yaml`, and `node-manifests/workspace-dsh-tor.yaml` — a missed
   manifest silently keeps an old image on one workspace.
3. **Build cua FIRST, then godot** — godot's `FROM` needs the new cua tag to exist:
   ```sh
   cd proj_workspaces/deploy
   ./build.sh workspace-cua <tag> Dockerfile.cua && ./build.sh workspace-godot <tag> Dockerfile.godot
   ```
   kaniko runs on the node (`build.sh` waits up to 2400 s); run it backgrounded with notify and
   poll the `ws-kaniko` pod — the pod is deleted on success, so its absence + `git` registry tag
   is the completion signal. Expect ~5-10 min per cycle; the apt layer re-runs when it changes.
   The `PodSecurity "restricted:latest"` warnings on apply are pre-existing noise — these
   workloads are privileged by design.
4. **Apply + roll**: `kubectl -n desktop-pod apply` the three manifests, then `rollout status deploy/<d>`
   per deployment (Recreate strategy: brief downtime is expected).
5. **Verify in the FRESH pod** — resolve it by label (`kubectl get pod -l app=<x> -o jsonpath='{.items[0].metadata.name}'`), never by the old name, and exercise the actual change
   (e.g. `nix --version` as `cua`, `fc-list :lang=ja`, launch the app on `:1` and check `wmctrl -l`).
6. **dsh-tor restart rotates the dsh web token** — after any dsh-tor roll, re-read the URL from
   `/home/cua/.config/dsh-tor/webui.log` (last `dsh web: https…` line), verify it with a cookie jar,
   and hand the owner a fresh percent-encoded link. Never reuse the pre-roll link.
7. **Commit + push BOTH repos in the same round** (`workspace` and `node-manifests`), and comment the
   `proj_workspaces` kanban tracking card with what changed and the fresh token.

## Base-image constraints

- Anything baked into the base must not need **boot-time internet**: the dsh-tor workspace's guard
  restricts egress, so a spin-up install (nix, downloads) fails there — bake or stage it.
- Base changes land on ALL THREE workspaces; if only one workspace needs a thing, install it into
  that workspace's hostPath instead (below) — the owner will veto base bloat on request-specific
  tools (measured: a 2.6 GB browser went to dsh-tor only after the size was surfaced).

## Installing an app into a workspace hostPath (no image rebuild)

For big/role-specific apps that must survive pod recreates without bloating the base:

1. Add a third hostPath volume to the workspace manifest (e.g. `/var/lib/workspaces/dsh-tor/apps`
   → mount `/opt/apps`), and put `/opt/apps/bin` on `PATH` + any needed `LD_LIBRARY_PATH` in the
   container env.
2. Provision with a **one-shot fetch pod** (restartPolicy Never, sleeps, mounts the hostPath at
   `/apps`): copy a small python script in with `kubectl cp`, exec it, delete the pod. Pin the
   artifact by **release URL + sha256** and `assert` the hash so a drift fails loudly; keep the
   yaml+py in the repo so re-provisioning is one command.
3. Check the binary's shared-lib needs BEFORE wiring it: extract locally, `ldd` with the bundle
   dir on `LD_LIBRARY_PATH` (Firefox-family bundles ship their own NSS — a bare `ldd` against
   system libs reports a false NSS version error), then probe the pod's `ldconfig -p` for the
   remaining names.
4. After extraction, chmod every ELF (zip extraction drops ALL exec bits — see the gfxtest pitfall
   in SKILL.md).

### Camoufox (the anti-detect browser the owner picked)

FOSS Firefox fork (daijro/camoufox, releases ship zip assets named `camoufox-<ver>-lin.x86_64.zip`),
engine-level fingerprint spoofing (UA/canvas/WebGL/audio/fonts, per-launch device profile), bundled
uBlock. **~2.6 GB extracted, of which ~1.3 GB is deliberate fingerprint fonts** (Apple/macOS
fonts so a Mac UA passes font checks) — do not trim them to save space, that defeats the product.
Windows commercial alternatives (Multilogin/AdsPower/Dolphin/GoLogin) ship native Linux builds;
Wine is the wrong path for all of them. Runs in-pod as the desktop user on `:1`; the pod's
sandbox ENOSPC warning on launch is the normal userns-absent noise. Launch check: window in
`wmctrl -l`, `pgrep` count, and zero `gfxtest`/`Permission denied` lines in the log.
