// A drive whose names and contents only we can read.
//
// `VaultFs` turns plaintext paths into encrypted ones and back, for one tree:
// our own host disk, a folder someone shared with us, or a public link.  It
// holds folder keys as handles into the WebAssembly module.  docs/encryption.md
// describes the formats and what the ship does with them.

import { Core, CryptoError, Grant } from './core';
import { list, Noun, octs, pax } from './noun';
import { hex, Listing, parseListing, Row, Ship, ShipError } from './ship';
import { BLOCK, blockAt, Handle, HEAD, LB, TAG } from './types';

export const TRASH = '/.sovnas-trash';
const REPLACED = /keys of this folder have been replaced/;

export interface VFile {
  name: string;
  dir: boolean;
  size: number;
  mod: number;
  /** The folder it's in. */
  at: Folder;
  row: Row;
  /** Something's off: see `Warning`. */
  warn?: Warning;
}

/** `changed`: not the header we saw written; someone put another file, or an
 *  old version, in its place.  `misplaced`: made for another name, so it was
 *  moved or swapped by hand. */
export type Warning = 'changed' | 'misplaced' | 'unreadable';

export interface Folder {
  /** Plaintext, from this tree's root. */
  path: string;
  /** Where it is on the disk. */
  disk: string;
  dk: Handle;
  /** Its old key, while its keys are being replaced. */
  old: Handle;
  /** Fingerprint of its record: what our writes are based on. */
  base: string;
  /** The key its record is wrapped with, and the name it's bound to. */
  parent: Handle;
  enc: string;
}

export interface VListing {
  role: 'owner' | 'editor' | 'viewer';
  files: VFile[];
  /** Things on the disk that aren't encrypted. */
  plain: number;
  /** Things the ship saw written that aren't there any more. */
  missing: number;
}

const join = (a: string, b: string) => (a === '/' ? '' : a) + '/' + b;
export const base = (p: string) => p.slice(p.lastIndexOf('/') + 1);
export const parent = (p: string) => p.slice(0, p.lastIndexOf('/')) || '/';
const isArrival = (disk: string) => base(disk).startsWith('in-');

/** "a.txt" -> "a (1).txt" */
export function bump(name: string, i: number): string {
  if (!i) return name;
  const dot = name.lastIndexOf('.');
  return dot > 0 ? `${name.slice(0, dot)} (${i})${name.slice(dot)}` : `${name} (${i})`;
}

const fpNoun = (h: string): Noun => Uint8Array.from(h.match(/../g) || [], (x) => parseInt(x, 16));
const vnew = (disk: string, full: string, head: Uint8Array): Noun => [disk, full, octs(head)];

export class VaultFs {
  private folders = new Map<string, Folder>();

  constructor(
    readonly core: Core,
    readonly ship: Ship,
    /** Whose disk this is on. */
    readonly host: string,
    /** How to open the top folder, from its record. */
    private openRoot: (rec: Uint8Array) => { dk: Handle; old: Handle; parent: Handle; enc: string } | null,
    /** Where the top folder is on the disk. */
    public rootDisk: () => string,
    /** For what we delete: the owner's public key. */
    private ownerPk: () => Uint8Array | null,
    /** Opens arrivals; only the owner can. */
    private openArrival: ((rec: Uint8Array) => { dk: Handle; time: number; origin: string } | null) | null = null,
  ) {}

  forget() { this.folders.clear(); }

  /** Ask for a change on the disk. */
  async op(o: Noun): Promise<void> { await this.ship.do(['vop', this.host, o]); }

  // ------------------------------------------------------------- folders ---

  /** Read a folder at a known place, with the keys its record may open with. */
  private async read(path: string, disk: string, up: Folder | null, enc: string): Promise<{ f: Folder; l: Listing }> {
    const l = parseListing(await this.ship.list(this.host, disk));
    let f: Folder | null = null;
    if (!up) {
      const o = this.openRoot(l.rec);
      if (o) f = { path, disk, dk: o.dk, old: o.old, parent: o.parent, enc: o.enc, base: hex(this.core.fingerprint(l.rec)) };
    } else {
      for (const k of [up.dk, up.old]) {
        const o = k ? this.core.openDir(k, l.rec, enc) : null;
        if (o && !o.bound) throw new ShipError('This folder was moved or swapped outside SovNAS.');
        if (o) { f = { path, disk, dk: o.dk, old: o.old, parent: k, enc, base: hex(this.core.fingerprint(l.rec)) }; break; }
      }
    }
    if (!f) throw new ShipError('This folder’s key does not open. Its keys may have just been replaced; try again.');
    this.folders.set(path, f);
    return { f, l };
  }

