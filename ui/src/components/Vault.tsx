import React, { useState } from 'react';
import { op } from '../api';
import { IconCopy, IconDownload, IconLock } from '../icons';
import { DriveState, VaultInfo } from '../types';
import { formatBytes } from '../util';
import { Btn, Modal, Spinner, useToast } from './primitives';

// Encrypting the host disk (docs/encryption.md): setting it up, unlocking
// it with the recovery key, and showing how an encryption pass is going.

/** Turn encryption on, or replace the recovery key (rekey). */
export function VaultDialog({ state, rekey, onClose }: { state: DriveState; rekey?: boolean; onClose: () => void }) {
  const toast = useToast();
  const [step, setStep] = useState<'intro' | 'key' | 'confirm'>(rekey ? 'key' : 'intro');
  const [key, setKey] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [last, setLast] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  const start = async () => {
    setBusy(true);
    setErr('');
    const r = await op({ op: 'vault-start' });
    setBusy(false);
    if (!r.ok) return setErr(r.msg);
    setKey(r.msg);
    setStep('key');
  };
  // a rekey goes straight to making the new key
  React.useEffect(() => { if (rekey) start(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const close = () => {
    if (step !== 'intro') op({ op: 'vault-cancel' });
    onClose();
  };
  const copy = () => key && navigator.clipboard?.writeText(key).then(() => toast('Recovery key copied'), () => {});
  const save = () => {
    if (!key) return;
    const text = `SovNAS recovery key for ${state.our}'s host disk\n\n${key}\n\n`
      + `Keep this somewhere safe and offline. It is the only way to read your host-disk files if ${state.our}'s keys are lost.\n`
      + `To decrypt without the ship: python3 sovnas-recover.py <storage folder> <output folder>\n`;
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
    a.download = `sovnas-recovery-key-${state.our.slice(1)}.txt`;
    a.click();
    URL.revokeObjectURL(a.href);
  };
  const confirm = async () => {
    setBusy(true);
    setErr('');
    const r = await op({ op: 'vault-confirm', last });
    setBusy(false);
    if (!r.ok) return setErr(r.msg);
    toast(rekey ? 'New recovery key saved; the old one no longer works' : 'Host disk encryption is on');
    onClose();
  };

  const footer =
    step === 'intro' ? (
      <><Btn kind="ghost" onClick={close}>Cancel</Btn><Btn kind="primary" disabled={busy} onClick={start}>Create recovery key</Btn></>
    ) : step === 'key' ? (
      <><Btn kind="ghost" onClick={close}>Cancel</Btn><Btn kind="primary" disabled={!saved || !key} onClick={() => setStep('confirm')}>Next</Btn></>
    ) : (
      <><Btn kind="ghost" onClick={() => setStep('key')}>Back</Btn>
        <Btn kind="primary" disabled={busy || last.replace(/[\s-]/g, '').length !== 5} onClick={confirm}>
          {busy && <Spinner className="w-4 h-4" />}{rekey ? 'Replace recovery key' : 'Encrypt host disk'}
        </Btn></>
    );

  return (
    <Modal title={rekey ? 'New recovery key' : 'Encrypt the host disk'} onClose={close} footer={footer}>
      {step === 'intro' && (
        <div className="space-y-3 text-sm text-neutral-700 dark:text-neutral-300">
          <p>
            Files on the host disk will be encrypted by your ship, names included. The daemon, the storage folder,
            its backups and anyone holding the drive only see scrambled data. Only {state.our} holds the key.
          </p>
          <ul className="list-disc space-y-1.5 pl-5 text-neutral-600 dark:text-neutral-400">
            <li>You’ll get a <b>recovery key</b>. It’s the only way back in if your ship’s keys are lost (a factory reset or a breach), and it lets you decrypt the folder without a ship.</li>
            <li>Everything already on the host disk is encrypted now, in the background. The host disk can’t be used until that finishes.</li>
            <li>Each original is deleted once its encrypted copy is written. SSDs and some filesystems can keep old data around after deletion, so this can’t guarantee the originals are unrecoverable.</li>
            <li>Direct LAN transfers turn off, since every file now goes through your ship.</li>
          </ul>
          {err && <p className="text-red-600">{err}</p>}
        </div>
      )}
      {step === 'key' && (
        <div className="space-y-3 text-sm">
          <p className="text-neutral-700 dark:text-neutral-300">
            {rekey ? 'This replaces your old recovery key. ' : ''}Save this key somewhere safe and offline, such as a password manager or on paper.
            It’s shown only once.
          </p>
          {key ? (
            <div className="rounded-xl bg-neutral-900 px-4 py-3 text-center font-mono text-sm leading-relaxed tracking-wide text-neutral-50 ring-1 ring-black/10 break-words select-all dark:bg-black dark:ring-white/15">
              {key}
            </div>
          ) : (
            <div className="flex justify-center py-6">{err ? <p className="text-red-600">{err}</p> : <Spinner />}</div>
          )}
          <div className="flex gap-2">
            <Btn onClick={copy} disabled={!key}><IconCopy className="w-4 h-4" />Copy</Btn>
            <Btn onClick={save} disabled={!key}><IconDownload className="w-4 h-4" />Download as text</Btn>
          </div>
          <label className="flex items-start gap-2">
            <input type="checkbox" checked={saved} onChange={(e) => setSaved(e.target.checked)} className="mt-0.5" />
            <span>I’ve saved my recovery key</span>
          </label>
        </div>
      )}
      {step === 'confirm' && (
        <div className="space-y-3 text-sm">
          <p className="text-neutral-700 dark:text-neutral-300">To check you have it, type the <b>last five characters</b> of your recovery key.</p>
          <input autoFocus value={last} onChange={(e) => setLast(e.target.value.toUpperCase())} maxLength={7}
            onKeyDown={(e) => e.key === 'Enter' && last.replace(/[\s-]/g, '').length === 5 && confirm()}
            className="w-40 rounded-lg border border-neutral-300 px-3 py-2 text-center font-mono tracking-widest dark:border-neutral-700 dark:bg-neutral-800" />
          {err && <p className="text-red-600">{err}</p>}
        </div>
      )}
    </Modal>
  );
}

/** Enter the recovery key to unlock a host disk this ship can't open itself. */
export function UnlockForm({ compact }: { compact?: boolean }) {
  const toast = useToast();
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const unlock = async () => {
    setBusy(true);
    setErr('');
    const r = await op({ op: 'vault-unlock', key });
    setBusy(false);
    if (r.ok) toast('Host disk unlocked'); else setErr(r.msg);
  };
  return (
    <div className="space-y-2 text-sm">
      {!compact && (
        <p className="text-neutral-600 dark:text-neutral-300">
          This host disk is encrypted, and this ship can’t open it with its own keys (it was reinstalled after a factory reset,
          or the disk came from another ship). Enter the recovery key that was shown when encryption was turned on.
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <input value={key} onChange={(e) => setKey(e.target.value)} placeholder="ABCDE-FGHIJ-…" spellCheck={false}
          onKeyDown={(e) => e.key === 'Enter' && key && unlock()}
          className="min-w-0 flex-1 rounded-lg border border-neutral-300 px-3 py-1.5 font-mono text-xs dark:border-neutral-700 dark:bg-neutral-800" />
        <Btn kind="primary" disabled={!key || busy} onClick={unlock}>{busy && <Spinner className="w-4 h-4" />}Unlock</Btn>
      </div>
      {err && <p className="text-red-600">{err}</p>}
    </div>
  );
}

function Progress({ v }: { v: VaultInfo }) {
  const m = v.mig!;
  const pct = m.total ? Math.min(100, Math.round((100 * m.done) / m.total)) : 0;
  return (
    <div className="space-y-1">
      <div className="flex justify-between text-xs text-neutral-500">
        <span>Encrypting: {formatBytes(m.done)} of {formatBytes(m.total)}</span>
        <span>{m.left} item{m.left === 1 ? '' : 's'} left</span>
      </div>
      <div className="h-1.5 overflow-hidden rounded-full bg-neutral-200 dark:bg-neutral-800">
        <div className="h-full rounded-full bg-brand transition-all" style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}

/** The encryption part of Settings → Host disk. */
export function VaultSettings({ state }: { state: DriveState }) {
  const toast = useToast();
  const [dialog, setDialog] = useState<null | 'setup' | 'rekey'>(null);
  const v = state.vault;
  const h = state.host;
  const run = async (o: string, ok?: string) => {
    const r = await op({ op: o });
    if (r.ok) { if (ok) toast(ok); } else toast(r.msg, false);
  };
  let body: React.ReactNode;
  if (!v.on) {
    body = (
      <div className="space-y-2">
        <p className="text-xs text-neutral-500">
          Off. Files on the host disk are stored as they are, readable by anything with access to the folder.
        </p>
        {!h.live ? <p className="text-xs text-neutral-500">Connect the host disk to turn encryption on.</p>
          : !v.ok ? <p className="text-xs text-amber-700 dark:text-amber-300">Update sovnasd on your host to 1.2 or newer to encrypt the host disk.</p>
          : <Btn onClick={() => setDialog('setup')}><IconLock className="w-4 h-4" />Encrypt host disk…</Btn>}
      </div>
    );
  } else if (v.locked) {
    body = <UnlockForm />;
  } else {
    body = (
      <div className="space-y-3">
        <p className="text-xs text-neutral-500">
          On. Names and contents are encrypted by your ship before they reach the daemon; only {state.our} can read them.
        </p>
        {v.problem && (
          <div className="rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:bg-amber-900/30 dark:text-amber-200">
            {v.problem}.
            {/missing/.test(v.problem) && (
              <div className="mt-2 space-y-2">
                <p>If you still have it (from a backup), put it back as <code>.sovnas-vault</code> in the storage folder and reconnect the daemon.</p>
                <div className="flex flex-wrap gap-2">
                  <Btn onClick={() => run('vault-restore', 'Vault file restored')}>Write it again from this ship</Btn>
                  <Btn kind="ghost" onClick={() => run('vault-forget', 'Treating the host disk as unencrypted')}>This folder isn’t encrypted</Btn>
                </div>
              </div>
            )}
          </div>
        )}
        {v.mig && !v.mig.fin && <Progress v={v} />}
        {v.mig?.fin && (
          <div className="rounded-lg bg-neutral-50 px-3 py-2 text-xs dark:bg-neutral-800/60">
            {v.mig.bad ? `Encryption finished, but ${v.mig.bad} item${v.mig.bad === 1 ? '' : 's'} couldn’t be encrypted. The last problem: ${v.mig.msg}` : 'Everything on the host disk is encrypted.'}
            <button className="ml-2 text-brand hover:underline" onClick={() => run('vault-dismiss')}>Dismiss</button>
          </div>
        )}
        {!v.problem && (!v.mig || v.mig.fin) && (
          <div className="flex flex-wrap gap-2">
            <Btn onClick={() => setDialog('rekey')}>New recovery key…</Btn>
            <Btn kind="ghost" onClick={() => run('vault-encrypt', 'Looking for unencrypted files…')}>Encrypt anything left unencrypted</Btn>
          </div>
        )}
      </div>
    );
  }
  return (
    <div className="mt-4">
      <h4 className="mb-1.5 flex items-center gap-1.5 text-sm font-medium"><IconLock className="w-4 h-4" />Encryption</h4>
      {body}
      {dialog && <VaultDialog state={state} rekey={dialog === 'rekey'} onClose={() => setDialog(null)} />}
    </div>
  );
}

/** Shown above the host disk's file list when encryption needs attention. */
export function VaultBanner({ state, plain }: { state: DriveState; plain: number }) {
  const toast = useToast();
  const v = state.vault;
  if (!v.on) return null;
  const box = 'mx-6 mb-2 rounded-xl px-4 py-3 text-sm';
  if (v.locked) {
    return (
      <div className={`${box} bg-amber-50 dark:bg-amber-900/20`}>
        <p className="mb-2 flex items-center gap-1.5 font-medium"><IconLock className="w-4 h-4" />This host disk is encrypted and locked</p>
        <UnlockForm />
      </div>
    );
  }
  if (v.problem) {
    return <div className={`${box} bg-amber-50 text-amber-900 dark:bg-amber-900/20 dark:text-amber-100`}>{v.problem}. See Settings → Host disk.</div>;
  }
  if (v.mig && !v.mig.fin) {
    return (
      <div className={`${box} bg-neutral-50 dark:bg-neutral-900`}>
        <p className="mb-2">Your host disk is being encrypted. Files can’t be opened, added or moved until that finishes.</p>
        <Progress v={v} />
      </div>
    );
  }
  if (plain > 0) {
    const encrypt = async () => {
      const r = await op({ op: 'vault-encrypt' });
      if (!r.ok) toast(r.msg, false);
    };
    return (
      <div className={`${box} bg-neutral-50 dark:bg-neutral-900`}>
        {plain} item{plain === 1 ? ' here isn’t' : 's here aren’t'} encrypted yet (added outside SovNAS).
        <button className="ml-2 text-brand hover:underline" onClick={encrypt}>Encrypt now</button>
      </div>
    );
  }
  return null;
}
