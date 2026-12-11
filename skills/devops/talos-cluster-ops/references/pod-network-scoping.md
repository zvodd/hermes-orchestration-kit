# Scoping a pod's network with nftables

For the case the cluster cannot express: a workload that should reach the internet but **not** the
LAN (router admin page, kube-apiserver, registry, sibling NodePorts, overlay peers, a NAS whose
shares live on the same host as its admin UI and SSH). On a flannel cluster there is no
NetworkPolicy enforcement, so the policy has to live in the pod's own network namespace.

## The ruleset shape

```nft
table inet guard {
    set allow_lan {
        type ipv4_addr . inet_service
        flags interval
        elements = { 192.168.0.38 . 443,      # forge / model gateway
                     192.168.0.37 . 445 }     # shares, NOT that host's :80/:443/:22
    }
    chain output {
        type filter hook output priority 0; policy drop;
        ct state established,related accept      # replies to inbound (you driving the UI)
        oifname "lo" accept                      # the pod's own sidecars on loopback
        ip daddr 10.96.0.10 udp dport 53 accept  # cluster DNS, one address
        ip daddr 10.96.0.10 tcp dport 53 accept
        ip daddr . tcp dport @allow_lan accept
        # "internet is allowed" without enumerating it: anything NOT private.
        ip daddr != { 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16,
                      100.64.0.0/10, 169.254.0.0/16 } accept
        counter drop
    }
}
```

The negation rule is the whole trick: it keeps the policy **not** an egress filter (arbitrary
egress may be explicitly out of scope) while every private destination falls through to `drop`.
Write allows as `host:port` pairs — a host that carries shares also carries its admin UI and SSH.

## Traps that each cost a cycle

- **`delete table` aborts the whole `nft -f` batch when the table does not exist yet**
  (`Error: No such file or directory; did you mean table 'guard' in family inet?`). Keep the
  policy file **pure policy** — no delete preamble — and drop any previous table in the wrapper:
  `nft delete table inet guard 2>/dev/null || true; nft -f /rules/ruleset.nft`. A file that
  carries its own sequencing is also the wrong shape to lift into another pod.
- **kube-dns must be allowed explicitly** (`10.96.0.10:53`, UDP *and* TCP) under a default-drop
  policy or nothing resolves — including the thing you are trying to test. Allow that one
  address, never `10.96.0.0/12`, or the pod reaches every Service in the cluster.
- **Only the guard container carries the capability.** Run it with `NET_ADMIN` (not
  `privileged`), `drop: ["ALL"]` plus `add: ["NET_ADMIN"]`, and give the agent container nothing.
  A non-privileged process cannot alter rules it cannot reach, which is what makes the sidecar a
  boundary rather than a convention.
- **`ct state established,related accept` is not optional** — without it, replies to connections
  the human opened (viewer, NodePort) are dropped and scoping egress locks you out of your own
  workload.
- **Emit a success line** (`echo GUARD-APPLIED`) after applying and have the harness wait for it;
  otherwise you are sleeping and hoping, and a ruleset that failed to parse looks identical to one
  that applied.

## Proving it

Probe from **inside the scoped container**, not from the guard, and assert both directions — the
blocks and the allows. A gate that only proves "blocked" passes when the ruleset drops everything,
which is a broken workload rather than a scoped one.

| target | expect |
|---|---|
| LAN router admin, kube-apiserver `:6443`, registry `:5000` | blocked |
| overlay peer `100.x`, a sibling workspace's NodePort | blocked |
| the share host's `:80` / `:22` (same host as `:445`) | blocked |
| cluster Service VIP range `10.96.0.1` | blocked |
| the forge/gateway `host:443`, the share `host:445` | allowed |
| a public IP `:443` | allowed |

Use `nc -z -w 3 <host> <port>` inside the container for a quiet boolean, and remember a failed
`kubectl exec` prints `command terminated with exit code 1` on the caller's stderr — redirect the
whole `kubectl exec` (not just the inner command) or the passing output is buried in noise.
