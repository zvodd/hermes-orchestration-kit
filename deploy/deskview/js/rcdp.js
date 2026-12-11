// rcdp wire v2 (media plane) helpers — pure module, used by both the browser
// app (viewer/js/media.js) and the node gate (tools/gate_media.mjs).
// Wire shapes are per viewer/vendor/proto/MEDIA.md:
// - control frames are JSON text {"type","payload"};
// - binary video = u32be header_len | u32be payload_len | JSON descriptor |
//   payload (Annex B H.264);
// - binary audio = "RAU2" magic header (not decoded here, audio is v2-scope);
// - the ticket rides as WebSocket subprotocol `cua.ticket.<ticket>` next to
//   `rcdp.v2` (MEDIA.md §2) — never in the URL.

export const CODEC_H264 = 1;
export const CODEC_BGRA = 2;
export const POLICY_ALLOW_ACTIVATION = 3;

export function isAudioPacket(bytes) {
  return bytes.length >= 24 && bytes[0] === 0x52 && bytes[1] === 0x41 && bytes[2] === 0x55 && bytes[3] === 0x32;
}

/** Parse one length-prefixed video binary frame; null if not video/valid. */
export function parseVideoFrame(bytes) {
  if (bytes.length < 8 || isAudioPacket(bytes)) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const headerLength = view.getUint32(0, false);
  const payloadLength = view.getUint32(4, false);
  if (headerLength > 1 << 20 || bytes.length < 8 + headerLength + payloadLength) return null;
  let header;
  try { header = JSON.parse(new TextDecoder().decode(bytes.subarray(8, 8 + headerLength))); }
  catch { return null; }
  if (header.direction !== "video") return null;
  return {header: header.message, payload: bytes.subarray(8 + headerLength, 8 + headerLength + payloadLength)};
}

/** `interactive_input` control with queued events ("Media" v1 semantics). */
export function inputBatch(sessionId, firstSequence, events) {
  return JSON.stringify({
    type: "interactive_input",
    payload: {session_id: sessionId, first_sequence: firstSequence, events}
  });
}

export function requestKeyframeMessage(sessionId) {
  return JSON.stringify({type: "request_keyframe", payload: {session_id: sessionId}});
}

export function getStatsMessage(sessionId) {
  return JSON.stringify({type: "get_stats", payload: {session_id: sessionId}});
}

/** tap as a media-plane action click (pixel coords inside the session frame). */
export function clickAction(actionId, sessionId, x, y, geometryEpoch, frameSequence) {
  return JSON.stringify({
    type: "action",
    payload: {
      action_id: actionId,
      session_id: sessionId,
      tool: "click",
      arguments: {x: Math.max(0, Math.round(x)), y: Math.max(0, Math.round(y))},
      basis: {kind: "pixel", geometry_epoch: geometryEpoch, frame_sequence: frameSequence}
    }
  });
}

export const textEvent = (text) => ({kind: "text_commit", text});
export const scrollEvent = (nx, ny, deltaX, deltaY) => ({
  kind: "scroll", x_normalized: nx, y_normalized: ny,
  delta_x: deltaX, delta_y: deltaY, phase: "none", momentum_phase: "none", precise: false
});
export const keyEvent = (key, state, modifiers) => ({
  kind: "key", key, state, modifiers: modifiers ?? [], repeat: false
});

/** Fresh input sequence base: contiguous after the first batch adopts it. */
export function newInputSequence() {
  return Math.floor(Math.random() * 1e9) + 1;
}

/** Close codes per MEDIA.md §10, for status text. */
export const closeReason = (code) => ({
  1000: "closed by client",
  4400: "protocol violation",
  4401: "ticket invalid or expired",
  4404: "media session closed",
  4408: "idle timeout",
  4410: "target gone",
  4429: "too many attached sockets",
  4500: "server error"
}[code] ?? "");

/** Encode a frame-image ratio-correct tap from a DOM point to session pixels. */
export function mapPointToSession(clientX, clientY, canvas, frameWidth, frameHeight) {
  const rect = canvas.getBoundingClientRect();
  const nx = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
  const ny = Math.min(1, Math.max(0, (clientY - rect.top) / rect.height));
  return {nx, ny, px: nx * frameWidth, py: ny * frameHeight};
}
