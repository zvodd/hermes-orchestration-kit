// Browser media plane: attaches the ticketed WebSocket, decodes H.264 with
// WebCodecs, paints the session's frame to a canvas, and carries input batches
// (`interactive_input`) up the same socket. What the input *means* is decided
// by js/gesture.js; this file only validates, numbers and delivers it.
// Reconnect/backoff and CloseMedia-before-open live in app.js.

import { parseVideoFrame, isAudioPacket, inputBatch, requestKeyframeMessage,
         getStatsMessage, newInputSequence, closeReason } from "./rcdp.js";

export class MediaStream {
  /**
   * @param {object} options
   *   canvas:      HTMLCanvasElement the video renders into
   *   wsUrl:       "wss(s)://host/media"
   *   ticket:      bearer ticket from OpenMedia (subprotocol, not URL)
   *   sessionId:   media_session_id
   *   onStatus:    (text) => void   - everything protocol-visible lands here
   *   onAction:    (kind, ok, detail) => void - action_result / input acks
   *   onLive:      (fps, bitrateKbps, idle) => void - 1 Hz indicator updates
   *   onEnded:     (closeCode) => void - unexpected socket loss (reconnect)
   */
  constructor({canvas, wsUrl, ticket, sessionId, onStatus, onAction, onLive, onEnded, onFirstFrame}) {
    Object.assign(this, {canvas, wsUrl, ticket, sessionId, onStatus, onAction, onLive, onEnded, onFirstFrame});
    this.context = canvas.getContext("2d", {alpha: false});
    this.frame = {width: 0, height: 0, geometryEpoch: 0};                     // authoritative render map
    this.codecEpoch = -1;
    this.decoder = null;
    this.needKey = true;
    this.awaitingKeyframe = true;
    this.sequencer = new InputSequencer(newInputSequence());
    this.pendingEvents = [];
    this.lastAction = "";
    this.lastStats = null;
    this.byTimestamp = new Map();
    this.withinSecond = {frames: 0, bytes: 0, at: performance.now()};
    this.userClosed = false;
    this.statsTimer = setInterval(() => this.socket?.readyState === 1 &&
                       this.socket.send(getStatsMessage(this.sessionId)), 2000);
    this.liveTimer = setInterval(() => this.liveTick(), 1000);
    this.attach();
  }

  attach() {
    if (this.socket) return;                                                  // attached once
    this.onStatus("Attaching media socket…");
    const ws = new WebSocket(this.wsUrl, ["rcdp.v2", `cua.ticket.${this.ticket}`]);
    ws.binaryType = "arraybuffer";
    ws.onopen = () => this.onStatus("Attached; waiting for hello…");
    ws.onerror = () => this.onStatus("Media socket error (401: ticket invalid, 410: session gone)");
    ws.onclose = (event) => {
      this.socket = null;
      // A deliberate switch/teardown must not paint an error line over the new
      // stream's status (1006 is what CloseMedia looks like from here).
      if (this.userClosed) return;
      const reason = closeReason(event.code);
      this.onStatus(`Media socket closed (${event.code}${reason ? `: ${reason}` : ""})`);
      if (!this.userClosed) this.onEnded?.(event.code, reason);
    };
    ws.onmessage = (event) => {
      try {
        if (typeof event.data === "string") this.control(JSON.parse(event.data));
        else this.binary(new Uint8Array(event.data));
      } catch (error) {
        this.onStatus(`Protocol error: ${error.message}`);
      }
    };
    this.socket = ws;
  }

  send(text) {
    if (this.socket?.readyState === 1) this.socket.send(text);
  }

  liveTick() {
    const {frames, at} = this.withinSecond;
    this.withinSecond = {frames: 0, bytes: 0, at: performance.now()};
    const fps = frames * 1000 / (performance.now() - at);
    const p = this.lastStats ?? {};
    this.onLive?.({fps, bitrateKbps: p.encoder_bitrate_kbps, targetIdle: p.target_idle,
                   lastFrameAgeMs: p.last_frame_age_ms});
  }

  die() {
    this.userClosed = true;
    clearInterval(this.statsTimer);
    clearInterval(this.liveTimer);
    try { this.socket?.close(1000); } catch {}
    this.socket = null;
    if (this.decoder && this.decoder.state !== "closed") this.decoder.close();
    this.decoder = null;
  }

