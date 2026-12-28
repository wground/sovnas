// Who can open what: the keyring, and what's shared.
//
// Only this code, in the owner's browser or local app, ever sees a key open.
// The ship keeps the keyring and our notes ("the book") for us, sealed.

import { Core, Grant, RingInfo } from './core';
import { octs, pax } from './noun';
import { Card, hex, Ship, ShipError, unhex } from './ship';
import { DEVICE, Handle, PASSPHRASE, RECOVERY } from './types';
import { readSource, Source, TRASH, VaultFs, VFile, parent as up } from './vault';
import { parseListing } from './ship';


export interface VShare { sid: string; path: string; dir: boolean; ship: string; role: 'viewer' | 'editor'; ok: boolean }
export interface VOffer { sid: string; host: string; path: string; dir: boolean; role: 'viewer' | 'editor'; ok: boolean; grant: string }

/** What the session needs to know about the drive's state. */
export interface View {
  vault: { on: boolean; problem: string };
  host: { live: boolean };
  vshares: VShare[];
  voffers: VOffer[];
}

interface Pin { pk: string; life: number; at: number }
interface Kept { grant: string; from: string }
interface Book { pins: Record<string, Pin>; kept: Record<string, Kept> }

/** Keeps a random secret for this browser, somewhere scripts can't export it. */
export interface DeviceStore {
  get(id: string): Promise<Uint8Array | null>;
  set(id: string, secret: Uint8Array | null): Promise<void>;
}

/** Their key isn't the one we know them by. */
export class PinChanged extends Error {
  constructor(public card: Card) { super(`${card.ship}’s encryption key has changed`); }
}

export type Status = 'loading' | 'none' | 'locked' | 'open';

export interface Offer { grant: Grant; signed: boolean }

export class Session {
  status: Status = 'loading';
  info: RingInfo | null = null;
  /** Which slot opened it. */
  sid = '';
  book: Book = { pins: {}, kept: {} };
  fs: VaultFs;
  private bytes: Uint8Array | null = null;
  private bookFp = '';
  private ring: Handle = 0;
  private account: Handle = 0;
  private volume: Handle = 0;
  private prev: { account: Handle; volume: Handle } | null = null;
  private shared = new Map<string, { fs: VaultFs; from: string }>();
  private listeners = new Set<() => void>();
  /** Memory for Argon2id, in KiB. */
  kib = 256 * 1024;
  /** Replacing keys: how many things are done. */
  busy: { what: string; done: number } | null = null;

  constructor(
    readonly core: Core,
    readonly ship: Ship,
    /** Runs Argon2 in memory that's thrown away afterwards. */
    private stretch: (params: Uint8Array, passphrase: string) => Promise<Uint8Array | null>,
    private devices: DeviceStore,
    private view: () => View,
  ) {
    this.fs = new VaultFs(core, ship, ship.our, (rec) => this.openRoot(rec), () => '/', () => this.info?.pk || null, (rec) => this.openArrival(rec));
  }

  subscribe(f: () => void) { this.listeners.add(f); return () => { this.listeners.delete(f); }; }
  private emit() { this.listeners.forEach((f) => f()); }

  private openRoot(rec: Uint8Array) {
    for (const v of [this.volume, this.prev?.volume || 0]) {
      const o = v ? this.core.openDir(v, rec, '/') : null;
      if (o?.bound) return { dk: o.dk, old: o.old, parent: v, enc: '/' };
    }
    return null;
  }

  private openArrival(rec: Uint8Array) {
    return (this.account && this.core.openArrival(this.account, rec)) || (this.prev && this.core.openArrival(this.prev.account, rec)) || null;
  }

  // ------------------------------------------------------------- opening ---

  /** Fetch the keyring; opens by itself on a device that was remembered. */
  async load(): Promise<void> {
    const b = await this.ship.ring();
    if (b && this.bytes && hex(b) === hex(this.bytes)) return;
    const was = this.status;
    this.bytes = b;
    this.info = b ? this.core.ringInfo(b) : null;
    if (!b || !this.info) { this.wipe(b ? 'locked' : 'none'); return; }
    // someone else, on another device, changed the keyring under us
    if (was === 'open') this.wipe('locked');
    const secret = await this.devices.get(hex(this.info.id)).catch(() => null);
    if (secret && (await this.open(DEVICE, this.core.deviceSeed(secret)))) return;
    this.status = 'locked';
    this.emit();
  }

