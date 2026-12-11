// @ts-check
// Gesture engine — a pure reducer: (state, event, ctx) → {state, effects}.
//
// No DOM, no timers, no sockets. The wiring layer (pointer.js) turns Pointer
// Events into `GestureEvent`s, feeds them here, and performs the returned
// `Effect`s (send to the guest, move the camera, show the loupe, schedule a
// wake-up). Design: docs/ux-design.md §2 and §8; wire truths: docs/probes.md §3.
//
// Time is carried by the events (`ev.t`, ms). Threshold transitions (AIM at
// 300 ms, ARMED at 650 ms) are applied by `advance()` before *every* event, so
// the outcome never depends on a timer firing on time; `tick` events exist only
// to wake the engine when no other input arrives (requested via `wake`).
//
// Coordinates: `x, y` are viewport CSS px (used for slop, distance, camera);
// `nx, ny` are guest-normalized (0..1 inside the stream; may be out of range —
// they are clamped before any guest effect, because one out-of-range value makes
// the server drop the whole batch).
//
// Modifiers are held keys, one mechanism (probes.md §3.1): the register emits
// `key <name> down` when a modifier is first *used* and `up` when it disengages,
// for ARMED, LOCKED and pressed (chip or physical key) alike. The `modifiers`
// attribute is never used — the server ignores it on pointers and rejects
// `alt`/`meta` there. Ordinary keys are always taps (down+up in one effect list).
//
// Scroll effects here are guest-px *travel*; the notch quantizer (stage 4)
// turns them into wire `scroll` events.

/** @typedef {"left"|"right"|"middle"} Button */
/** @typedef {"touch"|"mouse"|"pen"} PointerType */

/**
 * @typedef {{type:"down", id:number, t:number, x:number, y:number, nx:number, ny:number,
 *            pointerType:PointerType, button?:number, chrome?:boolean}} DownEvent
 * @typedef {{type:"move", id:number, t:number, x:number, y:number, nx:number, ny:number,
 *            pointerType?:PointerType}} MoveEvent
 * @typedef {{type:"up", id:number, t:number, x?:number, y?:number, nx?:number, ny?:number,
 *            button?:number}} UpEvent
 * @typedef {{type:"cancel", id:number, t:number}} CancelEvent
 * @typedef {{type:"tick", t:number}} TickEvent
 * @typedef {{type:"frame", t:number}} FrameEvent
 * @typedef {{type:"wheel", t:number, dx:number, dy:number, mode:number, nx:number, ny:number}} WheelEvent
 * @typedef {{type:"sheet", t:number, open:boolean}} SheetEvent
 * @typedef {{type:"stream", t:number, up:boolean}} StreamEvent
 * @typedef {{type:"blur", t:number}} BlurEvent
 * @typedef {{type:"chip", t:number, mod:Mod, op:"press"|"release"}} ChipEvent
 *           a finger on / off a modifier chip (tap, long-press lock and hold are decided here)
 * @typedef {{type:"modkey", t:number, mod:Mod, down:boolean}} ModKeyEvent
 *           a physical modifier key went down/up
 * @typedef {{type:"key", t:number, key:string, with?:Mod[]}} KeyEvent
 *           an ordinary key tap, by wire name; `with` = modifiers chorded for this tap only
 * @typedef {{type:"text", t:number, text:string, code?:string}} TextEvent
 *           typed text; `code` = wire key name of the physical key, when there is one
 * @typedef {{type:"alttab", t:number, shift?:boolean, done?:boolean}} AltTabEvent
 *           desktop Alt-Tab: hold Alt, tap Tab; commits on `done`, on idle, or on any other input
 * @typedef {DownEvent|MoveEvent|UpEvent|CancelEvent|TickEvent|FrameEvent|WheelEvent|
 *           SheetEvent|StreamEvent|BlurEvent|ChipEvent|ModKeyEvent|KeyEvent|TextEvent|AltTabEvent} GestureEvent
 */

/** Wire key names; also the order modifier downs are sent in (ups go in reverse). */
export const MODS = /** @type {const} */ (["control", "shift", "alt", "meta"]);
/** @typedef {typeof MODS[number]} Mod */

/**
 * Effects. Guest effects (`pointer`, `scroll`, `wheel`) are the only ones that
 * reach the wire; the rest drive client UI and scheduling.
 * - pointer: wire `pointer` event; `nx/ny` already clamped to [0,1].
 * - scroll:  finger travel converted to guest px, wheel sign (positive dy =
 *            content moves up / wheel-down). `phase` is informational: the guest
 *            ignores it [probes §2.2]; stage 4 quantizes `dx/dy` into notches.
 * - wheel:   a physical wheel event, passed through (`mode` = DOM deltaMode).
 * - camera:  pan by (dx,dy) CSS px, then multiply scale by `scale` about (cx,cy).
 * - loupe:   show/update/hide the loupe+ring. `mode:"hide"` hides it.
 * - haptic:  vibrate `ms`.
 * - wake:    deliver a `tick` at time `at` (or later).
 * - frame:   deliver a `frame` event on the next animation frame.
 * - key:     wire `key` event (no `modifiers` attribute, ever).
 * - text:    wire `text_commit` (never emitted while a modifier is down or pending).
 * - mods:    the register changed; repaint the chips.
 * - nudge:   modifiers have been down in the guest for `nudgeMs` with no input.
 *
 * @typedef {{t:"pointer", phase:"down"|"move"|"up", button:Button|null, nx:number, ny:number}} PointerFx
 * @typedef {{t:"scroll", phase:"began"|"changed"|"ended"|"momentum", dx:number, dy:number,
 *            nx:number, ny:number}} ScrollFx
 * @typedef {{t:"wheel", dx:number, dy:number, mode:number, nx:number, ny:number}} WheelFx
 * @typedef {{t:"camera", dx:number, dy:number, scale:number, cx:number, cy:number}} CameraFx
 * @typedef {{t:"loupe", mode:"aim"|"armed"|"cancel"|"hide", x?:number, y?:number,
 *            nx?:number, ny?:number}} LoupeFx
 * @typedef {{t:"haptic", ms:number}} HapticFx
 * @typedef {{t:"wake", at:number}} WakeFx
 * @typedef {{t:"frame"}} FrameFx
 * @typedef {{t:"key", key:string, state:"down"|"up"}} KeyFx
 * @typedef {{t:"text", text:string}} TextFx
 * @typedef {{latch:Latch, held:boolean, down:boolean}} ModView
 * @typedef {{t:"mods", mods:Record<Mod, ModView>}} ModsFx
 * @typedef {{t:"nudge", mods:Mod[]}} NudgeFx
 * @typedef {PointerFx|ScrollFx|WheelFx|CameraFx|LoupeFx|HapticFx|WakeFx|FrameFx|KeyFx|TextFx|ModsFx|NudgeFx} Effect
 */

