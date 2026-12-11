#!/usr/bin/env bash
# termctl-setup.sh — provision the PTY driver the `termctl` skill drives.
#
# termctl is part of the redistributable setup: a persistent-PTY session manager that
# lets an agent start an interactive harness (Claude Code, opencode, a REPL) inside a
# cwd, read its screen as text, and come back to it later. The Python is shipped with
# the skill; this script supplies the two things a stock install does not have —
# the interpreter it needs, and a launcher on PATH.
#
# Idempotent and non-destructive:
#   * creates the venv only when its interpreter is missing
#   * pip-installs only the modules that are not already importable
#   * writes the launcher only if absent (unless --force)
#
# Usage:
#   ./termctl-setup.sh              # venv + launcher
#   ./termctl-setup.sh --dry-run    # print what would happen, change nothing
#   ./termctl-setup.sh --force      # rewrite an existing launcher
#
# Environment: HERMES_HOME (default ~/.hermes), TERMCTL_VENV, TERMCTL_BIN,
# TERMCTL_SKILL_DIR, TERMCTL_PYTHON (interpreter used to build the venv).
set -euo pipefail

HERMES_HOME="${HERMES_HOME:-$HOME/.hermes}"
BIN="${TERMCTL_BIN:-$HERMES_HOME/bin}"
VENV="${TERMCTL_VENV:-${XDG_CONFIG_HOME:-$HOME/.config}/termctl/venv}"
SKILL_DIR="${TERMCTL_SKILL_DIR:-$HERMES_HOME/skills/software-development/termctl}"
SCRIPT="$SKILL_DIR/scripts/termctl.py"
PYTHON="${TERMCTL_PYTHON:-python3}"
DRY=0; FORCE=0

for a in "$@"; do
  case "$a" in
    --dry-run) DRY=1 ;;
    --force) FORCE=1 ;;
    -h|--help) sed -n '2,20p' "$0"; exit 0 ;;
    *) echo "unknown flag: $a" >&2; exit 1 ;;
  esac
done

say() { printf '%s\n' "$*"; }
run() { if [ "$DRY" = 1 ]; then say "  [dry-run] $*"; else "$@"; fi; }

say "== termctl setup =="
say "  HERMES_HOME = $HERMES_HOME"
say "  venv        = $VENV"
say "  launcher    = $BIN/termctl"

if [ ! -f "$SCRIPT" ]; then
  say "!! no termctl.py at $SCRIPT"
  say "   Run ./install.sh first (it copies the termctl skill), or point TERMCTL_SKILL_DIR at it."
  exit 1
fi

# ------------------------------------------------------------- interpreter -----
if [ -x "$VENV/bin/python3" ]; then
  say "  venv exists — leaving it alone"
else
  if ! command -v "$PYTHON" >/dev/null 2>&1; then
    say "!! '$PYTHON' not found — set TERMCTL_PYTHON to a python3 with the venv module"
    exit 1
  fi
  run mkdir -p "$(dirname "$VENV")"
  run "$PYTHON" -m venv "$VENV"
fi

# ------------------------------------------------------------------- deps -----
# Import-test each module rather than checking pip's idea of what is installed:
# a half-built venv still reports a package as present.
MISSING=()
if [ "$DRY" = 1 ]; then
  say "  [dry-run] would pip-install: pyte, mcp>=2 (skipping any already importable)"
else
  for spec in pyte "mcp>=2"; do
    mod="${spec%%[><=]*}"
    if ! "$VENV/bin/python3" -c "import $mod" >/dev/null 2>&1; then
      MISSING+=("$spec")
    fi
  done
  if [ "${#MISSING[@]}" -gt 0 ]; then
    say "  installing: ${MISSING[*]}"
    "$VENV/bin/pip" install --quiet --upgrade pip
    "$VENV/bin/pip" install --quiet "${MISSING[@]}"
  else
    say "  pyte + mcp already importable — nothing to install"
  fi
fi

# --------------------------------------------------------------- launcher ------
LAUNCHER="$BIN/termctl"
if [ -f "$LAUNCHER" ] && [ "$FORCE" != 1 ]; then
  say "  launcher exists — leaving it alone (--force to rewrite)"
else
  run mkdir -p "$BIN"
  if [ "$DRY" = 1 ]; then
    say "  [dry-run] would write $LAUNCHER"
  else
    cat > "$LAUNCHER" <<'SH'
#!/usr/bin/env bash
# termctl launcher — installed by hermes-orchestration-kit (scripts/termctl-setup.sh).
# Re-run that script after moving HERMES_HOME or updating the kit.
set -euo pipefail
: "${HERMES_HOME:=$HOME/.hermes}"
SKILL_DIR="${TERMCTL_SKILL_DIR:-$HERMES_HOME/skills/software-development/termctl}"
VENV="${TERMCTL_VENV:-${XDG_CONFIG_HOME:-$HOME/.config}/termctl/venv}"
PY="$VENV/bin/python3"
if [ ! -x "$PY" ]; then
  echo "termctl: no interpreter at $PY — run scripts/termctl-setup.sh" >&2
  exit 127
fi
exec "$PY" "$SKILL_DIR/scripts/termctl.py" "$@"
SH
    chmod 755 "$LAUNCHER"
  fi
fi

# `tc` is the short alias used by the reference install; only created if free.
if [ ! -e "$BIN/tc" ]; then
  case ":$PATH:" in
    *":$BIN:"*) run ln -sf "$LAUNCHER" "$BIN/tc" ;;
  esac
fi

# ------------------------------------------------------------------ verify -----
if [ "$DRY" != 1 ]; then
  case ":$PATH:" in
    *":$BIN:"*) ;;
    *) say "  note: $BIN is not on PATH — add it, or call $LAUNCHER directly" ;;
  esac
  if out="$("$LAUNCHER" --list 2>&1)"; then
    say "  verified: '$LAUNCHER --list' -> ${out:-<no sessions>}"
  else
    say "  !! '$LAUNCHER --list' failed:"
    say "$out"
    exit 1
  fi
fi

say ""
say "-- next steps -------------------------------------------------"
say "  termctl start \"$HOME/.local/bin/claude\" --cwd <project> --id <name> --rows 50 --cols 120"
say "  termctl --list | screen | send | keys | wait | stop   (see the termctl skill)"
