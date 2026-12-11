// @ts-check
// Pointer Events → gesture engine → effects. The only owner of pointers on the
// stream surface (ux-design.md R5): touch, mouse and pen all go through
// js/gesture.js; this file translates DOM events in and performs effects out.
//
// Everything platform-ish (clock, timers, rAF, vibration, the window/document
// targets for blur/visibility) is injected through `env`, so tools/test_pointer.mjs
// drives this module in node with synthetic events and fake timers.

import { step, initialState } from "./gesture.js";
import { quantize, initialScroll } from "./scroll.js";
import { scrollEvent, keyEvent, textEvent } from "./rcdp.js";

/** @typedef {import("./gesture.js").Effect} Effect */
/** @typedef {import("./gesture.js").GestureEvent} GestureEvent */
/** @typedef {import("./gesture.js").State} GestureState */

/**
 * The subset of MediaStream used here.
 * @typedef {{pointer(phase:string, button:string|null, nx:number, ny:number): void,
 *            queue(events:object|object[]): void}} StreamLike
 */

/**
 * @typedef {object} Env
 * @property {() => number} now
 * @property {(fn:() => void, ms:number) => any} setTimeout
 * @property {(id:any) => void} clearTimeout
 * @property {(fn:(t:number) => void) => any} raf
 * @property {(ms:number) => void} vibrate
 * @property {EventTarget} win      receives `blur`
 * @property {EventTarget & {visibilityState?:string}} doc   receives `visibilitychange`
 * @property {() => {w:number, h:number}} viewport
 */

/** @returns {Env} */
export function browserEnv() {
  return {
    now: () => performance.now(),
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (id) => clearTimeout(id),
    raf: (fn) => requestAnimationFrame(fn),
    vibrate: (ms) => { try { navigator.vibrate?.(ms); } catch { /* unsupported */ } },
    win: window,
    doc: document,
    viewport: () => ({w: window.visualViewport?.width ?? window.innerWidth,
                      h: window.visualViewport?.height ?? window.innerHeight}),
  };
}

/**
 * @param {object} o
 * @param {EventTarget} o.surface                      the stream surface (#video-wrap)
 * @param {{getBoundingClientRect(): {left:number, top:number, width:number, height:number},
 *          width:number}} o.canvas                    the video canvas (its rect = the guest)
 * @param {() => StreamLike|null} o.getStream
 * @param {() => {look?:boolean, zoomed?:boolean, guestWidth?:number}} o.getCtx
 * @param {(fx: import("./gesture.js").CameraFx) => void} o.camera
 * @param {{show(fx: import("./gesture.js").LoupeFx): void, hide(): void}} o.loupe
 * @param {(mods: import("./gesture.js").ModsFx["mods"]) => void} [o.onMods]   repaint the chips
 * @param {(mods: string[]) => void} [o.onNudge]     modifiers held a long time with no input
 * @param {() => Partial<import("./scroll.js").ScrollSettings>} [o.scrollSettings]  notch tuning
 * @param {(fx: Effect) => void} [o.onEffect]        observer (hints, debugging)
 * @param {Env} [o.env]
 */
