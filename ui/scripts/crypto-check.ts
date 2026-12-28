// A second implementation of docs/encryption.md, on the @noble libraries.
//
// It is written from the spec, not from rust/sovcrypt, and only the tests use
// it: it recomputes everything `cargo run --example vectors` prints that is
// deterministic, and opens everything that isn't.
//
//   node <bundled> vectors.json          (dev/test-crypto.sh does this)

import { readFileSync } from 'node:fs';
import { xchacha20 } from '@noble/ciphers/chacha.js';
import { argon2id } from '@noble/hashes/argon2.js';
import { blake3 } from '@noble/hashes/blake3.js';
import { ml_kem768_x25519 as xwing } from '@noble/post-quantum/hybrid.js';

type B = Uint8Array;
const te = new TextEncoder();
const td = new TextDecoder('utf-8', { fatal: true });
const utf = (s: string) => te.encode(s);
const hex = (b: B) => Buffer.from(b).toString('hex');
const unhex = (s: string): B => new Uint8Array(Buffer.from(s, 'hex'));
const cat = (...p: B[]): B => new Uint8Array(Buffer.concat(p));
const le = (n: number | bigint, bytes: number): B => {
  const b = new Uint8Array(bytes);
  let v = BigInt(n);
  for (let i = 0; i < bytes; i++) { b[i] = Number(v & 255n); v >>= 8n; }
  return b;
};
const unle = (b: B): number => b.reduceRight((n, x) => n * 256 + x, 0);
const same = (a: B, b: B) => hex(a) === hex(b);
const seq = (n: number, len = 32): B => Uint8Array.from({ length: len }, (_, i) => (i + n) & 255);

// ----------------------------------------------------------- primitives ---

const KDF = (purpose: string, k: B): B => blake3(k, { context: utf('sovnas 2026-12-28 v2 ' + purpose) });
const MAC = (k: B, m: B): B => blake3(m, { key: k });
const H = (n: number, m: B): B => blake3(m, { dkLen: n });
const XC = (k: B, nonce: B, m: B): B => xchacha20(k, nonce, m);
const pad = (k: number, m: B): B => cat(m, new Uint8Array(Math.max(1, Math.ceil(m.length / k)) * k - m.length));

const sivTag = (K: B, ad: B, m: B) => MAC(KDF('siv mac', K), cat(le(ad.length, 8), ad, m));
const seal = (K: B, ad: B, m: B): B => {
  const t = sivTag(K, ad, m);
  return cat(t, XC(KDF('siv enc', K), t.slice(0, 24), m));
};
const open = (K: B, ad: B, s: B): B => {
  const t = s.slice(0, 32);
  const m = XC(KDF('siv enc', K), t.slice(0, 24), s.slice(32));
  if (!same(t, sivTag(K, ad, m))) throw new Error('does not open');
  return m;
};
const pub = (seed: B): B => xwing.keygen(seed).publicKey;
const kemopen = (seed: B, info: string, ad: B, s: B): B => {
  const { publicKey, secretKey } = xwing.keygen(seed);
  const ct = s.slice(0, 1120);
  const ss = xwing.decapsulate(ct, secretKey);
  return open(KDF('kem ' + info, cat(ss, H(32, publicKey), H(32, ct))), ad, s.slice(1120));
};
const b32 = (b: B): string => {
  let bits = '';
  for (const x of b) bits += x.toString(2).padStart(8, '0');
  bits = bits.padEnd(Math.ceil(bits.length / 5) * 5, '0');
  return (bits.match(/.{5}/g) || []).map((c) => 'abcdefghijklmnopqrstuvwxyz234567'[parseInt(c, 2)]).join('');
};
const b64u = (b: B) => Buffer.from(b).toString('base64url');

// --------------------------------------------------------------- formats ---

const sealName = (DK: B, n: string) => b32(seal(KDF('names', DK), utf(''), pad(16, utf(n))));
const diskName = (enc: string) => (enc.length <= 200 ? enc : 'sl-' + b32(H(20, utf(enc))));
const bind = (enc: string) => H(16, utf(enc));

const padme = (L: number): number => {
  const E = Math.floor(Math.log2(L));
  const S = Math.floor(Math.log2(E)) + 1;
  const unit = 2 ** Math.max(0, E - S);
  return Math.ceil(L / unit) * unit;
};
const padded = (size: number) => (size <= 4096 ? 4096 : Math.max(4096, padme(size)));
const stored = (size: number, lb: number) => 112 + padded(size) + 32 * Math.ceil(padded(size) / 2 ** lb);

