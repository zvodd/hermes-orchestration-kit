// @ts-check
// Clipboard flows (ux-design.md §6): two verbs, on demand, no background sync.
//
//   Copy from desktop:  Ctrl+C in the guest → wait → GetClipboard → phone clipboard
//   Paste to desktop:   phone clipboard → SetClipboard → Ctrl+V in the guest
//
// Clipboard is not on the media plane: it is ComputerService over gRPC-Web
// (docs/probes.md §2.5). Typed flavors, not MIME: text (≤ 1 MiB), image_png
// (≤ 16 MiB), file_paths. Only the CLIPBOARD selection is reported, not PRIMARY.
//
// Browser rules this is shaped around:
// - Writing the phone clipboard needs transient user activation, and WebKit
//   drops it across a network round trip. So the write is *registered
//   synchronously in the tap* (`writeLater`) with a ClipboardItem whose data is
//   a promise that resolves when GetClipboard returns. If that still fails, a
//   toast offers a second tap that writes with fresh activation.
// - Reading it is likewise started synchronously in the tap (`read`); if the
//   browser refuses, the UI falls back to a box the user pastes into.
// Clipboard contents are never logged.
//
// Everything platform-ish is injected, so tools/test_clipboard.mjs runs these
// flows in node.

/**
 * @typedef {{text?:string, filePaths?:string[], imagePng?:Uint8Array}} Content
 * @typedef {object} PhoneClipboard
 * @property {(content: Promise<Content>) => Promise<void>} writeLater  call synchronously in the tap
 * @property {(content: Content) => Promise<void>} write                needs a (fresh) user gesture
 * @property {() => Promise<Content>} read                              call synchronously in the tap
 * @typedef {object} Deps
 * @property {{getClipboard(): Promise<{content: Content, generation: number|bigint}>,
 *             setClipboard(c: Content): Promise<{generation: number|bigint}>}} api
 * @property {{key(key: string, withMods?: ("control"|"shift"|"alt"|"meta")[]): void, text(t: string): void}} input
 * @property {PhoneClipboard} phone
 * @property {(ms: number) => Promise<void>} sleep
 * @property {(text: string, action?: {label: string, run: () => void}) => void} toast
 * @property {() => {text: boolean, image: boolean, files: boolean, reason: string}} caps
 */

/** Wait after Ctrl+C before reading: the guest app needs a moment to own the selection. */
export const COPY_SETTLE_MS = 150;
const COPY_RETRY_MS = 250;

/** What the server says it can do (GetCapabilities features). @param {{name:string, supported:boolean, limitation?:string}[]} features */
export function clipboardCaps(features) {
  const f = (/** @type {string} */ name) => features.find(x => x.name === name);
  const text = !!f("clipboard.text")?.supported;
  return {
    text,
    image: !!f("clipboard.image")?.supported,
    files: !!f("clipboard.files")?.supported,
    reason: text ? "" : (f("clipboard.text")?.limitation || "this workspace does not offer clipboard access"),
  };
}

/** One-line description for a toast (shows at most 80 characters of text). @param {Content} c */
export function summarize(c) {
  if (c.text) {
    const chars = [...c.text];
    const head = chars.slice(0, 80).join("").replace(/\s+/g, " ").trim();
    return `“${head}${chars.length > 80 ? "…" : ""}” (${chars.length} char${chars.length === 1 ? "" : "s"})`;
  }
  if (c.imagePng?.byteLength) return `an image (${Math.max(1, Math.round(c.imagePng.byteLength / 1024))} KB)`;
  if (c.filePaths?.length) return `${c.filePaths.length} file path${c.filePaths.length === 1 ? "" : "s"}`;
  return "nothing";
}

const isEmpty = (/** @type {Content} */ c) => !c.text && !c.imagePng?.byteLength && !c.filePaths?.length;

