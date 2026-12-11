// @ts-check
// Scroll notch quantizer — pure: (state, input, settings) → {state, events}.
//
// The guest only understands whole wheel notches (probes.md §2.2): with
// `precise:false`, 1.0 = one notch, phase/momentum are ignored, the server keeps
// a fractional remainder it never resets, and it has no rate cap (1000 notches
// were still being delivered 1.5 s later). So the client owns all of it:
//
//   travel (guest px)  ÷ notchPx    ┐
//   wheel  (DOM delta) ÷ per-detent ├→ fractional remainder (client-side, reset at
//                                   ┘   gesture start) → whole notches → backlog
//   backlog → ≤ perFrame notches/axis per animation frame, one wire event per frame,
//             ≤ perGesture notches per gesture/burst, reversal drops the backlog.
//
// Only whole notches are ever sent, so the server's own remainder stays at 0.
// `flush` sends the whole backlog at once: the wiring uses it as an ordering
// barrier before any key/pointer event (so a trailing notch can never arrive
// after the `ctrl up` that ends a Ctrl+scroll) and on scroll `ended`.

/**
 * @typedef {object} ScrollSettings
 * @property {number} notchPx       guest px of finger travel per notch (one GTK notch ≈ 54 px)
 * @property {number} wheelPx       DOM pixel delta per notch (Chromium: ~100 per detent)
 * @property {number} linesPerNotch DOM line delta per notch
 * @property {number} pageNotches   notches per DOM page delta
 * @property {number} perFrame      max notches per axis per frame
 * @property {number} perGesture    max notches (|x|+|y|) per gesture / wheel burst
 * @property {number} backlog       max queued notches per axis (more is dropped, not lagged)
 * @property {number} wheelIdleMs   a wheel pause this long starts a new burst
 */

/** @type {ScrollSettings} */
export const SCROLL_DEFAULTS = Object.freeze({
  notchPx: 50, wheelPx: 100, linesPerNotch: 1, pageNotches: 10,
  perFrame: 3, perGesture: 60, backlog: 6, wheelIdleMs: 250,
});

/**
 * @typedef {object} ScrollState
 * @property {number} rx            fractional remainder, notches
 * @property {number} ry
 * @property {number} px            backlog, whole notches (signed)
 * @property {number} py
 * @property {number} sent          notches sent in this gesture / burst
 * @property {number} nx            where the next event points (latest input)
 * @property {number} ny
 * @property {"touch"|"wheel"|null} source
 * @property {number} lastWheelT
 */

/**
 * @typedef {{type:"touch", phase:"began"|"changed"|"ended"|"momentum", dx:number, dy:number,
 *            nx:number, ny:number}} TouchInput   guest px, wheel sign (from gesture.js `scroll` effects)
 * @typedef {{type:"wheel", t:number, dx:number, dy:number, mode:number, nx:number, ny:number}} WheelInput
 * @typedef {{type:"frame"}} FrameInput
 * @typedef {{type:"flush"}} FlushInput
 * @typedef {TouchInput|WheelInput|FrameInput|FlushInput} ScrollInput
 * @typedef {{nx:number, ny:number, dx:number, dy:number}} NotchEvent   whole notches for one wire `scroll`
 */

/** @returns {ScrollState} */
export function initialScroll() {
  return {rx: 0, ry: 0, px: 0, py: 0, sent: 0, nx: 0.5, ny: 0.5, source: null, lastWheelT: -Infinity};
}

/**
 * @param {ScrollState} state
 * @param {ScrollInput} input
 * @param {Partial<ScrollSettings>} [settings]
 * @returns {{state: ScrollState, events: NotchEvent[], pending: boolean}}
 */
export function quantize(state, input, settings = {}) {
  const S = {...SCROLL_DEFAULTS, ...settings};
  const s = {...state};
  /** @type {NotchEvent[]} */
  const events = [];

  switch (input.type) {
    case "touch": {
      if (input.phase === "began" || s.source !== "touch") reset(s, "touch");
      point(s, input.nx, input.ny);
      add(s, S, input.dx / S.notchPx, input.dy / S.notchPx);
      if (input.phase === "ended") send(s, S, Infinity, events);
      break;
    }
    case "wheel": {
      if (s.source !== "wheel" || input.t - s.lastWheelT > S.wheelIdleMs) reset(s, "wheel");
      s.lastWheelT = input.t;
      point(s, input.nx, input.ny);
      const per = input.mode === 1 ? S.linesPerNotch : input.mode === 2 ? 1 / S.pageNotches : S.wheelPx;
      add(s, S, input.dx / per, input.dy / per);
      break;
    }
    case "frame": send(s, S, S.perFrame, events); break;
    case "flush": send(s, S, Infinity, events); break;
    default: break;
  }
  return {state: s, events, pending: s.px !== 0 || s.py !== 0};
}

/** @param {ScrollState} s @param {"touch"|"wheel"} source */
function reset(s, source) {
  s.rx = 0; s.ry = 0; s.px = 0; s.py = 0; s.sent = 0; s.source = source;
}

/** @param {ScrollState} s @param {number} nx @param {number} ny */
function point(s, nx, ny) {
  if (Number.isFinite(nx)) s.nx = Math.min(1, Math.max(0, nx));
  if (Number.isFinite(ny)) s.ny = Math.min(1, Math.max(0, ny));
}

/**
 * Accumulate fractional notches; move whole ones to the backlog.
 * @param {ScrollState} s @param {ScrollSettings} S @param {number} fx @param {number} fy
 */
function add(s, S, fx, fy) {
  [s.rx, s.px] = axis(s.rx, s.px, fx, S.backlog);
  [s.ry, s.py] = axis(s.ry, s.py, fy, S.backlog);
}

/**
 * @param {number} r remainder @param {number} p backlog @param {number} f new fractional notches
 * @param {number} cap @returns {[number, number]}
 */
function axis(r, p, f, cap) {
  if (!Number.isFinite(f) || f === 0) return [r, p];
  if (Math.sign(f) !== Math.sign(r) && r !== 0) r = 0;                   // direction changed: old remainder is stale
  r += f;
  const whole = Math.trunc(r + Math.sign(r) * 1e-9);                    // 40 × 0.1 must be 4, not 3.999…
  r -= whole;
  if (Math.abs(r) < 1e-9) r = 0;
  if (whole !== 0 && p !== 0 && Math.sign(whole) !== Math.sign(p)) p = 0;   // reversal: drop the old backlog
  p = Math.max(-cap, Math.min(cap, p + whole));                          // excess is dropped, never lagged
  return [r, p];
}

/**
 * Take up to `limit` notches per axis from the backlog (within the gesture budget)
 * and emit one event.
 * @param {ScrollState} s @param {ScrollSettings} S @param {number} limit @param {NotchEvent[]} out
 */
function send(s, S, limit, out) {
  let budget = Math.max(0, S.perGesture - s.sent);
  const take = (/** @type {number} */ p) => {
    const n = Math.min(Math.abs(p), limit, budget);
    budget -= n;
    return Math.sign(p) * n || 0;                                        // never -0 on the wire
  };
  const dy = take(s.py), dx = take(s.px);
  s.px -= dx; s.py -= dy;
  if (budget === 0) { s.px = 0; s.py = 0; }                              // over budget: the rest is dropped
  s.sent += Math.abs(dx) + Math.abs(dy);
  if (dx || dy) out.push({nx: s.nx, ny: s.ny, dx, dy});
}