  /** Find a folder's keys, reading the ones on the way if need be. */
  async folder(path: string): Promise<Folder> {
    const have = this.folders.get(path);
    if (have) return have;
    if (path === '/') return (await this.read('/', this.rootDisk(), null, '/')).f;
    return (await this.open(path)).f;
  }

  private async open(path: string): Promise<{ f: Folder; l: Listing }> {
    if (path === '/') return this.read('/', this.rootDisk(), null, '/');
    const up = await this.folder(parent(path));
    const name = base(path);
    let err: any = new ShipError('not found');
    // a folder half way through getting new keys has names under both
    for (const k of [up.dk, up.old]) {
      const n = k ? this.core.sealName(k, name) : null;
      if (!n) continue;
      try { return await this.read(path, join(up.disk, n.disk), up, n.enc); } catch (e) { err = e; }
    }
    throw err;
  }

  /** What a row is called and how big it really is. */
  private file(at: Folder, r: Row, print?: string): VFile {
    const core = this.core;
    const bad = (warn: Warning, name = 'Unreadable item'): VFile => ({ name, dir: r.dir, size: 0, mod: r.mod, at, row: r, warn });
    let name: string | null = null;
    for (const k of [at.dk, at.old]) if (k && !name) name = core.openName(k, r.enc);
    if (!name) return bad('unreadable');
    const v: VFile = { name, dir: r.dir, size: 0, mod: r.mod, at, row: r };
    let bound: boolean | null = null;
    for (const k of [at.dk, at.old]) {
      if (!k || bound !== null) continue;
      if (r.dir) {
        const d = core.openDir(k, r.head, r.enc);
        if (d) { bound = d.bound; core.free(d.dk, d.old); }
      } else {
        const h = core.openHead(k, r.head, r.enc);
        if (h) {
          bound = h.bound && core.shape(r.head[5], h.size).stored === r.stored;
          v.size = h.size;
          core.free(h.fk);
        }
      }
    }
    if (bound === null) return bad('unreadable', name);
    if (!bound) v.warn = 'misplaced';
    else if (print && print !== hex(core.fingerprint(r.head))) v.warn = 'changed';
    return v;
  }

  async list(path: string): Promise<VListing> {
    this.folders.delete(path);
    let { f, l } = await this.open(path).catch((e) => { this.forget(); return this.open(path).catch(() => { throw e; }); });
    if (l.role === 'owner' && this.openArrival && l.rows.some((r) => r.dir && isArrival(r.disk))) {
      await this.adopt(f);
      ({ f, l } = await this.open(path));
    }
    const prints = l.prints.get('') || new Map<string, string>();
    const rows = l.rows.filter((r) => !r.plain && !isArrival(r.disk));
    const files = rows.map((r) => this.file(f, r, prints.get(r.disk)));
    const there = new Set(l.rows.map((r) => r.disk));
    const missing = [...prints.keys()].filter((n) => n && !there.has(n)).length;
    if (l.role === 'owner' && this.openArrival) {
      // start watching what we hadn't seen being written
      const fresh = files.filter((v) => !v.warn && !prints.has(v.row.disk)).map((v): Noun => [v.row.disk, this.core.fingerprint(v.row.head)]);
      if (!prints.has('')) fresh.push(['', fpNoun(f.base)]);
      if (fresh.length) this.op(['note', pax(f.disk), list(fresh)]).catch(() => {});
    }
    return { role: l.role, files, plain: l.rows.filter((r) => r.plain).length, missing };
  }

  /** One thing by its path. */
  async find(path: string): Promise<VFile> {
    const v = (await this.list(parent(path))).files.find((x) => x.name === base(path));
    if (!v) throw new ShipError('not found');
    return v;
  }

  // ------------------------------------------------------------- changes ---

  /** Do something based on a folder's keys, once more if they had changed. */
  private async based<T>(path: string, f: (at: Folder) => Promise<T>): Promise<T> {
    try { return await f(await this.folder(path)); } catch (e: any) {
      if (!REPLACED.test(e?.message)) throw e;
      this.forget();
      return f(await this.folder(path));
    }
  }

