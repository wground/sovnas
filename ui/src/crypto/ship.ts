// Talking to the ship (and, on the local network, straight to its daemon)
// about things neither of them can read.

import { jam, Noun } from './noun';
import type { Core } from './core';

export class ShipError extends Error {}

export const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
export const unhex = (s: string) => Uint8Array.from(s.match(/../g) || [], (x) => parseInt(x, 16));

export interface Card { ship: string; life: number; pk: Uint8Array; sig: Uint8Array; sgn: Uint8Array }

/** Requests to the daemon's own port, when the browser can reach it. */
export interface Lan { base: string; token: string }

export class Ship {
  lan: Lan | null = null;

  constructor(
    public our: string,
    private core: Core,
    private base = '',
    private f: typeof fetch = (...a) => fetch(...a),
  ) {}

  private url(path: string, q: Record<string, string | number | undefined>): string {
    const u = new URLSearchParams();
    for (const [k, v] of Object.entries(q)) if (v !== undefined && v !== '') u.set(k, String(v));
    const s = u.toString();
    return `${this.base}/apps/sovnas/${path}${s ? '?' + s : ''}`;
  }

  private remote(host: string) { return host === this.our ? undefined : host; }

  private async ok(r: Response): Promise<Response> {
    if (r.ok) return r;
    const t = await r.text();
    let m = t || r.statusText;
    try { m = JSON.parse(t).msg || m; } catch { /* plain text */ }
    throw new ShipError(m);
  }

  private async post(path: string, q: Record<string, string | number | undefined>, body: Uint8Array, signal?: AbortSignal) {
    return this.ok(await this.f(this.url(path, q), {
      method: 'POST',
      credentials: 'include',
      headers: { 'x-sovnas': '1', 'content-type': 'application/octet-stream' },
      body: body as BodyInit,
      signal,
    }));
  }

  private async get(path: string, q: Record<string, string | number | undefined> = {}) {
    return this.ok(await this.f(this.url(path, q), { credentials: 'include' }));
  }

  private async blob(path: string): Promise<Uint8Array | null> {
    const b = new Uint8Array(await (await this.get(path)).arrayBuffer());
    return b.length ? b : null;
  }

  ring() { return this.blob('api/ring'); }
  book() { return this.blob('api/book'); }

  /** A command for our own agent ($cmd in sur/sovnas). */
  async do(cmd: Noun): Promise<void> { await this.post('api/do', {}, jam(cmd)); }

  async card(ship: string): Promise<Card> {
    const j = await (await this.get('api/card', { s: ship })).json();
    return { ship: j.ship, life: j.life, pk: unhex(j.pk), sig: unhex(j.sig), sgn: unhex(j.sgn) };
  }

  async offer(host: string, sid: string): Promise<{ grant: Uint8Array; life: number; sig: Uint8Array; sgn: Uint8Array }> {
    const j = await (await this.get('api/offer', { s: host, sid })).json();
    return { grant: unhex(j.grant), life: j.life, sig: unhex(j.sig), sgn: unhex(j.sgn) };
  }

  async list(host: string, p: string, walk = false, dirs = false): Promise<Uint8Array> {
    const r = await this.get('api/vls', { s: this.remote(host), p, walk: walk ? 1 : undefined, dirs: dirs ? 1 : undefined });
    return new Uint8Array(await r.arrayBuffer());
  }

  /** Part of an upload, already encrypted. */
  async put(host: string, dir: string, tmp: string, off: number, data: Uint8Array, signal?: AbortSignal): Promise<void> {
    if (this.lan && host === this.our) {
      try {
        const r = await this.f(this.lanUrl('PUT', 'put', { t: tmp, o: off }), { method: 'PUT', body: data as BodyInit, signal });
        if (r.ok) return;
        if (r.status !== 403) throw new ShipError((await r.text()) || r.statusText);
      } catch (e: any) {
        if (e instanceof ShipError || e?.name === 'AbortError') throw e;
      }
      this.lan = null;                   // it's gone; the ship will do
    }
    await this.post('api/vput', { s: this.remote(host), p: dir, t: tmp, o: off }, data, signal);
  }