/**
 * @typedef {object} Settings
 * @property {number} slopPx        movement before a touch is "moving"
 * @property {number} aimMs         hold → AIM (loupe)
 * @property {number} armMs         hold → ARMED (right-click on lift, drag on move)
 * @property {number} doubleTapMs   a tap this soon after the last reuses its position
 * @property {number} doubleTapPx   …if it lands this close
 * @property {number} twoTapMs      two-finger tap: both lifted within this of the 2nd down
 * @property {number} twoTapPx      …moving no more than this
 * @property {number} axisLockPx    scroll travel before the axis soft-locks
 * @property {number} axisRatio     post-lock travel ratio that switches the locked axis
 * @property {number} inertiaMinV   lift speed (CSS px/s) that starts inertia
 * @property {number} inertiaStopV  inertia ends below this speed
 * @property {number} inertiaDecay  velocity factor per 60 Hz frame
 * @property {number} edgeGuardPx   first touch this close to a screen edge is ignored
 * @property {number} cancelBandPx  sliding the aim into the bottom band cancels the click
 * @property {number} hoverMs       min interval between hover `move`s (≤ 60 Hz)
 * @property {boolean} naturalScroll content follows the finger
 * @property {number} lockTapMs     a 2nd chip tap this soon after arming locks it
 * @property {number} lockHoldMs    a chip held this long without use locks it
 * @property {number} altTabMs      Alt-Tab commits after this long with no Tab
 * @property {number} nudgeMs       modifiers down this long with no input → nudge
 */

/** @type {Settings} */
export const DEFAULTS = Object.freeze({
  slopPx: 10, aimMs: 300, armMs: 650,
  doubleTapMs: 300, doubleTapPx: 30,
  twoTapMs: 250, twoTapPx: 8,
  axisLockPx: 24, axisRatio: 2,
  inertiaMinV: 300, inertiaStopV: 30, inertiaDecay: 0.95,
  edgeGuardPx: 16, cancelBandPx: 48, hoverMs: 16,
  naturalScroll: true,
  lockTapMs: 400, lockHoldMs: 450, altTabMs: 1500, nudgeMs: 60000,
});

/**
 * Context: read-only facts the wiring layer knows and the engine doesn't own.
 * @typedef {object} Ctx
 * @property {Partial<Settings>} [settings]
 * @property {boolean} [look]        Look mode: one finger pans the camera, nothing reaches the guest
 * @property {boolean} [zoomed]      camera is zoomed (mouse middle-drag pans)
 * @property {boolean} [panKey]      Space is held (mouse left-drag pans)
 * @property {{w:number, h:number}} viewport  CSS px
 * @property {number} guestPerCss    guest pixels per CSS pixel at the current camera
 */

/** @typedef {{x:number, y:number, nx:number, ny:number, x0:number, y0:number, t0:number}} Ptr */

/**
 * @typedef {"IDLE"|"PENDING1"|"SCROLL"|"AIM"|"ARMED"|"DRAG"|"PENDING2"|"CAMERA"|
 *           "INERTIA"|"MOUSE"|"MOUSEPAN"|"SUSPENDED"} Mode
 */

/**
 * @typedef {object} State
 * @property {Mode} mode
 * @property {Record<string, Ptr>} ptrs      tracked stream-surface pointers (touch), by id
 * @property {number|null} primary           the one-finger gesture's pointer
 * @property {string[]} suspend              active suspension reasons ("sheet", "stream")
 * @property {{t:number, x:number, y:number, nx:number, ny:number}|null} lastTap
 * @property {number} hoverT                 last hover move sent
 * @property {Gesture} g                     per-gesture scratch (reset each gesture)
 * @property {Record<Mod, ModSlot>} mods      the modifier register
 * @property {boolean} engaged               a guest gesture is in progress (ARMED modifiers are down)
 * @property {{until:number, owned:boolean}|null} altTab   Alt-Tab in progress
 * @property {number} lastInput              last user input (for the stuck-modifier nudge)
 * @property {boolean} nudged
 */

/** @typedef {"OFF"|"ARMED"|"LOCKED"} Latch */
/**
 * @typedef {object} ModSlot
 * @property {Latch} latch
 * @property {boolean} chip            a finger is on the chip
 * @property {boolean} phys            the physical key is down
 * @property {number} pressT           when the chip was pressed
 * @property {boolean} pressUsed       used while pressed (→ a real hold, not a tap)
 * @property {boolean} lockedByPress   the long-press locked it (release must not toggle)
 * @property {boolean} lockLive        used while LOCKED (→ down until unlocked)
 * @property {number} armedAt
 * @property {boolean} down            what the guest has: key down sent, up not yet
 */

