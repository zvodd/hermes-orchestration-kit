---
name: agent-desktop-containers
description: "Use when an agent needs a desktop in a container."
version: 1.0.0
author: Hermes Agent
license: MIT
platforms: [linux]
metadata:
  hermes:
    tags: [remote-desktop, containers, kubernetes, x11, xpra, cua, computer-use, mobile]
    related_skills: [browser-ui-verification, talos-cluster-ops, expose-local-service, ground-truth-probes]
---

# Agent desktop containers

A desktop inside a container that **an agent drives** (screenshot → click/type) and **a human
watches or takes over** — from a browser, a native client, or a phone showing one window at a time.

For day-to-day remote agent jobs, start with `delegate-workspace-task`. This skill owns desktop images, CUA UI/process API references, and containment—not job routing.

## When to use

- "Run a desktop in a container / workspace for the agent", "CUA / computer-use sandbox".
- Per-window (not whole-desktop) streaming, especially to a phone.
- Judging an existing remote-desktop setup that feels worse than Kasm/VNC but must stay cheap.
- Wiring a mobile client to a remote desktop session.

## Procedure

### 1. Look for the product before designing the stack

The hard parts (session, transport, encoding, per-window surfaces, an agent driver, a browser
client) have been built more than once. Check *first*, deploy the candidate, and measure it on the
target host — a landscape survey that never runs anything will confidently recommend rebuilding
what already exists.

Reference implementation worth starting from: **Cua** (`trycua/cua`) — `cua-spacesd` + `cua-driver`
in one container image (`ghcr.io/trycua/linux:24.04-slim`), XFCE on Xvfb, gRPC + gRPC-Web + media
WebSocket + MCP on one port, per-window stream targets. Its driver is MIT; the daemon is
FSL-1.1-MIT (internal use is explicitly permitted, reselling it as a competing product is not).
API detail: `references/cua-spacesd-api.md`.

**When the owner says an app is running "in the workspace", look INSIDE the workspace pod for it —
not for a Deployment named after it.** A `kubectl get deploy -A` that shows nothing, an empty
Service list, or a closed NodePort is NOT evidence the app is down: applications frequently live as
extracted trees inside a general-purpose workspace container (`/opt/<app>/`) and are started by a
session autostart, so nothing in the cluster carries their name. `kubectl exec` into the workspace
and read `ps -eo pid,args` plus `ls /opt` — a live pid with the app's process name is the answer.
Reporting "it isn't running" from a deployment search is a false negative, and it sends you off to
redeploy something that was already up while the owner repeats himself.

### 2. Probe the image on the real host before promising anything

Run it as a plain unprivileged pod and read the daemon's own capability report:

```bash
kubectl run cua --image=ghcr.io/trycua/linux:24.04-slim --env CUA_ENV_TOKEN=... --port 3211
kubectl exec <pod> -- su cua -c 'cua-spacesd doctor --effects virtual'
```

`--strict` alone marks every effectful check as a **failure** because they are skipped without
`--effects virtual` — that is a doctor-mode artifact, not a broken guest. Read the capability block:
what you need is `window_stream`, `desktop_stream`, `h264_sw`, `a11y`, `windows`, `launch_app`.
Expect `h264_hw` missing without a GPU and `volume.*` missing without `/dev/fuse`.

### 3. Prove the agent path with a side effect, not an ack

List windows, then drive one and verify on the far side:

```bash
grpcurl ... cua.env.v1.WindowsService/ListWindows         # real WindowRef {id, epoch}
grpcurl ... cua.env.v1.StreamService/ListTargets          # display + window targets, codecs
```

A CUA driver returns `effect: "unverifiable"` for good reasons; make the action create something
(a file, a row, a visible window change) and check it inside the container. If a click opens the
wrong window, the coordinate frame is the suspect, not the tool.

### 4. Verify the human path on a secure origin

Browsers expose `VideoDecoder` (WebCodecs) **only in a secure context**. A plain-`http://` URL — a
LAN IP or a VPN name — has no H.264 path at all, and the failure looks like a broken codec
negotiation. Either terminate TLS in front, or give the client a raw-frame fallback (BGRA) at low
fps and say so. Mint viewer access with a scoped, expiring ticket; do not hand out the root token.

### 5. Only then design the mobile client

Interaction rules that make a phone usable against a 1280 px window: `references/mobile-desktop-ux.md`.
The short version:

- **view gestures never click** (pinch/pan/scroll emit no pointer events), and an **aim mode** with a
  crosshair plus explicit click/right buttons is the precision path;
- **resize the remote window** to fit the phone rather than magnifying a desktop layout, and print
  the real scale (`1.0x 64%`) beside the negotiated frame size;
- the client is a **hub**: saved workspaces, a back-out path to the list, and the whole **desktop**
  as a first-class entry in the picker — switching targets closes the old media session first;
- **modifiers are a latch** (tap = next action, long press = locked), merged from locked + armed +
  caller, used for keys *and* pointer clicks, with the physical keyboard forwarded on desktop.

## Container and host constraints (check, don't assume)

