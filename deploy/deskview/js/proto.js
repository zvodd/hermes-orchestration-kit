// Hand-rolled protobuf wire codecs for the handful of cua.env.v1 messages the
// deskview viewer needs. No protobufjs: the messages involved are small and
// stable. Field numbers live in protos/cua/env/v1/{common,windows,stream,
// system}.proto (the vendored contract); do not change them independently.

// ---------------------------------------------------------------- primitives

export function varintWrite(out, value) {
  let v = BigInt(value);
  for (;;) {
    const byte = Number(v & 0x7fn);
    v >>= 7n;
    out.push(v ? byte | 0x80 : byte);
    if (!v) break;
  }
}

const VARINT = 0, FIXED64 = 1, BYTES = 2, FIXED32 = 5;

class Writer {
  constructor() { this.b = []; }
  tag(field, wire) { varintWrite(this.b, (BigInt(field) << 3n) | BigInt(wire)); return this; }
  varint(field, value) {
    if (!value) return this;                                                // proto3 zero skip
    this.tag(field, VARINT);
    varintWrite(this.b, value);
    return this;
  }
  bool(field, value) { return value ? this.varint(field, 1) : this; }
  enum(field, value) { return this.varint(field, value); }                  // 0 = UNSPECIFIED
  fixed64(field, value) {                                                   // little-endian double
    if (!value) return this;
    this.tag(field, FIXED64);
    const view = new DataView(new ArrayBuffer(8));
    view.setFloat64(0, Number(value), true);
    for (let i = 0; i < 8; i++) this.b.push(view.getUint8(i));
    return this;
  }
  bytes(field, value) {
    if (!value || !value.length) return this;                               // skip empty
    this.tag(field, BYTES);
    varintWrite(this.b, value.length);
    this.b.push(...value);
    return this;
  }
  string(field, value) {
    return value ? this.bytes(field, new TextEncoder().encode(value)) : this;
  }
  /** build(subWriter) -> void; empty submessages are skipped. */
  message(field, build) {
    const w = new Writer();
    build(w);
    return this.bytes(field, new Uint8Array(w.b));
  }
  done() { return new Uint8Array(this.b); }
}

class Reader {
  constructor(view) { this.dv = view; this.p = 0; }
  varint() {
    let result = 0n, shift = 0n;
    while (this.p < this.dv.byteLength) {
      const byte = this.dv.getUint8(this.p++);
      result |= BigInt(byte & 0x7f) << shift;
      if (!(byte & 0x80)) return result > 9007199254740991n ? result : Number(result);
      shift += 7n;
    }
    throw new Error("truncated varint");
  }
  fixed64() {
    if (this.p + 8 > this.dv.byteLength) throw new Error("truncated fixed64");
    const value = this.dv.getFloat64(this.p, true);
    this.p += 8;
    return value;
  }
  bytes() {
    const length = this.varint();
    if (this.p + length > this.dv.byteLength) throw new Error("truncated length-prefixed bytes");
    const value = new Uint8Array(this.dv.buffer, this.dv.byteOffset + this.p, length);
    this.p += length;
    return value;
  }
  text() { return new TextDecoder().decode(this.bytes()); }
  /** Reader over the next length-delimited field; advances `this` past it. */
  sub() {
    const slice = this.bytes();
    return new Reader(new DataView(slice.buffer, slice.byteOffset, slice.length));
  }
  /** Walk every field of the message at the current position. */
  each(callback) {
    while (this.p < this.dv.byteLength) {
      const tag = BigInt(this.varint());
      const field = Number(tag >> 3n), wire = Number(tag & 7n);
      callback(field, wire);
    }
  }
  skip(wire) {
    if (wire === VARINT) this.varint();
    else if (wire === FIXED64) this.fixed64();
    else if (wire === BYTES) this.bytes();
    else if (wire === FIXED32) {
      if (this.p + 4 > this.dv.byteLength) throw new Error("truncated fixed32");
      this.p += 4;
    } else throw new Error(`unsupported wire type ${wire}`);
  }
}

// ---------------------------------------------------------------- shared types

