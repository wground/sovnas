import { locParams, op, our } from './api';
import { session } from './crypto/browser';
import * as drive from './drive';
import { DriveState, Entry, Loc } from './types';
import { formatBytes, guessMime, gzip, joinPath, parentPath, randomId, worthCompressing } from './util';

const CHUNK = 4 * 1024 * 1024;
const CONCURRENCY = 2;

export type UploadStatus = 'queued' | 'fetching' | 'compressing' | 'uploading' | 'done' | 'error' | 'cancelled';

export interface Upload {
  key: string;
  name: string;
  dest: Loc; // folder
  size: number;
  sent: number;
  status: UploadStatus;
  msg?: string;
  rate: number; // bytes/s
  note?: string; // e.g. "gzip 31%"
  rerouted?: boolean; // sent to the host disk because it's big
  file: Blob;
  /** Moving between volumes: where the bytes come from, and what to do with
   *  the original once they're safely stored. */
  source?: { load: () => Promise<Blob>; after: () => Promise<void> };
  abort?: AbortController;
}

const ACTIVE = ['queued', 'fetching', 'compressing', 'uploading'];

type Listener = (ups: Upload[]) => void;

class Uploader {
  items: Upload[] = [];
  listeners = new Set<Listener>();
  getState: () => DriveState | null = () => null;
  onFinished: (dest: Loc) => void = () => {};
  onRerouted: (u: Upload) => void = () => {};
  running = 0;

  subscribe(l: Listener) {
    this.listeners.add(l);
    l(this.items);
    return () => this.listeners.delete(l);
  }

  emit() {
    const snap = this.items.map((u) => ({ ...u }));
    this.listeners.forEach((l) => l(snap));
  }

  add(files: { file: File; dest: Loc }[]) {
    for (const { file, dest } of files) {
      this.items.push({
        key: randomId(), name: file.name, dest, size: file.size, sent: 0,
        status: 'queued', rate: 0, file,
      });
    }
    this.emit();
    this.pump();
  }

  /** Move things to another volume when an encrypted disk is involved: only
   *  this browser can read or write there, so it does the copying.  Each
   *  original goes to the trash once its copy is complete. */
  async cross(from: Loc, e: Entry, to: Loc): Promise<void> {
    await drive.mkdirs(to);
    const src: Loc = { ...from, path: joinPath(from.path, e.name) };
    const items: Upload[] = [];
    const add = (l: Loc, x: Entry, dest: Loc, after: () => Promise<void>) => items.push({
      key: randomId(), name: x.name, dest, size: x.size, sent: 0, status: 'queued', rate: 0, file: new Blob(),
      source: { load: () => drive.read(l, x), after },
    });
    const gone = async () => { const r = await drive.remove(src); if (!r.ok) throw new Error(`Copied, but the original couldn’t be deleted: ${r.msg}`); };
    if (!e.dir) add(src, e, to, gone);
    else {
      const all = await drive.walk(src);
      let root = joinPath(to.path, e.name);
      const have = new Set(((await drive.list(to)).entries || []).map((x) => x.name));
      for (let i = 1; have.has(root.slice(root.lastIndexOf('/') + 1)); i++) root = joinPath(to.path, `${e.name} (${i})`);
      await drive.mkdirs({ ...to, path: root });
      for (const x of all.filter((y) => y.e.dir)) await drive.mkdirs({ ...to, path: joinPath(root, x.rel) });
      const files = all.filter((y) => !y.e.dir);
      let left = files.length;
      for (const x of files) {
        const l: Loc = { ...src, path: joinPath(src.path, x.rel) };
        add(l, x.e, { ...to, path: parentPath(joinPath(root, x.rel)) }, async () => { if (--left === 0) await gone(); });
      }
      if (!files.length) await gone();
    }
    this.items.push(...items);
    this.emit();
    this.pump();
  }

