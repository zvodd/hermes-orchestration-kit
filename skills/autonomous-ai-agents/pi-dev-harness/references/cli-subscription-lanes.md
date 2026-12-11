# Subscription lanes that run as a CLI, not a pi provider

When a provider exists only behind an OAuth subscription (Google AI Pro/Ultra today), pi
cannot use it: `google` is API-key only and the official `google-ai-plan` provider is still an
unmerged draft. The working shape is the vendor's own CLI, driven with its print mode.

## Which CLI

| CLI | Install | Footprint (apparent size) | Verdict |
|---|---|---|---|
| Antigravity CLI `agy` 1.5.23 | download `install.sh` from antigravity.google/cli/ into scratch, inspect, then `bash install.sh` | **274 MB** single static binary (`~/.local/bin/agy`) | **chosen** for the Google lane |
| Gemini CLI `@google/gemini-cli` 0.72.0 | `npm i -g --prefix ~/.local @google/gemini-cli` | **98 MB** (`~/.local/lib/node_modules/@google/gemini-cli`) | ~1/3 the size, but superseded — do not install it for a new lane |

Both end up at `~/.local/bin/<name>` with `HOME=$HOME`, and both drive the same
Code Assist backend with the same Google account. **Pick `agy`.** It is the client Google's
terms explicitly permit running as a tool or subagent (unmodified), it is where the Gemini CLI
documentation points users next, and its headless surface is the richer one
(`--output-format json|stream-json`, `--json-schema`, `acp`). The 176 MB saved by Gemini CLI
is not worth running the client that is being retired — the lighter-is-better answer cost a
round trip once already.

## Non-interactive use is not penalised

Neither CLI throttles or gates automation — print mode is a documented first-class surface,
not a workaround:

- Gemini CLI: `-p/--prompt` "run in non-interactive (headless) mode", plus
  `--approval-mode default|auto_edit|yolo|plan`, `--output-format json`, `--acp`,
  `-r/--resume`, `--list-sessions`.
- `agy`: `-p/--print`, `--output-format text|json|stream-json`, `--json-schema`,
  `--input-format stream-json`, `--dangerously-skip-permissions`, `--effort`,
  `--conversation`, and an `acp` subcommand (Agent Client Protocol over stdio).

So a PTY driver (`termctl`) is **not** needed for either. Reserve PTY-driving for harnesses
that gate automation behind an interactive UI.

## Auth: both accept a pasted code (headless-safe)

`agy`, first run: `Select login method:` → **1. Google OAuth** → it detects the remote session
and prints an `accounts.google.com` URL whose `redirect_uri` is
`https://antigravity.google/oauth-callback`. That page renders an alphanumeric code; paste it at
the `authorization code…` prompt. Headless runs afterwards reuse the cached credentials (no
terminal = `authentication required` error rather than a hang).

Gemini CLI, if it is ever used: trust-folder prompt → "How would you like to authenticate?"
→ **1. Sign in with Google** → URL whose `redirect_uri` is
`https://codeassist.google.com/authcode`, same paste-the-code shape.

Either way the owner's browser is the only external step: send one URL, receive one code, paste
it into the waiting pty. Do not try to replay the callback with curl — the code-assist
redirect is a web page, not a loopback listener.

## Capture the auth URL, never retype it

These URLs run 600–1500 characters, wrap across the pane, and carry percent-encoding. Retyping
one by eye silently corrupts it — the owner lands on an `invalid_request` page, the attempt is
burned, and nothing says which character broke. Ship the exact bytes.

Run the CLI in tmux at a wide size and read the pane back:

```bash
tmux kill-session -t agywork 2>/dev/null
tmux new-session -d -s agywork -x 220 -y 50 "cd <workdir> && HOME=$HOME agy"
tmux send-keys -t agywork Enter                 # pick "1. Google OAuth"
tmux capture-pane -pJ -t agywork                # -J joins the wrapped rows
```

Reassemble in Python rather than by hand — strip all whitespace, regex the URL, cut at the
trailing prose, write it to a file, and give the owner the text *and* the path:

```python
flat = re.sub(r'\s+', '', tmux_capture)
url = re.search(r'https://accounts\.google\.com/o/oauth2/auth\?\S+', flat).group(0)
url = url.split('Ifyou')[0]           # paging prose follows the URL in the pane
open('/…/auth-url.txt','w').write(url)
```

- **`script -qec … <logfile>` can leave a 0-byte log** when it is itself nested inside another
  pty; `tmux capture-pane` does not have that failure mode. Use tmux whenever the URL has to
  come out byte-exact.
- The waiting prompt is `authorization code…` inside the TUI: answer with
  `tmux send-keys -t <session> "<code>" Enter` — one write, never an empty Enter first.

## Pitfalls

- **Never send an empty Enter to the code prompt.** It counts as a failed attempt, the CLI
  prints a retry banner and mints a **new state** — the URL you already handed over dies and the
  owner has to authorize twice. Read the screen, then submit the code as one keystroke sequence.
- **Each attempt invalidates the previous URL.** One authorization round trip per attempt;
  re-read the live URL from the pty log before sending it.
- **The first run has two dialogs before auth**: trust-folder (1 = trust the folder) and auth
  method (1 = Sign in with Google). Confirm the auth dialog twice — the first Enter can only
  move the radio selection.
- **npm blocks `node-pty` install scripts** on a global CLI install
  (`npm warn install-scripts … node-pty`). The optional `@lydell/node-pty` prebuilds still
  install, so the shell tool works; if a PTY-backed feature misbehaves, reinstall with
  `--allow-scripts=@github/keytar,node-pty`.
- **Check quota before blaming the harness**: `agy usage` prints the account's quota, and
  `gemini --list-models` confirms what the plan actually serves.
