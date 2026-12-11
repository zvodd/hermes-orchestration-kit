# Headless OAuth for a containerised desktop-first CLI

For tools that assume a desktop: they launch a browser for OAuth, and they expect
the provider to redirect to `http://localhost:<port>` on the machine the browser
runs on. In a pod both halves are wrong — there is no browser, and `localhost`
is the user's laptop, not the container. Neither is a blocker; handle the two
halves separately.

## Half 1 — the browser opener: faux `xdg-open`

Most Go/Python tools resolve the opener as `xdg-open` (then `x-www-browser`,
`firefox`, `chromium`, `google-chrome`). Slim runtime bases (`debian:bookworm`,
`alpine`) ship **none** of them, so the call fails with a lookup error and the
URL is easy to lose.

Ship this instead — `templates/xdg-open-faux.sh` in this skill, baked at
`/usr/local/bin/xdg-open` (which precedes `/usr/bin` on PATH):

```sh
#!/bin/sh
url=""
for arg in "$@"; do case "$arg" in http://*|https://*) url="$arg" ;; esac; done
printf '%s [xdg-open-faux] OPEN THIS URL IN YOUR BROWSER:\n    %s\n' \
  "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "${url:-no-url}"
printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "${url:-no-url}" \
  >>/app/logs/xdg-open.log 2>/dev/null || true
exit 0
```

Rules that matter:

- **Exit 0.** Callers treat a non-zero opener as an error and may abort the flow;
  the launch is deliberately "successful" so the app carries on to waiting for
  the callback.
- **Print to stdout** — that is the container log — *and* append to a persistent
  log dir if the app has one (survives pod restarts, greppable later).
- **Bake it into the image**, not a ConfigMap `subPath` mount: the mount route
  works but hides `/usr/local/bin` and does not survive someone running the
  image with plain `docker run`. A derived image is ~15 s of kaniko.
- **Do not rely on a `--no-browser` flag alone.** Flags like that cover the CLI
  login subcommand only; management-API and TUI paths call the opener directly.

Caveat when proving it: an `xdg-open` run via `kubectl exec` writes to the exec
stream, **not** to `kubectl logs` — a child of PID 1 inherits the container's
stdout and does reach the log. Verify with (a) `kubectl exec … -- command -v
xdg-open` pointing at the shim, (b) the append-only log file actually gaining the
URL when the app's own login path runs inside the pod.

## Half 2 — the redirect: paste it back

`redirect_uri` is `http://localhost:<port>/...`, which the user's browser cannot
reach. Do **not** try to bridge that with port-forwards. Two flows cover it:

1. **Management-API paste-back** (works on any host, any provider).
2. **Device-code flow** where the provider offers one (`flow: device` + a
   `user_code`): the server polls, the user just types the code. No paste.

Paste-back procedure, generalised to any app that exposes an auth-url + callback
endpoint:

1. `GET /<mgmt>/<provider>-auth-url` → returns `{state, url}` **immediately** (the
   token exchange runs in a goroutine that watches for a callback file).
2. Give the user the URL. They log in; the browser lands on
   "can't reach this site" for `localhost` — expected, say so up front.
3. They copy the whole address-bar URL (it carries `code` + `state`).
4. `POST /<mgmt>/oauth-callback` with
   `{"provider":"<p>","redirect_url":"<pasted>"}` — the server writes the
   pending callback file, the goroutine exchanges the code and saves the
   credential.
5. Poll the app's credential list (e.g. `/auth-files`) until the file appears;
   never report success off the POST alone.

Wrap steps 1-5 in a `scripts/login.sh <provider>` in the project so the user runs
one command per account instead of hand-rolling curl.

Provider-name trap: the endpoint prefix and the registered session name are not
always the product name — CLIProxyAPI's `claude` login is `anthropic-auth-url` /
`provider: "anthropic"`. Read the routes before scripting the mapping.

## CLIProxyAPI specifics (the app this was worked out on)

- Upstream `router-for-me/CLIProxyAPI`, published image `eceasy/cli-proxy-api`
  (check the Docker Hub tag list for the current version); listens on **8317**
  for both the proxy API and the management API. Protocols: `/v1`
  (OpenAI/Responses), `/v1beta` (Gemini), root (Claude-native).
- Config: v8 layout, `config-version: 8`. Minimum that matters — `server.port`,
  `management.{allow-remote,secret-key}`, `access.api-keys`,
  `oauth.auth-dir`, `observability.logs`. No env-var expansion in the YAML, so
  the keys must be rendered into the file.
- Behind a reverse proxy or a host-header edge, `management.allow-remote: true`
  is REQUIRED — management requests arrive from the dispatcher's pod IP, and the
  default `false` only accepts localhost. Empty `secret-key` disables the whole
  management API (404 on the routes) rather than leaving it open.
- Auth-url endpoints: `anthropic-`, `codex-`, `antigravity-`, `kimi-`,
  `kimi-ai-`, `xai-`, `devin-`, `meta-` prefixed, all under `/v0/management/`.
  xAI is device flow. For remote Codex, prefer the built-in CLI device flow from the live proxy pod: `kubectl -n default exec deploy/cliproxyapi -c cliproxyapi -- ./CLIProxyAPI --config /CLIProxyAPI/config/config.yaml --codex-device-login --no-browser`. This starts with the persisted auth directory and no callback. Confirm by checking the authenticated management auth list after the owner approves. Do not assume the management API supports device flow: on v8.0.78, `/v8/management/oauth/auth-url?provider=codex&flow=device` ignores the flag and still returns a browser callback URL instead of a user code.
- Claude has no device-code login flag in this build. In the management panel use **OAuth Login → Claude Code**, sign in, then copy the failed localhost address into **Callback URL → Submit Callback** in the same panel. Paste the original URL unchanged into the panel, not into the address bar with the hostname rewritten: the management submit matches a pending login by state and provider, whereas the public `/callback` is not that form. If the URL was shared or the login expired, discard it and start a fresh login from the same panel. Never ask for the callback in chat. Verify the Claude entry in Auth Files.
- Its own redirect for the CLI login subcommands is the provider port
  (1455 Codex, 54545 Claude, …) because those flows bind a listener; the
  management auth-url path rewrites Codex/Anthropic callbacks onto the server
  port. Either way the user's browser still resolves `localhost` to itself, so
  paste-back is the portable route.
- The control panel (`/management.html`) is downloaded from GitHub on first hit
  and cached next to the config file — so the config dir must be writable, and
  the node needs egress on that first request.
