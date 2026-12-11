// deskview app: connect screen → window carousel → single-window viewer.
// Mobile-first, no frameworks; every protocol error is loud on-screen.

import { SpacesdApi } from "./api.js";
import { MediaStream } from "./media.js";
import { CODEC_H264, CODEC_BGRA, POLICY_ALLOW_ACTIVATION } from "./rcdp.js";
import { attachInput, createLoupe } from "./pointer.js";
import { createClipboard, clipboardCaps, browserPhoneClipboard } from "./clipboard.js";

const $ = (id) => document.getElementById(id);
/** The gesture engine's wiring (js/pointer.js); created once the stream DOM exists. */
let input = null;

const MAX_FPS = 24, MAX_DIMENSION = 1280, BITRATE_KBPS = 6000;
// Raw frames are ~4 bytes per pixel: keep the plate small and slow on http.
// maxDimension MUST be below the window width: measured on cua-spacesd 0.8.0, a BGRA
// session at maxDimension 900 against an 818px-wide window emits ZERO frames
// (600 works). Keep it small — this is a phone fallback anyway.
const INSECURE_FPS = 3, INSECURE_DIMENSION = 600;

const state = {
  look: false,                  // Look mode: one finger pans the camera, nothing reaches the guest
  guestWidth: 0,                // native width of the streamed target (scroll notch scale)
  // The origin you loaded from decides what the host field should be: an
  // https page talks to the edge (H.264), an http page (netbird name/IP) has to
  // talk to the NodePort directly, because the edge only speaks TLS.
  // No hardcoded default: the handoff link carries the host, and a page that
  // guesses one silently talks to the wrong workspace.
  host: localStorage.getItem("deskview.host") ?? "",
  token: localStorage.getItem("deskview.token") ?? "",
  api: null,
  stream: null,                 // live MediaStream
  windows: [],                  // last ListWindows
  current: null,                // WindowRef of the streamed window
  session: null,                // {mediaSessionId,...}
  reconnect: {attempt: 0, timer: null, want: null},
  clipCaps: clipboardCaps([]),  // from GetCapabilities at connect
};

// ---------------------------------------------------------------- screens

function show(name) {
  for (const id of ["connections", "connect", "windows", "stream"]) {
    $(`screen-${id}`).classList.toggle("hidden", id !== name);
  }
  $("picker-back").classList.toggle("hidden", !state.stream);          // back only exists with a live stream
  if (name !== "stream") { setLook(false); closeClipSheet(); }         // neither survives leaving the stream
  input?.sheet(name !== "stream");                                     // covered stream: release-all, suspend
}

function status(text, isProblem = false) {
  const el = $("stream-status");
  el.textContent = text;
  el.classList.toggle("bad", isProblem);
  el.classList.toggle("good", !isProblem && text.startsWith("Streaming"));
}

function setError(screenId, text) {
  const el = $(`err-${screenId}`);
  el.textContent = text;
  el.classList.toggle("hidden", !text);
}

// ---------------------------------------------------------------- connect

// ---------------------------------------------------------------- workspaces
// A connection is a saved (label, host, token). Connecting opens the picker; it
// does NOT open a stream, so a list of ten workspaces costs ten rows in
// localStorage and nothing on the server side.
const CONN_KEY = "deskview.connections";
function loadConnections() {
  try { return JSON.parse(localStorage.getItem(CONN_KEY) || "[]"); } catch { return []; }
}
function saveConnection(entry) {
  const list = loadConnections().filter(c => c.host !== entry.host);
  list.unshift({...entry, at: Date.now()});
  localStorage.setItem(CONN_KEY, JSON.stringify(list.slice(0, 20)));
}
function forgetConnection(host) {
  localStorage.setItem(CONN_KEY, JSON.stringify(loadConnections().filter(c => c.host !== host)));
  renderConnections();
}
function renderConnections() {
  const list = loadConnections();
  const el = $("connection-list");
  el.innerHTML = "";
  if (!list.length) {
    el.innerHTML = `<p class="note">no workspaces yet — add the host and token of one.</p>`;
    return;
  }
  for (const conn of list) {
    const card = document.createElement("button");
    card.className = "card";
    card.type = "button";
    card.innerHTML = `<span class="app">${esc(conn.label || conn.host)}</span>` +
                     `<span class="title">${esc(conn.host)}</span>` +
                     `<span class="host">${conn.token ? "token saved" : "no token"}</span>`;
    card.addEventListener("click", () => connectTo(conn));
    const forget = document.createElement("button");
    forget.type = "button";
    forget.className = "secondary";
    forget.textContent = "forget";
    forget.style.cssText = "margin-top:6px;padding:4px 10px;font-size:12px";
    forget.addEventListener("click", (event) => {
      event.stopPropagation();
      forgetConnection(conn.host);
    });
    const row = document.createElement("div");
    row.style.cssText = "display:flex;flex-direction:column;gap:2px;margin-bottom:10px";
    row.append(card, forget);
    el.append(row);
  }
}

async function connectTo({host, token, label}) {
  $("host").value = host;
  $("token").value = token || "";
  $("label").value = label || "";
  $("connect-form").requestSubmit();
}

