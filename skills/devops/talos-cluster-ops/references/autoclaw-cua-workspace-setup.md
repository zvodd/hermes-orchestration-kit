# Preparing a CUA workspace for a GUI agent (AutoClaw)

The CUA pods (`workspace-cua`, `workspace-godot`, `workspace-dsh`) are the base; a GUI
agent's binary is a read-only hostPath mount (`/opt/autoclaw-app` from
`/var/lib/autoclaw/app`). "Install the agent" = write its launcher and autostart into the
workspace's persisted config (`~/.config`, itself a hostPath), never copy the app.

## Order

1. **Toolchain first** (`apt-get` in the running pod): `build-essential cmake ninja-build
   scons pkg-config python3-pip`. The godot/cua image ships none of these even though
   `recipes/mixins/git.yaml` lists `build-essential` — the Dockerfile is the truth, not the
   mixin. apt state is ephemeral (overlay); durable things go under the persisted projects
   mount.
2. **Clone the project** into that mount: `ws-clone <repo>` (drops to the `cua` user,
   authenticates from `/run/git`).
3. **Write the launcher + autostart**:
   - `~/.config/autoclaw-start.sh`: `cd /opt/autoclaw-app/squashfs-root && exec ./AppRun
     --no-sandbox --remote-debugging-port=9222 "$@"`, with `XDG_RUNTIME_DIR` defaulted.
   - `~/.config/autostart/autoclaw.desktop` (`Exec=/home/cua/.config/autoclaw-start.sh %U`,
     `X-GNOME-Autostart-enabled=true`) and a copy in `~/.local/share/applications/`.

   The debug port must be present **before first boot**: the Z.ai OAuth callback listener and
   the login exist only in the instance that booted.
4. **Launch once with the desktop session env**, as the desktop user:
   `setpriv --reuid cua --regid cua --init-groups env HOME=/home/cua USER=cua DISPLAY=:1
   DBUS_SESSION_BUS_ADDRESS=unix:path=/run/cua-desktop/bus XDG_RUNTIME_DIR=/run/cua-desktop
   setsid nohup bash ~/.config/autoclaw-start.sh`.
5. **Hand the owner the deskview handoff link**
   (`https://deskview.example.com/#host=https://<svc>.example.com&token=<token>`) and stop
   driving; the login is the human step.

## CUA pod facts

User `cua` (uid 1000); `DISPLAY=:1`; session bus `unix:path=/run/cua-desktop/bus`;
`XDG_RUNTIME_DIR=/run/cua-desktop`; root window = the CUA resolution (1280x800 for
`workspace-godot`). Read DISPLAY/DBUS/XDG off the live `xfce4-session` process
(`/proc/<pid>/environ`) rather than hardcoding.

**Kill pod processes by PID, never by `pkill -f <pattern>`.** An exec'd shell's own command line
contains the pattern, so `pkill -f "godot --path"` matches the `kubectl exec … su cua -c '…'` that
is calling it and kills the caller — the command dies with exit 143 and takes the rest of the
script with it, which reads as the target having been killed. Resolve the pid first
(`pgrep -f "[g]odot --path"` — bracket the first character so the pattern cannot match itself),
then `kill <pid>`. Same rule for anything you stop inside a pod, including a wedged agent:

## Trap: the shipped launcher

`/opt/autoclaw-app/launch-autoclaw.sh` is written for the retired xpra image: it
`pgrep -u desktop-pod-user -x xfce4-session` and exports `HOME=/home/desktop-pod-user`. The CUA image's
user is `cua`, so it exits with "no xfce4-session found". Write the launcher yourself.

## Driving a task into the composer (verified 2026-11-16)

1. Promo overlays: hide every `[role=dialog]` **and** every `div.fixed.inset-0` whose computed
   z-index is 1500. Hiding the dialog is not enough — the backdrop stays, and
   `document.elementFromPoint(x, y)` at the textarea's centre returns the backdrop, so a
   coordinate click never focuses the composer.
2. Focus from the DOM: `document.querySelector('textarea').focus()` via `Runtime.evaluate`.
3. `Input.insertText` with the whole brief as ONE argument (multi-line is fine).
4. Submit with a real Enter key event — `rawKeyDown` → `char` (text `\r`) → `keyUp` with
   `windowsVirtualKeyCode: 13`. The Send button's `.click()` and a CDP mouse click do nothing.
