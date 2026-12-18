#!/usr/bin/env python3
"""
sovnas-recover -- decrypt an encrypted SovNAS host disk without a ship.

When SovNAS encrypts a host disk it shows a recovery key once.  With that
key and a copy of the storage folder (the one holding .sovnas-vault), this
tool writes every file back out in plain form, with its real name:

  python3 sovnas-recover.py ~/sovnas/zod /some/empty/folder

It asks for the recovery key (or reads it from --key-file).  Nothing in
the storage folder is changed.

Only the Python 3.8+ standard library is needed.  The crypto is written
out in pure Python, so it is slow (roughly 0.5 MB/s); it is meant for
emergencies, not everyday use.

Formats: docs/encryption.md, "Formats, v1".  The same formats are
implemented in desk/lib/sovcrypt.hoon and ui/src/crypto/sovcrypt.ts, and
dev/test-crypto.sh checks all three against each other (--vectors).
"""

import argparse
import getpass
import json
import os
import shutil
import struct
import sys
import zlib

HEAD_LEN = 88
TAG_LEN = 32
SLOT_LEN = 69
LONG_AT = 200
M32 = 0xFFFFFFFF

# ---------------------------------------------------------------- blake3 ---

B3_IV = (0x6A09E667, 0xBB67AE85, 0x3C6EF372, 0xA54FF53A,
         0x510E527F, 0x9B05688C, 0x1F83D9AB, 0x5BE0CD19)
B3_PERM = (2, 6, 3, 10, 7, 0, 4, 13, 1, 11, 12, 5, 9, 14, 15, 8)
CHUNK_START, CHUNK_END, PARENT, ROOT = 1, 2, 4, 8
KEYED_HASH, DERIVE_KEY_CONTEXT, DERIVE_KEY_MATERIAL = 16, 32, 64


def _b3_compress(cv, m, counter, block_len, flags):
    s = list(cv) + list(B3_IV[:4]) + [counter & M32, (counter >> 32) & M32, block_len, flags]
    m = list(m)
    for r in range(7):
        for a, b, c, d, x, y in ((0, 4, 8, 12, 0, 1), (1, 5, 9, 13, 2, 3),
                                 (2, 6, 10, 14, 4, 5), (3, 7, 11, 15, 6, 7),
                                 (0, 5, 10, 15, 8, 9), (1, 6, 11, 12, 10, 11),
                                 (2, 7, 8, 13, 12, 13), (3, 4, 9, 14, 14, 15)):
            sa = (s[a] + s[b] + m[x]) & M32
            sd = s[d] ^ sa
            sd = ((sd >> 16) | (sd << 16)) & M32
            sc = (s[c] + sd) & M32
            sb = s[b] ^ sc
            sb = ((sb >> 12) | (sb << 20)) & M32
            sa = (sa + sb + m[y]) & M32
            sd ^= sa
            sd = ((sd >> 8) | (sd << 24)) & M32
            sc = (sc + sd) & M32
            sb ^= sc
            s[a], s[b], s[c], s[d] = sa, ((sb >> 7) | (sb << 25)) & M32, sc, sd
        if r < 6:
            m = [m[i] for i in B3_PERM]
    for i in range(8):
        s[i] ^= s[i + 8]
        s[i + 8] ^= cv[i]
    return s


def _b3_words(block):
    return struct.unpack('<16I', block.ljust(64, b'\0'))