  /** Upload a dropped folder tree: create folders first, then files. */
  async addTree(dest: Loc, entries: { path: string; file: File }[], dirs: string[]) {
    const sorted = [...new Set(dirs)].sort((a, b) => a.split('/').length - b.split('/').length);
    for (const d of sorted) {
      const r = await drive.mkdir({ ...dest, path: joinPath(dest.path, d) });
      if (!r.ok && !/exists/.test(r.msg)) throw new Error(`could not create ${d}: ${r.msg}`);
    }
    this.add(entries.map(({ path, file }) => {
      const i = path.lastIndexOf('/');
      const sub = i < 0 ? '' : path.slice(0, i);
      return { file, dest: { ...dest, path: sub ? joinPath(dest.path, sub) : dest.path } };
    }));
  }

  cancel(key: string) {
    const u = this.items.find((x) => x.key === key);
    if (!u) return;
    if (ACTIVE.includes(u.status)) {
      u.abort?.abort();
      u.status = 'cancelled';
      if (u.dest.ship === our && !drive.isSealed(u.dest)) op({ op: 'cancel-upload', id: u.key }).catch(() => {});
      this.emit();
    }
  }

  get active(): boolean {
    return this.items.some((u) => ACTIVE.includes(u.status));
  }

  /** The encrypted drives were locked: forget what went in or out of them,
   *  names and contents, and stop what can't go on without the keys. */
  forgetSealed() {
    const ours = (u: Upload) => !!u.source || drive.isSealed(u.dest);
    const cut = this.items.filter((u) => ours(u) && ACTIVE.includes(u.status));
    for (const u of cut) this.cancel(u.key);
    this.items = this.items.filter((u) => !ours(u));
    this.emit();
    return cut.length;
  }

  clearFinished() {
    this.items = this.items.filter((u) => ACTIVE.includes(u.status));
    this.emit();
  }

  pump() {
    while (this.running < CONCURRENCY) {
      const next = this.items.find((u) => u.status === 'queued');
      if (!next) return;
      // claim it now; run() awaits before it sets its own status
      next.status = 'uploading';
      this.running++;
      this.run(next).finally(() => {
        this.running--;
        this.pump();
      });
    }
  }

  async run(u: Upload) {
    u.abort = new AbortController();
    const state = this.getState();
    try {
      if (u.source) {
        u.status = 'fetching';
        this.emit();
        u.file = await u.source.load();
        u.size = u.file.size;
        if ((u.status as UploadStatus) === 'cancelled') return;
      }
      let body: Blob = u.file;
      let enc: string | undefined;
      const local = u.dest.ship === our;
      // big files bound for My Drive go to the same folder on the host disk
      if (local && u.dest.vol === 'ship' && state && !u.source) {
        const { maxFile, big } = state.settings;
        const limit = Math.min(maxFile, big || Infinity);
        if (u.file.size > limit) {
          if (state.host.live) {
            const to: Loc = { ...u.dest, vol: 'host' };
            await drive.mkdirs(to);
            u.dest = to;
            u.rerouted = true;
            u.note = 'sent to Host disk';
            this.emit();
            this.onRerouted(u);
          } else if (u.file.size > maxFile) {
            throw new Error(`Too big for My Drive (limit ${formatBytes(maxFile)}). Connect a host disk to store large files.`);
          }
        }
      }
      if (drive.isSealed(u.dest)) {
        await this.sealed(u);
      } else if (local && u.dest.vol === 'host' && session?.ship.lan) {
        await this.direct(u);
      } else {
        // in-ship storage: gzip in the browser when it pays off
        const compress = state?.settings.compress ?? true;
        if (u.dest.vol === 'ship' && compress && worthCompressing(u.name, u.file.size)) {
          u.status = 'compressing';
          this.emit();
          const z = await gzip(u.file);
          if (z.size < u.file.size * 0.9) {
            body = z;
            enc = 'gz';
            u.note = `compressed to ${Math.round((100 * z.size) / u.file.size)}%`;
          }
        }
        await this.chunked(u, body, enc);
      }
      if ((u.status as UploadStatus) !== 'cancelled') {
        await u.source?.after();
        u.file = u.source ? new Blob() : u.file;       // let go of the copy
        u.status = 'done';
        this.onFinished(u.dest);
      }
    } catch (e: any) {
      if ((u.status as UploadStatus) !== 'cancelled') {
        u.status = 'error';
        u.msg = e?.message || String(e);
      }
    }
    this.emit();
  }

