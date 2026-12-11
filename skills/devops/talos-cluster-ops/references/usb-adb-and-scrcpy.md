# USB Passthrough, ADB Server, and Browser scrcpy on Talos

## Pattern: Privileged USB ADB Sidecar + Unprivileged `ws-scrcpy-web`

Talos has no udev rules for non-root USB access and no `/dev/dri`, so USB Android handsets and browser remote control compose best as a two-container Pod sharing `localhost` (`127.0.0.1:5037`):

1. **Verify host USB enumeration first:**
   - `talosctl ls -r /dev/bus/usb` and `talosctl dmesg | grep -i usb` — Talos registers `usbfs` and creates `/dev/bus/usb/<bus>/<dev>` dynamically on hotplug.
   - A handset that enumerates and then logs `USB disconnect` a moment later is a flat battery, not a passthrough fault; `/dev/bus/usb` showing only `001/001 002/001` means nothing is attached at all. `lsusb` inside the pod should show `1004:631d LGE LG-…` (vendor `1004` = LG) once it is really connected.
2. **Privileged `adb-tools` container (root, `privileged: true`):**
   - Mount `/dev/bus/usb` as hostPath `type: Directory` so hotplugged device nodes appear without restarting the pod. `DirectoryOrCreate` is wrong here — kubelet makes an empty dir that no plug event ever fills.
   - Persist `ANDROID_USER_HOME=/root/.android` on a hostPath (`/var/lib/android-adb/android-keys`) so the RSA keypair survives pod restarts and the handset only prompts for authorization once. That keypair *is* the grant: lose it and a human taps Allow after every redeploy.
   - Set `ADB_LIBUSB=0` so `adb -a -P 5037 nodaemon server` polls `/dev/bus/usb` directly instead of relying on `udevd`.
   - Install Google's `platform-tools-latest-linux.zip` (`adb`, `fastboot`) alongside APK dev tools (`jadx`, `apktool`, `uber-apk-signer`, `zipalign`, `usbutils`).
3. **Unprivileged `ws-scrcpy-web` container (`ghcr.io/bilbospocketses/ws-scrcpy-web:<pinned-tag>`):**
   - Its entrypoint drops to uid 1000 (cannot open `/dev/bus/usb` directly), so it relies on the root `adb-tools` daemon already listening on `127.0.0.1:5037` in the shared pod netns.
   - **Keep `adb` protocol versions aligned:** `ws-scrcpy-web` downloads Google's latest `platform-tools` on first boot and runs `adb start-server`. If its `adb` version differs from `adb-tools`, it kills the root daemon and respawns an unprivileged one that cannot see USB. Matching `platform-tools` lets it attach cleanly to the existing root daemon.
   - **Seed `allowedHosts` before startup:** an initContainer must write `{"allowedHosts":["adb.example.com"]}` to `/data/config.json` (when absent); `ws-scrcpy-web` reads it only at startup and rejects unlisted `Host` headers as DNS rebinding.
   - **`WS_SCRCPY_ALLOW_REMOTE_ADMIN=1` or every admin route 403s.** A container has no loopback caller, so Settings/Users/Dependencies/Config PATCH all answer `403 {"error":"admin actions are limited to this machine"}`. The env var forces it at runtime and is deliberately **not** written into `config.json`, so `GET /api/config` still reports `allowRemoteAdmin: false` while admin routes work — judge by an admin route answering `200` (`/api/dependencies`), never by the config field.
   - **Require HTTPS for WebCodecs:** browser video decoding only activates in a secure context (`https://<svc>.example.com/` via `talos-edge`, which preserves `Host`, `X-Forwarded-Proto: https`, and bidirectional WebSockets); plain `http://<nodeIP>:<nodePort>` lists devices but disables streaming. The handset's hardware encoder produces H.264 and the browser decodes it, keeping Talos CPU usage near zero.
   - Default input mode is D-pad (built for TV apps) — toggle the toolbar to Touch for normal tapping. Audio forwarding needs Android 11+; leave it off on Android 8/9.
4. **Expose two Services (`enableServiceLinks: false` on the pod):**
   - `adb` (port `80 -> 8000`, NodePort `30821`) for `https://adb.example.com/`.
   - `adb-tcp` (port `5037 -> 5037`, NodePort `30822`) so unprivileged workspace pods (`ADB_SERVER_SOCKET=tcp:adb-tcp.default.svc.cluster.local:5037`) and LAN/NetBird clients (`ADB_SERVER_SOCKET=tcp:192.168.0.112:30822`) share the USB handset without needing `privileged: true` or USB mounts.

## Diagnosing a stream that drops after a few seconds

