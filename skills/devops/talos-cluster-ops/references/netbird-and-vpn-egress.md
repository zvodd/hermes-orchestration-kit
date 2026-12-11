# Netbird overlay and VPN egress (Gluetun) on the node

Depth for the two network stacks that decide remote access and egress. Load when
diagnosing peer/remote-access trouble or when a workload needs its traffic forced
through a VPN.

## Netbird client on the node

The client is a **hostNetwork** Deployment in namespace `netbird`
(`netbirdio/netbird`, privileged, args `up --setup-key ... --hostname <name>`),
state on hostPath `/var/lib/netbird` (so the peer identity survives restarts),
kernel WireGuard. Because it is hostNetwork, `wt0` lives in the host netns and
NodePorts answer on the netbird IP — verified `curl http://100.121.29.183:30800/...`
→ 200 from a hostNetwork debug pod. The node registers **only** its netbird address
as `InternalIP`, so anything that reads the node's address from the API gets
100.121.29.183, not 192.168.0.112 (that is why service-facing apps take an explicit
LAN-address env such as `NODE_LAN_IP`).

Diagnosing "the netbird IP doesn't work":

1. `kubectl -n netbird exec deploy/netbird-client -- netbird status` — check
   Management/Signal/Relays, FQDN, NetBird IP, `Peers count: N/M Connected`.
2. `netbird status --json` returns `peers.details` as a **list** (not a dict) with
   `status`, `connectionType`, `lastWireguardHandshake` per peer — the fast way to
   see which peers are actually alive.
3. Prove the node side independently: hostNetwork pod, `ip -brief addr` (wt0),
   then `curl` the NodePort on the netbird IP. `iptables -S INPUT` should contain
   `-A INPUT -i wt0 -j ACCEPT`.
4. Ping every peer from a hostNetwork pod. `status: Connecting` plus a zero
   `lastWireguardHandshake` plus 100% loss means that peer's client is offline —
   a client-side problem, not the node. Peers that work show P2P (~5 ms) or
   relayed (~200 ms) latency.

`netbird ping <peer>` does **not** accept `--count`/`--timeout` in 0.80 — ping the
peer IP from a hostNetwork pod instead. A client that exits (255) is restarted by
the Deployment in ~90 s; peers re-handshake by themselves.

**MagicDNS is not public DNS.** `<peer>.overlay.example.net` is NXDOMAIN on the public
internet; only a client using netbird's resolver can resolve it, so a device with a
public private-DNS setting (Android "Private DNS") fails the name while the tunnel
is perfectly healthy. Always separate "no route" from "no DNS" by testing the raw
100.x IP.

## VPN sidecar (Gluetun) — the working recipe

The node HAS `/dev/net/tun` (`talosctl ls /dev/net`) and the kernelspace WireGuard
module, so `qmcgaw/gluetun` runs fine as a Kubernetes sidecar. Sharing the pod
netns makes the VPN *mandatory* (kill switch), unlike proxy env vars.