/**
 * @typedef {object} Gesture
 * @property {number} [armAt]           AIM: time the ARMED transition is due
 * @property {number} [ax]              AIM/ARMED anchor (CSS px)
 * @property {number} [ay]
 * @property {number} [anx]             AIM/ARMED anchor, guest point
 * @property {number} [any]
 * @property {boolean} [cancel]         AIM: finger is in the cancel band
 * @property {"x"|"y"|null} [axis]      SCROLL: locked axis
 * @property {number} [travel]          SCROLL: total travel before lock
 * @property {number} [px]              SCROLL: post-lock travel on x
 * @property {number} [py]              SCROLL: post-lock travel on y
 * @property {number} [vx]              SCROLL/INERTIA: finger velocity, CSS px/s
 * @property {number} [vy]
 * @property {number} [lt]              last sample time
 * @property {number} [snx]             last scroll guest point
 * @property {number} [sny]
 * @property {number} [t2]              PENDING2: time of the 2nd finger
 * @property {number} [mnx]             PENDING2: midpoint (guest) for the two-finger tap
 * @property {number} [mny]
 * @property {boolean} [moved]          PENDING2: a finger moved past twoTapPx
 * @property {number} [cx]              CAMERA: last centroid / spread
 * @property {number} [cy]
 * @property {number} [cd]
 * @property {Button} [button]          MOUSE: the held button
 * @property {number} [mid]             MOUSE/MOUSEPAN: the mouse pointer id
 * @property {number} [mx]              MOUSE/MOUSEPAN: last position
 * @property {number} [my]
 * @property {number} [mnx2]
 * @property {number} [mny2]
 */

/** @returns {State} */
export function initialState() {
  return {mode: "IDLE", ptrs: {}, primary: null, suspend: [], lastTap: null, hoverT: -Infinity, g: {},
          mods: freshMods(), engaged: false, altTab: null, lastInput: -Infinity, nudged: false};
}

/** @returns {Record<Mod, ModSlot>} */
function freshMods() {
  const slot = () => ({latch: /** @type {Latch} */ ("OFF"), chip: false, phys: false, pressT: 0, pressUsed: false,
                       lockedByPress: false, lockLive: false, armedAt: -Infinity, down: false});
  return {control: slot(), shift: slot(), alt: slot(), meta: slot()};
}

/** What the chips should show. @param {State} s @returns {Record<Mod, ModView>} */
export function modView(s) {
  /** @type {any} */
  const out = {};
  for (const m of MODS) out[m] = {latch: s.mods[m].latch, held: s.mods[m].chip || s.mods[m].phys, down: s.mods[m].down};
  return out;
}

/**
 * The reducer. Never mutates `state`.
 * @param {State} state
 * @param {GestureEvent} ev
 * @param {Ctx} ctx
 * @returns {{state: State, effects: Effect[]}}
 */
export function step(state, ev, ctx) {
  const s = clone(state);
  /** @type {Effect[]} */
  const fx = [];
  const S = {...DEFAULTS, ...(ctx.settings ?? {})};
  const k = {s, fx, S, ctx};
  const before = JSON.stringify(modView(state));

  advance(k, ev.t);
  if (INPUT.has(ev.type)) { s.lastInput = ev.t; s.nudged = false; }

  switch (ev.type) {
    case "down": onDown(k, ev); break;
    case "move": onMove(k, ev); break;
    case "up": onUp(k, ev); break;
    case "cancel": onCancel(k, ev); break;
    case "tick": break;                                   // advance() did the work
    case "frame": onFrame(k, ev); break;
    case "wheel": onWheel(k, ev); break;
    case "sheet": setSuspended(k, "sheet", ev.open); break;
    case "stream": setSuspended(k, "stream", !ev.up); break;
    case "blur": if (s.mode !== "SUSPENDED") { releaseAll(k); toIdle(k); } break;
    case "chip": onChip(k, ev); break;
    case "modkey": onModKey(k, ev); break;
    case "key": onKey(k, ev); break;
    case "text": onText(k, ev); break;
    case "alttab": onAltTab(k, ev); break;
    default: assertNever(ev);
  }

  const view = modView(s);
  if (JSON.stringify(view) !== before) fx.push({t: "mods", mods: view});
  const at = nextWake(s, S, ctx);
  if (at !== Infinity) fx.push({t: "wake", at});
  return {state: s, effects: fx};
}

/** Events that count as user input (reset the stuck-modifier nudge). */
const INPUT = new Set(["down", "key", "text", "wheel", "chip", "modkey", "alttab"]);

/**
 * The engine's next time-driven transition, recomputed after every step so the
 * wiring needs only one timer (it reschedules whenever `at` changes).
 * @param {State} s @param {Settings} S @param {Ctx} ctx
 */
function nextWake(s, S, ctx) {
  let at = Infinity;
  const p = prim(s);
  if (s.mode === "PENDING1" && p && !ctx.look) at = Math.min(at, p.t0 + S.aimMs);
  if (s.mode === "AIM" && !s.g.cancel && s.g.armAt !== undefined) at = Math.min(at, s.g.armAt);
  for (const m of MODS) {
    const slot = s.mods[m];
    if (slot.chip && !slot.pressUsed && !slot.lockedByPress) at = Math.min(at, slot.pressT + S.lockHoldMs);
  }
  if (s.altTab) at = Math.min(at, s.altTab.until);
  if (!s.nudged && MODS.some(m => s.mods[m].down)) at = Math.min(at, s.lastInput + S.nudgeMs);
  return at;
}

// ------------------------------------------------------------------ internals

/** @typedef {{s:State, fx:Effect[], S:Settings, ctx:Ctx}} K */

/** @param {never} x */
function assertNever(x) { throw new Error(`unhandled gesture event ${JSON.stringify(x)}`); }

/** @param {State} st @returns {State} */
function clone(st) {
  /** @type {Record<string, Ptr>} */
  const ptrs = {};
  for (const id in st.ptrs) ptrs[id] = {...st.ptrs[id]};
  const mods = /** @type {Record<Mod, ModSlot>} */ ({});
  for (const m of MODS) mods[m] = {...st.mods[m]};
  return {...st, ptrs, suspend: [...st.suspend], lastTap: st.lastTap && {...st.lastTap}, g: {...st.g},
          mods, altTab: st.altTab && {...st.altTab}};
}

