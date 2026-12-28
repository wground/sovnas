// The encrypted host disk, end to end: the browser's own client code against
// real (fake) ships and a real sovnasd.  dev/test-vault.sh runs it.
//
//   node vault-test.mjs <dev folder> <storage folder> <wasm> <sovnas program> [guest ship]

import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { Core } from '../src/crypto/core';
import { DeviceStore, PinChanged, Session, sidNoun, View } from '../src/crypto/session';
import { hex, Ship } from '../src/crypto/ship';
import { VaultFs, VFile } from '../src/crypto/vault';

const [dev, root, wasmPath, sovnas, guest] = process.argv.slice(2);
const wasm = readFileSync(wasmPath);
const PORTS: Record<string, number> = { zod: 8081, nec: 8082, bud: 8083, wes: 8084 };
let failed = 0;
const ok = (name: string, yes: boolean, more = '') => { if (!yes) failed++; console.log(`${yes ? 'PASS' : 'FAIL'} ${name}${yes || !more ? '' : ': ' + more}`); };
const section = (s: string) => console.log(`== ${s}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ctl = (ship: string, ...a: string[]) => execFileSync('python3', [join(dev, 'shipctl.py'), join(dev, 'ships', ship), ...a], { encoding: 'utf8' }).trim();
const fails = async (p: Promise<unknown>, why?: RegExp): Promise<boolean> => {
  try { await p; return false; } catch (e: any) { if (why && !why.test(e.message)) console.log('   (failed with: ' + e.message + ')'); return !why || why.test(e.message); }
};

interface Client { name: string; core: Core; ship: Ship; s: Session; state: any; refresh(): Promise<any>; sent: { n: number; stop: number; log: string[] } }

const memory = () => { const m = new Map<string, Uint8Array>(); return { get: async (i: string) => m.get(i)?.slice() || null, set: async (i: string, v: Uint8Array | null) => { if (v) m.set(i, v.slice()); else m.delete(i); } } as DeviceStore; };

async function client(name: string, devices = memory()): Promise<Client> {
  const base = `http://localhost:${PORTS[name]}`;
  const code = ctl(name, 'code').replace(/'/g, '');
  const login = await fetch(`${base}/~/login`, { method: 'POST', body: `password=${code}`, headers: { 'content-type': 'application/x-www-form-urlencoded' }, redirect: 'manual' });
  const cookie = login.headers.get('set-cookie')!.split(';')[0];
  const sent = { n: 0, stop: Infinity, log: [] as string[] };
  const f: typeof fetch = async (u: any, i: any = {}) => {
    if (String(u).includes('/api/do')) {
      // notes go out in the background and change nothing
      if (jamTag(i.body) !== 'vop.note') { if (++sent.n > sent.stop) throw new Error('the browser was closed'); sent.log.push(jamTag(i.body)); }
    }
    return fetch(u, { ...i, headers: { ...(i.headers || {}), cookie } });
  };
  const core = await Core.load(wasm);
  const ship = new Ship('~' + name, core, base, f);
  const c: Client = {
    name, core, ship, sent, state: null, s: null as any,
    refresh: async () => (c.state = await (await f(`${base}/apps/sovnas/api/state`)).json()),
  };
  const stretch = async (p: Uint8Array, t: string) => (await Core.load(wasm)).stretch(p, t);
  c.s = new Session(core, ship, stretch, devices, () => c.state as View);
  c.s.kib = 19 * 1024;                                  // quick; the real cost is tested once
  c.s.shares = async () => (await c.refresh()).vshares;
  await c.refresh();
  await c.s.load();
  return c;
}

/** The tag of a jammed command: [%tag …], and what a %vop does. */
function jamTag(b: Uint8Array): string {
  let v = 0n;
  for (let i = Math.min(b.length, 400) - 1; i >= 0; i--) v = (v << 8n) | BigInt(b[i]);
  const bit = (at: number) => (v >> BigInt(at)) & 1n;
  const atom = (at: number): [string, number] => {
    let c = 0; while (!bit(at + 1 + c)) c++;
    if (!c) return ['', at + 2];
    let n = 1 << (c - 1); for (let i = 0; i < c - 1; i++) n |= Number(bit(at + 2 + c + i)) << i;
    const from = at + 1 + c + c;
    let x = (v >> BigInt(from)) & ((1n << BigInt(n)) - 1n), s = '';
    for (; x > 0n; x >>= 8n) s += String.fromCharCode(Number(x & 255n));
    return [s, from + n];
  };
  const [tag, end] = atom(2);
  if (tag !== 'vop') return tag;
  const [, e2] = atom(end + 2);
  return 'vop.' + atom(e2 + 2)[0];
}

async function until(c: Client, f: (s: any) => boolean, secs = 30): Promise<boolean> {
  for (let i = 0; i < secs * 5; i++) { if (f(await c.refresh())) return true; await sleep(200); }
  return false;
}

/** Everything in a tree, decrypted: path -> contents ('/' at the end for folders). */
async function tree(fs: VaultFs, path = '/'): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const l = await fs.list(path);
  for (const v of l.files) {
    const p = (path === '/' ? '' : path) + '/' + v.name;
    if (v.warn) { out.set(p, 'WARN ' + v.warn); continue; }
    if (v.dir) { out.set(p + '/', ''); for (const [k, x] of await tree(fs, p)) out.set(k, x); } else out.set(p, digest(await fs.bytes(v)));
  }
  return out;
}
const digest = (b: Uint8Array) => execDigest(b);
import { createHash } from 'node:crypto';
function execDigest(b: Uint8Array) { return createHash('sha256').update(b).digest('hex'); }
function plainTree(dir: string, pre = ''): Map<string, string> {
  const out = new Map<string, string>();
  for (const n of readdirSync(dir)) {
    if (n.startsWith('.sovnas')) continue;
    if (statSync(join(dir, n)).isDirectory()) { out.set(`${pre}/${n}/`, ''); for (const [k, v] of plainTree(join(dir, n), `${pre}/${n}`)) out.set(k, v); } else out.set(`${pre}/${n}`, digest(readFileSync(join(dir, n))));
  }
  return out;
}
const sameTree = (a: Map<string, string>, b: Map<string, string>) => {
  const s = (m: Map<string, string>) => JSON.stringify([...m].sort());
  return s(a) === s(b);
};
/** What `sovnas recover` makes of the folder as it is now. */
function recover(secret: string, ...more: string[]): { files: Map<string, string>; trash: string[]; out: string } {
  const [out, key] = [root + '-recovered', root + '-key'];
  rmSync(out, { recursive: true, force: true });
  writeFileSync(key, secret + '\n');
  let text = '';
  try { text = execFileSync(sovnas, ['recover', root, out, '--key-file', key, ...more], { encoding: 'utf8', stdio: 'pipe' }); } catch (e: any) { text = e.stdout + e.stderr; }
  const bin = existsSync(join(out, 'Trash')) ? readdirSync(join(out, 'Trash')) : [];
  rmSync(join(out, 'Trash'), { recursive: true, force: true });
  const files = existsSync(out) ? plainTree(out) : new Map();
  rmSync(out, { recursive: true, force: true });
  rmSync(key);
  return { files, trash: bin, out: text };
}
const onDisk = (v: VFile) => join(root, v.at.disk, v.row.disk);
const blob = (s: string | Uint8Array) => new Blob([s as BlobPart]);

