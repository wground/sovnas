import React, { useEffect, useState } from 'react';
import { canRemember, session as current, useSession } from '../crypto/browser';
import type { Session } from '../crypto/session';
import { hex } from '../crypto/ship';
import { DEVICE, PASSPHRASE } from '../crypto/types';
import { IconCopy, IconDownload, IconLock } from '../icons';
import { DriveState, Sealing } from '../types';
import { copyText, formatBytes, formatDate } from '../util';
import { Btn, ConfirmDialog, Modal, Spinner, useToast } from './primitives';

// Your keys (docs/encryption.md): making them, unlocking them, replacing them,
// and encrypting the host disk with them.  Everything secret here happens in
// this page; the ship only ever stores the result, sealed.

const input = 'w-full rounded-lg border border-neutral-300 px-3 py-2 text-sm outline-none focus:border-brand focus:ring-2 focus:ring-brand/20 dark:border-neutral-700 dark:bg-neutral-800';
const warn = 'rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:bg-amber-900/30 dark:text-amber-100';

// -- passphrases --

const PRE = 'dozmarbinwansamlitsighidfidlissogdirwacsabwissibrigsoldopmodfoglidhopdardorlorhodfolrintogsilmirholpaslacrovlivdalsatlibtabhanticpidtorbolfosdotlosdilforpilramtirwintadbicdifrocwidbisdasmidloprilnardapmolsanlocnovsitnidtipsicropwitnatpanminritpodmottamtolsavposnapnopsomfinfonbanmorworsipronnorbotwicsocwatdolmagpicdavbidbaltimtasmalligsivtagpadsaldivdactansidfabtarmonranniswolmispallasdismaprabtobrollatlonnodnavfignomnibpagsopralbilhaddocridmocpacravripfaltodtiltinhapmicfanpattaclabmogsimsonpinlomrictapfirhasbosbatpochactidhavsaplindibhosdabbitbarracparloddosbortochilmactomdigfilfasmithobharmighinradmashalraglagfadtopmophabnilnosmilfopfamdatnoldinhatnacrisfotribhocnimlarfitwalrapsarnalmoslandondanladdovrivbacpollaptalpitnambonrostonfodponsovnocsorlavmatmipfip';

/** A passphrase of Urbit syllables, 16 random bits a word: 96 in all, far out
 *  of reach once Argon2 has slowed guessing down. */
export function suggest(words = 6): string {
  const syl = PRE.match(/.{3}/g)!;                    // 256 of them
  const r = crypto.getRandomValues(new Uint8Array(words * 2));
  return Array.from({ length: words }, (_, i) => syl[r[2 * i]] + syl[r[2 * i + 1]]).join('-');
}

/** Why a passphrase won't do, or ''. */
export function weak(p: string): string {
  if (p.length < 12) return 'Use at least 12 characters.';
  if (new Set(p.toLowerCase()).size < 6) return 'That repeats too much.';
  if (/^\d+$/.test(p)) return 'Use more than digits.';
  return '';
}

const secretBox = 'select-all break-words rounded-xl bg-neutral-900 px-4 py-3 text-center font-mono leading-relaxed tracking-wide text-neutral-50 ring-1 ring-black/10 dark:bg-black dark:ring-white/15';

function CopySecret({ text }: { text: string }) {
  const toast = useToast();
  return (
    <Btn onClick={async () => ((await copyText(text)) ? toast('Copied. Clear your clipboard when you’re done.') : toast('Your browser wouldn’t copy it. Select it and copy it yourself.', false))}>
      <IconCopy className="w-4 h-4" />Copy
    </Btn>
  );
}

