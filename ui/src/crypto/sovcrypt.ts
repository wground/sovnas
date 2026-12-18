// SovNAS encryption formats, v1.
//
// Normative spec: docs/encryption.md, "Formats, v1".  This mirrors
// desk/lib/sovcrypt.hoon arm for arm, and desk/daemon/sovnas-recover.py
// implements the same formats; dev/test-crypto.sh checks all three
// against each other.  Data uses only XChaCha20 and BLAKE3.

import { blake3 } from '@noble/hashes/blake3.js';
import { xchacha20 } from '@noble/ciphers/chacha.js';

export const HEAD_LEN = 88;
export const TAG_LEN = 32;
export const SLOT_LEN = 69;
export const LONG_AT = 200;

const te = new TextEncoder();
const td = new TextDecoder('utf-8', { fatal: true });

// ---------------------------------------------------------------- bytes ---

export function concat(...parts: Uint8Array[]): Uint8Array {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

export function le64(n: number): Uint8Array {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, BigInt(n), true);
  return b;
}

export function le32(n: number): Uint8Array {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n, true);
  return b;
}

const readLe32 = (b: Uint8Array, at: number) => new DataView(b.buffer, b.byteOffset).getUint32(at, true);

// constant-time comparison
export function equal(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i];
  return d === 0;
}

const ascii = (s: string) => te.encode(s);

// ----------------------------------------------------------- primitives ---

export const kdf = (purpose: string, keymat: Uint8Array): Uint8Array =>
  blake3(keymat, { context: te.encode('sovnas 2026-11-28 ' + purpose) });

export const mac = (key: Uint8Array, msg: Uint8Array): Uint8Array => blake3(msg, { key });

export const h3 = (n: number, msg: Uint8Array): Uint8Array => blake3(msg, { dkLen: n });

export const xc = (key: Uint8Array, nonce: Uint8Array, msg: Uint8Array): Uint8Array => xchacha20(key, nonce, msg);

// ------------------------------------------------------------------ siv ---

export function sivKeys(k: Uint8Array) {
  return { km: kdf('siv mac', k), ke: kdf('siv enc', k) };
}

const sivTag = (km: Uint8Array, ad: Uint8Array, m: Uint8Array) => mac(km, concat(le64(ad.length), ad, m));

export function sealSiv(k: Uint8Array, ad: Uint8Array, m: Uint8Array): Uint8Array {
  const { km, ke } = sivKeys(k);
  const t = sivTag(km, ad, m);
  return concat(t, xc(ke, t.subarray(0, 24), m));
}

export function openSiv(k: Uint8Array, ad: Uint8Array, box: Uint8Array): Uint8Array | null {
  if (box.length < 32) return null;
  const t = box.subarray(0, 32);
  const { km, ke } = sivKeys(k);
  const m = xc(ke, t.subarray(0, 24), box.subarray(32));
  return equal(t, sivTag(km, ad, m)) ? m : null;
}

// ----------------------------------------------------------------- keys ---

export const volKeys = (vk: Uint8Array) => ({ name: kdf('names', vk), wrap: kdf('file keys', vk) });
export const fileKeys = (fk: Uint8Array) => ({ enc: kdf('block enc', fk), mac: kdf('block mac', fk) });
export const recoveryKek = (rk: Uint8Array) => kdf('recovery', rk);
export const shipKek = (ring: Uint8Array) => kdf('ship key', ring);
export type FileKeys = ReturnType<typeof fileKeys>;

// ---------------------------------------------------------------- files ---

export const nblocks = (lb: number, len: number) => (len === 0 ? 1 : Math.ceil(len / 2 ** lb));
export const storedSize = (lb: number, len: number) => HEAD_LEN + len + TAG_LEN * nblocks(lb, len);
export const blockAt = (lb: number, i: number) => HEAD_LEN + i * (2 ** lb + TAG_LEN);
export const goodLb = (lb: number) => lb >= 6 && lb <= 24;

// plaintext size of a stored file, or null if the size is impossible
export function plainSize(lb: number, stored: number): number | null {
  if (stored < HEAD_LEN + TAG_LEN) return null;
  const body = stored - HEAD_LEN;
  const step = 2 ** lb + TAG_LEN;
  const rem = body % step;
  const full = Math.floor(body / step);
  const len = rem === 0 ? full * 2 ** lb : rem < TAG_LEN ? 0 : full * 2 ** lb + rem - TAG_LEN;
  return storedSize(lb, len) === stored ? len : null;
}