  /** The same with names: the first of "a", "a (1)", … that's free. */
  private async named(path: string, name: string, many: boolean, f: (at: Folder, n: { enc: string; disk: string; full: string }) => Promise<void>): Promise<string> {
    return this.based(path, async (at) => {
      for (let i = 0; ; i++) {
        const nm = bump(name, i);
        const n = this.core.sealName(at.dk, nm);
        if (!n) throw new ShipError('That name can’t be used.');
        try { await f(at, n); return nm; } catch (e: any) {
          if (!many || i > 200 || !/already exists/.test(e?.message)) throw e;
        }
      }
    });
  }

  async mkdir(path: string, many = false): Promise<string> {
    const dk = this.core.newKey();
    try {
      return await this.named(parent(path), base(path), many, (at, n) =>
        this.op(['mkdir', pax(at.disk), fpNoun(at.base), vnew(n.disk, n.full, this.core.wrapDir(at.dk, dk, n.enc))]));
    } finally { this.core.free(dk); }
  }

  /** Every folder along a path that isn't there yet. */
  async mkdirs(path: string): Promise<void> {
    let p = '';
    for (const s of path.split('/').filter(Boolean)) {
      p += '/' + s;
      try { await this.folder(p); } catch {
        await this.mkdir(p).catch((e) => { if (!/exists/.test(e?.message)) throw e; });
      }
    }
  }

  /** A thing's header as it must be under another name or folder. */
  private rewrap(v: VFile, to: Handle, enc: string): Uint8Array {
    const core = this.core;
    for (const k of [v.at.dk, v.at.old]) {
      if (!k) continue;
      if (v.dir) {
        const d = core.openDir(k, v.row.head, v.row.enc);
        if (!d) continue;
        const r = core.wrapDir(to, d.dk, enc, d.old);
        core.free(d.dk, d.old);
        return r;
      }
      const h = core.openHead(k, v.row.head, v.row.enc);
      if (!h) continue;
      const r = core.rehead(v.row.head, to, enc, h.fk, h.size);
      core.free(h.fk);
      return r;
    }
    throw new CryptoError('This item’s key does not open.');
  }

  async move(v: VFile, dir: string, name = v.name, many = false): Promise<string> {
    const n = await this.named(dir, name, many, (at, n) =>
      this.op(['mv', pax(v.at.disk), v.row.disk, pax(at.disk), fpNoun(at.base), vnew(n.disk, n.full, this.rewrap(v, at.dk, n.enc))]));
    if (v.dir) this.forget();
    return n;
  }

  /** Into the trash: a folder of its own that only the owner can open. */
  async remove(v: VFile): Promise<void> {
    const pk = this.ownerPk();
    if (!pk) throw new ShipError('The owner’s key isn’t known yet, so nothing can be deleted here.');
    const dk = this.core.newKey();
    const n = this.core.sealName(dk, v.name)!;
    const rec = this.core.sealArrival(pk, dk, join(v.at.path, v.name).slice(0, 1200));
    await this.op(['trash', pax(v.at.disk), v.row.disk, this.core.arrivalName(), octs(rec), vnew(n.disk, n.full, this.rewrap(v, dk, n.enc))]);
    this.core.free(dk);
    if (v.dir) this.forget();
  }

  // ------------------------------------------------------------ contents ---

  private head(v: VFile): { fk: Handle; size: number } {
    for (const k of [v.at.dk, v.at.old]) {
      const h = k ? this.core.openHead(k, v.row.head, v.row.enc) : null;
      if (h) return h;
    }
    throw new CryptoError('This file’s key does not open.');
  }

  /** What's needed to read a file; the caller frees `fk`. */
  source(v: VFile): Source {
    const { fk, size } = this.head(v);
    return { url: this.ship.rawUrl(this.host, join(v.at.disk, v.row.disk)), head: v.row.head, fk, size };
  }

  read_(s: Source, from = 0, to = s.size, signal?: AbortSignal) { return readSource(this.core, this.ship, s, from, to, signal); }

  async bytes(v: VFile): Promise<Uint8Array> {
    const s = this.source(v);
    const out = new Uint8Array(s.size);
    let at = 0;
    try { for await (const b of this.read_(s)) { out.set(b, at); at += b.length; } } finally { this.core.free(s.fk); }
    return out;
  }

