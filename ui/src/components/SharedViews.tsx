import React, { useEffect, useMemo, useState } from 'react';
import { fileUrl, op } from '../api';
import { useSession } from '../crypto/browser';
import type { Offer as Opened, VOffer } from '../crypto/session';
import * as drive from '../drive';
import { Locked } from './Keys';
import Preview from './Preview';
import { IconGlobe, IconLock, IconPeople, IconRefresh, IconRestore, IconTrash, KindIcon } from '../icons';
import { DriveState, Entry, Loc, Offer, SearchHit, Share, Trashed, VShare } from '../types';
import { baseName, formatBytes, formatDate, kindOf, validShip } from '../util';
import { Btn, ConfirmDialog, Spinner, useToast } from './primitives';
import ShareDialog, { Sigil } from './ShareDialog';

function Header({ title, children }: { title: string; children?: React.ReactNode }) {
  return (
    <div className="flex flex-wrap items-center gap-2 px-6 pt-5 pb-3">
      <h1 className="flex-1 text-lg font-medium">{title}</h1>
      {children}
    </div>
  );
}

function Empty({ icon, title, body }: { icon: React.ReactNode; title: string; body: React.ReactNode }) {
  return (
    <div className="mx-auto mt-16 max-w-md px-6 text-center text-neutral-500">
      <div className="mx-auto mb-3 flex h-14 w-14 items-center justify-center rounded-full bg-neutral-100 text-neutral-400 dark:bg-neutral-800">{icon}</div>
      <p className="text-base font-medium text-neutral-700 dark:text-neutral-200">{title}</p>
      <div className="mt-1 text-sm">{body}</div>
    </div>
  );
}

// ------------------------------------------------------- shared with me ---

export function SharedWithMe({ state, onOpen, onOpenSealed }: { state: DriveState; onOpen: (root: Loc, label: string) => void; onOpenSealed: (o: VOffer) => void }) {
  const toast = useToast();
  const [who, setWho] = useState('');
  const [preview, setPreview] = useState<Offer | null>(null);
  const byHost = useMemo(() => {
    const m = new Map<string, Offer[]>();
    for (const o of state.offers) m.set(o.host, [...(m.get(o.host) || []), o]);
    return [...m.entries()].sort(([a], [b]) => a.localeCompare(b));
  }, [state.offers]);

  const ask = async (ship: string) => {
    const r = await op({ op: 'hello', ship });
    toast(r.ok ? `Asked ${ship} what they share with you` : r.msg, r.ok);
  };

  const ship = validShip(who);
  return (
    <div className="flex-1 overflow-auto pb-24">
      <Header title="Shared with me">
        <div className="flex items-center gap-2">
          <input value={who} onChange={(e) => setWho(e.target.value)} placeholder="~ship"
            onKeyDown={(e) => e.key === 'Enter' && ship && (ask(ship), setWho(''))}
            className="w-40 rounded-full border border-neutral-300 px-3 py-1.5 font-mono text-sm outline-none focus:border-brand dark:border-neutral-700 dark:bg-neutral-900" />
          <Btn kind="plain" disabled={!ship} onClick={() => { if (ship) { ask(ship); setWho(''); } }}><IconRefresh className="w-4 h-4" />Check ship</Btn>
        </div>
      </Header>
      {state.voffers.length > 0 && <SealedOffers state={state} onOpen={onOpenSealed} />}
      {byHost.length === 0 && state.voffers.length > 0 ? null : byHost.length === 0 ? (
        <Empty icon={<IconPeople />} title="Nothing shared with you yet"
          body={<>When another ship shares a file or folder with you, it shows up here. Already expecting something? Enter their @p above to check.</>} />
      ) : (
        <div className="space-y-6 px-6">
          {byHost.map(([host, offers]) => (
            <section key={host}>
              <div className="mb-2 flex items-center gap-2">
                <Sigil ship={host} />
                <h2 className="font-mono text-sm font-medium">{host}</h2>
                <button onClick={() => ask(host)} className="rounded-full p-1 text-neutral-400 hover:bg-neutral-100 dark:hover:bg-neutral-800" title="Refresh"><IconRefresh className="w-4 h-4" /></button>
              </div>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
                {offers.map((o) => (
                  <button key={o.vol + o.path}
                    onClick={() => o.dir
                      ? onOpen({ ship: host, vol: o.vol, path: o.path }, o.name || (o.vol === 'host' ? 'Host disk' : 'Drive'))
                      : setPreview(o)}
                    className="flex items-center gap-3 rounded-xl border border-neutral-200 p-3 text-left hover:bg-neutral-50 dark:border-neutral-800 dark:hover:bg-neutral-900">
                    <KindIcon kind={kindOf({ name: o.name, dir: o.dir, mime: '' })} className="w-8 h-8 shrink-0" />
                    <div className="min-w-0">
                      <div className="truncate text-sm font-medium">{o.name || '(whole drive)'}</div>
                      <div className="text-xs text-neutral-500">{o.role === 'editor' ? 'Can edit' : 'Can view'} · {o.vol === 'host' ? 'host disk' : 'in-ship'}</div>
                    </div>
                  </button>
                ))}
              </div>
            </section>
          ))}
        </div>
      )}
      {preview && (() => {
        // a file shared on its own: we can't list its folder, so open it directly
        const loc = { ship: preview.host, vol: preview.vol, path: preview.path };
        const entry = { name: preview.name, dir: false, size: 0, mod: 0, mime: '' };
        return <Preview entry={entry} open={async () => fileUrl(loc)} note="streamed over Urbit" download={() => { location.href = fileUrl(loc, true); }} onClose={() => setPreview(null)} />;
      })()}
    </div>
  );
}