function PassphraseFields({ value, again, set, setAgain, onEnter }: { value: string; again: string; set: (s: string) => void; setAgain: (s: string) => void; onEnter: () => void }) {
  const [show, setShow] = useState(false);
  const [ours, setOurs] = useState(false);
  const type = show ? 'text' : 'password';
  const make = () => { set(suggest()); setAgain(''); setOurs(true); };
  const own = () => { set(''); setAgain(''); setOurs(false); };
  // one we made up: show all of it, and have it given back before it counts
  if (ours) return (
    <div className="space-y-3 text-sm">
      <p className="text-neutral-700 dark:text-neutral-300">Your passphrase. Write it down, or keep it in a password manager, <b>before you go on</b>.</p>
      <div className={secretBox}>{value}</div>
      <div className="flex flex-wrap gap-2">
        <CopySecret text={value} />
        <Btn onClick={make}>Another one</Btn>
        <Btn onClick={own}>Choose my own</Btn>
      </div>
      <input value={again} onChange={(e) => setAgain(e.target.value.trim())} placeholder="Type or paste it here to check" aria-label="Type or paste it here to check" autoComplete="off" spellCheck={false}
        onKeyDown={(e) => e.key === 'Enter' && onEnter()} className={`${input} font-mono`} />
      {again && (again === value ? <p className="text-xs text-green-700 dark:text-green-400">That’s it.</p>
        : !value.startsWith(again) && <p className="text-xs text-amber-700 dark:text-amber-300">That isn’t the passphrase above.</p>)}
    </div>
  );
  return (
    <div className="space-y-2">
      <input autoFocus type={type} value={value} onChange={(e) => set(e.target.value)} placeholder="Passphrase" autoComplete="new-password" className={`${input} font-mono`} />
      <input type={type} value={again} onChange={(e) => setAgain(e.target.value)} placeholder="Once more" autoComplete="new-password"
        onKeyDown={(e) => e.key === 'Enter' && onEnter()} className={`${input} font-mono`} />
      <div className="flex items-center gap-4 text-xs text-neutral-500">
        <button className="text-brand hover:underline" onClick={make}>Suggest a strong one</button>
        <label className="flex items-center gap-1.5"><input type="checkbox" checked={show} onChange={(e) => setShow(e.target.checked)} />Show</label>
      </div>
      {value && weak(value) && <p className="text-xs text-amber-700 dark:text-amber-300">{weak(value)}</p>}
      {value && again && value !== again && <p className="text-xs text-amber-700 dark:text-amber-300">These don’t match.</p>}
    </div>
  );
}
const goodPair = (a: string, b: string) => !!a && a === b && !weak(a);

// -- the recovery key, shown once --

function RecoveryKey({ our, text, onSaved }: { our: string; text: string; onSaved: (yes: boolean) => void }) {
  const save = () => {
    const body = `SovNAS recovery key for ${our}\n\n${text}\n\nKeep this offline. With it and a copy of the storage folder, anyone can read every file.\n`
      + 'Without a ship: sovnas recover <storage folder> <output folder>\n';
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([body], { type: 'text/plain' }));
    a.download = `sovnas-recovery-key-${our.slice(1)}.txt`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10_000);  // some browsers read it after the click
  };
  return (
    <div className="space-y-3 text-sm">
      <p className="text-neutral-700 dark:text-neutral-300">
        Write this down, or keep it in a password manager. It opens everything if you forget your passphrase, even without your ship.
        <b> It’s shown only once</b>, and nobody can make you another without your keys.
      </p>
      <div className={secretBox}>{text}</div>
      <div className="flex gap-2">
        <CopySecret text={text} />
        <Btn onClick={save}><IconDownload className="w-4 h-4" />Download as text</Btn>
      </div>
      <label className="flex items-start gap-2"><input type="checkbox" onChange={(e) => onSaved(e.target.checked)} className="mt-0.5" /><span>I’ve saved my recovery key</span></label>
    </div>
  );
}

const last5 = (s: string) => s.replace(/[\s-]/g, '').slice(-5).toUpperCase();