function readRect(r) {
  const o = {x: 0, y: 0, width: 0, height: 0};
  r.each((f, w) => {
    const value = w === FIXED64 ? r.fixed64() : (w === VARINT ? r.varint() : (r.skip(w), 0));
    if (f === 1) o.x = value;
    else if (f === 2) o.y = value;
    else if (f === 3) o.width = value;
    else if (f === 4) o.height = value;
  });
  return o;
}

function numberPair(a, b, r) {                                              // PixelSize-style u32 pair
  const o = {a: 0, b: 0};
  r.each((f, w) => {
    const value = r.varint();
    if (f === a) o.a = value;
    else if (f === b) o.b = value;
  });
  return o;
}

export function windowRefMessage(ref, w) {
  w.string(1, ref.id);
  w.varint(2, ref.epoch);
}

function readWindowRef(r) {
  const o = {id: "", epoch: 0};
  r.each((f, w) => {
    if (f === 1) o.id = r.text();
    else if (f === 2) o.epoch = r.varint();
    else r.skip(w);
  });
  return o;
}

function readAppInfo(r) {
  const o = {name: "", appId: "", pid: 0};
  r.each((f, w) => {
    if (f === 1) o.name = r.text();
    else if (f === 2) o.appId = r.text();
    else if (f === 3) o.pid = r.varint();
    else r.skip(w);
  });
  return o;
}

function readWindowInfo(r) {
  const o = {ref: null, title: "", app: null, bounds: null, displayId: "",
             state: 0, kind: 0, focused: false, onScreen: false, zOrder: 0};
  r.each((f, w) => {
    if (f === 1 && w === 2) o.ref = readWindowRef(r.sub());
    else if (f === 2 && w === 2) o.title = r.text();
    else if (f === 3 && w === 2) o.app = readAppInfo(r.sub());
    else if (f === 4 && w === 2) o.bounds = readRect(r.sub());
    else if (f === 5 && w === 2) o.displayId = r.text();
    else if (f === 6 && w === VARINT) o.state = r.varint();
    else if (f === 7 && w === VARINT) o.kind = r.varint();
    else if (f === 8 && w === VARINT) o.focused = r.varint() !== 0;
    else if (f === 9 && w === VARINT) o.onScreen = r.varint() !== 0;
    else if (f === 10 && w === VARINT) o.zOrder = r.varint();
    else r.skip(w);
  });
  return o;
}

function readDisplay(r) {
  const o = {id: "", name: "", primary: false, bounds: null, nativeSize: null,
             scaleFactor: 0, refreshRateHz: 0, rotationDegrees: 0};
  r.each((f, w) => {
    if (f === 1 && w === 2) o.id = r.text();
    else if (f === 2 && w === 2) o.name = r.text();
    else if (f === 3 && w === VARINT) o.primary = r.varint() !== 0;
    else if (f === 4 && w === 2) o.bounds = readRect(r.sub());
    else if (f === 5 && w === 2) { const s = numberPair(1, 2, r.sub()); o.nativeSize = {width: s.a, height: s.b}; }
    else if (f === 6 && w === FIXED64) o.scaleFactor = r.fixed64();
    else if (f === 7 && w === VARINT) o.refreshRateHz = r.varint();
    else if (f === 8 && w === VARINT) o.rotationDegrees = r.varint();
    else r.skip(w);
  });
  return o;
}

function encodeWindowFilter(w, filter) {
  if (!filter) return w;
  w.string(1, filter.titleContains ?? filter.title_contains);
  w.string(2, filter.appNameContains ?? filter.app_name_contains);
  w.string(3, filter.appId ?? filter.app_id);
  w.varint(4, filter.pid);
  w.string(5, filter.displayId ?? filter.display_id);
  w.bool(6, filter.onScreenOnly ?? filter.on_screen_only);
  w.bool(7, filter.includeSystem ?? filter.include_system);
  return w;
}

function readFeature(r) {
  const o = {name: "", supported: false, limitation: ""};
  r.each((f, w) => {
    if (f === 1 && w === 2) o.name = r.text();
    else if (f === 2 && w === VARINT) o.supported = r.varint() !== 0;
    else if (f === 3 && w === 2) o.limitation = r.text();
    else r.skip(w);
  });
  return o;
}