/** Encrypted things others offer us: what they are only shows once we've
 *  opened the key they sealed to us. */
function SealedOffers({ state, onOpen }: { state: DriveState; onOpen: (o: VOffer) => void }) {
  const toast = useToast();
  const s = useSession();
  const [seen, setSeen] = useState<Record<string, { name: string; signed: boolean; err?: string }>>({});
  const [busy, setBusy] = useState('');
  const [preview, setPreview] = useState<{ o: VOffer; name: string } | null>(null);
  const id = (o: VOffer) => `${o.host}/${o.sid}/${o.grant}`;
  useEffect(() => {
    if (s?.status !== 'open') { setSeen({}); setPreview(null); return; }
    for (const o of state.voffers) {
      if (seen[id(o)]) continue;
      const done = (x: { name: string; signed: boolean; err?: string }) => setSeen((m) => ({ ...m, [id(o)]: x }));
      if (o.ok) s.nameOf(o).then((name) => done({ name, signed: true }), (e) => done({ name: '', signed: false, err: e.message }));
      else s.look(o).then((x: Opened) => { s.core.free(x.grant.key); done({ name: x.grant.name, signed: x.signed }); }, (e) => done({ name: '', signed: false, err: e.message }));
    }
  }, [s?.status, state.voffers]);
  if (s && s.status !== 'open') {
    return (
      <div className="px-6 pb-4">
        <p className="flex items-center gap-2 text-sm"><IconLock className="w-4 h-4" />{state.voffers.length} encrypted item{state.voffers.length === 1 ? '' : 's'} shared with you.</p>
        <Locked state={state} />
      </div>
    );
  }
  const act = async (o: VOffer, f: () => Promise<void>, ok: string) => {
    setBusy(id(o));
    try { await f(); toast(ok); } catch (e: any) { toast(e?.message || String(e), false); } finally { setBusy(''); }
  };
  const open = (o: VOffer, name: string) => (o.dir ? onOpen(o) : setPreview({ o, name }));
  const at = preview && { loc: { ship: preview.o.host, vol: 'share' as const, path: '/' + preview.o.sid }, e: { name: preview.name, dir: false, size: 0, mod: 0, mime: '' } as Entry };
  return (
    <div className="space-y-2 px-6 pb-6">
      {state.voffers.map((o) => {
        const x = seen[id(o)];
        return (
          <div key={o.host + o.sid} className={`flex flex-wrap items-center gap-3 rounded-xl border p-3 ${o.ok ? 'border-neutral-200 dark:border-neutral-800' : 'border-brand/40 bg-brand/5'}`}>
            <KindIcon kind={kindOf({ name: x?.name || '', dir: o.dir, mime: '' })} className="w-8 h-8 shrink-0" />
            <button disabled={!o.ok || !!x?.err} onClick={() => open(o, x?.name || 'file')} className="min-w-0 flex-1 text-left">
              <span className="flex items-center gap-1.5 truncate text-sm font-medium">{x ? x.name || 'Can’t be opened' : <Spinner className="w-4 h-4" />}<IconLock className="w-3.5 h-3.5 shrink-0 text-neutral-400" /></span>
              <span className="block text-xs text-neutral-500">from <span className="font-mono">{o.host}</span> · {o.role === 'editor' ? 'can edit' : 'can view'}{x && !x.err ? (x.signed ? ' · signed by their ship' : '') : ''}</span>
              {x?.err && <span className="block text-xs text-red-600">{x.err}</span>}
              {x && !x.err && !x.signed && <span className="block text-xs text-red-600">Not signed by {o.host}. Don’t accept it.</span>}
            </button>
            {busy === id(o) ? <Spinner className="w-5 h-5" /> : o.ok ? (
              <Btn kind="ghost" onClick={() => act(o, () => s!.decline(o), 'Removed from your list')}>Remove</Btn>
            ) : (
              <>
                <Btn kind="primary" disabled={!x?.signed} onClick={() => act(o, () => s!.accept(o), 'Accepted')}>Accept</Btn>
                <Btn kind="ghost" onClick={() => act(o, () => s!.decline(o), 'Declined')}>Decline</Btn>
              </>
            )}
          </div>
        );
      })}
      {at && (
        <Preview entry={at.e} note="encrypted, streamed over Urbit" open={(progress, signal) => drive.fileUrl(at.loc, at.e, { progress, signal })}
          download={() => drive.fileUrl(at.loc, at.e, { download: true }).then((u) => { const a = document.createElement('a'); a.href = u; a.download = at.e.name; a.click(); }, (e) => toast(e.message, false))}
          onClose={() => setPreview(null)} />
      )}
    </div>
  );
}

