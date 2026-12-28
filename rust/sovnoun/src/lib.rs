//! The bridge to a ship: nouns as `%lick` sends them.
//!
//! A frame is `[0] ‖ LE32(length) ‖ jam([mark noun])`.  This is the only code
//! that knows that, so it can be swapped out (say, for Vere's C `pkg/ur`)
//! without touching the rest.
//!
//! Reading builds a flat arena, not a tree of pointers, so a hostile or huge
//! noun can't overflow the stack.  Writing doesn't build anything: jam is
//! pre-order, so `Jam` emits the bits as the caller walks its data, and file
//! contents are shifted into place eight bytes at a time.

#![forbid(unsafe_code)]

use std::io::{self, Read, Write};

/// The largest frame we'll take (a ship sends about 4 MiB at a time).
pub const MAX_FRAME: usize = 64 << 20;
/// The most cells we'll take in one noun.
const MAX_NODES: usize = 4 << 20;

// --------------------------------------------------------------- reading ---

#[derive(Clone, Copy)]
enum Node {
    Atom { at: usize, len: usize },
    Cell(u32, u32),
}

/// A decoded noun, and everything in it.
pub struct Nouns {
    bytes: Vec<u8>,
    nodes: Vec<Node>,
    root: u32,
}

/// A noun within `Nouns`.
#[derive(Clone, Copy)]
pub struct Noun<'a> {
    all: &'a Nouns,
    i: u32,
}

struct Bits<'a> {
    b: &'a [u8],
    at: usize,
}

impl Bits<'_> {
    fn len(&self) -> usize {
        self.b.len() * 8
    }
    fn bit(&mut self) -> Option<bool> {
        let r = *self.b.get(self.at / 8)? >> (self.at % 8) & 1 == 1;
        self.at += 1;
        Some(r)
    }
    fn small(&mut self, n: usize) -> Option<u64> {
        let mut v = 0;
        for i in 0..n {
            v |= (self.bit()? as u64) << i;
        }
        Some(v)
    }
    /// jam's self-describing length, then that many bits, as bytes without
    /// trailing zeros.
    fn rub(&mut self, out: &mut Vec<u8>) -> Option<(usize, usize)> {
        let mut c = 0;
        while !self.bit()? {
            c += 1;
            if c > 40 {
                return None;
            }
        }
        let start = out.len();
        if c == 0 {
            return Some((start, 0));
        }
        let n = 1usize.checked_shl(c as u32 - 1)? | self.small(c - 1)? as usize;
        if n > self.len() - self.at {
            return None;
        }
        let (mut i, s) = (self.at / 8, self.at % 8);
        let want = n.div_ceil(8);
        out.reserve(want);
        if s == 0 {
            out.extend_from_slice(&self.b[i..i + want]);
        } else {
            while out.len() - start + 8 <= want && i + 9 <= self.b.len() {
                let lo = u64::from_le_bytes(self.b[i..i + 8].try_into().unwrap());
                let v = lo >> s | (self.b[i + 8] as u64) << (64 - s);
                out.extend_from_slice(&v.to_le_bytes());
                i += 8;
            }
            while out.len() - start < want {
                let hi = *self.b.get(i + 1).unwrap_or(&0) as u16;
                out.push(((self.b[i] as u16 | hi << 8) >> s) as u8);
                i += 1;
            }
        }
        if n % 8 != 0 {
            *out.last_mut().unwrap() &= (1u16 << (n % 8)) as u8 - 1;
        }
        self.at += n;
        while out.len() > start && out.last() == Some(&0) {
            out.pop();
        }
        Some((start, out.len() - start))
    }
}