5. Confirm from the DB: a new `work_sessions` row whose `workspace_id` is the default
   workspace, and a `work_runs` row whose `workspace_root` is the symlink path and whose
   permission snapshot's `canonicalPath` is the repo.

Those five steps are the whole driver: a ~60-line CDP client (WebSocket to
`ws://127.0.0.1:9222/devtools/page/<id>`, then `Runtime.evaluate` / `Input.insertText` /
`Input.dispatchKeyEvent`). Write it into the workspace's own scratch dir — the image has no
`node`, but the Electron binary IS Node, so `ELECTRON_RUN_AS_NODE=1 <AutoClaw2 binary> client.js`
runs it.

## Approvals during a run

`work_runs.status` goes `running` → `waiting_approval` → `running` → `completed`. Poll the DB,
not the screen, and on `waiting_approval` DOM-click the dialog's `Allow` button
(`element.click()`, not a CDP mouse event); leave the "reuse this decision for similar
high-risk actions" checkbox to the owner. Log every approval — the run's `answer_preview` is
capped, so treat it as a pointer and verify the work from the repo and its gates.

**Read the DB with python3's `sqlite3` module, not a `sqlite3` CLI** — the desktop image ships
no sqlite binary, and the `command not found` reads like the DB is missing. `work_runs` carries
`text` (your exact prompt, the proof the submit landed), `status`, `workspace_root` and
`connection_model`; that row is the whole health check.

Run the poll in a **bounded watcher loop** started detached alongside the task, rather than
polling by hand: check `status` every ~20s, DOM-click Allow when parked, and break out on
`completed`/`failed`. Without it a run sits in `waiting_approval` indefinitely and looks like a
model that produces nothing.

**The SESSION carries context, not just the workspace root.** A new task submitted into an
existing session inherits that session's whole history — submit unrelated work into a session
whose last task was a different project and the agent may keep answering the OLD project's
brief while your prompt sits at the bottom of a long thread. Start a fresh session/task when
the work changes, and check the session's title/turn count before trusting the run.

## Point the session's workspace at a repo

The agent's cwd is the selected workspace's root, which on a fresh login is
`~/.config/AutoClaw-oversea-official/accounts/<hash>/projects/Default` — created EMPTY. The
absolute path in the prompt does NOT change it. Point the root at the repo with a symlink:

```bash
ACC=~/.config/AutoClaw-oversea-official/accounts/<hash>
rmdir "$ACC/projects/Default"        # empty at first login
ln -s /home/cua/projects/<repo> "$ACC/projects/Default"
```

The app resolves the session root to the repo's `canonicalPath` (readable in the run's
`permission_snapshot_json`) with **no restart** — and a restart costs the Z.ai login. A send
that fails with `workspace_materialization_missing` means the session's workspace root does not
exist on disk; the symlink is the fix. Do NOT SQL-insert a `work_workspaces` row instead: a row
added to a running app is invisible until restart, which is exactly the trap.

## Make the workspace root the WORKING SHAPE, not just a repo

The root is the agent's cwd, so point it at a directory that already IS the thing the task needs
— not at a repo the agent must navigate into. For a harness-driven job that means the root holds
**the tool, the worklist, the brief and the installed dependency**, so the agent's first action is
the actual work and every path in the brief is relative to where it already stands:

```
projects/<task>/          <- this is the symlink target
  <harness>.py            the one-command builder the agent calls
  worklist.json           ids + target dims + palette + per-id hint
  BRIEF.md                the loop, the format, the style rules
  reference/              one known-good example to copy
  node_modules/           the dependency, installed LOCALLY
  recipes/  props/        created by the agent as it works
```

Pointing the root at a *repo* works for code tasks because the repo is already its own working
shape; pointing it at a repo for a generator task leaves the agent hunting for the harness.

**Smoke-test the whole chain inside the pod BEFORE driving the composer.** Run the builder once on
a throwaway input, as the desktop user, and confirm it returns success — a missing dependency or
an unresolvable tool path then fails in seconds, in front of you, instead of as an agent that
produces nothing for twenty minutes and reports a plausible summary. A generator call should be
sub-second to a few seconds; if the reference build takes seconds per item, the agent's own
iteration loop is fine and a long silence means it is stuck, not thinking.

**Hand the agent the loop explicitly and forbid questions** — "do not ask, do not stop for
confirmation, reply `<TOKEN>` when every id is built". A GUI agent with no human watching will
otherwise park on a clarifying question, and the token it echoes at the end is what makes the
run's `answer_preview` a real completion signal rather than prose.
