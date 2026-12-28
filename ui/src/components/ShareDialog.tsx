import React, { useEffect, useState } from 'react';
import { askAzimuth, localApp, op, publicUrl } from '../api';
import { useSession } from '../crypto/browser';
import { PinChanged, VShare } from '../crypto/session';
import { hex } from '../crypto/ship';
import { isSealed } from '../drive';
import { IconCopy, IconGlobe, IconLock, KindIcon } from '../icons';
import { DriveState, Entry, Role, Vol } from '../types';
import { copyText, kindOf, validShip } from '../util';
import { Btn, ConfirmDialog, Modal, Spinner, useToast } from './primitives';

interface Props {
  state: DriveState;
  vol: Vol;
  path: string;
  dir: boolean;
  name: string;
  entry?: Entry;
  onClose: () => void;
}

export default function ShareDialog(p: Props) {
  return isSealed({ ship: p.state.our, vol: p.vol, path: p.path }) ? <SealedShare {...p} /> : <PlainShare {...p} />;
}

function PlainShare({ state, vol, path, dir, name, onClose }: Props) {
  const toast = useToast();
  const share = state.shares.find((s) => s.vol === vol && s.path === path);
  const [who, setWho] = useState('');
  const [role, setRole] = useState<Role>('viewer');
  const [busy, setBusy] = useState(false);
  const ship = validShip(who);
  const install = state.publisher ? `|install ${state.publisher} %${state.desk}` : `|install ${state.our} %${state.desk}`;

  const add = async () => {
    if (!ship) return;
    if (ship === state.our) return toast("That's you", false);
    setBusy(true);
    const r = await op({ op: 'share', vol, path, dir, with: ship, role });
    setBusy(false);
    if (r.ok) { setWho(''); toast(`Shared with ${ship}`); } else toast(r.msg, false);
  };

  const setRoleFor = async (s: string, r: Role) => {
    const res = await op({ op: 'share', vol, path, dir, with: s, role: r });
    if (!res.ok) toast(res.msg, false);
  };

  const removeShip = async (s: string) => {
    const r = await op({ op: 'unshare', vol, path, with: s });
    if (r.ok) toast(`Stopped sharing with ${s}`); else toast(r.msg, false);
  };

  const toggleLink = async (on: boolean) => {
    const r = await op({ op: 'link', vol, path, dir, on });
    if (!r.ok) toast(r.msg, false);
  };

  const copy = (text: string) => {
    copyText(text).then((ok) => toast(ok ? 'Link copied' : text));
  };

  return (
    <Modal
      wide
      title={<span className="flex items-center gap-2"><KindIcon kind={kindOf({ name, dir, mime: '' })} className="w-6 h-6" />Share “{name}”</span>}
      onClose={onClose}
      footer={<Btn kind="primary" onClick={onClose}>Done</Btn>}
    >
      <div className="flex gap-2">
        <input
          autoFocus
          value={who}
          onChange={(e) => setWho(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && add()}
          placeholder="Add a ship, e.g. ~sampel-palnet"
          className="min-w-0 flex-1 rounded-lg border border-neutral-300 px-3 py-2 font-mono text-sm outline-none focus:border-brand focus:ring-2 focus:ring-brand/20 dark:border-neutral-700 dark:bg-neutral-800"
        />
        <select value={role} onChange={(e) => setRole(e.target.value as Role)}
          className="rounded-lg border border-neutral-300 bg-white px-2 text-sm dark:border-neutral-700 dark:bg-neutral-800">
          <option value="viewer">Viewer</option>
          <option value="editor">Editor</option>
        </select>
        <Btn kind="primary" disabled={!ship || busy} onClick={add}>Share</Btn>
      </div>
      {who && !ship && <p className="mt-1 text-xs text-neutral-500">Enter a valid @p like ~sampel-palnet</p>}

      <h3 className="mt-6 mb-2 text-sm font-medium">People with access</h3>
      <ul className="divide-y divide-neutral-100 dark:divide-neutral-800">
        <li className="flex items-center gap-3 py-2">
          <Sigil ship={state.our} />
          <span className="flex-1 font-mono text-sm">{state.our} <span className="font-sans text-neutral-500">(you)</span></span>
          <span className="text-sm text-neutral-500">Owner</span>
        </li>
        {(share?.who || []).map((w) => {
          const missing = state.peers[w.ship] === false;
          return (
            <li key={w.ship} className="py-2">
              <div className="flex items-center gap-3">
                <Sigil ship={w.ship} />
                <span className="flex-1 font-mono text-sm">{w.ship}</span>
                <select value={w.role} onChange={(e) => setRoleFor(w.ship, e.target.value as Role)}
                  className="rounded-md border-0 bg-transparent text-sm text-neutral-600 hover:bg-neutral-100 dark:text-neutral-300 dark:hover:bg-neutral-800">
                  <option value="viewer">Viewer</option>
                  <option value="editor">Editor</option>
                </select>
                <button onClick={() => removeShip(w.ship)} className="rounded-md px-2 py-1 text-sm text-neutral-500 hover:bg-neutral-100 hover:text-red-600 dark:hover:bg-neutral-800">Remove</button>
              </div>
              {missing && (
                <p className="ml-11 mt-1 rounded-md bg-amber-50 px-2 py-1 text-xs text-amber-800 dark:bg-amber-900/30 dark:text-amber-200">
                  {w.ship} hasn’t installed SovNAS yet. They can run <code className="font-mono">{install}</code> in their dojo, then it will appear under “Shared with me”.
                </p>
              )}
            </li>
          );
        })}
      </ul>

      <h3 className="mt-6 mb-2 text-sm font-medium">General access</h3>
      <div className="flex items-center gap-3 rounded-xl bg-neutral-50 p-3 dark:bg-neutral-800/60">
        <div className={`rounded-full p-2 ${share?.link ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/50 dark:text-emerald-200' : 'bg-neutral-200 text-neutral-600 dark:bg-neutral-700 dark:text-neutral-300'}`}>
          {share?.link ? <IconGlobe /> : <IconLock />}
        </div>
        <div className="flex-1">
          <select value={share?.link ? 'link' : 'restricted'} onChange={(e) => toggleLink(e.target.value === 'link')}
            className="-ml-1 rounded-md border-0 bg-transparent p-1 text-sm font-medium hover:bg-neutral-200 dark:hover:bg-neutral-700">
            <option value="restricted">Restricted</option>
            <option value="link">Anyone with the link</option>
          </select>
          <p className="text-xs text-neutral-500">
            {share?.link ? 'Anyone on the web with the link can view. No Urbit needed.' : 'Only ships you add can open this.'}
          </p>
        </div>
        {share?.link && (
          <Btn kind="plain" onClick={() => copy(publicUrl(share.link!))}><IconCopy className="w-4 h-4" />Copy link</Btn>
        )}
      </div>
      {share?.link && location.hostname.match(/^(localhost|127\.|192\.168\.|10\.|[^.]+\.local$)/) && (
        <p className="mt-2 text-xs text-neutral-500">This link uses the address you’re browsing from; open SovNAS through your public URL (e.g. StarTram) to get a link others can reach.</p>
      )}
    </Modal>
  );
}

/** Sharing from an encrypted disk: each person gets the key, sealed to theirs.
 *  Neither ship can read what's shared, or even its name. */
function SealedShare({ state, path, dir, name, entry, onClose }: Props) {
  const toast = useToast();
  const s = useSession()!;
  const v = entry?.v || null;
  const [who, setWho] = useState('');
  const [role, setRole] = useState<Role>('viewer');
  const [busy, setBusy] = useState('');
  const [ask, setAsk] = useState<React.ReactNode>(null);
  const [code, setCode] = useState<string | null>(null);
  const [disk, setDisk] = useState('');
  const ship = validShip(who);
  useEffect(() => {
    if (v && !v.dir) setDisk(`${v.at.disk === '/' ? '' : v.at.disk}/${v.row.disk}`);
    else s.fs.folder(path).then((f) => setDisk(f.disk), () => {});
  }, [path, state.vshares]);
  const people = state.vshares.filter((x) => x.path === disk);
  const link = state.shares.find((x) => x.vol === 'host' && x.path === disk)?.link || null;

  const run = async (what: string, f: () => Promise<void>, ok?: string) => {
    setBusy(what);
    try { await f(); if (ok) toast(ok); } catch (e: any) {
      if (!(e instanceof PinChanged)) toast(e?.message || String(e), false);
      throw e;
    } finally { setBusy(''); }
  };
  const give = async (to: string, r: Role, accept = false): Promise<void> => {
    try {
      await run('share', () => s.share(path, v, to, r, accept), `Offered to ${to}`);
      setWho('');
    } catch (e) {
      if (!(e instanceof PinChanged)) return;
      setAsk(
        <ConfirmDialog title={`${to}’s key has changed`} confirm="Trust the new key" onClose={() => setAsk(null)}
          body={<>This happens when someone makes new keys or replaces their old ones. It’s also what it would look like if their ship had been taken over. Ask them, some other way than through their ship, whether they did it.</>}
          onConfirm={() => { setAsk(null); give(to, r, true); }} />,
      );
    }
  };
  const stop = (x: VShare) => run('stop', () => s.unshare(x), `Stopped sharing with ${x.ship}, and replaced the keys they had`).catch(() => {});
  const setLink = (on: boolean) => run('link', async () => {
    const r = await op({ op: 'link', vol: 'host', path: disk, dir, on });
    if (!r.ok) throw new Error(r.msg);
    if (!on) await s.renew(path, v);
  }, on ? undefined : 'Link turned off, and the keys in it replaced').catch(() => {});
  const copy = async () => {
    const url = `${publicUrl(link!)}#${await s.linkKey(path, v)}`;
    copyText(url).then((ok) => toast(ok ? 'Link copied. The key is in it, so treat it like the file.' : url));
  };

  return (
    <Modal wide onClose={busy ? () => {} : onClose} footer={<Btn kind="primary" disabled={!!busy} onClick={onClose}>Done</Btn>}
      title={<span className="flex items-center gap-2"><KindIcon kind={kindOf({ name, dir, mime: '' })} className="w-6 h-6" />Share “{name}”</span>}>
      <p className="mb-3 flex items-start gap-2 text-xs text-neutral-500"><IconLock className="mt-0.5 w-4 h-4 shrink-0" />End to end encrypted. {dir ? 'They get the key to this folder and everything in it, and nothing else.' : 'They get the key to this one file.'} Their ship and yours only pass it along.</p>
      <div className="flex gap-2">
        <input autoFocus value={who} onChange={(e) => setWho(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && ship && give(ship, role)} placeholder="Add a ship, e.g. ~sampel-palnet"
          className="min-w-0 flex-1 rounded-lg border border-neutral-300 px-3 py-2 font-mono text-sm outline-none focus:border-brand focus:ring-2 focus:ring-brand/20 dark:border-neutral-700 dark:bg-neutral-800" />
        {dir && (
          <select value={role} onChange={(e) => setRole(e.target.value as Role)} className="rounded-lg border border-neutral-300 bg-white px-2 text-sm dark:border-neutral-700 dark:bg-neutral-800">
            <option value="viewer">Viewer</option><option value="editor">Editor</option>
          </select>
        )}
        <Btn kind="primary" disabled={!ship || ship === state.our || !!busy} onClick={() => ship && give(ship, dir ? role : 'viewer')}>{busy === 'share' && <Spinner className="w-4 h-4" />}Share</Btn>
      </div>

      <h3 className="mt-6 mb-2 text-sm font-medium">People with access</h3>
      <ul className="divide-y divide-neutral-100 dark:divide-neutral-800">
        <li className="flex items-center gap-3 py-2"><Sigil ship={state.our} /><span className="flex-1 font-mono text-sm">{state.our} <span className="font-sans text-neutral-500">(you)</span></span><span className="text-sm text-neutral-500">Owner</span></li>
        {people.map((x) => (
          <li key={x.sid} className="py-2">
            <div className="flex items-center gap-3">
              <Sigil ship={x.ship} />
              <span className="flex-1"><span className="font-mono text-sm">{x.ship}</span><span className="block text-xs text-neutral-500">{x.ok ? 'Accepted' : 'Hasn’t accepted yet'} · <button className="hover:underline" onClick={() => setCode(code === x.ship ? null : x.ship)}>security code</button></span></span>
              {x.dir ? (
                <select value={x.role} disabled={!!busy} onChange={(e) => give(x.ship, e.target.value as Role)} className="rounded-md border-0 bg-transparent text-sm text-neutral-600 hover:bg-neutral-100 dark:text-neutral-300 dark:hover:bg-neutral-800">
                  <option value="viewer">Viewer</option><option value="editor">Editor</option>
                </select>
              ) : <span className="text-sm text-neutral-500">Viewer</span>}
              <button disabled={!!busy} onClick={() => stop(x)} className="rounded-md px-2 py-1 text-sm text-neutral-500 hover:bg-neutral-100 hover:text-red-600 dark:hover:bg-neutral-800">Remove</button>
            </div>
            {code === x.ship && (
              <div className="ml-11 mt-2 rounded-lg bg-neutral-50 p-3 text-xs dark:bg-neutral-800/60">
                <p className="mb-2 text-neutral-500">Compare this with the code {x.ship} sees for you, by phone or in person. If they match, nobody is in between.</p>
                <p className="font-mono text-sm leading-relaxed tracking-wider">{s.code(x.ship) || 'Not known yet'}</p>
                {localApp && <AzimuthCheck ship={x.ship} />}
              </div>
            )}
          </li>
        ))}
      </ul>
      {busy === 'stop' && <p className="mt-2 text-xs text-neutral-500"><Spinner className="mr-1 inline w-3.5 h-3.5" />Replacing the keys they had{s.busy ? `: ${s.busy.done} done` : ''}…</p>}

      <h3 className="mt-6 mb-2 text-sm font-medium">General access</h3>
      <div className="flex items-center gap-3 rounded-xl bg-neutral-50 p-3 dark:bg-neutral-800/60">
        <div className={`rounded-full p-2 ${link ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/50 dark:text-emerald-200' : 'bg-neutral-200 text-neutral-600 dark:bg-neutral-700 dark:text-neutral-300'}`}>{link ? <IconGlobe /> : <IconLock />}</div>
        <div className="flex-1">
          <select value={link ? 'link' : 'restricted'} disabled={!!busy || !disk} onChange={(e) => setLink(e.target.value === 'link')} className="-ml-1 rounded-md border-0 bg-transparent p-1 text-sm font-medium hover:bg-neutral-200 dark:hover:bg-neutral-700">
            <option value="restricted">Restricted</option><option value="link">Anyone with the link</option>
          </select>
          <p className="text-xs text-neutral-500">{link ? 'The key is part of the link and never reaches your ship. Links change whenever keys are replaced.' : 'Only people you add can open this.'}</p>
        </div>
        {link && <Btn kind="plain" onClick={copy}><IconCopy className="w-4 h-4" />Copy link</Btn>}
      </div>
      {ask}
    </Modal>
  );
}

/** Your own ship says what key ~nec signs with.  Azimuth can confirm it. */
function AzimuthCheck({ ship }: { ship: string }) {
  const s = useSession()!;
  const [say, setSay] = useState('');
  const go = async () => {
    setSay('Asking…');
    try {
      const [c, a] = await Promise.all([s.card(ship), askAzimuth(ship)]);
      const mine = hex(c.sgn);
      const flip = mine.match(/../g)!.reverse().join('');
      if (a.suite !== '1') setSay('Azimuth has a kind of key for this ship that can’t be compared directly.');
      else if (a.life !== String(c.life)) setSay(`Azimuth is at key ${a.life} and your ship knows key ${c.life}. Try again once your ship has caught up.`);
      else setSay(a.auth === flip || a.auth === mine ? `Azimuth agrees: this is ${ship}’s key (life ${a.life}).` : `Azimuth has a DIFFERENT key for ${ship}. Don’t share with them, and don’t trust this ship until you know why.`);
    } catch (e: any) { setSay(e?.message || String(e)); }
  };
  return (
    <p className="mt-2 text-neutral-500">
      {say || <>Or <button className="text-brand hover:underline" onClick={go}>check their ship’s key with Azimuth</button>. This tells urbit.org that you asked about {ship}.</>}
    </p>
  );
}

export function Sigil({ ship }: { ship: string }) {
  // a small, deterministic avatar; real sigils would need a dependency
  let h = 0;
  for (const c of ship) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  const hue = h % 360;
  return (
    <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full font-mono text-[10px] font-semibold text-white"
      style={{ background: `hsl(${hue} 45% 42%)` }}>{ship.replace('~', '').slice(0, 3)}</span>
  );
}