// gz: the plaintext is a gzip stream of the real file, for readers to gunzip
export function sealHead(wrap: Uint8Array, lb: number, nonce: Uint8Array, fk: Uint8Array, gz = false): Uint8Array {
  if (!goodLb(lb) || nonce.length !== 16 || fk.length !== 32) throw new Error('sealHead: bad arguments');
  const pre = concat(ascii('SVNF'), Uint8Array.of(1, lb, gz ? 1 : 0, 0), nonce);
  return concat(pre, sealSiv(wrap, pre, fk));
}

export function openHead(
  wrap: Uint8Array,
  box: Uint8Array,
): { lb: number; gz: boolean; nonce: Uint8Array; fk: Uint8Array } | null {
  if (box.length < HEAD_LEN) return null;
  const pre = box.subarray(0, 24);
  if (!equal(pre.subarray(0, 4), ascii('SVNF')) || pre[4] !== 1) return null;
  const lb = pre[5];
  if (!goodLb(lb) || pre[6] > 1 || pre[7] !== 0) return null;
  const fk = openSiv(wrap, pre, box.subarray(24, HEAD_LEN));
  if (!fk || fk.length !== 32) return null;
  return { lb, gz: pre[6] === 1, nonce: pre.slice(8, 24), fk };
}

export const blockNonce = (nonce: Uint8Array, i: number) => concat(nonce, le64(i));

const blockTag = (km: Uint8Array, i: number, last: boolean, ct: Uint8Array) =>
  mac(km, concat(le64(i), Uint8Array.of(last ? 1 : 0), ct));

export function sealBlock(ks: FileKeys, nonce: Uint8Array, i: number, last: boolean, pt: Uint8Array): Uint8Array {
  const ct = xc(ks.enc, blockNonce(nonce, i), pt);
  return concat(ct, blockTag(ks.mac, i, last, ct));
}

export function openBlock(ks: FileKeys, nonce: Uint8Array, i: number, last: boolean, box: Uint8Array): Uint8Array | null {
  if (box.length < TAG_LEN) return null;
  const ct = box.subarray(0, box.length - TAG_LEN);
  if (!equal(box.subarray(box.length - TAG_LEN), blockTag(ks.mac, i, last, ct))) return null;
  return xc(ks.enc, blockNonce(nonce, i), ct);
}

// a whole file in memory (small files and tests; big ones go block by block)
export function sealFile(wrap: Uint8Array, lb: number, nonce: Uint8Array, fk: Uint8Array, pt: Uint8Array): Uint8Array {
  const ks = fileKeys(fk);
  const bs = 2 ** lb;
  const n = nblocks(lb, pt.length);
  const parts = [sealHead(wrap, lb, nonce, fk)];
  for (let i = 0; i < n; i++) parts.push(sealBlock(ks, nonce, i, i + 1 === n, pt.subarray(i * bs, (i + 1) * bs)));
  return concat(...parts);
}

export function openFile(wrap: Uint8Array, box: Uint8Array): Uint8Array | null {
  const h = openHead(wrap, box);
  if (!h) return null;
  const len = plainSize(h.lb, box.length);
  if (len === null) return null;
  const ks = fileKeys(h.fk);
  const n = nblocks(h.lb, len);
  const parts: Uint8Array[] = [];
  for (let i = 0; i < n; i++) {
    const at = blockAt(h.lb, i);
    const last = i + 1 === n;
    const pt = openBlock(ks, h.nonce, i, last, box.subarray(at, last ? box.length : at + 2 ** h.lb + TAG_LEN));
    if (!pt) return null;
    parts.push(pt);
  }
  return concat(...parts);
}

// ---------------------------------------------------------------- names ---

const B32 = 'abcdefghijklmnopqrstuvwxyz234567';

// rfc 4648 base32, lowercase, no padding
export function enB32(b: Uint8Array): string {
  let out = '';
  let acc = 0;
  let bits = 0;
  for (const x of b) {
    acc = (acc << 8) | x;
    bits += 8;
    while (bits >= 5) {
      out += B32[(acc >>> (bits - 5)) & 31];
      bits -= 5;
    }
    acc &= (1 << bits) - 1;
  }
  if (bits > 0) out += B32[(acc << (5 - bits)) & 31];
  return out;
}