  // ---------------------------------------------------------------- control

  control(message) {
    const {type, payload} = message;
    if (type === "session_opened") {
      this.sessionOpened = payload;
      this.frame.width = payload.geometry?.width_px ?? payload.geometry?.frame_size?.width;
      this.frame.height = payload.geometry?.height_px ?? payload.geometry?.frame_size?.height;
      this.frame.geometryEpoch = payload.geometry_epoch ?? 0;
      this.onStatus(`Streaming ${payload.target?.kind === "display" ? `display ${payload.target.display_id}` : payload.target?.handle} ` +
                    `(${payload.codec}, policy ${payload.policy})`);
      this.flushInput();                                                      // anything queued while attaching
    } else if (type === "lifecycle") {
      const event = payload.event ?? {};
      if (event.kind === "geometry_changed") this.setFrame(event.geometry, event.geometry_epoch);
      else if (event.kind === "closed") this.onStatus("Target closed — pick another window");
      else if (event.kind === "suspended") this.onStatus("Target capture suspended");
      else if (event.kind === "resumed") this.onStatus("Target capture resumed");
      else if (event.kind === "title_changed") this.onTitle?.(event.title);
    } else if (type === "action_result") {
      this.onAction("click", !!payload.delivered, describeInputError(payload.error));
    } else if (type === "interactive_input_acknowledgement") {
      // Delivered or not, an ack means the batch was consumed (MEDIA.md §6).
      this.sequencer.ack(payload.through_sequence);
      this.onAction("input", !!payload.delivered, describeInputError(payload.error));
    } else if (type === "error") {
      if (payload.code === "input_sequence_gap" || payload.code === "invalid_message") {
        const replay = this.sequencer.reject(payload.code, payload.expected_sequence);
        if (replay.length && this.socket?.readyState === 1) {
          for (const b of replay) this.send(inputBatch(this.sessionId, this.sequencer.take(b.events, b.isolated), b.events));
        }
        this.flushInput();
        if (this.sequencer.quiet) return;                                     // a stale copy we already replayed
      }
      this.onStatus(`Media error: ${payload.code ?? ""} ${payload.message ?? ""}`);
    } else if (type === "stats") {
      this.lastStats = payload;
    } else if (type === "audio_config") {
      this.onStatus("audio track (audio is out of scope; ignoring)");
    }
  }

  setFrame(geometry, geometryEpoch) {
    if (geometry?.width_px) { this.frame.width = geometry.width_px; this.frame.height = geometry.height_px; }
    if (geometryEpoch !== undefined) this.frame.geometryEpoch = geometryEpoch;
  }

  // ---------------------------------------------------------------- video

  binary(bytes) {
    if (isAudioPacket(bytes)) return;                                         // audio out of scope
    const parsed = parseVideoFrame(bytes);
    if (!parsed) return;
    const d = parsed.header;
    if (this.sessionId && d.session_id !== this.sessionId) return;
    this.withinSecond.frames++;
    if (this.firstFrameSeen !== true) { this.firstFrameSeen = true; this.onFirstFrame?.(); }
    this.withinSecond.bytes += parsed.payload.byteLength;
    this.frame.width = d.width_px ?? this.frame.width;
    this.frame.height = d.height_px ?? this.frame.height;
    this.frame.geometryEpoch = d.geometry_epoch ?? this.frame.geometryEpoch;

    // Insecure origin (plain http, e.g. a netbird IP): no WebCodecs, so the
    // session is opened with BGRA. No decoder involved — swizzle and paint.
    if (d.codec === "bgra") { this.paintBgra(d, parsed.payload); return; }

    if (d.codec !== "h264" && d.codec !== undefined && this.codecEpoch !== d.codec_epoch) {
      this.onStatus(`Unexpected codec ${d.codec} (wanted h264)`);
      return;
    }
    if (d.codec_epoch !== undefined && d.codec_epoch !== this.codecEpoch) {
      if (!d.keyframe) { this.requestKeyframe(); return; }
      this.configure(d.codec_epoch, parsed.payload);
    }
    // Sequences start anywhere (MEDIA.md §6); gaps mean replaced frames.
    if (this.lastSequence && d.sequence > this.lastSequence + 1 && !d.keyframe) this.awaitingKeyframe = true;
    if (this.awaitingKeyframe && !d.keyframe) { this.requestKeyframe(); return; }
    if (this.decoder?.decodeQueueSize > 4 && !d.keyframe) { this.awaitingKeyframe = true; this.requestKeyframe(); return; }
    if (d.keyframe) this.awaitingKeyframe = false;
    this.lastSequence = d.sequence;
    this.byTimestamp.set(d.capture_timestamp_us, d.sequence);
    if (this.byTimestamp.size > 256) this.byTimestamp.delete(this.byTimestamp.keys().next().value);
    this.decoder?.decode(new EncodedVideoChunk({
      type: d.keyframe ? "key" : "delta",
      timestamp: d.capture_timestamp_us,
      data: parsed.payload
    }));
  }

