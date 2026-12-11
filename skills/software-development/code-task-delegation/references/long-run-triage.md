# Is it working, slow, or wedged? — triage for a long-running job

The question arrives as "it's been stuck on <stage> for ages". Three very different states produce
that sentence, and they have different fixes. Decide with evidence; do not narrate a guess.

## 1. Positive evidence of WORK

A long stage is working if it emits something with a recent mtime. Find the artifacts it must write
and check they are moving:

- the job's scratch/attempt directory (per-unit outputs: section files, rendered images, chunks)
- a response cache directory (a NEW file per fresh upstream response)
- a progress/manifest file per completed unit

If files are appearing, it is working: report the rate and the units remaining, and stop there.
A cache HIT writes nothing, so "no new cache files" is only evidence of a stall when paired with no
new scratch files either.

## 2. Is the process COMPUTING or BLOCKED?

Sample the CPU counter twice from `/proc` — works in any container, no tooling needed:

```sh
read _ _ _ _ _ _ _ _ _ _ _ _ _ u1 s1 _ < /proc/1/stat; sleep 20
read _ _ _ _ _ _ _ _ _ _ _ _ _ u2 s2 _ < /proc/1/stat
# utime+stime are fields 14 and 15; a delta of 0 over 20s means NOT computing
grep -E 'State|Threads' /proc/1/status; cat /proc/1/wchan
```

- `State: S (sleeping)` + `wchan __futex_wait` + a 0-tick delta = **blocked**, not busy. (`__futex_wait`
is what the Go runtime shows for any blocked goroutine — it proves blocked and identifies nothing about
the cause, so do not treat it as a diagnosis.)
- A large tick delta = a busy loop; look for a spin, not a wait.
- A 0-tick delta with files still appearing means the work is downstream I/O, which is normal.

## 3. Arithmetic eliminates hypotheses faster than probing

Multiply the configured deadlines out before believing a story. A per-attempt deadline of 2 minutes
with 3 attempts cannot leave one call outstanding for 22 minutes — so if a stage looks stuck that long,
the network call is NOT what is blocking it, and no amount of gateway probing will find the cause.
Stating the upper bound a design allows is the cheapest way to rule a hypothesis out.

## 4. Two traps that produced wrong diagnoses in the same session

- **An ESTABLISHED socket is not an in-flight request.** A socket in `/proc/net/tcp` is often an idle
  pooled keep-alive connection held open by the HTTP transport. Concluding "it is mid-call" from it sent
  a whole diagnosis the wrong way; only a cache/scratch write or a request log proves a call is live.
- **One latency sample is not a latency measurement.** A cold model load can be an order of magnitude
  slower than a warm one (measured: 14.5s once, then 1.4s / 1.1s / 1.1s). Sample three times before
  saying a service is slow, and never report a single outlier as the cause of a stall.

## 5. Reproduce where you control the process

Before fighting a container that lacks basic tooling (no signal binary, no `ps`), rebuild the same
state locally: copy the job directory plus its caches, run the same stage or service on it, and
reproduce the stall where you can signal, attach, or read a full goroutine dump. A local reproduction
also gives a free control: if the same job completes locally, the code is fine and the difference is
environmental (partial resume state, interrupted attempt, resource limit) — which is itself the answer.