async function main() {
  const T = root + '-orig';
  const long = 'n'.repeat(150) + '.txt';
  const MARK = 'MARKER' + hex(randomBytes(12));
  const big = randomBytes(5_000_000);

  section('a host disk with plaintext files');
  for (const s of [['zod'], guest ? [guest] : []].flat()) { ctl(s, 'dojo', 'nuke', 'sovnas'); }
  await sleep(500);
  // while the agent is gone: it looks at the disk as soon as it's back
  for (const n of readdirSync(root)) rmSync(join(root, n), { recursive: true });
  mkdirSync(join(root, 'Photos/2026 Trip'), { recursive: true });
  mkdirSync(join(root, 'Empty'));
  mkdirSync(join(root, 'Docs'));
  mkdirSync(join(root, '.sovnas-trash'));
  writeFileSync(join(root, 'notes.txt'), `${MARK} notes `.repeat(3000));
  writeFileSync(join(root, 'Photos/2026 Trip/big.bin'), big);
  writeFileSync(join(root, 'Photos/empty.txt'), '');
  writeFileSync(join(root, 'Docs', long), `${MARK} long`);
  writeFileSync(join(root, '.sovnas-trash/1700000000-old.txt'), `${MARK} trash`);
  rmSync(T, { recursive: true, force: true });
  cpSync(root, T, { recursive: true });
  for (const s of [['zod'], guest ? [guest] : []].flat()) { ctl(s, 'dojo', 'revive', 'sovnas'); }
  await sleep(1500);
  let z = await client('zod');
  await until(z, (s) => s.host.live);
  ok('the daemon is connected and the disk is plain', z.state.host.live && !z.state.vault.on && z.state.vault.ok);
  ok('there is no keyring yet', z.s.status === 'none');

  section('creating keys and turning encryption on');
  const pass = 'ledfur ~morzod correct ' + hex(randomBytes(6));
  z.s.kib = 256 * 1024;
  const made = await z.s.create(pass);
  z.s.kib = 19 * 1024;
  ok('a recovery key is shown', made.recovery.length === 65);
  ok('nothing is stored before it is confirmed', (await z.ship.ring()) === null);
  await made.save();
  await z.refresh();
  ok('the ship has the keyring', z.state.keys.on && z.state.keys.epoch === 1);
  await z.s.turnOn();
  ok('the daemon encrypts what was there', await until(z, (s) => s.vault.seal?.fin), JSON.stringify(z.state.vault));
  ok('without problems', z.state.vault.seal.bad === 0, z.state.vault.seal.msg);
  await z.s.settle();
  const orig = plainTree(T);
  ok('every file is there, names and contents', sameTree(await tree(z.s.fs), orig), JSON.stringify([...(await tree(z.s.fs)).keys()]));
  ok('arrivals were moved into place', !readdirSync(root).some((n) => n.startsWith('in-')));
  const left = (d: string): string[] => readdirSync(d).flatMap((n) => (statSync(join(d, n)).isDirectory() ? [n, ...left(join(d, n))] : [n, ...(readFileSync(join(d, n)).includes(MARK) ? ['CONTENTS'] : [])]));
  const clear = left(root).filter((n) => !/^(\.sovnas-[a-z]+|in-[a-z2-7]{26}|sl-[a-z2-7]{32}(\.name)?|[a-z2-7]{77,200})$/.test(n));
  ok('nothing readable is left on the disk', clear.length === 0, clear.join());
  const bin = await z.s.fs.trash();
  ok('the old trash is there too', bin.length === 1 && bin[0].v.name === 'old.txt' && bin[0].time === 1700000000000);

  const r0 = recover(made.recovery, '--include-trash');
  ok('recovered without any ship, by recovery key', sameTree(r0.files, orig) && r0.trash.join() === 'old.txt', r0.out);
  ok('and by passphrase', sameTree(recover(pass).files, orig));
  ok('but not with a wrong one', recover('wrong ' + pass).files.size === 0);

  if (process.env.ONLY === 'interrupted') { await interrupted(made.recovery, 'x' + pass, orig); process.exit(failed ? 1 : 0); }

  section('using it');
  const fs = z.s.fs;
  const v = await fs.find('/Photos/2026 Trip/big.bin');
  ok('sizes are the real ones', v.size === 5_000_000 && v.row.stored > 5_000_000);
  const s = fs.source(v);
  let part = Buffer.alloc(0);
  for await (const b of fs.read_(s, 65_000, 4_300_001)) part = Buffer.concat([part, b]);
  ok('a range across many blocks', part.equals(big.subarray(65_000, 4_300_001)));
  const up = randomBytes(9_000_123);
  ok('upload', (await fs.upload('/Photos', 'up.bin', blob(up))) === 'up.bin' && digest(await fs.bytes(await fs.find('/Photos/up.bin'))) === digest(up));
  ok('a taken name gets a number', (await fs.upload('/Photos', 'up.bin', blob('x'))) === 'up (1).bin');
  ok('an empty file', (await fs.upload('/', 'zero', blob(''))) === 'zero' && (await fs.bytes(await fs.find('/zero'))).length === 0);
  await fs.mkdir('/New');
  ok('a folder can’t be made twice', await fails(fs.mkdir('/New'), /exists/));
  await fs.move(await fs.find('/notes.txt'), '/New', 'renamed.txt');
  await fs.move(await fs.find('/Photos'), '/New');
  ok('move and rename, with everything inside', digest(await fs.bytes(await fs.find('/New/Photos/2026 Trip/big.bin'))) === digest(big));
  ok('a folder can’t go into itself', await fails(fs.find('/New').then((x) => fs.move(x, '/New/Photos'))));
  await fs.move(await fs.find('/New/Photos'), '/');
  ok('search', (await fs.search('TRIP')).map((x) => x.path).join() === '/Photos/2026 Trip' && (await fs.search('renamed')).length === 1);
  await fs.remove(await fs.find('/Photos/up (1).bin'));
  const gone = (await fs.trash())[0];
  ok('delete', gone.v.name === 'up (1).bin' && gone.origin === '/Photos/up (1).bin' && await fails(fs.find('/Photos/up (1).bin')));
  ok('restore', (await fs.restore(gone)) === '/Photos/up (1).bin' && (await fs.trash()).length === 1);
  await fs.remove(await fs.find('/Photos/up (1).bin'));
  await fs.purge((await fs.trash())[0]);
  ok('delete for good', (await fs.trash()).length === 1);

  section('locking and unlocking');
  z.s.lock();
  ok('locked: nothing opens', z.s.status === 'locked' && await fails(fs.list('/')));
  ok('a wrong passphrase', !(await z.s.unlockPassphrase(pass + '.')));
  ok('the passphrase', await z.s.unlockPassphrase(pass));
  z.s.lock();
  ok('a recovery key with a typo', await fails(z.s.unlockRecovery(made.recovery.replace(/^./, (c) => (c === 'A' ? 'B' : 'A'))), /typo/));
  ok('the recovery key, sloppily typed', await z.s.unlockRecovery(made.recovery.toLowerCase().replace(/-/g, ' ')));
  const phone = memory();
  let z2 = await client('zod', phone);
  await z2.s.unlockPassphrase(pass);
  await z2.s.remember('a test browser');
  z2 = await client('zod', phone);
  ok('a remembered device opens by itself', z2.s.status === 'open' && z2.s.info!.slots.some((x) => x.label === 'a test browser'));
  await z.refresh(); await z.s.load();
  ok('another session notices the keyring changed, and locks', z.s.status === 'locked');
  await z.s.unlockPassphrase(pass);

  section('someone changes the disk behind our back');
  await fs.upload('/New', 'pay-alice.txt', blob('pay alice 100'));
  await fs.upload('/New', 'pay-mallory.txt', blob('pay mallory 900'));
  let [a, m] = [await fs.find('/New/pay-alice.txt'), await fs.find('/New/pay-mallory.txt')];
  const swap = () => { renameSync(onDisk(a), onDisk(a) + 'x'); renameSync(onDisk(m), onDisk(a)); renameSync(onDisk(a) + 'x', onDisk(m)); };
  swap();
  [a, m] = [await fs.find('/New/pay-alice.txt'), await fs.find('/New/pay-mallory.txt')];
  ok('two files swapped: caught', a.warn === 'misplaced' && m.warn === 'misplaced');
  swap();
  a = await fs.find('/New/pay-alice.txt');
  ok('swapped back: fine again', !a.warn);
  const v1 = readFileSync(onDisk(a));
  await fs.remove(a);
  await fs.upload('/New', 'pay-alice.txt', blob('pay alice 5'));
  a = await fs.find('/New/pay-alice.txt');
  const v2 = readFileSync(onDisk(a));
  writeFileSync(onDisk(a), v1);
  ok('an old version put back: caught', (await fs.find('/New/pay-alice.txt')).warn === 'changed');
  writeFileSync(onDisk(a), v2);
  const victim = await fs.find('/Photos/2026 Trip/big.bin');
  const good = readFileSync(onDisk(victim));
  const bad = Buffer.from(good); bad[3_000_000] ^= 1;
  writeFileSync(onDisk(victim), bad);
  ok('one bit flipped in the middle: caught', await fails(fs.bytes(victim), /does not open/));
  writeFileSync(onDisk(victim), good.subarray(0, 112 + 40 * 65568));
  ok('cut short at a block: caught', (await fs.find('/Photos/2026 Trip/big.bin')).warn === 'misplaced');
  writeFileSync(onDisk(victim), good);
  const hidden = onDisk(m);
  renameSync(hidden, T + '-hidden');
  ok('a file removed: noticed', (await fs.list('/New')).missing === 1);
  renameSync(T + '-hidden', hidden);
  ok('put back: fine again', (await fs.list('/New')).missing === 0);
  writeFileSync(join(root, 'dropped in.txt'), 'dropped');
  ok('a plain file added outside is counted, not named', (await fs.list('/')).plain === 1 && !Buffer.from(await z.ship.list('~zod', '/')).includes('dropped in'));
  await z.ship.do(['seal', 0]);
  await until(z, (x) => x.vault.seal?.fin);
  ok('and encrypted when asked', (await fs.bytes((await fs.list('/')).files.find((x) => x.name === 'dropped in.txt')!)).length === 7);

  section('replacing keys');
  await z.refresh(); await z.s.load();
  const before = await tree(fs);
  const oldRing = readFileSync(join(root, '.sovnas-vault'));
  const names = (d: string): string[] => readdirSync(d).filter((n) => !n.startsWith('.sovnas')).flatMap((n) => (statSync(join(d, n)).isDirectory() ? [n, ...names(join(d, n))] : [n]));
  const oldDisk = new Set(names(root));
  const pass2 = 'a new one ' + hex(randomBytes(6));
  await z.s.changePassphrase(pass2);
  await z.refresh();
  ok('everything is still there', sameTree(await tree(fs), before));
  const kept = names(root).filter((n) => oldDisk.has(n));
  ok('every name on the disk is different', kept.length === 0, kept.slice(0, 3).join());
  const spy = await client('zod');
  ok('the old passphrase no longer opens the keyring', !(await spy.s.unlockPassphrase(pass)));
  const sc = spy.core;
  const seedOf = async (p: string) => (await Core.load(wasm)).stretch(sc.ringInfo(oldRing)!.slots.find((x) => x.kind === 2)!.params, p);
  const oldKeys = sc.unlock(oldRing, 2, (await seedOf(pass))!)!;
  ok('it opens an old copy, but that key opens nothing on the disk now',
    !!oldKeys && sc.openDir(sc.account(oldKeys.account).volume, readFileSync(join(root, '.sovnas-dir')), '/') === null
    && !sc.openArrival(oldKeys.account, readFileSync(join(root, '.sovnas-trash', readdirSync(join(root, '.sovnas-trash'))[0], '.sovnas-dir'))));
  ok('the recovery key was carried over', await spy.s.unlockRecovery(made.recovery));
  ok('so was the trash', (await z.s.fs.trash()).some((t) => t.v.name === 'old.txt'));

  section('replacing keys, interrupted everywhere');
  await interrupted(made.recovery, pass2, before);
  await z.refresh(); await z.s.load(); if (z.s.status !== 'open') await z.s.unlockPassphrase(pass2);
  const lost = await client('zod');
  await lost.s.unlockPassphrase(pass2);
  await lost.s.fs.list('/New');                         // caches the folder's key
  await z.s.renew('/New', null);
  ok('a session with old folder keys can’t lose a file', (await lost.s.fs.upload('/New', 'late.txt', blob('late'))) === 'late.txt'
    && new TextDecoder().decode(await fs.bytes(await fs.find('/New/late.txt'))) === 'late');

  const was = await tree(z.s.fs);
  const f0 = await z.s.fs.find('/Photos/2026 Trip/big.bin');
  const b0 = readFileSync(onDisk(f0));
  const count = await z.s.reencryptAll();
  const f1 = await z.s.fs.find('/Photos/2026 Trip/big.bin');
  const b1 = readFileSync(onDisk(f1));
  ok('re-encrypting contents too: every file rewritten, nothing lost', count > 5 && sameTree(await tree(z.s.fs), was) && b0.length === b1.length
    && !b0.subarray(8, 24).equals(b1.subarray(8, 24)) && !b0.subarray(200_000, 200_064).equals(b1.subarray(200_000, 200_064)));

  section('a reinstalled ship');
  ctl('zod', 'dojo', 'nuke', 'sovnas'); await sleep(1000); ctl('zod', 'dojo', 'revive', 'sovnas'); await sleep(2500);
  z = await client('zod');
  await until(z, (x) => x.vault.on);
  await z.s.load();
  ok('finds the keyring on the disk, still locked', z.s.status === 'locked' && z.state.vault.on && !z.state.vault.problem, JSON.stringify(z.state.vault));
  ok('and the passphrase opens it', await z.s.unlockPassphrase(pass2) && (await z.s.fs.list('/')).files.length > 4);
  ok('the ship refuses an older keyring', await fails(z.ship.do(['ring', z.core.fingerprint((await z.ship.ring())!), [oldRing.length, new Uint8Array(oldRing)], [1216, z.s.info!.pk]]), /older/));

  if (guest) await sharing(z, pass2, MARK);

  section('what the ships know');
  const secrets: [string, Uint8Array][] = [['contents', Buffer.from(MARK)], ['a file name', Buffer.from('renamed.txt')], ['the passphrase', Buffer.from(pass2)], ['the first passphrase', Buffer.from(pass)], ['the recovery key', Buffer.from(made.recovery)], ['a big file', big.subarray(100_000, 100_064)]];
  const some = await z.s.fs.find('/Photos/up.bin');
  secrets.push(['the volume key', z.core.keyOut((z.s as any).volume)], ['a folder key', z.core.keyOut((await z.s.fs.folder('/Photos')).dk)], ['a file key', z.core.keyOut(z.s.fs.source(some).fk)]);
  // what should be there, so that not finding the others means something
  secrets.push(['+ an encrypted name', Buffer.from(some.row.disk)], ['+ uploaded ciphertext', readFileSync(onDisk(some)).subarray(500_000, 500_064)]);
  writeFileSync(join(dev, 'secrets.json'), JSON.stringify(secrets.map(([n, b]) => [n, Buffer.from(b).toString('hex')])));
  rmSync(T, { recursive: true });
  if (existsSync(T + '-hidden')) unlinkSync(T + '-hidden');
  console.log(failed ? `${failed} FAILED` : 'ALL VAULT TESTS PASSED');
  process.exit(failed ? 1 : 0);
}