$("add-connection").addEventListener("click", () => {
  $("connect-title").textContent = "add a workspace";
  $("host").value = state.host;
  $("token").value = state.token;
  $("label").value = "";
  setError("connect", "");
  show("connect");
});
$("connect-back").addEventListener("click", () => { setError("connect", ""); show("connections"); });

$("connect-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  setError("connect", "");
  const host = $("host").value.trim().replace(/\/$/, "");
  const token = $("token").value.trim();
  if (!host || !token) return setError("connect", "host and token are both required");
  // H.264 needs WebCodecs, which needs a secure context. On a plain-http page
  // (e.g. http://<node>:31080 on the LAN/overlay) we still allow it: the session is
  // opened with raw BGRA frames instead, at a much lower frame rate.
  const securePage = window.isSecureContext;
  if (!/^https:/.test(host) && securePage) {
    return setError("connect", "host must be an https:// origin (WebCodecs needs a secure context)");
  }
  if (!/^https:/.test(host) && !securePage) {
    setError("connect", "insecure origin: raw BGRA frames at 3 fps (no H.264 without HTTPS)");
  }
  state.host = host; state.token = token;
  localStorage.setItem("deskview.host", host);
  localStorage.setItem("deskview.token", token);
  state.api = new SpacesdApi(host, token);
  $("connect-btn").disabled = true;
  setError("connect", "checking… (health / GetCapabilities)");
  try {
    const caps = await state.api.getCapabilities();
    const supported = caps.features.filter(f => f.supported).map(f => f.name);
    const needed = ["window_stream", "desktop_stream"].filter(n => !supported.includes(n));
    if (needed.length) {
      return setError("connect", `server ${caps.version} protocol ${caps.protocolVersion}.${caps.protocolRevision} lacks: ${needed.join(", ")}`);
    }
    state.clipCaps = clipboardCaps(caps.features);
    saveConnection({label: $("label").value.trim(), host, token});
    setError("connect", `ok: cua-spacesd ${caps.version}, protocol ${caps.protocolVersion}.${caps.protocolRevision} — listing windows…`);
    await refreshWindows();
    show("windows");
  } catch (error) {
    setError("connect", `connect failed: ${error.message}`);
  } finally {
    $("connect-btn").disabled = false;
  }
});

// ---------------------------------------------------------------- windows

const KEEP_KINDS = new Set([1, 2, 3, undefined, 0]);          // STANDARD, DIALOG, PANEL, unknown
function sensibleWindows(windows) {
  return windows.filter(w => w.ref?.id
    && (!Number.isInteger(w.kind) || KEEP_KINDS.has(w.kind))      // no tooltips/menus/system/phantom
    && w.bounds && w.bounds.width >= 160 && w.bounds.height >= 80 // skip tiny/tooltip-class
    && w.state !== 5                                             // skip hidden
    && w.onScreen !== false);
}

async function refreshWindows() {
  const response = await state.api.listWindows();
  state.windows = response.windows;
  renderWindows();
}