export function attachInput(o) {
  const env = o.env ?? browserEnv();
  /** @type {GestureState} */
  let st = initialState();
  /** @type {any} */ let wakeTimer = null;
  let wakeAt = Infinity;
  let framePending = false;
  let sq = initialScroll();
  let scrollFramePending = false;

  function ctx() {
    const c = o.getCtx();
    const rect = o.canvas.getBoundingClientRect();
    const guestWidth = c.guestWidth || o.canvas.width || rect.width || 1;
    return {look: !!c.look, zoomed: !!c.zoomed, viewport: env.viewport(),
            guestPerCss: guestWidth / (rect.width || 1)};
  }

  /** @param {GestureEvent} ev */
  function dispatch(ev) {
    const r = step(st, ev, ctx());
    st = r.state;
    for (const f of r.effects) perform(f);
  }

  /**
   * Scroll travel → whole notches (js/scroll.js), sent at most once per frame.
   * @param {import("./scroll.js").ScrollInput} input
   */
  function quant(input) {
    const r = quantize(sq, input, o.scrollSettings?.() ?? {});
    sq = r.state;
    const stream = o.getStream();
    for (const e of r.events) stream?.queue(scrollEvent(e.nx, e.ny, e.dx, e.dy));
    if (r.pending && !scrollFramePending) {
      scrollFramePending = true;
      env.raf(() => { scrollFramePending = false; quant({type: "frame"}); });
    }
  }

  /** @param {Effect} f */
  function perform(f) {
    const stream = o.getStream();
    // Ordering barrier: notches still waiting for a frame go out before any
    // pointer/key/text event, so e.g. the `ctrl up` ending a Ctrl+scroll can
    // never overtake the scroll it modifies.
    if (f.t === "pointer" || f.t === "key" || f.t === "text") quant({type: "flush"});
    switch (f.t) {
      case "pointer": stream?.pointer(f.phase, f.button, f.nx, f.ny); break;
      case "scroll": quant({type: "touch", phase: f.phase, dx: f.dx, dy: f.dy, nx: f.nx, ny: f.ny}); break;
      case "wheel": quant({type: "wheel", t: env.now(), dx: f.dx, dy: f.dy, mode: f.mode, nx: f.nx, ny: f.ny}); break;
      // Keys never carry a `modifiers` attribute: held modifiers are real key-downs
      // (probes.md §2.1), and `alt`/`meta` as attribute names kill the whole batch.
      case "key": stream?.queue(keyEvent(f.key, f.state, [])); break;
      case "text": stream?.queue(textEvent(f.text)); break;
      case "mods": o.onMods?.(f.mods); break;
      case "nudge": o.onNudge?.(f.mods); break;
      case "camera": o.camera(f); break;
      case "loupe": if (f.mode === "hide") o.loupe.hide(); else o.loupe.show(f); break;
      case "haptic": env.vibrate(f.ms); break;
      case "wake": scheduleWake(f.at); break;
      case "frame":
        if (!framePending) {
          framePending = true;
          env.raf((t) => { framePending = false; dispatch({type: "frame", t}); });
        }
        break;
      default: break;
    }
    o.onEffect?.(f);
  }

  /** One timer for the engine's next deadline (it re-states it after every step). @param {number} at */
  function scheduleWake(at) {
    if (at === wakeAt) return;
    if (wakeTimer !== null) env.clearTimeout(wakeTimer);
    wakeAt = at;
    wakeTimer = env.setTimeout(() => {
      wakeTimer = null; wakeAt = Infinity;
      dispatch({type: "tick", t: env.now()});
    }, Math.max(0, at - env.now()));
  }

  /** @param {any} e */
  function pos(e) {
    const r = o.canvas.getBoundingClientRect();
    return {x: e.clientX, y: e.clientY,
            nx: (e.clientX - r.left) / (r.width || 1), ny: (e.clientY - r.top) / (r.height || 1)};
  }
  /** @param {any} e @returns {"touch"|"mouse"|"pen"} */
  const kind = (e) => (e.pointerType === "mouse" || e.pointerType === "pen" ? e.pointerType : "touch");
  /** @param {any} e */
  const isChrome = (e) => !!e.target?.closest?.("button, input, [data-chrome]");
  const t = (/** @type {any} */ e) => (typeof e.timeStamp === "number" && e.timeStamp > 0 ? e.timeStamp : env.now());

  /** @type {Array<[EventTarget, string, (e:any) => void, any]>} */
  const listeners = [
    [o.surface, "pointerdown", (e) => {
      if (e.pointerType === "mouse" && e.button > 2) return;            // back/forward: not on the wire
      const chrome = isChrome(e);
      if (!chrome) { try { e.target?.setPointerCapture?.(e.pointerId); } catch { /* gone */ } }
      if (kind(e) !== "touch" && !chrome) e.preventDefault?.();
      dispatch({type: "down", id: e.pointerId, t: t(e), ...pos(e), pointerType: kind(e), button: e.button, chrome});
    }, undefined],
    [o.surface, "pointermove", (e) => {
      dispatch({type: "move", id: e.pointerId, t: t(e), ...pos(e), pointerType: kind(e)});
    }, undefined],
    [o.surface, "pointerup", (e) => {
      dispatch({type: "up", id: e.pointerId, t: t(e), ...pos(e), button: e.button});
    }, undefined],
    [o.surface, "pointercancel", (e) => dispatch({type: "cancel", id: e.pointerId, t: t(e)}), undefined],
    [o.surface, "wheel", (e) => {
      e.preventDefault?.();
      const p = pos(e);
      dispatch({type: "wheel", t: t(e), dx: e.deltaX, dy: e.deltaY, mode: e.deltaMode, nx: p.nx, ny: p.ny});
    }, {passive: false}],
    [o.surface, "contextmenu", (e) => e.preventDefault?.(), undefined],
    [env.win, "blur", () => dispatch({type: "blur", t: env.now()}), undefined],
    [env.doc, "visibilitychange", () => {
      if (env.doc.visibilityState === "hidden") dispatch({type: "blur", t: env.now()});
    }, undefined],
  ];
  for (const [target, name, fn, opts] of listeners) target.addEventListener(name, fn, opts);

  return {
    dispatch,
    /** Suspend while a sheet/other screen covers the stream (R6). @param {boolean} open */
    sheet: (open) => dispatch({type: "sheet", t: env.now(), open}),
    /** The media plane went away / came back (R6). @param {boolean} up */
    stream: (up) => dispatch({type: "stream", t: env.now(), up}),
    /** A finger on/off a modifier chip. @param {import("./gesture.js").Mod} mod @param {"press"|"release"} op */
    chip: (mod, op) => dispatch({type: "chip", t: env.now(), mod, op}),
    /** A physical modifier key. @param {import("./gesture.js").Mod} mod @param {boolean} down */
    modKey: (mod, down) => dispatch({type: "modkey", t: env.now(), mod, down}),
    /** An ordinary key tap by wire name, optionally chorded. @param {string} key @param {import("./gesture.js").Mod[]} [withMods] */
    key: (key, withMods) => dispatch({type: "key", t: env.now(), key, with: withMods}),
    /** Typed text (`code`: wire name of the physical key, for one character). @param {string} text @param {string} [code] */
    text: (text, code) => dispatch({type: "text", t: env.now(), text, code}),
    /** Desktop Alt-Tab step / commit. @param {{shift?:boolean, done?:boolean}} [opts] */
    altTab: (opts = {}) => dispatch({type: "alttab", t: env.now(), ...opts}),
    state: () => st,
    detach() {
      for (const [target, name, fn, opts] of listeners) target.removeEventListener(name, fn, opts);
      if (wakeTimer !== null) env.clearTimeout(wakeTimer);
    },
  };
}

