# Daytona terminal backend — condensed notes (verified against Hermes source, 2026-09)

Full user-facing write-up: `$HOME/proj_sandbox/sandbox-backend-writeup.md`.

## Built-in backend facts
- Selection: `terminal.backend: sandbox-backend` in config.yaml or `TERMINAL_ENV=sandbox-backend`. Implementation: `/opt/hermes/tools/environments/sandbox-backend.py` (`DaytonaEnvironment`); dispatch in `tools/terminal_tool.py` (~line 2098).
- Requirements: `sandbox-backend` Python SDK + `DAYTONA_API_KEY` in .env (signup: sandbox-backend.io). SDK import is lazy — absence only bites when the backend is actually selected.
- Persistent sandboxes: `container_persistent: true` (default) → sandbox STOPPED on session end, RESUMED by name (`hermes-<task_id>`) on next use; filesystem survives. This is the "serverless persistence" feature.
- Resource mapping: reuses `container_cpu` / `container_memory` / `container_disk` config keys → Daytona `Resources`. Disk hard-capped at 10 GB platform-side (clamped with a logged warning). Memory converted to GiB.
- Default image: `nikolaik/python-nodejs:python3.11-nodejs20` (`daytona_image` key).
- File sync: `FileSyncManager` pushes local workspace files into the sandbox before each command — cwd experience mirrors local.
- Stdin model: heredoc-style; shell timeout wrapper applied because the SDK's own timeout is unreliable.

## Dual-environment pattern (recommended for this user)
- Do NOT flip `terminal.backend` — process-global; would relocate subagents, cron, and the main agent together.
- Keep the local backend; drive the SDK directly from execute_code:
  ```python
  from sandbox-backend import Daytona, CreateSandboxFromImageParams, Resources
  d = Daytona()  # reads DAYTONA_API_KEY from env
  sbx = d.create(CreateSandboxFromImageParams(
      image='nikolaik/python-nodejs:python3.11-nodejs20',
      resources=Resources(cpu=2, memory=4, disk=10)))
  r = sbx.process.exec("python3 -c 'print(6*7)'")
  # r.stdout == '42'; then sbx.stop() or d.delete(sbx) to tear down
  ```

## Why it matters on this box
The the host dataset refuses chmod/exec-bit ops (see memory); Daytona sandboxes run on remote infra with a normal filesystem, sidestepping local exec restrictions and the ephemeral /tmp.
