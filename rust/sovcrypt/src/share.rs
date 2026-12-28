//! Cards, offers, accepts, grants and public links.

use crate::prim::{b64, h, kemopen, kemseal, key, pad, un_b64, Key, Reader, Rng};
use zeroize::Zeroizing;

const GRANT_PAD: usize = 256;

/// The key to one shared thing, with what's needed to use it.
pub struct Grant {
    pub dir: bool,
    /// The folder's key, or the file's.
    pub key: Key,
    /// A file's size (its header can't be opened with the file key alone).
    pub size: u64,
    pub name: String,
}

impl Grant {
    fn encode(&self) -> Zeroizing<Vec<u8>> {
        let mut m = Zeroizing::new(vec![self.dir as u8]);
        m.extend_from_slice(&*self.key);
        m.extend_from_slice(&self.size.to_le_bytes());
        m
    }

    fn ad(host: &str, guest: &str) -> Vec<u8> {
        format!("{host}\n{guest}").into_bytes()
    }

    pub fn seal(&self, pk: &[u8], host: &str, guest: &str, rng: Rng) -> Option<Vec<u8>> {
        let mut m = self.encode();
        m.extend_from_slice(&(self.name.len() as u16).to_le_bytes());
        m.extend_from_slice(self.name.as_bytes());
        kemseal(pk, "grant", &Grant::ad(host, guest), &pad(GRANT_PAD, &m), rng)
    }

    pub fn open(seed: &[u8; 32], host: &str, guest: &str, sealed: &[u8]) -> Option<Grant> {
        let m = kemopen(seed, "grant", &Grant::ad(host, guest), sealed)?;
        let mut r = Reader(&m);
        let (dir, k, size) = (r.u8()?, key(r.take(32)?)?, r.u64()?);
        let n = r.u16()?;
        let name = std::str::from_utf8(r.take(n)?).ok()?.to_string();
        (dir <= 1).then_some(Grant { dir: dir == 1, key: k, size, name })
    }

    /// The part of a public link after `#`.
    pub fn link(&self) -> Zeroizing<String> {
        let mut m = self.encode();
        m.extend_from_slice(self.name.as_bytes());
        Zeroizing::new(format!("2.{}", b64(&m)))
    }

    pub fn from_link(s: &str) -> Option<Grant> {
        let m = Zeroizing::new(un_b64(s.strip_prefix("2.")?)?);
        let mut r = Reader(&m);
        let (dir, k, size) = (r.u8()?, key(r.take(32)?)?, r.u64()?);
        let name = std::str::from_utf8(r.0).ok()?.to_string();
        (dir <= 1).then_some(Grant { dir: dir == 1, key: k, size, name })
    }
}

// What ships sign.  Each starts with its own title, so a signature on one
// can never pass for another.

pub fn card_text(ship: &str, life: u32, pk: &[u8]) -> Vec<u8> {
    [format!("sovnas card v2\n{ship}\n").as_bytes(), &life.to_le_bytes(), pk].concat()
}

pub fn offer_text(host: &str, guest: &str, life: u32, editor: bool, grant: &[u8]) -> Vec<u8> {
    let t = format!("sovnas offer v2\n{host}\n{guest}\n");
    [t.as_bytes(), &life.to_le_bytes(), &[editor as u8], &h::<32>(&[grant])].concat()
}

pub fn accept_text(guest: &str, host: &str, life: u32, grant: &[u8]) -> Vec<u8> {
    let t = format!("sovnas accept v2\n{guest}\n{host}\n");
    [t.as_bytes(), &life.to_le_bytes(), &h::<32>(&[grant])].concat()
}

/// Check a ship's Ed25519 signature against its networking key.
pub fn verify(sgn: &[u8], text: &[u8], sig: &[u8]) -> bool {
    let (Ok(k), Ok(s)) = (sgn.try_into(), sig.try_into()) else { return false };
    let Ok(k) = ed25519_dalek::VerifyingKey::from_bytes(k) else { return false };
    k.verify_strict(text, &ed25519_dalek::Signature::from_bytes(s)).is_ok()
}

/// 60 digits that two people can read to each other; the same on both sides.
pub fn security_code(a: (&str, &[u8]), b: (&str, &[u8])) -> String {
    let (a, b) = if a.0 <= b.0 { (a, b) } else { (b, a) };
    let d: [u8; 60] = h(&[b"sovnas code v2", a.0.as_bytes(), &[0], a.1, b.0.as_bytes(), &[0], b.1]);
    let g: Vec<String> = d
        .chunks(5)
        .map(|c| format!("{:05}", c.iter().fold(0u64, |v, &x| v << 8 | x as u64) % 100_000))
        .collect();
    g.join(" ")
}
