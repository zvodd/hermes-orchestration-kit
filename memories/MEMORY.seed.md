# MEMORY seed — environment and operating conventions

> Starter memory for a Hermes agent. `install.sh` copies this to
> `$HERMES_HOME/memories/MEMORY.md` ONLY if that file does not already exist.
> Memory is injected into every turn: keep entries short, declarative and
> high-signal. Anything procedural belongs in a skill instead.

Projects live in $HOME/proj_<name>/ — one directory per project. Never scatter
files in the home or HERMES_HOME top level.

The agent runs on its own server (a container on a storage/homelab host), not on the
operator's workstation; the operator reaches it through a client — the gateway dashboard, Hermes Desktop
in remote-gateway mode, a chat surface, or Kyllene (the open-source Hermes phone/desktop app)
pointing at that dashboard. A `localhost` URL is therefore never a deliverable: give a URL that
resolves from the operator's device.

The agent host has **no container runtime** (no docker socket) and no display. Containers
run on ONE node: a single-node Kubernetes cluster on **Talos Linux** (`<node>` at `<NODE_IP>`) — an immutable OS managed by `talosctl`, no SSH, no package manager — that is this
agent's execution plane — staging deployments for apps being built, and disposable
workspaces (CUA desktops or build pods) for delegated work.

Node conventions to fill in once per install (an agent guesses these wrong, expensively):

- kubeconfig and the manifests for everything on the node live in one private repo
  (`<forge>/node-manifests`); `kubectl apply` from it restores a deleted service.
- Images are built in-cluster and pushed to the node's registry (`<NODE_IP>:5000`), then
  pulled by tag/digest. Do not rebuild an image on the node without saying so.
- A Service named `foo` answers at `foo.<your-zone>` through ONE wildcard front door;
  there is no per-service proxy config. In-cluster, that Service is
  `foo.<namespace>.svc.cluster.local`.
- Only hostPath directories survive a pod delete; a container's home directory does not.
- The node is LAN/overlay-only: nothing on it is internet-exposed and a tunnel is not the
  deployment path. A URL handed to the operator must resolve on the operator's network.
- Pods cannot reach services bound on the agent host (different network, no return
  route): ship a short-lived token or file in, do not proxy an agent-host service out.

Path/env quirks to check once per box: `chown` may fail on the hermes home;
`uv` cache may need UV_CACHE_DIR if /tmp is not writable; set `core.filemode
false` if the filesystem does not preserve exec bits.

Reports rule: chat deliverables are compact SUMMARY MARKDOWN files, never raw
tool/HTML dumps. HTML session exports are archives (runs/), produced on demand.

Push rule: every publish round also pushes the repo. An unpushed deliverable is
not delivered — verify by reading the remote back, not by trusting `git status`.

Delegation rule: background runs get launched with notify, and the exit
notification is the check-in. Never sleep-poll a foreground command — it freezes
the chat. Cron is for runs that may outlive attention.

Model rule: never switch a model or provider silently, including on failure.
Ask, or state the fallback and why, before the run starts.

`pkill -f <pattern>` can match its own calling shell — kill by PID, or bracket
one character of the pattern (`[p]attern`).
