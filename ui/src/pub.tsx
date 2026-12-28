// The page behind a public link to something encrypted.  The key is in the
// part of the address after '#', which browsers keep to themselves; the ship
// hands over what it can't read, and this page decrypts it.

import React, { useEffect, useState } from 'react';
import ReactDOM from 'react-dom/client';
import type { Core, Grant } from './crypto/core';
import { closeUrl, loadCore, openUrl, PublicShip } from './crypto/browser';
import { fileSource } from './crypto/session';
import { Source, VaultFs, VFile } from './crypto/vault';
import { IconDownload, IconLock, KindIcon } from './icons';
import { Btn, Spinner, ToastProvider, useToast } from './components/primitives';
import Preview from './components/Preview';
import { Entry } from './types';
import { canPreview, formatBytes, formatDate, guessMime, kindOf } from './util';
import './index.css';

const token = location.pathname.split('/')[4] || '';

interface Opened { core: Core; ship: PublicShip; g: Grant; fs: VaultFs | null; file: Source | null }

async function open(): Promise<Opened> {
  const core = await loadCore();
  const g = core.openLink(decodeURIComponent(location.hash.slice(1)));
  if (!g) throw new Error('This link is incomplete. Copy the whole address, including the part after #.');
  const ship = new PublicShip(token, core);
  if (!g.dir) return { core, ship, g, fs: null, file: await fileSource(ship, '', '/', g) };
  return { core, ship, g, file: null, fs: new VaultFs(core, ship, '', () => ({ dk: g.key, old: 0, parent: 0, enc: '' }), () => '/', () => null) };
}

function Page() {
  const toast = useToast();
  const [o, setO] = useState<Opened | null>(null);
  const [err, setErr] = useState('');
  const [path, setPath] = useState('/');
  const [files, setFiles] = useState<VFile[] | null>(null);
  const [view, setView] = useState<{ e: Entry; s: () => Source } | null>(null);
  useEffect(() => { open().then(setO, (e) => setErr(e.message)); }, []);
  useEffect(() => {
    if (!o?.fs) return;
    setFiles(null);
    o.fs.list(path).then((l) => {
      // the owner replaced this folder's keys, so none of its names open
      if (l.files.length && l.files.every((f) => f.warn === 'unreadable')) setErr('This link has expired. Ask for a new one.');
      setFiles(l.files.filter((f) => !f.warn).sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name) : a.dir ? -1 : 1)));
    }, (e) => setErr(e.message));
  }, [o, path]);

  const url = (s: Source, name: string, download: boolean, progress?: (n: number) => void, signal?: AbortSignal) =>
    openUrl(o!.core, o!.ship, s, name, download ? 'application/octet-stream' : guessMime(name), { download, progress, signal });
  const save = async (s: Source, name: string) => {
    try {
      const u = await url(s, name, true);
      const a = document.createElement('a');
      a.href = u; a.download = name; a.click();
      if (u.startsWith('blob:')) setTimeout(() => closeUrl(u), 60_000);
    } catch (e: any) { toast(e.message, false); }
  };
  const entry = (name: string, size: number): Entry => ({ name, dir: false, size, mod: 0, mime: guessMime(name) });

  if (err) return <main className="mx-auto mt-24 max-w-md px-6 text-center text-neutral-600 dark:text-neutral-300"><p className="text-base font-medium">Can’t open this</p><p className="mt-1 text-sm">{err}</p></main>;
  if (!o) return <div className="flex h-screen items-center justify-center"><Spinner className="w-8 h-8" /></div>;
  const up = path.slice(0, path.lastIndexOf('/')) || '/';
  return (
    <main className="mx-auto max-w-3xl px-6 py-10 text-neutral-900 dark:text-neutral-100">
      <h1 className="truncate text-xl font-medium">{path === '/' ? o.g.name || 'Shared files' : path.slice(path.lastIndexOf('/') + 1)}</h1>
      <p className="mb-6 mt-1 flex items-center gap-1.5 text-xs text-neutral-500"><IconLock className="w-3.5 h-3.5" />Decrypted in your browser. The server can’t read it.</p>
      {o.file ? (
        <div className="flex items-center gap-3 rounded-xl border border-neutral-200 p-4 dark:border-neutral-800">
          <KindIcon kind={kindOf(entry(o.g.name, o.file.size))} className="w-8 h-8" />
          <div className="min-w-0 flex-1"><div className="truncate text-sm font-medium">{o.g.name}</div><div className="text-xs text-neutral-500">{formatBytes(o.file.size)}</div></div>
          {canPreview(entry(o.g.name, 1)) && <Btn onClick={() => setView({ e: entry(o.g.name, o.file!.size), s: () => o.file! })}>View</Btn>}
          <Btn kind="primary" onClick={() => save(o.file!, o.g.name)}><IconDownload className="w-4 h-4" />Download</Btn>
        </div>
      ) : (
        <>
          {path !== '/' && <button className="mb-2 text-sm text-brand hover:underline" onClick={() => setPath(up)}>← Up</button>}
          {!files ? <Spinner /> : files.length === 0 ? <p className="text-sm text-neutral-500">This folder is empty.</p> : (
            <ul className="divide-y divide-neutral-100 dark:divide-neutral-900">
              {files.map((f) => {
                const e = entry(f.name, f.size);
                return (
                  <li key={f.row.disk} className="flex items-center gap-3 py-2 text-sm">
                    <KindIcon kind={kindOf({ ...e, dir: f.dir })} className="w-6 h-6 shrink-0" />
                    <button className="min-w-0 flex-1 truncate text-left hover:underline" onClick={() => (f.dir ? setPath((path === '/' ? '' : path) + '/' + f.name) : canPreview(e) ? setView({ e, s: () => o.fs!.source(f) }) : save(o.fs!.source(f), f.name))}>{f.name}</button>
                    <span className="hidden text-xs text-neutral-500 sm:inline">{formatDate(f.mod)}</span>
                    <span className="w-20 text-right text-xs text-neutral-500">{f.dir ? '' : formatBytes(f.size)}</span>
                    {f.dir ? <span className="w-8" /> : <button aria-label={`Download ${f.name}`} onClick={() => save(o.fs!.source(f), f.name)} className="w-8 rounded-full p-1.5 text-neutral-500 hover:bg-neutral-100 dark:hover:bg-neutral-800"><IconDownload className="w-4 h-4" /></button>}
                  </li>
                );
              })}
            </ul>
          )}
        </>
      )}
      {view && <Preview entry={view.e} note="encrypted" open={(progress, signal) => url(view.s(), view.e.name, false, progress, signal)} download={() => save(view.s(), view.e.name)} onClose={() => setView(null)} />}
    </main>
  );
}

ReactDOM.createRoot(document.getElementById('root')!).render(<ToastProvider><Page /></ToastProvider>);