- No `/dev/kvm` on many nodes ⇒ VMs are out; everything is a pod.
- No `/dev/fuse` ⇒ no volume/FUSE mounts; use hostPath/emptyDir.
- **GPU access in an unprivileged pod fails at `open()` — the device node is mounted, the
  device-cgroup still denies the open.** The trap: you mount `/dev/dri`
  (`hostPath: /dev/dri`) and `ls /dev/dri/renderD128` shows a clean 0666 node, then `open()`
  returns `Operation not permitted` and `vulkaninfo` falls back to llvmpipe (software) as GPU0
  while the real adapter never appears. Mounting and opening are separate gates: mounting is a
  kubelet act, opening is a device-cgroup act.
- **A shared Intel iGPU is the non-exclusive path — no VFIO, no IOMMU, no exclusivity.** If the
  node has a CPU-family iGPU (`i915` loaded, PCI class Display controller), its DRM render node
  `/dev/dri/renderD128` (mode 0666 on the host) is designed for many containers/processes to share
  at once. That is the "non-pass-through container option" the user may ask for: mount
  `hostPath: /dev/dri`, and the workspace gets hardware GPU while the host display keeps the card.
  Bake the Mesa Vulkan driver + `vulkan-tools` into the image (`mesa-vulkan-drivers`, so ANV/hasvk
  ship), then confirm with `vulkaninfo --summary` — a list showing `Intel(R) HD Graphics 530 …
  / driverName = Intel open-source Mesa driver` as GPU0 (and llvmpipe as the software fallback
  GPU1) means it works. NOTE: opening the render node still needs the workspace container
  **`privileged: true`** (device-cgroup), the same precedent as a privileged scan workspace — say
  so rather than silently privilege-escalating.
- **Chromium needs `--no-sandbox` in these pods, and BOTH sandbox routes are closed.** Launching
  the vendor binary gives `Failed to move to new namespace: … errno = Operation not permitted` →
  `FATAL: Zygote process exited prematurely`. User namespaces are the usual explanation
  (`user.max_user_namespaces = 0`), but the setuid helper is blocked as well (`chrome-sandbox` at
  mode 4755 still returns EPERM), so adding the suid bit is not a fix. Only a node-level
  `user.max_user_namespaces > 0` reopens it — that is an owner decision, not a flag.
- **Never test "does the sandbox work" by calling the name on `$PATH`.** Workspace images routinely
  ship `chrome`/`google-chrome` as a wrapper that hardcodes `--no-sandbox`, with the vendor binary
  reachable only by its real path — so a run that renders a page perfectly proves nothing, because
  the flag was supplied for you. Resolve to `/opt/google/chrome/google-chrome` and read the
  launched process's own argv before concluding anything. The same shape bites in reverse: a
  `--no-sandbox` nobody in your script wrote survives from an earlier launcher and makes a hardened
  config look broken — or a broken one look hardened.
- **Write the consequence of `--no-sandbox` where the owner will read it.** A renderer exploit is
  code execution as the desktop user inside the pod — free to read the project tree and anything
  mounted for the agent (`/run/git` typically holds git credentials). Mitigations are architectural,
  not flags: disposable pod, network scope, tunneled egress, and no credentials mounted in the
  container that runs the browser. Do not file it as a harmless container detail.
- Xvfb cannot hot-add input devices ⇒ the driver's *focus-free* (background) input route is
  unavailable even when `/dev/uinput` exists on the host; actions fall back to foreground and take
  focus. Decide that explicitly — it is visible interference for a human watching.
- Put the access token in a **file**, not an env var. An env token is inherited by every desktop
  process and the driver's own `auth.token_leak` check fails on it.
- **Confirm a package exists in the base distro from INSIDE the image** — `apt-cache policy <pkg>`
  in the running pod — never from a repo page or a search summary. A desktop plugin described
  everywhere as installable (an icon-grouping taskbar on Ubuntu 24.04) can simply not be in the
  distro, and the difference decides whether the base image needs a third-party repo in it.
