// The encryption library (rust/sovcrypt, compiled to WebAssembly).
//
// Keys live in the module's own memory.  What we hold here is handles:
// numbers that stand for them, useless anywhere else.  `lock()` wipes them
// all.  rust/sovwasm/src/lib.rs is the other half of this file.

import type { Handle } from './types';

type Arg = number | bigint | string | Uint8Array;

const te = new TextEncoder();
const td = new TextDecoder();

/** Something didn't open: the wrong key, or it was tampered with. */
export class CryptoError extends Error {}

interface Exports {
  memory: WebAssembly.Memory;
  alloc(n: number): number;
  dealloc(p: number, n: number): void;
  call(op: number, p: number, n: number): number;
}

class Fields {
  at = 0;
  constructor(private b: Uint8Array) {}
  bytes(): Uint8Array {
    const n = new DataView(this.b.buffer, this.b.byteOffset + this.at).getUint32(0, true);
    const v = this.b.slice(this.at + 4, this.at + 4 + n);
    this.at += 4 + n;
    return v;
  }
  num(): number {
    const b = this.bytes();
    return Number(new DataView(b.buffer, b.byteOffset).getBigUint64(0, true));
  }
  str(): string { return td.decode(this.bytes()); }
  bool(): boolean { return this.num() === 1; }
}

export class Core {
  private constructor(private x: Exports) {}

  static async load(bytes: BufferSource | WebAssembly.Module): Promise<Core> {
    let mem: WebAssembly.Memory;
    const env = {
      random: (p: number, n: number) => {
        // at most 64 KB at a time
        for (let i = 0; i < n; i += 65536) crypto.getRandomValues(new Uint8Array(mem.buffer, p + i, Math.min(65536, n - i)));
      },
    };
    const m = bytes instanceof WebAssembly.Module ? bytes : await WebAssembly.compile(bytes);
    const i = await WebAssembly.instantiate(m, { env });
    const x = i.exports as unknown as Exports;
    mem = x.memory;
    return new Core(x);
  }

  private call(op: number, ...args: Arg[]): Fields {
    const fs = args.map((a) => {
      if (typeof a === 'string') return te.encode(a);
      if (typeof a === 'object') return a;
      const b = new Uint8Array(8);
      new DataView(b.buffer).setBigUint64(0, BigInt(a), true);
      return b;
    });
    const n = fs.reduce((s, f) => s + 4 + f.length, 0);
    const p = this.x.alloc(n);
    const m = new Uint8Array(this.x.memory.buffer, p, n);
    const v = new DataView(this.x.memory.buffer, p, n);
    let at = 0;
    for (const f of fs) {
      v.setUint32(at, f.length, true);
      m.set(f, at + 4);
      at += 4 + f.length;
    }
    const r = this.x.call(op, p, n);
    if (!r) throw new CryptoError('does not open');
    const len = new DataView(this.x.memory.buffer).getUint32(r, true);
    const out = new Uint8Array(this.x.memory.buffer, r + 4, len - 4).slice();
    this.x.dealloc(r, len);
    return new Fields(out);
  }

  /** null instead of an exception, for "does this open?" */
  private try<T>(f: () => T): T | null {
    try { return f(); } catch (e) { if (e instanceof CryptoError) return null; throw e; }
  }

  free(...hs: Handle[]) { for (const h of hs) if (h) this.try(() => this.call(0, h)); }
  lock() { this.call(1); }

  // -- accounts and keyrings --