Isolate the layer in one probe before auditing the app: open the same WebSocket three ways —
`<nodeIP>:<nodePort>` direct, `talos-edge` with the `Host:` header, and the public `https://` name —
and hold it idle for >10 s. Direct open + edge dead at a round number (5 s, 300 s) means the relay,
not the phone and not the browser. The 5 s case is a poisoned global default socket timeout; the
matching PITFALL is in SKILL.md. `ws-scrcpy-web`'s own log is the other half of the answer: `first
CONFIG`/`KEYFRAME` lines with a healthy byte count mean encoding and ADB tunnelling are fine and only
the transport died; a probe that never returns an encoder list is the handset side.

## Driving the handset from the CLI

```
adb exec-out screencap -p > /workspace/apks/shot.png   # then kubectl cp -c adb-tools <pod>:<path>
adb shell dumpsys window windows | grep mCurrentFocus  # what is actually foreground
adb shell pidof <pkg>                                   # did it really start
adb shell dumpsys package <pkg> | grep -E 'versionName|versionCode|minSdk'
```

- **A fully black capture means the screen is asleep, not that the app crashed.** Wake first:
  `input keyevent KEYCODE_WAKEUP`, `wm dismiss-keyguard`, then a swipe
  (`input swipe 700 2200 700 600 200`). For a remote session keep it up with `svc power stayon usb`
  and `settings put system screen_off_timeout 1800000`, or it re-locks between commands.
- LG handsets on Android 8 raise a fullscreen tooltip ("Hide Home touch buttons") over the app; it
  dims the capture but the app is behind it — do not read it as a fault.
- Launch deterministically with `am start -n <pkg>/<activity>` (find it via
  `cmd package resolve-activity --brief <pkg>`); fall back to
  `monkey -p <pkg> -c android.intent.category.LAUNCHER 1` when the activity name is unknown.
- `adb devices -l` printing `product:`/`model:`/`transport_id:` proves transport + authorisation in
  one line — that is the check before blaming the app.

## Provisioning apps without a Play account

Check the target's real floor first: APKMirror's release page (readable through `r.jina.ai`) carries
`Min: Android X (API N)`, `Target:`, the architecture list and the signing owner — that is what tells
you whether the handset can take the app at all.

Working sources, best first:

- **Aptoide public API, plain curl** — the only mirror that answered a bot cleanly:
  `https://ws75.aptoide.com/api/7/getApp/package_name=<pkg>` → `nodes.meta.data.file.path` (a direct
  `.apk`), plus `vername`/`vercode` and the signing owner. Unauthenticated.
- **F-Droid serves APKs directly** — `https://f-droid.org/api/v1/packages/<pkg>` lists `versionCode`s;
  the file is `https://f-droid.org/repo/<pkg>_<versionCode>.apk`. That is where a current, properly
  signed Aurora Store comes from (`com.aurora.store_76.apk`).
- **Do not spend rounds on the walled mirrors:** APKMirror's *download* needs a per-page token behind
  a Cloudflare challenge (pages read fine via `r.jina.ai`, files do not), `d.apkpure.com/b/APK/<pkg>`
  answers 404 for valid packages, apkcombo returns a JS shell.

Then `adb install -r <file>` and verify on-device (`pm list packages`, `dumpsys package … minSdk`); an
install's exit status alone is not evidence.

Store clients are Android-version gated: **Accrescent** is FOSS-only and its APK fails
`INSTALL_PARSE_FAILED_NO_CERTIFICATES` on Android 8/9 (the signature block is unparseable before the
min-SDK check even applies), so it is not an option on an old handset — Aurora Store (Android 6+) is.
These handsets commonly ship GMS + Play Store but **no Google account and no network**: check
`dumpsys connectivity | grep 'Active default network'` and `dumpsys account` before expecting an
app's sign-in flow to work, and treat Wi-Fi credentials as the owner's to enter, not yours.

## APK decompile / rebuild toolchain

The `adb-tools` image carries `jadx` (Java), `apktool` (smali + resources), `uber-apk-signer` (align +
sign), `zipalign`, `openjdk-21-jre-headless`, `python3`, `ripgrep`, `jq` and `usbutils`, with helpers on
PATH so the pull → decompile → rebuild → install loop is one command per step:

- `apk-pull <package-or-substring>` — `pm path` for base + splits into `/workspace/apks/<pkg>/`
- `apk-decompile <apk>` — jadx to `java/`, apktool to `smali/`
- `apk-rebuild-sign <smali-dir>` — `apktool b` then `uber-apk-signer`, ready for `adb install -r`
- `adb-status` — `lsusb`, `adb devices -l`, model/Android/ABI/battery in one shot

Persistent state: `/var/lib/android-adb/{android-keys,workspace,ws-scrcpy}` with `/workspace` as the
mount point. Request little CPU (≈25 m) and carry a big limit — jadx/apktool spike, and this node runs
CPU *requests* above 90 %.

## Verification

- Confirm no competing `adb` process spawned in `ws-scrcpy-web`, and check `/data/logs/*` for `daemon pre-warmed at startup`.
- Probe the raw ADB TCP Service with `000chost:version` (expects `OKAY`) and `curl` `https://adb.example.com/` (expects `200`).
- Authorisation must survive a pod restart: after `kubectl rollout restart deploy/adb`, `adb devices -l` still shows `device` with no Allow prompt on the handset. If it prompts, the `.android` hostPath is not being honoured.
- Expect `curl: (23) client returned ERROR on write` when downloading into a hostPath whose directory does not exist yet — curl will not `mkdir`; create it first.
- On LG Android 8/9 handsets, switch the USB notification from **Charging only** to **File transfer (MTP)** if `adb devices` stays empty after enabling USB debugging.