  private lanUrl(method: string, kind: string, q: Record<string, string | number>): string {
    const l = this.lan!;
    const path = `/${encodeURIComponent(this.our)}/${kind}`;
    const query = new URLSearchParams(Object.entries(q).map(([k, v]) => [k, String(v)])).toString();
    const e = Math.floor(Date.now() / 1000) + 6 * 3600;
    return `${l.base}${path}?${query}${query ? '&' : ''}e=${e}&s=${this.core.signLan(l.token, method, path, query, e)}`;
  }

  /** Where a stored file's bytes are; supports ranges. */
  rawUrl(host: string, p: string): string {
    if (this.lan && host === this.our) return this.lanUrl('GET', 'raw', { p });
    return this.url('api/file', { s: this.remote(host), v: 'host', p });
  }

  /** For a host disk that isn't encrypted: the daemon serves the file itself. */
  plainUrl(method: 'GET' | 'PUT', q: Record<string, string | number>): string { return this.lanUrl(method, 'f', q); }

  async tryLan(lan: Lan): Promise<boolean> {
    const was = this.lan;
    this.lan = lan;
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 1500);
    const ok = await this.f(this.lanUrl('GET', 'ping', {}), { signal: ctl.signal }).then((r) => r.ok, () => false);
    clearTimeout(t);
    this.lan = ok ? lan : was === lan ? null : was;
    return ok;
  }

  async raw(url: string, from: number, to: number, signal?: AbortSignal): Promise<Response> {
    return this.ok(await this.f(url, {
      // the daemon's own port needs no cookie, and gets none
      credentials: 'same-origin',
      headers: { range: `bytes=${from}-${to}` },
      signal,
    }));
  }
}

/** Public links: the same reads, without a session. */
export class PublicShip extends Ship {
  constructor(private token: string, core: Core) { super('', core); }
  async list(_: string, p: string): Promise<Uint8Array> {
    const r = await fetch(`/apps/sovnas/pub/${this.token}/ls?p=${encodeURIComponent(p)}`);
    if (!r.ok) throw new ShipError('This link is invalid or has been turned off.');
    return new Uint8Array(await r.arrayBuffer());
  }
  rawUrl(_: string, p: string): string { return `/apps/sovnas/pub/${this.token}/raw?p=${encodeURIComponent(p)}`; }
}

// -------------------------------------------------------------- listings ---

export interface Row {
  dir: boolean;
  /** Not encrypted; its name stays on the host. */
  plain: boolean;
  /** On disk; for a walk, relative to where it started. */
  disk: string;
  /** The encoded name, whole. */
  enc: string;
  stored: number;
  mod: number;
  head: Uint8Array;
}

export interface Listing {
  role: 'owner' | 'editor' | 'viewer';
  /** What the ship remembers: folder -> name -> fingerprint. */
  prints: Map<string, Map<string, string>>;
  /** The folder's own record. */
  rec: Uint8Array;
  rows: Row[];
}

const td = new TextDecoder();

export function parseListing(b: Uint8Array): Listing {
  const v = new DataView(b.buffer, b.byteOffset, b.length);
  let at = 0;
  const u8 = () => b[at++];
  const u16 = () => { at += 2; return v.getUint16(at - 2, true); };
  const u32 = () => { at += 4; return v.getUint32(at - 4, true); };
  const u64 = () => { at += 8; return Number(v.getBigUint64(at - 8, true)); };
  const take = (n: number) => { if (at + n > b.length) throw new ShipError('bad listing'); at += n; return b.subarray(at - n, at); };
  const role = (['owner', 'editor', 'viewer'] as const)[u8()];
  const end = u32() + at;
  const prints = new Map<string, Map<string, string>>();
  for (let n = u32(); n > 0; n--) {
    const path = td.decode(take(u16()));
    const m = new Map<string, string>();
    for (let k = u32(); k > 0; k--) { const name = td.decode(take(u8())); m.set(name, hex(take(16))); }
    prints.set(path, m);
  }
  if (at !== end) throw new ShipError('bad listing');
  const rec = take(u16()).slice();
  const rows: Row[] = [];
  while (at < b.length) {
    const flags = u8();
    const disk = td.decode(take(u16()));
    const full = td.decode(take(u16()));
    const [stored, mod] = [u64(), u64()];
    const head = take(u16()).slice();
    rows.push({ dir: !!(flags & 1), plain: !!(flags & 2), disk, enc: full || disk.slice(disk.lastIndexOf('/') + 1), stored, mod: mod * 1000, head });
  }
  return { role, prints, rec, rows };
}