/** Clamp a normalized coordinate; non-finite → 0 (never ship NaN to the server). */
const clamp01 = (/** @type {number} */ v) => (Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0);

/** @param {K} k @param {"down"|"move"|"up"} phase @param {Button|null} button @param {number} nx @param {number} ny */
function ptr(k, phase, button, nx, ny) {
  if (phase === "down" || (phase === "move" && button)) engage(k);      // not hover, not releases
  k.fx.push({t: "pointer", phase, button, nx: clamp01(nx), ny: clamp01(ny)});
}

/** @param {K} k @param {Button} button @param {number} nx @param {number} ny */
function click(k, button, nx, ny) { ptr(k, "down", button, nx, ny); ptr(k, "up", button, nx, ny); }

/** @param {K} k @param {ScrollFx["phase"]} phase @param {number} fdx finger dx @param {number} fdy @param {number} nx @param {number} ny */
function scroll(k, phase, fdx, fdy, nx, ny) {
  const sign = k.S.naturalScroll ? -1 : 1;
  const g = k.ctx.guestPerCss || 1;
  if (phase !== "ended") engage(k);
  k.fx.push({t: "scroll", phase, dx: sign * fdx * g || 0, dy: sign * fdy * g || 0, nx: clamp01(nx), ny: clamp01(ny)});
}

/** @param {K} k */
function toIdle(k) {
  finish(k);
  k.s.mode = k.s.suspend.length ? "SUSPENDED" : "IDLE";
  k.s.ptrs = {};
  k.s.primary = null;
  k.s.g = {};
}

const ids = (/** @type {State} */ s) => Object.keys(s.ptrs);
const prim = (/** @type {State} */ s) => (s.primary === null ? undefined : s.ptrs[s.primary]);

/** Time-driven transitions; runs before every event. @param {K} k @param {number} t */
function advance(k, t) {
  const {s, S, ctx} = k;
  const p = prim(s);
  if (s.mode === "PENDING1" && p && !ctx.look && t - p.t0 >= S.aimMs) {
    s.mode = "AIM";
    const armAt = p.t0 + S.armMs;
    s.g = {armAt, ax: p.x, ay: p.y, anx: p.nx, any: p.ny, cancel: false};
    k.fx.push({t: "loupe", mode: "aim", x: p.x, y: p.y, nx: p.nx, ny: p.ny}, {t: "haptic", ms: 8});
  }
  if (s.mode === "AIM" && p && !s.g.cancel && s.g.armAt !== undefined && t >= s.g.armAt) {
    s.mode = "ARMED";
    s.g = {ax: p.x, ay: p.y, anx: p.nx, any: p.ny};
    k.fx.push({t: "loupe", mode: "armed", x: p.x, y: p.y, nx: p.nx, ny: p.ny}, {t: "haptic", ms: 12});
  }
  for (const m of MODS) {
    const slot = s.mods[m];
    if (slot.chip && !slot.pressUsed && !slot.lockedByPress && t - slot.pressT >= S.lockHoldMs) {
      slot.latch = "LOCKED";                                             // long-press locks (no key sent yet)
      slot.lockedByPress = true;
      k.fx.push({t: "haptic", ms: 12});
    }
  }
  if (s.altTab && t >= s.altTab.until) endAltTab(k);
  if (!s.nudged && t - s.lastInput >= S.nudgeMs) {
    const held = MODS.filter(m => s.mods[m].down);
    if (held.length) { s.nudged = true; k.fx.push({t: "nudge", mods: held}); }
  }
}

/** Release everything this engine holds in the guest (R6). Modifiers join in stage 3. @param {K} k */
function releaseAll(k) {
  const s = k.s, g = s.g;
  const p = prim(s);
  switch (s.mode) {
    case "DRAG": if (p) ptr(k, "up", "left", p.nx, p.ny); break;
    case "SCROLL": case "INERTIA": scroll(k, "ended", 0, 0, g.snx ?? 0.5, g.sny ?? 0.5); break;
    case "MOUSE": if (g.button) ptr(k, "up", g.button, g.mnx2 ?? 0.5, g.mny2 ?? 0.5); break;
    case "AIM": case "ARMED": k.fx.push({t: "loupe", mode: "hide"}); break;
    default: break;
  }
  // Modifiers: every key-down this engine sent gets its up, and the register is
  // cleared — a stuck modifier in the guest is the worst failure (ux-design §4.2).
  s.altTab = null;
  s.engaged = false;
  for (const m of MODS) {
    const down = s.mods[m].down;
    s.mods[m] = {...freshMods()[m], down};
  }
  syncMods(k);
}

/** @param {K} k @param {string} reason @param {boolean} on */
function setSuspended(k, reason, on) {
  const {s} = k;
  const had = s.suspend.includes(reason);
  if (on && !had) {
    if (!s.suspend.length) releaseAll(k);
    s.suspend.push(reason);
    toIdle(k);
  } else if (!on && had) {
    s.suspend = s.suspend.filter(r => r !== reason);
    if (!s.suspend.length && s.mode === "SUSPENDED") toIdle(k);
  }
}

/** Centroid and mean spread of the tracked pointers. @param {State} s */
function centroid(s) {
  const list = Object.values(s.ptrs);
  const n = list.length || 1;
  const cx = list.reduce((a, p) => a + p.x, 0) / n;
  const cy = list.reduce((a, p) => a + p.y, 0) / n;
  const cd = list.length > 1 ? list.reduce((a, p) => a + Math.hypot(p.x - cx, p.y - cy), 0) / n : 0;
  return {cx, cy, cd};
}

/** Enter CAMERA from a baseline (so motion already made is applied). @param {K} k @param {{cx:number, cy:number, cd:number}} base */
function toCamera(k, base) {
  k.s.mode = "CAMERA";
  k.s.primary = null;
  k.s.g = {...base};
  cameraStep(k);
}

