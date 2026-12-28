// What the encryption code needs from a browser: the WebAssembly module, a
// throwaway worker for Argon2, somewhere to keep a remembered device's secret,
// and a service worker so that pictures, video and downloads can decrypt as
// they stream.

import { useEffect, useState } from 'react';
import { Core } from './core';
import { DeviceStore, Session, View } from './session';
import { hex, PublicShip, Ship } from './ship';
import { readSource, Source } from './vault';

declare const __V__: string;                       // set by scripts/build.mjs
const asset = (n: string) => `/apps/sovnas/assets/${n}?v=${__V__}`;

export async function loadCore(): Promise<Core> {
  const r = await fetch(asset('sovcrypt.wasm'));
  if (!r.ok) throw new Error('The encryption module didn’t load.');
  return Core.load(await r.arrayBuffer());
}

/** Argon2id fills hundreds of megabytes, which WebAssembly never gives back,
 *  and takes a second or so: do it in a worker, and end the worker. */
function stretch(params: Uint8Array, passphrase: string): Promise<Uint8Array | null> {
  return new Promise((done, fail) => {
    const w = new Worker(asset('stretch.js'));
    w.onmessage = (e) => { w.terminate(); if (e.data.error) fail(new Error(e.data.error)); else done(e.data.seed); };
    w.onerror = () => { w.terminate(); fail(new Error('This device couldn’t run the passphrase step.')); };
    w.postMessage({ wasm: asset('sovcrypt.wasm'), params, passphrase });
  });
}

// ------------------------------------------------------ remembered device ---
//
// The secret is kept encrypted under an AES key the browser won't export, so
// copying the database isn't enough.  That needs crypto.subtle, which browsers
// only offer on https and localhost.

export const canRemember = () => typeof indexedDB !== 'undefined' && !!globalThis.crypto?.subtle;

function db(): Promise<IDBDatabase> {
  return new Promise((ok, no) => {
    const r = indexedDB.open('sovnas-keys', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('device');
    r.onsuccess = () => ok(r.result);
    r.onerror = () => no(r.error);
  });
}
async function tx<T>(mode: IDBTransactionMode, f: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const d = await db();
  try {
    return await new Promise<T>((ok, no) => {
      const r = f(d.transaction('device', mode).objectStore('device'));
      r.onsuccess = () => ok(r.result);
      r.onerror = () => no(r.error);
    });
  } finally { d.close(); }
}

const devices: DeviceStore = {
  async get(id) {
    if (!canRemember()) return null;
    const v: any = await tx('readonly', (s) => s.get(id));
    if (!v) return null;
    return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: v.iv }, v.key, v.box));
  },
  async set(id, secret) {
    if (!secret) { await tx('readwrite', (s) => s.delete(id)); return; }
    const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const box = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, secret as BufferSource);
    await tx('readwrite', (s) => s.put({ key, iv, box }, id));
  },
};

// ---------------------------------------------------------------- session ---

export let session: Session | null = null;
let starting: Promise<Session> | null = null;

export function startSession(our: string, view: () => View): Promise<Session> {
  starting ||= (async () => {
    const core = await loadCore();
    session = new Session(core, new Ship(our, core), stretch, devices, view);
    return session;
  })();
  return starting;
}

/** Re-render when the session changes. */
export function useSession(): Session | null {
  const [, tick] = useState(0);
  const [s, set] = useState(session);
  useEffect(() => {
    if (s) return s.subscribe(() => tick((n) => n + 1));
    const t = setInterval(() => session && set(session), 100);
    return () => clearInterval(t);
  }, [s]);
  return s;
}

/** Lock after a while without anyone at the keyboard, and with no upload that
 *  still needs the keys. */
