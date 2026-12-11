# Firefox/Tor Browser automation in a workspace via Marionette MCP

Use when the browser to drive is Firefox-family (Tor Browser included) and must stay visible on
the workspace desktop. CDP/Playwright channels target Chromium or force the library to launch and
own a pinned build; Marionette attaches to the browser YOU launched, with your profile and your
exit path.

## Procedure

1. Install a Node runtime the harness accepts. If a harness is sensitive to V8 ABI (native addons
   crash on a subcommand while `--help` works), use the official Node tarball and symlink `node`,
   `npm`, `npx` and any global bins into `/usr/local/bin` BEFORE the first `npm -v` — exec'd
   non-login shells resolve scripts through `/usr/bin/env node`.
2. Download the browser tarball from the vendor's official dist and verify its published SHA256.
   Extract under `/opt/<browser>` and run `chmod -R a+rX` — tarball modes often leave only
   owner-read, so a shell launcher executed as the desktop user fails with `Permission denied`.
3. Create a dedicated profile under the persisted home. For Tor Browser, put in `<profile>/user.js`:
   `user_pref("marionette.enabled", true);` and `user_pref("marionette.port", 2828);`.
   There is no `--marionette-port` CLI flag; the port comes from prefs.
4. Launch as the desktop user on the real display, never root:
   `runuser -u <user> -- env HOME=/home/<user> USER=<user> DISPLAY=:1 DBUS_SESSION_BUS_ADDRESS=unix:path=/run/cua-desktop/bus /opt/tor-browser/Browser/start-tor-browser --marionette --no-remote -profile <profile>`
   Gate on both a loopback connect to the port and `DISPLAY=:1 wmctrl -l | grep -i tor`.
5. Install the MCP server (`npm i -g firefox-mcp-marionette`) and register it. On the first browser
   call it probes the endpoint non-invasively and returns a decision instead of attaching; the
   client must explicitly choose `fx_connect {host, port}`. Marionette serves ONE active client.
6. Prove it with side effects, not an ack: `fx_status` (connected, `webdriver: true`), `fx_click`
   on Tor Launcher's `#connectButton`, `fx_navigate`, `fx_page` title, `fx_snapshot` element map.
   A connected browser sitting on the Connect page is not a working Tor session.

## Pinning an MCP into DeepSeek Harness

- Install the plugin at the EXACT harness version:
  `dsh plugin --profile <p> add @deepseek-ai/dsh-mcp-client@<dsh version>`. A nearby rc is rejected
  as incompatible; pin it rather than granting the version exemption.
- `dsh plugin add` shells out to `pnpm`; install and symlink `pnpm` first or the command dies with
  ENOENT.
- The profile's `cordis.patch.yml` mounts a new plugin with an `insert` wrapper:
  ```yaml
  - insert:
      - id: mcp-tor
        name: '@deepseek-ai/dsh-mcp-client'
        config:
          serverName: tor
          transport: stdio
          command: firefox-mcp-marionette
          args: []
          env:
            FX_MARIONETTE_PORT: '2828'
  ```
  A bare top-level entry is read as an override and fails with `entry "<id>" not found`.
- Verify with `dsh <profile> --dump-config | grep -A... <id>` and a bounded boot
  (`timeout 30 dsh <profile> web --no-open`): look for the MCP server's `ready` line and
  `tools/list ok`. A model turn still needs credentials; plugin registration is what you can prove
  without them. A stdio MCP server can also be exercised directly, with no model: spawn it and send
  newline-delimited JSON-RPC (`initialize`, `notifications/initialized`, `tools/list`, `tools/call`)
  from a stdlib Python client, matching responses by `id` with `select`.

## Persisting harness config and exposing its web UI

- The harness's own config directory is often OUTSIDE the workspace's mounted dirs (e.g. a tool
  defaults to `~/.dsh` while only `~/.config` and `~/projects` are hostPath mounts). Point its
  config env var (`DSH_HOME` or equivalent) at the persisted config mount and chown that tree to
  the desktop user. Otherwise UI writes silently fail — a modal that says an acknowledgment
  "cannot be saved" is a permissions symptom, not an app bug. Files copied in with `kubectl cp`
  land root-owned; chown the whole tree after any copy.
- Set `PATH` in the Deployment to the persisted runtime bins so the MCP binary and CLI resolve
  after a pod recreate; register the browser launcher in XFCE's persisted `~/.config/autostart/`
  so both the browser and any server come back with the desktop session.
- To expose the harness Web UI through a NodePort/edge: wildcard binds are rejected, so bind to
  the pod IP (`--host "$(hostname -i)"`), pass `--trusted-host` for EVERY authority the owner
  will use (DNS name, LAN IP:port, VPN IP:port) and `--public-url` for the advertised HTTPS root.
  An `HTTP 403` on `/api/*` is the origin fence, not a network fault.
- A Web UI auth token printed at startup may be per-start rather than stored in the profile.
  Tee the process output into a persisted log and hand the owner that path; re-read the current
  token URL after every restart. Verify the handoff as `401` without token → `303` with token →
  `200` with a cookie jar (`curl -c/-b -L`); a bare `curl -L` drops the auth cookie and reports a
  false 401.
- When the harness needs a tool credential, keep it in a `0600` env file under the persisted
  config mount and source that file from the launcher script. Do not bake the key into an image or
  export it to every desktop process, and verify one authenticated call from inside the pod after
  installing it.

## Pitfalls

- A root-owned Tor data directory makes the bundled Tor exit at once and Tor Launcher shows
  "Tor process has stopped working" with `proxyConnectFailure`. Chown
  `<install>/Browser/TorBrowser/Data/Tor` to the desktop user before launch, then assert a live
  `.../Tor/tor` process.
- Do not add proxychains for Tor in a pod whose guard already redirects public TCP into
  redsocks/SOCKS5: the redirect covers Tor's guard connections and Tor is TCP-only, so the UDP
  drop does not affect it. Confirm with the Tor checking endpoint's `IsTor` result.
- `FX_MCP_AUTO_LAUNCH` only auto-launches a NEW instance when nothing is listening; it does not
  auto-attach to a detected browser. Do not present an unattended agent as able to attach silently.
- Everything under `/opt` or a non-mounted home is overlay-only and disappears on pod recreate.
  Put profiles/state under mounted directories or bake the install into the image, and state which
  one you did.
