//! Folder records (`.sovnas-dir`): a folder's own key, wrapped.

use crate::prim::{kdf, kemopen, kemseal, key, open, pad, seal, Key, Reader, Rng, KEM_OVERHEAD, TAG};
use zeroize::Zeroizing;

const PLAIN: usize = 88;
const PREV: usize = 64;
const ORIGIN_PAD: usize = 256;
pub const MAX: usize = 8 + KEM_OVERHEAD + 16 * ORIGIN_PAD;

pub struct Dir {
    pub dk: Key,
    pub bind: [u8; 16],
    /// The old key, while this folder's keys are being replaced.
    pub prev: Option<Key>,
}

pub struct Arrival {
    pub dk: Key,
    /// When it was made (unix ms).
    pub time: u64,
    /// Where it came from, for the trash; may be empty.
    pub origin: String,
}

fn pre(flags: u8) -> [u8; 8] {
    [b'S', b'V', b'N', b'D', 2, flags, 0, 0]
}

pub fn is_record(r: &[u8]) -> bool {
    r.len() >= PLAIN && r[..5] == *b"SVND\x02" && r[5] <= 2 && r[6..8] == [0, 0]
}

pub fn is_sealed(r: &[u8]) -> bool {
    is_record(r) && r[5] == 2
}

/// `pk` is the parent folder's key (the volume key, for the root).
pub fn wrap(pk: &[u8; 32], dk: &[u8; 32], bind: &[u8; 16], prev: Option<&[u8; 32]>) -> Vec<u8> {
    let pre = pre(prev.is_some() as u8);
    let mut m = Zeroizing::new([0u8; 48]);
    m[..32].copy_from_slice(dk);
    m[32..].copy_from_slice(bind);
    let mut out = pre.to_vec();
    out.extend_from_slice(&seal(&kdf("folder keys", pk), &pre, &*m));
    if let Some(old) = prev {
        out.extend_from_slice(&seal(&kdf("previous", dk), &pre, old));
    }
    out
}

pub fn unwrap(pk: &[u8; 32], rec: &[u8]) -> Option<Dir> {
    let want = match rec.get(5)? {
        0 => PLAIN,
        1 => PLAIN + PREV,
        _ => return None,
    };
    if !is_record(rec) || rec.len() != want {
        return None;
    }
    let (pre, body) = rec.split_at(8);
    let m = open(&kdf("folder keys", pk), pre, &body[..PLAIN - 8])?;
    let mut r = Reader(&m);
    let dk = key(r.take(32)?)?;
    let bind = r.arr()?;
    let prev = if want > PLAIN { Some(key(&open(&kdf("previous", &*dk), pre, &body[PLAIN - 8..])?)?) } else { None };
    Some(Dir { dk, bind, prev })
}

/// A record anyone can make and only the owner of `pk` can open.
pub fn wrap_sealed(pk: &[u8], a: &Arrival, rng: Rng) -> Option<Vec<u8>> {
    let o = a.origin.as_bytes();
    if o.len() > 15 * ORIGIN_PAD {
        return None;
    }
    let pre = pre(2);
    let mut m = Zeroizing::new(a.dk.to_vec());
    m.extend_from_slice(&a.time.to_le_bytes());
    m.extend_from_slice(&(o.len() as u16).to_le_bytes());
    m.extend_from_slice(o);
    let mut out = pre.to_vec();
    out.extend_from_slice(&kemseal(pk, "arrival", &pre, &pad(ORIGIN_PAD, &m), rng)?);
    Some(out)
}

pub fn unwrap_sealed(seed: &[u8; 32], rec: &[u8]) -> Option<Arrival> {
    if !is_sealed(rec) || rec.len() < 8 + KEM_OVERHEAD + TAG {
        return None;
    }
    let (pre, body) = rec.split_at(8);
    let m = kemopen(seed, "arrival", pre, body)?;
    let mut r = Reader(&m);
    let dk = key(r.take(32)?)?;
    let time = r.u64()?;
    let n = r.u16()?;
    let origin = std::str::from_utf8(r.take(n)?).ok()?.to_string();
    Some(Arrival { dk, time, origin })
}