  configure(epoch, keyframeBytes) {
    if (!("VideoDecoder" in window)) throw new Error("no WebCodecs in this browser (needs HTTPS)");
    if (this.decoder && this.decoder.state !== "closed") this.decoder.close();
    this.decoder = new VideoDecoder({
      output: (frame) => this.paint(frame),
      error: (error) => {
        this.onStatus(`Decoder error: ${error.message}`);
        this.codecEpoch = -1;
        this.awaitingKeyframe = true;
        this.requestKeyframe();
      }
    });
    this.decoder.configure({codec: h264CodecString(keyframeBytes), optimizeForLatency: true,
                            hardwareAcceleration: "no-preference"});
    this.codecEpoch = epoch;
    this.awaitingKeyframe = true;
    this.byTimestamp = new Map();
  }

  paint(frame) {
    const canvas = this.canvas;
    if (canvas.width !== frame.displayWidth || canvas.height !== frame.displayHeight) {
      canvas.width = frame.displayWidth;                                      // backing store = frame size
      canvas.height = frame.displayHeight;
    }
    this.context.drawImage(frame, 0, 0);
    const sequence = this.byTimestamp.get(frame.timestamp);
    this.byTimestamp.delete(frame.timestamp);
    frame.close();
    if (sequence !== undefined && this.socket?.readyState === 1) {            // latest-frame flow control
      this.send(JSON.stringify({type: "frame_ack", payload: {
        session_id: this.sessionId, sequence, decode_queue_size: this.decoder?.decodeQueueSize ?? 0}}));
    }
  }

  requestKeyframe() {
    const now = performance.now();
    if (now - this.lastKeyframeAt < 1000) return;
    this.lastKeyframeAt = now;
    this.send(requestKeyframeMessage(this.sessionId));
  }

  // ---------------------------------------------------------------- input

  /** Queue wire events; one batch per microtask burst. Invalid events are fixed or dropped here. */
  queue(events) {
    if (!Array.isArray(events)) events = [events];
    const wasEmpty = this.pendingEvents.length === 0;
    for (const raw of events) {
      for (const event of sanitizeEvent(raw)) {
        if (validEvent(event)) this.pendingEvents.push(event);
        else this.onStatus(`dropped an invalid ${raw?.kind ?? "input"} event`);
      }
    }
    // Flush once per burst: schedule when the queue was EMPTY before this push.
    if (wasEmpty && this.pendingEvents.length) queueMicrotask(() => this.flushInput());
  }

  /**
   * Send everything pending, 64 events per batch (all of it — a long queue is
   * never stranded). Nothing is numbered or sent until the socket is open, so a
   * batch cannot be "sent" into a closed socket and still consume sequence numbers.
   */
  flushInput() {
    if (this.socket?.readyState !== 1) {
      if (this.pendingEvents.length > MAX_PENDING) this.pendingEvents.splice(0, this.pendingEvents.length - MAX_PENDING);
      return;
    }
    while (this.pendingEvents.length) {
      const events = this.pendingEvents.splice(0, 64);
      this.send(inputBatch(this.sessionId, this.sequencer.take(events), events));
    }
  }

  /** Normalized pointer event (0..1 inside the session frame). No `modifiers`
   *  attribute: the server ignores it on pointers (probes.md §2.1) — held
   *  modifiers are real key events from the gesture engine. */
  pointer(phase, button, nx, ny) {
    this.queue({kind: "pointer", phase, button: button ?? null,
                x_normalized: nx, y_normalized: ny, modifiers: []});
  }

