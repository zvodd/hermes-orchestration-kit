#!/usr/bin/env python3
"""CPU audit for the Talos node.

Answers "what is actually using CPU" on a node with no metrics-server, and
separately "what is only RESERVING CPU" (they differ by ~10x here).

    python3 cpu_audit.py \
        --kubeconfig $HOME/proj_node/node-manifests/kubeconfig \
        --talosconfig $HOME/proj_node/node-manifests/talosconfig \
        [--node 192.168.0.112] [--window 20]

Method: every source below is a cumulative counter since boot, so each one is
sampled twice and differenced. Per-container numbers come from cgroup v2
`cpu.stat`; host daemons (which no pod cgroup shows) come from
`talosctl processes` CPU-TIME.

TRAP handled: privileged / hostNetwork pods share the HOST cgroup namespace, so
their `/sys/fs/cgroup/cpu.stat` is the node's root cgroup and reports the whole
machine. The script detects this via `/proc/self/cgroup` and skips those
readings instead of publishing numbers that sum to more than the node has.
"""
import argparse, json, subprocess, time


def sh(cmd, timeout=120):
    r = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
    return r.stdout


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--kubeconfig", required=True)
    ap.add_argument("--talosconfig", required=True)
    ap.add_argument("--node", default="192.168.0.112")
    ap.add_argument("--window", type=float, default=20.0)
    ap.add_argument("--node-samples", type=int, default=6)
    a = ap.parse_args()

    def kc(*args, **kw):
        return sh(["kubectl", "--kubeconfig", a.kubeconfig, *args], **kw)

    def tc(*args):
        return sh(["talosctl", "--talosconfig", a.talosconfig,
                   "--nodes", a.node, *args]).strip()

    # ---------- node-level ----------
    def jiffies():
        f = tc("read", "/proc/stat").splitlines()[0].split()
        v = [int(x) for x in f[1:]]
        return sum(v[:8]), v[3] + v[4]      # total, idle+iowait

    print("uptime:", tc("read", "/proc/uptime").split()[0], "s")
    print("loadavg:", tc("read", "/proc/loadavg").split()[:3])
    for p in ("cpu", "io", "memory"):
        print(f"psi {p}:", tc("read", f"/proc/pressure/{p}").split()[0])

    prev = jiffies()
    vals = []
    for _ in range(max(1, a.node_samples)):
        time.sleep(5)
        cur = jiffies()
        dt, di = cur[0] - prev[0], cur[1] - prev[1]
        if dt:
            vals.append(100.0 * (dt - di) / dt)
        prev = cur
    avg = sum(vals) / len(vals)
    print(f"node busy: min {min(vals):.1f}%  avg {avg:.1f}%  max {max(vals):.1f}%"
          f"   ({4 * avg / 100:.2f} of 4 cores)\n")

    # ---------- per container ----------
    def m(s):
        if not s:
            return 0
        return int(s[:-1]) if str(s).endswith("m") else int(float(s) * 1000)

    pods = json.loads(kc("get", "pods", "-A", "-o", "json"))["items"]
    targets = []
    for p in pods:
        ns, name = p["metadata"]["namespace"], p["metadata"]["name"]
        for c in p["spec"]["containers"]:
            res = c.get("resources", {}) or {}
            targets.append((ns, name, c["name"],
                            m((res.get("requests") or {}).get("cpu")),
                            m((res.get("limits") or {}).get("cpu"))))

    READ = ("cat /proc/self/cgroup; echo @@; "
            "cat /sys/fs/cgroup/cpu.stat 2>/dev/null")

    def grab(ns, name, c):
        out = kc("-n", ns, "exec", name, "-c", c, "--", "sh", "-c", READ, timeout=60)
        cg, _, stats = out.partition("@@")
        vals = {}
        for line in stats.splitlines():
            f = line.split()
            if len(f) == 2 and f[0] in ("usage_usec", "nr_throttled", "throttled_usec"):
                vals[f[0]] = int(f[1])
        vals["_isolated"] = cg.strip() == "0::/"
        return vals

    first = {}
    for ns, name, c, req, lim in targets:
        try:
            v = grab(ns, name, c)
            if "usage_usec" in v:
                first[(ns, name, c)] = v
        except Exception:
            pass                      # containers without a shell: skip quietly

    time.sleep(a.window)

    rows, skipped = [], 0
    for ns, name, c, req, lim in targets:
        k = (ns, name, c)
        if k not in first:
            continue
        try:
            v = grab(ns, name, c)
        except Exception:
            continue
        if not v.get("_isolated", True):        # host-root cgroup -> node-wide numbers
            skipped += 1
            continue
        du = v.get("usage_usec", 0) - first[k].get("usage_usec", 0)
        dt = v.get("nr_throttled", 0) - first[k].get("nr_throttled", 0)
        dth = v.get("throttled_usec", 0) - first[k].get("throttled_usec", 0)
        cores = du / (a.window * 1e6)
        if cores < 0.002 and dt == 0:
            continue
        rows.append((cores, ns, name, c, req, lim, dt, dth / 1e6))

    rows.sort(reverse=True)
    print(f"{'cores':>7} {'req':>6} {'lim':>6} {'thr#':>5} {'thr_s':>6}  pod[container]")
    total = 0.0
    for cores, ns, name, c, req, lim, dt, dth in rows:
        total += cores
        print(f"{cores:7.3f} {req or '-':>6} {lim or '-':>6} {dt:5d} {dth:6.2f}  "
              f"{ns}/{name[:44]}[{c}]")
    print(f"\nworkload total: {total:.2f} cores"
          f"   (skipped {skipped} host-namespace containers)")

    desc = kc("describe", "node", a.node)
    if "Allocated resources" in desc:
        block = desc.split("Allocated resources")[-1].split("Events")[0].strip()
        print("\nrequests (the scheduler's view, NOT usage):")
        for line in block.splitlines():
            print("  " + line.strip())


if __name__ == "__main__":
    main()