- **The owner's desktop look is part of the deliverable.** One panel at the **BOTTOM** (the owner's
  default — a top bar overlaps CUA's top-edge gestures/anchors and reads as broken), dark theme with
  a matching icon set and a modern UI font, **no extra tray**, solid-coloured panel — the stock
  two-panel XFCE layout reads to him as broken. Seed `~/.config/xfce4` (a hostPath, so it persists
  across restarts) rather than writing the settings down as advice.
  Two panel keys that silently fail if guessed: **`background-style` must be `1`** (solid) — value
  `2` means *image*, and with no image loaded the panel falls back to the theme grey instead of
  your colour, exactly as if you set nothing; and the colour lives on **`background-rgba`** (an
  array of four doubles, r/g/b normalized to 0..1 plus alpha), not `background-color`, which the
  panel ignores. Set all three (`--style 1`, the rgba array, and `background-alpha 100`) against
  the **live** panel after it is running. Panel position `p=10` = bottom, `p=6` = top.
  When applying a look preset to a **running** session:
  - Write the per-channel XML AND push the values to the live bus. A running `xfwm4`/`xfce4-panel`
    re-saves its current state over the XML on restart, so a preset's `workspace_count`/panel layout
    silently reverts on the very session it restarts. After writing the files, set the persistent
    keys against the live bus too: `xfconf-query -c xfwm4 -p /general/workspace_count -s 1` (run as
    the desktop user with `DISPLAY` + `DBUS_SESSION_BUS_ADDRESS=unix:path=/run/cua-desktop/bus`).
  - **Do not `xfwm4 --replace` again after pushing the live values.** If the preset already restarted
    the WM (which read the new XML), a SECOND replace makes it re-save its just-restarted runtime
    state over the values you just set — `workspace_count` comes back to the old value on the very
    apply_live step intended to fix it. Push the `xfconf-query` values once and let the earlier
    restart stand; only one process may own the re-save at a time.
  - No reboot and no login-manager restart are needed — XFCE loads config at session start or a
    panel/WM replace. A `kill -HUP 1` to supervisord (the entrypoint's PID 1) races it into
    SHUTDOWN_STATE; prefer `supervisorctl restart desktop` (supervisord restarts the desktop program
    cleanly). The new session then picks up the written config.
  - A preset that references a plugin not in the base image drops that plugin without error (a
    panel's `plugin-1`/Start-menu button vanishes when `whiskermenu` is absent). Confirm the plugin
    exists in the distro *before* applying (see the apt-cache rule above), then bake it and the
    preset into the image recipe so every fresh workspace has both.
  - Run the preset as the desktop user (`setpriv --reuid cua --regid cua --init-groups env
    HOME=/home/cua USER=cua XDG_RUNTIME_DIR=/run/cua-desktop DISPLAY=:1 …`), not as root, so its
    live panel/WM restart owns the session it is restarting.

## Workspaces: composition, and the owner's threat model

When the ask is "give me a workspace" rather than "give me a desktop", the shape and the
security posture are both fixed in advance. Depth, including the sidecar specs and the measured
probes: `references/workspace-composition-and-containment.md`.

- **CUA is the floor, not an option.** Every workspace carries `cua-spacesd` and the mobile client
  that speaks to it. A recipe or base that omits a CUA session is wrong, not flexible — the phone
  frontend is the deciding feature and an xpra-hosted workspace is simply invisible to it
  (different daemon, protocol and auth; a mobile client cannot be pointed at xpra). Make that true
  in the definition rather than in prose — but through a **floor inherited by every fragment**, not
  a compiler.
- **The container builds itself up with nix — that is the agile pattern, not an image rebuild.**
  A workspace image does not need to pre-carry every language runtime: install nix *inside a running
  pod* (daemon-less single-user, `--no-daemon`; node 22 landed in **51 s** from the binary cache)
  and let the project pull exactly the pins it needs. Keep the recipe in the project repo so a fresh
  pod re-runs it — the toolchain lives in the container's overlay, so it does NOT survive into a new
  pod. The installer is fussier than its README suggests; the incantation that works is:
  ```sh
  mkdir -p /nix && chown root:root /nix
  groupadd -r nixbld                       # REQUIRED: single-user install aborts without it
  useradd -r -g nixbld builder             # group needs members so the install step passes
  # installing user (root) must NOT be in nixbld
  curl -fsSL https://nixos.org/nix/install | sh -s -- --no-daemon --yes
  . /root/.nix-profile/etc/profile.d/nix.sh
  export PATH="/root/.nix-profile/bin:$PATH"
  nix profile install --extra-experimental-features "nix-command flakes" nixpkgs#nodejs_24
  ```
  Three failure modes to expect on the way and their fix: **"the group 'nixbld' does not exist"** →
  `groupadd -r nixbld`; **"the build users group 'nixbld' has no members"** → add a dummy member
  (`useradd -r -g nixbld builder`) but keep the installing user OUT of it — adding root to nixbld
  then fails with "the Nix user should not be a member of 'nixbld'"; and
  **"experimental feature 'nix-command' is disabled"** → add `--extra-experimental-features
  "nix-command flakes"` to every `nix profile install`. The installer auto-disables its own sandbox
  (namespaces unavailable in pods), so no `--sandbox` flag is needed. **Stage the project itself under a persisted
  mount, not under `$HOME`.** Only the directories the workspace actually mounts survive a pod
  recycle (typically `~/.config` and `~/projects`); `$HOME` itself, `/nix` and `~/.nix-profile` are
  ephemeral. A tree staged at `~/<project>` disappears on the first re-create, and the toolchain is
  rebuilt (~90 s) rather than warmed — both are fine once expected, and both read as unexplained
  breakage when they are not. When relocating a workspace into a new pod, stream its state
  pod-to-pod with `kubectl exec <old> -- tar -C <src> -cf - <dir> | kubectl exec -i <new> -- tar -C
  <dst> -xf -` instead of round-tripping through local disk, and copy the REAL install directory
  rather than a symlink to an overlay path — a copied symlink to `/opt/node-vX` is broken in the
  new pod. Re-chown the destination to the desktop user after extraction. Only install ids the binary cache serves: a local
  compile is the one path still unproven in this pod runtime. Why it matters: image mixins trade
  base-image size against capability, and nix-at-spin-up gets both — the base stays small and the
  workspace stays flexible. Do not answer "the image lacks Node" with a Dockerfile change until
  nix has been tried.  **Owner override 2026-12-01 (measured): the CUA base now BAKES nix in** —
  single-user `--no-daemon` install at image build time (`/nix` owned by `cua`, profile at
  `~/.nix-profile`, `~/.config/nix/nix.conf` re-seeded by the entrypoint because `.config` is a
  hostPath volume), so every pod has nix with zero spin-up cost and no boot-time egress
  dependency (guarded workspaces like dsh-tor would fail a boot-time install). Build-time caveats
  that worked: run the installer as the desktop user via `su cua -c`, `xz-utils` must be apt-installed
  first, and verify with `nix --version` as `cua` so a failed bake fails the build. The base also
  dropped Google Chrome — the xtradeb Chromium is the only browser (it runs in-pod WITHOUT
  `--no-sandbox`: no `chrome-sandbox` helper shipped; headless + GUI on `:1` both launch), and
  `vim` + `mousepad` (the XFCE GUI editor) are in the image.  **Base 0.3 adds CJK/emoji fonts**
  (`fonts-noto-cjk` + `fonts-noto-color-emoji`): the slim base ships only Liberation, so kanji
  rendered as tofu boxes in the browser — check `fc-list :lang=ja` before assuming web text
  coverage, and prove glyphs with `fc-match -f '%{file}' ':charset=<hex codepoints>'` plus an
  antialiasing-shade count on a headless screenshot (tofu ≈ 2-3 shades, real glyphs ≈ 200+).
- **nix-portable is not a rootless-nix shortcut in an unprivileged pod — it fails where plain
  `--no-daemon` nix succeeds.** The static `nix-portable` binary virtualizes `/nix/store` under
  `$HOME/.nix-portable` with **bwrap (needs user namespaces)** or **proot (needs ptrace)**. On a
  node where `user.max_user_namespaces=0` and pods run `Seccomp: 2` (no ptrace), every method dies:
  bwrap with namespace EPERM, proot with `ptrace(TRACEME): Operation not permitted` →
  "Fatal error: nix is unable to build packages". It only runs where the pod is **privileged**
  (e.g. `workspace-dsh`). Diagnose before promising it anywhere: it installs cleanly (the binary
  chmod + symlink land fine) and only fails on first *use*. For unprivileged workspaces prefer the
  single-user `--no-daemon` nix above — it needs neither namespaces nor ptrace. Whether to raise the
  node's userns limit or run workspaces privileged is an owner decision, not a flag to flip silently.
- **A kaniko image build on a request-saturated node sits `Pending/Insufficient cpu` — lower the
  REQUEST, not the limit.** A small node where every workspace requests CPU can sit at ~90% of
  schedulable CPU requests, so a build pod asking for 2500m/500m request never fits even though
  the limit (a ceiling, not a reservation) would. Requests bind scheduling; limits only cap actual
  use, so a build can ask for `requests: {cpu: 100m}` (helper pods even less) and keep a large
  limit — the burst headroom stays and the job actually schedules. Watch `kubectl describe pod
  ws-kaniko` for `Insufficient cpu` before touching memory.
  Full base-image shipping cycle (tag bumps across three manifests, cua→godot build order, fresh-pod
  verification, dsh web token rotation) and installing apps into a workspace hostPath without an
  image rebuild: `references/workspace-image-rollout.md`.
- **Size memory for the browser before you size CPU, and know that an OOMKill reads as a broken
  bridge.** A workspace running Chrome plus a render engine blew a **3 Gi** container limit and was
  `OOMKilled` (exit 137). The restart wipes the overlay, so nix, the node runtime, the shim process
  and `~/.local/state` all vanish together: the harness on the host sees a connection error and the
  operator sees "the proxy died", while CPU requests were nowhere near the ceiling. Check
  `Last State: Terminated / Reason: OOMKilled / Restart Count` on the pod before debugging anything
  above it, and raise the limit — a limit is a ceiling, not a reservation.
- **Composability means plain YAML fragments, not a DSL.** A workspace is a base fragment plus
  mixin fragments plus a policy fragment, readable and copy-pasteable, and the owner expects to
  open one and reuse the parts. Building a recipe compiler, template engine or `wsctl new` CLI
  between him and the manifests is the wrong direction and reads as ignoring the ask: when the
  recipes were documentation while the Dockerfiles were the truth, the fix was to make the YAML
  the artifact — not to add a tool that generates it.
- **Compose as base image + CUA floor + opt-in mixins + policy.** Keep the base genuinely
  full-featured (shell tools, python + `uv`, node, build essentials, fonts, a terminal and file
  manager) and push anything role-specific — a game engine, a browser profile, an ML stack — into
  a mixin. A kitchen-sink base is the same mistake as a second base image, one layer down.
- **Scope the threat model before designing controls.** The threats this owner cares about are
  **prompt injection, a runaway agent, and lateral movement onto the LAN**. He explicitly does
  NOT care about secret exfiltration or arbitrary-egress attribution, because the accounts inside
  a workspace are **disposable**. Do not build credential custody or VPN-only egress for him, and
  do not present them as the valuable part — that reads as missing the point.
- **But "disposable" covers the workspace's own accounts only.** A personal token for the owner's
  forge/cloud, a cluster kubeconfig, or anything that reaches his infrastructure is NOT disposable
  and must never be inside a workspace. Repo-scope every credential and audit its real reach.
- **The browser belongs to the human, not to the agent's isolation story.** He remote-connects and
  drives Chrome himself; a browser sidecar fights that requirement. Put a real browser with a
  persistent profile in the workspace and let him take the window.
- **Give the workspace container zero LAN egress and put LAN access on loopback gateways.** A
  `git-gateway` (local bare mirror serving `127.0.0.1:9418`, holding a scoped token, pushing
  `agent/*` only) and an artifact bridge (a `rclone` sidecar syncing a share into a folder both
  containers mount) mean the agent never needs the LAN and never needs a credential — it reaches
  loopback. Use the userland `rclone smb:` client so the bridge needs neither `privileged` nor
  `/dev/fuse`.
- **A scope sidecar must fail CLOSED, and most do not.** An `nft -f` batch aborts entirely on the
  first syntax error — a stray blank line inside a `set` is enough — and a wrapper of the shape
  `nft delete … || true; nft -f rules; exec sleep infinity` then leaves the pod running with an
  **empty** ruleset: `Running`, `Ready`, enforcing nothing. Probe the state, not the process: a
  readiness exec that fails when `nft list ruleset` is empty, plus `nft -f … || exit 1` so a bad
  ruleset crash-loops instead of silently disabling containment.
- **The ruleset has to allow the tunnel the workload depends on.** An egress proxy's ClusterIP sits
  inside the private range the ruleset drops (`10.0.0.0/8`), so a freshly scoped pod cannot reach
  its own exit and the failure looks like the proxy being down. Add `gateway-ip . 8388` (and the
  HTTP proxy port) to the `host:port` allow-list — composition rule, not a one-off.
- **Allow-lists are `host:port`, never subnets** — enforced in the pod network namespace by the one
  container holding `NET_ADMIN`; flannel enforces no NetworkPolicy, so there is nothing else to lean
  on.
- **Tunnel egress is per-application opt-in until a local redirector exists.** A browser honours only
  `--proxy-server` (it ignores `HTTP_PROXY`/`ALL_PROXY`); package managers, git and curl honour only
  the env vars. Until `redsocks` plus an `nft` nat REDIRECT live in the pod netns, anything that
  honours neither leaves on the node's real IP — say which of the two you actually built, because
  "runs through the VPN" is the difference between them.
- **One device key drives several concurrent exits, and provider mode picks the server** — so "one
  exit per workspace" is a country choice, not a new config, and the entry point in a supplied
  `.conf` is ignored on purpose. Rank exits by a **full fetch through each proxy**: in-cluster
  `time_connect` and `ip route` both time the local hop and report single-digit milliseconds whatever
  the exit does. Mechanism, measured numbers and the redirect recipe:
  `references/workspace-composition-and-containment.md`.
- **Never rename a workload with a blanket `sed`.** Substituting the object name across a manifest
  also rewrites references that merely *contain* it — `app` → `app-2` turns Secret `app-wg` into
  `app-2-wg`, and the pod dies with `CreateContainerConfigError … secret not found`, which reads
  like a scheduling or permissions problem rather than a rename bug. The same substitution applied to
  an image reference (`svc:0.1` → `svc-2:0.1`) surfaces later as `ImagePullBackOff` from a registry
  that was never asked for that tag.  Rename the object lines, then assert every referenced
  Secret/ConfigMap name, **every image tag**, and every Service `labels`/`selector` value before
  applying. A Service object that exists but has empty `Endpoints` is a false positive — check
  `kubectl get endpoints <svc>` names the new pod IP before calling the rename done; inline
  `labels: { app: old-name }` survives a word-boundary replace on standalone `app:` lines.

## Driving the browser from inside the workspace — two planes, not one

Windows and pages are different planes and neither substitutes for the other. **CUA
(`cua-spacesd`) is the eyes and the stage**: what windows exist, which is up, focus, launch, and
what the human also sees in the mobile client. **CDP is the hands**: navigate, read the DOM, click
a selector, wait for a condition. A CDP-only driver cannot show or hand over a window; a CUA-only
driver cannot reliably hit an element — it has coordinates and images, not elements.

That pair is what makes one browser **shared** rather than owned: the human logs in on the visible
window, CDP drives the already-authenticated profile, and taking over needs no handover step.

### Firefox-family browsers: Marionette, not CDP

CDP covers Chromium only. For Firefox/Tor Browser that must stay visible on the desktop, attach
an MCP over Marionette on loopback (`firefox-mcp-marionette`, `fx_*` tools). Full recipe, including
pinning it into DeepSeek Harness: `references/firefox-marionette-mcp.md`.

- Launch the browser as the desktop user on the real `DISPLAY` with `DBUS_SESSION_BUS_ADDRESS`;
  set the Marionette port in the profile's `user.js` (there is no CLI flag), and gate on BOTH the
  loopback port and `wmctrl -l` showing the window. A listening port without a window is not the
  human path.
- `chmod -R a+rX` an extracted browser tarball and chown its data dir to the desktop user, or its
  shell launcher fails for non-root and its bundled Tor exits immediately. A **zip** extraction is
  worse than a tarball: `zipfile`/`unzip` drop ALL exec bits, and Firefox's `gfxtest` GPU probe then
  fails with `Permission denied` while the browser itself still opens — chmod every ELF in the tree
  (`head -c4 … | grep ELF`) after extracting, inside the provisioning script so re-provisioning
  stays clean.
- In a redsocks-scoped pod, Tor needs no proxychains: the redirect carries its TCP guards, and the
  UDP drop is harmless because Tor is TCP-only. Prove with an `IsTor` check, not a config read.
- The MCP asks the human before attaching to a detected browser (`fx_connect` commits it), and
  Marionette serves one active client. Anything installed under `/opt` or a non-mounted home is
  overlay-only and vanishes on pod recreate — say which persistence path you chose.

- **Chrome refuses remote debugging on its DEFAULT profile directory.** Point `--user-data-dir` at
  the normal profile and the debug port simply never binds; the only hint is the log line
  `DevTools remote debugging requires a non-default data directory`, and the client sees no error
  at all. Launch with a dedicated directory under the persisted home
  (`--user-data-dir=/home/<user>/.config/chrome-cdp`) — which also means logins survive a restart,
  so make that a gate: log in once, restart the pod, still authenticated.
- **Bind the driver service to `127.0.0.1`.** It is reachable by `kubectl exec` or by the agent in
the same container, and by nothing else; verify it (`nc -z <pod-ip> <port>` fails from a sibling
  pod) rather than assuming.
- Neither plane arbitrates a human clicking mid-task in v1 — last action wins, log both actors.
  Detecting a live human is not exposed; do not build a guess on top of it.
- **There is a third surface once the page is an app: its own network traffic.** When the goal is
  "read what the web app produced" (a chat reply, a rendered report), capture the response of the
  request the **SPA itself** made — enable `Network`, match the `requestWillBeSent`, then
  `Network.getResponseBody` after `Network.loadingFinished` — instead of scraping the DOM. The page
  signs its own requests, so request signatures, fingerprint params, tokens and anti-bot challenges
  are all handled by the thing that already knows how to handle them, and you get the structured
  payload (including reasoning/usage fields) rather than reconstructed text. DOM text is the
  fallback for a degraded read, not the primary path. Worked example with the full adapter shape:
  `references/webchat-to-openai-bridge.md`.
- **A text-only upstream cannot drive an agent loop until you give it a tool channel.** A webchat
  has no function calling, so a bridge that only returns `content` is a chat endpoint, not a
  provider: the harness's tool results are dropped (map `role:"tool"`) and the model has no way to
  ask for anything. The viable mechanism is prompt-emulated tool calls inside a keyed heredoc block,
  which measures clean but must be designed for forgery and truncation from the start — contract,
  measured rates and the failure modes: `references/webchat-to-openai-bridge.md`.
- **A bridge that outlives a single turn has its own failure set, and every item looks like "the
  proxy died".** Never stay silent while a capture is pending (a streaming client abandons at its
  idle timeout, measured at exactly 300 s); queue concurrent callers and **absorb** a short upstream
  429 rather than returning one, because an agent handed a 429 exits instead of retrying; confirm a
  restart actually bound, since an `EADDRINUSE` race leaves the OLD binary serving and the fix
  unshipped; and supervise the port-forward, which dies silently and is indistinguishable from the
  bridge being down. Sizing, sequencing and the measured numbers:
  `references/webchat-to-openai-bridge.md` § "Running it as a long-lived service".
- **A real browser in the pod is the tool for a site that refuses non-browser clients.** Measured:
  one page returns HTTP 405 to `curl` and loads perfectly in the pod's Chrome. Probe reachability
  from the client that will actually be used, not from `curl`.
- **"The site blocks automation" is usually the exit IP.** Bot checkpoints (Vercel Security
  Checkpoint and its Cloudflare equivalents) score the *address*, not the driver: measured, the same
  browser, same profile, same CDP session was refused with `Failed to verify your browser, Code 11`
  from two datacenter VPN exits and loaded perfectly from a third country and from a residential
  line. Re-test from another exit and from an untunnelled address before concluding a target cannot
  be driven. Two consequences worth designing around: exit choice is **per site**, not per
  workspace, and because a browser's exit is set by `--proxy-server`, one browser can ride a
  different gateway than the pod's default egress — a cheap way to route one stubborn target without
  moving the whole workspace.
- **Give an automated browser its own profile and debug port** (`--user-data-dir=…-<tool>`,
  `--remote-debugging-port=93xx`) so it can never navigate, focus or kill the window the human is
  using. Make "the shared instance is untouched" an explicit gate: assert the other port's page URL
  before and after a run.
- **Install browser extensions by managed policy, not by a pre-seeded unpacked directory.** Write
  `/etc/opt/chrome/policies/managed/<name>.json` containing
  `"ExtensionInstallForcelist": ["<id>;https://clients2.google.com/service/update2/crx"]`; that
  makes the extension part of every new profile and keeps it updated. Three traps: the policy
  directory is root-owned, so a bootstrapper that re-execs as the desktop user must create it
  **before** dropping privileges; MV2 is gone, so classic uBlock Origin is refused and the MV3 build
  (uBlock Origin **Lite**) is the one to list; and verify from the profile
  (`Default/Extensions/<id>/<version>/`) rather than trusting that the policy file was read — while
  remembering `kubectl exec` runs as root, so `~` in a check is not the desktop user's home and will
  report "none" for a correctly installed extension.
- **A CDP target's `url` is captured at ATTACH time and goes stale on the first navigation.**
  Read it back as the page's state and a health check starts lying (`about:blank` while the window
  is plainly on the site), and — worse — any "am I on the right page yet?" guard re-navigates the
  live page on every poll, wiping whatever it was doing. Enable the `Page` domain and track
  `Page.frameNavigated` (root frame only, no `parentId`) to keep the URL true, and gate the property
  rather than the call: two consecutive health polls must report the same, real URL.