  /** Raw BGRA frame -> canvas. No WebCodecs; used when the origin is not secure. */
  paintBgra(d, payload) {
    const w = d.width_px | 0, h = d.height_px | 0;
    if (!w || !h || payload.byteLength < w * h * 4) { this.onStatus("short BGRA frame"); return; }
    if (this.canvas.width !== w || this.canvas.height !== h) { this.canvas.width = w; this.canvas.height = h; }
    const src = new Uint8ClampedArray(payload.buffer, payload.byteOffset, w * h * 4);
    const out = this.bgraScratch && this.bgraScratch.length === src.length
      ? this.bgraScratch : (this.bgraScratch = new Uint8ClampedArray(src.length));
    for (let i = 0; i < src.length; i += 4) {                                 // BGRA -> RGBA
      out[i] = src[i + 2]; out[i + 1] = src[i + 1]; out[i + 2] = src[i]; out[i + 3] = src[i + 3];
    }
    this.context.putImageData(new ImageData(out, w, h), 0, 0);
    this.lastSequence = d.sequence;
  }
}

/** `avc1.PPCCLL` from the first SPS of an Annex B access unit. */
export function h264CodecString(bytes) {
  for (let i = 0; i + 4 < bytes.length; i++) {
    if (bytes[i] === 0 && bytes[i + 1] === 0 && (bytes[i + 2] === 1 || (bytes[i + 2] === 0 && bytes[i + 3] === 1))) {
      const at = bytes[i + 2] === 1 ? i + 3 : i + 4;
      if ((bytes[at] & 0x1f) === 7 && at + 3 < bytes.length) {
        return `avc1.${[bytes[at + 1], bytes[at + 2], bytes[at + 3]]
          .map(v => v.toString(16).padStart(2, "0")).join("").toUpperCase()}`;
      }
    }
  }
  throw new Error("H.264 keyframe without SPS");
}

// ---------------------------------------------------------------- input sequencing

/** At most this many events wait for a socket that is not open yet. */
const MAX_PENDING = 512;

/**
 * Sequence accounting for `interactive_input` (MEDIA.md §6, probes.md §2.6).
 *
 * Each batch gets exactly one response, in order: an ack (consumed — even with
 * `delivered:false`) or an error. A batch rejected with `invalid_message` was
 * never consumed, so its `first_sequence` must be reused; one rejected with
 * `input_sequence_gap` says which sequence the server wants. Either way every
 * batch already sent after it is doomed (the server rejects each with a gap),
 * so the client rewinds once, replays the doomed batches renumbered — an `up`
 * in one of them must not be lost, or a button/modifier stays held in the
 * guest — and ignores exactly that many stale rejections.
 *
 * An `invalid_message` batch is replayed *isolated*: one event per batch, so
 * only the offending event fails again; an isolated batch that is rejected is
 * dropped for good. That finds the bad event even when the server is stricter
 * than `validEvent`, and it cannot loop.
 */
export class InputSequencer {
  /** @param {number} first */
  constructor(first) {
    this.next = first;
    /** @type {{first:number, events:object[], isolated:boolean}[]} sent, not yet acknowledged */
    this.inflight = [];
    this.ignore = 0;
    /** true when the last reject() was a stale copy (no news for the user) */
    this.quiet = false;
  }

  /**
   * Number a batch about to be sent.
   * @param {object[]} events @param {boolean} [isolated] a one-event retry of an invalid batch
   * @returns {number} its first_sequence
   */
  take(events, isolated = false) {
    const first = this.next;
    this.inflight.push({first, events, isolated});
    if (this.inflight.length > 256) this.inflight.shift();                    // unacked forever: stop tracking
    this.next += events.length;
    return first;
  }

  /** @param {number|undefined} through last sequence the server consumed */
  ack(through) {
    if (typeof through !== "number") { this.inflight.shift(); return; }
    while (this.inflight.length && this.inflight[0].first + this.inflight[0].events.length - 1 <= through) {
      this.inflight.shift();
    }
  }

