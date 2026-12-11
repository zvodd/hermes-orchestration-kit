#!/usr/bin/env bash
# Build the deskview ConfigMap from this directory and apply the deployment.
#   up.sh            apply (needs kubectl + KUBECONFIG with cluster access)
#   up.sh --dry-run  print the generated ConfigMap instead of applying
#   NAMESPACE=<ns>   override the default namespace (desktop-pod)
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
NS="${NAMESPACE:-desktop-pod}"
CM=deskview-www

# ---- gather files (index.html, README.md, js/*, vendor/**) ----------------
# ConfigMap keys cannot contain "/", so nested paths are flattened with "__":
# "js/app.js" ships as key "js__app.js"; the pod un-flattens at boot.
# tools/, *.sh and deploy.yaml are repo material, not page assets.
ARGS=()
while IFS= read -r -d '' f; do
  rel="${f#$HERE/}"
  ARGS+=("--from-file=${rel//\//__}=${f}")                                   # slash -> "__"
done < <(find "$HERE/index.html" "$HERE/js" "$HERE/vendor" \
         -type f -print0 2>/dev/null | sort -z)
[ -f "$HERE/index.html" ] || { echo "no index.html in $HERE" >&2; exit 1; }

if [ "${1:-}" = "--dry-run" ]; then
  echo "# ConfigMap preview (files: $((${#ARGS[@]} / 3 + 1)))"
  kubectl -n "$NS" create configmap "$CM" "${ARGS[@]}" --dry-run=client -o yaml | sed -n '1,40p'
  exit 0
fi

kubectl create configmap "$CM" "${ARGS[@]}" -n "$NS" --dry-run=client -o yaml \
  | kubectl apply --server-side --force-conflicts --field-manager=deskview-www -f - -n "$NS" &>/dev/null
kubectl apply -f "$HERE/deploy.yaml"

# restart the pod so its boot step re-materializes the new tree
kubectl -n "$NS" delete pod -l app=deskview --ignore-not-found --grace-period=5 >/dev/null
kubectl -n "$NS" rollout status deployment/deskview --timeout=90s
kubectl -n "$NS" get pods -l app=deskview
echo "up: Service deskview in $NS (NodePort 31074) -> https://deskview.<your-domain>/"
