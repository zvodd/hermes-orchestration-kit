# Nix inside pods on this node — corrected 2026-11-20

## Verdict now

**`nix --no-daemon` works inside the Godot CUA workspace pod.** Measured 2026-11-20: single-user
install of Nix **2.35.6**, run as the pod's own `cua` user. No segfault, no path-registration
failure. `nix profile install nixpkgs#hello` pulled from `cache.nixos.org` and `hello` printed
`Hello, world!` (616 MB store). Treat Nix as an available provisioning path inside this pod.

This supersedes the 2026-10-22 probe verdict in SKILL.md for that pod and that method. The old
probes (`nix-portable` segfault; Nix 2.35.3 failing path registration on `OPENSSL_3.4.0`;
Nix 2.24.11 dying with `__vdso_gettimeofday` at `nix-store`, identically under `privileged: true`
and `seccompProfile: Unconfined`) remain accurate **for the methods and versions they tried** — they
were not a statement that Nix cannot run here, and the container restrictions were never the cause.

## Recipe

```bash
PERSIST=/home/cua/.config/nix; STORE_DIR=$PERSIST/nixroot
mkdir -p "$STORE_DIR" /nix
chown -R cua:cua "$PERSIST"
# /nix MUST be a real directory — see trap 1
mount --bind "$STORE_DIR" /nix          # pod is privileged; gives persistence
mountpoint -q /nix || echo "NOT persistent"

curl -fsSL -o /tmp/nix-install.sh https://nixos.org/nix/install
runuser -u cua -- env HOME=/home/cua \
  NIX_CONFIG="sandbox = false
build-users-group =
experimental-features = nix-command flakes" \
  sh /tmp/nix-install.sh --no-daemon --yes
# then, as cua: . ~/.nix-profile/etc/profile.d/nix.sh && nix profile install nixpkgs#hello
```

Working script: `pod/test-nix2.sh` in `agent/godot-roundrobin`.

## The two traps

1. **`/nix` must be a REAL directory.** Making it a symlink into the persisted mount fails at
   `copying Nix to /nix/store` with:

   ```
   error: the path "/nix" is a symlink; this is not allowed for the Nix store and its parent
   directories
   /tmp/nix-binary-tarball-unpack.*/install: unable to register valid paths
   ```

   That reads exactly like the old "path registration fails" verdict and is not it — it is the
   symlink, and it is the natural first attempt when trying to persist a store.
2. **Persist with `mount --bind`, never a symlink.** The pod is privileged, so bind mounts work and
   `/nix` stays a real directory while living on the persisted mount (`/home/cua/.config` here, which
   survives a pod re-create where the container overlay does not).

## Other things that matter

- Install as the user the work runs as. A root-owned store is not writable by `cua`, and the round
  driver runs as `cua`.
- `build-users-group` must be empty (the pod has no `nixbld` group; the installer warns and, in
  single-user mode, proceeds) and `sandbox = false` is the safe setting here.
- The installer warns `installing Nix as root is not supported by this script` and then does a
  single-user install anyway — run it as `cua` and the warning does not appear.
- Composability for *image builds* is still pinning artifacts + apt components
  (`proj_workspaces/recipes/`); kaniko builds in the same runtime, so a Nix closure built in-pod is
  not carried into an image — build or fetch the closure, then copy the artifacts in.