function readMediaGeometry(r) {
  const o = {frameSize: null, scale: 0, logicalBounds: null, geometryEpoch: 0};
  r.each((f, w) => {
    if (f === 1 && w === 2) { const s = numberPair(1, 2, r.sub()); o.frameSize = {width: s.a, height: s.b}; }
    else if (f === 2 && w === FIXED64) o.scale = r.fixed64();
    else if (f === 3 && w === 2) o.logicalBounds = readRect(r.sub());
    else if (f === 4 && w === VARINT) o.geometryEpoch = r.varint();
    else r.skip(w);
  });
  return o;
}

function viewsOf(data) {
  const buffer = data instanceof ArrayBuffer ? data : (data.buffer ?? data);
  return new DataView(buffer, data.byteOffset ?? 0, data.byteLength ?? data.length);
}

// ---------------------------------------------------------------- requests

/** SystemService.GetCapabilities → empty message. */
export function encodeGetCapabilities() { return new Writer().done(); }

/** StreamService.ListTargets{includeWindows, windowFilter}. */
export function encodeListTargets(request) {
  return new Writer()
    .bool(1, request?.includeWindows)
    .message(2, (w) => encodeWindowFilter(w, request?.windowFilter))
    .done();
}

/** WindowsService.ListWindows{filter}. */
export function encodeListWindows(request) {
  return new Writer().message(1, (w) => encodeWindowFilter(w, request?.filter)).done();
}

/** WindowsService.ActivateWindow{window: WindowRef}. */
export function encodeActivateWindow(request) {
  return new Writer().message(1, (w) => windowRefMessage(request.window, w)).done();
}

/**
 * WindowsService.SetWindowBounds — resize/move a remote window. This is how the
 * phone makes a 1280px app fit its own screen instead of pinch-zooming text
 * that was never laid out for 390px.
 *   SetWindowBoundsRequest { WindowRef window=1; Point position=2;
 *                            optional double width=3; optional double height=4 }
 */
export function encodeSetWindowBounds({windowRef, position, width, height}) {
  const w = new Writer();
  w.message(1, (r) => windowRefMessage(windowRef, r));
  if (position) w.message(2, (p2) => p2.varint(1, Math.round(position.x || 0)).varint(2, Math.round(position.y || 0)));
  if (width) w.fixed64(3, width);
  if (height) w.fixed64(4, height);
  return w.done();
}

/** WindowsService.SetWindowBounds... CloseWindowRequest { WindowRef window=1; bool force=2 } */
export function encodeCloseWindow({windowRef, force}) {
  const w = new Writer();
  w.message(1, (r) => windowRefMessage(windowRef, r));
  if (force) w.bool(2, true);
  return w.done();
}

export function decodeCloseWindow(data) {
  const out = {closed: false};
  const r = new Reader(viewsOf(data));
  r.each((f, w) => {
    if (f === 1 && w === 0) out.closed = r.varint() === 1;
    else r.skip(w);
  });
  return out;
}

/** StreamService.OpenMedia (target, codecs, limits, policy, ttl, audio). */
export function encodeOpenMedia(request) {
  const w = new Writer();
  w.message(1, (t) => {                                                    // MediaTarget oneof
    if (request.displayId) t.string(1, request.displayId);
    else if (request.windowRef) t.message(2, (r) => windowRefMessage(request.windowRef, r));
    return t;
  });
  for (const codec of request.codecs ?? []) {                              // repeated enum, inline
    w.tag(2, VARINT);
    varintWrite(w.b, codec);
  }
  return w
    .varint(3, request.maxFps)
    .varint(4, request.maxDimension)
    .varint(5, request.bitrateKbps)
    .enum(6, request.policy)
    .enum(7, request.geometryControl)
    .message(8, (d) => d.varint(1, request.ticketTtlSeconds))              // Duration
    .message(10, (a) => a.bool(1, request.audio?.enabled))                 // AudioOptions
    .bool(11, request.disableVideo)
    .string(12, request.presenceParticipantId)
    .done();
}