## Driving a desktop app when you have no vision tool

Read the UI as **text**. The MCP plane — `POST <spacesd>/mcp`, bearer = the Secret named
`<workspace>-token` — exposes ~60 tools, and `get_window_state` with
`{"pid": <pid>, "include_accessibility_tree": true, "include_screenshot": false}` returns
the element tree as text: every button/entry by label, with a stable `element_token`. That is
enough to find a control by its label, click it by token, and type into it — no screenshot and
no vision model required, which matters because a headless agent often has neither.

- **`pid`, not window id.** `list_windows` gives both; the MCP tools take `pid`. Snapshot ids
  (`s00000001:N`) invalidate when the tree changes — re-snapshot immediately before using one.
- **Electron/Chromium refuses background input.** A click or key sent to an unfocused,
  occluded renderer is rejected outright ("Background delivery is not available"); pass
  `delivery_mode: "foreground"`, which activates the window first. That is visible
  interference on the human's screen — say so, and pace the run.
- **Keep the calls in a script file, not a long inline command.** The payloads are JSON-RPC
  with quotes and braces; a `kubectl exec … -d '<json>'` chain mangles them. Write the payload
  to a file, `kubectl cp` it in, and `curl --data-binary @file`.

## Screenshotting an app you launched yourself

Applies whenever the workspace is the only place with a display and you are photographing an app
for evidence — a game frame, a UI state, a gallery of screens.

