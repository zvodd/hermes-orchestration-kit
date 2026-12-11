# GUI / desktop workloads in a container (this node)

## The stack is decided: CUA + deskview

A desktop here is a container with no GPU and no KVM. That combination used to invite a
protocol debate (VNC vs RDP vs xpra vs X2Go); it is closed. **The standard is the CUA
(`cua-spacesd`) workspace plus the deskview web UI**, because it is the only stack that gives
an agent a real control API (window list, accessibility tree, input, per-window stream) *and*
a phone a real client. Do not stand up a second display layer, and do not rebuild a viewer:
`deploy/workspace-cua/` is the workspace recipe and `deploy/deskview/` is the client.

What still has to be respected (all measured on this node):

- **A viewer costs CPU; an attached agent does not.** Idle CUA desktop ≈2 m CPU with nobody
  attached, ≈236 m with one HTML5 viewer at defaults, ≈15 m for a single window stream at
  20 fps / 2 Mbit. Attach a stream only while a human is looking, and prefer per-window
  framing over a full-desktop mirror.
- **The old VNC pattern's numbers, for context only:** `kasmweb/*-desktop` at 6901 burns
  ~120 m idle (Xvnc at 60 fps + a permanent `ffmpeg -f pulse` capture) and is browser-only.
  That is why the KasmVNC desktops are gone; it is not an option to revive.
- **The front door relays plain HTTP only.** A TLS-only origin behind it returns 502; CUA's
  viewer is served over HTTPS through the same edge (WebCodecs needs a secure context).
- **Session persistence is "the pod keeps running".** Reconnect is a client attach, not
  something the protocol provides.

## Cua (trycua) — the agent-native desktop stack, verified on this node

Before designing a bespoke desktop stack, check whether a product already ships the whole class
of thing: **Cua** (`trycua/cua`) is a container desktop + per-window stream API + agent driver,
and it runs on this GPU-less, kvm-less, userns-less node. Probe it on the target before
recommending a renderer you would have to write — a live probe costs an hour and settles in
days of architecture.

- **Image**: `ghcr.io/trycua/linux:24.04-slim` — Ubuntu 24.04, XFCE on `Xvfb :1`, session D-Bus,
  AT-SPI, headless PipeWire, Chromium, `cua-spacesd`. Runs **unprivileged** (no `privileged:`, no
  `/dev/dri`), needs the usual control-plane toleration, NodePort in 31000–31999. `supervisord` is
  PID 1; the desktop user is `cua` with `HOME=/home/cua` — mount that as the hostPath for state.
- **Two components**: `cua-spacesd` (gRPC + gRPC-Web + HTTP on **3211**, media on `/media` WS and
  QUIC 3212) and `cua-driver` (linked in-process, also exposed as **MCP at `/mcp`**, 63 tools:
  `list_windows`, `get_window_state` (AT-SPI tree + PNG), `click`, `type_text`, `press_key`,
  `browser_*`, `start_recording`). Token auth: `CUA_ENV_TOKEN` (a non-loopback bind requires one).
