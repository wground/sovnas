//! Files: a 112-byte header, then independently authenticated blocks.

use crate::prim::{ct_eq, kdf, key, mac, open, seal, xc, Key, Reader, TAG};

pub const HEAD: usize = 112;
/// log2 of the block size in new files.
pub const LB: u8 = 16;
pub const MIN_PADDED: u64 = 4096;
const PRE: usize = 24;

pub struct Head {
    pub lb: u8,
    pub nonce: [u8; 16],
    pub fk: Key,
    pub size: u64,
    pub bind: [u8; 16],
}

/// Contents are padded to this many bytes, which hides all but the size's
/// magnitude and top few bits (Padmé), at a cost of at most 12%.
pub fn padded(size: u64) -> u64 {
    if size <= MIN_PADDED {
        return MIN_PADDED;
    }
    let e = 63 - size.leading_zeros() as u64;
    let s = 64 - e.leading_zeros() as u64;
    let mask = (1u64 << e.saturating_sub(s)) - 1;
    size.saturating_add(mask) & !mask
}

pub fn blocks(lb: u8, padded: u64) -> u64 {
    padded.div_ceil(1 << lb).max(1)
}

pub fn stored_size(lb: u8, size: u64) -> u64 {
    let p = padded(size);
    HEAD as u64 + p + TAG as u64 * blocks(lb, p)
}

/// Where block `i` starts in the stored file.
pub fn block_at(lb: u8, i: u64) -> u64 {
    HEAD as u64 + i * ((1u64 << lb) + TAG as u64)
}

pub fn is_file(head: &[u8]) -> bool {
    head.len() >= HEAD && head[..5] == *b"SVNF\x02" && (6..=24).contains(&head[5]) && head[6..8] == [0, 0]
}

pub fn seal_head(dk: &[u8; 32], hd: &Head) -> [u8; HEAD] {
    let mut out = [0u8; HEAD];
    out[..5].copy_from_slice(b"SVNF\x02");
    out[5] = hd.lb;
    out[8..PRE].copy_from_slice(&hd.nonce);
    let mut m = zeroize::Zeroizing::new([0u8; 56]);
    m[..32].copy_from_slice(&*hd.fk);
    m[32..40].copy_from_slice(&hd.size.to_le_bytes());
    m[40..].copy_from_slice(&hd.bind);
    let sealed = seal(&kdf("file keys", dk), &out[..PRE], &*m);
    out[PRE..].copy_from_slice(&sealed);
    out
}

pub fn open_head(dk: &[u8; 32], head: &[u8]) -> Option<Head> {
    if !is_file(head) {
        return None;
    }
    let m = open(&kdf("file keys", dk), &head[..PRE], &head[PRE..HEAD])?;
    let mut r = Reader(&m);
    let hd = Head {
        lb: head[5],
        nonce: head[8..PRE].try_into().ok()?,
        fk: key(r.take(32)?)?,
        size: r.u64()?,
        bind: r.arr()?,
    };
    r.done().then_some(hd)
}

/// A file's block keys, and its shape.
pub struct Blocks {
    enc: Key,
    mac: Key,
    nonce: [u8; 16],
    pub lb: u8,
    pub size: u64,
    pub count: u64,
}

impl Blocks {
    pub fn new(fk: &[u8; 32], nonce: [u8; 16], lb: u8, size: u64) -> Blocks {
        Blocks {
            enc: kdf("block enc", fk),
            mac: kdf("block mac", fk),
            nonce,
            lb,
            size,
            count: blocks(lb, padded(size)),
        }
    }

    pub fn of(h: &Head) -> Blocks {
        Blocks::new(&h.fk, h.nonce, h.lb, h.size)
    }

    fn bs(&self) -> usize {
        1 << self.lb
    }

    fn nonce_of(&self, i: u64) -> [u8; 24] {
        let mut n = [0u8; 24];
        n[..16].copy_from_slice(&self.nonce);
        n[16..].copy_from_slice(&i.to_le_bytes());
        n
    }

    fn tag(&self, i: u64, c: &[u8]) -> [u8; 32] {
        mac(&self.mac, &[&i.to_le_bytes(), &[(i + 1 == self.count) as u8], c])
    }

    /// Bytes of padded plaintext in block `i`.
    fn len_of(&self, i: u64) -> usize {
        (padded(self.size) - i * self.bs() as u64).min(self.bs() as u64) as usize
    }

    /// Encrypt block `i` in place and return its tag.
    pub fn seal(&self, i: u64, buf: &mut [u8]) -> [u8; 32] {
        assert!(i < self.count && buf.len() == self.len_of(i), "bad block");
        xc(&self.enc, &self.nonce_of(i), buf);
        self.tag(i, buf)
    }

    /// Decrypt stored blocks starting at block `first`, compacting the
    /// plaintext to the front of `buf`; returns its length.  Padding is
    /// cut off, so the result is contents only.
    pub fn open(&self, first: u64, buf: &mut [u8]) -> Option<usize> {
        let (mut i, mut at, mut out) = (first, 0, 0);
        while at < buf.len() {
            if i >= self.count {
                return None;
            }
            let n = self.len_of(i);
            if buf.len() - at < n + TAG {
                return None;
            }
            let t = self.tag(i, &buf[at..at + n]);
            if !ct_eq(&t, &buf[at + n..at + n + TAG]) {
                return None;
            }
            xc(&self.enc, &self.nonce_of(i), &mut buf[at..at + n]);
            buf.copy_within(at..at + n, out);
            at += n + TAG;
            out += n;
            i += 1;
        }
        let left = self.size.saturating_sub(first * self.bs() as u64);
        Some(out.min(left.min(usize::MAX as u64) as usize))
    }
}

/// Encrypts a stream of known size into stored blocks (without the header).
pub struct Sealer {
    b: Blocks,
    i: u64,
    taken: u64,
    buf: Vec<u8>,
}

impl Sealer {
    pub fn new(b: Blocks) -> Sealer {
        let cap = b.bs() + TAG;
        Sealer { b, i: 0, taken: 0, buf: Vec::with_capacity(cap) }
    }

    fn flush(&mut self, out: &mut Vec<u8>) {
        let t = self.b.seal(self.i, &mut self.buf);
        out.extend_from_slice(&self.buf);
        out.extend_from_slice(&t);
        self.buf.clear();
        self.i += 1;
    }

    /// Take more contents; `false` if that's more than the size promised.
    pub fn push(&mut self, mut data: &[u8], out: &mut Vec<u8>) -> bool {
        if self.taken + data.len() as u64 > self.b.size {
            return false;
        }
        self.taken += data.len() as u64;
        while !data.is_empty() {
            let n = (self.b.len_of(self.i) - self.buf.len()).min(data.len());
            self.buf.extend_from_slice(&data[..n]);
            data = &data[n..];
            if self.buf.len() == self.b.len_of(self.i) {
                self.flush(out);
            }
        }
        true
    }

    /// Once everything is pushed: write some of what's left (padding), at
    /// least a block at a time.  `None` when the file is complete, or if
    /// contents are still missing.
    pub fn finish(&mut self, out: &mut Vec<u8>) -> Option<()> {
        if self.taken != self.b.size || self.i >= self.b.count {
            return None;
        }
        self.buf.resize(self.b.len_of(self.i), 0);
        self.flush(out);
        Some(())
    }

    pub fn complete(&self) -> bool {
        self.i == self.b.count
    }
}