function esc(text) {
  return text.replace(/[&<>"']/g, c => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[c]));
}

function renderWindows() {
  const list = sensibleWindows(state.windows);
  $("window-count").textContent = `${list.length} window${list.length === 1 ? "" : "s"}`;
  const el = $("window-list");
  el.innerHTML = "";
  // The whole desktop is a first-class target — handy when the window you want
  // is a dialog, a menu or an override-redirect surface that is not listed.
  const desktop = document.createElement("button");
  desktop.className = "card";
  desktop.type = "button";
  desktop.innerHTML = `<span class="app">DESKTOP</span>` +
    `<span class="title">whole screen (all windows at once)</span>` +
    `<span class="size">stream the display instead of one window</span>`;
  desktop.addEventListener("click", () => openDesktop());
  el.append(desktop);
  if (!list.length) {
    const note = document.createElement("p");
    note.className = "note";
    note.textContent = "no streamable windows; press refresh — the desktop is always available";
    el.append(note);                       // keep the DESKTOP card above it
    return;
  }
  for (const w of list) {
    const card = document.createElement("button");
    card.className = "card";
    card.dataset.ref = w.ref.id;
    card.innerHTML =
      `<span class="app">${esc(w.app?.name || "app")}</span>` +
      `<span class="title">${esc(truncate(w.title || "(untitled)", 60))}</span>` +
      `<span class="size">${Math.round(w.bounds?.x ?? 0)},${Math.round(w.bounds?.y ?? 0)} · ` +
      `${Math.round(w.bounds?.width ?? 0)}×${Math.round(w.bounds?.height ?? 0)}${w.focused ? " · focused" : ""}</span>`;
    card.addEventListener("click", () => openWindow(w.ref, w.title));
    el.append(card);
  }
}

const truncate = (text, n) => (text.length > n ? `${text.slice(0, n - 1)}…` : text);

$("refresh-windows").addEventListener("click", () => refreshWindows().catch(e => {
  setError("windows", `list failed: ${e.message}`);
  setTimeout(() => setError("windows", ""), 4000);
}));

// ---------------------------------------------------------------- open/close

async function closeCurrentSession() {
  state.reconnect.want = null;                                                // cancel pending reconnects
  if (state.reconnect.timer) { clearTimeout(state.reconnect.timer); state.reconnect.timer = null; }
  const session = state.session;
  state.session = null;
  input?.stream(false);                                                       // release-all while the socket is up
  state.stream?.flushInput();                                                 // …and send it before the socket goes
  if (state.stream) { state.stream.die(); state.stream = null; }
  if (session?.mediaSessionId && state.api) {
    try { await state.api.closeMedia(session.mediaSessionId); }
    catch (e) { if (e.kind !== "network") void e; }                           // best effort on switch
  }
  state.current = null;
}


// A raw (BGRA) session stops emitting frames when maxDimension is >= the window's
// own width, and it is the only codec available on a plain-http origin. So the cap
// must be the largest value strictly below the window width — a fixed 600 was why
// a 1024x700 window arrived as a squashed 600x410 stream on desktop.
function rawDimensionCap(bounds) {
  const width = Math.floor(bounds?.width || 0);
  const requested = Number(new URLSearchParams(location.search).get("dim")) || 0;
  if (requested > 0) return Math.min(requested, width ? width - 1 : requested);
  if (width > 0) return Math.max(360, Math.min(1000, width - 1));
  return INSECURE_DIMENSION;
}

async function openMediaFor(target, titleText, bounds) {                      // {windowRef | displayId}
  await closeCurrentSession();
  const api = state.api;
  const open = await api.openMedia({
    ...(target.windowRef ? {windowRef: target.windowRef} : {displayId: target.displayId}),
    codecs: [window.isSecureContext ? CODEC_H264 : CODEC_BGRA],
    maxFps: window.isSecureContext ? MAX_FPS : INSECURE_FPS,
    maxDimension: window.isSecureContext ? MAX_DIMENSION : rawDimensionCap(bounds),
    bitrateKbps: BITRATE_KBPS,
    policy: POLICY_ALLOW_ACTIVATION,                                          // input goes over the media plane
    disableVideo: false
  });
  state.session = open;
  state.current = target.windowRef ?? null;
  state.target = target;                                        // reconnect dedupes with this
  state.targetTitle = titleText;
  const scheme = state.host.startsWith("https") ? "wss" : "ws";
  const wsUrl = `${scheme}://${new URL(state.host).host}/media`;
  status(`opening ${open.mediaSessionId}…`);
  state.stream = new MediaStream({
    canvas: $("video"),
    wsUrl,
    ticket: open.ticket,
    sessionId: open.mediaSessionId,
    onStatus: (text, bad) => status(text, bad),
    onAction: reportAction,
    onLive: reportLive,
    onEnded: handleEnded,
    onFirstFrame: () => {
      state.framesSeen = true;
      if (state.frameWatchdog) { clearTimeout(state.frameWatchdog); state.frameWatchdog = null; }
    },
  });
  state.guestWidth = Math.round(bounds?.width || 0);
  $("alttab-key")?.classList.toggle("hidden", !target.displayId);    // guest Alt-Tab only means something on the desktop
  input?.stream(true);
  $("stream-title").textContent = truncate(titleText ?? "", 42);
  show("stream");
  // If nothing decodes in 8 s the target is dead even though OpenMedia succeeded.
  state.framesSeen = false;
  if (state.frameWatchdog) clearTimeout(state.frameWatchdog);
  state.frameWatchdog = setTimeout(() => {
    if (state.framesSeen) return;                          // a canvas is 300x150 before frame 1
    status("no frames from that window — it may have closed", true);
    setTimeout(() => backToPicker("returned to the window list"), 2500);
  }, 8000);
}

async function reportAction(kind, delivered, error) {
  const el = $("action-status");
  const at = new Date().toLocaleTimeString();
  el.textContent = `${kind}: ${delivered ? "delivered" : `FAILED${error ? ` (${error})` : ""}`}`;
  el.classList.toggle("bad", !delivered);
  el.dataset.stamp = at;                                                      // newest action wins
  setTimeout(() => { if (el.dataset.stamp === at) el.textContent = ""; }, 4000);
}

// Keep it to one short, fixed-width-ish line: this redraws every second and a
// wide, re-wrapping string is what made the bar flash and eat the viewport.
function reportLive({fps, bitrateKbps, targetIdle}) {
  const f = fps === undefined ? "" : `${Math.round(fps)}fps`;
  const k = bitrateKbps > 0 ? `${Math.round(bitrateKbps / 1000)}M` : "";
  const idle = targetIdle ? "·idle" : "";
  const text = [f, k, idle].filter(Boolean).join(" ");
  const el = $("live-indicator");
  if (el.textContent !== text) el.textContent = text;
  updateScaleLabel();                                        // stream size is known after frame 1          // no DOM write, no reflow
}

// ---------------------------------------------------------------- reconnect

// 4410 = target gone (window closed / app exited). Reconnecting to it would loop
// forever, so go back to the window list instead; anything else is transient.
function handleEnded(code, reason) {
  if (code === 4410) { backToPicker("window closed"); return; }
  queueReconnect(code, reason);
}

function queueReconnect(code, reason) {
  if (!state.session || code === 1000) return;                                // deliberate exit
  const session = state.session;                                              // keep planning around it
  input?.stream(false);
  setLook(false);
  state.session = null;
  state.stream?.die();                                                        // stop its timers + decoder (was leaked)
  state.stream = null;
  state.reconnect.attempt += 1;
  const delay = Math.min(10000, 1000 * 2 ** Math.min(4, state.reconnect.attempt - 1));
  status(`reconnecting in ${delay / 1000}s (${reason}, attempt ${state.reconnect.attempt})…`);
  state.reconnect.want = session;
  state.reconnect.timer = setTimeout(() => reopenAfterDrop(), delay);
}

async function reopenAfterDrop() {
  state.reconnect.timer = null;
  if (!state.reconnect.want) return;
  const previous = state.reconnect.want;
  state.reconnect.want = null;
  try {
    // A dropped socket releases nothing: Ctrl, Shift and button 1 stayed down in
    // the guest 9.5 s after the socket closed, and CloseMedia released them all
    // (probes.md §1, "Stuck state on drop"). So the old session is closed first;
    // a network failure here throws and the whole step is retried.
    if (previous?.mediaSessionId) await state.api.closeMedia(previous.mediaSessionId);
    const target = state.target ?? {windowRef: previous};
    if (target.windowRef) {
      await state.api.activateWindow(target.windowRef);                       // may have been stolen
    }
    await openMediaFor(target, state.targetTitle);
    state.reconnect.attempt = 0;
  } catch (error) {
    status(`reconnect failed: ${error.message}`, true);
    state.reconnect.want = previous;
    state.reconnect.attempt += 1;
    state.reconnect.timer = setTimeout(() => reopenAfterDrop(),
      Math.min(10000, 1000 * 2 ** Math.min(4, state.reconnect.attempt - 1)));
  }
}

// ---------------------------------------------------------------- stream controls

let opening = false;
async function openWindow(ref, title) {
  if (opening) return;                       // a double tap must not open two sessions
  opening = true;
  let freshList = null;
  try {
    setError("windows", "");
    // The list on screen can be stale (a window closed after it was rendered).
    // Re-read it and use the freshest ref, or refuse instead of opening a dead one.
    try {
      const response = await state.api.listWindows();
      state.windows = response.windows;
      freshList = sensibleWindows(response.windows);
    } catch { /* offline: keep going with the ref we were given */ }
    if (freshList) {
      const match = freshList.find(w => w.ref?.id === ref.id);
      if (!match) {
        renderWindows();
        setError("windows", "that window is gone — the list has been refreshed");
        setTimeout(() => setError("windows", ""), 5000);
        return;
      }
      ref = match.ref;                       // freshest epoch for the same window
    }
    const activated = await state.api.activateWindow(ref);                    // focus so clicks land
    const titleText = activated?.window?.title ?? title;
    const bounds = activated?.window?.bounds
      ?? state.windows?.find(w => w.ref?.id === ref.id)?.bounds;
    await openMediaFor({windowRef: ref}, titleText, bounds);
  } catch (error) {
    setError("windows", `failed to open window: ${error.message}`);
    setTimeout(() => setError("windows", ""), 5000);
    try {
      const response = await state.api.listWindows();
      state.windows = response.windows;
      renderWindows();
    } catch { /* leave the list as it is */ }
  } finally {
    opening = false;
  }
}

$("desktop-btn").addEventListener("click", async () => {
  try {
    await openMediaFor({displayId: "primary"}, "desktop");
  } catch (error) {
    status(`desktop open failed: ${error.message}`, true);
  }
});

$("windows-btn").addEventListener("click", () => openPicker());
$("conns-back").addEventListener("click", async () => {
  await closeCurrentSession();
  renderConnections();
  show("connections");
});
$("home-btn").addEventListener("click", async () => {
  await closeCurrentSession();
  renderConnections();
  show("connections");
});

async function openDesktop() {
  if (opening) return;
  opening = true;
  try {
    await openMediaFor({displayId: "primary"}, "desktop");
  } catch (error) {
    setError("windows", `desktop failed: ${error.message}`);
    setTimeout(() => setError("windows", ""), 5000);
  } finally {
    opening = false;
  }
}
$("picker-back").addEventListener("click", () => show("stream"));

function openPicker() {
  refreshWindows().catch(e => setError("windows", `list failed: ${e.message}`));
  show("windows");
}

$("fullscreen-btn").addEventListener("click", async () => {
  try {
    if (document.fullscreenElement) {
      await document.exitFullscreen();
      try { screen.orientation?.unlock?.(); } catch { status("orientation unlock unavailable", true); }
      $("fullscreen-btn").textContent = "⛶";
    } else {
      await document.documentElement.requestFullscreen?.();
      try { await screen.orientation?.lock?.("landscape"); $("fullscreen-btn").textContent = "经验"; }
      catch { status("fullscreen granted; orientation lock unsupported", true); }
      $("fullscreen-btn").textContent = "◱";
    }
  } catch (error) {
    status(`fullscreen: ${error.message}`, true);
  }
});

$("disconnect-btn").addEventListener("click", () => { closeCurrentSession().then(() => show("windows")); });

// ---------------------------------------------------------------- input wiring

const video = $("video");

// ---------------------------------------------------------------- zoom / pan
// A remote window is often wider than the phone (1280px into ~390px), so the
// canvas is letterboxed at "fit" and scale is a pure CSS transform here. Input
// mapping goes through getBoundingClientRect(), which already reflects the
// transform, so a tap lands on the right pixel at ANY zoom level.
const zoom = {scale: 1, tx: 0, ty: 0, min: 1, max: 6};

function updateScaleLabel() {
  const css = video.getBoundingClientRect().width || 1;
  const pct = Math.round((css / (video.width || 1)) * 100);
  const streamSize = video.width ? ` · ${video.width}×${video.height}` : "";
  $("zoom-label").textContent = `${zoom.scale.toFixed(1)}× ${pct}%${streamSize}`;
}

function applyZoom() {
  video.style.transform = `translate(${zoom.tx}px, ${zoom.ty}px) scale(${zoom.scale})`;
  // Show the real on-screen scale too: "1.0x (59%)" is what stops the "why is my
  // 1024x700 window only 600 px wide" surprise — it is being fitted, not broken.
  updateScaleLabel();
}
function setZoom(next, pinchCentre) {
  const before = zoom.scale;
  zoom.scale = Math.min(zoom.max, Math.max(zoom.min, next));
  if (zoom.scale === zoom.min) { zoom.tx = 0; zoom.ty = 0; }
  else if (pinchCentre) {                       // keep the pinch centre roughly still
    const k = 1 - zoom.scale / before;
    zoom.tx += (pinchCentre.x - $("video-wrap").clientWidth / 2) * k;
    zoom.ty += (pinchCentre.y - $("video-wrap").clientHeight / 2) * k;
  }
  clampPan();
  applyZoom();
}
function clampPan() {
  const wrap = $("video-wrap"), r = video.getBoundingClientRect();
  const maxX = Math.max(0, (r.width - wrap.clientWidth) / 2 + 8);
  const maxY = Math.max(0, (r.height - wrap.clientHeight) / 2 + 8);
  zoom.tx = Math.min(maxX, Math.max(-maxX, zoom.tx));
  zoom.ty = Math.min(maxY, Math.max(-maxY, zoom.ty));
}
/**
 * Apply a camera effect from the gesture engine: pan by (dx,dy), then scale by
 * `scale` keeping the screen point (cx,cy) fixed. The canvas is centred in the
 * wrap with transform-origin centre, so a point at offset u from the canvas
 * centre is drawn at C + t + s·u; keeping P fixed gives t' = (P−C)(1−k) + k·t.
 */
function applyCamera({dx, dy, scale, cx, cy}) {
  const r = $("video-wrap").getBoundingClientRect();
  const C = {x: r.left + r.width / 2, y: r.top + r.height / 2};
  zoom.tx += dx; zoom.ty += dy;
  const next = Math.min(zoom.max, Math.max(zoom.min, zoom.scale * scale));
  const k = next / zoom.scale;
  zoom.tx = (cx - C.x) * (1 - k) + k * zoom.tx;
  zoom.ty = (cy - C.y) * (1 - k) + k * zoom.ty;
  zoom.scale = next;
  if (zoom.scale === zoom.min) { zoom.tx = 0; zoom.ty = 0; }
  clampPan();
  applyZoom();
}
$("zoom-in").addEventListener("click", () => setZoom(zoom.scale * 1.5));
$("zoom-out").addEventListener("click", () => setZoom(zoom.scale / 1.5));
$("zoom-fit").addEventListener("click", () => setZoom(1));

video.title = "tap: click · drag: scroll · hold: aim, hold longer: right-click/drag · two fingers: zoom";

// One owner for every pointer on the stream surface (ux-design.md §8, R5):
// js/pointer.js feeds Pointer Events to the pure engine in js/gesture.js.
let rightClickHinted = false;
// Scroll notch size in guest px (one GTK notch ≈ 54 px; probes.md §2.2). Tunable
// on the device with ?notch=NN (remembered), until a settings sheet exists.
const notchPx = (() => {
  const fromUrl = Number(new URLSearchParams(location.search).get("notch"));
  try {
    if (fromUrl >= 5 && fromUrl <= 500) localStorage.setItem("deskview.notchPx", String(fromUrl));
    const saved = Number(localStorage.getItem("deskview.notchPx"));
    return saved >= 5 && saved <= 500 ? saved : 50;
  } catch { return fromUrl >= 5 && fromUrl <= 500 ? fromUrl : 50; }
})();
input = attachInput({
  surface: $("video-wrap"),
  canvas: video,
  getStream: () => state.stream,
  getCtx: () => ({look: state.look, zoomed: zoom.scale > 1.02, guestWidth: state.guestWidth}),
  camera: applyCamera,
  loupe: createLoupe(video),
  scrollSettings: () => ({notchPx}),
  onMods: paintMods,
  onNudge: (mods) => status(`${mods.map(m => MOD_LABEL[m]).join("+")} still held in the remote — tap the chip to release`, true),
  onEffect: (fx) => {
    // Owner decision (2026-11-14): context menus stay blind in window view; the
    // desktop view shows them. Say so once per session instead of switching streams.
    if (fx.t === "pointer" && fx.button === "right" && fx.phase === "up" && state.current && !rightClickHinted) {
      rightClickHinted = true;
      status("right-click sent — menus don't show in window view; open desktop to see them");
    }
  },
});
input.stream(false);                                       // nothing reaches a guest until a stream opens

// Window-size presets: resize the REMOTE window so it fits the phone instead of
// pinch-zooming an app that was laid out for 1280 px.
const SIZE_PRESETS = [
  ["phone · 412 × 800", 412, 800],
  ["phone tall · 380 × 860", 380, 860],
  ["phone wide · 800 × 412", 800, 412],
  ["1024 × 700", 1024, 700],
  ["1280 × 800", 1280, 800],
  ["maximise", 1272, 740],
];
const sizeMenu = $("size-menu");
for (const [label, width, height] of SIZE_PRESETS) {
  const b = document.createElement("button");
  b.type = "button"; b.textContent = label;
  b.addEventListener("click", () => { sizeMenu.classList.add("hidden"); resizeWindow(width, height); });
  sizeMenu.appendChild(b);
}
$("size-btn").addEventListener("click", () => sizeMenu.classList.toggle("hidden"));

// Look: one finger pans the camera and nothing reaches the guest (ux-design.md §3.3).
function setLook(on) {
  state.look = on;
  const b = $("look-btn");
  if (!b) return;
  b.classList.toggle("secondary", !on);
  b.setAttribute("aria-pressed", String(on));
}
$("look-btn").addEventListener("click", () => setLook(!state.look));

// Close the remote window and fall back to the picker (the stream's target is
// gone, so staying on a dead canvas would be a lie).
$("close-btn").addEventListener("click", async () => {
  if (!state.current || !state.api) return;
  status("closing window…");
  try {
    const result = await state.api.closeWindow(state.current, false);
    if (!result.closed) { status("the app kept the window open (unsaved changes?)", true); return; }
    await backToPicker("window closed");
  } catch (error) {
    status(`close failed: ${error.message}`, true);
  }
});

async function backToPicker(reason) {
  await closeCurrentSession();
  setZoom(1);
  show("windows");
  status(reason ?? "");
  try { await refreshWindows(); } catch { /* leave the stale list up */ }
}

async function resizeWindow(width, height) {
  if (!state.current || !state.api) return;
  status(`resizing to ${width}×${height}…`);
  try {
    // A maximized window ignores SetWindowBounds (measured: AutoClaw stayed
    // 1280x749 until it was restored first), so always restore before sizing.
    try { await state.api.restoreWindow(state.current); } catch { /* not maximized */ }
    const result = await state.api.setWindowBounds({
      windowRef: state.current, position: {x: 0, y: 0}, width, height,
    });
    const b = result?.window?.bounds;
    status(b ? `window is now ${Math.round(b.width)}×${Math.round(b.height)}` : "resized");
    setZoom(1);                                   // refit after the geometry change
    setTimeout(() => refreshWindows().catch(() => {}), 400);
  } catch (error) {
    status(`resize failed: ${error.message}`, true);
  }
}
video.addEventListener("contextmenu", (e) => e.preventDefault());

function sendText(text) {
  if (text) input.text(text);                    // the engine types keys instead when a modifier is active
}
$("text-send").addEventListener("click", () => {
  sendText($("text-field").value);
  $("text-field").value = "";
});
$("text-field").addEventListener("keydown", (e) => {
  if (e.key === "Enter") { sendText($("text-field").value); $("text-field").value = ""; e.preventDefault(); }
});
// ---------------------------------------------------------------- modifiers
// The register lives in the gesture engine (js/gesture.js): a chip tap arms the
// modifier for the next gesture or key, a second quick tap or a long press locks
// it, and a finger resting on the chip holds it for whatever the other hand does.
// The chips only report press/release and paint what the engine says.
const MOD_LABEL = {control: "Ctrl", alt: "Alt", shift: "Shift", meta: "⌘"};
function paintMods(mods) {
  for (const button of document.querySelectorAll("#mods-bar .mod")) {
    const m = mods[button.dataset.mod];
    if (!m) continue;
    button.classList.toggle("armed", m.latch === "ARMED");
    button.classList.toggle("locked", m.latch === "LOCKED");
    button.classList.toggle("held", m.held);
    button.setAttribute("aria-pressed", String(m.latch !== "OFF" || m.held));
  }
}
for (const button of document.querySelectorAll("#mods-bar .mod")) {
  const mod = button.dataset.mod;
  button.addEventListener("pointerdown", (event) => {
    try { button.setPointerCapture(event.pointerId); } catch { /* gone */ }
    input.chip(mod, "press");
  });
  button.addEventListener("pointerup", () => input.chip(mod, "release"));
  button.addEventListener("pointercancel", () => input.chip(mod, "release"));
  button.addEventListener("contextmenu", (event) => event.preventDefault());
}

// Key names are the probe-verified wire names (probes.md §2.4). Every key is a
// tap (down+up in one batch); ⌃C chords Control for that tap only.
const KEY_BAR = [
  ["enter", "⏎"], ["escape", "esc"], ["ctrl+c", "⌃C"], ["tab", "tab"],
  ["up", "▲"], ["down", "▼"], ["left", "◀"], ["right", "▶"]
];
for (const [key, label] of KEY_BAR) {
  const button = document.createElement("button");
  button.className = "key";
  button.type = "button";
  button.textContent = label;
  button.addEventListener("click", () => {
    if (key === "ctrl+c") input.key("c", ["control"]); else input.key(key);
  });
  $("key-bar").append(button);
}
{
  // Desktop Alt-Tab (ux-design §5): each tap is one more Tab with Alt held;
  // it commits 1.5 s after the last tap or on any other input.
  const button = document.createElement("button");
  button.className = "key hidden";
  button.id = "alttab-key";
  button.type = "button";
  button.textContent = "alt⇥";
  button.title = "Alt-Tab: tap again to step; lift and wait to switch";
  button.addEventListener("click", () => input.altTab());
  $("key-bar").append(button);
}
// hardware back / Esc closes the picker (back to the live stream)
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    if (state.stream && !$("screen-windows").classList.contains("hidden")) {
      show("stream");
      event.preventDefault();
    }
  }
});