  /** Encrypt and store; resolves to the name it got. */
  async upload(dir: string, name: string, from: Blob | Pull, o: { progress?: (sent: number) => void; signal?: AbortSignal; over?: VFile } = {}): Promise<string> {
    const core = this.core;
    const data = from instanceof Blob ? pullBlob(from) : from;
    const at0 = await this.folder(dir);
    const n0 = core.sealName(at0.dk, name);
    if (!n0) throw new ShipError('That name can’t be used.');
    const { head, fk } = core.newHead(at0.dk, n0.enc, data.size);
    const s = core.newSealer(head, fk, data.size);
    const tmp = `.sovnas-up-u${hex(crypto.getRandomValues(new Uint8Array(16)))}`;
    const total = core.shape(LB, data.size).stored;
    try {
      let [read, off, done, sent] = [0, HEAD, false, 0];
      const next = async (): Promise<Uint8Array | null> => {
        if (done) return null;
        if (read < data.size) {
          const b = await data.next();
          if (!b?.length || read + b.length > data.size) throw new Error('The file changed while it was being uploaded.');
          read += b.length;
          const out = core.push(s, b);
          if (read < data.size) return out;
          const f = core.finish(s, 0);
          done = f.done;
          return out.length ? out : next();
        }
        const f = core.finish(s, CHUNK);
        done = f.done;
        return f.data.length ? f.data : null;
      };
      // a few requests at a time: the daemon doesn't mind the order
      let failed: any = null;
      const flying = new Set<Promise<void>>();
      for (let b = await next(); b; b = await next()) {
        const [piece, where] = [b, off];
        off += b.length;
        const p: Promise<void> = this.ship.put(this.host, at0.disk, tmp, where, piece, o.signal)
          .then(() => { sent += piece.length; o.progress?.(Math.min(data.size, sent)); }, (e) => { failed ||= e; })
          .finally(() => flying.delete(p));
        flying.add(p);
        if (flying.size >= WINDOW) await Promise.race(flying);
        if (failed) throw failed;
      }
      await Promise.all(flying);
      if (failed) throw failed;
      if (off !== total) throw new Error('Encryption came out the wrong length.');
      const commit = (at: Folder, n: { enc: string; disk: string; full: string }, over: boolean) =>
        this.op(['commit', pax(at.disk), fpNoun(at.base), tmp, total, over, vnew(n.disk, n.full, core.rehead(head, at.dk, n.enc, fk, data.size))]);
      if (o.over) {
        await commit(at0, n0, true);
        return name;
      }
      return await this.named(dir, name, true, (at, n) => commit(at, n, false));
    } finally { core.free(fk, s); }
  }

  // --------------------------------------------------- everything below ---

  /** Every file and folder under a path, with folder keys along the way.
   *  The folders' keys are freed with the next `forget`/`lock`. */
  async walk(path: string, dirsOnly = false): Promise<{ path: string; v: VFile }[]> {
    const top = await this.folder(path);
    const l = parseListing(await this.ship.list(this.host, top.disk, true, dirsOnly));
    const at = new Map<string, Folder>([['', top]]);
    const out: { path: string; v: VFile }[] = [];
    for (const r of l.rows) {
      if (r.plain) continue;
      const i = r.disk.lastIndexOf('/');
      const up = at.get(i < 0 ? '' : r.disk.slice(0, i));
      const own = { ...r, disk: r.disk.slice(i + 1) };
      if (!up || isArrival(own.disk)) continue;
      const v = this.file(up, own, l.prints.get(i < 0 ? '' : r.disk.slice(0, i))?.get(own.disk));
      const p = join(up.path, v.name);
      if (r.dir && v.warn !== 'unreadable' && v.warn !== 'misplaced') {
        for (const k of [up.dk, up.old]) {
          const d = k ? this.core.openDir(k, r.head, r.enc) : null;
          if (!d) continue;
          at.set(r.disk, { path: p, disk: join(up.disk, own.disk), dk: d.dk, old: d.old, parent: k, enc: r.enc, base: hex(this.core.fingerprint(r.head)) });
          break;
        }
      }
      out.push({ path: p, v });
    }
    return out;
  }

