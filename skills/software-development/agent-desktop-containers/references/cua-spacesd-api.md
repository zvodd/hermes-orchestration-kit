# cua-spacesd API — the parts a client actually needs

One port (3211) serves gRPC, gRPC-Web, MCP (`/mcp`), the media WebSocket (`/media`), an HTML5
viewer (`/viewer/`) and a gRPC-Web API. No JSON/grpc-gateway endpoint exists — a JSON POST gets 400.

## Which token

- The bearer is the **Secret** (`workspace-cua-token`, key `token`):
  `kubectl -n <ns> get secret workspace-cua-token -o jsonpath='{.data.token}' | base64 -d`.
- **A token file written into the container at boot can be stale relative to that Secret.**
  `/run/cua/env-token` (mtime = pod start) diverged from the Secret's value — different sha256 — and
  produced `Unauthenticated: failed to query for service descriptor … missing or invalid bearer
  token`, which reads like a missing service or a broken client rather than a stale credential.
  Compare the two hashes before debugging the call itself.
- gRPC **reflection is enabled**, so `grpcurl -plaintext` works with no `.proto` and no generated
  stubs — the fastest way to prove the window plane from inside a workspace:
  `grpcurl -plaintext -H "authorization: Bearer $TOK" -d '{}' 127.0.0.1:3211 cua.env.v1.WindowsService/ListWindows`.

## gRPC-Web from a browser, no proxy

```
POST /cua.env.v1.StreamService/ListTargets
Content-Type: application/grpc-web+proto
x-grpc-web: 1
Authorization: Bearer <token>          # or a viewer ticket
body = 0x00 | uint32be(len) | protobuf
```

CORS is `*`. Responses are data frames (`0x00`) followed by a trailer frame (`0x80` here) carrying
`grpc-status` / `grpc-message`; failures can also arrive as HTTP headers. Smallest useful probe:
`include_windows=true` encodes as `08 01`.

**Use the binary `application/grpc-web` transport, not `application/grpc-web-text`.** The `-text`
variant wraps the frame in base64 and this server rejected or mangled it — probes came back
`malformed base64 request` or silently-empty window lists while the identical call over the binary
content-type returned real `ListWindows`/`ListTargets` data. That empty result masquerades as "the
daemon lost its windows", so if a probe returns nothing, retry the same body with the binary
content-type before concluding the session is desynced. (Node's `http` can POST binary; curl needs
`--data-binary`.)

**A zero-length DATA frame is a valid empty protobuf message** — a list response with every field at
its default (`ListWindows` with no windows at all). A parser that only collects frames with
`length > 0` then reports `HTTP 200 with no rpc message`, turning an empty list into a protocol
error; keep every `0x00` frame, including empty ones, and decode them as an empty message.

## Services worth knowing

| Service | Calls |
|---|---|
| `SystemService` | `GetCapabilities`, `CreateViewerTicket`, `Init`, `AttachRelay` |
| `WindowsService` | `ListWindows`, `WatchWindows`, `ActivateWindow`, `SetWindowBounds`, `Minimize/Maximize/Restore`, `CloseWindow{force}`, `LaunchApp` |
| `StreamService` | `ListTargets{include_windows}`, `OpenMedia`, `SetPreferences`, `RequestKeyframe`, `CloseMedia` |
| `ComputerService` | `GetClipboard`, `SetClipboard` — the clipboard lives HERE, not the media plane; the rcdp v2 spec moved `GetClipboard*`/`SetClipboard*` off the media socket into this gRPC service (check `protos/cua/env/v1/common.proto` for the exact message shapes). A hand-rolled client (`js/proto.js`/`api.js`) typically has NOT implemented this service yet — before promising a clipboard feature, confirm the codec exists or plan to add it. Chromium-served text copy from the guest is pull via `GetClipboard`; the browser's own `clipboard.write` ClipboardItem promise keeps it inside the user gesture. Images are roadmap-only unless the message shape proves otherwise. |
| `DriverService` / `/mcp` | the CUA driver's ~60 desktop automation tools |
| `ProcessService` | native guest command execution: stdin/stdout, PTY with resize, exit status and signals; separate from the GUI tool registry |
| `TunnelService` | authenticated WebSocket TCP forward to a guest port; not itself a terminal or a Unix-socket forward |

