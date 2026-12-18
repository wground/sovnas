// crypto-tree.ts <plain-dir> <out-dir> <recovery-key-file>
//
// Encrypt a folder tree the way an encrypted SovNAS host disk stores it
// (vault, per-folder .sovnas-diriv, encrypted names, long-name sidecars,
// encrypted files), using the TypeScript implementation.  dev/test-crypto.sh
// then recovers it with daemon/sovnas-recover.py and compares, so the
// recovery tool is checked against files it didn't write itself.
//
//   node --experimental-strip-types scripts/crypto-tree.ts plain enc key.txt

import { readdirSync, readFileSync, statSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import * as C from '../src/crypto/sovcrypt.ts';

const [plain, out, keyFile] = process.argv.slice(2);
const rnd = (n: number) => new Uint8Array(randomBytes(n));

const vk = rnd(32);
const rk = rnd(32);
const ks = C.volKeys(vk);
mkdirSync(out, { recursive: true });
writeFileSync(join(out, '.sovnas-vault'), C.sealVault(rnd(16), vk, [{ kind: 1, life: 0, kek: C.recoveryKek(rk) }]));
writeFileSync(keyFile, C.enRecovery(rk) + '\n');

function walk(src: string, dst: string) {
  const diriv = rnd(16);
  writeFileSync(join(dst, '.sovnas-diriv'), diriv);
  for (const name of readdirSync(src)) {
    const { disk, full } = C.diskName(C.sealName(ks.name, diriv, name));
    if (full) writeFileSync(join(dst, disk + '.name'), full);
    const s = join(src, name);
    if (statSync(s).isDirectory()) {
      mkdirSync(join(dst, disk));
      walk(s, join(dst, disk));
    } else {
      // small blocks so the test files span several of them
      writeFileSync(join(dst, disk), C.sealFile(ks.wrap, 8, rnd(16), rnd(32), new Uint8Array(readFileSync(s))));
    }
  }
}
walk(plain, out);