  async search(q: string): Promise<{ path: string; v: VFile }[]> {
    const w = q.toLowerCase();
    return (await this.walk('/')).filter((x) => x.v.name.toLowerCase().includes(w)).slice(0, 200);
  }

  /** The plaintext path of something, from where it is on the disk. */
  async fromDisk(disk: string): Promise<{ path: string; v: VFile | null }> {
    const root = this.rootDisk();
    let path = '/';
    const rest = disk.slice(root === '/' ? 0 : root.length).split('/').filter(Boolean);
    let v: VFile | null = null;
    for (const [i, s] of rest.entries()) {
      const l = await this.list(path);
      v = l.files.find((x) => x.row.disk === s) || null;
      if (!v) throw new ShipError('not found');
      path = join(path, v.name);
      if (!v.dir && i < rest.length - 1) throw new ShipError('not found');
    }
    return { path, v };
  }

  // ------------------------------------------------------------ arrivals ---

  /** Move what the daemon encrypted for us to where it belongs: one folder at
   *  a time, since anything that lists a folder may start this. */
  private adopt(f: Folder): Promise<void> {
    const p = this.adopting.then(() => this.adoptIn(f));
    this.adopting = p.catch(() => {});
    return p;
  }
  private adopting: Promise<void> = Promise.resolve();

  private async adoptIn(f: Folder): Promise<void> {
    // someone may have been here while we waited
    const l = parseListing(await this.ship.list(this.host, f.disk));
    for (const r of l.rows.filter((x) => x.dir && isArrival(x.disk))) {
      const a = this.openArrival!(r.head);
      if (!a) continue;                     // for an account key we no longer have
      const disk = join(f.disk, r.disk);
      const inside = parseListing(await this.ship.list(this.host, disk));
      const at: Folder = { path: f.path, disk, dk: a.dk, old: 0, base: '', parent: 0, enc: '' };
      for (const row of inside.rows) {
        if (row.plain) continue;
        const v = this.file(at, row);
        if (!v.warn) await this.move(v, f.path, v.name, true);
      }
      await this.op(['drop', pax(disk)]).catch(() => {});  // not empty: something in it isn't ours
      this.core.free(a.dk);
    }
  }

  /** Adopt every arrival, wherever it is. */
  async adoptAll(): Promise<number> {
    const top = await this.folder('/');
    const l = parseListing(await this.ship.list(this.host, top.disk, true, true));
    const arrivals = l.rows.filter((r) => isArrival(r.disk));
    if (!arrivals.length) return 0;
    const folders = await this.walk('/', true);
    const byDisk = new Map(folders.map(({ path, v }) => [join(v.at.disk, v.row.disk), path]));
    byDisk.set(top.disk, '/');
    const where = new Set(arrivals.map((r) => byDisk.get(parent(join(top.disk, r.disk)))));
    for (const p of where) if (p) await this.list(p);
    return arrivals.length;
  }

  // --------------------------------------------------------------- trash ---

  async trash(): Promise<Trashed[]> {
    const l = parseListing(await this.ship.list(this.host, TRASH));
    const out: Trashed[] = [];
    const todo = l.rows.filter((r) => r.dir && isArrival(r.disk));
    await each(todo, 6, async (r) => {
      const a = this.openArrival!(r.head);
      if (!a) return;
      const disk = join(TRASH, r.disk);
      const inside = parseListing(await this.ship.list(this.host, disk));
      const at: Folder = { path: '', disk, dk: a.dk, old: 0, base: hex(this.core.fingerprint(r.head)), parent: 0, enc: '' };
      for (const row of inside.rows) if (!row.plain) out.push({ v: this.file(at, row), time: a.time, origin: a.origin, disk });
    });
    return out.sort((x, y) => y.time - x.time);
  }

  /** Back to where it was, or to the top if that's gone. */
  async restore(t: Trashed): Promise<string> {
    let dir = t.origin ? parent(t.origin) : '/';
    try { await this.folder(dir); } catch { dir = '/'; }
    const n = await this.move(t.v, dir, t.v.name, true);
    await this.purge(t).catch(() => {});
    return join(dir, n);
  }

  async purge(t: Trashed): Promise<void> { await this.op(['drop', pax(t.disk)]); }

  // -------------------------------------------------------- new keys ---