  private wipe(to: Status) {
    this.core.lock();
    this.fs.forget();
    this.shared.clear();
    this.ring = this.account = this.volume = 0;
    this.prev = null;
    this.book = { pins: {}, kept: {} };
    this.sid = '';
    this.status = to;
    this.emit();
  }

  lock() { if (this.status === 'open') this.wipe('locked'); }

  private async open(kind: number, seed: Uint8Array): Promise<boolean> {
    const u = this.core.unlock(this.bytes!, kind, seed);
    seed.fill(0);
    if (!u) return false;
    await this.use(u.ring, u.account);
    this.sid = hex(u.sid);
    this.status = 'open';
    this.emit();
    return true;
  }

  private async use(ring: Handle, account: Handle) {
    this.ring = ring;
    this.account = account;
    this.volume = this.core.account(account).volume;
    this.info = this.core.ringInfo(this.bytes!)!;
    this.core.labels(ring, account, this.info.slots.length).forEach((l, i) => { this.info!.slots[i].label = l; });
    const p = this.core.previousAccount(ring, account);
    this.prev = p ? { account: p, volume: this.core.account(p).volume } : null;
    await this.readBook();
  }

  async unlockPassphrase(text: string): Promise<boolean> {
    for (const s of this.info!.slots.filter((x) => x.kind === PASSPHRASE)) {
      const seed = await this.stretch(s.params, text);
      if (seed && (await this.open(PASSPHRASE, seed))) return true;
    }
    return false;
  }

  async unlockRecovery(text: string): Promise<boolean> {
    const seed = this.core.recoverySeed(text);
    if (!seed) throw new Error('That isn’t a recovery key; check it for typos.');
    return this.open(RECOVERY, seed);
  }

  // -------------------------------------------------------- the keyring ---

  /** A new keyring.  Nothing is stored until `save` is called, after the
   *  owner has shown they wrote the recovery key down. */
  async create(passphrase: string): Promise<{ recovery: string; save: () => Promise<void> }> {
    if (this.status !== 'none') throw new Error('You already have a keyring.');
    const a = this.core.newAccount();
    const r = this.core.newRing(a);
    const rk = this.core.newRecovery();
    this.core.addSlot(r, a, RECOVERY, rk.seed, new Uint8Array(0), '');
    await this.addPassphrase(r, a, passphrase);
    return {
      recovery: rk.text,
      save: async () => {
        await this.store(r, a);
        await this.use(r, a);
        this.status = 'open';
        this.emit();
      },
    };
  }

  private async addPassphrase(ring: Handle, account: Handle, text: string) {
    const params = this.core.newStretch(this.kib);
    const seed = await this.stretch(params, text);
    if (!seed) throw new Error('This device doesn’t have enough memory to protect a passphrase.');
    this.core.addSlot(ring, account, PASSPHRASE, seed, params, '');
    seed.fill(0);
  }

  /** Write the keyring, if it's still the one we think it is. */
  private async store(ring: Handle, account: Handle): Promise<void> {
    const b = this.core.encodeRing(ring, account);
    await this.ship.do(['ring', this.bytes ? this.core.fingerprint(this.bytes) : 0, octs(b), octs(this.core.account(account).pk)]);
    this.bytes = b;
    this.info = this.core.ringInfo(b);
  }

  /** Encrypt the host disk.  The daemon does the work, with a key it can only
   *  lock with; the plaintext stays where it is. */
  async turnOn(): Promise<void> {
    const dk = this.core.newKey();
    await this.ship.do(['vault-on', octs(this.core.wrapDir(this.volume, dk, '/'))]);
    this.core.free(dk);
    this.fs.forget();
  }

  /** Stay unlocked in this browser. */
  async remember(label: string): Promise<void> {
    const secret = crypto.getRandomValues(new Uint8Array(32));
    const sid = this.core.addSlot(this.ring, this.account, DEVICE, this.core.deviceSeed(secret), new Uint8Array(0), label);
    await this.store(this.ring, this.account);
    await this.devices.set(hex(this.info!.id), secret);
    secret.fill(0);
    this.sid = hex(sid);
    await this.use(this.ring, this.account);
    this.emit();
  }

  // ------------------------------------------------------ replacing keys ---