pub fn cue(jam: &[u8]) -> Option<Nouns> {
    let mut r = Bits { b: jam, at: 0 };
    let mut n = Nouns { bytes: Vec::new(), nodes: Vec::new(), root: 0 };
    // where each noun started, for back-references (in reading order, so sorted)
    let mut seen: Vec<(usize, u32)> = Vec::new();
    // cells waiting for their head, then their tail
    let mut open: Vec<(u32, Option<u32>)> = Vec::new();
    loop {
        if n.nodes.len() >= MAX_NODES {
            return None;
        }
        let at = r.at;
        let mut done = if !r.bit()? {
            let (at_b, len) = r.rub(&mut n.bytes)?;
            n.nodes.push(Node::Atom { at: at_b, len });
            let i = n.nodes.len() as u32 - 1;
            seen.push((at, i));
            i
        } else if !r.bit()? {
            n.nodes.push(Node::Cell(0, 0));
            let i = n.nodes.len() as u32 - 1;
            seen.push((at, i));
            open.push((i, None));
            continue;
        } else {
            let keep = n.bytes.len();
            let (at_b, len) = r.rub(&mut n.bytes)?;
            if len > 8 {
                return None;
            }
            let v = n.bytes[at_b..].iter().rev().fold(0u64, |v, &b| v << 8 | b as u64) as usize;
            n.bytes.truncate(keep);
            let i = seen[seen.binary_search_by_key(&v, |s| s.0).ok()?].1;
            // a cell can't contain itself
            if open.iter().any(|o| o.0 == i) {
                return None;
            }
            i
        };
        loop {
            match open.last_mut() {
                None => {
                    n.root = done;
                    return Some(n);
                }
                Some((_, h @ None)) => {
                    *h = Some(done);
                    break;
                }
                Some(&mut (i, Some(h))) => {
                    n.nodes[i as usize] = Node::Cell(h, done);
                    open.pop();
                    done = i;
                }
            }
        }
    }
}

impl Nouns {
    pub fn root(&self) -> Noun<'_> {
        Noun { all: self, i: self.root }
    }
}

impl<'a> Noun<'a> {
    pub fn cell(self) -> Option<(Noun<'a>, Noun<'a>)> {
        match self.all.nodes[self.i as usize] {
            Node::Cell(h, t) => Some((Noun { all: self.all, i: h }, Noun { all: self.all, i: t })),
            Node::Atom { .. } => None,
        }
    }
    /// `[a b c …]` as an array of N, the last taking the rest.
    pub fn tuple<const N: usize>(self) -> Option<[Noun<'a>; N]> {
        let mut out = [self; N];
        for i in 0..N - 1 {
            let (h, t) = out[i].cell()?;
            out[i] = h;
            out[i + 1] = t;
        }
        Some(out)
    }
    /// An atom's bytes, low byte first, without trailing zeros.
    pub fn atom(self) -> Option<&'a [u8]> {
        match self.all.nodes[self.i as usize] {
            Node::Atom { at, len } => Some(&self.all.bytes[at..at + len]),
            Node::Cell(..) => None,
        }
    }
    pub fn int(self) -> Option<u64> {
        let a = self.atom()?;
        (a.len() <= 8).then(|| a.iter().rev().fold(0, |v, &b| v << 8 | b as u64))
    }
    pub fn cord(self) -> Option<&'a str> {
        std::str::from_utf8(self.atom()?).ok()
    }
    /// A loobean: 0 is yes.
    pub fn yes(self) -> Option<bool> {
        match self.int()? {
            0 => Some(true),
            1 => Some(false),
            _ => None,
        }
    }
    /// `[p=@ud q=@]`: p bytes, with the zeros an atom drops put back.
    pub fn octs(self) -> Option<Vec<u8>> {
        let (p, q) = self.cell()?;
        let (n, q) = (p.int()? as usize, q.atom()?);
        if q.len() > n || n > MAX_FRAME {
            return None;
        }
        let mut v = Vec::with_capacity(n);
        v.extend_from_slice(q);
        v.resize(n, 0);
        Some(v)
    }
    pub fn unit(self) -> Option<Option<Noun<'a>>> {
        match self.cell() {
            None => (self.int()? == 0).then_some(None),
            Some((z, n)) => (z.int()? == 0).then_some(Some(n)),
        }
    }
    pub fn list(self) -> Option<Vec<Noun<'a>>> {
        let (mut n, mut out) = (self, vec![]);
        while let Some((h, t)) = n.cell() {
            out.push(h);
            n = t;
        }
        (n.int()? == 0).then_some(out)
    }
}

