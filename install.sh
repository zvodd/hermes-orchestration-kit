#!/usr/bin/env bash
# install.sh — apply the agent-orchestration starter kit to a Hermes install.
#
# Idempotent and non-destructive:
#   * config.yaml is backed up before any merge
#   * skills are copied per-name only if absent (unless --force)
#   * existing MEMORY.md / USER.md are NEVER overwritten; seeds land beside them
#
# Usage:
#   ./install.sh                 # copy skills + seed memory, patch config
#   ./install.sh --dry-run       # print what would happen, change nothing
#   ./install.sh --no-config     # skip the config.yaml merge
#   ./install.sh --force         # overwrite skill files that already exist
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HERMES_HOME="${HERMES_HOME:-$HOME/.hermes}"
CONFIG="$HERMES_HOME/config.yaml"
DRY=0; PATCH_CONFIG=1; FORCE=0; TERMCTL_SETUP=1

for a in "$@"; do
  case "$a" in
    --dry-run) DRY=1 ;;
    --no-config) PATCH_CONFIG=0 ;;
    --no-termctl) TERMCTL_SETUP=0 ;;
    --force) FORCE=1 ;;
    -h|--help) sed -n '2,16p' "$0"; exit 0 ;;
    *) echo "unknown flag: $a" >&2; exit 1 ;;
  esac
done

say() { printf '%s\n' "$*"; }
run() { if [ "$DRY" = 1 ]; then say "  [dry-run] $*"; else "$@"; fi; }

say "== Hermes agent-orchestration starter kit =="
say "HERMES_HOME = $HERMES_HOME"
[ -d "$HERMES_HOME" ] || { say "!! $HERMES_HOME does not exist — set HERMES_HOME to your install"; exit 1; }

# ---------------------------------------------------------------- skills -----
say ""
say "-- skills ------------------------------------------------------"
installed=0; skipped=0
while IFS= read -r src; do
  rel="${src#"$HERE"/skills/}"
  dst="$HERMES_HOME/skills/$rel"
  if [ -e "$dst" ] && [ "$FORCE" != 1 ]; then
    skipped=$((skipped + 1)); continue
  fi
  run mkdir -p "$(dirname "$dst")"
  run cp "$src" "$dst"
  installed=$((installed + 1))
done < <(find "$HERE/skills" -type f | sort)
say "  installed/updated: $installed file(s); left alone (already present): $skipped"

# ---------------------------------------------------------------- deploy -----
# Plain-YAML container recipes (workspace-cua, deskview, headlamp, webdav,
# registry). Copied so the skills' pointers resolve on the installed box; they are
# not applied automatically — nothing here touches a cluster.
if [ -d "$HERE/deploy" ]; then
  say ""
  say "-- container recipes ------------------------------------------"
  dn=0; ds=0
  while IFS= read -r src; do
    rel="${src#"$HERE"/deploy/}"
    dst="$HERMES_HOME/deploy/$rel"
    if [ -e "$dst" ] && [ "$FORCE" != 1 ]; then ds=$((ds + 1)); continue; fi
    run mkdir -p "$(dirname "$dst")"
    run cp "$src" "$dst"
    dn=$((dn + 1))
  done < <(find "$HERE/deploy" -type f | sort)
  say "  installed/updated: $dn file(s); left alone (already present): $ds"
fi

# --------------------------------------------------------------- termctl ------
# The termctl skill ships the driver's Python; the interpreter it needs (pyte, mcp)
# and a launcher on PATH are provisioned here, so the skill is usable on a stock box.
if [ "$TERMCTL_SETUP" = 1 ] && [ -f "$HERE/scripts/termctl-setup.sh" ]; then
  say ""
  say "-- termctl driver (persistent PTY) ----------------------------"
  if [ "$DRY" = 1 ]; then
    say "  [dry-run] would run scripts/termctl-setup.sh (venv + \`termctl\` launcher)"
  else
    export HERMES_HOME
    "$HERE/scripts/termctl-setup.sh" --force || {
      say "  !! termctl-setup failed — the termctl skill needs its venv before use"
      say "     (skip with --no-termctl and run scripts/termctl-setup.sh later)"
    }
  fi
fi

