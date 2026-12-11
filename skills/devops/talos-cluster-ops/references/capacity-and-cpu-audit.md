# Auditing CPU and capacity on this node

`scripts/cpu_audit.py` does all of this in one pass. This file explains the method and, more
importantly, how to read the result.

## The mistake that wastes the whole exercise

**Allocated requests are not usage.** On this node the two ran ~10:1 apart: workloads held
3,625m of 3,950m allocatable (**92%**) while the whole machine was **21% busy** (~0.83 of 4
cores). Answering "what is eating CPU" from `kubectl describe node` reports the *reservations*,
and then a healthy node looks saturated and every real consumer looks innocent.

The scheduler is the thing that actually cares about requests, which is why a new desktop goes
`Pending` on an idle node while ~3 cores sit unused. So the audit has two separate outputs:
**who is using CPU** and **who is reserving it**. Report both, and name which one you are
quoting.

## Why there is no `kubectl top`

The node has no metrics-server (`Metrics API not available`). Everything below works by reading
cumulative counters twice and differencing them — a single sample only ever tells you usage
since boot, which is useless for "what is hot now".

## Step 1 — node-level truth

```bash
T="talosctl --talosconfig <node-manifests>/talosconfig --nodes 192.168.0.112"
$T read /proc/stat        # first line: cpu user nice system idle iowait irq softirq steal
$T read /proc/loadavg
$T read /proc/pressure/cpu     # PSI: some avg10=.. (share of time tasks STALLED for CPU)
$T read /proc/pressure/io
$T read /proc/pressure/memory
$T read /proc/uptime
```

- busy% = `1 - (Δidle + Δiowait) / Δtotal`, over ~60 s of 5 s samples. Sample repeatedly: a
  single 20 s window misses spikes (the node's 60 s spread here was 17–26.5%).
- **PSI is the honest "is it CPU-bound" number.** `cpu some avg10 ≈ 4.7%` with 21% busy means
  nothing is waiting on CPU — the box is idle, not thrashing.
- `loadavg` above the busy-core count with zero IO pressure is scheduler/D-state noise, not
  saturation.

## Step 2 — per-process attribution (`talosctl processes`)

`talosctl processes` gives PID, THREADS, **CPU-TIME** (cumulative seconds) and RESMEM for every
process on the host — including host daemons, which no cgroup-per-pod view will show. Two
samples + difference = instantaneous CPU per process:

```
Δcpu_seconds / window_seconds = cores
```

Map a PID to its pod by reading `/proc/<pid>/cgroup` (it contains `pod<uid>`) and matching the
UID against `kubectl get pods -A -o json`. Non-pod PIDs carry an SELinux label instead:
`init_t`, `kubelet_t`, `pod_containerd_t`, `dashboard_t` → the Talos system itself.

## Step 3 — per-container (accurate, and where the trap is)

```bash
kubectl -n <ns> exec <pod> -c <container> -- cat /sys/fs/cgroup/cpu.stat
# usage_usec  nr_periods  nr_throttled  throttled_usec
```

`usage_usec` and `throttled_usec` are cumulative → two samples per container.

**TRAP: privileged and `hostNetwork` pods see the HOST ROOT cgroup.** In a privileged pod
(`kiosk-poc`, `netbird`, `kube-proxy`, gluetun sidecars) `/sys/fs/cgroup/cpu.stat` is the node's
root cgroup, so each of them reports roughly the *whole node's* usage — five containers showing
~1.18 cores each on a machine doing 0.83 total, with `nr_throttled: 0` despite 500m limits.
That is the tell. Test before trusting a reading:

```bash
kubectl -n <ns> exec <pod> -c <c> -- cat /proc/self/cgroup
# "0::/"                      -> private cgroup namespace, numbers are this container's
# "0::/kubepods/..."          -> host cgroup namespace, numbers are the NODE's — discard
```

## Step 4 — throttling

`nr_throttled` / `throttled_usec` deltas say whether a CPU **limit** is binding. High throttle
counts mean the container is being held down by its own `limits.cpu` (fix the limit), not that
the node is short. Most containers here throttle zero times; one app at a 200m limit throttled
12 periods in 20 s while averaging 15m — bursty startup work, worth raising only if the user
notices lag.

## Step 5 — reading the result

Typical healthy picture for this node (reference values):

| Bucket | Value | Means |
|---|---|---|
| node busy | ~21% (0.83 cores of 4) | plenty of real CPU |
| PSI cpu | ~4.7% | nothing waits for CPU |
| Talos/control plane | ~430m total (containerd 144m, apiserver 56m, **dashboard 52m**, kubelet 48m, etcd 24m) | the fixed cost of running the cluster |
| workloads | ~360m total | mostly desktops |
| an **idle** Kasm desktop | ~120m | Xvnc at 60 fps + pulseaudio + KasmVNC's permanent `ffmpeg` audio capture |

That last row is the actionable one: the per-desktop idle tax is the display protocol, so
`down`/scale-to-zero between uses is not cosmetic — and a protocol that sends primitives
instead of video is the real fix (see `references/gui-desktop-workloads.md`).

`/sbin/dashboard` at ~52m is Talos drawing its console UI to the physical tty; disabling it
needs the kernel arg `talos.dashboard.disabled=1`, which is an **installer/upgrade re-run**, not
a reboot — usually not worth 1.3% unless the node is genuinely strapped.

## Turning the numbers into an answer

1. Quote **actual** usage first (`node busy X%`, `PSI cpu Y%`), then the **reservation** picture
   (`requests Nm of Mm (Z%)`). They answer different questions and confusing them is the whole
   failure mode.
2. List the top 5 consumers with millicores, and separate **host/control-plane** from
   **workloads** — on this node the control plane is usually the single biggest block.
3. Name the request-vs-use outliers (reserving 500m and using 11m) as the schedulable headroom
   worth reclaiming — that, rather than deleting the busiest thing, is what unblocks the next
   workload.
4. Finish with the one measurement that has a decision attached to it (e.g. the idle cost per
desktop), not with a table dump.
