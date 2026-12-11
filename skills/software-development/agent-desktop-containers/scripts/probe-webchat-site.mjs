// Probe a webchat site before writing an adapter for it.
//
//   TARGET=https://chat.example.ai/ CDP_PORT=9333 node probe-webchat-site.mjs
//
// Answers, on a real browser that is already running with a CDP port:
//   1. does the site load, or does a bot checkpoint / login wall answer instead
//   2. what is the composer and the send control (the only DOM you will need)
//   3. WHICH request the SPA itself makes when you send, and what the body looks like
//
// Dependency-free: Node 22 global WebSocket + http. Opens its OWN tab so it never disturbs the
// page a running bridge is using. Run it FROM the container whose egress the bridge will use — a
// site can load from one exit and be refused from another.
import http from 'node:http';

const CDP = Number(process.env.CDP_PORT || 9333);
const TARGET = process.env.TARGET || 'https://chat.z.ai/';
const PROMPT = process.env.PROMPT || 'Reply with exactly: PROBE-OK';
const WAIT_MS = Number(process.env.WAIT_MS || 20000);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const api = (method, path) => new Promise((res, rej) => {
  const r = http.request({ host: '127.0.0.1', port: CDP, path, method }, (x) => {
    let b = ''; x.on('data', (d) => b += d);
    x.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } });
  });
  r.on('error', rej); r.end();
});

const tab = await api('PUT', `/json/new?${encodeURIComponent(TARGET)}`);
if (!tab.webSocketDebuggerUrl) {
  console.log('could not open a tab:', JSON.stringify(tab).slice(0, 200));
  process.exit(1);
}
const ws = new WebSocket(tab.webSocketDebuggerUrl);
let id = 0; const pending = new Map(); const events = [];
ws.addEventListener('message', (e) => {
  const m = JSON.parse(e.data);
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  else if (m.method) events.push(m);
});
await new Promise((r, j) => { ws.addEventListener('open', r); ws.addEventListener('error', j); });
const send = (method, params = {}) => new Promise((res) => {
  const n = ++id; pending.set(n, res); ws.send(JSON.stringify({ id: n, method, params }));
});
const js = async (expr) => {
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
  return r.result?.exceptionDetails ? 'EXC:' + r.result.exceptionDetails.text : r.result?.result?.value;
};

await send('Page.enable'); await send('Runtime.enable'); await send('Network.enable');
await sleep(6000);

console.log('=== page ===');
console.log(await js(`JSON.stringify({
  url: location.href, title: document.title, ready: document.readyState,
  textareas: document.querySelectorAll('textarea').length,
  editables: [...document.querySelectorAll('[contenteditable="true"]')].map(e => e.id + '|' + (e.className||'').slice(0,40)),
  buttons: [...document.querySelectorAll('button,[role=button]')]
    .map(b => (b.getAttribute('aria-label') || b.id || b.className || '').toString().slice(0,40))
    .filter(Boolean).slice(0, 25),
  checkpoint: /security checkpoint|verify your browser|captcha|just a moment/i.test(document.title + ' ' + (document.body.innerText||'').slice(0,1500)),
  bodyText: (document.body.innerText || '').replace(/\\s+/g,' ').slice(0, 400)
}, null, 1)`));

const composer = await js(`(() => {
  const el = document.querySelector('textarea') || document.querySelector('[contenteditable="true"]');
  if (!el) return null; el.focus(); return el.tagName + '|' + (el.id || el.className || '');
})()`);
console.log('\ncomposer:', composer);
if (!composer) {
  console.log('NO COMPOSER — checkpoint, login wall, or a different page shape. Do not guess an adapter from this.');
  ws.close(); process.exit(0);
}

const mark = events.length;
await send('Input.insertText', { text: PROMPT });
await sleep(500);
const clicked = await js(`(() => {
  const b = [...document.querySelectorAll('button,[role=button]')]
    .find(b => /send|submit/i.test((b.getAttribute('aria-label')||'') + ' ' + (b.id||'') + ' ' + (b.className||'')));
  if (b) { b.click(); return 'clicked:' + (b.getAttribute('aria-label') || b.id || b.className).slice(0,40); }
  const f = document.querySelector('form'); if (f) { f.requestSubmit(); return 'requestSubmit'; }
  return 'no-send-affordance';
})()`);
console.log('send attempt:', clicked);

let target = null, finished = null;
const t0 = Date.now();
for (let i = 0; i < WAIT_MS / 250; i++) {
  target = events.slice(mark).find((e) => e.method === 'Network.requestWillBeSent'
    && e.params.request.method === 'POST'
    && !/google|facebook|twitter|analytics|sentry|segment/i.test(e.params.request.url));
  if (target) {
    finished = events.find((e) => e.method === 'Network.loadingFinished' && e.params.requestId === target.params.requestId);
    if (finished) break;
  }
  await sleep(250);
}

console.log('\n=== the request the SPA made ===');
if (!target) {
  console.log('no POST observed — the send may use a websocket, or the composer needs a real key event');
} else {
  const hdr = events.find((e) => e.method === 'Network.responseReceived' && e.params.requestId === target.params.requestId);
  console.log('url    :', target.params.request.url.split('?')[0]);
  console.log('query  :', (target.params.request.url.split('?')[1] || '(none)').slice(0, 160));
  console.log('status :', hdr?.params.response.status, '| type:', hdr?.params.response.headers?.['content-type'] || hdr?.params.response.mimeType);
  console.log('headers:', Object.keys(target.params.request.headers).filter((k) => /signature|fe-version|device|authorization|x-/i.test(k)).join(', ') || '(none of interest)');
  if (finished) {
    const body = await send('Network.getResponseBody', { requestId: target.params.requestId }).catch(() => null);
    const raw = body?.result?.body
      ? (body.result.base64Encoded ? Buffer.from(body.result.body, 'base64').toString() : body.result.body)
      : '';
    console.log(`body   : ${raw.length}B in ${Date.now() - t0}ms`);
    console.log('--- first 600 chars (save the WHOLE body as a test fixture) ---');
    console.log(raw.slice(0, 600));
  } else {
    console.log('request never finished within the window — raise WAIT_MS');
  }
}

console.log('\n=== DOM after send ===');
console.log(String(await js(`(document.body.innerText||'').replace(/\\s+/g,' ').slice(0, 400)`)));
ws.close();
process.exit(0);