/** StreamService.SetPreferences (fps/dimension/bitrate adjustment). */
export function encodeSetPreferences(request) {
  return new Writer()
    .string(1, request.mediaSessionId)
    .varint(2, request.maxFps)
    .varint(3, request.maxDimension)
    .varint(4, request.bitrateKbps)
    .done();
}

/** StreamService.CloseMedia. */
export function encodeCloseMedia(request) {
  return new Writer().string(1, request.mediaSessionId).done();
}

/** StreamService.RequestKeyframe. */
export function encodeRequestKeyframe(request) {
  return new Writer().string(1, request.mediaSessionId).done();
}

// --------------------------------------------------------------- responses

export function decodeGetCapabilities(data) {
  const out = {version: "", protocolVersion: 0, protocolRevision: 0,
               features: [], displays: [], hostname: ""};
  const r = new Reader(viewsOf(data));
  r.each((f, w) => {
    if (f === 1 && w === 2) out.version = r.text();
    else if (f === 2 && w === VARINT) out.protocolVersion = r.varint();
    else if (f === 3 && w === VARINT) out.protocolRevision = r.varint();
    else if (f === 9 && w === 2) out.displays.push(readDisplay(r.sub()));
    else if (f === 10 && w === 2) out.features.push(readFeature(r.sub()));
    else if (f === 11 && w === 2) out.hostname = r.text();
    else r.skip(w);
  });
  return out;
}

export function decodeListWindows(data) {
  const out = {windows: []};
  const r = new Reader(viewsOf(data));
  r.each((f, w) => {
    if (f === 1 && w === 2) out.windows.push(readWindowInfo(r.sub()));
    else r.skip(w);
  });
  return out;
}

export function decodeListTargets(data) {
  const out = {targets: [], codecs: []};
  const r = new Reader(viewsOf(data));
  r.each((f, w) => {
    if (f === 1 && w === 2) out.targets.push(readStreamTarget(r.sub()));
    else if (f === 2 && w === VARINT) out.codecs.push(r.varint());
    else r.skip(w);
  });
  return out;
}

function readStreamTarget(r) {
  const t = {display: null, window: null, available: false, limitation: ""};
  r.each((f, w) => {
    if (f === 1 && w === 2) t.display = readDisplay(r.sub());
    else if (f === 2 && w === 2) t.window = readWindowInfo(r.sub());
    else if (f === 3 && w === VARINT) t.available = r.varint() !== 0;
    else if (f === 4 && w === 2) t.limitation = r.text();
    else r.skip(w);
  });
  return t;
}

export function decodeOpenMedia(data) {
  const out = {mediaSessionId: "", ticket: "", wsPath: "", codec: 0, maxFps: 0,
               maxDimension: 0, bitrateKbps: 0, policy: 0, geometryControl: 0,
               geometry: null, wireVersion: 0};
  const r = new Reader(viewsOf(data));
  r.each((f, w) => {
    if (f === 1 && w === 2) out.mediaSessionId = r.text();
    else if (f === 2 && w === 2) out.ticket = r.text();
    else if (f === 4 && w === 2) out.wsPath = r.text();
    else if (f === 6 && w === VARINT) out.codec = r.varint();
    else if (f === 7 && w === VARINT) out.maxFps = r.varint();
    else if (f === 8 && w === VARINT) out.maxDimension = r.varint();
    else if (f === 9 && w === VARINT) out.bitrateKbps = r.varint();
    else if (f === 10 && w === VARINT) out.policy = r.varint();
    else if (f === 11 && w === VARINT) out.geometryControl = r.varint();
    else if (f === 12 && w === 2) out.geometry = readMediaGeometry(r.sub());
    else if (f === 13 && w === VARINT) out.wireVersion = r.varint();
    else r.skip(w);
  });
  return out;
}

export function decodeActivateWindow(data) {
  const out = {window: null};
  const r = new Reader(viewsOf(data));
  r.each((f, w) => {
    if (f === 1 && w === 2) out.window = readWindowInfo(r.sub());
    else r.skip(w);
  });
  return out;
}