On the Talos workspace, check the running process service before building a shell bridge:
`kubectl -n desktop-pod exec deploy/workspace-cua -c workspace -- cua-spacesd doctor --token-file /run/secret/token --effects virtual --only process --timeout 12`.
Pass the token **file path**, not its contents; autodetection can return `Unauthenticated` despite a healthy running service. The checks exercise stdin echo, real PTY resize, exit status and signals; they do **not** establish session survival across client disconnects or access through an external proxy. Viewer tickets do not grant ProcessService access. Use a scoped controller outside the pod, not cluster credentials in the workspace.

A window is addressed by an opaque `WindowRef {id, epoch}`; native handles never cross the wire.

## OpenMedia

Request: `target{display_id | window{id,epoch}}`, `codecs[]`, `max_fps`, `max_dimension`,
`bitrate_kbps`, `policy` (`VIEW_ONLY` / `BACKGROUND_ONLY` / `ALLOW_ACTIVATION`), `audio`,
`ticket_ttl`. Response: `ticket`, `ws_path`, `media_session_id`, `codec`, `geometry`, `wire_version`.

- Media socket: `ws(s)://<host>/media` with subprotocols `["rcdp.v2", "cua.ticket.<ticket>"]` — the
ticket goes in the subprotocol, never the URL.
- Codecs: H.264 (Annex B, SPS/PPS on every keyframe, decoded with WebCodecs) and **BGRA** (raw, 4
bytes/pixel, no decoder needed) — the only options for a window target; PNG is not offered.
- `max_dimension` **above the window's own width makes a BGRA session emit zero frames**; keep it
below (e.g. 600 for an 818 px window) and bisect rather than guessing.
- First frame is a keyframe on attach; an idle target legitimately sends nothing afterwards.

## Media wire (rcdp v2)

Server speaks first: `hello` → `session_opened` → optional `audio_config`. Control frames are JSON
`{type, payload}`; video is a binary packet `u32be header_len | u32be payload_len | JSON descriptor |
payload`.

Input (the native path — prefer it over the pixel `action`):

```json
{"type":"interactive_input","payload":{"session_id":"…","first_sequence":1,
  "events":[{"kind":"pointer","phase":"down|move|up|cancel","button":"left|right|middle",
              "x_normalized":0.5,"y_normalized":0.5,"modifiers":[]}]}}
```

Normalized coordinates (0..1 inside the session frame) survive window moves and resizes, which the
pixel `action` (geometry epoch + frame sequence) does not. Other event kinds: `text_commit{text}`,
`key{key,state,modifiers,repeat}`, `scroll{x_normalized,y_normalized,delta_x,delta_y,phase,…}`.
Acknowledgements come back as `interactive_input_acknowledgement{through_sequence, delivered}`;
`delivered:true` means dispatched, not that the app reacted.

**Batch flushing: schedule the send when the queue was empty BEFORE the push**, not when exactly one
event is pending. Key bar buttons queue key-down + key-up together, so a `length === 1` test never
flushes and no key ever leaves the browser — while the single-event text path keeps working, which
makes the whole thing look like a server-side input bug.

## Close codes worth handling

| code | meaning | right reaction |
|---|---|---|
| `4410` | target gone (window closed or app exited) | return to the window list and refresh — never reconnect |
| `4401` | ticket invalid or expired | re-`OpenMedia` (mint a new ticket) |
| `4404` | media session closed | treat as a deliberate end |
| `4408` | idle timeout | reopen if the user is still on the screen |
| `4429` | too many attached sockets | drop one session before opening another |
| `1006` / `4500` | transport drop / server error | the only cases that deserve a backoff reconnect |

`SetWindowBounds` answers with the window's **actual** bounds, which may differ from the request
(the window manager or the app constrains it) — report that, and `RestoreWindow` first because a
maximized window ignores the resize.

## Viewer access

`/viewer/` does **not** accept the root token. Mint a scoped ticket:

