#!/usr/bin/env bash
# One-time code form for a termctl session, exposed through a cloudflared quick tunnel.
# Usage: claude-login-form.sh start <session-id>   |   claude-login-form.sh stop <session-id>
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$HERE"
VENV="${TERMCTL_VENV:-$HOME/.config/termctl/venv}"
CF="${CLOUDFLARED:-cloudflared}"
PORT="${PORT:-8765}"
CWD="${TERMCTL_CWD:-$PWD}"
STATE="$HOME/.config/termctl/tunnels"
PY="$VENV/bin/python"
cmd="${1:-}"; sid="${2:-}"
[ -n "$sid" ] || { echo "usage: $0 start|stop <session-id>" >&2; exit 2; }
mkdir -p "$STATE"
chmod 700 "$STATE"
FORM_PID="$STATE/$sid.form.pid"
CF_PID="$STATE/$sid.cf.pid"
CF_LOG="$STATE/$sid.cf.log"
LINK="$STATE/$sid.form.url"

case "$cmd" in
start)
  "$PY" "$ROOT/termctl.py" --list --cwd "$CWD" >/dev/null
  # codeform writes its own token URL into the session dir; we copy the token into LINK.
  "$PY" "$ROOT/codeform.py" "$sid" "$CWD" "$PORT" >"$STATE/$sid.form.log" 2>&1 &
  echo $! >"$FORM_PID"
  "$CF" tunnel --no-autoupdate --logfile "$CF_LOG" --url "http://127.0.0.1:$PORT" >/dev/null 2>&1 &
  echo $! >"$CF_PID"
  for _ in $(seq 1 30); do
    host=$(grep -oE 'https://[a-z0-9-]+\.trycloudflare\.com' "$CF_LOG" 2>/dev/null | head -1 || true)
    [ -n "$host" ] && break
    sleep 1
  done
  [ -n "${host:-}" ] || { echo "tunnel did not come up; see $CF_LOG" >&2; exit 1; }
  tokurl=$(cat "$HOME/.config/termctl/sessions/$("$PY" -c "import sys;sys.path.insert(0,'$ROOT');import termctl;print(termctl.encode_cwd('$CWD'))")/$sid/codeform.url")
  token="${tokurl#*t=}"
  umask 077
  printf '%s/?t=%s\n' "$host" "$token" >"$LINK"
  chmod 600 "$LINK"
  echo "form link written to $LINK (not printed here)"
  ;;
stop)
  for f in "$FORM_PID" "$CF_PID"; do
    [ -f "$f" ] && kill "$(cat "$f")" 2>/dev/null || true
    rm -f "$f"
  done
  rm -f "$LINK"
  echo "form and tunnel stopped for $sid"
  ;;
*)
  echo "usage: $0 start|stop <session-id>" >&2; exit 2 ;;
esac
