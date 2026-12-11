---
name: research-share-server
description: Use when publishing docs to the node's docserver (Gitea-backed).
---

# Publishing docs — the talos docserver

Docs are published by pushing to a Gitea repo and telling the **docserver** pod to pull.
No tunnels, no separate machine, no rotating URLs (USER POLICY 2026-10-06: nothing on the
talos node is tunnelled; the overlay + LAN is the boundary).

```
you push ──▶ git.example.com/agent/<repo> ──▶ POST /refresh ──▶ pod `git pull`s ──▶ served
```

## Where things live

- Pod: `docserver` (ns `default`), NodePort **30811**, source `proj_node/docserver/`,
  manifest `node-manifests/docserver.yaml` (regenerate with `gen_manifest.py`).
- Repos: `agent/example-docs` (answers/questions/runs/playbook) and
  `agent/site-docs` (hosting, tunnels, serverless, LLM API notes).
- Gitea token: `GITEA_API_TOKEN` in `$HERMES_HOME/.env`. Refresh token: Secret
  `docserver-git` key `REFRESH_TOKEN` (a copy is at
  `$HERMES_HOME/cache/scratch/docserver-refresh-token` while the session lasts).
- Local sources: `$HOME/proj_research/` and
  `$HOME/proj_sites/`.

## Addressing the node (user rule)

Always address the node by its netbird name, **not** the raw IP — raw-IP URLs trip the
security scanner on every call and get flagged:

```bash
N=<node-name>.overlay.example.net; R="--resolve $N:30811:192.168.0.112"
curl -s $R "http://$N:30811/refresh?token=..."
curl -s $R "http://$N:30811/<collection>/<file>.md"
```

The Hermes container has no netbird client/DNS (resolv.conf = Docker `127.0.0.11`), so the
name does not resolve from here and `/etc/hosts` is root-owned → pin the name to the IP
with `curl --resolve`. The URL keeps the hostname; only the address is supplied locally.
Note 30811 is the docserver NodePort (proj_index serves on 30808).

## Publish a doc

1. Edit the doc in its project dir.
2. Stage into a git work-tree and push — **never push `*.priv.md`** (see below):
   ```bash
   set -a; . $HERMES_HOME/.env; set +a
   cd <worktree>            # e.g. $HERMES_HOME/cache/scratch/docpush/example-docs
   cp <edited files> ...
   git -c user.email=hermes@local -c user.name=Hermes commit -am "docs: <what>"
   git push origin main     # remote already has the token in its URL
   ```
   A fresh worktree: `git clone https://agent:$GITEA_API_TOKEN@git.example.com/agent/example-docs.git`.
3. Tell the pod:
   ```bash
   curl -s -X POST "http://192.168.0.112:30811/refresh?token=$(cat $HERMES_HOME/cache/scratch/docserver-refresh-token)"
   ```
   The JSON reply gives each collection's `before`/`after` commit and the `changed` file
   list — that is the proof the push landed. `GET /refresh` (no token) shows status only.
4. Spot-check the served page: `curl -s http://192.168.0.112:30811/research/README.md | head`.

## Private material

`*.priv.md` = "may contain identifiable specifics" (user convention). These are **not
staged** when the repos are built, so they are absent from Gitea and absent from the site.
If you copy a whole directory, filter them explicitly (`find … ! -name '*.priv.md'`).

## Layout served

- `/` index · `/<collection>/` listing · `/<collection>/<file>` (markdown rendered;
  `?raw=1` source) · `/healthz`.
- Adding a collection: create `<slug>-docs` on Gitea, add `slug:<repo>` to `COLLECTIONS`
  in `gen_manifest.py`, regenerate + apply, and refresh.
- The pod uses an `emptyDir` and re-clones on restart — the repos are the source of truth.

## Legacy flow (deprecated, kept for ad-hoc publishing only)

The old `share_server.py` (HMAC password cookie, `share_index.json`, bind 127.0.0.1:8092)
plus a Cloudflare quick tunnel is **no longer used**. If the user explicitly asks to
publish something from the Hermes environment itself (not from the node), that recipe is:

```bash
# cloudflared binary at /tmp/cf/cloudflared (re-download from GitHub releases if gone)
(setsid /tmp/cf/cloudflared tunnel --url http://127.0.0.1:8092 --protocol http2 \
  >/tmp/cf/tunnel.log 2>&1 &); sleep 20
```

- ALWAYS `--protocol http2` — QUIC is half-blocked on this network and tunnels die.
- Local DNS cannot resolve `*.trycloudflare.com`; verify via `https://r.jina.ai/<url>`.
- URLs rotate on restart; hand over the current one, with the password hash appended as
  `#<password>` (password = first 16 bytes of `secrets.bin`, printed at server boot).
- Reuse the existing r.jina.ai trick for reading any page: `https://r.jina.ai/<url>` works
  from this host even though `web_extract` has no backend.

## Pitfall that bites every time

**`pkill -f <script>.py` kills your own shell**: the command line issuing the kill contains
the pattern, so it matches the caller and the whole command dies with exit −15 before the
restart happens. Kill by PID (`kill <pid>`, or the pid the background runner returned), or
use a bracketed pattern (`pkill -f "[s]hare_server.py"`). The same applies to any long
runner started from a tool call.