/** Emit the camera delta since the stored baseline and move the baseline. @param {K} k */
function cameraStep(k) {
  const {s} = k;
  const c = centroid(s);
  const g = s.g;
  const dx = c.cx - (g.cx ?? c.cx), dy = c.cy - (g.cy ?? c.cy);
  const scale = g.cd && c.cd ? c.cd / g.cd : 1;
  if (dx || dy || scale !== 1) k.fx.push({t: "camera", dx, dy, scale, cx: c.cx, cy: c.cy});
  Object.assign(g, c);
}

/** Re-take the camera baseline without emitting (pointer set changed). @param {K} k */
function rebase(k) { Object.assign(k.s.g, centroid(k.s)); }

/** @param {number|undefined} b DOM button @param {PointerType} type @returns {Button} */
function domButton(b, type) {
  if (b === 1) return "middle";
  if (b === 2 || (type === "pen" && b === 5)) return "right";
  return "left";
}

// ------------------------------------------------------------------ handlers

/** @param {K} k @param {DownEvent} ev */
function onDown(k, ev) {
  const {s, S, ctx} = k;
  if (ev.chrome || s.mode === "SUSPENDED") return;                       // R3; nothing reaches a suspended guest
  if (s.altTab) endAltTab(k);                                            // any non-Tab input commits Alt-Tab

  if (s.mode === "INERTIA") {                                            // any down stops the glide
    scroll(k, "ended", 0, 0, s.g.snx ?? ev.nx, s.g.sny ?? ev.ny);
    toIdle(k);
  }

  if (ev.pointerType !== "touch") { mouseDown(k, ev); return; }
  if (s.mode === "MOUSE" || s.mode === "MOUSEPAN") return;

  const p = {x: ev.x, y: ev.y, nx: ev.nx, ny: ev.ny, x0: ev.x, y0: ev.y, t0: ev.t};
  switch (s.mode) {
    case "IDLE": {
      const vw = ctx.viewport;
      if (ev.x < S.edgeGuardPx || ev.y < S.edgeGuardPx ||
          ev.x > vw.w - S.edgeGuardPx || ev.y > vw.h - S.edgeGuardPx) return;   // R4
      s.ptrs[ev.id] = p;
      s.primary = ev.id;
      s.mode = "PENDING1";
      s.g = {};
      return;
    }
    case "PENDING1": case "AIM": {                                       // R2: late 2nd finger → camera
      if (s.mode === "AIM") k.fx.push({t: "loupe", mode: "hide"});
      const first = prim(s);
      s.ptrs[ev.id] = p;
      s.mode = "PENDING2";
      s.g = {t2: ev.t, moved: false,
             mnx: first ? (first.nx + ev.nx) / 2 : ev.nx, mny: first ? (first.ny + ev.ny) / 2 : ev.ny,
             ...centroid(s)};
      for (const q of Object.values(s.ptrs)) { q.x0 = q.x; q.y0 = q.y; }  // twoTapPx measured from here
      return;
    }
    case "SCROLL": {
      scroll(k, "ended", 0, 0, s.g.snx ?? ev.nx, s.g.sny ?? ev.ny);
      s.ptrs[ev.id] = p;
      s.mode = "CAMERA";
      s.primary = null;
      s.g = {};
      rebase(k);
      return;
    }
    case "CAMERA": s.ptrs[ev.id] = p; rebase(k); return;
    case "ARMED": case "DRAG": case "PENDING2": return;                  // ignored (R2; 3rd finger)
    default: return;
  }
}

/** @param {K} k @param {DownEvent} ev */
function mouseDown(k, ev) {
  const {s, ctx} = k;
  if (s.mode !== "IDLE") return;                                         // a touch gesture owns the surface
  const button = domButton(ev.button, ev.pointerType);
  if ((button === "middle" && ctx.zoomed) || (button === "left" && ctx.panKey)) {
    s.mode = "MOUSEPAN";
    s.g = {mid: ev.id, mx: ev.x, my: ev.y};
    return;
  }
  s.mode = "MOUSE";
  s.g = {mid: ev.id, button, mnx2: ev.nx, mny2: ev.ny};
  ptr(k, "down", button, ev.nx, ev.ny);
}