// --------------------------------------------------------------- writing ---

/// Emits jam bits.  Call `cell` and then write the head and the tail; the
/// caller is responsible for writing exactly one noun.
#[derive(Default)]
pub struct Jam {
    out: Vec<u8>,
    /// Bits used in the last byte of `out` (0 = all of them, or none yet).
    used: u32,
}

fn width(v: u64) -> u32 {
    64 - v.leading_zeros()
}

impl Jam {
    fn bits(&mut self, v: u64, n: u32) {
        let (mut v, mut n) = (v, n);
        while n > 0 {
            if self.used == 0 {
                self.out.push(0);
            }
            let k = (8 - self.used).min(n);
            let part = (v & ((1 << k) - 1)) as u8;
            *self.out.last_mut().unwrap() |= part << self.used;
            self.used = (self.used + k) % 8;
            v = v.checked_shr(k).unwrap_or(0);
            n -= k;
        }
    }
    fn mat(&mut self, len: u64) {
        let c = width(len);
        self.bits(0, c);
        self.bits(1, 1);
        self.bits(len & ((1 << (c - 1)) - 1), c - 1);
    }
    pub fn cell(&mut self) -> &mut Jam {
        self.bits(1, 2);
        self
    }
    pub fn int(&mut self, v: u64) -> &mut Jam {
        self.bits(0, 1);
        if v == 0 {
            self.bits(1, 1);
        } else {
            self.mat(width(v) as u64);
            self.bits(v, width(v));
        }
        self
    }
    pub fn yes(&mut self, y: bool) -> &mut Jam {
        self.int(!y as u64)
    }
    /// An atom from its bytes, low byte first.
    pub fn atom(&mut self, b: &[u8]) -> &mut Jam {
        let n = b.iter().rposition(|&x| x != 0).map_or(0, |i| i + 1);
        let b = &b[..n];
        self.bits(0, 1);
        let Some(&top) = b.last() else {
            self.bits(1, 1);
            return self;
        };
        let top_bits = 8 - top.leading_zeros();
        self.mat((n as u64 - 1) * 8 + top_bits as u64);
        let s = self.used;
        if s == 0 {
            self.out.extend_from_slice(&b[..n - 1]);
        } else {
            self.out.reserve(n + 1);
            let mut carry = (self.out.pop().unwrap()) as u64;
            let mut w = b[..n - 1].chunks_exact(8);
            for c in &mut w {
                let v = u64::from_le_bytes(c.try_into().unwrap());
                self.out.extend_from_slice(&(v << s | carry).to_le_bytes());
                carry = v >> (64 - s);
            }
            for &x in w.remainder() {
                let v = (x as u64) << s | carry;
                self.out.push(v as u8);
                carry = v >> 8;
            }
            self.out.push(carry as u8);
        }
        self.bits(top as u64, top_bits);
        self
    }
    pub fn cord(&mut self, s: &str) -> &mut Jam {
        self.atom(s.as_bytes())
    }
    pub fn octs(&mut self, b: &[u8]) -> &mut Jam {
        self.cell().int(b.len() as u64).atom(b)
    }
    pub fn unit<T>(&mut self, v: Option<T>, f: impl FnOnce(&mut Jam, T)) -> &mut Jam {
        match v {
            None => {
                self.int(0);
            }
            Some(v) => {
                self.cell().int(0);
                f(self, v);
            }
        }
        self
    }
    pub fn list<T>(&mut self, items: impl IntoIterator<Item = T>, mut f: impl FnMut(&mut Jam, T)) -> &mut Jam {
        for x in items {
            self.cell();
            f(self, x);
        }
        self.int(0)
    }
    pub fn finish(self) -> Vec<u8> {
        self.out
    }
}

// --------------------------------------------------------------- framing ---

