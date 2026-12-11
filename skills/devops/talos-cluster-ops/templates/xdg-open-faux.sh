#!/bin/sh
# Faux xdg-open for a headless container.
#
# Copy to <project>/files/xdg-open and bake it into the image:
#   COPY files/xdg-open /usr/local/bin/xdg-open
#   RUN chmod 0755 /usr/local/bin/xdg-open
# /usr/local/bin precedes /usr/bin, so it wins over any real xdg-open.
#
# Why: "containers want a desktop" tools shell out to xdg-open to hand an OAuth
# URL to a browser. Slim runtime bases ship no xdg-open at all, so the call fails
# and the URL is lost. This prints it to stdout (the container log) instead, and
# exits 0 so the caller continues to wait for the callback rather than aborting.
#
# Change LOG_DIR to a persistent mounted log directory, or drop the second
# printf if the app has none.

LOG_DIR=/CLIProxyAPI/logs

url=""
for arg in "$@"; do
  case "$arg" in
    http://*|https://*) url="$arg" ;;
  esac
done

ts=$(date -u +%Y-%m-%dT%H:%M:%SZ)

if [ -n "$url" ]; then
  printf '%s [xdg-open-faux] headless container: browser launch suppressed\n' "$ts"
  printf '%s [xdg-open-faux] OPEN THIS URL IN YOUR BROWSER:\n' "$ts"
  printf '%s [xdg-open-faux] %s\n' "$ts" "$url"
else
  printf '%s [xdg-open-faux] called without a URL (args: %s) - ignored\n' "$ts" "$*"
fi

printf '%s %s\n' "$ts" "${url:-no-url}" >>"$LOG_DIR/xdg-open.log" 2>/dev/null || true

exit 0