function openFile(DK: B, enc: string, f: B): B {
  const pre = f.slice(0, 24);
  if (hex(pre.slice(0, 5)) !== hex(cat(utf('SVNF'), le(2, 1)))) throw new Error('not a file');
  const m = open(KDF('file keys', DK), pre, f.slice(24, 112));
  const FK = m.slice(0, 32);
  const size = unle(m.slice(32, 40));
  if (!same(m.slice(40), bind(enc))) throw new Error('wrong name');
  const lb = pre[5];
  if (f.length !== stored(size, lb)) throw new Error('wrong length');
  const [enck, mack] = [KDF('block enc', FK), KDF('block mac', FK)];
  const n = Math.ceil(padded(size) / 2 ** lb);
  const out: B[] = [];
  for (let i = 0; i < n; i++) {
    const at = 112 + i * (2 ** lb + 32);
    const s = f.slice(at, i === n - 1 ? f.length : at + 2 ** lb + 32);
    const c = s.slice(0, -32);
    if (!same(s.slice(-32), MAC(mack, cat(le(i, 8), le(i === n - 1 ? 1 : 0, 1), c)))) throw new Error(`block ${i}`);
    out.push(XC(enck, cat(pre.slice(8), le(i, 8)), c));
  }
  const p = cat(...out);
  if (p.slice(size).some((x) => x)) throw new Error('padding is not zero');
  return p.slice(0, size);
}

function wrapDir(PK: B, DK: B, b: B, old?: B): B {
  const pre = cat(utf('SVND'), Uint8Array.of(2, old ? 1 : 0, 0, 0));
  return cat(pre, seal(KDF('folder keys', PK), pre, cat(DK, b)), old ? seal(KDF('previous', DK), pre, old) : utf(''));
}

interface Slot { kind: number; sid: B; created: number; params: B; spk: B; sealed: B; label: B }
function readRing(b: B) {
  let at = 0;
  const take = (n: number) => { at += n; if (at > b.length) throw new Error('short'); return b.slice(at - n, at); };
  if (hex(take(8)) !== hex(cat(utf('SVNK'), Uint8Array.of(2, 0, 0, 0)))) throw new Error('not a keyring');
  const id = take(16);
  const epoch = unle(take(4));
  const pk = take(1216);
  const slots: Slot[] = [];
  for (let n = take(1)[0]; n > 0; n--) {
    const kind = take(1)[0];
    const end = unle(take(2)) + at;
    const [sid, created] = [take(8), unle(take(8))];
    const params = take(unle(take(2)));
    const [spk, sealed] = [take(1216), take(1184)];
    const label = take(unle(take(2)));
    if (at !== end) throw new Error('slot length');
    slots.push({ kind, sid, created, params, spk, sealed, label });
  }
  const prev = take(unle(take(2)));
  const body = b.slice(0, at);
  const tag = take(32);
  if (at !== b.length) throw new Error('trailing bytes');
  const unlock = (kind: number, seed: B): B => {
    for (const s of slots.filter((x) => x.kind === kind)) {
      const ad = cat(utf('SVNK'), id, le(s.kind, 1), s.sid, s.params);
      const AK = kemopen(seed, 'slot', ad, s.sealed);
      if (!same(pub(seed), s.spk)) throw new Error('slot key');
      if (!same(pub(KDF('kem', AK)), pk)) throw new Error('keyring key');
      if (!same(tag, MAC(KDF('keyring mac', AK), body))) throw new Error('keyring mac');
      return AK;
    }
    throw new Error('no such slot');
  };
  const label = (AK: B, s: Slot) => td.decode(open(KDF('labels', AK), s.sid, s.label)).replace(/\0+$/, '');
  return { id, epoch, pk, slots, prev, unlock, label };
}
const passphraseSeed = (text: string, p: B): B => KDF('passphrase', argon2id(utf(text.normalize('NFKC')), p.slice(9), {
  m: unle(p.slice(0, 4)), t: unle(p.slice(4, 8)), p: p[8], dkLen: 32,
}));

// ---------------------------------------------------------------- checks ---

const v: Record<string, string> = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const got = (k: string) => { if (!(k in v)) throw new Error(`no vector ${k}`); used.add(k); return unhex(v[k]); };
const used = new Set<string>();
let bad = 0;
const check = (name: string, f: () => boolean) => {
  let ok = false;
  let why = '';
  try { ok = f(); } catch (e: any) { why = ` (${e.message})`; }
  if (!ok) { bad++; console.log(`MISMATCH ${name}${why}`); }
};
const eq = (k: string, b: B | string) => check(k, () => same(got(k), typeof b === 'string' ? utf(b) : b));