function ConfirmKey({ value, set, onEnter }: { value: string; set: (s: string) => void; onEnter: () => void }) {
  return (
    <div className="space-y-3 text-sm">
      <p className="text-neutral-700 dark:text-neutral-300">To check you have it, type the <b>last five characters</b> of your recovery key.</p>
      <input autoFocus value={value} onChange={(e) => set(e.target.value.toUpperCase())} maxLength={7} onKeyDown={(e) => e.key === 'Enter' && onEnter()}
        className="w-40 rounded-lg border border-neutral-300 px-3 py-2 text-center font-mono tracking-widest dark:border-neutral-700 dark:bg-neutral-800" />
    </div>
  );
}

/** Make a keyring, and encrypt the host disk with it if asked. */
export function SetupDialog({ state, disk, onClose }: { state: DriveState; disk: boolean; onClose: () => void }) {
  const toast = useToast();
  const s = useSession();
  const have = s?.status === 'open';
  const [step, setStep] = useState<'intro' | 'pass' | 'key' | 'confirm'>('intro');
  const [p, setP] = useState('');
  const [p2, setP2] = useState('');
  const [made, setMade] = useState<{ recovery: string; save: () => Promise<void> } | null>(null);
  const [saved, setSaved] = useState(false);
  const [last, setLast] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const shares = state.shares.filter((x) => x.vol === 'host').length;

  const go = async (f: () => Promise<void>) => {
    setBusy(true); setErr('');
    try { await f(); } catch (e: any) { setErr(e?.message || String(e)); } finally { setBusy(false); }
  };
  const encrypt = () => go(async () => { await s!.turnOn(); toast('Encrypting the host disk'); onClose(); });
  const make = () => go(async () => { setMade(await s!.create(p)); setP(''); setP2(''); setStep('key'); });
  const finish = () => go(async () => {
    if (last5(last) !== last5(made!.recovery)) throw new Error('That isn’t how your recovery key ends.');
    await made!.save();
    if (disk) await s!.turnOn();
    toast(disk ? 'Keys created. Encrypting the host disk' : 'Your keys are ready');
    onClose();
  });
  const footer = step === 'intro' ? (
    <><Btn kind="ghost" onClick={onClose}>Cancel</Btn><Btn kind="primary" disabled={busy || !s} onClick={have ? encrypt : () => setStep('pass')}>{busy && <Spinner className="w-4 h-4" />}{have ? 'Encrypt host disk' : 'Continue'}</Btn></>
  ) : step === 'pass' ? (
    <><Btn kind="ghost" onClick={() => { setP(''); setP2(''); setStep('intro'); }}>Back</Btn><Btn kind="primary" disabled={busy || !goodPair(p, p2)} onClick={make}>{busy && <Spinner className="w-4 h-4" />}Create keys</Btn></>
  ) : step === 'key' ? (
    <><Btn kind="ghost" onClick={onClose}>Cancel</Btn><Btn kind="primary" disabled={!saved} onClick={() => setStep('confirm')}>Next</Btn></>
  ) : (
    <><Btn kind="ghost" onClick={() => setStep('key')}>Back</Btn><Btn kind="primary" disabled={busy || last5(last).length !== 5} onClick={finish}>{busy && <Spinner className="w-4 h-4" />}{disk ? 'Encrypt host disk' : 'Finish'}</Btn></>
  );
  return (
    <Modal title={disk ? 'Encrypt the host disk' : 'Create your keys'} onClose={busy ? () => {} : onClose} footer={footer}>
      {step === 'intro' && (
        <div className="space-y-3 text-sm text-neutral-700 dark:text-neutral-300">
          <p>
            {disk ? 'Files on the host disk get encrypted, names included, with keys that only you hold. ' : 'These keys let people share encrypted files with you, and let you encrypt your own host disk. '}
            Your ship and the daemon store and pass along what they can’t read.
          </p>
          <ul className="list-disc space-y-1.5 pl-5 text-neutral-600 dark:text-neutral-400">
            {!have && <li>You’ll choose a <b>passphrase</b> and get a <b>recovery key</b>. If you lose both, the files are gone. Reinstalling your ship won’t bring them back.</li>}
            {disk && <li>What’s already there is encrypted now, on the disk itself. Each original is deleted once its encrypted copy is safely stored. SSDs, snapshots and backups may still hold old copies.</li>}
            {disk && shares > 0 && <li><b>{shares} share{shares === 1 ? '' : 's'}</b> from the host disk will end. You can share those things again, encrypted.</li>}
            <li>This page comes from your ship, so it protects you from anyone who gets your disk, backups or logs, not from a ship that’s been taken over. The SovNAS app covers that too.</li>
          </ul>
        </div>
      )}
      {step === 'pass' && <PassphraseFields value={p} again={p2} set={setP} setAgain={setP2} onEnter={() => goodPair(p, p2) && make()} />}
      {step === 'key' && made && <RecoveryKey our={state.our} text={made.recovery} onSaved={setSaved} />}
      {step === 'confirm' && <ConfirmKey value={last} set={setLast} onEnter={finish} />}
      {err && <p className="mt-3 text-sm text-red-600">{err}</p>}
    </Modal>
  );
}