export function decodeSetPreferences(data) {
  const out = {maxFps: 0, maxDimension: 0, bitrateKbps: 0};
  const r = new Reader(viewsOf(data));
  r.each((f, w) => {
    if (f === 1) out.maxFps = r.varint();
    else if (f === 2) out.maxDimension = r.varint();
    else if (f === 3) out.bitrateKbps = r.varint();
    else r.skip(w);
  });
  return out;
}

export function decodeCloseMedia() { return {}; }

// ---------------------------------------------------------------- clipboard
// cua.env.v1.ComputerService.{Get,Set}Clipboard (docs/computer.proto, recovered
// by reflection; verified live in docs/probes.md §2.5):
//   ClipboardContent { optional string text = 1; repeated string file_paths = 2;
//                      optional bytes image_png = 3; }
//   GetClipboardResponse { ClipboardContent content = 1; uint64 generation = 2; }
//   SetClipboardRequest  { ClipboardContent content = 1; }   // replaces every flavor
//   SetClipboardResponse { uint64 generation = 1; }
// Written outside `Writer` on purpose: `text`/`image_png` are `optional`, so an
// empty value must still be emitted (presence matters), and a 1 MiB text or a
// 16 MiB PNG cannot go through `push(...bytes)`.

export const CLIPBOARD_TEXT_LIMIT = 1024 * 1024;                           // bytes of UTF-8
export const CLIPBOARD_IMAGE_LIMIT = 16 * 1024 * 1024;

/** Length-delimited field (tag + length + payload) as byte chunks. */
function lenDelimited(field, payload) {
  const head = [];
  varintWrite(head, (field << 3) | BYTES);
  varintWrite(head, payload.byteLength);
  return [new Uint8Array(head), payload];
}

function concatChunks(chunks) {
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.byteLength, 0));
  let at = 0;
  for (const c of chunks) { out.set(c, at); at += c.byteLength; }
  return out;
}

/** ClipboardContent{text?, filePaths?, imagePng?} → bytes. `undefined` = flavor absent. */
export function encodeClipboardContent({text, filePaths, imagePng} = {}) {
  const chunks = [];
  if (text !== undefined && text !== null) chunks.push(...lenDelimited(1, new TextEncoder().encode(text)));
  for (const path of filePaths ?? []) chunks.push(...lenDelimited(2, new TextEncoder().encode(path)));
  if (imagePng !== undefined && imagePng !== null) chunks.push(...lenDelimited(3, imagePng));
  return concatChunks(chunks);
}

/** ComputerService.GetClipboard → empty request. */
export function encodeGetClipboard() { return new Uint8Array(0); }

/** ComputerService.SetClipboard{content}. Replaces every flavor on the guest. */
export function encodeSetClipboard(content) {
  return concatChunks(lenDelimited(1, encodeClipboardContent(content)));
}

function readClipboardContent(r) {
  const o = {filePaths: []};                                               // text/imagePng only when present
  r.each((f, w) => {
    if (f === 1 && w === BYTES) o.text = r.text();
    else if (f === 2 && w === BYTES) o.filePaths.push(r.text());
    else if (f === 3 && w === BYTES) o.imagePng = r.bytes().slice();       // own copy: outlives the response
    else r.skip(w);
  });
  return o;
}

/** → {content: {text?, filePaths, imagePng?}, generation} (generation may be a BigInt past 2^53). */
export function decodeGetClipboard(data) {
  const out = {content: {filePaths: []}, generation: 0};
  const r = new Reader(viewsOf(data));
  r.each((f, w) => {
    if (f === 1 && w === BYTES) out.content = readClipboardContent(r.sub());
    else if (f === 2 && w === VARINT) out.generation = r.varint();
    else r.skip(w);
  });
  return out;
}

/** → {generation}. */
export function decodeSetClipboard(data) {
  const out = {generation: 0};
  const r = new Reader(viewsOf(data));
  r.each((f, w) => {
    if (f === 1 && w === VARINT) out.generation = r.varint();
    else r.skip(w);
  });
  return out;
}