- **Deliver the token as a FILE, never an env var.** A pod-level `CUA_ENV_TOKEN` is inherited by
  every desktop process, so `doctor` fails `auth.token_leak` (reproducible: 117 passed / 1 failed,
  naming `xfce4-terminal`'s environment) and any app in the session can read the credential. Mount
  the Secret and set `CUA_ENV_TOKEN_FILE` — but mount it OUTSIDE `/run/cua`: a directory mount over
  `/run/cua` shadows the image's own token path and the driver comes up unauthenticated
  (`awaiting token … FailedPrecondition`, dozens of checks failing), and mounting ON
  `/run/cua/env-token` crash-loops the container because the image entrypoint chowns that path
  (`chown: changing ownership … Read-only file system`). `/run/secret/token` +
  `CUA_ENV_TOKEN_FILE=/run/secret/token` works and keeps the security check green.
- **Capabilities to check, not assume** — `cua-spacesd doctor --effects virtual` inside the pod
  prints one line per feature and exits non-zero on a shortfall. **`--strict` without
  `--effects virtual` lies**: it reports every effectful check (windows, input, a11y, audio,
  screenshot) as FAILED with "skipped a required check … need --effects virtual", which reads as a
  broken guest when nothing is wrong. Run `--strict --effects virtual` for a real verdict. On this node: `window_stream`,
  `desktop_stream`, `h264_sw`, `quic_media`, `windows`, `launch_app`, `a11y`, `background_input`,
  `clipboard.text/files/image`, `audio.desktop/uplink/opus`, `presence`, `presence.cursor_shape`
  all supported; `h264_hw` unavailable (no GPU) and `volume.mount`/`volume.binds` unavailable
  (**no `/dev/fuse`**) — use hostPath, never Cua Volumes here.
- **Per-window framing is a server API, not a client hack**: `StreamService/ListTargets`
  (`includeWindows:true`) returns the desktop target plus one target per window (opaque
  `WindowRef{id,epoch}`, bounds, app, focus, z-order) with codecs `[H264, BGRA]`; `OpenMedia`
  streams one target. `WindowsService` gives list/activate/move/close/launch. That is the API a
  phone client builds on — no mirror client, no per-window screenshot pipeline.
- **Agent path never needs a viewer.** Screenshots + input come from `cua-driver`; the video
  stream exists only for a human watching. Keep it that way — see the CPU figures below.
- **Writing your own phone client is a protocol job, not a renderer job.** There is no JSON/grpc-gateway
  endpoint (a JSON POST returns 400): speak gRPC-Web (`POST /cua.env.v1.<Service>/<Method>`,
  `Content-Type: application/grpc-web+proto`, `x-grpc-web: 1`, body = `00 | uint32be(len) | protobuf`;
  CORS is `*`). `OpenMedia` returns `ticket` + `ws_path`; attach `/media` with subprotocols
  `["rcdp.v2", "cua.ticket.<ticket>"]` — the ticket never goes in the URL. Upstream ships two working
  reference clients to fork: `libs/cua-spacesd/examples/browser/window-stream-client.html` (vanilla,
  full wire handling) and `examples/streaming/typescript-web/`. Measured cost of ONE window stream at
  20 fps / 2 Mbit: **~15 m CPU** — the 236 m figure belongs to a full-desktop viewer at default
  settings, so per-window framing is the cheap path.
- **WebCodecs is secure-context-only, and that decides your client's transport.** On an `http://`
  origin `'VideoDecoder' in window === false`, so H.264 cannot be decoded at all; the upstream viewer
  fails with `no acceptable codec`. Two ways out: serve the page over HTTPS through the front door
  (preferred — full H.264), or fall back to **BGRA** raw frames over plain http (paint with
  `putImageData`, 3 fps, small `maxDimension`) for netbird-IP/localhost-free origins.
  **BGRA quirk, bisected**: `maxDimension` ABOVE the window width emits ZERO frames (900 against an
  818 px window → nothing; 600 → frames). Test the parameter, not the codec: the session opens
  successfully and simply never sends a frame.
- **Cost, measured here by cgroup `usage_usec` over 60 s**: **2.0–2.4 m idle** with no viewer
  attached; **236 m with one HTML5 viewer** on an idle 1280x800 desktop (software H.264), and
  ~15 m for one window stream at 20 fps / 2 Mbit. Consequence: attach a stream only while a human
  is looking, tune with `StreamService.SetPreferences` (fps/size/bitrate), prefer per-window
  framing, and never leave a monitoring tab open on a fleet.
- **The HTML5 viewer needs HTTPS and a ticket.** WebCodecs is secure-context-only, so over plain
  HTTP the page dies with `no acceptable codec` (and a LAN-IP deployment gets nothing). Serve it
  through `talos-edge` at `https://<svc>.example.com/viewer/…`, and mint the URL with
  `SystemService/CreateViewerTicket` — the **root token in the fragment is rejected**. Pattern:
  grpcurl + a vendored `protos/cua/env/v1/*.proto` + `viewerPath`, i.e. what
  `proj_viewer/deploy/cua-viewer-link.sh` does. Tickets are scoped (clipboard/files root)
  and expire; the URL is a credential, so do not commit it.
- **Input pitfall — background delivery needs `/dev/uinput`.** The driver refuses with
  `background_unavailable` and tells you the fix: Xvfb cannot hot-add a virtual master keyboard,
  so `delivery_mode:"background"` is unavailable and every action must be
  `delivery_mode:"foreground"`, which **activates the window and steals focus** — visible
  interference when a human is watching. Options: grant `/dev/uinput` (privileged pod/hostPath,
  unverified here), prefer AT-SPI element actions (they do not move focus), or accept foreground.
- **Verification probes** (all worked here): `grpcurl -plaintext -H "authorization: Bearer $TOKEN"
  -import-path protos -proto cua/env/v1/windows.proto -d '{}' <host>:31070
  cua.env.v1.WindowsService/ListWindows`; same shape for `StreamService/ListTargets` with stream.proto.
  Prove input by side effect (type `touch /tmp/marker` + `Return`, then `ls` in the pod), and prove
  the viewer by hashing the canvas before/after an agent action — never by eyeballing a screenshot.
- **Licensing**: repo `LICENSE.md` is MIT; the `cua-spacesd` binary is **FSL-1.1-MIT**
  (source-available; "internal use" is an explicitly permitted purpose, reselling as a competing
  product is not). The optional `cua-perception` extension is **AGPL-3.0** — do not install or
  redistribute it.
- **Pin the image digest.** The project ships minor versions weekly and the protocol revision is
  explicit (`protocol 1.13` here); a floating tag will move under a working deployment.

## Agent control: input, focus, proof, polls

Four rules decide whether a control loop works, and they are display-agnostic:

**1. Input must live in the same container as the desktop.** An X display cannot be shared
across containers without passing the socket *and* its auth cookie, so a tidy "desktop
container + API sidecar" split silently cannot click anything. On the CUA images the driver
is in-process with the desktop (`cua-driver`, also exposed as MCP at `/mcp`) — that is the
correct topology, not a workaround.

**2. Focus before you click.** A synthetic click with no pointer history lands on whatever the
session last had focused; the failure reads as "the click did nothing". Activate the target
first (`WindowsService/Activate`, or what deskview's window picker does when you tap a window),
then send the click. The same applies to touch: a tap only becomes a real click when a control
layer translates it into a window-targeted event — do not try to fix that in the client.

**3. Prove input by SIDE EFFECT, never by screenshot.** Send `touch /tmp/<marker>` as text plus
Return and check the file inside the pod. A screenshot cannot tell you whether keystrokes
reached the app or an adjacent window.

**4. Captures are CPU work in the pod — poll on a human cadence.** `import -window` costs
~1.3 s, `xwd -silent -id <id>` + `convert` ~0.2 s (`xwd` is in `x11-apps`, not `x11-utils`).
Polling a viewer every second against a 0.5–2.6 s capture piles requests up until the container
is throttled (measured: **669 CFS throttle events / 176 s throttled**) and then *everything*
looks slow, including cheap endpoints. Refresh every ~3 s and only after the previous frame
loaded; read `nr_throttled`/`throttled_usec` from `/sys/fs/cgroup/cpu.stat` in the container
before blaming the app.

## Clients: fork the reference, do not hand-roll a pipeline

The tempting shortcut — screenshot a window, stream PNGs to a page — is a **monitoring UI**,
not a client: it costs CPU per frame, caps out around one frame per 3 s, and touch cannot work
because the user is tapping a picture rather than a session. Do not ship that and call it a
client.

The CUA stack already ships the renderer and the window model: per-window framing is a server
API (`StreamService/ListTargets` with `includeWindows`, then `OpenMedia` per `WindowRef`), the
wire is gRPC-Web plus a `/media` websocket whose subprotocol carries the ticket, and upstream
ships working clients to fork (`libs/cua-spacesd/examples/browser/window-stream-client.html`,
`examples/streaming/typescript-web/`). Our fork — the phone-oriented window picker in
`deploy/deskview/` — is the shipped example: a static page, a ConfigMap, a handoff link of the
form `https://deskview.<domain>/#host=https://<workspace>.<domain>&token=<token>`.

The generalisable rule: **before building a rendering layer, read the upstream client's source
and ask which part of it you would be duplicating.**

Corollary for gate design: the gates for that earlier round all passed — they asserted the API
contract and that the page was wired to it. **A UI gate must assert the property the user will
judge** (a live frame renders; typing reaches the session and produces a side effect), not that
elements reference endpoints. A green suite that certifies the wrong artifact is worse than none.

## Probing a desktop pod

**`kubectl exec` does not inherit the desktop session environment.** A plain
`bash -lc` exec returns empty `DISPLAY`, `XDG_RUNTIME_DIR` and
`DBUS_SESSION_BUS_ADDRESS` even though the session has all three. Read them off a
live process instead:

    kubectl exec <pod> -- tr '\0' '\n' < /proc/<pid>/environ   # pid of Xvnc or the app

**Pipe scripts in, don't inline them.** `kubectl exec -- bash -lc '<multi-line>'`
mangles newlines and quotes — the shell eats them and you get truncated commands
and `command not found` noise. Write the script to a file and:

    kubectl exec -i <pod> -- bash -s < probe.sh

**Probe the network from a pod that already exists.** `kubectl run --rm -i` has to
schedule and pull an image before it can run, and a slow pull surfaces as
`error: timed out waiting for the condition` — a false negative about the
network. `desktop-pod-desktop` already has curl and a live route, so exec into it.
Test reachability from the pod that will actually make the call.

## Capability limits that bite

- **No `/dev/dri`** in pods — the iGPU belongs to the host, for the physical
  kiosk monitor. Every GUI pod renders in software (Xvnc is launched with a
  `-drinode` path that does not exist inside the container). Budget CPU for it.
- **No `/dev/fuse`** — an AppImage cannot self-mount, so it cannot be run
  directly. Extract it at build time:
  `./App.AppImage --appimage-extract` → `squashfs-root/`, or run it with
  `--appimage-extract-and-run`. Extracting also gives a **stable install path**,
  which matters because a self-mounted AppImage lands under a random
  `/tmp/.mount_XXXX` that changes every launch — anything that discovers the app
  by path (resources, banner files, version files) breaks when it moves.
- `/dev/shm` is whatever the manifest gives it (512 Mi on the original desktop).
  Electron/Chromium wants more headroom — give a GUI pod 1 Gi.
- **`apt-get` fails as the image's default uid 1000**: `/var/lib/apt/lists/partial`
  is not writable, so `apt-get update` exits 13 ("Acquire (13: Permission
  denied)"). The repos themselves are reachable from the node — the blocker is
  ownership, not network. Installing viewer packages at boot therefore means
  running the container as root (`securityContext.runAsUser: 0`, fine for a
  throwaway probe) or, better, baking them into a derived image with kaniko so a
  spin-up does not depend on apt at all.

## Electron / Chromium apps in a container

- Runtime deps to add on a desktop base: `libnss3 libatk-bridge2.0-0 libgtk-3-0
  libgbm1 libasound2t64 xdg-utils fonts-liberation`.
- A sandboxed renderer refuses to start in many container configs; as non-root
  uid 1000 it usually works, otherwise `--no-sandbox`.
- Build the image single-stage for kaniko (see the image-supply section of the
  skill) and bake the download in at build time rather than fetching on boot.

## Secret storage when there is no keyring

Chromium-family apps encrypt their local credential store with a password taken
from the OS keyring. **No keyring installed ⇒ Chromium falls back to its
"basic" password store, whose password is the hardcoded literal `peanuts`**
(prefix `v10`, AES-128-CBC, PBKDF2 over `saltysalt`, 1 iteration); with a real
keyring the same scheme is written with prefix `v11` and the keyring password.
Same cipher, different password — so a store written either way is readable if
you have the right string.

So a tool that "requires the Secret Service" is usually reading a **file** and
decrypting it with a password the Secret Service happens to hold. Capture that
password once and inject it as an env var, and the keyring dependency is gone.
The Kasm image having no keyring at all is exactly the environment that produces
the `v10`/"peanuts" store.

## Design: share a directory, not a daemon

When an app and a tool must see the same state, put them in **one Pod as two
containers with a shared hostPath**. Containers in a pod share volumes by
construction; sharing a live D-Bus session bus, keyring daemon or socket across
two *pods* needs matching uids, a shared socket path and a reachable daemon, and
is brittle. Before reaching for it, grep the tool's source for an env var that
injects the same material — the escape hatch is usually there.

One more thing to check before planning a scale-to-zero variant: **if the app is
the thing that refreshes the shared state, the app must keep running.** A tool
that only *reads* the state cannot keep it fresh — grep for a refresh path in the
tool; if there isn't one, the desktop container is always-on and that is a
constraint, not a preference.

## Driving an Electron app's UI without a human (CDP)

When an agent has to operate a GUI-only app, drive its **renderer over CDP**, not
screenshots. Relaunch the app with `--remote-debugging-port=<p>` and post a tiny
CDP client to `/json` → the page's `webSocketDebuggerUrl`. **You do not need node
in the container**: an Electron app ships its own Node, reachable by running the
app binary with `ELECTRON_RUN_AS_NODE=1 <app-binary> driver.js "<js expr>"`, which
turns the app into a plain Node interpreter for that script.

- Read state with `document.body.innerText` and geometry: dump every `input,
textarea,button` as `[text, x, y, w, h]` from `getBoundingClientRect()`. That one
  call gives you the whole form — what is on screen, what is disabled, and where
  to click — with no pixels involved.
- Click by **text match first** (`[...document.querySelectorAll('button')].find(e =>
  e.innerText.includes('…')).click()`), rect-centre via `Input.dispatchMouseEvent`
  only when a text match is ambiguous.
- Setting an input's `.value` does **not** reach a React/Vue controlled field — use
  the native setter plus events:
  `Object.getOwnPropertyDescriptor(el.constructor.prototype,'value').set.call(el,v)`
  then dispatch `input` and `change` with `{bubbles:true}`.
- CDP coordinates are **CSS pixels of the viewport**, and the viewport can be
  larger than the window (zoom). Never cross-map them onto `xdotool` screen
  coordinates; pick one path per click.
- **Native dialogs (GTK file/folder choosers, print, native menus) are outside the
  renderer** — CDP cannot see them and `xdotool key --window <id>` does not reach
  them either; `wmctrl -a` + global keys is unreliable under i3. Do not spend
  calls fighting one: either avoid opening it (pre-create whatever state the
  dialog would set) or hand that single step to the human, who is one click away
  from done. Say exactly which step you need and what to type.

### Restarting an authenticated desktop app is a destructive act

**Never relaunch a logged-in desktop app to enable a debug flag or apply a config
change.** The restart drops the in-memory session, and an app that binds auxiliary
services at first boot (OAuth callback listeners, plugin bridges, IPC ports) may
come back with the UI working and **none of them listening** — measured on a
headless-auth app: after relaunch the callback port never opened, through the whole
login flow, with a 1 s port watcher, with the Chromium singleton files cleared, and
with the session's real `DBUS_SESSION_BUS_ADDRESS` supplied. The human's browser then
authorises and redirects into `connection refused`, which reads to them as "login is
broken" when the app was fine before you restarted it.

- Check first: is the flag you need actually required at launch? If the change is
  *state* (a project, a preference, a list entry), apply it to the file/DB and
  **reload the renderer only** (`location.reload()` over CDP, or Ctrl+R) — the main
  process and its authenticated session survive a renderer reload.
- Before restarting anything stateful, snapshot the ports it currently listens on
  (`/proc/net/tcp`, filter `0A`), so "what did the restart lose" is a measurement
  instead of an argument.
- If the app's own list does not reflect a row you wrote into its SQLite, that is
  expected: registration usually needs the app's own flow to materialise it. Use
  the UI's create-project path; a bare DB insert bypasses invariants and can leave
  the renderer showing an empty list from a different account directory.

**Division of labour when the human says "it works when I drive it".** That is a
*measurement*: their input path reaches parts yours cannot (native dialogs, the
real session bus, a listener that only the first instance ever bound). Split the
work by that boundary instead of re-attempting the failing half — human does the
one native/authenticated step, agent does everything before and after it via CDP,
and the agent verifies progress from state (DB rows, git status, file mtimes), not
from the fact that it typed something.