  /** Give a folder and everything in it new keys (docs: "Replacing keys").
   *  It can stop anywhere; `resume` finishes it. */
  async rotate(path: string, progress: (done: number) => void = () => {}): Promise<void> {
    this.folders.delete(path);
    const { f } = await this.open(path);
    if (f.old) throw new ShipError('This folder’s keys are already being replaced.');
    const dk = this.core.newKey();
    const rec = this.core.wrapDir(f.parent, dk, f.enc, f.dk);
    await this.op(['rec', pax(f.disk), fpNoun(f.base), octs(rec)]);
    this.forget();
    await this.carryOn({ ...f, dk, old: f.dk, base: hex(this.core.fingerprint(rec)) }, progress);
    this.forget();
  }

  /** The same for the whole tree, under a new account's volume key. */
  async rotateRoot(volume: Handle, progress: (done: number) => void = () => {}): Promise<void> {
    this.forget();
    const f = (await this.open('/')).f;
    if (this.core.sameKey(f.parent, volume)) { await this.resume(progress); return; }
    // a root that was itself unfinished keeps its key, and the old one still matters
    const dk = f.old ? f.dk : this.core.newKey();
    const old = f.old || f.dk;
    const rec = this.core.wrapDir(volume, dk, f.enc, old);
    await this.op(['rec', pax(f.disk), fpNoun(f.base), octs(rec)]);
    this.forget();
    await this.carryOn({ ...f, dk, old, parent: volume, base: hex(this.core.fingerprint(rec)) }, progress);
    this.forget();
  }

  /** `f` has a new key and its old one: bring what's in it along. */
  private async carryOn(f: Folder, progress: (done: number) => void, count = { n: 0 }): Promise<void> {
    const core = this.core;
    const l = parseListing(await this.ship.list(this.host, f.disk));
    const kids: Folder[] = [];
    const swaps: Noun[] = [];
    for (const r of l.rows) {
      if (r.plain || isArrival(r.disk)) continue;
      const v = this.file(f, r);
      if (v.warn === 'unreadable') continue;
      const done = core.openName(f.dk, r.enc) !== null;
      if (r.dir) {
        const d = core.openDir(done ? f.dk : f.old, r.head, r.enc);
        if (!d) continue;
        if (done) {
          if (d.old) kids.push({ path: join(f.path, v.name), disk: join(f.disk, r.disk), dk: d.dk, old: d.old, parent: f.dk, enc: r.enc, base: hex(core.fingerprint(r.head)) });
          continue;
        }
        const n = core.sealName(f.dk, v.name)!;
        // one that was itself unfinished keeps its key; its old one still matters
        const nk = d.old ? d.dk : core.newKey();
        const old = d.old || d.dk;
        const head = core.wrapDir(f.dk, nk, n.enc, old);
        swaps.push([r.disk, vnew(n.disk, n.full, head)]);
        kids.push({ path: join(f.path, v.name), disk: join(f.disk, n.disk), dk: nk, old, parent: f.dk, enc: n.enc, base: hex(core.fingerprint(head)) });
      } else if (!done) {
        const n = core.sealName(f.dk, v.name)!;
        swaps.push([r.disk, vnew(n.disk, n.full, this.rewrap(v, f.dk, n.enc))]);
      }
    }
    for (let i = 0; i < swaps.length; i += 200) {
      const part = swaps.slice(i, i + 200);
      await this.op(['swap', pax(f.disk), fpNoun(f.base), list(part)]);
      progress(count.n += part.length);
    }
    // nothing in it needs the old key now; subfolders hold their own
    await this.op(['rec', pax(f.disk), fpNoun(f.base), octs(core.wrapDir(f.parent, f.dk, f.enc))]);
    for (const k of kids) await this.carryOn(k, progress, count);
    core.free(...kids.flatMap((k) => [k.dk, k.old]));
  }