- **Capture the app's OWN window, never the root window.** `import -window root` looks fine once
  and lies forever after: the desktop is never blank again once anything has drawn on it, so a
  "has it rendered yet?" readiness loop passes INSTANTLY on the previous run's window and every
  later shot re-photographs a stale frame. This produced a four-of-seven-locations-identical
  capture set where each shot was a perfect, plausible PNG of the wrong thing.
- **Enumerate the window, do not guess the geometry.** `wmctrl -l | grep -i <app title>` → take
  field 1 → `import -window <id> out.png` (`xwininfo -root -children` is the fallback). Kill the
  app between runs and have the script PRINT the matching-window count before each launch — assert
  it is zero, so a leftover window can never be mistaken for a fresh one.
- **Decide readiness where you can VERIFY it.** The workspace image typically has no PIL, and file
  size alone cannot separate a dark-but-drawn frame from a still-loading void. Write a TIME SERIES
  per state (a frame every ~10–20 s out to ~80 s) and choose the frame on the host, where you can
  actually measure non-black fraction. Software GL makes first draw slow and variable: ~10 s for a
  flat authored room, 100 s+ for a streamed world, so a single fixed sleep is either a false
  negative or wasted wall-clock.
- **Prove the shots differ BEFORE you ship them as different things.** Compute pairwise mean-abs
  difference (and exact equality) across the whole set. Identical means EITHER the capture is stale
  OR the two states really do render the same — and those have opposite fixes, so settle it with an
  ISOLATED re-run of one state starting from an empty window list. Measured here: two independent
  launches, different arguments, zero windows beforehand, still byte-identical — so the capture was
  honest and the SCREENS were the finding. Ship that as a stated caveat, never as seven tidy cards.