pub fn read_frame(r: &mut impl Read) -> io::Result<Vec<u8>> {
    let mut h = [0u8; 5];
    r.read_exact(&mut h)?;
    let n = u32::from_le_bytes(h[1..].try_into().unwrap()) as usize;
    if h[0] != 0 || n > MAX_FRAME {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "bad frame from the ship"));
    }
    let mut b = vec![0; n];
    r.read_exact(&mut b)?;
    Ok(b)
}

pub fn write_frame(w: &mut impl Write, jam: &[u8]) -> io::Result<()> {
    let mut h = [0u8; 5];
    h[1..].copy_from_slice(&(jam.len() as u32).to_le_bytes());
    w.write_all(&h)?;
    w.write_all(jam)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn jam(f: impl FnOnce(&mut Jam)) -> Vec<u8> {
        let mut j = Jam::default();
        f(&mut j);
        j.finish()
    }

    #[test]
    fn known_jams() {
        // (jam 0) = 2, (jam 1) = 12, (jam [0 0]) = 41, (jam 'abc')…
        assert_eq!(jam(|j| { j.int(0); }), [2]);
        assert_eq!(jam(|j| { j.int(1); }), [12]);
        assert_eq!(jam(|j| { j.cell().int(0).int(0); }), [41]);
        assert_eq!(jam(|j| { j.int(1 << 63); }), jam(|j| { j.atom(&[0, 0, 0, 0, 0, 0, 0, 128]); }));
    }

    #[test]
    fn roundtrip_at_every_shift() {
        for lead in 0..40u32 {
            for n in [0usize, 1, 7, 8, 9, 15, 16, 17, 100, 4099] {
                let d: Vec<u8> = (0..n).map(|i| (i as u32 * 31 + lead) as u8).collect();
                let b = jam(|j| {
                    // the leading atoms move the data to every bit offset
                    j.cell().int((1u64 << lead) - 1).cell().octs(&d).cell().cord("mark").int(7);
                });
                let c = cue(&b).unwrap();
                let [a, o, m, s] = c.root().tuple().unwrap();
                assert_eq!(a.int().unwrap(), (1 << lead) - 1);
                assert_eq!(o.octs().unwrap(), d, "lead {lead} n {n}");
                assert_eq!((m.cord().unwrap(), s.int().unwrap()), ("mark", 7));
            }
        }
    }

    #[test]
    fn back_references() {
        // (jam [3 3]) shares the second 3: 0b 11 ref, then rub(2)
        // built by hand as jam does it: cell, atom 3 at bit 2, ref to 2
        let mut j = Jam::default();
        j.cell().int(0xffff_ffff);
        j.bits(3, 2);
        j.mat(2);
        j.bits(2, 2);
        let b = j.finish();
        let c = cue(&b).unwrap();
        let (h, t) = c.root().cell().unwrap();
        assert_eq!((h.int(), t.int()), (Some(0xffff_ffff), Some(0xffff_ffff)));
    }

    #[test]
    fn hostile_input_is_refused_not_fatal() {
        // endless cells, truncated atoms, self-reference, absurd lengths
        assert!(cue(&[0x55; 1000]).is_none());
        assert!(cue(&[]).is_none() && cue(&[0]).is_none() && cue(&[0; 64]).is_none());
        let mut j = Jam::default();
        j.cell();
        j.bits(3, 2);
        j.bits(1, 1); // a reference to bit 0: the cell we're inside
        assert!(cue(&j.finish()).is_none());
        let mut seed = 1u32;
        for n in 0..20_000 {
            let b: Vec<u8> = (0..n % 60)
                .map(|_| {
                    seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
                    (seed >> 24) as u8
                })
                .collect();
            if let Some(c) = cue(&b) {
                let _ = (c.root().octs(), c.root().list().map(|l| l.len()), c.root().unit().is_some());
            }
        }
        // a million-deep noun neither overflows on read nor on drop
        let mut j = Jam::default();
        for _ in 0..1_000_000 {
            j.cell().int(0);
        }
        j.int(0);
        assert_eq!(cue(&j.finish()).unwrap().root().list().unwrap().len(), 1_000_000);
    }
}