/** Change the passphrase, or get a new recovery key. */
function ReplaceDialog({ state, what, onClose }: { state: DriveState; what: 'passphrase' | 'recovery'; onClose: () => void }) {
  const toast = useToast();
  const s = useSession()!;
  const [p, setP] = useState('');
  const [p2, setP2] = useState('');
  const [made] = useState(() => (what === 'recovery' ? s.newRecovery() : null));
  const [saved, setSaved] = useState(false);
  const [step, setStep] = useState<'first' | 'confirm'>('first');
  const [last, setLast] = useState('');
  const [deep, setDeep] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const run = async () => {
    setErr('');
    if (made && last5(last) !== last5(made.recovery)) return setErr('That isn’t how your recovery key ends.');
    setBusy(true);
    try {
      if (made) await made.save(); else await s.changePassphrase(p);
      if (deep) await s.reencryptAll();
      toast(made ? 'New recovery key in use; the old one opens nothing now' : 'Passphrase changed; the old one opens nothing now');
      onClose();
    } catch (e: any) { setErr(e?.message || String(e)); } finally { setBusy(false); }
  };
  const ready = made ? (step === 'confirm' ? last5(last).length === 5 : saved) : goodPair(p, p2);
  return (
    <Modal title={made ? 'New recovery key' : 'Change passphrase'} onClose={busy ? () => {} : onClose}
      footer={<><Btn kind="ghost" disabled={busy} onClick={onClose}>Cancel</Btn>
        <Btn kind="primary" disabled={busy || !ready} onClick={made && step === 'first' ? () => setStep('confirm') : run}>{busy && <Spinner className="w-4 h-4" />}{made && step === 'first' ? 'Next' : 'Replace keys'}</Btn></>}>
      <p className="mb-3 text-sm text-neutral-600 dark:text-neutral-400">
        Old copies of your keyring may exist in backups, so this replaces every key on the disk, not just this one. Keep this page open until it’s done; if it’s interrupted, it carries on next time you unlock.
      </p>
      {!made && <PassphraseFields value={p} again={p2} set={setP} setAgain={setP2} onEnter={() => ready && run()} />}
      {made && step === 'first' && <RecoveryKey our={state.our} text={made.recovery} onSaved={setSaved} />}
      {made && step === 'confirm' && <ConfirmKey value={last} set={setLast} onEnter={run} />}
      {state.vault.on && (
        <label className="mt-3 flex items-start gap-2 text-sm"><input type="checkbox" disabled={busy} checked={deep} onChange={(e) => setDeep(e.target.checked)} className="mt-0.5" />
          <span>Re-encrypt contents too<span className="block text-xs text-neutral-500">Rewrites every file, which takes a while. Worth it if someone may have copied your keys and could get at the disk again.</span></span>
        </label>
      )}
      {s.busy && <p className="mt-3 text-xs text-neutral-500">{s.busy.what}: {s.busy.done} item{s.busy.done === 1 ? '' : 's'} done</p>}
      {err && <p className="mt-3 text-sm text-red-600">{err}</p>}
    </Modal>
  );
}