## Pitfalls

- **`pkill -f <pattern>` inside a `kubectl exec` one-liner kills the calling shell**, because the
  pattern text is itself on that shell's command line. The usual `[x]` bracket trick does NOT save
  you when the same string also appears elsewhere on the line — a heredoc body, a second invocation
  in the same command — it only defeats the match made by the literal `pkill` argument. Put the
  kill logic in a FILE (`pgrep -f`, then `kill <pid>`), `kubectl cp` it in, and exec the file, so
  the pattern never reaches the exec'd command line. Symptom: the command dies with exit 143
  (SIGTERM) and no output, which reads like the pod or the tool failing.

- **A node/npm tool that installs cleanly but fatals at boot usually means a Node ABI mismatch,
  and nix's Node build is the suspect.** DeepSeek Harness (`@deepseek-ai/dsh`) installed under both
  nix `nodejs_22` and `nodejs_24` but every `dsh web` invocation died in a native addon
  (`node-addon-require-builtin … x64 sysv getter is not a recognized this->field accessor`)
  regardless of version, because the addon patches V8 builtins at a fixed ABI nix's build does not
  satisfy. Installing the **official Node 24 tarball** from `https://nodejs.org/dist/` to
  `/opt/node` (then `npm i -g` with `/opt/node/bin` first on PATH) fixed it outright. **The tarball
  needs a symlink step, not just a PATH export.** `npm` and `npx` are shell scripts with
  `#!/usr/bin/env node`, so with `/opt/node/bin` on your interactive PATH only, an `exec`'d
  non-login shell fails with `env: 'node': No such file or directory` — symlink `node`, `npm` and
  `npx` into `/usr/local/bin` so every shell and the desktop user resolve them. Order matters under
  `set -e`: a failing `npm --version` aborts the script *before* the symlink step runs, so link
  first and verify after — as **both** root and the desktop user, since the agent usually runs as
  the latter. When a CLI from npm `--help`'s fine but a subcommand crashes this way: try the official Node before
  blaming the app. Also read the package's `engines.node` — dsh needs `>=24.9.0`, and 22.x is not
  a drop-in despite search results saying otherwise.  **Harness plans are the owner's to reverse.** A harness noted as retired is back in scope the moment he asks for it — do not cite an old "no longer part of the plan" note to decline or stall. When a web UI is hosted in a workspace, the fence to remember is the app's `--trusted-host` **origin gate**: an `HTTP 403 transport failure` on `/api/*` is that gate, not a network fault.
