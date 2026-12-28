// The interface in a real (headless) Chrome, with a throwaway profile, for
// what Node can't check: the service worker, streaming, workers, the content
// security policy, and what a plain-http page on the local network can do.
//
//   node browser-test.mjs <ship url> <ship code> <passphrase> <a file of 10 MB or more>
//
// With 'new' for the passphrase, on a drive that isn't encrypted yet, it first
// makes keys through the setup dialog, using the passphrase that suggests.
//
// With the address `sovnas app --no-open` prints instead of a ship's, it tests
// the local app.

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const [given0, code, pass0, given] = process.argv.slice(2);
let pass = pass0;
const app = given0.includes('/start?k=');
const base = new URL(given0).origin;
const chrome = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const profile = mkdtempSync(join(tmpdir(), 'sovnas-chrome-'));
// a name of its own, so an earlier run's upload isn't taken for this one's
const bigPath = join(profile, `up-${Math.random().toString(36).slice(2)}.bin`);
copyFileSync(given, bigPath);
const big = readFileSync(bigPath);
const sha = (b) => createHash('sha256').update(b).digest('hex');
let failed = 0;
const ok = (n, yes, more = '') => { if (!yes) failed++; console.log(`${yes ? 'PASS' : 'FAIL'} ${n}${yes ? '' : ': ' + more}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const p = spawn(chrome, ['--headless=new', `--user-data-dir=${profile}`, '--remote-debugging-port=0', '--no-first-run', '--disable-extensions', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
const ws = await new Promise((done, no) => {
  let s = '';
  p.stderr.on('data', (d) => { s += d; const m = s.match(/DevTools listening on (ws:\S+)/); if (m) done(m[1]); });
  setTimeout(() => no(new Error('Chrome did not start')), 20000);
});
const sock = new WebSocket(ws);
await new Promise((r) => { sock.onopen = r; });
let id = 0;
const waiting = new Map();
const events = [];
sock.onmessage = (e) => {
  const m = JSON.parse(e.data);
  if (m.id) { const w = waiting.get(m.id); waiting.delete(m.id); m.error ? w.no(new Error(m.error.message)) : w.ok(m.result); } else events.push(m);
};
const send = (method, params = {}, sessionId) => new Promise((okk, no) => { const i = ++id; waiting.set(i, { ok: okk, no }); sock.send(JSON.stringify({ id: i, method, params, sessionId })); });

const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
const { sessionId: tab } = await send('Target.attachToTarget', { targetId, flatten: true });
const run = async (f, ...a) => {
  const r = await send('Runtime.evaluate', { expression: `(${f})(...${JSON.stringify(a)})`, awaitPromise: true, returnByValue: true }, tab);
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
  return r.result.value;
};
for (const d of ['Page', 'Runtime', 'Network', 'Log', 'ServiceWorker']) await send(`${d}.enable`, {}, tab);

// -- making keys, clicking and typing like a person --
const at = (sel, text) => run((s, t) => {
  for (const e of document.querySelectorAll(s)) {
    if (!e.textContent.trim().startsWith(t) || e.disabled) continue;
    e.scrollIntoView({ block: 'center' });
    const r = e.getBoundingClientRect(), x = r.x + r.width / 2, y = r.y + r.height / 2;
    if (e.contains(document.elementFromPoint(x, y))) return { x, y };   // not one behind a dialog
  }
  return null;
}, sel, text);
async function press(text, sel = 'button') {
  let p = null;
  for (let i = 0; i < 80 && !(p = await at(sel, text)); i++) await sleep(100);
  if (!p) throw new Error(`can't click "${text}"`);
  for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, ...p, button: 'left', clickCount: 1 }, tab);
  await sleep(200);
}
const box = () => run(() => { const e = document.querySelector('[role=dialog] .select-all'), r = e?.getBoundingClientRect(); return e && { text: e.textContent, whole: e.scrollWidth <= e.clientWidth && r.right <= innerWidth && r.bottom <= innerHeight }; });
const enabled = (t) => run((x) => { const b = [...document.querySelectorAll('[role=dialog] button')].filter((e) => e.textContent.trim() === x).pop(); return !!b && !b.disabled; }, t);
async function setup() {
  await send('Emulation.setDeviceMetricsOverride', { width: 400, height: 760, deviceScaleFactor: 1, mobile: false }, tab);
  await send('Browser.grantPermissions', { origin: base, permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'] }).catch(() => {});
  for (let i = 0; i < 60 && !(await run(() => !!document.querySelector('button[aria-label=Settings]')).catch(() => false)); i++) await sleep(250);
  await run(() => fetch('/apps/sovnas/api/op', { method: 'POST', headers: { 'content-type': 'application/json', 'x-sovnas': '1' }, body: JSON.stringify({ op: 'mkdir', vol: 'host', path: '/Photos' }) }).then((r) => r.status));
  await run(() => document.querySelector('button[aria-label=Settings]').click());
  await press('Encrypt host disk');
  await press('Continue');
  await press('Suggest a strong one');
  const first = (await box())?.text;
  await press('Another one');
  const b = await box();
  ok('suggests a passphrase and shows all of it, even in a narrow window', b?.whole && /^([a-z]{6}-){5}[a-z]{6}$/.test(b.text) && b.text !== first, JSON.stringify({ whole: b?.whole, length: b?.text.length }));
  ok('and waits until it’s been given back', !(await enabled('Create keys')));
  await run(() => { window.copied = null; document.addEventListener('copy', () => { window.copied = document.activeElement?.value ?? ''; }); const w = navigator.clipboard?.writeText; if (w) navigator.clipboard.writeText = (t) => { window.copied = t; return w.call(navigator.clipboard, t); }; });
  await press('Copy');
  ok('Copy copies it', (await run(() => window.copied)) === b.text);
  const type = async (sel, t) => { await run((s) => document.querySelector(s).focus(), sel); await send('Input.insertText', { text: t }, tab); await sleep(200); };
  await type('input[aria-label^="Type or paste it"]', b.text.slice(0, 20));
  ok('half of it isn’t enough', !(await enabled('Create keys')));
  await type('input[aria-label^="Type or paste it"]', b.text.slice(20));
  await press('Create keys');
  let k = null;
  for (let i = 0; i < 100 && !/^[0-9A-Z-]{30,}$/.test((k = await box())?.text || ''); i++) await sleep(100);
  ok('shows a recovery key, all of it', !!k?.whole && k.text !== b.text);
  await press('I’ve saved my recovery key', 'label');
  await press('Next');
  await run(() => document.querySelector('[role=dialog] input[maxlength="7"]').focus());
  await send('Input.insertText', { text: k.text.replace(/-/g, '').slice(-5) }, tab);
  await press('Encrypt host disk');
  const on = async () => run(async () => (await (await fetch('/apps/sovnas/api/state')).json()).vault.on);
  for (let i = 0; i < 100 && !(await on()); i++) await sleep(100);
  ok('and encryption is on', await on());
  await sleep(3000);                                    // what was there gets encrypted, and adopted
  await send('Emulation.clearDeviceMetricsOverride', {}, tab);
  await send('Page.reload', {}, tab);
  return b.text;
}

try {
  if (app) {
    await send('Page.navigate', { url: given0 }, tab);
    for (let i = 0; i < 40 && !(await run(() => !!document.querySelector('input[name=password]')).catch(() => false)); i++) await sleep(250);
    ok('the app asks for the access key itself', await run(() => location.pathname === '/~/login'));
    await run((c) => { document.querySelector('input[name=password]').value = c; document.querySelector('form').requestSubmit(); }, code);
    for (let i = 0; i < 40 && !(await run(() => location.pathname.startsWith('/apps/sovnas') && !!window.sovnasApp).catch(() => false)); i++) await sleep(250);
    ok('and then runs its own copy of the interface', await run(() => !!window.sovnasApp && window.ship === 'zod' && !document.cookie));
    await run(() => { location.hash = '#/host'; });
  }
  const login = app ? null : await fetch(`${base}/~/login`, { method: 'POST', body: `password=${code}`, headers: { 'content-type': 'application/x-www-form-urlencoded' }, redirect: 'manual' });
  if (login) {
    const [name, value] = login.headers.get('set-cookie').split(';')[0].split(/=(.*)/s);
    await send('Network.setCookie', { name, value, url: base }, tab);
    await send('Page.navigate', { url: `${base}/apps/sovnas/#/host` }, tab);
  }
  if (pass0 === 'new') pass = await setup();
  for (let i = 0; i < 60 && !(await run(() => !!document.querySelector('input[placeholder=Passphrase]')).catch(() => false)); i++) await sleep(250);
  const secure = await run(() => isSecureContext);
  console.log(`== ${base} (${secure ? 'secure' : 'plain http, not localhost'})`);
  await run(async (pw) => {
    window.S = (ms) => new Promise((r) => setTimeout(r, ms));
    window.until = async (f, n = 80) => { for (let i = 0; i < n; i++) { const v = await f(); if (v) return v; await S(100); } return null; };
    window.row = (t) => [...document.querySelectorAll('tbody tr')].find((r) => r.innerText.includes(t));
    const i = document.querySelector('input[placeholder=Passphrase]');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, pw);
    i.dispatchEvent(new Event('input', { bubbles: true }));
    await S(100);
    [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Unlock').click();
  }, pass);
  ok('unlocks, with Argon2 in a worker', await run(() => until(() => row('Photos'), 150).then(Boolean)), await run(() => document.body.innerText.slice(0, 300)));

  // a big upload through the page's own file input
  const { result } = await send('Runtime.evaluate', { expression: 'document.querySelector("input[type=file][multiple]")' }, tab);
  await send('DOM.enable', {}, tab);
  await send('DOM.setFileInputFiles', { files: [bigPath], objectId: result.objectId }, tab);
  const file = bigPath.split('/').pop();
  ok(`uploads ${(big.length / 1e6).toFixed(0)} MB, encrypted in the page`, await run((f) => until(() => row(f), 400).then(Boolean), file));
  const lan = events.some((e) => e.method === 'Network.requestWillBeSent' && /(:\d+|\/lan)\/~[a-z-]+\/put\?/.test(e.params.request.url));
  ok('straight to the daemon, past the ship', lan === base.startsWith('http:'), String(lan));

  // what a download or <video> would get
  const got = await run(async (f) => {
    const seen = [];
    const click = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function () { seen.push(this.href); };
    row(f).dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    await until(() => seen.length, 600);
    HTMLAnchorElement.prototype.click = click;
    window.url = seen[0];
    if (!url) return { url: null, text: document.body.innerText.slice(-300) };
    const h = async (r) => { const b = await r.arrayBuffer(); const x = new Uint8Array(b); let s = 0; for (const c of x) s = (s * 31 + c) >>> 0; return [r.status, x.length, s, r.headers.get('content-range')]; };
    const whole = await h(await fetch(url));
    const part = await h(await fetch(url, { headers: { range: 'bytes=5000000-9999999' } }));
    return { url, whole, part };
  }, file);
  const sum = (b) => { let s = 0; for (const c of b) s = (s * 31 + c) >>> 0; return s; };
  ok(secure ? 'files come from the service worker' : 'files come from memory', got.url && got.url.includes(secure ? '/apps/sovnas/dec/' : 'blob:'), JSON.stringify(got).slice(0, 300));
  ok('and decrypt to the same bytes', got.whole?.[1] === big.length && got.whole?.[2] === sum(big));
  if (secure) {
    ok('ranges, so video can seek', got.part[0] === 206 && got.part[2] === sum(big.subarray(5_000_000, 10_000_000)) && got.part[3] === `bytes 5000000-9999999/${big.length}`, JSON.stringify(got.part));
    await send('ServiceWorker.stopAllWorkers', {}, tab);
    await sleep(500);
    const again = await run(async () => { const r = await fetch(url, { headers: { range: 'bytes=0-99' } }); return [r.status, (await r.arrayBuffer()).byteLength]; });
    ok('after the browser stops the worker, it asks for the key again', again[0] === 206 && again[1] === 100, JSON.stringify(again));
    const other = await run(async () => (await fetch('/apps/sovnas/dec/' + '0'.repeat(32) + '/x')).status);
    ok('a made-up address gets nothing', other === 404);
  }
  // locking
  const locked = await run(async (name) => {
    document.querySelector('button[aria-label=Settings]').click();
    await until(() => [...document.querySelectorAll('button')].some((b) => b.textContent.includes('Lock now')));
    const remember = [...document.querySelectorAll('button')].some((b) => b.textContent.includes('Keep this browser unlocked'));
    [...document.querySelectorAll('button')].find((b) => b.textContent.includes('Lock now')).click();
    await S(500);
    const f = await fetch(url).then((r) => r.status, () => 'refused');
    return { remember, f, text: document.querySelector('main').innerText.includes('Locked'), name: document.body.innerHTML.includes(name) };
  }, file);
  ok('and no name stays on the page, the activity list included', !locked.name);
  ok('locking closes the folder and takes the files away', locked.text && locked.f !== 200, JSON.stringify(locked));
  ok(secure ? 'staying unlocked is offered' : 'staying unlocked isn’t offered without crypto.subtle', locked.remember === secure);
  const hist = await send('Page.getNavigationHistory', {}, tab);
  ok('no file or folder names in the history', !hist.entries.some((e) => /Papers|Photos|big/.test(e.url)));
  const errs = events.filter((e) => (e.method === 'Log.entryAdded' && e.params.entry.level === 'error') || e.method === 'Runtime.exceptionThrown')
    .map((e) => e.params.entry?.text || e.params.exceptionDetails?.exception?.description).filter((t) => !/404|Failed to load resource/.test(t));
  ok('no errors, and nothing blocked by the security policy', errs.length === 0, errs.slice(0, 3).join(' | '));
} catch (e) { failed++; console.log('CRASHED', e.message); }
sock.close();
p.kill();
await sleep(500);
rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
console.log(sha(big).slice(0, 8), failed ? `${failed} FAILED` : 'ALL BROWSER TESTS PASSED');
process.exit(failed ? 1 : 0);