  newAccount(): Handle { return this.call(10).num(); }
  account(a: Handle): { pk: Uint8Array; volume: Handle } {
    const f = this.call(11, a);
    return { pk: f.bytes(), volume: f.num() };
  }
  newRing(a: Handle): Handle { return this.call(12, a).num(); }
  addSlot(ring: Handle, a: Handle, kind: number, seed: Uint8Array, params: Uint8Array, label: string): Uint8Array {
    return this.call(13, ring, a, kind, seed, params, label, Date.now()).bytes();
  }
  encodeRing(ring: Handle, a: Handle): Uint8Array { return this.call(14, ring, a).bytes(); }
  ringInfo(b: Uint8Array): RingInfo | null {
    return this.try(() => {
      const f = this.call(15, b);
      const [id, epoch, pk, replacing, n] = [f.bytes(), f.num(), f.bytes(), f.bool(), f.num()];
      const slots = Array.from({ length: n }, () => ({ kind: f.num(), sid: f.bytes(), created: f.num(), params: f.bytes(), label: '' }));
      return { id, epoch, pk, replacing, slots };
    });
  }
  unlock(b: Uint8Array, kind: number, seed: Uint8Array): { ring: Handle; account: Handle; sid: Uint8Array } | null {
    return this.try(() => {
      const f = this.call(16, b, kind, seed);
      return { ring: f.num(), account: f.num(), sid: f.bytes() };
    });
  }
  labels(ring: Handle, a: Handle, n: number): string[] {
    const f = this.call(17, ring, a);
    return Array.from({ length: n }, () => f.str());
  }
  replaceKeys(ring: Handle, a: Handle, keep: Uint8Array[]): { ring: Handle; account: Handle } {
    const f = this.call(18, ring, a, ...keep);
    return { ring: f.num(), account: f.num() };
  }
  previousAccount(ring: Handle, a: Handle): Handle | null { return this.try(() => this.call(19, ring, a).num()); }
  finishReplacing(ring: Handle) { this.call(20, ring); }
  newRecovery(): { text: string; seed: Uint8Array } {
    const f = this.call(21);
    return { text: f.str(), seed: f.bytes() };
  }
  recoverySeed(text: string): Uint8Array | null { return this.try(() => this.call(22, text).bytes()); }
  newStretch(kib: number): Uint8Array { return this.call(23, kib).bytes(); }
  /** Slow, and grows this instance's memory for good: use a throwaway one. */
  stretch(params: Uint8Array, passphrase: string): Uint8Array | null {
    return this.try(() => this.call(24, params, passphrase.normalize('NFKC')).bytes());
  }
  deviceSeed(secret: Uint8Array): Uint8Array { return this.call(25, secret).bytes(); }
  sealBook(a: Handle, id: Uint8Array, json: string): Uint8Array { return this.call(26, a, id, json).bytes(); }
  openBook(a: Handle, id: Uint8Array, b: Uint8Array): string | null { return this.try(() => this.call(27, a, id, b).str()); }

  // -- keys --

  newKey(): Handle { return this.call(30).num(); }
  /** Only for handing one file's key to our own service worker. */
  keyOut(k: Handle): Uint8Array { return this.call(31, k).bytes(); }
  keyIn(b: Uint8Array): Handle { return this.call(32, b).num(); }
  sameKey(a: Handle, b: Handle): boolean { return this.call(33, a, b).bool(); }

  // -- names --

  sealName(dk: Handle, name: string): { enc: string; disk: string; full: string } | null {
    return this.try(() => {
      const f = this.call(40, dk, name);
      const [enc, disk] = [f.str(), f.str()];
      return { enc, disk, full: disk === enc ? '' : enc };
    });
  }
  openName(dk: Handle, enc: string): string | null { return this.try(() => this.call(41, dk, enc).str()); }
  arrivalName(): string { return this.call(42).str(); }

  // -- folders --

  wrapDir(parent: Handle, dk: Handle, enc: string, old: Handle = 0): Uint8Array { return this.call(50, parent, dk, enc, old).bytes(); }
  openDir(parent: Handle, rec: Uint8Array, enc: string): { dk: Handle; bound: boolean; old: Handle } | null {
    return this.try(() => {
      const f = this.call(51, parent, rec, enc);
      return { dk: f.num(), bound: f.bool(), old: f.num() };
    });
  }
  sealArrival(pk: Uint8Array, dk: Handle, origin: string): Uint8Array { return this.call(52, pk, dk, Date.now(), origin).bytes(); }
  openArrival(a: Handle, rec: Uint8Array): { dk: Handle; time: number; origin: string } | null {
    return this.try(() => {
      const f = this.call(53, a, rec);
      return { dk: f.num(), time: f.num(), origin: f.str() };
    });
  }