def blake3(data, key_words=B3_IV, flags=0, length=32):
    """BLAKE3 of all of data at once (keyed/derive modes via key_words, flags)."""
    data = bytes(data)

    def chunk(c, counter):
        blocks = [c[i:i + 64] for i in range(0, len(c), 64)] or [b'']
        cv = key_words
        for j, blk in enumerate(blocks):
            f = flags | (CHUNK_START if j == 0 else 0)
            if j == len(blocks) - 1:
                return (cv, _b3_words(blk), counter, len(blk), f | CHUNK_END)
            cv = _b3_compress(cv, _b3_words(blk), counter, 64, f)[:8]

    def cv_of(o):
        return _b3_compress(*o)[:8]

    def tree(outs):
        if len(outs) == 1:
            return outs[0]
        mid = 1 << ((len(outs) - 1).bit_length() - 1)   # left subtree: largest power of 2 below
        return (key_words, tuple(cv_of(tree(outs[:mid])) + cv_of(tree(outs[mid:]))), 0, 64, flags | PARENT)

    chunks = [data[i:i + 1024] for i in range(0, len(data), 1024)] or [b'']
    cv, m, _, block_len, f = tree([chunk(c, i) for i, c in enumerate(chunks)])
    out = bytearray()
    t = 0
    while len(out) < length:
        out += struct.pack('<16I', *_b3_compress(cv, m, t, block_len, f | ROOT))
        t += 1
    return bytes(out[:length])


def h3(n, msg):
    return blake3(msg, length=n)


def mac(key, msg):
    return blake3(msg, struct.unpack('<8I', key), KEYED_HASH)


def kdf(purpose, keymat):
    ctx = blake3(('sovnas 2026-11-28 ' + purpose).encode(), flags=DERIVE_KEY_CONTEXT)
    return blake3(keymat, struct.unpack('<8I', ctx), DERIVE_KEY_MATERIAL)

# -------------------------------------------------------------- xchacha20 ---

SIGMA = (0x61707865, 0x3320646E, 0x79622D32, 0x6B206574)


def _chacha_rounds(s):
    s = list(s)
    for _ in range(10):
        for a, b, c, d in ((0, 4, 8, 12), (1, 5, 9, 13), (2, 6, 10, 14), (3, 7, 11, 15),
                           (0, 5, 10, 15), (1, 6, 11, 12), (2, 7, 8, 13), (3, 4, 9, 14)):
            sa = (s[a] + s[b]) & M32
            sd = s[d] ^ sa
            sd = ((sd << 16) | (sd >> 16)) & M32
            sc = (s[c] + sd) & M32
            sb = s[b] ^ sc
            sb = ((sb << 12) | (sb >> 20)) & M32
            sa = (sa + sb) & M32
            sd ^= sa
            sd = ((sd << 8) | (sd >> 24)) & M32
            sc = (sc + sd) & M32
            sb ^= sc
            s[a], s[b], s[c], s[d] = sa, ((sb << 7) | (sb >> 25)) & M32, sc, sd
    return s


