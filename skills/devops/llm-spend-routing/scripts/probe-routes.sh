#!/usr/bin/env bash
# Probe OpenAI-compatible routes with one tiny completion each and classify the verdict.
#
# Usage:
#   routes.tsv rows are TAB-separated:  NAME<TAB>BASE_URL<TAB>MODEL<TAB>KEY_ENV_VAR
#   KEY_ENV_VAR names an environment variable holding the key (export it first).
#   probe-routes.sh routes.tsv
#
# Verdicts: ALIVE | NO_FUNDS | CLIENT_GATED | TIER_DENIED | WRONG_TRANSPORT |
#           RATE_LIMITED | NOT_FOUND | AUTH | HTTP_<code> | UNKNOWN
# Free and rate buckets are PER MODEL, so list every id you care about — one dry
# row says nothing about the next.
set -uo pipefail

file="${1:?usage: probe-routes.sh routes.tsv}"
[ -f "$file" ] || { echo "no such file: $file" >&2; exit 1; }

while IFS=$'\t' read -r name base model keyenv; do
  [ -z "${name:-}" ] && continue
  case "$name" in \#*) continue ;; esac
  key=""
  [ -n "${keyenv:-}" ] && key="${!keyenv:-}"
  url="${base%/}/chat/completions"
  body=$(curl -s -m 60 -w $'\nHTTP:%{http_code}' "$url" \
      -H "Authorization: Bearer $key" -H "Content-Type: application/json" \
      -d "{\"model\":\"$model\",\"max_tokens\":16,\"messages\":[{\"role\":\"user\",\"content\":\"Reply with exactly: OK\"}]}" 2>&1)
  code=$(printf '%s' "$body" | sed -n 's/.*HTTP:\([0-9]*\)$/\1/p' | tail -1)
  low=$(printf '%s' "$body" | tr 'A-Z' 'a-z')
  case "$low" in
    *"insufficient account funds"*|*"insufficient balance"*|*billing*)   verdict=NO_FUNDS ;;
    *freetier*|*"free tier"*)                                            verdict=CLIENT_GATED ;;
    *"model access is disabled"*|*model_access_denied*|*"not available"*) verdict=TIER_DENIED ;;
    *"does not support this protocol"*)                                  verdict=WRONG_TRANSPORT ;;
    *"rate limit"*|*"too many requests"*)                                verdict=RATE_LIMITED ;;
    *invalid_api_key*|*unauthorized*)                                    verdict=AUTH ;;
    *"not found"*|*"unknown model"*)                                     verdict=NOT_FOUND ;;
    *) case "$code" in
         200)        verdict=ALIVE ;;
         429)        verdict=RATE_LIMITED ;;
         401|403)    verdict=AUTH ;;
         402)        verdict=NO_FUNDS ;;
         404)        verdict=NOT_FOUND ;;
         *)          verdict="HTTP_${code:-000}" ;;
       esac ;;
  esac
  printf '%-28s %-34s %-16s http=%s\n' "$name" "$model" "$verdict" "${code:-000}"
done < "$file"

# Notes:
# - A CLIENT_GATED row is not a dead model: re-test the same id through the harness
#   that is allowed to use it before reporting anything as unavailable.
# - A 200 with empty content still counts as ALIVE for reachability; check the body
#   if the answer quality matters.
# - When a route goes through a gateway, the response body normally names the
#   upstream that served it (e.g. "provider":"..."); keep the body when that
#   distinction matters.