// ------------------------------------------------------- shared by me ---

export function SharedByMe({ state, onOpen }: { state: DriveState; onOpen: (loc: Loc) => void }) {
  const [editing, setEditing] = useState<Share | null>(null);
  // the ship knows encrypted shares only by their encrypted paths
  const s = useSession();
  const sealed = state.vault.on;
  const plain = state.shares.filter((x) => !(sealed && x.vol === 'host'));
  const paths = [...new Set([...state.vshares.map((x) => x.path), ...state.shares.filter((x) => sealed && x.vol === 'host').map((x) => x.path)])];
  const [real, setReal] = useState<Record<string, { path: string; entry?: Entry }>>({});
  const [open, setOpen] = useState<string | null>(null);
  useEffect(() => {
    if (s?.status !== 'open') { setReal({}); return; }
    (async () => {
      for (const p of paths) {
        const r = await s.fs.fromDisk(p).catch(() => null);
        if (r) setReal((m) => ({ ...m, [p]: { path: r.path, entry: r.v ? { name: r.v.name, dir: r.v.dir, size: r.v.size, mod: r.v.mod, mime: '', v: r.v } : undefined } }));
      }
    })();
  }, [s?.status, paths.join()]);
  const who = (p: string) => state.vshares.filter((x: VShare) => x.path === p).map((x) => `${x.ship}${x.role === 'editor' ? ' (edit)' : ''}${x.ok ? '' : ' (not accepted yet)'}`).join(', ');
  return (
    <div className="flex-1 overflow-auto pb-24">
      <Header title="Shared by me" />
      {paths.length > 0 && (
        <ul className="mb-2 px-4">
          {paths.map((p) => {
            const r = real[p];
            const linked = state.shares.some((x) => x.vol === 'host' && x.path === p && x.link);
            return (
              <li key={p} className="flex items-center gap-3 rounded-lg px-3 py-2 text-sm hover:bg-neutral-50 dark:hover:bg-neutral-900">
                <KindIcon kind={kindOf({ name: r ? baseName(r.path) : '', dir: r?.entry?.dir ?? true, mime: '' })} className="w-6 h-6 shrink-0" />
                <button disabled={!r} className="min-w-0 flex-1 text-left" onClick={() => r && onOpen({ ship: state.our, vol: 'host', path: r.entry && !r.entry.dir ? r.path.slice(0, r.path.lastIndexOf('/')) || '/' : r.path })}>
                  <span className="flex items-center gap-1.5 truncate">{r ? baseName(r.path) : 'Unlock to see its name'}<IconLock className="w-3.5 h-3.5 text-neutral-400" /></span>
                  <span className="block truncate font-mono text-xs text-neutral-500">{who(p) || '—'}</span>
                </button>
                {linked && <span className="text-xs text-emerald-700 dark:text-emerald-300">Anyone with link</span>}
                <Btn kind="ghost" disabled={!r} onClick={() => setOpen(p)}>Manage</Btn>
              </li>
            );
          })}
        </ul>
      )}
      {open && real[open] && (
        <ShareDialog state={state} vol="host" path={real[open].path} dir={real[open].entry?.dir ?? true} entry={real[open].entry} name={baseName(real[open].path)} onClose={() => setOpen(null)} />
      )}
      {plain.length === 0 && paths.length > 0 ? null : plain.length === 0 ? (
        <Empty icon={<IconGlobe />} title="You haven’t shared anything"
          body="Right-click a file or folder and choose Share to give another ship access." />
      ) : (
        <table className="mx-4 w-[calc(100%-2rem)] table-fixed text-sm">
          <thead className="text-left text-neutral-500">
            <tr className="border-b border-neutral-200 dark:border-neutral-800">
              <th className="py-2 pl-3 font-medium">Item</th>
              <th className="hidden py-2 font-medium md:table-cell">Shared with</th>
              <th className="w-32 py-2 font-medium">Link</th>
              <th className="w-24" />
            </tr>
          </thead>
          <tbody>
            {plain.map((s) => (
              <tr key={s.vol + s.path} className="border-b border-neutral-100 dark:border-neutral-900">
                <td className="py-2 pl-3">
                  <button className="flex min-w-0 items-center gap-3 hover:underline"
                    onClick={() => onOpen({ ship: state.our, vol: s.vol, path: s.dir ? s.path : s.path.slice(0, s.path.lastIndexOf('/')) || '/' })}>
                    <KindIcon kind={kindOf({ name: baseName(s.path), dir: s.dir, mime: '' })} className="w-6 h-6 shrink-0" />
                    <span className="truncate">{baseName(s.path) || 'Everything'}</span>
                    <span className="shrink-0 text-xs text-neutral-400">{s.vol === 'host' ? 'host disk' : 'in-ship'}</span>
                  </button>
                </td>
                <td className="hidden truncate py-2 font-mono text-xs text-neutral-600 md:table-cell dark:text-neutral-300">
                  {s.who.map((w) => `${w.ship}${w.role === 'editor' ? ' (edit)' : ''}`).join(', ') || '—'}
                </td>
                <td className="py-2 text-xs">{s.link ? <span className="text-emerald-700 dark:text-emerald-300">Anyone with link</span> : <span className="text-neutral-400">Off</span>}</td>
                <td className="py-2 pr-3 text-right"><Btn kind="ghost" onClick={() => setEditing(s)}>Manage</Btn></td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {editing && (
        <ShareDialog state={state} vol={editing.vol} path={editing.path} dir={editing.dir}
          name={baseName(editing.path) || 'Everything'} onClose={() => setEditing(null)} />
      )}
    </div>
  );
}

// ---------------------------------------------------------------- trash ---

export function TrashView({ state }: { state: DriveState }) {
  const toast = useToast();
  const [confirm, setConfirm] = useState<React.ReactNode>(null);
  const items = [...state.trash].sort((a, b) => b.when - a.when);
  const s = useSession();
  const [sealed, setSealed] = useState<drive.SealedTrash[] | null>(null);
  const open = state.vault.on && s?.status === 'open' && !state.vault.problem && state.host.live;
  const load = () => { drive.sealedTrash().then(setSealed, (e) => { setSealed([]); toast(e.message, false); }); };
  useEffect(() => { if (open) load(); else setSealed(null); }, [open]);
  const back = async (t: drive.SealedTrash) => { try { toast(`Restored to ${await s!.fs.restore(t)}`); } catch (e: any) { toast(e.message, false); } load(); };
  const wipe = async (ts: drive.SealedTrash[]) => { try { for (const t of ts) await s!.fs.purge(t); } catch (e: any) { toast(e.message, false); } load(); };
  const purgeSealed = (ts: drive.SealedTrash[]) => setConfirm(
    <ConfirmDialog title="Delete forever?" body={ts.length === 1 ? `“${ts[0].v.name}” will be permanently deleted. This can’t be undone.` : `${ts.length} items will be permanently deleted. This can’t be undone.`}
      confirm="Delete forever" onClose={() => setConfirm(null)} onConfirm={() => { setConfirm(null); wipe(ts); }} />,
  );
  const restore = async (t: Trashed) => {
    const r = await op({ op: 'restore', id: t.id });
    toast(r.ok ? `Restored “${r.msg}”` : r.msg, r.ok);
  };
  const purge = (t: Trashed) => setConfirm(
    <ConfirmDialog title="Delete forever?" body={`“${t.name}” will be permanently deleted. This can’t be undone.`}
      confirm="Delete forever" onClose={() => setConfirm(null)}
      onConfirm={async () => { setConfirm(null); await op({ op: 'purge', id: t.id }); }} />,
  );
  const empty = () => setConfirm(
    <ConfirmDialog title="Empty trash?" body="All items in the trash will be permanently deleted and their space freed. This can’t be undone."
      confirm="Empty trash" onClose={() => setConfirm(null)}
      onConfirm={async () => { setConfirm(null); const r = await op({ op: 'empty-trash' }); toast(r.ok ? 'Trash emptied' : r.msg, r.ok); }} />,
  );
  return (
    <div className="flex-1 overflow-auto pb-24">
      <Header title="Trash">{items.length > 0 && <Btn kind="plain" onClick={empty}>Empty trash</Btn>}</Header>
      <p className="px-6 pb-3 text-xs text-neutral-500">
        Items stay here until you delete them forever.{state.vault.on ? '' : ' Host-disk deletions are kept in the .sovnas-trash folder on the host.'}
      </p>
      {state.vault.on && (
        <section className="px-4 pb-4">
          <div className="flex items-center gap-2 px-3 pb-1 text-sm font-medium"><IconLock className="w-4 h-4" /><span className="flex-1">Host disk</span>
            {!!sealed?.length && <Btn kind="ghost" onClick={() => purgeSealed(sealed)}>Empty</Btn>}
          </div>
          {!open ? <p className="px-3 text-xs text-neutral-500">Unlock your keys to see it.</p> : sealed === null ? <Spinner className="ml-3" /> : sealed.length === 0 ? <p className="px-3 text-xs text-neutral-500">Empty.</p> : (
            <ul>
              {sealed.map((t) => (
                <li key={t.disk + t.v.row.disk} className="group flex items-center gap-3 rounded-lg px-3 py-2 hover:bg-neutral-50 dark:hover:bg-neutral-900">
                  <KindIcon kind={kindOf({ name: t.v.name, dir: t.v.dir, mime: '' })} className="w-6 h-6 shrink-0" />
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-sm">{t.v.name}</div>
                    <div className="truncate text-xs text-neutral-500">{t.origin ? `from ${t.origin.slice(0, t.origin.lastIndexOf('/')) || '/'}` : 'from before encryption'}{t.time ? ` · deleted ${formatDate(t.time)}` : ''}</div>
                  </div>
                  <Btn kind="ghost" onClick={() => back(t)}><IconRestore className="w-4 h-4" />Restore</Btn>
                  <Btn kind="ghost" className="text-red-600" onClick={() => purgeSealed([t])}>Delete forever</Btn>
                </li>
              ))}
            </ul>
          )}
          <div className="px-3 pt-4 text-sm font-medium">My Drive</div>
        </section>
      )}
      {items.length === 0 ? (
        <Empty icon={<IconTrash />} title="Trash is empty" body="Deleted in-ship files land here." />
      ) : (
        <ul className="px-4">
          {items.map((t) => (
            <li key={t.id} className="group flex items-center gap-3 rounded-lg px-3 py-2 hover:bg-neutral-50 dark:hover:bg-neutral-900">
              <KindIcon kind={kindOf({ name: t.name, dir: t.dir, mime: '' })} className="w-6 h-6 shrink-0" />
              <div className="min-w-0 flex-1">
                <div className="truncate text-sm">{t.name}</div>
                <div className="truncate text-xs text-neutral-500">from {t.path.slice(0, t.path.lastIndexOf('/')) || '/'} · deleted {formatDate(t.when)}</div>
              </div>
              <Btn kind="ghost" onClick={() => restore(t)}><IconRestore className="w-4 h-4" />Restore</Btn>
              <Btn kind="ghost" className="text-red-600" onClick={() => purge(t)}>Delete forever</Btn>
            </li>
          ))}
        </ul>
      )}
      {confirm}
    </div>
  );
}

// --------------------------------------------------------------- search ---

export function SearchResults({ q, hits, loading, onOpen }: {
  q: string;
  hits: SearchHit[] | null;
  loading: boolean;
  onOpen: (h: SearchHit) => void;
}) {
  return (
    <div className="flex-1 overflow-auto pb-24">
      <Header title={`Results for “${q}”`} />
      {loading || !hits ? (
        <div className="mt-16 flex justify-center"><Spinner className="w-7 h-7" /></div>
      ) : hits.length === 0 ? (
        <Empty icon={<KindIcon kind="file" />} title="No matches" body="Search looks at file and folder names." />
      ) : (
        <ul className="px-4">
          {hits.map((h) => (
            <li key={h.vol + h.path}>
              <button onClick={() => onOpen(h)} className="flex w-full items-center gap-3 rounded-lg px-3 py-2 text-left hover:bg-neutral-50 dark:hover:bg-neutral-900">
                <KindIcon kind={kindOf(h)} className="w-6 h-6 shrink-0" />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm">{h.name}</div>
                  <div className="truncate text-xs text-neutral-500">{h.vol === 'host' ? 'Host disk' : 'My Drive'}{h.path}</div>
                </div>
                <span className="text-xs text-neutral-500">{h.dir ? '' : formatBytes(h.size)}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
