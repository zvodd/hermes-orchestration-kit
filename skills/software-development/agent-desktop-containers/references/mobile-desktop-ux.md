# Mobile client for a remote desktop — the interaction model

A phone is ~390 px wide; the remote window is 800–1300 px. Everything below follows from that.

## Rule 1 — view gestures never click

Panning, pinching and scrolling are how you navigate; if any of them can also emit a click, every
adjustment mis-clicks the app underneath. The incidents that teach this: double-tap-to-zoom fires
a click on the first tap; a 3-pixel jitter still counts as a tap.

| gesture | effect |
|---|---|
| tap (no movement, one finger) | click — or *place the aim point* in aim mode |
| pinch (two fingers at any point in the gesture) | zoom only, **zero** pointer events |
| drag beyond a real slop (~12 px) | pan when zoomed / scroll when fitted, never a click |
| long press (~550 ms, no movement) | right click |

Mark a gesture "multi" the moment a second finger appears and never emit a click for it, even if one
finger lifts first.

## Rule 2 — an aim mode is the precision path

Tap positions a crosshair (image-space coordinates, e.g. normalized), and explicit toolbar buttons
commit `click` / `right` / `2×` at that point. This is the only reliable way to hit small targets
without a trackpad. Two details that matter:

- Re-project the crosshair whenever the transform changes, or it drifts off the image after zoom/pan.
- Also send a `pointer move` to the guest at the aim point: the application's own hover/cursor state
then shows where the click will land — far better feedback than a private overlay.

## Rule 3 — zoom is safe only if the input mapping survives it

CSS `transform: scale()` on the canvas is fine **when taps are mapped through
`getBoundingClientRect()`**, because the rect already includes the transform. Never rewrite the
canvas's backing size or the app's coordinate state to fake a zoom. Verify by aiming off-centre,
zooming, and reading the marker's rect back.

## Rule 4 — resize the remote window instead of magnifying it

Presets that call `SetWindowBounds` (`phone 412×800`, `phone wide 800×412`, `1024×700`, `1280×800`,
`maximise`) beat pinch-zoom because the application re-lays-out for the phone: 664 px in a 390 px
viewport is ~0.59× and readable, versus a 1280 px window at ~0.30×.

- Restore first: a **maximized** window silently ignores `SetWindowBounds`.
- Applications enforce minimums (Electron/Chromium apps commonly refuse to go below ~650 px
  wide); report the size you actually got, don't claim the preset.
- Refit (zoom = 1) after a resize, and reopen/refresh the stream because geometry changed.

## Rule 5 — scrolling is geometry, with a manual override

Cheap version (ship it first): a `scroll:window | scroll:local` toggle — one-finger drags either go
to the guest or stay local; pinch/pan stay local in both modes.

Better version worth building next: decide per axis by geometry — if the window at the current zoom
is larger than the viewport on that axis, the drag pans locally and hands the remaining motion to
the guest scroll when the pan reaches the edge; if it already fits, the drag goes straight to the
guest. Keep the toggle as the override for canvas/map/terminal apps.

## Rule 6 — the list is stale the moment it is rendered, and a session can end without the user

A window list holds opaque refs (id + epoch). Between render and tap the user closes every window
and opens new ones, so a card can point at a target that no longer exists. Opening it yields a media
session for a dead target: black canvas, no error, no way forward — reported as "clicking a window
gets me into a bugged state".

- **Re-read the list on every tap**, look the id up again, and use the freshest epoch. If the id is
gone, refuse with a message and re-render — do not open the stream.
- **Single-flight the open.** A double tap must not create two sessions; one `opening` flag is enough.
- **Watchdog the first frame.** If nothing decodes within ~8 s, say so and return to the list. Track
  a `framesSeen` flag, not the canvas size — a canvas is 300x150 before frame one, so a geometry test
  always passes.
- On the transport's "target gone" close code, return to the window list and refresh it; reserve
  reconnect loops for transient network loss. Never leave a dead canvas on screen.

## Rule 7 — the same client has to serve a desktop browser

A viewer gets opened on a phone *and* on a laptop; if only the phone case is designed, the desktop
one produces an immediate "the video is stuck at the wrong size, all black border" report.

- **Hide the touch-only rows on a fine pointer.** An on-screen key bar plus a text field cost ~230 px
  of a 577 px-tall browser window — most of the size the owner thinks is missing. Gate them on
  `matchMedia("(pointer: coarse)")` and keep one `⌨` toggle to bring them back.
- **Fit is not "stuck", but it reads that way.** A fitted canvas is always smaller than its buffer
  unless the window exactly matches the viewport. Print the truth beside the zoom factor —
  `1.0× 64%`, where the percentage is CSS width ÷ canvas buffer width — so "my 1024×700 window
  renders 658 px wide" answers itself.
- **Ship an explicit `fill` control** (fit ⇄ fill the viewport width). On a wide screen showing a
  portrait-ish remote window, fit leaves half the width as black bars.
- **A mouse drag must pan when zoomed.** Otherwise the drag is forwarded to the guest as a pointer
  drag, the view never moves, and both `fill` and zoom become useless on desktop. Click with no
  movement still clicks; movement past a few px pans.
- Re-clamp on a `ResizeObserver` of the viewport so resizing the browser window does not leave the
  image off-centre or out of bounds.

## Rule 8 — the client is a hub, not a stream

The moment there is more than one workspace, the entry screen is a **list of saved connections**,
not a connect form. Each entry is `(label, host, token)` persisted client-side; tapping one opens the
picker and **nothing streams** — a list of ten workspaces costs ten local rows and no server session.
Back-out is a first-class path (stream → picker → workspaces) and every step up closes the media
session first, so switching never leaves a stream running in the background.

- **Put the whole desktop in the picker as the first entry**, above the window list. It is the only
  way to reach dialogs, menus, tray and override-redirect surfaces that never appear in
  `ListWindows`. Make it survive an empty list: an empty-list branch that rewrites `innerHTML` wipes
  the desktop card that was just appended above it.
- Default a blank label to the host, otherwise the list shows a URL where a name belongs.
- Keep the connect form as "add a workspace" and give it a back button to the list; a handoff link
  should land the user past the list, not on a form with the fields filled in.

## Rule 9 — modifiers need a latch, and a desktop keeps its keyboard

A phone has no modifier keys, and a sticky toggle that silently applies to some later action is
worse than none. Two states, visually distinct:

- **tap = arm**: applies to the next action only, then clears;
- **long press (~450 ms) = lock**: sticky until tapped again (for Ctrl-drag, Shift-select).
- Merge **three** sources when building the `modifiers` array: locked, armed, and whatever the caller
  passes for this specific action. A model that merges only two silently drops the armed set — the
  key goes out with `modifiers: []` while the button is plainly lit.
- **`text_commit` carries no modifiers.** With any modifier active, send one `key` event per
  character instead (`space` for a space); otherwise Ctrl+C typed as text does nothing at all.
- Pointer actions carry modifiers too — modifier-click and right-click ride the same pointer request.
- On a real keyboard, forward `keydown`/`keyup` when the canvas has focus and the event target is not
  an input: `text_commit` for printable characters with no ctrl/meta/alt, `key` events otherwise,
  merged with the browser's own modifier state.

## Chrome details that get complained about

- One fixed-height status line (tabular numbers, ellipsis, write the DOM only when the text changed).
  A 1 Hz ticker writing a long string flashes and steals viewport.
- `user-select:none` on buttons/toolbars/menus and `-webkit-tap-highlight-color: transparent` — a
  phone UI must not select button labels.
- Keep destructive/structural actions (close, resize) explicit buttons, not gestures.
