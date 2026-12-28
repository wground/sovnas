// One way to work with files wherever they are.  Plain volumes go through the
// ship's API; encrypted ones through the client in crypto/.  Components ask
// here and needn't care which.

import * as api from './api';
import { canStream, closeUrl, openUrl, safeMime, session } from './crypto/browser';
import { Trashed as VTrashed, VaultFs, VFile } from './crypto/vault';
import { DriveState, Entry, Listing, Loc, SearchHit, VOffer } from './types';
import { baseName, guessMime, joinPath, parentPath } from './util';

let state: DriveState | null = null;
export const setDriveState = (s: DriveState) => { state = s; };

/** Is this somewhere only our own keys can read? */
export const isSealed = (l: Loc): boolean => l.vol === 'share' || (l.ship === api.our && l.vol === 'host' && !!state?.vault.on);

/** An encrypted share is at /<sid>/… of the 'share' volume of its host. */
export const offerOf = (l: Loc): VOffer | undefined => state?.voffers.find((o) => o.host === l.ship && o.sid === l.path.split('/')[1]);

async function at(l: Loc): Promise<{ fs: VaultFs; path: string }> {
  if (!session || session.status !== 'open') throw new Error('Unlock your keys to open this.');
  if (l.vol !== 'share') return { fs: session.fs, path: l.path };
  const o = offerOf(l);
  if (!o) throw new Error('This isn’t shared with you any more.');
  return { fs: await session.sharedFs(o), path: '/' + l.path.split('/').slice(2).join('/') };
}

const entry = (v: VFile): Entry => ({ name: v.name, dir: v.dir, size: v.size, mod: v.mod, mime: v.dir ? '' : guessMime(v.name), v });

export async function list(l: Loc): Promise<Listing> {
  if (!isSealed(l)) return api.list(l);
  try {
    const { fs, path } = await at(l);
    const r = await fs.list(path);
    return { ok: true, role: r.role, entries: r.files.map(entry), plain: r.plain, missing: r.missing };
  } catch (e: any) { return { ok: false, msg: e?.message || String(e) }; }
}

const wrap = async (f: () => Promise<string | void>): Promise<api.OpResult> => {
  try { return { ok: true, msg: (await f()) || '' }; } catch (e: any) { return { ok: false, msg: e?.message || String(e) }; }
};

export async function mkdir(l: Loc): Promise<api.OpResult> {
  if (!isSealed(l)) return api.op({ op: 'mkdir', ship: l.ship, vol: l.vol, path: l.path });
  return wrap(async () => { const { fs, path } = await at(l); await fs.mkdir(path); });
}

export async function mkdirs(l: Loc): Promise<void> {
  if (!isSealed(l)) return api.mkdirs(l);
  const { fs, path } = await at(l);
  await fs.mkdirs(path);
}

export async function move(l: Loc, to: string): Promise<api.OpResult> {
  if (!isSealed(l)) return api.op({ op: 'mv', ship: l.ship, vol: l.vol, path: l.path, to });
  return wrap(async () => {
    const { fs, path } = await at(l);
    const dest = (await at({ ...l, path: to })).path;
    await fs.move(await fs.find(path), parentPath(dest), baseName(dest));
  });
}

export async function remove(l: Loc): Promise<api.OpResult> {
  if (!isSealed(l)) return api.op({ op: 'rm', ship: l.ship, vol: l.vol, path: l.path });
  return wrap(async () => { const { fs, path } = await at(l); await fs.remove(await fs.find(path)); });
}

export async function search(vol: 'ship' | 'host', q: string): Promise<{ ok: boolean; results?: SearchHit[]; msg?: string }> {
  const l: Loc = { ship: api.our, vol, path: '/' };
  if (!isSealed(l)) return api.search(vol, q);
  try {
    const { fs } = await at(l);
    return { ok: true, results: (await fs.search(q)).map(({ path, v }) => ({ ...entry(v), vol, path })) };
  } catch (e: any) { return { ok: false, msg: e?.message || String(e) }; }
}

/** Store a file; resolves to the name it got. */
export async function upload(dir: Loc, name: string, data: Blob, o: { progress?: (n: number) => void; signal?: AbortSignal }): Promise<string> {
  const { fs, path } = await at(dir);
  return fs.upload(path, name, data, o);
}

/** Everything in a file, decrypted. */
export async function read(l: Loc, e?: Entry): Promise<Blob> {
  if (!isSealed(l)) {
    const r = await fetch(api.fileUrl(l), { credentials: 'include' });
    if (!r.ok) throw new Error(await r.text());
    return r.blob();
  }
  const { fs, path } = await at(l);
  return new Blob([(await fs.bytes(e?.v || (await fs.find(path)))) as BlobPart]);
}

/** Somewhere an <img>, a <video> or a download can get a file from. */
export async function fileUrl(l: Loc, e: Entry, o: { download?: boolean; progress?: (n: number) => void; signal?: AbortSignal } = {}): Promise<string> {
  if (!isSealed(l)) {
    const lan = session?.ship.lan && l.ship === api.our && l.vol === 'host';
    return lan ? session!.ship.plainUrl('GET', o.download ? { p: l.path, dl: 1 } : { p: l.path }) : api.fileUrl(l, o.download);
  }
  if (!session || session.status !== 'open') throw new Error('Unlock your keys to open this.');
  const off = l.vol === 'share' ? offerOf(l) : undefined;
  const s = off && !off.dir ? await session.sharedFile(off) : await at(l).then(async ({ fs, path }) => fs.source(e.v || (await fs.find(path))));
  return openUrl(session.core, session.ship, s, e.name, o.download ? 'application/octet-stream' : guessMime(e.name), o);
}

export { canStream, closeUrl, safeMime };

/** Everything in a folder, parents first, relative to it. */
export async function walk(l: Loc): Promise<{ rel: string; e: Entry }[]> {
  if (isSealed(l)) {
    const { fs, path } = await at(l);
    return (await fs.walk(path)).map((x) => ({ rel: x.path.slice(path === '/' ? 1 : path.length + 1), e: entry(x.v) }));
  }
  const out: { rel: string; e: Entry }[] = [];
  const go = async (p: string, rel: string) => {
    const r = await api.list({ ...l, path: p });
    if (!r.ok) throw new Error(r.msg);
    for (const e of r.entries || []) {
      out.push({ rel: rel + e.name, e });
      if (e.dir) await go(joinPath(p, e.name), rel + e.name + '/');
    }
  };
  await go(l.path, '');
  return out;
}

// -- the encrypted trash --

export type SealedTrash = VTrashed;
export const sealedTrash = async (): Promise<SealedTrash[]> => (state?.vault.on && session?.status === 'open' ? session.fs.trash() : []);
