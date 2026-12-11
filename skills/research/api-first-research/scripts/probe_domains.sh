#!/usr/bin/env bash
# Live-probe a list of domains: HTTP status, TLS issuer, resolved IP + country.
#
# Evidence class: LIVE PROBE. Quote the printed probe_utc timestamp whenever you
# cite the output, and state plainly that reachability/TLS/hosting-country is
# ALL it proves -- it says nothing about service quality, data retention, or
# whether the operator honours takedowns.
#
# Usage:  scripts/probe_domains.sh domain1 domain2 ...
#         printf '%s\n' a.example b.example | scripts/probe_domains.sh
set -u

domains=("$@")
if [ ${#domains[@]} -eq 0 ]; then
  mapfile -t domains
fi
if [ ${#domains[@]} -eq 0 ]; then
  echo "no domains given" >&2
  exit 2
fi

printf 'probe_utc=%s\n' "$(date -u '+%Y-%m-%dT%H:%M:%SZ')"
echo "domain|http|cert_issuer|ip|country"

for d in "${domains[@]}"; do
  code=$(curl -s -o /dev/null -m 20 -w '%{http_code}' -A 'Mozilla/5.0' "https://$d/" 2>/dev/null || echo '000')
  ip=$(getent hosts "$d" 2>/dev/null | head -1 | awk '{print $1}')
  issuer=$(echo | timeout 15 openssl s_client -connect "$d:443" -servername "$d" 2>/dev/null \
            | openssl x509 -noout -issuer 2>/dev/null | sed 's/^issuer=//')
  country='?'
  if [ -n "$ip" ]; then
    country=$(curl -s -m 12 "https://ipinfo.io/$ip/country" 2>/dev/null | tr -d '\n')
  fi
  printf '%s|%s|%s|%s|%s\n' "$d" "$code" "${issuer:0:60}" "${ip:-none}" "${country:-?}"
 done

# Notes:
# - A 301/302 is not a failure; follow the redirect by hand if the target matters.
# - GeoIP country is where the SITE is hosted, which may differ from the operator's
#   jurisdiction and from where the SERVERS you rent are located. Do not conflate
#   the three in a report.
# - getent may be absent on minimal images; fall back to
#   python3 -c "import socket,sys;print(socket.gethostbyname(sys.argv[1]))" <domain>