/** Close the browser after every possible number of steps in turn. */
async function interrupted(recovery: string, pass: string, before: Map<string, string>) {
  let cuts = 0;
  for (let stop = 1; stop < 60; stop++) {
    const c = await client('zod');
    await c.s.unlockRecovery(recovery);
    c.sent.log = [];
    c.sent.stop = c.sent.n + stop;
    const cut = await fails(c.s.changePassphrase(pass));
    if (!cut) break;                                  // more steps than it takes
    cuts++;
    // every few, check that what's on the disk right now can be recovered
    if (stop % 4 === 1) {
      const half = recover(recovery);
      if (!sameTree(half.files, before)) return ok(`recovering a disk cut off after ${stop} steps`, false, half.out);
    }
    const d = await client('zod');
    d.sent.log = [];
    try {
      if (!(await d.s.unlockPassphrase(pass))) throw new Error('does not unlock');
      await d.s.finishRekey();
      await d.s.settle();
      if (d.s.info!.replacing) throw new Error('still replacing');
      const t = await tree(d.s.fs);
      if (!sameTree(t, before)) throw new Error('files differ: ' + JSON.stringify([...t].filter(([k, x]) => before.get(k) !== x).slice(0, 4)));
    } catch (e: any) {
      return ok(`cut off after ${stop} steps (${c.sent.log.join(' ')}), then finished`, false, `${e.message} after ${d.sent.log.join(' ')}`);
    }
  }
  ok(`cut off after each of ${cuts} steps in turn: always recoverable as it is, and finished by the next session`, cuts > 10, String(cuts));
}