  /** Take away ways in, and add others.  Old copies of the keyring still open
   *  with what's taken away, so everything gets new keys. */
  private async rekey(drop: (s: RingInfo['slots'][0]) => boolean, add: (r: Handle, a: Handle) => Promise<void>): Promise<void> {
    const v = this.view();
    if (v.vault.on && (!v.host.live || v.vault.problem)) {
      throw new Error('Connect the host disk first: everything on it gets new keys.');
    }
    if (this.prev) await this.finishRekey();
    if (v.vault.on) await this.settle();
    const keep = this.info!.slots.filter((s) => !drop(s)).map((s) => s.sid);
    const n = this.core.replaceKeys(this.ring, this.account, keep);
    await add(n.ring, n.account);
    await this.store(n.ring, n.account);
    await this.use(n.ring, n.account);
    this.emit();
    await this.finishRekey();
  }

  async changePassphrase(text: string): Promise<void> {
    await this.rekey((s) => s.kind === PASSPHRASE, (r, a) => this.addPassphrase(r, a, text));
  }

  async removeDevice(sid: string): Promise<void> {
    await this.rekey((s) => hex(s.sid) === sid, async () => {});
    if (sid === this.sid) await this.devices.set(hex(this.info!.id), null);
  }

  /** A new recovery key; `save` once it's written down. */
  newRecovery(): { recovery: string; save: () => Promise<void> } {
    const rk = this.core.newRecovery();
    return {
      recovery: rk.text,
      save: () => this.rekey((s) => s.kind === RECOVERY, async (r, a) => { this.core.addSlot(r, a, RECOVERY, rk.seed, new Uint8Array(0), ''); }),
    };
  }

  private progress(what: string) {
    this.busy = { what, done: 0 };
    this.emit();
    return (done: number) => { this.busy = { what, done }; this.emit(); };
  }

  /** The keyring has a new account key: move everything over to it.  Every
   *  step checks what's already done, so this can be interrupted. */
  async finishRekey(): Promise<void> {
    if (!this.prev) return;
    const tell = this.progress('Replacing keys');
    try {
      await this.writeBook();                          // sealed to the new key
      const v = this.view();
      if (v.vault.on) {
        if (!v.host.live || v.vault.problem) throw new Error('Connect the host disk to finish replacing keys.');
        await this.settle();
        await this.rotateTrash();
        await this.fs.rotateRoot(this.volume, tell);
        await this.regrant('/');
      }
      this.core.finishReplacing(this.ring);
      await this.store(this.ring, this.account);
      this.prev = null;
    } finally {
      this.busy = null;
      this.emit();
    }
  }

  /** New keys for contents too: reads and rewrites every file.  For when
   *  someone may hold file keys and could get at the disk again. */
  async reencryptAll(): Promise<number> {
    const tell = this.progress('Re-encrypting contents');
    let n = 0;
    try {
      for (const { v } of await this.fs.walk('/')) {
        if (v.dir || v.warn) continue;
        await this.fs.reencrypt(v);
        tell(++n);
      }
      // single files are shared by their own key
      await this.regrant('/');
      return n;
    } finally { this.busy = null; this.emit(); }
  }

  private async rotateTrash(): Promise<void> {
    const l = parseListing(await this.ship.list(this.ship.our, TRASH));
    for (const r of l.rows.filter((x) => x.dir && x.disk.startsWith('in-'))) {
      const a = this.prev && this.core.openArrival(this.prev.account, r.head);
      if (!a) continue;                                // done, or never ours
      const rec = this.core.sealArrival(this.info!.pk, a.dk, a.origin);
      await this.fs.op(['rec', pax(`${TRASH}/${r.disk}`), this.core.fingerprint(r.head), octs(rec)]);
      this.core.free(a.dk);
    }
  }

  /** Finish what was interrupted, and bring in what the daemon encrypted. */
  settle(): Promise<void> {
    // one at a time; whoever asks meanwhile gets a run of their own after it
    const p = this.settling.then(() => this.settleNow());
    this.settling = p.catch(() => {});
    return p;
  }
  private settling: Promise<void> = Promise.resolve();

  private async settleNow(): Promise<void> {
    const v = this.view();
    if (this.status !== 'open' || !v.vault.on || !v.host.live || v.vault.problem) return;
    if (!this.prev) await this.fs.resume((done) => { this.busy = { what: 'Replacing keys', done }; this.emit(); });
    await this.fs.adoptAll();
    this.busy = null;
    this.emit();
  }

  // ------------------------------------------------------------ the book ---

  private async readBook() {
    const b = await this.ship.book();
    this.bookFp = b ? hex(this.core.fingerprint(b)) : '';
    this.book = { pins: {}, kept: {} };
    if (!b) return;
    for (const a of [this.account, this.prev?.account || 0]) {
      const j = a ? this.core.openBook(a, this.info!.id, b) : null;
      if (j) { this.book = JSON.parse(j); return; }
    }
    throw new Error('Your notes on the ship don’t open with your key; they may have been tampered with.');
  }