export function autoLock(minutes: () => number, busy: () => boolean): () => void {
  let last = Date.now();
  const seen = () => { last = Date.now(); };
  const events = ['pointerdown', 'keydown', 'wheel', 'touchstart'];
  events.forEach((e) => window.addEventListener(e, seen, { passive: true }));
  const t = setInterval(() => {
    const m = minutes();
    if (busy()) seen();
    if (session && m > 0 && !session.busy && Date.now() - last > m * 60_000) { session.lock(); forgetUrls(); }
  }, 10_000);
  return () => { clearInterval(t); events.forEach((e) => window.removeEventListener(e, seen)); };
}

// --------------------------------------------------------- files as urls ---

export interface ServedFile { url: string; head: Uint8Array; key: Uint8Array; size: number; mime: string; name: string }

const served = new Map<string, ServedFile>();
const blobs = new Set<string>();
let worker: Promise<ServiceWorker | null> | null = null;

/** Our service worker, where browsers allow one (https and localhost). */
function serviceWorker(): Promise<ServiceWorker | null> {
  worker ||= (async () => {
    if (!('serviceWorker' in navigator)) return null;
    try {
      navigator.serviceWorker.addEventListener('message', (e) => {
        // it was stopped and started again, and has forgotten a key
        const f = served.get(e.data?.need);
        if (f) (e.source as ServiceWorker | null)?.postMessage({ add: e.data.need, file: f });
      });
      await navigator.serviceWorker.register('/apps/sovnas/sw.js', { scope: '/apps/sovnas/' });
      const r = await navigator.serviceWorker.ready;
      if (!navigator.serviceWorker.controller) {
        await Promise.race([
          new Promise((ok) => navigator.serviceWorker.addEventListener('controllerchange', ok, { once: true })),
          new Promise((ok) => setTimeout(ok, 3000)),
        ]);
      }
      return navigator.serviceWorker.controller ? r.active : null;
    } catch { return null; }
  })();
  return worker;
}

export const canStream = async () => (await serviceWorker()) !== null;

/** Bigger than this can't be held in memory when there's no service worker. */
export const MAX_BLOB = 1024 * 1024 * 1024;

/** An address the page can use for a decrypted file. */
export async function openUrl(core: Core, ship: Ship, s: Source, name: string, mime: string, o: { download?: boolean; progress?: (n: number) => void; signal?: AbortSignal } = {}): Promise<string> {
  const sw = await serviceWorker();
  if (sw) {
    const id = hex(crypto.getRandomValues(new Uint8Array(16)));
    const f: ServedFile = { url: s.url, head: s.head, key: core.keyOut(s.fk), size: s.size, mime, name };
    served.set(id, f);
    sw.postMessage({ add: id, file: f });
    return `/apps/sovnas/dec/${id}/${encodeURIComponent('file')}${o.download ? '?dl=1' : ''}`;
  }
  if (s.size > MAX_BLOB) {
    throw new Error('Files this big can’t be decrypted over plain http. Open SovNAS over https, or use the SovNAS app.');
  }
  const parts: Uint8Array[] = [];
  let n = 0;
  for await (const b of readSource(core, ship, s, 0, s.size, o.signal)) { parts.push(b); o.progress?.(n += b.length); }
  const u = URL.createObjectURL(new Blob(parts as BlobPart[], { type: safeMime(mime) }));
  blobs.add(u);
  return u;
}

/** Types a browser could run as code are only ever downloaded. */
export function safeMime(m: string): string {
  return /html|svg|xml|javascript/.test(m) ? 'application/octet-stream' : m || 'application/octet-stream';
}

export function closeUrl(u: string) {
  if (blobs.delete(u)) URL.revokeObjectURL(u);
  const id = u.split('/')[4];
  // a download may still be reading it
  if (served.has(id) && !u.includes('dl=1')) { served.delete(id); serviceWorker().then((sw) => sw?.postMessage({ drop: id })); }
}

export function forgetUrls() {
  blobs.forEach((u) => URL.revokeObjectURL(u));
  blobs.clear();
  served.clear();
  worker?.then((sw) => sw?.postMessage({ drop: '*' }));
}

export { PublicShip };