async function sharing(z: Client, pass: string, MARK: string) {
  const g = '~' + guest;
  section(`sharing with ${g}`);
  const b = await client(guest);
  await z.s.fs.mkdir('/Shared');
  await z.s.fs.mkdir('/Shared/Sub');
  await z.s.fs.upload('/Shared', 'hello.txt', blob(MARK + ' hello'));
  const big = randomBytes(6_000_000);
  await z.s.fs.upload('/Shared/Sub', 'movie.bin', blob(big));
  await z.s.fs.upload('/', 'single.txt', blob(MARK + ' single'));
  ok('someone without keys can’t be sent any', await fails(z.s.share('/Shared', null, g, 'editor'), /set up encryption/));
  const bm = await b.s.create('guest passphrase ' + hex(randomBytes(5)));
  await bm.save();
  await z.s.share('/Shared', null, g, 'editor');
  await z.s.share('/single.txt', await z.s.fs.find('/single.txt'), g, 'viewer');
  ok('the offers arrive', await until(b, (s) => s.voffers.length === 2, 15));
  const folder = () => b.state.voffers.find((o: any) => o.dir);
  const file = () => b.state.voffers.find((o: any) => !o.dir);
  const seen = await b.s.look(folder());
  ok('signed by ~zod, and says what it is', seen.signed && seen.grant.name === 'Shared' && folder().role === 'editor');
  ok('nothing is served before it’s accepted', await fails(b.s.sharedFs(folder()).then((f) => f.list('/')), /denied/));
  await b.s.accept(folder());
  await b.s.accept(file());
  ok('~zod gets a signed accept', await until(z, (s) => s.vshares.filter((x: any) => x.ok).length === 2, 15));
  await b.refresh();
  let sfs = await b.s.sharedFs(folder());
  const top = await sfs.list('/');
  ok('the guest sees real names', top.files.map((f) => f.name).sort().join() === 'Sub,hello.txt' && top.role === 'editor');
  ok('and reads files, over ames', digest(await sfs.bytes(await sfs.find('/Sub/movie.bin'))) === digest(big));
  const one = await b.s.sharedFile(file());
  const parts: Uint8Array[] = [];
  for await (const p of b.s.read(one)) parts.push(p);
  ok('a single shared file', one.name === 'single.txt' && Buffer.concat(parts).toString() === MARK + ' single');
  ok('both sides see the same security code', z.s.code(g) !== null && z.s.code(g) === b.s.code('~zod') && z.s.code(g)!.length === 71);

  await sfs.upload('/Sub', 'from-guest.txt', blob('written by the guest'));
  await sfs.mkdir('/Guest folder');
  ok('an editor adds things', Buffer.from(await z.s.fs.bytes(await z.s.fs.find('/Shared/Sub/from-guest.txt'))).toString() === 'written by the guest'
    && (await z.s.fs.find('/Shared/Guest folder')).dir);
  await sfs.move(await sfs.find('/hello.txt'), '/Sub', 'moved.txt');
  ok('and moves them', (await z.s.fs.find('/Shared/Sub/moved.txt')).size > 0);
  await sfs.remove(await sfs.find('/Sub/moved.txt'));
  const t = (await z.s.fs.trash())[0];
  ok('and deletes into the owner’s trash', t.v.name === 'moved.txt' && !t.v.warn);

  section('what a guest can’t do');
  const root = await z.s.fs.folder('/');
  const inShare = await sfs.find('/Sub');
  const deny = /denied|bad path/;
  ok('list outside the share', await fails(b.ship.list('~zod', '/'), deny) && await fails(b.ship.list('~zod', '/.sovnas-trash'), deny));
  ok('read outside the share', await fails(b.ship.raw(b.ship.rawUrl('~zod', '/.sovnas-vault'), 0, 10), /denied/));
  const raw = (o: any) => b.ship.do(['vop', '~zod', o]);
  const base = sfs as any;
  const f0 = await sfs.folder('/');
  const nul = 0;
  const lst = (p: string) => p.split('/').filter(Boolean).reduceRight((x: any, y) => [y, x], nul as any);
  ok('move the shared folder itself', await fails(raw(['mv', lst(''), f0.disk.slice(1), lst(f0.disk), Uint8Array.from(Buffer.from(f0.base, 'hex')), [inShare.row.disk, '', [inShare.row.head.length, inShare.row.head]]]), deny));
  ok('empty the trash or rewrite key records', await fails(raw(['drop', lst(t.disk)]), deny)
    && await fails(raw(['rec', lst(f0.disk), Uint8Array.from(Buffer.from(f0.base, 'hex')), [inShare.row.head.length, inShare.row.head]]), deny));
  ok('add things outside the share', await fails(raw(['mkdir', nul, Uint8Array.from(Buffer.from(root.base, 'hex')), [inShare.row.disk, '', [inShare.row.head.length, inShare.row.head]]]), deny));
  ok('use the old requests on an encrypted disk', await fails(fetchJson(b, `/apps/sovnas/api/ls?s=~zod&v=host&p=/`)));
  await z.s.share('/Shared', null, g, 'viewer');
  await until(b, () => folder()?.role === 'viewer', 10);
  sfs = await b.s.sharedFs(folder());
  ok('write, once they’re only a viewer', (await sfs.list('/')).role === 'viewer' && await fails(sfs.upload('/', 'no.txt', blob('no')), deny));
  void base;

  section('their key changes');
  const pin = z.s.book.pins[g];
  z.s.book.pins[g] = { ...pin, pk: pin.pk.replace(/^../, (x) => (x === '00' ? '01' : '00')) };
  let changed = false;
  try { await z.s.share('/Shared', null, g, 'viewer'); } catch (e) { changed = e instanceof PinChanged; }
  ok('sharing stops until the owner agrees', changed);
  await z.s.card(g, true);

  section('ending a share');
  const before = await tree(z.s.fs, '/Shared');
  const oldKey = (await sfs.folder('/')).dk;
  await z.refresh();
  const sh = z.state.vshares.find((x: any) => x.dir);
  await z.s.unshare(sh);
  ok('everything is still there for the owner', sameTree(await tree(z.s.fs, '/Shared'), before));
  await until(b, () => !folder(), 10);
  ok('the guest is refused', !folder() && await fails(sfs.list('/'), deny));
  const now = await z.s.fs.folder('/Shared');
  const row = readdirSync(join(root_, now.disk)).filter((n) => !n.startsWith('.'))[0];
  ok('and the key they had opens nothing there now', b.core.openName(oldKey, row) === null && !z.core.sameKey(z.core.keyIn(b.core.keyOut(oldKey)), now.dk));
  ok('the other share still works', (await b.s.nameOf(file())) === 'single.txt');

  section('replacing keys while sharing');
  await z.s.share('/Shared', null, g, 'editor');
  await until(b, () => !!folder(), 10);
  await b.s.accept(folder());
  await until(z, (s) => s.vshares.every((x: any) => x.ok), 10);
  await z.s.changePassphrase(pass);
  await sleep(1500);
  await b.refresh();
  ok('guests are sent the new keys and carry on', folder().ok && (await (await b.s.sharedFs(folder())).list('/')).files.length === 2);
  const again = await b.s.sharedFile(file());
  const p2: Uint8Array[] = [];
  for await (const p of b.s.read(again)) p2.push(p);
  ok('for single files too', Buffer.concat(p2).toString() === MARK + ' single');
  await b.s.changePassphrase('another guest passphrase');
  ok('a guest who replaces their own keys keeps what they accepted', (await (await b.s.sharedFs(folder())).list('/')).files.length === 2);
  void sidNoun;
}
const root_ = root;
async function fetchJson(c: Client, path: string) {
  const r = await (c.ship as any).f(`http://localhost:${PORTS[c.name]}${path}`);
  const j = await r.json();
  if (!j.ok) throw new Error(j.msg);
  return j;
}

main().catch((e) => { console.log('CRASHED', e); process.exit(2); });
