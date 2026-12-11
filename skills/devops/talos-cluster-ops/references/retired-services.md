# Retired services (historical — do not rebuild by accident)

Kept because the *design* facts are worth not re-deriving, not because these should exist. Live
state lives in the node-manifests repo's `ACCESS-SHEET.md`; this file is the archaeology.

## AutoClaw / xpra desktops — retired 2026-11-27

The `workspace-legacy` xpra desktop (NodePort 31060, `xpra start-desktop :100` + i3 tabbed +
Godot 4.7.2 + Chrome, AutoClaw 2.0.3 `--appimage-extract`ed at `/opt/autoclaw-app/squashfs-root`)
was **the last xpra desktop and it is deleted**. The mobile client (`deskview`) cannot attach to
an xpra server at all — different daemon, protocol and auth — so xpra is no longer a workspace
base; the CUA (`cua-spacesd`) workspaces replaced it. AutoClaw is now expected to run as the `zai`
mixin on a CUA workspace (`proj_workspaces/WORKSPACE-COMPOSABILITY.md`).

Still-true design facts:

- Workspaces are built from **composable mixins**, not per-workspace Dockerfiles: a recipe lists
  `recipes/mixins/{git,godot,chrome,zai,webdav}.yaml` (`proj_workspaces`, repo `agent/workspace`).
- **Agent work moves by git over HTTPS, never a bind mount.** Creds come from Secret
  `workspace-git` (`username`, `token`) mounted at `/run/git`; the entrypoint writes
  `~/.git-credentials` + a global identity; `ws-clone <repo> [branch]` clones or fast-forwards a
  `agent/<repo>` into `~/projects`. A shared folder (NFS/WebDAV) loses the review gate and
  fights `.godot/` import caches.
- **AutoClaw is an AppImage, so it must be `--appimage-extract`ed at image build time** — pods get
  no `/dev/fuse`, and the old `/var/lib/autoclaw/app` path does not exist inside a workspace
  (probing it wastes a round).
- The **N-instances-of-one-app pattern** (whether it is wanted again):
  `deploy/autoclaw-env.sh up|down|list|pw` in `proj_autoclaw_proxy` runs AutoClaw 2.0.3 from a
  shared read-only extraction, per-instance state under `/var/lib/autoclaw/instances/<name>/`,
  NodePorts auto-allocated from 31000–31999.

## kiosk-poc — REMOVED 2026-10-19

Removed per user ("neither does the kiosk"); nothing drives the host display any more. Its
planning docs (`KIOSK-PLAN-v2.md`, `GUI-KIOSK-SETUP.md`) were deleted 2026-10-30 at owner request —
both are in the node-manifests git history if a display is ever wanted again. The one lesson not worth
relearning: **NEVER `kill -9` Xorg** — it holds DRM master on the host VT.

## OpenHands ×2 — REMOVED 2026-10-19, do not restore

Killed at user request ("they were no use"). They were the two largest CPU *reservations* on the
node (550m + 500m) for ~23m of real use; deleting them took requests from 3625m (92%) to 2575m
(65%) and freed NodePorts 30800/30801. One lesson survives the removal and is general: upstream
was an **UNAUTHENTICATED single-tenant app**, so reachability was the only boundary — the same
rule that makes every admin UI here need a gate (see the dashboard entry in the skill).

## atopile — REMOVED 2026-11-27

Self-hosted atopile EDA toolchain, NodePort 30812, deleted at the owner's request as redundant
(manifest `atopile.yaml` retained with a RETIRED header; source + rebuild recipe in `atopile/`).
If ever rebuilt: nginx served the `src/ui-server` dashboard at `/` and proxied `/api` + `/ws` to
the Python build server on loopback (single origin, no CORS); projects on hostPath
`/var/lib/atopile/workspace`. It was the **open-source repo snapshot (0.14.1004+76) on purpose** —
atopile 0.16+ is hosted SaaS (on-prem only by enterprise contract) and the 0.15 CLI's part picker
needs `ato auth login`, so **every build stops at "Picking parts"** (component service retired /
sign-in-gated) while everything upstream (parse, type graph, ERC, solver, PCB) runs locally. That
is upstream's design, not a deployment fault.