/** Passphrase or recovery key. */
export function UnlockForm({ onDone }: { onDone?: () => void }) {
  const toast = useToast();
  const s = useSession();
  const [rec, setRec] = useState(false);
  const [text, setText] = useState('');
  const [remember, setRemember] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const go = async () => {
    if (!s || !text) return;
    setBusy(true); setErr('');
    try {
      const ok = rec ? await s.unlockRecovery(text) : await s.unlockPassphrase(text);
      if (!ok) { setErr(rec ? 'That recovery key doesn’t open your keyring.' : 'That isn’t your passphrase.'); return; }
      setText('');
      if (remember) await s.remember(deviceName()).catch((e) => toast(`Unlocked, but not remembered: ${e.message}`, false));
      onDone?.();
    } catch (e: any) { setErr(e?.message || String(e)); } finally { setBusy(false); }
  };
  if (!s) return <Spinner />;
  return (
    <div className="space-y-2 text-sm">
      <div className="flex flex-wrap gap-2">
        <input type={rec ? 'text' : 'password'} value={text} onChange={(e) => setText(e.target.value)} placeholder={rec ? 'ABCDE-FGHIJ-…' : 'Passphrase'} spellCheck={false}
          autoComplete={rec ? 'off' : 'current-password'} onKeyDown={(e) => e.key === 'Enter' && go()} className={`${input} min-w-0 flex-1 font-mono`} />
        <Btn kind="primary" disabled={!text || busy} onClick={go}>{busy && <Spinner className="w-4 h-4" />}Unlock</Btn>
      </div>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-neutral-500">
        {canRemember() && <label className="flex items-center gap-1.5"><input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />Stay unlocked in this browser</label>}
        <button className="hover:underline" onClick={() => { setRec(!rec); setText(''); setErr(''); }}>{rec ? 'Use my passphrase' : 'Use my recovery key'}</button>
      </div>
      {err && <p className="text-red-600">{err}</p>}
    </div>
  );
}

function deviceName(): string {
  const u = navigator.userAgent;
  const b = /Firefox/.test(u) ? 'Firefox' : /Edg\//.test(u) ? 'Edge' : /Chrome/.test(u) ? 'Chrome' : /Safari/.test(u) ? 'Safari' : 'Browser';
  const o = /iPhone|iPad/.test(u) ? 'iOS' : /Android/.test(u) ? 'Android' : /Mac/.test(u) ? 'macOS' : /Windows/.test(u) ? 'Windows' : /Linux/.test(u) ? 'Linux' : '';
  return o ? `${b} on ${o}` : b;
}

function Progress({ m }: { m: Sealing }) {
  const pct = m.total ? Math.min(100, Math.round((100 * m.done) / m.total)) : 0;
  return (
    <div className="space-y-1">
      <div className="flex justify-between text-xs text-neutral-500"><span>Encrypting: {formatBytes(m.done)} of {formatBytes(m.total)}</span><span>{m.left} item{m.left === 1 ? '' : 's'} left</span></div>
      <div className="h-1.5 overflow-hidden rounded-full bg-neutral-200 dark:bg-neutral-800"><div className="h-full rounded-full bg-brand transition-all" style={{ width: `${pct}%` }} /></div>
    </div>
  );
}

const minutesKey = 'sovnas:lock-after';
export const lockAfter = () => Number(localStorage.getItem(minutesKey) ?? 30);

