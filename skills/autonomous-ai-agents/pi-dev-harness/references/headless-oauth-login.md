# Driving a pi OAuth login from a headless box

OAuth-model providers (ChatGPT Plus, and extension providers such as Gemini Code Assist)
are logged in from pi's own TUI, not from a shell command. On a server there is no browser
and no terminal, so both the TUI and the browser side have to be driven remotely.

## Which logins are shell-able

| Provider kind | Command | Notes |
|---|---|---|
| Built-in subscription (`openai-codex`) | `pi auth login openai-codex --no-browser` | prints a device URL + code, no TUI needed |
| Provider from `models.json` (`llm-gateway`, `neuralwatt`) | write `auth.json` directly | see SKILL.md |
| Provider registered by an **extension** | TUI `/login` only | `pi auth login <id>` answers `Unknown provider` and lists built-ins |

`pi auth login <id>` and `pi --list-models` are both served by the static registry plus
`models.json`. Extension providers are registered when a session starts, so neither command
sees them. Do not conclude the extension failed to load from a short model list — confirm
in the TUI startup listing (Extensions section) or by running `/login`.

## Device-code login (openai-codex)

```bash
terminal(command='HOME=$HOME script -qec "pi auth login openai-codex --no-browser" /dev/null > /tmp/pi-login.log 2>&1', background=True, pty=True)
```

Read the log, hand over `Open https://auth.openai.com/codex/device … code XXXX-XXXX`.
The code lives ~15 minutes. If it expires the process sits on "Waiting for
Authentication…" indefinitely — kill it by PID, relaunch, hand over the new code. Success
appends `Logged in to OpenAI Codex. Credentials saved to …/auth.json`.

## Browser / loopback OAuth (extension providers)

1. Start the TUI as a tracked pty process:
   `terminal(command='cd ~ && HOME=$HOME pi --no-session', background=true, pty=true)`
2. `process_manage submit "/login"`, then `""` (Enter) to pick *Sign in with an account*.
3. Move the provider cursor with raw escape bytes: `process_manage write "\x1b[B\x1b[B…"`
   (one `\x1b[B` per row down), then `submit ""`. The footer shows `(n/10)` and the
   highlighted name, which is how you confirm the row without seeing colour.
4. `process_manage log` the screen and lift the `https://accounts.google.com/…` URL out of
   it. Send it to the owner.
5. Identify the callback shape from the login screen *before* asking the owner for anything —
   the two need different instructions:
   - **Loopback** (`http://localhost:8085/oauth2callback`, or `http://127.0.0.1:<random>`):
     the redirect page cannot load on their machine, but the address bar still carries `code`
     and `state`.
   - **Code page** (`redirect_uri=https://antigravity.google/oauth-callback`, shown as a
     "Code page" link under the auth URL): the page renders a code, and pi's *Authorization
     code* prompt takes it with `process_manage submit "<code>"` — nothing has to reach the
     pi box, which is what makes this shape work headless.
6. For loopback, complete the callback where the listener actually is:
   `curl -s "http://localhost:8085/oauth2callback?state=…&code=…"` (paste the query string
   the owner returns verbatim). A bare GET returning HTTP 400 proves the listener is up
   before you spend the round trip.
7. Verify with `pi auth check --provider <id>` (static providers), or reopen `/login` and
   check the row no longer reads `not configured`, then `/model <provider>/<model>`.

## Extension candidates for the Google lane

| Package | Provider id | Login shape | State |
|---|---|---|---|
| `@justjoshn/pi-google-oauth-v2` | `google-oauth-v2` | *Google AI subscription*, code page | current pick — names the AI plan, spends plan quota, headless-safe |
| `@qraxiss/pi-gemini-auth` | `google-gemini-cli` | *Google Cloud Code Assist (Gemini CLI)*, loopback 8085 | works only through the curl path; its paste box rejects a valid code |
| `pi-geminicli-oauth` | — | — | published tarball misses a module its entrypoint imports; registers nothing |
| `pi-antigravity`, `@cortexkit/pi-antigravity-auth` | `antigravity` / `google` | own OAuth | Gemini + some Claude via Antigravity; async registration; heaviest terms risk |

## Pitfalls

- **Every attempt mints a new `state` + `code_challenge`.** An authorization URL from an
   earlier attempt is dead the moment the flow restarts; the owner has to click a fresh one.
   Do not reuse a code across attempts.
- **A paste box only helps if the plugin actually reads it.** On `@qraxiss/pi-gemini-auth` a
   bare code came back as `Failed to login … No authorization code received` even though the
   code was valid — that flow only consumes its loopback callback, so curl it instead.
   Code-page plugins (`google-oauth-v2`) are built around the paste and are the ones to
   prefer headless.
- **A package listed by `pi list` can still be broken.** One published Gemini extension
   imported `./src/stream`, which was absent from its own tarball, so the provider never
   registered. Before blaming config, list the package contents and check its imports
   resolve (`grep -o 'from "\./[^\"]*"' src/index.ts`).
- **Extension registration can be asynchronous.** Some providers register from inside an
   async factory (vault/account setup), so they appear only after startup completes — a
   pre-flight `--list-models` is not evidence either way.
- **Uninstall a failed experiment before installing the next candidate** (`pi remove
   npm:<pkg>`); two extensions claiming the same provider id fight over the catalog.