def xc(key, nonce, msg):
    """XChaCha20 (HChaCha20 subkey, then ChaCha20 with counter 0)."""
    s = _chacha_rounds(SIGMA + struct.unpack('<8I', key) + struct.unpack('<4I', nonce[:16]))
    sub = s[0:4] + s[12:16]
    n0, n1 = struct.unpack('<2I', nonce[16:24])
    msg = bytes(msg)
    stream = bytearray()
    for i in range((len(msg) + 63) // 64):
        init = SIGMA + tuple(sub) + (i & M32, (i >> 32) & M32, n0, n1)
        out = _chacha_rounds(init)
        stream += struct.pack('<16I', *[(x + y) & M32 for x, y in zip(out, init)])
    n = len(msg)
    if n == 0:
        return b''
    x = int.from_bytes(msg, 'little') ^ int.from_bytes(bytes(stream[:n]), 'little')
    return x.to_bytes(n, 'little')

# ------------------------------------------------------------------- siv ---


def le64(n):
    return struct.pack('<Q', n)


def ct_equal(a, b):
    if len(a) != len(b):
        return False
    d = 0
    for x, y in zip(a, b):
        d |= x ^ y
    return d == 0


def _siv_tag(km, ad, m):
    return mac(km, le64(len(ad)) + ad + m)


def seal_siv(k, ad, m):
    km, ke = kdf('siv mac', k), kdf('siv enc', k)
    t = _siv_tag(km, ad, m)
    return t + xc(ke, t[:24], m)


def open_siv(k, ad, box):
    if len(box) < 32:
        return None
    km, ke = kdf('siv mac', k), kdf('siv enc', k)
    t = box[:32]
    m = xc(ke, t[:24], box[32:])
    return m if ct_equal(t, _siv_tag(km, ad, m)) else None

# ------------------------------------------------------------------ keys ---


def vol_keys(vk):
    return kdf('names', vk), kdf('file keys', vk)


def file_keys(fk):
    return kdf('block enc', fk), kdf('block mac', fk)


def recovery_kek(rk):
    return kdf('recovery', rk)


def ship_kek(ring):
    return kdf('ship key', ring)

# ----------------------------------------------------------------- files ---


def nblocks(lb, n):
    return 1 if n == 0 else -(-n // (1 << lb))


def stored_size(lb, n):
    return HEAD_LEN + n + TAG_LEN * nblocks(lb, n)


def plain_size(lb, stored):
    if stored < HEAD_LEN + TAG_LEN:
        return None
    body = stored - HEAD_LEN
    step = (1 << lb) + TAG_LEN
    full, rem = divmod(body, step)
    n = full << lb if rem == 0 else (0 if rem < TAG_LEN else (full << lb) + rem - TAG_LEN)
    return n if stored_size(lb, n) == stored else None


def good_lb(lb):
    return 6 <= lb <= 24


def seal_head(wrap, lb, nonce, fk, gz=False):
    # gz: the plaintext is a gzip stream of the real file
    pre = b'SVNF' + bytes([1, lb, 1 if gz else 0, 0]) + nonce
    return pre + seal_siv(wrap, pre, fk)


def open_head(wrap, head):
    """(lb, nonce, fk, gz), or None"""
    if len(head) < HEAD_LEN or head[:4] != b'SVNF' or head[4] != 1 or not good_lb(head[5]):
        return None
    if head[6] > 1 or head[7] != 0:
        return None
    pre = head[:24]
    fk = open_siv(wrap, pre, head[24:HEAD_LEN])
    if fk is None or len(fk) != 32:
        return None
    return head[5], pre[8:24], fk, head[6] == 1


def _block_tag(km, i, last, ct):
    return mac(km, le64(i) + bytes([1 if last else 0]) + ct)


def seal_block(ks, nonce, i, last, pt):
    ct = xc(ks[0], nonce + le64(i), pt)
    return ct + _block_tag(ks[1], i, last, ct)


def open_block(ks, nonce, i, last, box):
    if len(box) < TAG_LEN:
        return None
    ct = box[:-TAG_LEN]
    if not ct_equal(box[-TAG_LEN:], _block_tag(ks[1], i, last, ct)):
        return None
    return xc(ks[0], nonce + le64(i), ct)


def seal_file(wrap, lb, nonce, fk, pt):
    ks, bs, n = file_keys(fk), 1 << lb, nblocks(lb, len(pt))
    return seal_head(wrap, lb, nonce, fk) + b''.join(
        seal_block(ks, nonce, i, i + 1 == n, pt[i * bs:(i + 1) * bs]) for i in range(n))


def open_stream(wrap, f, size, out):
    """Decrypt an open stored file f of size bytes into out; False if it's bad."""
    h = open_head(wrap, f.read(HEAD_LEN))
    if h is None:
        return False
    lb, nonce, fk, gz = h
    n_plain = plain_size(lb, size)
    if n_plain is None:
        return False
    ks, n = file_keys(fk), nblocks(lb, n_plain)
    unz = zlib.decompressobj(16 + zlib.MAX_WBITS) if gz else None
    try:
        for i in range(n):
            last = i + 1 == n
            box = f.read((size - HEAD_LEN - i * ((1 << lb) + TAG_LEN)) if last else (1 << lb) + TAG_LEN)
            pt = open_block(ks, nonce, i, last, box)
            if pt is None:
                return False
            out.write(unz.decompress(pt) if unz else pt)
        if unz:
            out.write(unz.flush())
            if not unz.eof:
                return False
    except zlib.error:
        return False
    return True


def open_file(wrap, box):
    import io
    out = io.BytesIO()
    return out.getvalue() if open_stream(wrap, io.BytesIO(box), len(box), out) else None

# ----------------------------------------------------------------- names ---

B32 = 'abcdefghijklmnopqrstuvwxyz234567'


def en_b32(b):
    bits = len(b) * 8
    n = -(-bits // 5)
    v = int.from_bytes(b, 'big') << (n * 5 - bits)
    return ''.join(B32[(v >> (5 * (n - 1 - j))) & 31] for j in range(n))


def de_b32(s):
    n = len(s)
    length = 5 * n // 8
    pad = 5 * n - 8 * length
    if pad >= 5:
        return None
    v = 0
    for c in s:
        d = B32.find(c)
        if d < 0:
            return None
        v = (v << 5) | d
    if v & ((1 << pad) - 1):
        return None
    return (v >> pad).to_bytes(length, 'big')


def seal_name(kn, diriv, name):
    return en_b32(seal_siv(kn, diriv, name.encode()))


def open_name(kn, diriv, enc):
    b = de_b32(enc)
    m = None if b is None else open_siv(kn, diriv, b)
    if m is None or (m and m[-1] == 0):
        return None
    try:
        return m.decode('utf-8')
    except UnicodeDecodeError:
        return None


def disk_name(enc):
    if len(enc) <= LONG_AT:
        return enc, None
    return 'sl-' + en_b32(h3(20, enc.encode())), enc

# ----------------------------------------------------------------- vault ---


def _vault_pre(vid):
    return b'SVNV' + bytes([1, 0, 0, 0]) + vid


def seal_vault(vid, vk, slots):
    pre = _vault_pre(vid)
    out = pre + bytes([len(slots)])
    for kind, life, kek in slots:
        sp = bytes([kind]) + struct.pack('<I', life)
        out += sp + seal_siv(kek, pre + sp, vk)
    return out


def vault_slots(box):
    if len(box) < 25 or box[:4] != b'SVNV' or box[4] != 1:
        return None
    n = box[24]
    if len(box) != 25 + n * SLOT_LEN:
        return None
    at = [25 + j * SLOT_LEN for j in range(n)]
    return box[8:24], [(box[a], struct.unpack('<I', box[a + 1:a + 5])[0]) for a in at]


def open_vault(kind, kek, box):
    vs = vault_slots(box)
    if vs is None:
        return None
    pre = _vault_pre(vs[0])
    for j in range(len(vs[1])):
        a = 25 + j * SLOT_LEN
        if box[a] != kind:
            continue
        vk = open_siv(kek, pre + box[a:a + 5], box[a + 5:a + SLOT_LEN])
        if vk is not None and len(vk) == 32:
            return vk
    return None

# ---------------------------------------------------------- recovery key ---


def en_recovery(rk):
    t = en_b32(rk + h3(2, rk)).upper()
    return '-'.join(t[i:i + 5] for i in range(0, len(t), 5))


def de_recovery(txt):
    b = de_b32(''.join(c for c in txt if c not in '- \t\r\n').lower())
    if b is None or len(b) != 34:
        return None
    rk = b[:32]
    return rk if ct_equal(b[32:], h3(2, rk)) else None

# -------------------------------------------------------------- recovery ---

DIRIV = '.sovnas-diriv'
VAULT = '.sovnas-vault'


def recover(root, out, rk, include_trash=False, copy_plain=False, log=print):
    """Decrypt the tree at root into out.  Returns (files, problems)."""
    try:
        vault = open(os.path.join(root, VAULT), 'rb').read()
    except OSError as e:
        raise SystemExit(f'no {VAULT} in {root}: {e.strerror}')
    vk = open_vault(1, recovery_kek(rk), vault)
    if vk is None:
        raise SystemExit('that recovery key does not open this vault')
    kn, wrap = vol_keys(vk)
    files, problems = 0, []

    def walk(src, dst):
        nonlocal files
        try:
            diriv = open(os.path.join(src, DIRIV), 'rb').read()
        except OSError:
            diriv = None
        if diriv is not None and len(diriv) != 16:
            diriv = None
        os.makedirs(dst, exist_ok=True)
        names = sorted(os.listdir(src))
        present = set(names)
        for enc in names:
            path = os.path.join(src, enc)
            if enc.startswith('.sovnas-'):
                if enc == '.sovnas-trash' and include_trash and os.path.isdir(path):
                    walk(path, os.path.join(dst, '.sovnas-trash'))
                continue
            if enc.startswith('sl-') and enc.endswith('.name') and enc[:-5] in present:
                continue                          # sidecar of a long name
            full = enc
            if enc.startswith('sl-') and os.path.exists(path + '.name'):
                full = open(path + '.name', encoding='ascii', errors='replace').read().strip()
            name = open_name(kn, diriv, full) if diriv else None
            if name is None or '/' in name or name in ('', '.', '..'):
                problems.append(f'{path}: name does not decrypt')
                if copy_plain:
                    target = os.path.join(dst, enc)
                    if os.path.isdir(path):
                        shutil.copytree(path, target, dirs_exist_ok=True)
                    else:
                        shutil.copy2(path, target)
                continue
            target = os.path.join(dst, name)
            if os.path.isdir(path):
                walk(path, target)
                continue
            size = os.path.getsize(path)
            with open(path, 'rb') as f, open(target + '.part', 'wb') as o:
                ok = open_stream(wrap, f, size, o)
            if ok:
                os.replace(target + '.part', target)
                files += 1
                log(f'  {os.path.relpath(target, out)}')
            else:
                os.unlink(target + '.part')
                problems.append(f'{path} ({name}): contents fail to decrypt or were tampered with')

    walk(root, out)
    return files, problems

# --------------------------------------------------------------- vectors ---


def vectors():
    """The shared vectors (see ui/scripts/crypto-check.ts) and self-tests."""
    def seq(n, s):
        return bytes((i + s) & 255 for i in range(n))
    vk, fk, nonce, diriv = seq(32, 4), seq(32, 5), seq(16, 6), seq(16, 8)
    vid, rk, ring, k, ad = seq(16, 9), seq(32, 10), seq(65, 11), seq(32, 2), seq(16, 3)
    kn, wrap = vol_keys(vk)
    long_name, utf8 = 'a' * 120 + '.txt', 'ü日本語 🎉.txt'

    def file(lb, n):
        return seal_file(wrap, lb, nonce, fk, seq(n, 7))
    vault = seal_vault(vid, vk, [(1, 0, recovery_kek(rk)), (2, 3, ship_kek(ring))])
    ld, lf = disk_name(seal_name(kn, diriv, long_name))
    vec = {
        'kdf-names': kn, 'kdf-wrap': wrap,
        'siv-1': seal_siv(k, ad, b'hello, sovnas'),
        'siv-empty': seal_siv(k, b'', b''),
        'siv-long': seal_siv(k, ad, seq(300, 1)),
        'head': seal_head(wrap, 16, nonce, fk),
        'head-gz': seal_head(wrap, 16, nonce, fk, True),
        **{f'file-{n}': file(6, n) for n in (0, 1, 63, 64, 65, 200)},
        'file-big': file(16, 70000),
        'name-1': seal_name(kn, diriv, 'Quarterly Report.pdf'),
        'name-utf8': seal_name(kn, diriv, utf8),
        'name-long-disk': ld, 'name-long-full': lf or 'short!',
        'vault': vault,
        'recovery-text': en_recovery(rk),
        'plain-size': ','.join(str(x) if x is not None else 'x'
                               for x in (plain_size(16, s) for s in (120, 65656, 65689, 119, 65657, 65688))),
    }
    out = {}
    for name, v in vec.items():
        b = v.encode() if isinstance(v, str) else v
        out[name] = {'value': v if isinstance(v, str) else v.hex(), 'digest': h3(16, b).hex()}

    import gzip as _gz
    gz_body = _gz.compress(b'hello ' * 500)
    gz_file = seal_head(wrap, 6, nonce, fk, True) + b''.join(
        seal_block(file_keys(fk), nonce, j, j + 1 == nblocks(6, len(gz_body)), gz_body[j * 64:(j + 1) * 64])
        for j in range(nblocks(6, len(gz_body))))
    f = file(6, 200)
    box = seal_siv(k, ad, b'hello, sovnas')
    rt = en_recovery(rk)

    def flip(b, i):
        return b[:i] + bytes([b[i] ^ 1]) + b[i + 1:]
    self = {
        'siv roundtrip': open_siv(k, ad, box) == b'hello, sovnas',
        'siv tampered tag': open_siv(k, ad, flip(box, 0)) is None,
        'siv tampered body': open_siv(k, ad, flip(box, len(box) - 1)) is None,
        'siv wrong ad': open_siv(k, seq(16, 4), box) is None,
        'file roundtrips': all(open_file(wrap, file(6, n)) == seq(n, 7) for n in (0, 1, 63, 64, 65, 200)),
        'file truncated': open_file(wrap, f[:376]) is None,
        'file swapped blocks': open_file(wrap, f[:88] + f[184:280] + f[88:184] + f[280:]) is None,
        'file flipped byte': open_file(wrap, flip(f, 150)) is None,
        'file appended': open_file(wrap, f + bytes(32)) is None,
        'file wrong key': open_file(vol_keys(seq(32, 5))[1], f) is None,
        'file unknown flag': open_file(wrap, flip(f, 6)) is None,
        'gz file gunzipped': open_file(wrap, gz_file) == b'hello ' * 500,
        'name roundtrips': all(open_name(kn, diriv, seal_name(kn, diriv, n)) == n
                               for n in ('Quarterly Report.pdf', utf8, long_name, 'x')),
        'name wrong dir': open_name(kn, seq(16, 9), seal_name(kn, diriv, 'a')) is None,
        'vault recovery slot': open_vault(1, recovery_kek(rk), vault) == vk,
        'vault ship slot': open_vault(2, ship_kek(ring), vault) == vk,
        'vault wrong kind': open_vault(1, ship_kek(ring), vault) is None,
        'vault slots': vault_slots(vault) == (vid, [(1, 0), (2, 3)]),
        'recovery roundtrip': de_recovery(rt) == rk,
        'recovery loose input': de_recovery(' ' + rt.lower().replace('-', ' ') + '\n') == rk,
        'recovery typo caught': de_recovery(('B' if rt[0] == 'A' else 'A') + rt[1:]) is None,
        'base32 roundtrip': all(de_b32(en_b32(seq(n, n))) == seq(n, n) for n in range(41)),
        'sizes roundtrip': all(plain_size(6, stored_size(6, n)) == n for n in range(301)),
    }
    return {'vectors': out, 'self': self}

# ------------------------------------------------------------------ main ---


def main():
    ap = argparse.ArgumentParser(description='Decrypt an encrypted SovNAS host disk with its recovery key.')
    ap.add_argument('root', nargs='?', help='the storage folder (it holds .sovnas-vault)')
    ap.add_argument('out', nargs='?', help='where to write the decrypted files (created if missing)')
    ap.add_argument('--key-file', help='read the recovery key from this file instead of asking')
    ap.add_argument('--include-trash', action='store_true', help='also recover what is in .sovnas-trash')
    ap.add_argument('--copy-plain', action='store_true',
                    help='copy entries whose names do not decrypt (e.g. never encrypted) as they are')
    ap.add_argument('--vectors', action='store_true', help=argparse.SUPPRESS)
    a = ap.parse_args()
    if a.vectors:
        print(json.dumps(vectors(), indent=1, ensure_ascii=False))
        return
    if not a.root or not a.out:
        ap.error('give the storage folder and an output folder')
    if os.path.abspath(a.out).startswith(os.path.abspath(a.root) + os.sep):
        ap.error('the output folder must not be inside the storage folder')
    txt = open(a.key_file).read() if a.key_file else getpass.getpass('Recovery key: ')
    rk = de_recovery(txt)
    if rk is None:
        raise SystemExit('that is not a valid recovery key (check for typos)')
    print(f'decrypting {a.root} into {a.out}')
    files, problems = recover(a.root, a.out, rk, a.include_trash, a.copy_plain)
    print(f'{files} files recovered')
    for p in problems:
        print('problem:', p, file=sys.stderr)
    sys.exit(1 if problems else 0)


if __name__ == '__main__':
    main()
