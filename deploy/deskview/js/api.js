// gRPC-Web client for cua-spacesd (application/grpc-web+proto, unary only).
//
// Verified against cua-spacesd 0.8.0: CORS `*`, so a plain browser fetch needs
// no proxy. Framing: request = 0x00 | u32be(len) | protobuf; response =
// [0x00 | u32be(len) | message]* followed by a trailer frame (flag 0x01, or
// 0x80 as this server sends) carrying "grpc-status"/"grpc-message". Failed
// RPCs may surface the status as HTTP headers; all become thrown errors.

import { encodeGetCapabilities, encodeListWindows, encodeListTargets,
         encodeOpenMedia, encodeActivateWindow, encodeCloseMedia,
         encodeSetPreferences, encodeRequestKeyframe, encodeSetWindowBounds, encodeCloseWindow,
         decodeGetCapabilities, decodeListWindows, decodeListTargets,
         decodeOpenMedia, decodeActivateWindow, decodeCloseMedia,
         decodeSetPreferences, decodeCloseWindow,
         encodeGetClipboard, encodeSetClipboard, decodeGetClipboard, decodeSetClipboard,
         CLIPBOARD_TEXT_LIMIT, CLIPBOARD_IMAGE_LIMIT } from "./proto.js";

const DATA = 0x00;
const isNodeTransport = typeof process !== "undefined" && !!process.versions?.node;

export function grpcFrame(userFlag, message) {
  const frame = new Uint8Array(5 + message.byteLength);
  frame[0] = userFlag;
  new DataView(frame.buffer).setUint32(1, message.byteLength, false);
  frame.set(message, 5);
  return frame;
}

export function parseGrpcWeb(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const messages = [];
  let status = null, messageText = "";
  let p = 0;
  while (p < bytes.byteLength) {
    if (p + 5 > bytes.byteLength) throw new Error("truncated grpc-web frame");
    const flag = view.getUint8(p);
    const length = view.getUint32(p + 1, false);
    const start = p + 5, end = Math.min(start + length, bytes.byteLength);
    const chunk = new Uint8Array(bytes.buffer, bytes.byteOffset + start, end - start);
    // A zero-length DATA frame is a VALID empty protobuf message (a response with
    // every field at its default), e.g. ListWindows with no windows. Dropping it
    // made an empty window list look like a protocol error.
    if (flag === DATA) messages.push(chunk);
    else {                                                                  // trailer: 0x01 or this server's 0x80
      for (const line of new TextDecoder().decode(chunk).split(/\r?\n/)) {
        const sep = line.indexOf(":");
        if (sep < 0) continue;
        const key = line.slice(0, sep).trim().toLowerCase();
        const value = line.slice(sep + 1).trim();
        if (key === "grpc-status") status = Number(value);
        else if (key === "grpc-message") messageText = decodeGrpcMessage(value);
      }
    }
    p = start + length;
  }
  return {messages, status, messageText};
}

function decodeGrpcMessage(value) {
  try { return decodeURIComponent(value.replace(/\+/g, " ")); }
  catch { return value; }
}

/** POST bytes; return {ok, status, headers.get(), bodyBytes. Network → throw. */
async function httpPost(url, headers, bodyBytes, timeoutMs) {
  if (isNodeTransport) {
    const http = await import(String(url.startsWith("https:") ? "node:https" : "node:http"));
    return await new Promise((resolve, reject) => {
      const request = http.request(url, {method: "POST", headers}, (response) => {
        const chunks = [];
        response.on("data", (chunk) => chunks.push(new Uint8Array(chunk)));
        response.on("end", () => resolve({
          ok: response.statusCode >= 200 && response.statusCode < 300,
          status: response.statusCode,
          header: (name) => response.headers[name.toLowerCase()] ?? null,
          bodyBytes: new Uint8Array(Buffer.concat(chunks))
        }));
      });
      request.on("error", (error) =>
        reject(Object.assign(error, {kind: "network"})));
      request.setTimeout(timeoutMs, () => request.destroy(new Error("timeout")));
      request.end(bodyBytes);
    });
  }
  const response = await fetch(url, {
    method: "POST",
    headers,
    body: bodyBytes,
    cache: "no-store",
    signal: AbortSignal.timeout(timeoutMs)
  });
  return {
    ok: response.ok,
    status: response.status,
    header: (name) => response.headers.get(name),
    bodyBytes: new Uint8Array(await response.arrayBuffer())
  };
}

/** POST one unary RPC (`path` is `Service/Method`); resolve message bytes. */
export async function grpcCall(host, token, path, requestBytes, timeoutMs = 20000) {
  const url = `${host.replace(/\/$/, "")}/cua.env.v1.${path.split("/")[0]}/${path.split("/")[1]}`;
  let post;
  try {
    post = await httpPost(url, {
      "content-type": "application/grpc-web+proto",
      "x-grpc-web": "1",
      "authorization": `Bearer${" "}${token}`
    }, grpcFrame(DATA, requestBytes), timeoutMs);
  } catch (error) {
    throw Object.assign(new Error(`network error calling ${path}: ${error?.message ?? error}`),
                        {kind: "network"});
  }
  const parsed = parseGrpcWeb(post.bodyBytes);
  const headerStatus = post.header("grpc-status");
  const headerMessage = post.header("grpc-message");
  const status = parsed.status ?? (headerStatus !== null ? Number(headerStatus) : null);
  const messageText = parsed.messageText || (headerMessage ? decodeGrpcMessage(headerMessage) : "");
  if (status !== null && status !== 0) {
    throw new Error(`${path}: grpc-status ${status}${messageText ? `: ${messageText}` : ""}`);
  }
  if (!post.ok || parsed.messages.length === 0) {
    throw new Error(`${path}: HTTP ${post.status} with no rpc message${messageText ? `: ${messageText}` : ""}`);
  }
  return parsed.messages[0];
}