/** Settings → Your keys. */
export function KeysSettings({ state }: { state: DriveState }) {
  const toast = useToast();
  const s = useSession();
  const [dialog, setDialog] = useState<React.ReactNode>(null);
  const [after, setAfter] = useState(lockAfter());
  const close = () => setDialog(null);
  let body: React.ReactNode;
  if (!s || s.status === 'loading') body = <Spinner />;
  else if (s.status === 'none') {
    body = (
      <div className="space-y-2">
        <p className="text-xs text-neutral-500">You have no keys yet. You need them to encrypt your host disk, and before anyone can share encrypted files with you.</p>
        <Btn onClick={() => setDialog(<SetupDialog state={state} disk={false} onClose={close} />)}><IconLock className="w-4 h-4" />Create keys…</Btn>
      </div>
    );
  } else if (s.status === 'locked') body = <UnlockForm />;
  else {
    const devs = s.info!.slots.filter((x) => x.kind === DEVICE);
    const pass = s.info!.slots.find((x) => x.kind === PASSPHRASE);
    body = (
      <div className="space-y-3">
        <p className="text-xs text-neutral-500">Unlocked. Your ship has these only in sealed form.{pass ? ` Passphrase set ${formatDate(pass.created)}.` : ''}</p>
        <div className="flex flex-wrap gap-2">
          <Btn onClick={() => s.lock()}><IconLock className="w-4 h-4" />Lock now</Btn>
          <Btn onClick={() => setDialog(<ReplaceDialog state={state} what="passphrase" onClose={close} />)}>Change passphrase…</Btn>
          <Btn onClick={() => setDialog(<ReplaceDialog state={state} what="recovery" onClose={close} />)}>New recovery key…</Btn>
        </div>
        <label className="flex items-center gap-2 text-sm">Lock after
          <select value={after} onChange={(e) => { localStorage.setItem(minutesKey, e.target.value); setAfter(+e.target.value); }}
            className="rounded-lg border border-neutral-300 bg-white px-2 py-1 text-sm dark:border-neutral-700 dark:bg-neutral-800">
            {[5, 15, 30, 60, 240].map((m) => <option key={m} value={m}>{m < 60 ? `${m} minutes` : `${m / 60} hour${m > 60 ? 's' : ''}`}</option>)}
            <option value={0}>never</option>
          </select> without activity
        </label>
        <div>
          <h4 className="mb-1 text-sm font-medium">Browsers that stay unlocked</h4>
          {devs.length === 0 && <p className="text-xs text-neutral-500">None. {canRemember() ? '' : 'Browsers only allow this over https or on localhost.'}</p>}
          <ul className="text-sm">
            {devs.map((d) => {
              const sid = hex(d.sid);
              return (
                <li key={sid} className="flex items-center gap-2 py-1">
                  <span className="flex-1">{d.label || 'Browser'}{sid === s.sid && <span className="text-neutral-500"> (this one)</span>}<span className="text-xs text-neutral-500"> · since {formatDate(d.created)}</span></span>
                  <Btn kind="ghost" onClick={() => setDialog(
                    <ConfirmDialog title={`Forget ${d.label || 'this browser'}?`} confirm="Forget and replace keys"
                      body="It can’t unlock again without your passphrase. Since it may have kept a copy, everything on the disk gets new keys, which takes a moment."
                      onClose={close} onConfirm={async () => { close(); try { await s.removeDevice(sid); toast('Forgotten, and keys replaced'); } catch (e: any) { toast(e.message, false); } }} />)}>Forget</Btn>
                </li>
              );
            })}
          </ul>
          {canRemember() && !devs.some((d) => hex(d.sid) === s.sid) && (
            <Btn kind="ghost" onClick={() => s.remember(deviceName()).then(() => toast('This browser stays unlocked'), (e) => toast(e.message, false))}>Keep this browser unlocked</Btn>
          )}
        </div>
        {s.busy && <p className="text-xs text-neutral-500">{s.busy.what}: {s.busy.done} done</p>}
      </div>
    );
  }
  return (
    <section className="mt-6 border-t border-neutral-100 pt-5 dark:border-neutral-800">
      <h3 className="mb-2 flex items-center gap-2 text-sm font-medium"><IconLock className="w-4 h-4" />Your keys</h3>
      {body}
      {dialog}
    </section>
  );
}