  /**
   * @param {string} code "invalid_message" | "input_sequence_gap"
   * @param {number|undefined} expected the gap error's expected_sequence
   * @returns {{events:object[], isolated:boolean}[]} batches to send again, in order
   */
  reject(code, expected) {
    if (this.ignore > 0) { this.ignore--; this.quiet = true; return []; }
    this.quiet = false;
    const rejected = this.inflight.shift();
    const doomed = this.inflight.splice(0);
    this.ignore = doomed.length;
    const later = doomed.map(({events, isolated}) => ({events, isolated}));
    if (code === "input_sequence_gap" && Number.isFinite(expected)) {
      this.next = /** @type {number} */ (expected);
      return rejected ? [{events: rejected.events, isolated: rejected.isolated}, ...later] : later;
    }
    // invalid_message: the batch never existed, so its first_sequence is reused.
    if (!rejected) return later;
    this.next = rejected.first;
    if (rejected.isolated) return later;                                       // the bad event itself: drop it
    const retry = rejected.events.filter(validEvent).map(e => ({events: [e], isolated: true}));
    return [...retry, ...later];
  }
}

const MODIFIER_ATTR = {control: "control", ctrl: "control", shift: "shift",
                       option: "option", alt: "option", command: "command", meta: "command", super: "command"};
const BUTTONS = new Set(["left", "right", "middle", null]);
const POINTER_PHASES = new Set(["down", "move", "up"]);
const SCROLL_PHASES = new Set(["none", "began", "changed", "ended"]);
const TEXT_LIMIT = 65536;                                                       // bytes of UTF-8 per text_commit

/**
 * Make an event wire-legal where that is unambiguous: modifier attribute names
 * mapped to the four the server accepts (`alt`/`meta` reject the whole batch —
 * probes.md §2.1), coordinates clamped, over-long text split. Returns 1+ events.
 * @returns {object[]}
 */
export function sanitizeEvent(event) {
  if (!event || typeof event !== "object") return [event];
  const out = {...event};
  if (Array.isArray(out.modifiers)) {
    out.modifiers = [...new Set(out.modifiers.map(m => MODIFIER_ATTR[String(m).toLowerCase()]).filter(Boolean))];
  }
  for (const k of ["x_normalized", "y_normalized"]) {
    if (typeof out[k] === "number" && Number.isFinite(out[k])) out[k] = Math.min(1, Math.max(0, out[k]));
  }
  if (out.kind === "text_commit" && typeof out.text === "string" && new TextEncoder().encode(out.text).byteLength > TEXT_LIMIT) {
    const parts = [];
    let chunk = "", size = 0;
    for (const ch of out.text) {
      const n = new TextEncoder().encode(ch).byteLength;
      if (size + n > TEXT_LIMIT) { parts.push(chunk); chunk = ""; size = 0; }
      chunk += ch; size += n;
    }
    if (chunk) parts.push(chunk);
    return parts.map(text => ({...out, text}));
  }
  return [out];
}

/** Would the server accept this event? (The `invalid_message` rules found by the probes.) */
export function validEvent(e) {
  if (!e || typeof e !== "object") return false;
  const coord = (v) => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1;
  const mods = (m) => m === undefined || (Array.isArray(m) && m.every(x => ["control", "shift", "option", "command"].includes(x)));
  switch (e.kind) {
    case "pointer": return POINTER_PHASES.has(e.phase) && BUTTONS.has(e.button ?? null) &&
                           coord(e.x_normalized) && coord(e.y_normalized) && mods(e.modifiers);
    case "scroll": return coord(e.x_normalized) && coord(e.y_normalized) &&
                          Number.isFinite(e.delta_x) && Number.isFinite(e.delta_y) &&
                          SCROLL_PHASES.has(e.phase ?? "none") && SCROLL_PHASES.has(e.momentum_phase ?? "none");
    case "key": return typeof e.key === "string" && e.key.length > 0 && (e.state === "down" || e.state === "up") && mods(e.modifiers);
    case "text_commit": return typeof e.text === "string" && e.text.length > 0 &&
                               new TextEncoder().encode(e.text).byteLength <= TEXT_LIMIT;
    default: return false;
  }
}

/**
 * Human text for an ack/action error. Unknown key names come back as
 * `window_unavailable` (misleading — nothing is wrong with the window;
 * probes.md §2.4), so say what actually happened.
 */
export function describeInputError(error) {
  if (!error) return "";
  if (typeof error === "string") return error;
  const message = String(error.message ?? "");
  const unsupported = /^unsupported key name (.+)$/.exec(message);
  if (unsupported) return `the remote has no key named “${unsupported[1]}”`;
  const nokey = /^no keycode maps to (.+)$/.exec(message);
  if (nokey) return `the remote keyboard layout has no key for “${nokey[1]}”`;
  return [error.code, message].filter(Boolean).join(": ");
}