$("host").value = state.host;
$("token").value = state.token;
show("connect");


// ---------------------------------------------------------------- desktop layout
// The key bar and the text field exist for phones. On a fine pointer they steal
// ~230 px of a 577 px-tall browser window, which is exactly why the video looked
// small and letterboxed on desktop. Hidden by default there, one tap to bring back.
const touchUI = window.matchMedia?.("(pointer: coarse)")?.matches ?? false;
function setTouchUI(visible) {
  $("stream-input").classList.toggle("hidden", !visible);
  $("key-bar").classList.toggle("hidden", !visible);
  $("kb-btn").textContent = visible ? "⌨" : "⌨";
  $("kb-btn").classList.toggle("secondary", !visible);
}
$("kb-btn").addEventListener("click", () =>
  setTouchUI($("stream-input").classList.contains("hidden")));
setTouchUI(touchUI);

// Fill the viewport width instead of letterboxing: useful on a wide screen with a
// portrait-ish remote window. Toggles between fit and fill-width.
$("fill-btn").addEventListener("click", () => {
  const wrap = $("video-wrap"), r = video.getBoundingClientRect();
  if (zoom.scale > 1.02) { setZoom(1); return; }
  const baseWidth = r.width / zoom.scale;                 // CSS width at fit
  setZoom(wrap.clientWidth / baseWidth);
});

