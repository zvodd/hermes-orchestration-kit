# Serving and verifying a heavyweight web build (WASM game engine, ESM app)

For builds built by an autonomous agent and previewed to a human: the app is
several hundred files of ES modules plus a WASM physics engine. Serve it right
and verify it in a ladder, cheapest rung first.

## The static server's MIME map is load-bearing

A wrong content-type does not degrade the page, it blanks it, and the only
symptom is a console error the user will not read for you.

```js
const types = {
  ".html": "text/html; charset=utf-8",
  ".css":  "text/css; charset=utf-8",
  ".js":   "text/javascript; charset=utf-8",
  ".mjs":  "text/javascript; charset=utf-8",   // Python's http.server sends octet-stream
  ".json": "application/json; charset=utf-8",
  ".wasm": "application/wasm",                  // WASM engines fail to instantiate otherwise
  ".glb":  "model/gltf-binary",
  ".png":  "image/png", ".svg": "image/svg+xml",
};
```

Bind `0.0.0.0`, not `127.0.0.1`, and set `cache-control: no-store` while a build
is being rewritten under the user — a cached module graph across a rebuild
produces stale-looking bugs that are not in the code.

## Identity, not status

Through a tunnel you cannot tell your app from a leftover server by HTTP 200.
Read the page's `<title>`/body and compare it to what you expect to be serving
before you hand over a link. When several projects share a box, give each its own
port and its own pidfile rather than reusing 8080 by default.

## Vendored, then proven offline

No CDN at runtime means the served tree references no remote origin:

```sh
grep -rEo 'https?://' <served files>   # expect NO hits; run it as a check, not a promise
```

Commit the vendored engine (pinned exact versions) with the repo so the build is
reproducible offline; keep the toolchain binaries and browser caches ignored.

### Vendoring an ESM library without breaking its internal imports

Copy the library's **real directory layout**; never flatten it into one folder.
three.js addons import each other by relative path — `examples/jsm/loaders/GLTFLoader.js`
does `import { toTrianglesDrawMode } from '../utils/BufferGeometryUtils.js'` — so a
flattened tree 404s at runtime no matter how the import map is written. Keep
`<lib>/build/…` and `<lib>/examples/jsm/…` intact, and copy the *transitive*
relative deps too: grep the vendored files for `from '`, resolve each hit, copy it,
and re-grep until the only bare specifier left is the library root (`three`).

Then bind the bare name with an import map in the entry HTML:

```html
<script type="importmap">
{ "imports": {
    "three": "./vendor/three/build/three.module.js",
    "three/addons/": "./vendor/three/examples/jsm/"
} }
</script>
```

- `three.module.js` itself imports `./three.core.js` — they are two files; copy both.
- Install into a scratch dir with the package manager and copy out of `node_modules/`
rather than curling individual files from a CDN; the package pins a consistent set.
- Serve `./vendor/**` with the JS MIME type (see the map above), or the module graph
dies at the first import.

## Verification ladder

1. **Headless engine soak before any browser.** Babylon's `NullEngine` (or the
   engine's equivalent) runs the real physics and scene graph in plain Node:
   fixed timestep, N bodies, minutes of simulated time, assert a conservation
   invariant (every body in exactly one known location) plus measured ms/step
   against a budget. This catches the failures a screenshot cannot show, and it
   is the gate for "the build is real".
2. **Loop/logic checks headlessly** (seeded runs, shop/state transitions) with
   the engine stubbed out entirely.
3. **Real browser.** Install Playwright with a project-local browser path so no
   root is needed:
   `PLAYWRIGHT_BROWSERS_PATH=$PWD/.pw-browsers npx playwright install chromium`.
   The script must collect `console` and `pageerror` events, assert the numbers
   in the HUD actually change after interaction, save screenshots to a docs
   folder, and exit non-zero on any console error.
4. **More than one seed.** Single-run variance in a physics/randomness-driven
   app is wide enough that one green run proves wiring, not stability — run
   three and report the spread.

## Reporting it

Declare what is PROVEN with the command and its raw output, and separately what
is NOT (variance across machines, an unexercised strategy, a stubbed metric that
always reads zero). A report that lists no unproven items has not been written
honestly.