- Pod spec: gluetun container with `privileged: true`, **`runAsUser: 0`** (a
  pod-level `runAsUser: 10001` reaches it too and iptables dies with "Permission
  denied (you must be root)"), hostPath `/dev/net/tun` as `type: CharDevice`,
  `imagePullPolicy: IfNotPresent`, `strategy: Recreate`, and a `postStart` running
  `(ip rule del table 51820; ip -6 rule del table 51820) || true` (gluetun docs).
- Ports: the control server defaults to `:8000` and collides with the app in the
  shared netns — move it with `HTTP_CONTROL_SERVER_ADDRESS`; do **not** pick
  `:9999`, gluetun's internal healthcheck already binds `127.0.0.1:9999` and you
  get `EADDRINUSE` + a crash loop. `:9998` works.
- Probes: control-server routes are auth-required in current builds. Mount a
  ConfigMap at `/gluetun/auth/config.toml` with one `auth = "none"` role listing
  **every route the probe touches**, and keep liveness as a tcpSocket on the control
  port. **Do not probe with httpGet on either obvious route — both lie.**
  `/v1/vpn/status` answers `{"status":"running"}` whenever the tunnel *goroutine* is
  alive, with `tun0` absent and every packet dropped; `/v1/publicip/ip` answers
  **200** with `{"public_ip":""}`. A status-code probe therefore reports Ready
  precisely while the kill switch blocks everything — the worst failure a gateway
  can have. Assert the BODY in an exec probe:
  `wget -qO- http://127.0.0.1:9998/v1/publicip/ip | grep -q '"public_ip":"[0-9]'`,
  then confirm the pod is NotReady and the Service has empty endpoints while the
  tunnel is down before trusting it.
- Keep inbound working: `FIREWALL_INPUT_PORTS=<app port>` (gluetun's docs call
  this out for Kubernetes sidecars). Keep local paths direct with
  `FIREWALL_OUTBOUND_SUBNETS=192.168.0.0/24,10.244.0.0/16,10.96.0.0/12`.
- DNS: set `dnsPolicy: None` + `nameservers: [127.0.0.1]` so lookups use gluetun's
  resolver and cannot leak via kube-dns, and add
  `DNS_REBINDING_PROTECTION_EXEMPT_HOSTNAMES=*.example.com` — otherwise any local
  name resolving to a private IP silently fails to resolve.
- Other workloads can borrow the tunnel via a ClusterIP Service on gluetun's
  `8888` (HTTP) and its built-in SOCKS5. Both are **environment-only switches** —
  `SOCKS5_ENABLED=on` and `SOCKS5_LISTENING_ADDRESS=:8388`; there is no config file
  to patch. Verified from another pod: direct exit IP is the node's own, proxied
  exit IP is the VPN's.
- Verify by *comparing identities*: exit IP inside the pod must differ from the
  node's own public IP, and a pod outside the VPN must show the node's IP.

## Egress gateway — the shape that composes with a capability-scoped lockdown

A tunnel sidecar and a lockdown sidecar **cannot both own one pod's netns**: Gluetun
programs routing and the firewall wholesale, so a separate `guard`'s nftables rules
are overwritten moments later. The conflict is *netns ownership*, not privileged
versus unprivileged — and it disappears entirely if the tunnel lives in its **own
pod**. Offer a gateway instead of a sidecar whenever the workload also needs scoped
network access.

```
workspace pod (unprivileged, NET_ADMIN only)      gateway pod (the only privileged one)
  agent ── any TCP ──┐                              gluetun (WireGuard/OpenVPN)
                     ▼                              ├── SOCKS5   :8388
  guard: DROP all; REDIRECT 80/443 ─── SOCKS5 ───▶  ├── HTTP     :8888
         → redsocks                                └── kill switch: tun down = dead
```

- **Configure the gateway entirely by environment** — there is no config file to
  patch, so a new exit identity is a few env values plus a rollout, not an image
  build. The proxy listeners: `SOCKS5_ENABLED=on` + `SOCKS5_LISTENING_ADDRESS=:8388`
  (default `:1080`) and `HTTPPROXY=on` + `HTTPPROXY_LISTENING_ADDRESS=:8888`.
  **`HTTPPROXY` is not `HTTP_PROXY`** — the underscore form is silently ignored and
  nothing ever binds on 8888, with no error line to tell you.
- **A provider `.conf` needs `VPN_SERVICE_PROVIDER=custom`, not the provider's own
  name.** Selecting `airvpn` makes Gluetun choose the server from its own list and
  then reject the config's port outright —
  `endpoint port is not allowed: … 51820 must be one of 1637 or 47107` — a crash
  loop whose message points at the port, not at the mode. With
  `VPN_SERVICE_PROVIDER=custom` + `VPN_TYPE=wireguard` the endpoint, keys and
  preshared key from the config are reproduced exactly. Use the modern
  `WIREGUARD_ENDPOINT_IP` / `WIREGUARD_ENDPOINT_PORT`; `VPN_ENDPOINT_IP/PORT` still
  works but logs deprecation warnings and is ambiguous between the two VPN types.
- **A SOCKS5 has to be self-hosted, and the limit is per-account.** AirVPN offers
  **no SOCKS5 proxy** (requested on their forums for years and refused); Gluetun's
  built-in SOCKS5 in front of the tunnel is what provides one. AirVPN allows
  **5 concurrent connections per account, each to a different server, one key per
  device**, purchasable in multiples of 5. So one gateway = one exit identity: N
  gateways serving many workspaces reuse N slots, where a tunnel-per-pod spends one
  per workspace and caps you at five.
- **Force traffic with `REDIRECT` + `redsocks`, never proxychains.** proxychains is
  `LD_PRELOAD`: static and Go binaries, UDP and DNS all bypass it, and the real IP
  leaks the first time any of those happens. iptables `REDIRECT` to a local redsocks
  (which speaks SOCKS5 to the gateway) sits *below* the application. Also `DROP`
  **UDP/443** so QUIC clients fall back to TCP-over-SOCKS instead of tunnelling around
  the design, and resolve DNS at the gateway rather than via kube-dns. Set
  `HTTPS_PROXY`/`ALL_PROXY` as well, but as a courtesy to well-behaved tools — never as
  the control.
- **Prove it by identity, both directions:** `curl ifconfig.me` from the workload must
  return the VPN's exit IP, and killing the tunnel must kill egress outright (that is
  the kill switch working) rather than falling back to the node's own route.

## Brokered egress for workspace containers (same principle, other direction)

A workspace's agent container needs to fetch code and exchange files, but giving *it*
the credential and the LAN reach is what turns a prompt injection into a lateral move.
Push the network work into sidecars and hand results over on **loopback**; the agent
container then needs no LAN egress and holds no secret at all.

- **git** — a gateway sidecar owns a repo-scoped token and serves a **local bare mirror**
  on `127.0.0.1:9418`. Clone/fetch/push hit the mirror with no forge contact and no
  token in the workspace; the sidecar pushes `refs/heads/agent/*` only and refuses
  `main`, tags and force-updates. Wired this way a workspace cannot damage the default
  branch even if the agent goes feral, and the credential-scope audit stops mattering.
- **files** — `rclone smb:` is a **userland** SMB client, so the sidecar needs neither
  `privileged` nor `/dev/fuse` (the unprivileged device-cgroup block is irrelevant to
  it). It syncs a share into a volume both containers mount, and the workspace sees an
  ordinary folder: usable in the file manager, in browser upload/download, and with
  `cp`. Use two-way `bisync --conflict-resolve newer` — a "mirror" direction makes one
  end read-only and defeats the point of a drop box. A live POSIX mount would need a
  privileged sidecar plus `mountPropagation: Bidirectional`; not worth it for artifacts.
- **Keeping the address list honest:** write every internal allow rule as `host:port`.
  The NAS carries its shares (`:445`) on the same host as its admin UI (`:80`/`:443`)
  and SSH (`:22`), so a subnet rule hands a compromised agent the NAS in exchange for a
  file share.

## Two instances of one app, two egress paths (pattern)

Running the same app twice with different egress is the cheapest way to give the
user a "safe" and an "open" instance: identical image, separate Deployment,
separate Secret, separate hostPath state directory, different NodePort — one with
the gluetun sidecar, one plain. Verify the difference with the exit IP from inside
each pod rather than trusting the manifest.