/** @param {K} k @param {MoveEvent} ev */
function onMove(k, ev) {
  const {s, S, ctx} = k;
  const g = s.g;

  if (s.mode === "MOUSE" && ev.id === g.mid) {
    g.mnx2 = ev.nx; g.mny2 = ev.ny;
    ptr(k, "move", g.button ?? "left", ev.nx, ev.ny);
    return;
  }
  if (s.mode === "MOUSEPAN" && ev.id === g.mid) {
    k.fx.push({t: "camera", dx: ev.x - (g.mx ?? ev.x), dy: ev.y - (g.my ?? ev.y), scale: 1, cx: ev.x, cy: ev.y});
    g.mx = ev.x; g.my = ev.y;
    return;
  }
  if (s.mode === "IDLE" && ev.pointerType && ev.pointerType !== "touch") {   // hover (R5)
    if (ev.t - s.hoverT >= S.hoverMs) { s.hoverT = ev.t; ptr(k, "move", null, ev.nx, ev.ny); }
    return;
  }

  const p = s.ptrs[ev.id];
  if (!p) return;                                                        // ignored or unknown pointer
  const ox = p.x, oy = p.y;
  p.x = ev.x; p.y = ev.y; p.nx = ev.nx; p.ny = ev.ny;

  switch (s.mode) {
    case "PENDING1": {
      if (Math.hypot(p.x - p.x0, p.y - p.y0) <= S.slopPx) return;
      if (ctx.look) { toCamera(k, {cx: p.x0, cy: p.y0, cd: 0}); return; }
      s.mode = "SCROLL";                                                 // slop is credited, not swallowed
      s.g = {axis: null, travel: 0, px: 0, py: 0, vx: 0, vy: 0, lt: p.t0, snx: p.nx, sny: p.ny};
      scrollMove(k, p, p.x - p.x0, p.y - p.y0, ev.t, "began");
      return;
    }
    case "SCROLL": scrollMove(k, p, p.x - ox, p.y - oy, ev.t, "changed"); return;
    case "AIM": {
      const cancel = ctx.viewport.h - p.y < S.cancelBandPx;
      if (Math.hypot(p.x - (g.ax ?? p.x), p.y - (g.ay ?? p.y)) > S.slopPx) {
        // Still aiming: the ring restarts so ARMED needs the finger to settle.
        g.ax = p.x; g.ay = p.y; g.anx = p.nx; g.any = p.ny;
        g.armAt = ev.t + (S.armMs - S.aimMs);
      }
      g.cancel = cancel;
      k.fx.push({t: "loupe", mode: cancel ? "cancel" : "aim", x: p.x, y: p.y, nx: p.nx, ny: p.ny});
      if (!cancel && ev.t - s.hoverT >= S.hoverMs) { s.hoverT = ev.t; ptr(k, "move", null, p.nx, p.ny); }
      return;
    }
    case "ARMED": {
      if (Math.hypot(p.x - (g.ax ?? p.x), p.y - (g.ay ?? p.y)) <= S.slopPx) return;
      k.fx.push({t: "loupe", mode: "hide"});
      ptr(k, "down", "left", g.anx ?? p.nx, g.any ?? p.ny);
      ptr(k, "move", "left", p.nx, p.ny);
      s.mode = "DRAG";
      s.g = {};
      return;
    }
    case "DRAG": ptr(k, "move", "left", p.nx, p.ny); return;
    case "PENDING2": {
      if (Object.values(s.ptrs).some(q => Math.hypot(q.x - q.x0, q.y - q.y0) > S.twoTapPx)) {
        toCamera(k, {cx: g.cx ?? p.x, cy: g.cy ?? p.y, cd: g.cd ?? 0});
      }
      return;
    }
    case "CAMERA": cameraStep(k); return;
    default: return;
  }
}

/**
 * One scroll sample: axis soft-lock, velocity, effect.
 * @param {K} k @param {Ptr} p @param {number} dx finger dx @param {number} dy @param {number} t
 * @param {"began"|"changed"} phase
 */
function scrollMove(k, p, dx, dy, t, phase) {
  const {S} = k;
  const g = k.s.g;
  if (!g.axis) {
    g.travel = (g.travel ?? 0) + Math.hypot(dx, dy);
    if (g.travel >= S.axisLockPx) {
      g.axis = Math.abs(p.x - p.x0) >= Math.abs(p.y - p.y0) ? "x" : "y";
      g.px = 0; g.py = 0;
    }
  } else {
    g.px = (g.px ?? 0) + Math.abs(dx);
    g.py = (g.py ?? 0) + Math.abs(dy);
    const other = g.axis === "y" ? g.px : g.py, mine = g.axis === "y" ? g.py : g.px;
    if (other > S.slopPx && other > S.axisRatio * mine) { g.axis = g.axis === "y" ? "x" : "y"; g.px = 0; g.py = 0; }
  }
  if (g.axis === "y") dx = 0;
  if (g.axis === "x") dy = 0;

  const dt = Math.max(1, t - (g.lt ?? t));
  g.vx = 0.6 * (dx / dt * 1000) + 0.4 * (g.vx ?? 0);
  g.vy = 0.6 * (dy / dt * 1000) + 0.4 * (g.vy ?? 0);
  g.lt = t;
  g.snx = p.nx; g.sny = p.ny;
  scroll(k, phase, dx, dy, p.nx, p.ny);
}

/** @param {K} k @param {UpEvent} ev */
function onUp(k, ev) {
  const {s, S, ctx} = k;
  const g = s.g;

  if ((s.mode === "MOUSE" || s.mode === "MOUSEPAN") && ev.id === g.mid) {
    if (s.mode === "MOUSE" && g.button) ptr(k, "up", g.button, ev.nx ?? g.mnx2 ?? 0, ev.ny ?? g.mny2 ?? 0);
    toIdle(k);
    return;
  }

  const p = s.ptrs[ev.id];
  if (!p) return;
  if (ev.x !== undefined && ev.y !== undefined) { p.x = ev.x; p.y = ev.y; }
  if (ev.nx !== undefined && ev.ny !== undefined) { p.nx = ev.nx; p.ny = ev.ny; }
  delete s.ptrs[ev.id];

  switch (s.mode) {
    case "PENDING1": {
      if (ctx.look) { toIdle(k); return; }
      let {nx, ny} = p;                                                  // TAP: click on lift
      const last = s.lastTap;
      if (last && p.t0 - last.t <= S.doubleTapMs && Math.hypot(p.x0 - last.x, p.y0 - last.y) <= S.doubleTapPx) {
        nx = last.nx; ny = last.ny;                                      // guest sees a true double-click
      }
      click(k, "left", nx, ny);
      s.lastTap = {t: ev.t, x: last && nx === last.nx && ny === last.ny ? last.x : p.x0,
                   y: last && nx === last.nx && ny === last.ny ? last.y : p.y0, nx, ny};
      toIdle(k);
      return;
    }
    case "SCROLL": {
      const stale = ev.t - (g.lt ?? ev.t) > 50;                          // finger stopped before lifting
      const v = stale ? 0 : Math.hypot(g.vx ?? 0, g.vy ?? 0);
      if (v > S.inertiaMinV) {
        s.mode = "INERTIA";
        s.ptrs = {}; s.primary = null;
        g.lt = ev.t;
        k.fx.push({t: "frame"});
      } else {
        scroll(k, "ended", 0, 0, p.nx, p.ny);
        toIdle(k);
      }
      return;
    }
    case "AIM": {
      k.fx.push({t: "loupe", mode: "hide"});
      if (!g.cancel) click(k, "left", p.nx, p.ny);                       // precision click at the crosshair
      s.lastTap = null;
      toIdle(k);
      return;
    }
    case "ARMED": {
      k.fx.push({t: "loupe", mode: "hide"});
      click(k, "right", g.anx ?? p.nx, g.any ?? p.ny);
      s.lastTap = null;
      toIdle(k);
      return;
    }
    case "DRAG": ptr(k, "up", "left", p.nx, p.ny); s.lastTap = null; toIdle(k); return;
    case "PENDING2": {
      if (ids(s).length) { rebase(k); return; }                          // wait for the other finger
      if (!g.moved && ev.t - (g.t2 ?? ev.t) <= S.twoTapMs) click(k, "right", g.mnx ?? p.nx, g.mny ?? p.ny);
      s.lastTap = null;
      toIdle(k);
      return;
    }
    case "CAMERA": if (ids(s).length) rebase(k); else toIdle(k); return;
    default: return;
  }
}