# ---------------------------------------------------------------- config -----
if [ "$PATCH_CONFIG" = 1 ]; then
  say ""
  say "-- config ------------------------------------------------------"
  if [ ! -f "$CONFIG" ]; then
    say "  no config at $CONFIG — skipping the merge (copy config/config.patch.yaml by hand)"
  else
    if [ "$DRY" = 1 ]; then
      say "  [dry-run] would back up $CONFIG and merge: skills.disabled ($(wc -l < "$HERE/config/disabled-skills.txt") names), skills.creation_nudge_interval, approvals block"
    else
      # find a python that actually has PyYAML (system python often does not)
      PY=""
      for cand in "${HERMES_PYTHON:-}" python3 /usr/bin/python3 /opt/hermes/.venv/bin/python "$HERMES_HOME/../.venv/bin/python"; do
        [ -n "$cand" ] || continue
        if command -v "$cand" >/dev/null 2>&1 && "$cand" -c 'import yaml' >/dev/null 2>&1; then PY="$cand"; break; fi
      done
      if [ -z "$PY" ]; then
        say "  !! no python with PyYAML found — merge config/config.patch.yaml by hand"
        say "     (or set HERMES_PYTHON=/path/to/python)"
      else
      BAK="$CONFIG.bak-$(date -u +%Y%m%dT%H%M%SZ)"
      cp "$CONFIG" "$BAK"
      say "  backup: $BAK"
      HERMES_HOME="$HERMES_HOME" KIT="$HERE" "$PY" - <<'PY'
import os, sys
try:
    import yaml
except ImportError:
    sys.exit("  !! pyyaml not available — merge config/config.patch.yaml by hand")
home = os.environ["HERMES_HOME"]; kit = os.environ["KIT"]
cfg_path = os.path.join(home, "config.yaml")
cfg = yaml.safe_load(open(cfg_path)) or {}
disabled = [l.strip() for l in open(os.path.join(kit, "config/disabled-skills.txt")) if l.strip()]
skills = cfg.setdefault("skills", {})
have = set(skills.get("disabled") or [])
added = [n for n in disabled if n not in have]
skills["disabled"] = sorted(have | set(disabled))
skills.setdefault("creation_nudge_interval", 15)
appr = cfg.setdefault("approvals", {})
appr.setdefault("mode", "smart"); appr.setdefault("timeout", 300)
appr.setdefault("cron_mode", "deny"); appr.setdefault("single_query_mode", "deny")
yaml.safe_dump(cfg, open(cfg_path, "w"), sort_keys=False, default_flow_style=False)
print(f"  merged into config.yaml: {len(added)} new disabled skills "
      f"({len(skills['disabled'])} total), approvals block")
PY
      say "  NOTE: a running gateway keeps the old config until restarted. Restart it"
      say "        from a shell OUTSIDE the gateway process."
      fi
    fi
  fi
fi

# --------------------------------------------------------------- memory ------
say ""
say "-- memory seeds ------------------------------------------------"
mkdir -p "$HERMES_HOME/memories" 2>/dev/null || true
for pair in "MEMORY:MEMORY.seed.md" "USER:USER.seed.md"; do
  target="${pair%%:*}"; seed="${pair##*:}"
  dst="$HERMES_HOME/memories/$target.md"
  if [ -f "$dst" ]; then
    run cp "$HERE/memories/$seed" "$HERMES_HOME/memories/$target.seed.md"
    say "  $target.md exists — seed written to memories/$target.seed.md (merge by hand)"
  else
    run cp "$HERE/memories/$seed" "$dst"
    say "  installed memories/$target.md from seed"
  fi
done

# --------------------------------------------------------------- finish ------
say ""
say "-- next steps --------------------------------------------------"
say "  1. Review config/config.patch.yaml and docs/01-lean-skill-set.md;"
say "     re-enable any bundled skill you actually want."
say "  2. Copy scripts/session_summary.py to a bin dir and scripts/check-run-status.sh"
say "     to \$HERMES_HOME/scripts/; pin each project's model in its opencode.json."
say "  3. Put keys in \$HERMES_HOME/.env, never in config.yaml — at minimum"
say "     GITEA_API_TOKEN for the agent's own forge account ('Before you start' in README.md)."
say "  4. Restart the gateway from outside the gateway process."
say "  5. Read docs/02-agent-orchestration.md before your first delegated run,"
say "     and docs/05-reference-architecture.md before adapting the node side."
