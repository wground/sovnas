// crypto-check.ts: compute the shared SovNAS crypto vectors and run the
// TypeScript self-tests.  Prints JSON: { vectors: {name: {value, digest}},
// self: {name: ok} }.  dev/test-crypto.sh compares the vectors with the
// Hoon (dev/vectors/sovcrypt.hoon) and Python (daemon/sovnas-recover.py)
// implementations.
//
//   node --experimental-strip-types scripts/crypto-check.ts
//
// The inputs below must match the other two implementations exactly.

import * as C from '../src/crypto/sovcrypt.ts';
import { bytesToHex } from '@noble/hashes/utils.js';

const te = new TextEncoder();
const seq = (n: number, s: number) => Uint8Array.from({ length: n }, (_, i) => (i + s) & 255);

const VK = seq(32, 4);
const FK = seq(32, 5);
const NONCE = seq(16, 6);
const DIRIV = seq(16, 8);
const VID = seq(16, 9);
const RK = seq(32, 10);
const RING = seq(65, 11);
const K = seq(32, 2);
const AD = seq(16, 3);
const ks = C.volKeys(VK);
const file = (lb: number, n: number) => C.sealFile(ks.wrap, lb, NONCE, FK, seq(n, 7));
const LONG = 'a'.repeat(120) + '.txt';
const UTF8 = 'ü日本語 🎉.txt';

const vectors: Record<string, Uint8Array | string> = {
  'kdf-names': ks.name,
  'kdf-wrap': ks.wrap,
  'siv-1': C.sealSiv(K, AD, te.encode('hello, sovnas')),
  'siv-empty': C.sealSiv(K, new Uint8Array(), new Uint8Array()),
  'siv-long': C.sealSiv(K, AD, seq(300, 1)),
  head: C.sealHead(ks.wrap, 16, NONCE, FK),
  'head-gz': C.sealHead(ks.wrap, 16, NONCE, FK, true),
  'file-0': file(6, 0),
  'file-1': file(6, 1),
  'file-63': file(6, 63),
  'file-64': file(6, 64),
  'file-65': file(6, 65),
  'file-200': file(6, 200),
  'file-big': file(16, 70000),
  'name-1': C.sealName(ks.name, DIRIV, 'Quarterly Report.pdf'),
  'name-utf8': C.sealName(ks.name, DIRIV, UTF8),
  'name-long-disk': C.diskName(C.sealName(ks.name, DIRIV, LONG)).disk,
  'name-long-full': C.diskName(C.sealName(ks.name, DIRIV, LONG)).full ?? 'short!',
  vault: C.sealVault(VID, VK, [
    { kind: 1, life: 0, kek: C.recoveryKek(RK) },
    { kind: 2, life: 3, kek: C.shipKek(RING) },
  ]),
  'recovery-text': C.enRecovery(RK),
  'plain-size': [120, 65656, 65689, 119, 65657, 65688].map((s) => C.plainSize(16, s) ?? 'x').join(','),
};

const out: Record<string, { value: string; digest: string }> = {};
for (const [k, v] of Object.entries(vectors)) {
  const bytes = typeof v === 'string' ? te.encode(v) : v;
  out[k] = { value: typeof v === 'string' ? v : bytesToHex(v), digest: bytesToHex(C.h3(16, bytes)) };
}

// ------------------------------------------------------------ self-tests ---

const self: Record<string, boolean> = {};
const eq = C.equal;
const flip = (b: Uint8Array, i: number) => {
  const c = b.slice();
  c[i] ^= 1;
  return c;
};

{
  const m = te.encode('hello, sovnas');
  const box = C.sealSiv(K, AD, m);
  self['siv roundtrip'] = eq(C.openSiv(K, AD, box)!, m);
  self['siv tampered tag'] = C.openSiv(K, AD, flip(box, 0)) === null;
  self['siv tampered body'] = C.openSiv(K, AD, flip(box, box.length - 1)) === null;
  self['siv wrong ad'] = C.openSiv(K, seq(16, 4), box) === null;
  self['siv short'] = C.openSiv(K, AD, box.subarray(0, 31)) === null;
}
for (const n of [0, 1, 63, 64, 65, 200]) {
  self[`file ${n} roundtrip`] = eq(C.openFile(ks.wrap, file(6, n))!, seq(n, 7));
}
self['file big roundtrip'] = eq(C.openFile(ks.wrap, file(16, 70000))!, seq(70000, 7));
{
  const f = file(6, 200); // blocks of 96 stored bytes: 3 full + 40
  self['file truncated'] = C.openFile(ks.wrap, f.subarray(0, 376)) === null;
  self['file swapped blocks'] =
    C.openFile(ks.wrap, C.concat(f.subarray(0, 88), f.subarray(184, 280), f.subarray(88, 184), f.subarray(280))) === null;
  self['file flipped byte'] = C.openFile(ks.wrap, flip(f, 150)) === null;
  self['file appended'] = C.openFile(ks.wrap, C.concat(f, new Uint8Array(32))) === null;
  self['file wrong key'] = C.openFile(C.volKeys(seq(32, 5)).wrap, f) === null;
  self['file bad header'] = C.openFile(ks.wrap, flip(f, 5)) === null;
  self['file unknown flag'] = C.openFile(ks.wrap, flip(f, 6)) === null;
  self['head gz flag'] = C.openHead(ks.wrap, C.sealHead(ks.wrap, 16, NONCE, FK, true))?.gz === true;
}
for (const name of ['Quarterly Report.pdf', UTF8, LONG, 'x']) {
  self[`name roundtrip ${name.slice(0, 12)}`] = C.openName(ks.name, DIRIV, C.sealName(ks.name, DIRIV, name)) === name;
}
self['name wrong dir'] = C.openName(ks.name, seq(16, 9), C.sealName(ks.name, DIRIV, 'a')) === null;
self['name not base32'] = C.openName(ks.name, DIRIV, 'Hello.txt') === null;
{
  const v = vectors.vault as Uint8Array;
  self['vault recovery slot'] = eq(C.openVault(1, C.recoveryKek(RK), v)!, VK);
  self['vault ship slot'] = eq(C.openVault(2, C.shipKek(RING), v)!, VK);
  self['vault wrong kind'] = C.openVault(1, C.shipKek(RING), v) === null;
  self['vault wrong key'] = C.openVault(1, C.recoveryKek(seq(32, 11)), v) === null;
  const s = C.vaultSlots(v)!;
  self['vault slots'] = eq(s.vid, VID) && JSON.stringify(s.slots) === '[{"kind":1,"life":0},{"kind":2,"life":3}]';
}
{
  const t = C.enRecovery(RK);
  self['recovery roundtrip'] = eq(C.deRecovery(t)!, RK);
  self['recovery loose input'] = eq(C.deRecovery(' ' + t.toLowerCase().replaceAll('-', ' ') + '\n')!, RK);
  const typo = (t[0] === 'A' ? 'B' : 'A') + t.slice(1);
  self['recovery typo caught'] = C.deRecovery(typo) === null;
}
{
  let ok = true;
  for (let n = 0; n <= 40; n++) ok &&= eq(C.deB32(C.enB32(seq(n, n)))!, seq(n, n));
  self['base32 roundtrip'] = ok;
  self['base32 bad length'] = C.deB32('abc') === null;
}
{
  let ok = true;
  for (let n = 0; n <= 300; n++) ok &&= C.plainSize(6, C.storedSize(6, n)) === n;
  self['sizes roundtrip'] = ok;
}

console.log(JSON.stringify({ vectors: out, self }, null, 1));