/** pointercancel: the browser took the pointer (system gesture, palm…). @param {K} k @param {CancelEvent} ev */
function onCancel(k, ev) {
  const {s} = k;
  if ((s.mode === "MOUSE" || s.mode === "MOUSEPAN") && ev.id === s.g.mid) { releaseAll(k); toIdle(k); return; }
  if (!s.ptrs[ev.id]) return;
  if (s.mode === "CAMERA" || s.mode === "PENDING2") {
    delete s.ptrs[ev.id];
    if (s.mode === "PENDING2") s.g.moved = true;                         // a cancelled finger is not a tap
    if (ids(s).length) rebase(k); else toIdle(k);
    return;
  }
  releaseAll(k);
  toIdle(k);
}

/** @param {K} k @param {FrameEvent} ev */
function onFrame(k, ev) {
  const {s, S} = k;
  if (s.mode !== "INERTIA") return;
  const g = s.g;
  const dt = Math.max(0, ev.t - (g.lt ?? ev.t));
  const f = Math.pow(S.inertiaDecay, dt / (1000 / 60));
  g.vx = (g.vx ?? 0) * f; g.vy = (g.vy ?? 0) * f;
  g.lt = ev.t;
  if (Math.hypot(g.vx, g.vy) < S.inertiaStopV) {
    scroll(k, "ended", 0, 0, g.snx ?? 0.5, g.sny ?? 0.5);
    toIdle(k);
    return;
  }
  scroll(k, "momentum", g.vx * dt / 1000, g.vy * dt / 1000, g.snx ?? 0.5, g.sny ?? 0.5);
  k.fx.push({t: "frame"});
}

/** @param {K} k @param {WheelEvent} ev */
function onWheel(k, ev) {
  const {s} = k;
  if (s.mode === "SUSPENDED" || k.ctx.look) return;
  if (s.mode === "INERTIA") { scroll(k, "ended", 0, 0, s.g.snx ?? ev.nx, s.g.sny ?? ev.ny); toIdle(k); }
  if (s.altTab) endAltTab(k);
  engage(k);
  k.fx.push({t: "wheel", dx: ev.dx, dy: ev.dy, mode: ev.mode, nx: clamp01(ev.nx), ny: clamp01(ev.ny)});
  if (s.mode === "IDLE") finish(k);
}

// ------------------------------------------------------------------ modifiers

/**
 * Should this modifier be down in the guest right now?
 * - LOCKED: from first use until unlocked (a lock that is never used sends nothing —
 *   a bare Alt press/release would focus the menu bar in many apps);
 * - ARMED: for the whole of the next guest gesture or key;
 * - pressed (chip finger or physical key): from first use until released.
 * @param {State} s @param {Mod} m
 */
function want(s, m) {
  const slot = s.mods[m];
  return (slot.latch === "LOCKED" && (slot.lockLive || s.engaged)) ||
         (slot.latch === "ARMED" && s.engaged) ||
         ((slot.chip || slot.phys) && slot.pressUsed);
}

/** Emit the key downs/ups that make the guest match `want`. Downs in order, ups in reverse. @param {K} k */
function syncMods(k) {
  const {s} = k;
  for (const m of MODS) {
    if (want(s, m) && !s.mods[m].down) { k.fx.push({t: "key", key: m, state: "down"}); s.mods[m].down = true; }
  }
  for (const m of [...MODS].reverse()) {
    if (!want(s, m) && s.mods[m].down) { k.fx.push({t: "key", key: m, state: "up"}); s.mods[m].down = false; }
  }
}

/** A guest gesture/key starts: bring engaged modifiers down *before* its first event. @param {K} k */
function engage(k) {
  const {s} = k;
  if (s.engaged) return;
  s.engaged = true;
  for (const m of MODS) {
    const slot = s.mods[m];
    if (slot.latch === "LOCKED") slot.lockLive = true;
    if (slot.chip || slot.phys) slot.pressUsed = true;
  }
  syncMods(k);
}

/** The guest gesture ended: ARMED is consumed, ups go *after* its last event. @param {K} k */
function finish(k) {
  const {s} = k;
  if (!s.engaged) return;
  s.engaged = false;
  for (const m of MODS) {
    const slot = s.mods[m];
    if (slot.latch === "ARMED") slot.latch = "OFF";
    if (slot.latch === "LOCKED") slot.lockLive = true;
  }
  syncMods(k);
}

/** Is any modifier down or about to be (so typed text must become key taps)? @param {State} s */
function modsActive(s) {
  return MODS.some(m => {
    const slot = s.mods[m];
    // A physical Shift alone is not "active": the browser already applied it to the text.
    return slot.down || slot.latch !== "OFF" || slot.chip || (slot.phys && m !== "shift");
  });
}

