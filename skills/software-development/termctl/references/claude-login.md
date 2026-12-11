# One-time Claude Code login through termctl (footnote)

Only when a harness needs a browser sign-in and the session is not already logged in. Normal work never repeats this.

Proven 2026-11-05 (Claude Code 2.1.318, session `claude4`).

## Steps

1. Start: `termctl.py start "$HOME/.local/bin/claude" --id claude4 --rows 50 --cols 120`.
2. Clear first-run screens with `keys enter` until the login menu shows. Choose option 1 (subscription) with `keys enter`.
3. Read the OAuth URL from `screen` and join the wrapped lines. Give it to the user.
4. The code goes in without passing through chat. Two options:
   - Local: the user runs `termctl.py inbox --session claude4 --enter` and pastes the code on stdin, then Ctrl-D.
   - Remote browser: `proj_termctl/recipes/claude-login-form.sh start <id>` runs a one-time 127.0.0.1 form plus a cloudflared quick tunnel, and writes the link to a 600-mode file. `stop <id>` tears both down.
5. After submit: `keys enter` for "Login successful", `keys enter` for the security notice, then `keys down`, `keys enter` for "Yes, I trust this folder".
6. Stop the form and tunnel. Keep the session live.

## Rules

- Never print the token, link, or code into chat or logs.
- The sign-in `state` is tied to one live session. A restart needs a new URL.
- The form accepts one code, but stays reachable until stopped.
