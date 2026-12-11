# DSH web UI in the `workspace-dsh-tor` workspace (ns `desktop-pod`)

`dsh web` runs inside the workspace pod as the `cua` user, bound to the pod IP:

```
node /home/cua/.config/dsh-tor/node/bin/dsh web --no-open --host 10.244.0.248 --port 3080 \
  --public-url https://dsh-tor-web.example.com/ --trusted-host dsh-tor-web.example.com \
  --trusted-host dsh-tor-web.example.com:443 --trusted-host dsh-tor.example.com \
  --trusted-host 192.168.0.112:31086 --trusted-host 192.168.0.112:31087 \
  --trusted-host 100.121.29.183:31086 --trusted-host 100.121.29.183:31087
```

Started by `/home/cua/.config/dsh-tor/start-webui.sh` (hostPath-persisted), which tees stdout to
`/home/cua/.config/dsh-tor/webui.log`.

## The token is per-start, and it is not the Secret

`dsh web` mints a **new root token on every process start** and prints the only URL that carries
it. The Secret `workspace-dsh-tor-token` is the **CUA** token (mounted `/run/secret/token`, used by
`cua-spacesd`/deskview) — appending it to the web-UI URL returns 401. Get the live URL from the
last line the process printed (restarts append, so `tail -1` wins):

```
kubectl -n desktop-pod exec deploy/workspace-dsh-tor -c workspace -- \
  grep -a 'dsh web: https' /home/cua/.config/dsh-tor/webui.log | tail -1
```

Confirm the running process is the one that printed it (`ps -o lstart -p <pid>`) — an older line
in the log is a dead token, and a `dsh web` restart invalidates the old one silently.

## Auth model (read from `dsh-client-connection/src/browser-auth.ts`)

- A valid root `?token=` mints the cookie and 303-redirects to the directory-relative clean `./`;
  a valid cookie serves the index; anything else gets the minimal 401 page, whose body reads
  *"dsh web authentication required; reopen the URL printed by dsh web."*
- Cookie name is **derived from the authority**, not random: `dsh-auth-<base64url sha256(authority)>`
  where authority is the full **origin** for a TLS listener and the **host** for plain HTTP. So
  `dsh-tor-web.example.com` and `192.168.0.112:31087` are different cookie names.
- Cookie value is `v1|v2.<base64url payload>.<base64url HMAC>`, signed with the **persisted** secret
  (`client-connection/browser-session` in the DSH credential store), `Path=/`, `HttpOnly`,
  `SameSite=Strict`, 30-day `Max-Age`. A cookie signed by an old secret fails decode — but a good
  `?token=` still mints a fresh one, so a stale cookie does **not** lock a browser out.
- Every `/api/*` request must also pass the `--trusted-host` origin fence: an `HTTP 403 transport
  failure` on `/api/*` means the Origin is not trusted, not a network fault.

## Verify it like a client, not like curl

One-shot `curl -L '$URL'` re-requests the redirect target **without** the cookie (no jar) and
reports 401 — indistinguishable from a wrong token — and the `Set-Cookie` header is masked in tool
output anyway. Use a jar and check the body:

```sh
J=$(mktemp); curl -s -L -c $J -b $J -o /tmp/p.html -w '%{http_code}\n' "$URL"
wc -c /tmp/p.html; grep -o '<title>[^<]*' /tmp/p.html    # 200 + 41184 bytes + <title>DeepSeek Harness
```

Expect `200`, ~41 KB, `<title>🚴 DeepSeek Harness</title>`, and a body of *"Into the Unknown /
Choose workspace"*. `?token=` and `?token=` percent-encoded (`_` → `%5F`) are both accepted.
`dsh-tor.example.com` dispatches to the Service's **first** port (3211, cua-spacesd) and answers
`400` — that is not a broken web UI.