/** Typed wrapper over the control-plane RPCs the viewer uses. */
export class SpacesdApi {
  constructor(host, token) {
    this.host = host.replace(/\/$/, "");
    this.token = token;
  }

  #call(path, bytes) {
    return grpcCall(this.host, this.token, path, bytes);
  }

  /** Health/capability probe for the connect screen (SystemService/GetCapabilities). */
  async getCapabilities() {
    const bytes = await this.#call("SystemService/GetCapabilities", encodeGetCapabilities());
    return decodeGetCapabilities(bytes);
  }

  /** WindowsService/ListWindows (empty filter → default sensible list). */
  async listWindows() {
    const bytes = await this.#call("WindowsService/ListWindows", encodeListWindows({}));
    return decodeListWindows(bytes);
  }

  /** StreamService/ListTargets{include_windows:Boolean}. */
  async listTargets(includeWindows) {
    const bytes = await this.#call("StreamService/ListTargets",
                                   encodeListTargets({includeWindows}));
    return decodeListTargets(bytes);
  }

  /** StreamService/OpenMedia → {mediaSessionId,ticket,wsPath,geometry,...}. */
  async openMedia(request) {
    const bytes = await this.#call("StreamService/OpenMedia", encodeOpenMedia(request));
    return decodeOpenMedia(bytes);
  }

  /** StreamService/SetPreferences → {maxFps,maxDimension,bitrateKbps}. */
  async setPreferences(request) {
    const bytes = await this.#call("StreamService/SetPreferences", encodeSetPreferences(request));
    return decodeSetPreferences(bytes);
  }

  /** StreamService/RequestKeyframe (control-plane equivalent). */
  async requestKeyframe(mediaSessionId) {
    await this.#call("StreamService/RequestKeyframe", encodeRequestKeyframe({mediaSessionId}));
  }

  /** WindowsService/ActivateWindow → {window|null}. */
  async activateWindow(windowRef) {
    const bytes = await this.#call("WindowsService/ActivateWindow",
                                   encodeActivateWindow({window: windowRef}));
    return decodeActivateWindow(bytes);
  }

  /** WindowsService/RestoreWindow — needed before a resize if the window is maximized. */
  async restoreWindow(windowRef) {
    const bytes = await this.#call("WindowsService/RestoreWindow", encodeActivateWindow({window: windowRef}));
    return decodeActivateWindow(bytes);
  }

  /** WindowsService/SetWindowBounds → {window} (the bounds may be constrained). */
  async setWindowBounds(request) {
    const bytes = await this.#call("WindowsService/SetWindowBounds", encodeSetWindowBounds(request));
    return decodeActivateWindow(bytes);                     // same shape: field 1 = WindowInfo
  }

  /** WindowsService/CloseWindow → {closed} (false when the app kept the window). */
  async closeWindow(windowRef, force) {
    const bytes = await this.#call("WindowsService/CloseWindow", encodeCloseWindow({windowRef, force}));
    return decodeCloseWindow(bytes);
  }

  /** ComputerService/GetClipboard → {content: {text?, filePaths, imagePng?}, generation}. CLIPBOARD selection only. */
  async getClipboard() {
    const bytes = await this.#call("ComputerService/GetClipboard", encodeGetClipboard());
    return decodeGetClipboard(bytes);
  }

  /**
   * ComputerService/SetClipboard → {generation}. Replaces every flavor.
   * Limits are checked here so an oversize value fails fast with a clear message
   * instead of a 1 MiB upload ending in grpc-status 3.
   */
  async setClipboard(content) {
    const textBytes = content?.text != null ? new TextEncoder().encode(content.text).byteLength : 0;
    if (textBytes > CLIPBOARD_TEXT_LIMIT) {
      throw Object.assign(new Error(`clipboard text is ${textBytes} bytes; the limit is 1 MiB`), {kind: "limit"});
    }
    if ((content?.imagePng?.byteLength ?? 0) > CLIPBOARD_IMAGE_LIMIT) {
      throw Object.assign(new Error("clipboard image is over the 16 MiB limit"), {kind: "limit"});
    }
    const bytes = await this.#call("ComputerService/SetClipboard", encodeSetClipboard(content));
    return decodeSetClipboard(bytes);
  }

  /** StreamService/CloseMedia; closing twice is not an error. */
  async closeMedia(mediaSessionId) {
    try {
      await this.#call("StreamService/CloseMedia", encodeCloseMedia({mediaSessionId}));
    } catch (error) {
      if (error?.kind === "network") throw error;
      return;                                                                 // already gone: fine
    }
    return decodeCloseMedia();
  }
}