  private async writeBook() {
    // keys in it are sealed to us, and we may have a new key
    if (this.prev) {
      for (const [k, v] of Object.entries(this.book.kept)) {
        const g = this.core.openGrant(this.prev.account, this.ship.our, this.ship.our, unhex(v.grant));
        if (g) { this.book.kept[k] = { ...v, grant: hex(this.keep(g)) }; this.core.free(g.key); }
      }
    }
    const b = this.core.sealBook(this.account, this.info!.id, JSON.stringify(this.book));
    const fp = hex(this.core.fingerprint(b));
    if (fp === this.bookFp) return;
    await this.ship.do(['book', this.bookFp ? unhex(this.bookFp) : 0, octs(b)]);
    this.bookFp = fp;
  }

  private keep(g: Grant): Uint8Array { return this.core.sealGrant(this.info!.pk, this.ship.our, this.ship.our, g); }

  // ------------------------------------------------------------- sharing ---

  /** Someone's key, checked against their ship's signature and against what
   *  we knew before.  `accept` is for when the owner says a change is fine. */
  async card(ship: string, accept = false): Promise<Card> {
    const c = await this.ship.card(ship);
    if (c.ship !== ship || !this.core.checkCard(ship, c.life, c.pk, c.sgn, c.sig)) {
      throw new Error(`The key offered for ${ship} isn’t signed by ${ship}. Nothing was shared.`);
    }
    const pin = this.book.pins[ship];
    if (pin && pin.pk !== hex(c.pk) && !accept) throw new PinChanged(c);
    if (!pin || pin.pk !== hex(c.pk) || pin.life !== c.life) {
      this.book.pins[ship] = { pk: hex(c.pk), life: c.life, at: Date.now() };
      await this.writeBook();
      this.emit();
    }
    return c;
  }

  /** 60 digits to compare over another channel. */
  code(ship: string): string | null {
    const pin = this.book.pins[ship];
    return pin ? this.core.securityCode(this.ship.our, this.info!.pk, ship, unhex(pin.pk)) : null;
  }

  async share(path: string, v: VFile | null, ship: string, role: 'viewer' | 'editor', accept = false): Promise<void> {
    const c = await this.card(ship, accept);
    const g = await this.fs.grant(path, v);
    const f = v && !v.dir ? `${v.at.disk === '/' ? '' : v.at.disk}/${v.row.disk}` : (await this.fs.folder(path)).disk;
    await this.sendGrant(f, g, c.pk, ship, role);
    if (!g.dir) this.core.free(g.key);
  }

  private sendGrant(disk: string, g: Grant, pk: Uint8Array, ship: string, role: string) {
    return this.ship.do(['vshare', pax(disk), g.dir, ship, role, octs(this.core.sealGrant(pk, this.ship.our, ship, g))]);
  }

  /** The people things under a path are shared with need its new keys. */
  private async regrant(path: string): Promise<void> {
    const top = (await this.fs.folder(path)).disk;
    // paths changed along with the keys, so ask for the current ones
    for (const s of (await this.shares()).filter((x) => top === '/' || x.path === top || x.path.startsWith(top + '/'))) {
      const pin = this.book.pins[s.ship];
      const at = await this.fs.fromDisk(s.path).catch(() => null);
      if (!pin || !at) continue;
      const g = await this.fs.grant(at.path, at.v);
      await this.sendGrant(s.path, g, unhex(pin.pk), s.ship, s.role);
      if (!g.dir) this.core.free(g.key);
    }
  }

  /** The ship's current list; the view may lag behind a change. */
  shares: () => Promise<VShare[]> = async () => this.view().vshares;

  /** Stop sharing, and make sure what they had opens nothing new. */
  async unshare(s: VShare): Promise<void> {
    await this.ship.do(['vunshare', sidNoun(s.sid)]);
    const at = await this.fs.fromDisk(s.path).catch(() => null);
    if (at) await this.renew(at.path, at.v);
  }

  /** New keys for one thing and everything in it. */
  async renew(path: string, v: VFile | null): Promise<void> {
    const tell = this.progress('Replacing keys');
    try {
      if (v && !v.dir) {
        await this.fs.reencrypt(v);
        await this.regrant(up(path));
      } else {
        await this.fs.rotate(path, tell);
        await this.regrant(path);
      }
    } finally { this.busy = null; this.emit(); }
  }