/** @param {Deps} d */
export function createClipboard(d) {
  /** @type {number|bigint|null} */
  let lastGeneration = null;

  /**
   * Copy from desktop. Must be called synchronously from the tap handler.
   * @returns {Promise<"copied"|"offered"|"empty"|"error"|"unavailable">}
   */
  async function copyFromDesktop() {
    if (!d.caps().text) { d.toast(`clipboard unavailable: ${d.caps().reason}`); return "unavailable"; }
    d.input.key("c", ["control"]);
    let stale = false;
    const contentP = (async () => {
      await d.sleep(COPY_SETTLE_MS);
      let r = await d.api.getClipboard();
      if (lastGeneration !== null && r.generation === lastGeneration) {   // not updated yet (or nothing selected)
        await d.sleep(COPY_RETRY_MS);
        r = await d.api.getClipboard();
        stale = r.generation === lastGeneration;
      }
      lastGeneration = r.generation;
      return r.content;
    })();
    const writeP = d.phone.writeLater(contentP);                         // registered inside the gesture
    writeP.catch(() => {});                                              // handled below
    /** @type {Content} */
    let content;
    try { content = await contentP; }
    catch (error) { d.toast(`copy failed: ${errorText(error)}`); return "error"; }
    if (isEmpty(content)) {
      d.toast("the desktop clipboard is empty (rich text without plain text is not shared)");
      return "empty";
    }
    const note = stale ? " — the desktop clipboard did not change (nothing selected?), so this is what it already held" : "";
    try {
      await writeP;
      d.toast(`copied ${summarize(content)}${note}`);
      return "copied";
    } catch {
      // Activation lost (or an image, which the text-typed early write cannot carry):
      // the second tap writes with fresh activation.
      d.toast(`got ${summarize(content)} from the desktop${note}`, {
        label: "copy to phone",
        run: () => { d.phone.write(content).then(() => d.toast("copied to this phone"),
                                                 (e) => d.toast(`this browser refused the clipboard: ${errorText(e)}`)); },
      });
      return "offered";
    }
  }

  /**
   * Paste to desktop. Must be called synchronously from the tap handler.
   * @returns {Promise<"pasted"|"manual"|"empty"|"error"|"unavailable">} "manual" = show the paste box
   */
  async function pasteToDesktop() {
    if (!d.caps().text) { d.toast(`clipboard unavailable: ${d.caps().reason}`); return "unavailable"; }
    const readP = d.phone.read();                                        // started inside the gesture
    /** @type {Content} */
    let content;
    try { content = await readP; }
    catch { return "manual"; }
    return put(content);
  }

  /** Paste text the user put in the fallback box. @param {string} text */
  function pasteText(text) {
    if (!text) { d.toast("nothing to paste"); return Promise.resolve(/** @type {const} */ ("empty")); }
    return put({text});
  }

  /** @param {Content} content @returns {Promise<"pasted"|"empty"|"error">} */
  async function put(content) {
    if (content.imagePng?.byteLength && !d.caps().image) {
      if (!content.text) { d.toast("this workspace takes text only; the phone clipboard holds an image"); return "error"; }
      content = {text: content.text};
    }
    if (isEmpty(content)) { d.toast("the phone clipboard is empty"); return "empty"; }
    try {
      const r = await d.api.setClipboard(content);
      lastGeneration = r.generation;
    } catch (error) {
      d.toast(`paste failed: ${errorText(error)}`);
      return "error";
    }
    d.input.key("v", ["control"]);                                       // only after the guest has it
    d.toast(`pasted ${summarize(content)}`);
    return "pasted";
  }

  /**
   * Type text instead of pasting (password fields, terminals that eat Ctrl+V).
   * Needs no clipboard RPC — the sensible v0 for push (ux-design §6.2).
   * @param {string} text
   */
  function typeText(text) {
    if (!text) { d.toast("nothing to type"); return; }
    d.input.text(text);
    d.toast(`typed ${[...text].length} characters`);
  }

  return {copyFromDesktop, pasteToDesktop, pasteText, typeText};
}

/** @param {unknown} e */
function errorText(e) {
  return (e instanceof Error ? e.message : String(e)).slice(0, 160);
}

// ------------------------------------------------------------------ browser phone clipboard (DOM only)

/** @returns {PhoneClipboard} */
export function browserPhoneClipboard() {
  const nav = /** @type {any} */ (navigator);
  const CI = /** @type {any} */ (globalThis).ClipboardItem;
  /** @param {Uint8Array} png */
  const pngBlob = (png) => new Blob([/** @type {BlobPart} */ (png)], {type: "image/png"});
  return {
    writeLater(contentP) {
      if (nav.clipboard?.write && CI) {
        // The item is created now, inside the gesture; its data arrives later.
        const text = contentP.then((c) => {
          if (c.text == null || c.text === "") throw new Error("no text flavor");
          return new Blob([c.text], {type: "text/plain"});
        });
        return nav.clipboard.write([new CI({"text/plain": text})]);
      }
      return contentP.then((c) => {
        if (!c.text) throw new Error("no text flavor");
        return nav.clipboard.writeText(c.text);
      });
    },
    async write(c) {
      if (c.imagePng?.byteLength && nav.clipboard?.write && CI) {
        const data = {"image/png": pngBlob(c.imagePng)};
        if (c.text) Object.assign(data, {"text/plain": new Blob([c.text], {type: "text/plain"})});
        return nav.clipboard.write([new CI(data)]);
      }
      if (c.text == null) throw new Error("nothing this browser can put on its clipboard");
      return nav.clipboard.writeText(c.text);
    },
    async read() {
      if (nav.clipboard?.read) {
        try {
          /** @type {Content} */
          const out = {};
          for (const item of await nav.clipboard.read()) {
            if (item.types.includes("image/png") && !out.imagePng) {
              out.imagePng = new Uint8Array(await (await item.getType("image/png")).arrayBuffer());
            }
            if (item.types.includes("text/plain") && out.text === undefined) {
              out.text = await (await item.getType("text/plain")).text();
            }
          }
          return out;
        } catch { /* fall through to readText (narrower permission) */ }
      }
      if (!nav.clipboard?.readText) throw new Error("no clipboard read in this browser");
      return {text: await nav.clipboard.readText()};
    },
  };
}