/** @param {K} k @param {ChipEvent} ev */
function onChip(k, ev) {
  const {s, S} = k;
  if (s.mode === "SUSPENDED") return;
  const slot = s.mods[ev.mod];
  if (ev.op === "press") {
    if (slot.chip) return;
    slot.chip = true;
    slot.pressT = ev.t;
    slot.lockedByPress = false;
    slot.pressUsed = s.engaged;                                          // pressed mid-gesture: applies now
    syncMods(k);
    return;
  }
  if (!slot.chip) return;
  slot.chip = false;
  if (!slot.pressUsed && !slot.lockedByPress) {                          // a tap: OFF → ARMED → LOCKED/OFF
    if (slot.latch === "OFF") { slot.latch = "ARMED"; slot.armedAt = ev.t; }
    else if (slot.latch === "ARMED") slot.latch = ev.t - slot.armedAt <= S.lockTapMs ? "LOCKED" : "OFF";
    else slot.latch = "OFF";
  }
  if (!slot.phys) slot.pressUsed = false;
  slot.lockedByPress = false;
  if (slot.latch !== "LOCKED") slot.lockLive = false;
  syncMods(k);
}

/** @param {K} k @param {ModKeyEvent} ev */
function onModKey(k, ev) {
  const {s} = k;
  if (s.mode === "SUSPENDED") return;
  const slot = s.mods[ev.mod];
  if (slot.phys === ev.down) return;                                     // key repeat
  slot.phys = ev.down;
  if (ev.down) slot.pressUsed = slot.pressUsed || s.engaged;
  else if (!slot.chip) slot.pressUsed = false;
  syncMods(k);
}

/** @param {K} k @param {string} key */
function tap(k, key) { k.fx.push({t: "key", key, state: "down"}, {t: "key", key, state: "up"}); }

/** @param {K} k @param {KeyEvent} ev */
function onKey(k, ev) {
  const {s} = k;
  if (s.mode === "SUSPENDED" || !ev.key) return;
  if (s.altTab && ev.key !== "tab") endAltTab(k);
  if (s.altTab) s.altTab.until = ev.t + k.S.altTabMs;
  engage(k);
  const chord = (ev.with ?? []).filter(m => MODS.includes(m) && !s.mods[m].down);
  for (const m of chord) k.fx.push({t: "key", key: m, state: "down"});
  tap(k, ev.key);
  for (const m of [...chord].reverse()) k.fx.push({t: "key", key: m, state: "up"});
  if (s.mode === "IDLE") finish(k);
}

/** @param {K} k @param {TextEvent} ev */
function onText(k, ev) {
  const {s} = k;
  if (s.mode === "SUSPENDED" || !ev.text) return;
  if (s.altTab) endAltTab(k);
  if (!modsActive(s)) { k.fx.push({t: "text", text: ev.text}); return; }
  // Never text_commit under a modifier: it would turn into shortcuts with the
  // wrong keys (probes.md §3.5). Type the keys instead; case comes from Shift.
  engage(k);
  const chars = [...ev.text];
  for (const ch of chars) {
    const mapped = charKey(ch);
    const key = chars.length === 1 && ev.code ? ev.code : mapped?.key;
    if (!key) continue;                                                  // no key for it in the guest layout
    const shift = !!mapped?.shift && !s.mods.shift.down;
    if (shift) k.fx.push({t: "key", key: "shift", state: "down"});
    tap(k, key);
    if (shift) k.fx.push({t: "key", key: "shift", state: "up"});
  }
  if (s.mode === "IDLE") finish(k);
}

/** @param {K} k @param {AltTabEvent} ev */
function onAltTab(k, ev) {
  const {s, S} = k;
  if (s.mode === "SUSPENDED") return;
  if (ev.done) { endAltTab(k); return; }
  const alt = s.mods.alt;
  if (!s.altTab) {
    const owned = alt.latch !== "LOCKED";                                // the user's own lock is left alone
    if (owned) alt.latch = "LOCKED";
    alt.lockLive = true;                                                 // Alt-Tab is a use: Alt goes down now
    s.altTab = {until: 0, owned};
    syncMods(k);
  }
  s.altTab.until = ev.t + S.altTabMs;
  const shift = !!ev.shift && !s.mods.shift.down;
  if (shift) k.fx.push({t: "key", key: "shift", state: "down"});
  tap(k, "tab");
  if (shift) k.fx.push({t: "key", key: "shift", state: "up"});
}

/** Commit Alt-Tab: release the Alt it took. @param {K} k */
function endAltTab(k) {
  const {s} = k;
  if (!s.altTab) return;
  if (s.altTab.owned) { s.mods.alt.latch = "OFF"; s.mods.alt.lockLive = false; }
  s.altTab = null;
  syncMods(k);
}

/** US-layout shifted characters → the key that produces them (probes.md §2.4: Shift is never implied). */
const SHIFTED = /** @type {Record<string, string>} */ ({
  "~": "`", "!": "1", "@": "2", "#": "3", "$": "4", "%": "5", "^": "6", "&": "7", "*": "8", "(": "9", ")": "0",
  "_": "-", "+": "=", "{": "[", "}": "]", "|": "\\", ":": ";", "\"": "'", "<": ",", ">": ".", "?": "/",
});

/**
 * A character → the wire key that types it on the guest's US layout, and
 * whether Shift is needed. `null` for characters with no key (é, €, 中).
 * @param {string} ch @returns {{key:string, shift:boolean}|null}
 */
export function charKey(ch) {
  if (ch === " ") return {key: "space", shift: false};
  if (ch === "\n" || ch === "\r") return {key: "enter", shift: false};
  if (ch === "\t") return {key: "tab", shift: false};
  if (/^[a-z0-9`\-=[\]\;',./]$/.test(ch)) return {key: ch, shift: false};
  if (/^[A-Z]$/.test(ch)) return {key: ch.toLowerCase(), shift: true};
  if (SHIFTED[ch]) return {key: SHIFTED[ch], shift: true};
  return null;
}
