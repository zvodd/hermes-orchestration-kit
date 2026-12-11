---
name: expose-local-service
description: "Use when sharing a local page or service via a public URL."
version: 1.0.0
author: Hermes Agent
license: MIT
platforms: [linux, macos]
metadata:
  hermes:
    tags: [tunnel, cloudflared, reverse-proxy, caddy, networking, dev-server, preview]
    related_skills: [research-share-server, gleam-lustre-project]
---

# Exposing a local dev server

Giving the user a URL to something you are serving on this box. Covers the
public-tunnel path and the "wire it into the proxy we already have" path.

**If the thing should outlive the session, stage it on the node instead of tunnelling it.**
A Deployment + Service there gets a name through the front door (a new service is reachable
at `<name>.<zone>` with no proxy edit — see `talos-cluster-ops` → `references/front-door.md`),
survives your shell, and is rebuildable from the manifests repo. A tunnel is for a page you
will tear down; the node is for the app the owner will keep opening.

## When to Use

- The user asks for a link, URL, or tunnel to a locally running service.
- You need to show a running app to a user on another machine.
- You are asked to put a service behind an existing reverse proxy.
- You need a short-lived link for a test page, a one-time auth form, or a review page, then tear it down (see section 6).

If a tunnel binary is already on the box (for example under another project's `toolchain/`), still follow this skill. Reusing the binary does not skip the rules below.

## 0. Prefer a static deliverable

The owner's default for anything he will review is **plain static files** — no bespoke
server. A generated `dist/` served by `python3 -m http.server` has no runtime logic, no
API to write, and no server failure mode to debug. If a viewer can read a static manifest
and load its assets by relative URL, do not write a server for it.

Making a dynamic viewer static is usually **one `fetch()` line**: a build step copies the
assets into `dist/` and writes the index the app would have fetched at runtime as a static
JSON file (`dist/models.json`) carrying relative URLs; the app fetches that file instead.
Keep the generator in the project so `dist/` is reproducible, and treat `dist/` itself as
derived (gitignored) — one command rebuilds it.

If server logic is genuinely unavoidable, say what the static route cannot do and get the
owner's call before writing it.

**Hand the owner something he can upload himself.** A zip of the built directory plus the
one-line rebuild command turns "host it somewhere" into a drag-and-drop he controls, and it
removes the box (and its tunnel) from the critical path. Regenerate the zip on every build —
a stale one is worse than none, because he will upload it believing it is current.

**Keep the viewer in the SAME project as the data it renders.** A second repository that
holds only the UI splits the artifact from its source: two publishes to keep in sync, two
places to look when a link goes dark, and a reader who has to guess which half is current.
The owner reads a split like that as "you put them in separate projects", and he is right to.

## 0b. Give a served app a cache policy before calling it done

A hand-rolled server that sets `Cache-Control: no-store` on every response works but
re-downloads fonts and scripts on every view. Set it by class: HTML `no-cache,
must-revalidate`; JS/CSS `public, max-age=3600, must-revalidate`; fonts/images `public,
max-age=86400, immutable`; API responses `no-store`. Attach a content-hash ETag to static
files and any generated JSON, and answer `304` to `If-None-Match` — that is what makes a
background catalogue refresh cheap. Probe the headers on the public URL, not just the local
server.

## 1. Pick the path, and check reachability before promising anything

| Need | Path | Who needs privileged access |
|---|---|---|
| LAN glance only | bind all interfaces, hand over `http://<host-ip>:<port>` | nobody |
| Public URL right now | Cloudflare quick tunnel | nobody |
| Stable hostname, no inbound ports | named Cloudflare tunnel | the USER, once, by clicking a login link |
| Ride the existing reverse proxy | user pastes a block | the USER (their config) |
| User has a k8s cluster on a wildcard relay | deploy a Service named `<label>` — no user action | nobody |

```sh
hostname -I        # also: awk '{printf "%s gw=%s\n", $1, $3}' /proc/net/route
```

If your only address is a bridge address (`172.16-31.x`, `10.x`), a client on the
LAN **cannot** reach you. Either tunnel, or have the proxy run on the *same host*
(which usually can reach the bridge). Never tell the user to browse to a bridge
IP from another machine — that is a wasted round trip.

**Never hand the owner a `localhost` URL for a process running inside your own
container.** His browser runs on a different host, so `localhost:8765` resolves to *his*
machine, not yours — a server you can curl is still undelivered. Pick an address he can
actually reach before reporting a link: the cluster wildcard edge (§3a), a tunnel (§2), or
a proven LAN address. Put the public URL in the project README and repeat it in every
status message that touches the service.

## 2. Cloudflare quick tunnel (no account, no inbound ports)

```sh
curl -sSL -o cloudflared https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64
chmod +x cloudflared && ./cloudflared --version
```

Run it as a tracked background process — not `nohup`/`setsid`, the harness must
own it — and send output to a logfile so you can read the URL programmatically:

```sh
./cloudflared tunnel --url http://localhost:8080 --no-autoupdate --logfile /tmp/cloudflared.log
```

```sh
grep -o 'https://[a-z0-9-]*\.trycloudflare\.com' /tmp/cloudflared.log | head -1
```

Scrape the log, not the terminal output; give it ~8s after start. The precheck
block in the same log shows whether UDP/QUIC and TCP both pass. Default transport
is QUIC; if the tunnel registers and then dies, or the precheck reports UDP
failing, re-run with `--protocol http2` (TCP/HTTP2 over 443 — works on networks
that half-block QUIC).

**Verify through the public URL, not just localhost.** Local curl proves the
tunnel is up; it does not prove the app works through it. Check the content type
of the entry document *and every module/asset it loads* — a JS module served as
`application/octet-stream` gives a blank page with only a console error — then
load it in a real browser (`browser_exec`) and click through one interaction.

State the caveats plainly: quick-tunnel URLs are ephemeral (a new name on every
restart), unauthenticated, and rate-limited. Say so rather than letting the user
build on it.

Local DNS cannot resolve `*.trycloudflare.com` on some networks. If local curl
fails at DNS, verify through `browser_exec` or an external fetcher instead of
concluding the tunnel is broken.

For builds with a real module graph behind them — an ESM app plus a WASM engine —
see `references/verifying-web-builds.md`: the MIME map, the identity and
offline-vendored checks, and the headless-soak → real-browser verification
ladder.

## 3a. The cluster wildcard relay (check this FIRST when the user has a cluster)

If the user's infra already answers `*.their-domain` with a real certificate, exposing a
service is a **naming decision, not a proxy edit** — and you can do it end to end without
the user touching anything. Look for it before falling back to §3's paste-a-block handoff.

Mechanism to probe for: a wildcard DNS record points at a proxy host which forwards every
name to an in-cluster edge dispatcher; the dispatcher reads the **first label of the Host
header** and looks up a **Service with that name**. So on this cluster:

```sh
kubectl get deploy talos-edge -o jsonpath='{.spec.template.spec.containers[0].env}'   # EDGE_NS_ORDER
kubectl get cm talos-edge-src -o jsonpath='{.data.app\.py}' | grep -nE 'scheme|ports|setdefault'
```

Two details decide whether it works, and both are silent when wrong:

- **The Service must be NAMED the host label.** `vault.example.com` needs a Service called
  `vault` — a service called `vaultwarden` answers nothing. A `setdefault(name, …)` across
  namespaces means any namespace works, first one wins.
- **The PORT NAME selects the backend scheme.** A port named `http` is proxied as plaintext;
  `https` makes the dispatcher speak TLS (skip-verify), which is what a self-signed backend
  needs. Naming it wrong gives a plaintext request at a TLS listener.

```yaml
metadata: { name: vault }            # = the host label
ports:
  - { name: https, port: 80, targetPort: 80, nodePort: 31801 }
```

Then `https://vault.example.com/` serves immediately with the wildcard certificate. Verify with
`curl -sk -o /dev/null -w '%{http_code}' https://<label>.<domain>/`.

**A backend that refuses plaintext (or an HTTPS-only client) is why you might need TLS at
all** — reach for this path then, and keep the NodePort too for direct access.

## 3. When you cannot get access to the user's reverse proxy

Do not ask for credentials. Diagnose from outside, then hand the user the exact
change to make. Everything here is read-only probing of a host the user pointed
you at:

```sh
# which ports answer
for p in 80 443 2019; do timeout 3 bash -c "echo > /dev/tcp/<proxy-ip>/$p" \
  && echo "$p OPEN" || echo "$p closed"; done
# admin API open == programmable; closed == config-file only
curl -s -o /dev/null -w '%{http_code} -> %{redirect_url}\n' http://<proxy-ip>/
curl -sSk -I https://<proxy-ip>/          # -k on purpose: read the failure mode
```

Read the results:

- **`https://<bare-ip>/` fails TLS with an internal alert** — the proxy is
  configured for *named hosts* and has no certificate for the IP. Caddy/nginx
  issue certs for names, not addresses, so the user needs a hostname; a raw IP
  will never work on this path. Don't retry it.
- **Admin API (Caddy `:2019`) closed** — there is no programmatic reconfig route.
  Stop looking for one and move to the paste-a-block handoff.
- Look for a mounted config inside your own filesystem before assuming you
  cannot help (`find <share> -iname 'Caddyfile*'`); if the config lives on a
  dataset you can see, you can stage an edit and the user only reloads.

**Handoff: give them the block and a test, nothing else.** Have them confirm the
proxy can reach you first, from the proxy host:

```sh
curl -sI http://<your-ip>:<port>/ | head -1     # expect HTTP/1.1 200
```

If that 200s, the config change is one stanza and the proxy does the TLS:

```
app.example.com {
    reverse_proxy 172.16.14.2:8080
}
```

Plus a DNS record for that name pointing where their other services point. Do not
hand-roll certificates. If the test fails, the bridge is not routable from the
proxy host and this path is dead — go back to the tunnel, and say which of the
two failed and why rather than leaving the user guessing.

## 4. Preview for a build that is still being written

When an autonomous agent is building the app, the user wants the link the moment
anything is loadable, and the link must keep working as builds land. Pattern:
one supervisor loop that (a) re-detects the web root every ~30 s — build layouts
move as stages land (`web/build/dev/javascript`, `web/dist`, `web/public`, …),
preferring a directory that actually contains JS over one that only has
`index.html`; (b) restarts the static server only when the root changes; (c)
keeps one quick tunnel alive and writes the current URL to a file; (d) serves
the same link for every later build.

Until a build exists, serve a **placeholder page** so the link is never a
confusing 404 — and give it no `<script>` tag, so a readiness probe can tell a
placeholder apart from a real build.

**Announce once, silently thereafter.** (This governs the *automated announcer's*
repeated cron output — it must not nag on an unchanged URL. It does NOT apply to
your own chat status messages, which must keep carrying the live URL; see §6.)
A `cronjob_manage no_agent=true` job
(script-only; EMPTY stdout sends nothing) running every ~10 min is the right
shape: fetch the public URL, then require the page to be a REAL app before you
announce — HTTP 200 on the entry document alone is not "loadable":

- collect module references from **both** `<script src=...>` tags AND the
  relative import specifiers inside inline `<script type="module">` bodies
  (`from "..."`, `import("...")`). A Gleam/ESM build bootstraps with an inline
  module tag, so a `src=`-only probe reports "no scripts" on a perfectly
  loadable game and the ping the owner is waiting for never fires.
- fetch each reference and require 200 + a JS content-type (`.mjs`/`.js`).
- require an app marker the placeholder cannot have — e.g. `<canvas` — so a
  polite "build in progress" page is not announced as the finished thing.

On success print the link once and record it in an `announced-url.txt`; stay
silent while it matches, so a second tunnel URL re-announces and a healthy one
never nags. Send the link as soon as something loads, not at the end of the
build. **Verify the probe itself fires**: run it by hand against the live URL
and confirm it prints, rather than assuming the cron is working because no
error arrived — a silent probe and a broken probe look identical from the chat.

## 6. Short-lived share: show, use, dump

For a one-off page (a test result, a one-time form, a review link):

1. Serve it on an unused port bound to `127.0.0.1`. Give the page a random token in the URL if it accepts input.
2. Start the tunnel as a tracked background process, log to a file, and write `$!` to a pidfile.
3. Scrape the URL from the log, then verify it through the public URL (status plus content type, then a real page load).
4. Hand the user the link, and **repeat it in every later status message that
touches the service**. A URL that appears once, in the message that built the
thing, is useless in the follow-up messages the user actually reads — they should
never have to scroll back for it. Also write it to a file in the project (e.g.
`url.txt`) so it survives the chat. Write any secret-bearing link to a 600-mode
file and give its path, not its contents.
5. Stop: kill by pidfile, remove the link file, confirm the port is closed. A tunnel left running is a public endpoint.

## 5. Pitfalls

- **Match the bind to the proxy's network namespace.** In Docker bridge mode the app can listen on `0.0.0.0` inside the container while Docker publishes only to host loopback (`127.0.0.1:hostPort:containerPort`). Host-network Caddy can reach that mapping; a separate bridged Caddy cannot use its own loopback to reach it. The bind still exposes the app to peers able to reach the container IP. Test the published port from a second LAN device; Docker warns that releases before 28.0.0 have a same-L2 exception for loopback publishes.
- **Correct MIME types or a blank page.** `module` scripts are refused unless the
content type is a JS type; `.mjs` is not in Python's `mimetypes`, so
`python3 -m http.server` sends `application/octet-stream`. Use a server with an
 explicit map, or a bundler.
- **Decode the URL path before mapping it to a file, and give fonts real MIME types.**
`urlparse(self.path).path` keeps `%20` verbatim, so a filename containing spaces (e.g.
`Block Pro Condensed.otf`) 404s although the bytes are on disk — call `unquote()` in the
static handler. A hand-rolled MIME map must include `otf: font/otf` and `ttf: font/ttf`;
`@font-face` assets served as `application/octet-stream` are silently replaced by a system
fallback, so a layout that is otherwise correct reads as wrong. Probe each asset URL, not
just the entry document.
- **In nginx, a `types { … }` block REPLACES the whole MIME map — it does not merge.**
  Adding one line for `.wasm` therefore strips every other type, and a `default_type`
  nearby then catches the rest: `index.html` goes out as `application/octet-stream` and
  the browser **downloads** it instead of rendering. The symptom reads as a server bug.
  Declare extra types in a per-location block (`location ~ \.wasm$ { types { … } }`) and
  leave the inherited `mime.types` alone. Confirm per-file, not just the entry document:
  `for f in "" index.js index.wasm; do curl -sk -o /dev/null -w "$f %{content_type}\n" <url>/$f; done`
  — the entry doc being `text/html` says nothing about the assets it loads.
- **Two long-lived processes, not one.** The dev server and the tunnel are
separate; restarting the tunnel does not restart the app, and killing the app
leaves a tunnel serving 502s. Say which one you restarted. Track BOTH by writing
`$!` to a pidfile and testing with `kill -0` — never by `pgrep <pattern>`, which
happily matches a leftover process from another project, so the supervisor
decides "already running", skips starting its own, and exposes the wrong app.
- **`pkill -f <pattern>` kills the shell that runs it.** The pattern text is in
  your own command line, so pkill SIGTERMs itself mid-command (exit `-15`, the
  rest silently never runs). Use a bracket the literal cannot match —
  `pkill -f "prev[i]ew.sh"` — or kill by pidfile. The same trap on the read
  side: `pgrep -f "cloudflared tunnel"` matches your own command line, so a
  "tunnel is already running" check must be a pidfile test, not a pattern.
- **The bracket trick only defeats the pattern matching ITSELF — it does not stop
  your own command line matching.** Any literal occurrence of the pattern
  elsewhere in the same command (an `echo` label, a log line, a `grep` for the
  same text) still counts as a match, so a liveness count comes back inflated and
  a "is it still running?" guard silently misreads. The robust form is to put the
  probe in a SCRIPT FILE and run that: the calling command line then holds only
  the script's path. When a count looks plausible but wrong, check whether the
  number is self-inflicted before debugging the process it was measuring.
- **A dedicated port, and check WHO you are serving.** A leftover dev server on
the default port (8080) answers 200 with a *different* project's page, and your
fresh tunnel then publishes that instead of your work. Pick an unused port, and
verify identity through the URL by reading the page `<title>`/body, not just the
status code.
- **One supervisor, one tunnel.** Launching the supervisor twice gives you two
servers and two tunnels fighting for the same port; guard it with a pidfile
singleton check, and clean up the children before relaunching.
- **Inline `nohup`/`setsid` in a foreground command is rejected by the harness.**
Run supervisors with a tracked background process (`background=true`) so nothing
half-starts; only the supervisor itself should fork its children.
- **A long-lived server and its tunnel are harness background processes, and they are
reaped between turns unless launched with `persist_on_release=true`.** Launch BOTH with
it. Without it the service dies silently — no error, just a dead link — and a quick
tunnel that dies mints a **new hostname**, so the URL you recorded and put in the report
points at nothing. When a link the owner relied on goes dark, check the two processes
first; do not assume the data or the build is gone.
- **Never commit a vendored binary to git.** A 30-40 MB toolchain artefact
belongs in `.gitignore` with its checksum file committed alongside it, or cloned
repos carry the bloat forever. Use a whole-directory ignore (`toolchain/*` plus
`!toolchain/*.sha256`), not a list of file names — the next tool you download
has a different name. If one has already landed, `--amend` is NOT enough: the
blob survives in local history and in the forge's object store. See the
`git-forge-publishing` skill for the purge.
- **A quick tunnel is not a deployment.** If the user starts depending on the
URL, offer the named-tunnel path (one interactive login, then everything else is
scriptable) rather than re-issuing throwaway URLs.