- **After restarting the desktop and spacesd, verify they re-linked.** A restart of just one of
  `desktop` / `cua-spacesd` (or a supervisord-wide cycle) can desync them: spacesd is reachable, its
  port listens, its encoder streams frames — yet `ListWindows`/`ListTargets` return **zero** targets
  and the mobile/deskview client shows nothing though the X display plainly has windows
  (`xwininfo -root -children` shows the panel/terminal/apps). Restart BOTH together
  (`supervisorctl restart desktop cua-spacesd`) so the daemon re-connects to the session's display,
  and prove it by reading `ListWindows` through gRPC-Web — an empty window list is the tell, not a
  dead port.
  process that exits at once; `--stop` then leaves the browser alive and the next launch quietly
  attaches to it, so a changed flag appears to have no effect and you debug the wrong thing. Kill by
  profile before relaunching (`pkill -f "user-data-dir=<profile>"`) and confirm the running process's
  argv carries the flags you just set.
- **Chrome's profile singleton lock outlives the pod.** The lock is a file inside the *persisted*
  profile, so a re-created container starts Chrome against a lock naming a dead pid "on another
  computer" (the old pod name), Chrome refuses to start, and no debug port ever binds — with nothing
  in the client to say so. Before launching, read the lock; if its host differs from `hostname` or
  its pid is not alive, remove `SingletonLock`/`SingletonSocket`/`SingletonCookie`.