/** Settings → Host disk → Encryption. */
export function DiskEncryption({ state }: { state: DriveState }) {
  const toast = useToast();
  const s = useSession();
  const [setup, setSetup] = useState(false);
  const [adopt, setAdopt] = useState(false);
  const v = state.vault;
  const cmd = async (c: any, ok: string) => { try { await s!.ship.do(c); toast(ok); } catch (e: any) { toast(e.message, false); } };
  let body: React.ReactNode;
  if (!v.on) {
    body = (
      <div className="space-y-2">
        <p className="text-xs text-neutral-500">Off. Files on the host disk are stored as they are, readable by anything that can get at the folder or a copy of it.</p>
        {!state.host.live ? <p className="text-xs text-neutral-500">Connect the host disk to turn encryption on.</p>
          : !v.ok ? <p className="text-xs text-amber-700 dark:text-amber-300">Update sovnasd on your host to 2.0 or newer first.</p>
          : s?.status === 'locked' ? <p className="text-xs text-neutral-500">Unlock your keys first.</p>
          : <Btn disabled={!s} onClick={() => setSetup(true)}><IconLock className="w-4 h-4" />Encrypt host disk…</Btn>}
      </div>
    );
  } else {
    body = (
      <div className="space-y-3">
        <p className="text-xs text-neutral-500">On. Your browser encrypts and decrypts; {state.our} and the daemon can’t read names or contents.</p>
        {v.problem && (
          <div className={warn}>
            {v.problem}.
            {/missing/.test(v.problem) && (
              <div className="mt-2 flex flex-wrap gap-2">
                <Btn onClick={() => cmd(['vault-fix', 0], 'Keyring written back')}>Write it again from this ship</Btn>
                <Btn kind="ghost" onClick={() => cmd(['vault-forget', 0], 'Treating the host disk as unencrypted')}>This folder isn’t encrypted</Btn>
              </div>
            )}
            {/different keyring/.test(v.problem) && (
              <div className="mt-2 space-y-2">
                <p>Either point the daemon at your own folder, or switch to the keyring that came with this one. You’ll need its passphrase or recovery key.</p>
                <Btn onClick={() => setAdopt(true)}>Use this disk’s keyring…</Btn>
              </div>
            )}
          </div>
        )}
        {v.seal && !v.seal.fin && <Progress m={v.seal} />}
        {v.seal?.fin && v.seal.bad > 0 && <p className={warn}>{v.seal.bad} item{v.seal.bad === 1 ? '' : 's'} couldn’t be encrypted. The last problem: {v.seal.msg}.</p>}
        {!v.problem && (!v.seal || v.seal.fin) && <Btn kind="ghost" onClick={() => cmd(['seal', 0], 'Looking for unencrypted files…')}>Encrypt anything left unencrypted</Btn>}
      </div>
    );
  }
  return (
    <div className="mt-4">
      <h4 className="mb-1.5 flex items-center gap-1.5 text-sm font-medium"><IconLock className="w-4 h-4" />Encryption</h4>
      {body}
      {setup && <SetupDialog state={state} disk onClose={() => setSetup(false)} />}
      {adopt && (
        <ConfirmDialog title="Switch keyrings?" confirm="Switch" onClose={() => setAdopt(false)}
          body={`${state.our} forgets the keyring it has now, including encrypted shares others sent you, and uses the one on this disk.`}
          onConfirm={() => { setAdopt(false); cmd(['vault-adopt', 0], 'Now using this disk’s keyring'); }} />
      )}
    </div>
  );
}