  async chunked(u: Upload, body: Blob, enc?: string) {
    u.status = 'uploading';
    u.size = body.size;
    this.emit();
    const start = performance.now();
    const mime = u.file.type || guessMime(u.name);
    let off = 0;
    do {
      const piece = body.slice(off, off + CHUNK);
      const params = new URLSearchParams();
      const lp = locParams(u.dest);
      if (lp.s) params.set('s', lp.s);
      params.set('v', lp.v);
      params.set('p', lp.p);
      params.set('name', u.name);
      params.set('id', u.key);
      params.set('off', String(off));
      params.set('size', String(body.size));
      params.set('real', String(u.file.size));
      if (mime) params.set('mime', mime);
      if (enc) params.set('enc', enc);
      const r = await fetch(`/apps/sovnas/api/upload?${params}`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'x-sovnas': '1', 'content-type': 'application/octet-stream' },
        body: piece,
        signal: u.abort!.signal,
      });
      let res: any;
      try { res = await r.json(); } catch { res = { ok: false, msg: r.statusText } }
      if (!res.ok) throw new Error(res.msg || `upload failed (${r.status})`);
      off += piece.size;
      u.sent = off;
      u.rate = off / ((performance.now() - start) / 1000);
      if (res.msg && off >= body.size) u.name = res.msg;
      this.emit();
    } while (off < body.size);
  }

  /** Encrypted here; the ship and the daemon only get the result. */
  async sealed(u: Upload) {
    u.status = 'uploading';
    this.emit();
    const start = performance.now();
    u.name = await drive.upload(u.dest, u.name, u.file, {
      signal: u.abort!.signal,
      progress: (n) => { u.sent = n; u.rate = n / ((performance.now() - start) / 1000); this.emit(); },
    });
    u.sent = u.size;
    u.note = u.rerouted ? 'sent to Host disk · encrypted' : 'encrypted';
  }

  direct(u: Upload): Promise<void> {
    u.status = 'uploading';
    u.note = u.rerouted ? 'sent to Host disk · direct' : 'direct';
    this.emit();
    return new Promise((resolve, reject) => {
      const x = new XMLHttpRequest();
      const start = performance.now();
      x.open('PUT', session!.ship.plainUrl('PUT', { p: u.dest.path, name: u.name }));
      x.upload.onprogress = (e) => {
        u.sent = e.loaded;
        u.rate = e.loaded / ((performance.now() - start) / 1000);
        this.emit();
      };
      x.onload = () => {
        try {
          const res = JSON.parse(x.responseText);
          if (x.status === 200 && res.ok) {
            u.sent = u.size;
            u.name = res.msg || u.name;
            resolve();
          } else reject(new Error(res.msg || x.statusText));
        } catch {
          reject(new Error(x.responseText || x.statusText));
        }
      };
      x.onerror = () => reject(new Error('network error'));
      u.abort!.signal.addEventListener('abort', () => x.abort());
      x.send(u.file);
    });
  }
}

export const uploader = new Uploader();

/** Walk a drop event into files with relative paths (folders included). */
export async function filesFromDrop(dt: DataTransfer): Promise<{ files: { path: string; file: File }[]; dirs: string[] }> {
  const files: { path: string; file: File }[] = [];
  const dirs: string[] = [];
  const items = Array.from(dt.items || []);
  const entries = items.map((i) => (i as any).webkitGetAsEntry?.()).filter(Boolean);
  if (!entries.length) {
    return { files: Array.from(dt.files).map((f) => ({ path: f.name, file: f })), dirs };
  }
  const walk = async (entry: any, prefix: string): Promise<void> => {
    if (entry.isFile) {
      const file: File = await new Promise((res, rej) => entry.file(res, rej));
      files.push({ path: prefix + file.name, file });
    } else if (entry.isDirectory) {
      dirs.push(prefix + entry.name);
      const reader = entry.createReader();
      let batch: any[];
      do {
        batch = await new Promise((res, rej) => reader.readEntries(res, rej));
        for (const e of batch) await walk(e, prefix + entry.name + '/');
      } while (batch.length);
    }
  };
  for (const e of entries) await walk(e, '');
  return { files, dirs };
}