// ------------------------------------------------------------------ loupe (DOM only)

const LOUPE = 176, SPAN = 44, OFFSET = 56;
const LOUPE_COLOURS = {aim: "#4776e8", armed: "#ffb020", cancel: "#ff5d5d"};

/**
 * The magnifier shown while aiming. Draws the guest region under the finger
 * from the video canvas; sits 56 px above the finger, flips below near the top.
 * @param {HTMLCanvasElement} canvas
 */
export function createLoupe(canvas) {
  const el = document.createElement("canvas");
  el.id = "loupe";
  el.width = LOUPE; el.height = LOUPE;
  Object.assign(el.style, {
    position: "fixed", width: `${LOUPE}px`, height: `${LOUPE}px`, borderRadius: "50%",
    border: `3px solid ${LOUPE_COLOURS.aim}`, boxShadow: "0 6px 24px #000a", pointerEvents: "none",
    display: "none", zIndex: "40", background: "#050608",
  });
  document.body.appendChild(el);
  const g = /** @type {CanvasRenderingContext2D} */ (el.getContext("2d"));
  return {
    /** @param {import("./gesture.js").LoupeFx} f */
    show(f) {
      const x = f.x ?? 0, y = f.y ?? 0;
      const cx = (f.nx ?? 0) * canvas.width, cy = (f.ny ?? 0) * canvas.height;
      g.fillStyle = "#050608";
      g.fillRect(0, 0, LOUPE, LOUPE);
      g.drawImage(canvas, cx - SPAN / 2, cy - SPAN / 2, SPAN, SPAN, 0, 0, LOUPE, LOUPE);
      const colour = LOUPE_COLOURS[/** @type {"aim"|"armed"|"cancel"} */ (f.mode)] ?? LOUPE_COLOURS.aim;
      g.strokeStyle = colour; g.lineWidth = 1;
      g.beginPath();
      g.moveTo(LOUPE / 2, 0); g.lineTo(LOUPE / 2, LOUPE);
      g.moveTo(0, LOUPE / 2); g.lineTo(LOUPE, LOUPE / 2);
      g.stroke();
      el.style.borderColor = colour;
      el.style.opacity = f.mode === "cancel" ? "0.5" : "1";
      let top = y - OFFSET - LOUPE;
      if (top < 8) top = y + OFFSET;                                     // flip below near the top edge
      el.style.left = `${Math.min(window.innerWidth - LOUPE - 8, Math.max(8, x - LOUPE / 2))}px`;
      el.style.top = `${top}px`;
      el.style.display = "block";
    },
    hide() { el.style.display = "none"; },
  };
}
