#!/usr/bin/env bash
# Build a workspace image on the node with kaniko.
#   ./build.sh <image> <tag> [Dockerfile]
#   ./build.sh workspace-cua 0.1 Dockerfile.cua
# Needs REGISTRY=host:5000 (the in-cluster registry Service/Deployment) in the environment.
set -euo pipefail
IMG_NAME="${1:-workspace-cua}"
TAG="${2:-0.1}"
DOCKERFILE="${3:-Dockerfile}"
NS=desktop-pod
CTX=/var/lib/workspaces/build-ctx
CACHE=/var/lib/workspaces/cache
REG="${REGISTRY:?set REGISTRY=host:5000}"
IMG="$REG/$IMG_NAME:$TAG"
HERE="$(cd "$(dirname "$0")" && pwd)"

kubectl -n "$NS" delete pod ws-ctx ws-kaniko --ignore-not-found >/dev/null 2>&1 || true

cat <<YAML | kubectl apply -f - >/dev/null
apiVersion: v1
kind: Pod
metadata: { name: ws-ctx, namespace: $NS }
spec:
  restartPolicy: Never
  tolerations: [{ key: node-role.kubernetes.io/control-plane, operator: Exists, effect: NoSchedule }]
  containers:
    - name: p
      image: busybox
      command: ["sh", "-c", "mkdir -p /ctx /cache && sleep 1200"]
      resources: { requests: { cpu: "20m", memory: 32Mi } }
      volumeMounts: [{ name: ctx, mountPath: /ctx }, { name: cache, mountPath: /cache }]
  volumes:
    - name: ctx
      hostPath: { path: $CTX, type: DirectoryOrCreate }
    - name: cache
      hostPath: { path: $CACHE, type: DirectoryOrCreate }
YAML

kubectl -n "$NS" wait --for=condition=Ready pod/ws-ctx --timeout=120s >/dev/null
case "$DOCKERFILE" in
  *cua*) CTX_FILES=("$DOCKERFILE" cua-entrypoint.sh preset-xfce-minimal.sh) ;;
  *)     CTX_FILES=("$DOCKERFILE" start-workspace.sh) ;;
esac
tar cf - -C "$HERE" "${CTX_FILES[@]}" | kubectl -n "$NS" exec -i ws-ctx -- tar xf - -C /ctx

cat <<YAML | kubectl apply -f - >/dev/null
apiVersion: v1
kind: Pod
metadata: { name: ws-kaniko, namespace: $NS }
spec:
  restartPolicy: Never
  tolerations: [{ key: node-role.kubernetes.io/control-plane, operator: Exists, effect: NoSchedule }]
  containers:
    - name: kaniko
      image: ghcr.io/osscontainertools/kaniko
      args:
        - "--context=dir:///ctx"
        - "--dockerfile=/ctx/$DOCKERFILE"
        - "--destination=$IMG"
        - "--insecure"
        - "--insecure-pull"
        - "--skip-tls-verify"
        - "--cache=true"
        - "--cache-dir=/cache"
        - "--snapshot-mode=redo"
      resources: { requests: { cpu: "100m", memory: 512Mi }, limits: { cpu: "2500m", memory: 4Gi } }
      volumeMounts: [{ name: ctx, mountPath: /ctx }, { name: cache, mountPath: /cache }]
  volumes:
    - name: ctx
      hostPath: { path: $CTX, type: DirectoryOrCreate }
    - name: cache
      hostPath: { path: $CACHE, type: DirectoryOrCreate }
YAML

echo "building $IMG — poll: kubectl -n $NS logs -f ws-kaniko"
kubectl -n "$NS" wait --for=jsonpath='{.status.phase}'=Succeeded pod/ws-kaniko --timeout=2400s
kubectl -n "$NS" logs ws-kaniko | tail -3
kubectl -n "$NS" delete pod ws-ctx ws-kaniko --ignore-not-found >/dev/null
echo "done: $IMG"