  /** Finish replacing keys wherever that was interrupted. */
  async resume(progress: (done: number) => void = () => {}): Promise<number> {
    this.forget();
    const top = await this.folder('/');
    if (top.old) {
      await this.carryOn(top, progress);
      this.forget();
      return 1;
    }
    let n = 0;
    const done = new Set<string>();
    const under = (p: string): boolean => p !== '/' && (done.has(parent(p)) || under(parent(p)));
    for (const { path, v } of await this.walk('/', true)) {
      // finishing a folder finishes what's below it too
      if (under(path)) continue;
      const d = this.core.openDir(v.at.dk, v.row.head, v.row.enc);
      if (d?.old) {
        await this.carryOn({
          path: join(v.at.path, v.name), disk: join(v.at.disk, v.row.disk), dk: d.dk, old: d.old, parent: v.at.dk, enc: v.row.enc,
          base: hex(this.core.fingerprint(v.row.head)),
        }, progress);
        done.add(path);
        n++;
      }
    }
    if (n) this.forget();
    return n;
  }

  /** Give a file new contents keys too: read it, and write it back. */
  async reencrypt(v: VFile): Promise<void> {
    const s = this.source(v);
    const it = this.read_(s);
    try {
      await this.upload(v.at.path, v.name, { size: s.size, next: async () => (await it.next()).value || null }, { over: v });
    } finally {
      await it.return(undefined);
      this.core.free(s.fk);
    }
  }

  /** The key to hand someone for this. */
  async grant(path: string, v: VFile | null): Promise<Grant> {
    if (path === '/') { const f = await this.folder('/'); return { dir: true, key: f.dk, size: 0, name: '' }; }
    if (v && !v.dir) { const h = this.head(v); return { dir: false, key: h.fk, size: h.size, name: v.name }; }
    const f = await this.folder(path);
    return { dir: true, key: f.dk, size: 0, name: base(path) };
  }
}

/** Contents to encrypt, a piece at a time, of a size known beforehand. */
export interface Pull { size: number; next: () => Promise<Uint8Array | null> }

function pullBlob(b: Blob): Pull {
  let at = 0;
  return { size: b.size, next: async () => { at += CHUNK; return new Uint8Array(await b.slice(at - CHUNK, at).arrayBuffer()); } };
}

export interface Trashed { v: VFile; time: number; origin: string; disk: string }

export interface Source { url: string; head: Uint8Array; fk: Handle; size: number }

const CHUNK = 4 * 1024 * 1024;
const WINDOW = 3;
/** Blocks decrypted at a time while streaming. */
const STEP = 16;

/** Decrypt part of a stored file as it arrives. */
export async function* readSource(core: Core, ship: Ship, s: Source, from = 0, to = s.size, signal?: AbortSignal): AsyncGenerator<Uint8Array> {
  if (to <= from) return;
  const lb = s.head[5];
  const bs = 2 ** lb;
  const step = bs + TAG;
  const first = Math.floor(from / bs);
  const last = Math.floor((to - 1) / bs);
  const { stored } = core.shape(lb, s.size);
  const [a, z] = [blockAt(first, lb), Math.min(stored, blockAt(last + 1, lb))];
  const r = await ship.raw(s.url, a, z - 1, signal);
  const reader = r.body!.getReader();
  let [i, got] = [first, 0];
  let buf = new Uint8Array(0);
  // a server may answer a range with the whole file
  let skip = r.status === 200 ? a : 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (value) {
        const v = skip ? value.subarray(Math.min(skip, value.length)) : value;
        skip -= value.length - v.length;
        const n = new Uint8Array(buf.length + v.length);
        n.set(buf);
        n.set(v, buf.length);
        buf = n;
      }
      const want = z - a - got;
      if (buf.length > want) buf = buf.subarray(0, want);
      const whole = buf.length >= want ? buf.length : Math.floor(buf.length / step) * step;
      if (whole && (whole >= STEP * step || buf.length >= want || done)) {
        let p = core.openBlocks(s.head, s.fk, s.size, i, buf.subarray(0, whole));
        const start = i * bs;
        p = p.subarray(Math.max(0, from - start), Math.max(0, Math.min(p.length, to - start)));
        got += whole;
        i += Math.ceil(whole / step);
        buf = buf.slice(whole);
        if (p.length) yield p;
      }
      if (got >= z - a) return;
      if (done) throw new ShipError('The file was cut short.');
    }
  } finally { reader.cancel().catch(() => {}); }
}

export async function each<T>(xs: T[], n: number, f: (x: T) => Promise<void>): Promise<void> {
  const todo = [...xs];
  await Promise.all(Array.from({ length: Math.min(n, xs.length) }, async () => { for (let x = todo.shift(); x !== undefined; x = todo.shift()) await f(x); }));
}
void BLOCK;