```
SystemService/CreateViewerTicket {ttl, policy, clipboard, files_root, principal{id,displayName}}
  → {ticket, expiresAt, viewerPath: "/viewer/#ticket=…&files=…"}
```

The ticket rides the fragment (never sent to a server). The viewer requires a **secure context** —
over plain HTTP it fails codec negotiation rather than falling back cleanly.

## Agent driver

`/mcp` speaks MCP over HTTP with the same bearer token; ~60 tools including `list_windows`,
`get_window_state` (AT-SPI tree + screenshot), `click`/`double_click`/`right_click`/`drag`,
`type_text`, `press_key`, `launch_app`, `get_desktop_state`, `browser_*`. Ids do not cross the two
surfaces: `ListWindows` returns an opaque `WindowRef{id, epoch}`, while the driver's `window_id` is
the native (EWMH/X) id it prints from `list_windows` — resolve one to the other per call instead of
passing them interchangeably. Background (focus-free)
input needs a virtual master device that Xvfb cannot hot-add — the driver refuses and recommends
`delivery_mode:"foreground"`, which activates the window.

### Driving it with plain curl (no grpcurl in the image)

The workspace image very often has **no `grpcurl`**, so do not plan around it. `/mcp` is ordinary
HTTP + JSON-RPC and answers to curl:

```sh
curl -s -X POST 127.0.0.1:3211/mcp \
  -H "Authorization: Bearer $TOK" -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  --data-binary @/tmp/payload.json
```

- Body is `{"jsonrpc":"2.0","id":N,"method":"tools/call",
  "params":{"name":"<tool>","arguments":{…}}}`; `tools/list` returns each tool's `inputSchema`,
  which is how you discover argument names instead of guessing them.
- **Write the payload to a FILE and `--data-binary @file`.** Building JSON inline inside
  `kubectl exec … -- sh -c "curl … -d '…'"` mangles the escaping and comes back
  `-32700 Parse error` — which looks like a server fault and is entirely your quoting. `kubectl cp`
  the payload in, then reference it.
- Structured output arrives under `structuredContent` alongside a human-readable `content[].text`;
  parse the first `{…}` object so both plain-JSON and SSE-framed replies work.

### Reading a GUI app as text (no vision needed)

**`get_window_state` requires `pid`, not `window_id`** — passing `window_id` returns
`unknown argument window_id`. Get the pid from `list_windows` (it prints `pid=` per window).

With `include_accessibility_tree: true` the whole UI comes back as an indented text tree of roles
and labels — buttons, entries, headings, and their state. This is how you inspect a GUI app
headlessly: you cannot see a screenshot, but you can read every control, so find the entry by its
label and drive it by identity rather than by coordinates.

- Each read mints a **snapshot id**, and the line `element_token for row [N] = <snapshot>:<N>` gives
you the addressing scheme: `"s0000000N:<row>"`. Pass that as `element_token` to `click`.
- **Snapshots invalidate.** The tree footer says so (`Invalidated snapshots s…: their
element_tokens are stale`) — re-snapshot immediately before each interaction instead of reusing a
  token from an earlier read, and expect row numbers to shift as the app's DOM changes.
- A large tree is truncated on a time budget (`⚠ PARTIAL TREE: the 1000 ms timeout_ms budget ran
  out`) — raise `timeout_ms` rather than concluding an element is absent.
- Driver acks are honest about being unverified (`effect: "unverifiable"`, "not verified — confirm
  with a screenshot"). Since you cannot screenshot, **confirm by re-reading the tree** and looking for
the effect (the message echoed, a new task titled with your text, a state change) — never by the
ack.

### Driving an Electron app

Electron/Chromium refuses X11 background injection outright (`Background delivery is not available:
Chromium/Electron does not accept pointer or keyboard input addressed to an occluded, unfocused
renderer`). Pass `delivery_mode:"foreground"` on `click`/`type_text`/`press_key`, and call
`bring_to_front` first. Foreground delivery **activates the window**, so a human watching the
desktop sees it move — say so when the owner asked you to work visibly rather than pretending the
driving is invisible.