- **`kubectl exec` targets the FIRST container in the pod.** Add a guard/proxy sidecar and every
  existing `kubectl exec … -- bash` starts failing with `bash: executable file not found in $PATH`
  because it landed in a distroless/alpine sidecar. Pass `-c <app-container>` explicitly in every
  script and gate — including the ones written before the sidecar existed.
- **A resize is silently ignored while the window is maximized.** Call `RestoreWindow` first, then
  `SetWindowBounds`. The app may also enforce a minimum width — report the size you actually got.
- **Raw-frame (BGRA) sessions can emit zero frames when `maxDimension` exceeds the window's own
  width.** Bisect the OpenMedia parameters rather than blaming the encoder; a smaller cap works.
  Derive the cap from the window you are streaming (`min(1000, width - 1)`) instead of hard-coding
  one: a fixed cap is also a **silent downscale**, and a 1024x700 window delivered as 600x410 reads
  to the owner as a broken layout, not as a bandwidth setting. Show the negotiated frame size in the
  client (`1.0x 64% . 1000x682`) so the stream size is never a guess.
- **A WebSocket proxy that only pumps upstream→client is half-duplex.** Video arrives, every input
  frame vanishes, no acknowledgements — and the same session works on the direct NodePort, which
  makes it read as a client bug. Any reverse proxy in front of a media socket must relay both
  directions after the 101 upgrade.
- **Streaming cost is paid by the viewer, not the agent.** A per-window stream with no viewer
  attached is a couple of millicores; a full-desktop H.264 viewer can be a hundred times that.
  Measure both states and quote them separately.
- **Don't re-encode what the transport already does.** If the transport exposes per-window
  surfaces, a client-side crop/thumbnail pipeline is reinvention; if it exposes only a display,
  say so instead of promising per-window framing.
- **Serve the client bundle with `Cache-Control: no-store`, from a threading static server.** A
  phone that keeps the previous `app.js` makes a shipped fix look like a feature that never worked —
  you debug behaviour that is no longer in the code. And a single-threaded file server blocks on the
  first keep-alive client, so kubelet's readiness probe times out while the container's own log is
  full of `200`s and the pod sits `0/1 Ready` with no Service endpoints. Check both before
  re-debugging the client.

## Reporting

A dedicated workspace gets its own viewer token Secret; do not reuse the everyday workspace's
token. When the owner asks what you know from the session, answer from the session — do not start
live probes mid-answer. Give the owner **every** address the thing is reachable at — LAN IP, overlay/VPN IP and DNS name —
not only the one that works from wherever he is right now; he moves between the couch and a remote
connection and wants both printed each time. Then the token/credential path to obtain access, and
the measured numbers (idle CPU with and without a viewer, stream size, latency). State which
addresses are private rather than leaving him to discover it — a private DNS name is not a public
endpoint and vice versa, and a name that resolves to a LAN address is unreachable from an
overlay-only device.

**When a workspace-hosted web UI mints its own token at process start, hand over the RETRIEVAL
COMMAND, not just a value.** UIs that print their own URL at boot (`dsh web` and friends) rotate
that token on every restart, and the workspace's own Secret — the CUA API token the mobile client
authenticates with — is a *different* credential that will 401 on that UI even though it carries the
service's name. Pass on the command that reads the live token out of the app's own startup log,
say what success looks like (`303` + `Set-Cookie`; for dsh web a `401 dsh web authentication
required` page means the token is stale), and confirm the link with a real request before sending
it — a link that expired between two starts costs the owner the hand-off.

**Every link handed to the owner must carry the credential in the URL fragment**, so it is one tap
instead of "open this, then go find the token":

```
http://<vpn-host>:<port>/#host=http://<vpn-host>:<api-port>&token=<token>
```

The fragment is never sent to the server or a proxy, and the client should strip it from the address
bar as soon as it has read it. If the client does not support that yet, add it there first — a token
that has to be pasted by hand is the difference between the owner testing the thing and not.

PITFALL: the handoff handler must run **after** the listener it triggers is registered. A fragment
reader placed above `form.addEventListener("submit", …)` reads the token, fills the fields, calls
`.click()` on a button whose handler does not exist yet, and silently does nothing — the page just
sits on the connect screen with a URL that looks right.