eq('kdf', KDF('names', seq(1)));
eq('mac', MAC(seq(1), utf('abc')));
eq('h16', H(16, utf('abc')));
eq('seal', seal(seq(1), utf('ad'), utf('hello, sovnas')));
eq('seal-empty', seal(seq(1), utf(''), utf('')));
eq('b32', b32(seq(3)));
eq('kem-pk', pub(seq(5)));
check('kemseal', () => td.decode(kemopen(seq(5), 'slot', utf('ad'), got('kemseal'))) === 'a message');
['Quarterly Report.pdf', 'ü日本語 🎉.txt', 'a'.repeat(120) + '.txt'].forEach((n, i) => {
  const e = sealName(seq(1), n);
  eq(`name-${i}`, e);
  eq(`disk-${i}`, diskName(e));
  eq(`bind-${i}`, bind(e));
});
for (const s of [0, 1, 4096, 4097, 5000, 65536, 1000000, 123456789, 10000000001]) eq(`stored-${s}`, String(stored(s, 16)));
for (const [lb, size] of [[16, 0], [12, 5000], [16, 70000]]) {
  check(`file-${lb}-${size}`, () => same(openFile(seq(1), 'x', got(`file-${lb}-${size}`)), seq(0, size)));
}
eq('dir', wrapDir(seq(1), seq(2), bind('/')));
eq('dir-prev', wrapDir(seq(1), seq(2), bind('/'), seq(9)));
check('dir-sealed', () => {
  const r = got('dir-sealed');
  const m = kemopen(seq(5), 'arrival', r.slice(0, 8), r.slice(8));
  return m.length % 256 === 0 && same(m.slice(0, 32), seq(6)) && unle(m.slice(32, 40)) === 1700000000000
    && td.decode(m.slice(42, 42 + unle(m.slice(40, 42)))) === '/Docs/old.txt';
});
check('ring', () => {
  const r = readRing(got('ring'));
  const ways = [
    r.unlock(1, KDF('recovery', seq(41))),
    r.unlock(2, passphraseSeed('correct horse', r.slots[1].params)),
    r.unlock(3, KDF('device', seq(42))),
  ];
  return ways.every((ak) => same(ak, seq(40))) && r.epoch === 1 && r.prev.length === 0
    && r.label(seq(40), r.slots[2]) === 'Firefox on a laptop';
});
eq('recovery-text', (b32(cat(seq(41), H(2, seq(41)))).toUpperCase().match(/.{1,5}/g) || []).join('-'));
check('book', () => {
  const id = readRing(got('ring')).id;
  const b = got('book');
  return td.decode(open(KDF('book', seq(40)), cat(utf('SVNB'), id), b.slice(8))).replace(/\0+$/, '') === '{"rev":1}' && b.length === 8 + 32 + 1024;
});
check('grant', () => {
  const m = kemopen(seq(5), 'grant', utf('~zod\n~nec'), got('grant'));
  return m[0] === 0 && same(m.slice(1, 33), seq(8)) && unle(m.slice(33, 41)) === 1234
    && td.decode(m.slice(43, 43 + unle(m.slice(41, 43)))) === 'a b.txt';
});
eq('link', '2.' + b64u(cat(le(0, 1), seq(8), le(1234, 8), utf('a b.txt'))));
eq('card-text', cat(utf('sovnas card v2\n~zod\n'), le(3, 4), pub(seq(5))));
eq('offer-text', cat(utf('sovnas offer v2\n~zod\n~nec\n'), le(3, 4), le(1, 1), H(32, got('grant'))));
eq('accept-text', cat(utf('sovnas accept v2\n~nec\n~zod\n'), le(3, 4), H(32, got('grant'))));
{
  const d = H(60, cat(utf('sovnas code v2'), utf('~nec'), le(0, 1), pub(seq(6)), utf('~zod'), le(0, 1), pub(seq(5))));
  const groups = Array.from({ length: 12 }, (_, i) => String(d.slice(i * 5, i * 5 + 5).reduce((n, x) => n * 256 + x, 0) % 100000).padStart(5, '0'));
  eq('code', groups.join(' '));
}
eq('lan', hex(MAC(KDF('lan', utf('tok')), utf('GET\n/~zod/raw\np=%2Fa\n1700000000'))));

for (const k of Object.keys(v)) if (!used.has(k)) { bad++; console.log(`UNCHECKED ${k}`); }
console.log(bad ? `${bad} problems` : `ok: ${used.size} vectors agree between rust/sovcrypt and the noble implementation`);
process.exit(bad ? 1 : 0);