  /** The secret part of a public link. */
  async linkKey(path: string, v: VFile | null): Promise<string> {
    const g = await this.fs.grant(path, v);
    const s = this.core.link(g);
    if (!g.dir) this.core.free(g.key);
    return s;
  }

  // ------------------------------------------------------ shared with us ---

  /** Check an offer's signature and open it. */
  async look(o: VOffer): Promise<Offer> {
    const f = await this.ship.offer(o.host, o.sid);
    const signed = f.sgn.length === 32 && this.core.checkOffer(o.host, this.ship.our, f.life, o.role === 'editor', f.grant, f.sgn, f.sig);
    const g = this.core.openGrant(this.account, o.host, this.ship.our, f.grant);
    if (!g) throw new Error('This was sealed to a key you’ve since replaced. Ask them to share it again.');
    if (g.dir !== o.dir) throw new Error('This offer doesn’t match what it’s for.');
    return { grant: g, signed };
  }

  async accept(o: VOffer): Promise<void> {
    const { grant, signed } = await this.look(o);
    if (!signed) throw new Error(`This offer isn’t signed by ${o.host}, so it wasn’t accepted.`);
    // their key is what lets an editor delete into their trash
    await this.card(o.host);
    await this.keepGrant(o, grant);
    await this.ship.do(['vaccept', o.host, sidNoun(o.sid)]);
  }

  private async keepGrant(o: VOffer, g: Grant) {
    this.book.kept[`${o.host}/${o.sid}`] = { grant: hex(this.keep(g)), from: o.grant };
    await this.writeBook();
  }

  async decline(o: VOffer): Promise<void> {
    delete this.book.kept[`${o.host}/${o.sid}`];
    await this.writeBook();
    await this.ship.do(['vdecline', o.host, sidNoun(o.sid)]);
  }

  /** The key to something we accepted, renewed if they sent a new one. */
  private async kept(o: VOffer): Promise<Grant> {
    const k = this.book.kept[`${o.host}/${o.sid}`];
    if (!k || k.from !== o.grant) {
      try {
        const { grant, signed } = await this.look(o);
        if (!signed) throw new Error(`${o.host} sent a new key that isn’t signed by their ship.`);
        await this.keepGrant(o, grant);
        return grant;
      } catch (e) { if (!k) throw e; }
    }
    const g = this.core.openGrant(this.account, this.ship.our, this.ship.our, unhex(k.grant));
    if (!g) throw new Error('The key to this no longer opens; ask them to share it again.');
    return g;
  }

  /** What a shared thing is called, once accepted. */
  async nameOf(o: VOffer): Promise<string> {
    const g = o.ok ? await this.kept(o) : (await this.look(o)).grant;
    this.core.free(g.key);
    return g.name;
  }

  /** A folder someone shared with us, as a drive of its own. */
  async sharedFs(o: VOffer): Promise<VaultFs> {
    const id = `${o.host}/${o.sid}`;
    const have = this.shared.get(id);
    if (have && have.from === o.grant) return have.fs;
    const g = await this.kept(o);
    const now = () => this.view().voffers.find((x) => x.host === o.host && x.sid === o.sid)?.path || o.path;
    const fs = new VaultFs(this.core, this.ship, o.host, () => ({ dk: g.key, old: 0, parent: 0, enc: '' }), now, () => {
      const p = this.book.pins[o.host];
      return p ? unhex(p.pk) : null;
    });
    this.shared.set(id, { fs, from: o.grant });
    return fs;
  }

  /** A single file someone shared with us. */
  async sharedFile(o: VOffer): Promise<Source & { name: string }> {
    const g = await this.kept(o);
    return { ...(await fileSource(this.ship, o.host, o.path, g)), name: g.name };
  }

  read(s: Source, from?: number, to?: number, signal?: AbortSignal) { return readSource(this.core, this.ship, s, from, to, signal); }
}

/** How to read a file from its key alone: its header says the rest. */
export async function fileSource(ship: Ship, host: string, disk: string, g: Grant): Promise<Source> {
  const url = ship.rawUrl(host, disk);
  const r = await ship.raw(url, 0, 111);
  const head = new Uint8Array(await r.arrayBuffer()).slice(0, 112);
  if (head.length < 112) throw new ShipError('The file is gone.');
  return { url, head, fk: g.key, size: g.size };
}

/** @uv text to the number it is. */
export function sidNoun(sid: string): bigint {
  const digits = '0123456789abcdefghijklmnopqrstuv';
  let v = 0n;
  for (const c of sid.replace(/^0v/, '').replace(/\./g, '')) v = v * 32n + BigInt(digits.indexOf(c));
  return v;
}