export function deB32(s: string): Uint8Array | null {
  const len = Math.floor((5 * s.length) / 8);
  if (5 * s.length - 8 * len >= 5) return null;
  const out = new Uint8Array(len);
  let acc = 0;
  let bits = 0;
  let at = 0;
  for (const c of s) {
    const d = B32.indexOf(c);
    if (d < 0) return null;
    acc = (acc << 5) | d;
    bits += 5;
    if (bits >= 8) {
      out[at++] = (acc >>> (bits - 8)) & 255;
      bits -= 8;
    }
    acc &= (1 << bits) - 1;
  }
  return acc === 0 ? out : null; // leftover pad bits must be zero
}

export const sealName = (kn: Uint8Array, diriv: Uint8Array, name: string) => enB32(sealSiv(kn, diriv, te.encode(name)));

export function openName(kn: Uint8Array, diriv: Uint8Array, enc: string): string | null {
  const b = deB32(enc);
  if (!b) return null;
  const m = openSiv(kn, diriv, b);
  if (!m || (m.length > 0 && m[m.length - 1] === 0)) return null;
  try {
    return td.decode(m);
  } catch {
    return null;
  }
}

// short names as they are; long ones become sl-<hash>, with the full
// encoded name in sl-<hash>.name
export function diskName(enc: string): { disk: string; full?: string } {
  if (enc.length <= LONG_AT) return { disk: enc };
  return { disk: 'sl-' + enB32(h3(20, ascii(enc))), full: enc };
}

// ---------------------------------------------------------------- vault ---

const vaultPre = (vid: Uint8Array) => concat(ascii('SVNV'), Uint8Array.of(1, 0, 0, 0), vid);

export interface Slot {
  kind: number; // 1 = recovery key (life 0), 2 = ship key
  life: number;
  kek: Uint8Array;
}

export function sealVault(vid: Uint8Array, vk: Uint8Array, slots: Slot[]): Uint8Array {
  if (vid.length !== 16 || vk.length !== 32 || slots.length > 255) throw new Error('sealVault: bad arguments');
  const pre = vaultPre(vid);
  const parts = [pre, Uint8Array.of(slots.length)];
  for (const s of slots) {
    const sp = concat(Uint8Array.of(s.kind), le32(s.life));
    parts.push(sp, sealSiv(s.kek, concat(pre, sp), vk));
  }
  return concat(...parts);
}

export function vaultSlots(box: Uint8Array): { vid: Uint8Array; slots: { kind: number; life: number }[] } | null {
  if (box.length < 25 || !equal(box.subarray(0, 4), ascii('SVNV')) || box[4] !== 1) return null;
  const n = box[24];
  if (box.length !== 25 + n * SLOT_LEN) return null;
  const slots = [];
  for (let j = 0; j < n; j++) {
    const at = 25 + j * SLOT_LEN;
    slots.push({ kind: box[at], life: readLe32(box, at + 1) });
  }
  return { vid: box.slice(8, 24), slots };
}

export function openVault(kind: number, kek: Uint8Array, box: Uint8Array): Uint8Array | null {
  const vs = vaultSlots(box);
  if (!vs) return null;
  const pre = vaultPre(vs.vid);
  for (let i = 0; i < vs.slots.length; i++) {
    const at = 25 + i * SLOT_LEN;
    if (box[at] !== kind) continue;
    const vk = openSiv(kek, concat(pre, box.subarray(at, at + 5)), box.subarray(at + 5, at + SLOT_LEN));
    if (vk && vk.length === 32) return vk;
  }
  return null;
}

// --------------------------------------------------------- recovery key ---

// RK and two check bytes, uppercase base32 in groups of five
export function enRecovery(rk: Uint8Array): string {
  const t = enB32(concat(rk, h3(2, rk))).toUpperCase();
  return t.match(/.{1,5}/g)!.join('-');
}

// case, spaces and dashes don't matter
export function deRecovery(txt: string): Uint8Array | null {
  const b = deB32(txt.replace(/[-\s]/g, '').toLowerCase());
  if (!b || b.length !== 34) return null;
  const rk = b.slice(0, 32);
  return equal(b.subarray(32), h3(2, rk)) ? rk : null;
}
