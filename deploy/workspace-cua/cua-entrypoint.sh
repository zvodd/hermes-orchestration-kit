#!/bin/bash
# Workspace preparation for the Cua Spaces base. Sourced by
# /opt/cua/desktop/entrypoint.sh as root BEFORE supervisord starts the desktop.
#
# It owns the parts that must happen at every boot because ~/.config and
# ~/projects are hostPath volumes (a restart must not be a new machine):
#   - ownership of the persisted directories,
#   - git credentials + global identity + ws-clone,
#   - Chromium as the default browser (the only browser in the image),
#   - nix.conf re-seed (baked copy is shadowed by the .config volume),
#   - stale Chromium singleton locks from an ungracefully stopped pod.
set -euo pipefail

WS_USER="${CUA_DESKTOP_USER:-cua}"
WS_HOME="/home/${WS_USER}"

install -d -m 0755 -o "$WS_USER" -g "$WS_USER" \
    "$WS_HOME/projects" "$WS_HOME/.config" "$WS_HOME/.config/autostart" \
    "$WS_HOME/.config/xfce4" "$WS_HOME/.config/chromium" \
    "$WS_HOME/.local/bin" "$WS_HOME/.local/share/applications" \
    "$WS_HOME/Desktop"
# The state volumes are created by kubelet as root; the initContainer chowns
# them recursively, this is the standalone-image fallback.
chown -R "$WS_USER:$WS_USER" "$WS_HOME/.config" 2>/dev/null || true
chown "$WS_USER:$WS_USER" "$WS_HOME/projects" 2>/dev/null || true

# --- git: credentials from Secret workspace-git at /run/git ---------------------
if [ -r /run/git/token ] && [ -r /run/git/username ]; then
    GIT_USER="$(cat /run/git/username)"
    GIT_TOKEN="$(cat /run/git/token)"
    printf 'https://%s:%s@gitea.example.com\n' "$GIT_USER" "$GIT_TOKEN" >"$WS_HOME/.git-credentials"
    chmod 600 "$WS_HOME/.git-credentials"
    chown "$WS_USER:$WS_USER" "$WS_HOME/.git-credentials"
    git config --file "$WS_HOME/.gitconfig" credential.helper store
    git config --file "$WS_HOME/.gitconfig" user.name  "AutoClaw (workspace)"
    git config --file "$WS_HOME/.gitconfig" user.email "agent@example.com"
    git config --file "$WS_HOME/.gitconfig" init.defaultBranch main
    git config --file "$WS_HOME/.gitconfig" core.filemode false
    git config --file "$WS_HOME/.gitconfig" --add safe.directory '*'
    chown "$WS_USER:$WS_USER" "$WS_HOME/.gitconfig"
fi

# ws-clone <repo> [branch] — same contract as the xpra workspace image.
cat >"$WS_HOME/.local/bin/ws-clone" <<'WSCLONE'
#!/bin/bash
set -eu
repo="${1:?usage: ws-clone <repo-name> [branch]}"
branch="${2:-}"
cd "$HOME/projects"
if [ -d "$repo/.git" ]; then
  cd "$repo" && git fetch --all --prune && git pull --ff-only
elif [ -n "$branch" ]; then
  git clone "https://gitea.example.com/agent/$repo.git" -b "$branch"
else
  git clone "https://gitea.example.com/agent/$repo.git"
fi
echo "ready: $HOME/projects/$repo"
WSCLONE
chmod 755 "$WS_HOME/.local/bin/ws-clone"
chown "$WS_USER:$WS_USER" "$WS_HOME/.local/bin/ws-clone"

# Convenience for `kubectl exec` (root): run the clone as the desktop user so
# files and credentials land in /home/cua, not /root.
cat >/usr/local/bin/ws-clone <<'WRAPPER'
#!/bin/sh
if [ "$(id -u)" = 0 ] && id cua >/dev/null 2>&1; then
  exec setpriv --reuid cua --regid cua --init-groups \
    env HOME=/home/cua USER=cua LOGNAME=cua /home/cua/.local/bin/ws-clone "$@"
fi
exec /home/cua/.local/bin/ws-clone "$@"
WRAPPER
chmod 755 /usr/local/bin/ws-clone

# --- nix config: re-seed into the persisted .config (baked copy is shadowed) --
# Single-user nix is baked into the image (--no-daemon, store at /nix owned by
# cua); ~/.nix-profile survives from the image too. Only this file lives under
# the hostPath volume, so write the canonical content at every boot.
install -d -m 0755 -o "$WS_USER" -g "$WS_USER" "$WS_HOME/.config/nix"
printf 'experimental-features = nix-command flakes\nsandbox = false\n' \
    >"$WS_HOME/.config/nix/nix.conf"
chown "$WS_USER:$WS_USER" "$WS_HOME/.config/nix/nix.conf"

# --- Chromium as the default browser -----------------------------------------
# The XFCE helper name is the .desktop id (chromium.desktop, Exec=chromium).
if grep -q '^WebBrowser=' "$WS_HOME/.config/xfce4/helpers.rc" 2>/dev/null; then
    sed -i 's/^WebBrowser=.*/WebBrowser=chromium/' "$WS_HOME/.config/xfce4/helpers.rc"
else
    printf 'WebBrowser=chromium\nTerminalEmulator=xfce4-terminal\n' >"$WS_HOME/.config/xfce4/helpers.rc"
fi

MIME="$WS_HOME/.config/mimeapps.list"
touch "$MIME"
grep -q '^\[Default Applications\]' "$MIME" || printf '[Default Applications]\n' >>"$MIME"
for key in x-scheme-handler/http x-scheme-handler/https text/html; do
    if grep -q "^${key}=" "$MIME"; then
        sed -i "s|^${key}=.*|${key}=chromium.desktop|" "$MIME"
    else
        sed -i "/^\[Default Applications\]/a ${key}=chromium.desktop" "$MIME"
    fi
done

# Set it in the XDG database too (works without a display), then leave a
# session autostart entry for the desktop-side helper registry.
setpriv --reuid "$WS_USER" --regid "$WS_USER" --init-groups \
    env HOME="$WS_HOME" USER="$WS_USER" LOGNAME="$WS_USER" XDG_CURRENT_DESKTOP=XFCE \
    xdg-settings set default-web-browser chromium.desktop >/dev/null 2>&1 || true

cat >"$WS_HOME/.config/autostart/workspace-browser-default.desktop" <<'AUTOSTART'
[Desktop Entry]
Type=Application
Name=Workspace browser default
Hidden=false
NoDisplay=true
X-GNOME-Autostart-enabled=true
Exec=sh -c 'xdg-settings set default-web-browser chromium.desktop'
AUTOSTART

# Nothing can hold the profile lock at container start.
rm -f "$WS_HOME/.config/chromium/Singleton"* 2>/dev/null || true

chown -R "$WS_USER:$WS_USER" "$WS_HOME/.local" "$WS_HOME/.config/xfce4" \
    "$WS_HOME/.config/autostart" "$WS_HOME/.config/mimeapps.list" 2>/dev/null || true
