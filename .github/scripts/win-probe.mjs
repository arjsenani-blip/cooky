// Drives a running Margin over the DevTools protocol (port 9222): skips onboarding, opens a
// new document, types, presses the style keys and a few shortcuts, calls every read-only host
// API, and writes everything that throws to out/probe.json plus a screenshot per step.
import { writeFileSync } from 'node:fs';

const out = process.argv[2] ?? 'out';
const targets = await (await fetch('http://127.0.0.1:9222/json')).json();
const page = targets.find((t) => t.type === 'page');
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener('open', r));
let id = 0;
const pending = new Map();
const log = { errors: [], console: [], steps: [], api: {} };
ws.addEventListener('message', (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); return; }
  if (m.method === 'Runtime.exceptionThrown') log.errors.push(m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text);
  if (m.method === 'Runtime.consoleAPICalled' && ['error', 'warning'].includes(m.params.type))
    log.console.push(`${m.params.type}: ${m.params.args.map((a) => a.value ?? a.description).join(' ')}`);
  if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') log.console.push(`log: ${m.params.entry.text} ${m.params.entry.url ?? ''}`);
});
const send = (method, params = {}) => new Promise((r) => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const evalJs = async (expr) => {
  const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
  return r.result?.exceptionDetails ? `THREW: ${r.result.exceptionDetails.exception?.description}` : r.result?.result?.value;
};
let shot = 0;
const step = async (name, expr) => {
  const value = expr ? await evalJs(expr) : undefined;
  await sleep(1200);
  const s = await send('Page.captureScreenshot', { format: 'png' });
  const file = `${String(++shot).padStart(2, '0')}-${name}.png`;
  if (s.result?.data) writeFileSync(`${out}/${file}`, Buffer.from(s.result.data, 'base64'));
  log.steps.push({ name, value, errorsSoFar: log.errors.length });
};
const key = async (k, code, vk, modifiers = 0) => {
  await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: k, code, windowsVirtualKeyCode: vk, modifiers });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code, windowsVirtualKeyCode: vk, modifiers });
  await sleep(300);
};
const click = (text) => `(() => { const b = [...document.querySelectorAll('button')].find((x) => x.textContent.trim().startsWith(${JSON.stringify(text)}) && x.offsetParent); if (!b) return 'no button ${text}'; b.click(); return 'clicked'; })()`;

await send('Runtime.enable');
await send('Log.enable');
await send('Page.enable');
await step('start', 'document.title');
await step('skip-onboarding', click('Skip for now'));
await step('new-document', click('New document'));
await step('focus-editor', `(() => { const e = document.querySelector('.ProseMirror'); if (!e) return 'no editor'; e.focus(); return 'focused'; })()`);
await send('Input.insertText', { text: 'Smith 24 tag line for the card' });
await key('Enter', 'Enter', 13);
await send('Input.insertText', { text: 'Body text of the card that should be cut and highlighted.' });
await step('typed', `document.querySelector('.ProseMirror')?.textContent.slice(0, 120)`);
for (const [f, vk] of [['F4', 115], ['F7', 118], ['F8', 119], ['F9', 120], ['F10', 121], ['F11', 122]]) await key(f, f, vk);
await step('style-keys', `document.querySelector('.ProseMirror')?.innerHTML.slice(0, 600)`);
await key('a', 'KeyA', 65, 2); // Ctrl+A
await key('b', 'KeyB', 66, 2); // Ctrl+B
await key('z', 'KeyZ', 90, 2); // Ctrl+Z
await step('ctrl-shortcuts', `document.querySelector('.ProseMirror')?.innerHTML.slice(0, 600)`);
await step('sidebar-buttons', `[...document.querySelectorAll('button')].filter((b) => b.offsetParent).map((b) => (b.getAttribute('aria-label') || b.title || b.textContent).trim()).filter(Boolean).slice(0, 120).join(' | ')`);

// Every no-argument read-only host call: a Windows-only failure shows as a rejection here.
log.api = await evalJs(`(async () => {
  const api = window.electronAPI ?? {}; const res = {};
  for (const [k, fn] of Object.entries(api)) {
    if (typeof fn !== 'function' || !/^(get|list|is|has|read|load|platform|app|version|keychron|fKeys)/i.test(k)) continue;
    try { const v = await Promise.race([Promise.resolve(fn()), new Promise((_, j) => setTimeout(() => j(new Error('timeout')), 4000))]); res[k] = 'ok ' + JSON.stringify(v)?.slice(0, 80); }
    catch (e) { res[k] = 'ERR ' + String(e?.message ?? e).slice(0, 200); }
  }
  return res;
})()`);
await step('after-api');
writeFileSync(`${out}/probe.json`, JSON.stringify(log, null, 2));
console.log(JSON.stringify(log, null, 2));
ws.close();