  // -- files --

  newHead(dk: Handle, enc: string, size: number): { head: Uint8Array; fk: Handle } {
    const f = this.call(60, dk, enc, size);
    return { head: f.bytes(), fk: f.num() };
  }
  openHead(dk: Handle, head: Uint8Array, enc: string): { fk: Handle; size: number; bound: boolean } | null {
    return this.try(() => {
      const f = this.call(61, dk, head, enc);
      return { fk: f.num(), size: f.num(), bound: f.bool() };
    });
  }
  /** The header a file needs under another name or in another folder. */
  rehead(old: Uint8Array, dk: Handle, enc: string, fk: Handle, size: number): Uint8Array {
    return this.call(62, old, dk, enc, fk, size).bytes();
  }
  newSealer(head: Uint8Array, fk: Handle, size: number): Handle { return this.call(63, head, fk, size).num(); }
  push(sealer: Handle, data: Uint8Array): Uint8Array { return this.call(64, sealer, data).bytes(); }
  finish(sealer: Handle, max: number): { data: Uint8Array; done: boolean } {
    const f = this.call(65, sealer, max);
    return { data: f.bytes(), done: f.bool() };
  }
  openBlocks(head: Uint8Array, fk: Handle, size: number, first: number, stored: Uint8Array): Uint8Array {
    return this.call(66, head, fk, size, first, stored).bytes();
  }
  shape(lb: number, size: number): { stored: number; blocks: number } {
    const f = this.call(67, lb, size);
    return { stored: f.num(), blocks: f.num() };
  }

  // -- sharing --

  sealGrant(pk: Uint8Array, host: string, guest: string, g: Grant): Uint8Array {
    return this.call(70, pk, host, guest, g.dir ? 1 : 0, g.key, g.size, g.name).bytes();
  }
  openGrant(a: Handle, host: string, guest: string, b: Uint8Array): Grant | null {
    return this.try(() => grant(this.call(71, a, host, guest, b)));
  }
  link(g: Grant): string { return this.call(72, g.dir ? 1 : 0, g.key, g.size, g.name).str(); }
  openLink(s: string): Grant | null { return this.try(() => grant(this.call(73, s))); }
  checkCard(ship: string, life: number, pk: Uint8Array, sgn: Uint8Array, sig: Uint8Array): boolean {
    return this.call(74, ship, life, pk, sgn, sig).bool();
  }
  checkOffer(host: string, guest: string, life: number, editor: boolean, g: Uint8Array, sgn: Uint8Array, sig: Uint8Array): boolean {
    return this.call(75, host, guest, life, editor ? 1 : 0, g, sgn, sig).bool();
  }
  securityCode(a: string, apk: Uint8Array, b: string, bpk: Uint8Array): string { return this.call(76, a, apk, b, bpk).str(); }

  // -- odds and ends --

  fingerprint(b: Uint8Array): Uint8Array { return this.call(80, b).bytes(); }
  signLan(token: string, method: string, path: string, query: string, expiry: number): string {
    return this.call(81, token, method, path, query, expiry).str();
  }
}

export interface RingInfo {
  id: Uint8Array;
  epoch: number;
  pk: Uint8Array;
  replacing: boolean;
  slots: { kind: number; sid: Uint8Array; created: number; params: Uint8Array; label: string }[];
}

export interface Grant {
  dir: boolean;
  key: Handle;
  size: number;
  name: string;
}

const grant = (f: Fields): Grant => ({ dir: f.bool(), key: f.num(), size: f.num(), name: f.str() });