/** Above an encrypted folder's list, when something needs attention. */
export function VaultBanner({ state, plain, missing, changed }: { state: DriveState; plain: number; missing: number; changed: number }) {
  const toast = useToast();
  const s = useSession();
  const v = state.vault;
  const box = 'mx-6 mb-2 rounded-xl px-4 py-3 text-sm';
  const calm = `${box} bg-neutral-50 dark:bg-neutral-900`;
  if (v.problem) return <div className={`${box} bg-amber-50 text-amber-900 dark:bg-amber-900/20 dark:text-amber-100`}>{v.problem}. See Settings → Host disk.</div>;
  return (
    <>
      {v.seal && !v.seal.fin && <div className={calm}><p className="mb-2">Your files are being encrypted. They appear here as they’re ready.</p><Progress m={v.seal} /></div>}
      {s?.busy && <div className={calm}><Spinner className="mr-2 inline w-4 h-4" />{s.busy.what}: {s.busy.done} item{s.busy.done === 1 ? '' : 's'} done. Keep this page open.</div>}
      {(changed > 0 || missing > 0) && (
        <div className={`${box} bg-red-50 text-red-900 dark:bg-red-900/20 dark:text-red-100`}>
          {changed > 0 && <p><b>{changed} item{changed === 1 ? '' : 's'}</b> here {changed === 1 ? 'was' : 'were'} replaced, moved or rolled back to an old version outside SovNAS.</p>}
          {missing > 0 && <p><b>{missing} item{missing === 1 ? '' : 's'}</b> that should be here {missing === 1 ? 'is' : 'are'} gone from the disk.</p>}
          <p className="mt-1 text-xs opacity-80">If you restored a backup or tidied the folder by hand, that’s why. If not, someone else has changed your disk.</p>
        </div>
      )}
      {plain > 0 && (!v.seal || v.seal.fin) && (
        <div className={calm}>
          {plain} item{plain === 1 ? ' here isn’t' : 's here aren’t'} encrypted (added outside SovNAS).
          <button className="ml-2 text-brand hover:underline" onClick={() => current?.ship.do(['seal', 0]).then(() => {}, (e) => toast(e.message, false))}>Encrypt now</button>
        </div>
      )}
    </>
  );
}

/** Shown instead of an encrypted place while the keys are locked. */
export function Locked({ state }: { state: DriveState }) {
  const s = useSession();
  const [setup, setSetup] = useState(false);
  return (
    <div className="mx-auto mt-16 w-full max-w-md px-6">
      <div className="mb-3 flex h-14 w-14 items-center justify-center rounded-full bg-neutral-100 text-neutral-500 dark:bg-neutral-800"><IconLock /></div>
      {!s || s.status === 'loading' ? <Spinner /> : s.status === 'none' ? (
        <>
          <h1 className="mb-1 text-lg font-medium">Create your keys</h1>
          <p className="mb-3 text-sm text-neutral-500">You need keys of your own to open what’s shared with you here.</p>
          <Btn kind="primary" onClick={() => setSetup(true)}>Create keys…</Btn>
          {setup && <SetupDialog state={state} disk={false} onClose={() => setSetup(false)} />}
        </>
      ) : (
        <>
          <h1 className="mb-1 text-lg font-medium">Locked</h1>
          <p className="mb-3 text-sm text-neutral-500">This is encrypted with keys that only you have. They stay in this browser.</p>
          <UnlockForm />
        </>
      )}
    </div>
  );
}

/** Finish what needs our keys as soon as they're there. */
export function useSettle(state: DriveState | null, s: Session | null) {
  const toast = useToast();
  const fin = state?.vault.seal?.fin;
  useEffect(() => {
    if (!s || s.status !== 'open' || !state) return;
    (async () => {
      if (s.info?.replacing) await s.finishRekey(); else await s.settle();
    })().catch((e) => toast(e.message, false));
  }, [s, s?.status, state?.vault.on, state?.vault.problem, state?.host.live, fin]);
}