// Keep the fit honest when the browser window changes size.
new ResizeObserver(() => { clampPan(); applyZoom(); }).observe($("video-wrap"));

// ---------------------------------------------------------------- handoff links
// Accept the credential from the fragment (`#host=…&token=…`) OR the query string
// (`?host=…&token=…`). Some in-app browsers (Telegram/WhatsApp webviews) drop or
// rewrite the fragment, which is why both are supported. Whichever is used, the
// URL is cleaned afterwards so the token is not left in the address bar/history.
// This MUST run after the connect-form listener is registered.
(function fromHandoffLink() {
  const fromHash = new URLSearchParams(location.hash.replace(/^#/, ""));
  const fromQuery = new URLSearchParams(location.search);
  const pick = (key) => fromHash.get(key) ?? fromQuery.get(key);
  const host = pick("host");
  const token = pick("token");
  if (!host && !token) return;
  state.handoff = true;                      // skip the home screen for this load
  if (host) $("host").value = host;
  if (token) $("token").value = token;
  history.replaceState(null, "", location.pathname);
  setError("connect", token ? "token applied from the link — connecting…" : "host applied from the link");
  if (!token) return;
  const form = document.getElementById("connect-form");
  if (form.requestSubmit) form.requestSubmit();
  else form.dispatchEvent(new Event("submit", {cancelable: true}));
  // If the auto-connect does not take us off this screen, say why instead of
  // leaving a filled-in form that looks like nothing happened.
  setTimeout(() => {
    if (!$("screen-connect").classList.contains("hidden")) {
      const shown = $("err-connect").textContent;
      setError("connect", `token from the link was applied, but connecting failed: ${shown || "no response"}`);
    }
  }, 8000);
})();


// ---------------------------------------------------------------- physical keys
// Physical keyboard → the engine. Modifier keys are pressed/released in the
// register (held in the guest only once used); ordinary keys are taps — the
// browser's own autorepeat produces further taps, so a lost key-up can never
// autorepeat in the guest (probes.md §1). Printable characters go as text, or as
// key taps when a modifier is active.
const MOD_KEYS = {Control: "control", Shift: "shift", Alt: "alt", Meta: "meta", OS: "meta"};
const NAMED_KEYS = {
  Enter: "enter", Escape: "escape", Tab: "tab", Backspace: "backspace", Delete: "delete", Insert: "insert",
  Home: "home", End: "end", PageUp: "pageup", PageDown: "pagedown",
  ArrowUp: "up", ArrowDown: "down", ArrowLeft: "left", ArrowRight: "right",
};
const CODE_KEYS = {Minus: "-", Equal: "=", BracketLeft: "[", BracketRight: "]", Backslash: "\\", Semicolon: ";",
                   Quote: "'", Comma: ",", Period: ".", Slash: "/", Backquote: "`", Space: "space"};
function codeKey(code) {
  if (/^Key[A-Z]$/.test(code)) return code.slice(3).toLowerCase();
  if (/^Digit[0-9]$/.test(code)) return code.slice(5);
  return CODE_KEYS[code];
}
function keyboardOwnsKeys() {
  if ($("screen-stream").classList.contains("hidden")) return false;
  const tag = document.activeElement?.tagName;
  return tag !== "INPUT" && tag !== "TEXTAREA";
}
document.addEventListener("keydown", (event) => {
  if (!keyboardOwnsKeys()) return;
  const mod = MOD_KEYS[event.key];
  if (mod) { input.modKey(mod, true); event.preventDefault(); return; }
  // The Menu key has no wire name (`menu`/`contextmenu` are rejected, probes.md
  // §2.4); Shift+F10 is the same request in GTK and Qt.
  if (event.key === "ContextMenu") { input.key("f10", ["shift"]); event.preventDefault(); return; }
  const named = NAMED_KEYS[event.key] ?? (/^F([1-9]|1[0-2])$/.test(event.key) ? event.key.toLowerCase() : null);
  if (named) { input.key(named); event.preventDefault(); return; }
  if (event.key.length === 1 || [...event.key].length === 1) {
    input.text(event.key, codeKey(event.code));
    event.preventDefault();
  }
  // Anything else (ContextMenu, Pause, media keys…) has no wire name: not sent.
});
document.addEventListener("keyup", (event) => {
  // Modifier releases are processed whatever has focus: a missed up would leave
  // the register (and maybe the guest) holding the key.
  const mod = MOD_KEYS[event.key];
  if (mod) input.modKey(mod, false);
});


// ---------------------------------------------------------------- boot
// Land on the workspace list when there is one; otherwise straight to the form
// (or let a #host=&token= handoff link drive the connect itself).
if (!state.handoff) {
  renderConnections();
  show(loadConnections().length ? "connections" : "connect");
}

// ---------------------------------------------------------------- toast
// One line, bottom of the stream; failures and results land here, not in a log.
// An optional action button runs inside its own tap (fresh user activation).
let toastTimer = null;
function toast(text, action) {
  $("toast-text").textContent = text;
  const button = $("toast-action");
  button.classList.toggle("hidden", !action);
  button.textContent = action?.label ?? "";
  button.onclick = action ? () => { hideToast(); action.run(); } : null;
  $("toast").classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(hideToast, action ? 12000 : 6000);
}
function hideToast() { $("toast").classList.add("hidden"); }

// ---------------------------------------------------------------- clipboard (ux-design §6)
// Two verbs in a small sheet. The sheet suspends gestures while it is open, so
// every verb closes it *first* (synchronously, still inside the tap) — the
// Ctrl+C / Ctrl+V the flows send would otherwise be dropped by the engine.
const clipboard = createClipboard({
  api: {getClipboard: () => state.api.getClipboard(), setClipboard: (c) => state.api.setClipboard(c)},
  input: {key: (k, w) => input.key(k, w), text: (t) => input.text(t)},
  phone: browserPhoneClipboard(),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  toast,
  caps: () => state.clipCaps,
});
function openClipSheet() {
  const caps = state.clipCaps;
  $("clip-verbs").classList.toggle("hidden", !caps.text);
  $("clip-reason").classList.toggle("hidden", caps.text);
  $("clip-reason").textContent = caps.text ? "" : `no clipboard access: ${caps.reason} — you can still type text into the remote.`;
  $("clip-manual").classList.toggle("hidden", caps.text);                 // without the RPC, typing is the fallback
  $("clip-send").classList.toggle("hidden", !caps.text);
  $("size-menu").classList.add("hidden");
  $("clip-sheet").classList.remove("hidden");
  input.sheet(true);                                                       // release-all, suspend gestures
}
function closeClipSheet() {
  if ($("clip-sheet").classList.contains("hidden")) return;
  $("clip-sheet").classList.add("hidden");
  $("clip-manual").classList.add("hidden");
  input?.sheet(false);
}
function showManualPaste() {
  openClipSheet();
  $("clip-manual").classList.remove("hidden");
  $("clip-text").focus();
}
$("clip-btn").addEventListener("click", () => {
  if ($("clip-sheet").classList.contains("hidden")) openClipSheet(); else closeClipSheet();
});
$("clip-close").addEventListener("click", closeClipSheet);
$("clip-copy").addEventListener("click", () => {
  closeClipSheet();
  clipboard.copyFromDesktop();                                             // writes the phone clipboard in this tap
});
$("clip-paste").addEventListener("click", () => {
  closeClipSheet();
  clipboard.pasteToDesktop().then((result) => { if (result === "manual") showManualPaste(); });
});
$("clip-send").addEventListener("click", () => {
  const text = $("clip-text").value;
  closeClipSheet();
  clipboard.pasteText(text).then((result) => { if (result === "pasted") $("clip-text").value = ""; });
});
$("clip-type").addEventListener("click", () => {
  const text = $("clip-text").value;
  closeClipSheet();
  clipboard.typeText(text);
  $("clip-text").value = "";
});
