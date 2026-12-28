// The service worker: serves decrypted files at /apps/sovnas/dec/<id>/… to
// our own pages, so that video can seek and big downloads needn't fit in
// memory.  The page hands it one file's key at a time.  It keeps them in
// memory only; when the browser stops and restarts it, it asks again.

import { Core } from './core';
import { Ship } from './ship';
import { readSource } from './vault';

declare const __V__: string;
declare const self: any;

interface F { url: string; head: Uint8Array; key: Uint8Array; size: number; mime: string; name: string }

const files = new Map<string, F>();
const waiting = new Map<string, ((f: F) => void)[]>();
let core: Promise<Core> | null = null;
const load = () => (core ||= fetch(`/apps/sovnas/assets/sovcrypt.wasm?v=${__V__}`).then((r) => r.arrayBuffer()).then((b) => Core.load(b)));

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e: any) => e.waitUntil(self.clients.claim()));

self.addEventListener('message', (e: any) => {
  // only our own pages; the origin is shared with every app on the ship
  if (!String(e.source?.url || '').startsWith(self.location.origin + '/apps/sovnas/')) return;
  const { add, file, drop } = e.data || {};
  if (add) { files.set(add, file); (waiting.get(add) || []).forEach((f) => f(file)); waiting.delete(add); }
  if (drop === '*') files.clear(); else if (drop) files.delete(drop);
});

async function file(id: string): Promise<F | null> {
  const have = files.get(id);
  if (have) return have;
  const got = new Promise<F>((ok) => waiting.set(id, [...(waiting.get(id) || []), ok]));
  for (const c of await self.clients.matchAll({ type: 'window' })) c.postMessage({ need: id });
  return Promise.race([got, new Promise<null>((ok) => setTimeout(() => ok(null), 4000))]);
}

self.addEventListener('fetch', (e: any) => {
  const u = new URL(e.request.url);
  const m = u.origin === self.location.origin && u.pathname.match(/^\/apps\/sovnas\/dec\/([0-9a-f]{32})\//);
  if (m) e.respondWith(serve(m[1], u.searchParams.get('dl') === '1', e.request));
});

async function serve(id: string, dl: boolean, req: Request): Promise<Response> {
  const f = await file(id);
  if (!f) return new Response('This file is no longer open. Go back to SovNAS and open it again.', { status: 404 });
  const risky = /html|svg|xml|javascript/.test(f.mime);
  const h: Record<string, string> = {
    'content-type': risky ? 'application/octet-stream' : f.mime || 'application/octet-stream',
    'accept-ranges': 'bytes',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'content-disposition': `${dl || risky ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(f.name)}`,
  };
  // browsers' pdf viewers don't work sandboxed
  if (f.mime !== 'application/pdf') h['content-security-policy'] = 'sandbox';
  let [from, to, status] = [0, f.size, 200];
  const r = /^bytes=(\d*)-(\d*)$/.exec(req.headers.get('range') || '');
  if (r && (r[1] || r[2]) && f.size) {
    from = r[1] ? +r[1] : Math.max(0, f.size - +r[2]);
    to = r[1] && r[2] ? Math.min(f.size, +r[2] + 1) : f.size;
    if (from >= to) return new Response(null, { status: 416, headers: { 'content-range': `bytes */${f.size}` } });
    status = 206;
    h['content-range'] = `bytes ${from}-${to - 1}/${f.size}`;
  }
  h['content-length'] = String(to - from);
  const c = await load();
  const key = c.keyIn(f.key);
  const ctl = new AbortController();
  const it = readSource(c, new Ship('', c), { url: f.url, head: f.head, fk: key, size: f.size }, from, to, ctl.signal);
  const end = () => c.free(key);
  const body = new ReadableStream({
    async pull(s) {
      try {
        const { done, value } = await it.next();
        if (done) { end(); s.close(); } else s.enqueue(value);
      } catch (e) { end(); s.error(e); }
    },
    cancel() { ctl.abort(); it.return(undefined).catch(() => {}); end(); },
  });
  return new Response(body, { status, headers: h });
}
