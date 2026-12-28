//! Primitives: the spec's KDF, MAC, H, XC, seal and kemseal.

use chacha20::cipher::{KeyIvInit, StreamCipher};
use chacha20::XChaCha20;
use subtle::ConstantTimeEq;
use x_wing::kem::{Decapsulate, Decapsulator, KeyExport, TryKeyInit};
use x_wing::{Ciphertext, DecapsulationKey, EncapsulationKey};
use zeroize::{Zeroize, Zeroizing};

/// A 32-byte secret, wiped when dropped.
pub type Key = Zeroizing<[u8; 32]>;

/// Where randomness comes from: fills the buffer, or panics.  There is no
/// error to return because there is nothing safe to do without it.
pub type Rng<'a> = &'a mut dyn FnMut(&mut [u8]);

pub const TAG: usize = 32;
pub const PK_LEN: usize = x_wing::ENCAPSULATION_KEY_SIZE;
pub const CT_LEN: usize = x_wing::CIPHERTEXT_SIZE;
/// What `kemseal` adds to a message.
pub const KEM_OVERHEAD: usize = CT_LEN + TAG;

pub fn random<const N: usize>(rng: Rng) -> [u8; N] {
    let mut b = [0u8; N];
    rng(&mut b);
    b
}

pub fn random_key(rng: Rng) -> Key {
    let mut k = Zeroizing::new([0u8; 32]);
    rng(&mut *k);
    k
}

pub fn key(b: &[u8]) -> Option<Key> {
    let mut k = Zeroizing::new([0u8; 32]);
    if b.len() != 32 {
        return None;
    }
    k.copy_from_slice(b);
    Some(k)
}

pub fn kdf(purpose: &str, material: &[u8]) -> Key {
    let mut ctx = String::from("sovnas 2026-12-28 v2 ");
    ctx.push_str(purpose);
    let mut h = blake3::Hasher::new_derive_key(&ctx);
    h.update(material);
    let mut out = Zeroizing::new([0u8; 32]);
    h.finalize_xof().fill(&mut *out);
    h.zeroize();
    out
}

pub fn mac(k: &[u8; 32], parts: &[&[u8]]) -> [u8; 32] {
    let mut h = blake3::Hasher::new_keyed(k);
    for p in parts {
        h.update(p);
    }
    let out = *h.finalize().as_bytes();
    h.zeroize();
    out
}

pub fn h<const N: usize>(parts: &[&[u8]]) -> [u8; N] {
    let mut hh = blake3::Hasher::new();
    for p in parts {
        hh.update(p);
    }
    let mut out = [0u8; N];
    hh.finalize_xof().fill(&mut out);
    out
}

pub fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && bool::from(a.ct_eq(b))
}

/// XChaCha20 in place, counter 0.
pub fn xc(k: &[u8; 32], nonce: &[u8; 24], buf: &mut [u8]) {
    XChaCha20::new(k.into(), nonce.into()).apply_keystream(buf);
}

// ------------------------------------------------------------------ seal ---

fn siv_tag(km: &[u8; 32], ad: &[u8], m: &[u8]) -> [u8; 32] {
    mac(km, &[&(ad.len() as u64).to_le_bytes(), ad, m])
}

fn siv_nonce(tag: &[u8]) -> [u8; 24] {
    tag[..24].try_into().unwrap()
}

/// Deterministic authenticated encryption.
pub fn seal(k: &[u8; 32], ad: &[u8], m: &[u8]) -> Vec<u8> {
    let (km, ke) = (kdf("siv mac", k), kdf("siv enc", k));
    let t = siv_tag(&km, ad, m);
    let mut out = Vec::with_capacity(TAG + m.len());
    out.extend_from_slice(&t);
    out.extend_from_slice(m);
    xc(&ke, &siv_nonce(&t), &mut out[TAG..]);
    out
}

pub fn open(k: &[u8; 32], ad: &[u8], sealed: &[u8]) -> Option<Zeroizing<Vec<u8>>> {
    if sealed.len() < TAG {
        return None;
    }
    let (km, ke) = (kdf("siv mac", k), kdf("siv enc", k));
    let (t, c) = sealed.split_at(TAG);
    let mut m = Zeroizing::new(c.to_vec());
    xc(&ke, &siv_nonce(t), &mut m);
    ct_eq(t, &siv_tag(&km, ad, &m)).then_some(m)
}

// --------------------------------------------------------------- kemseal ---

/// The public key for an X-Wing seed.
pub fn kem_public(seed: &[u8; 32]) -> Vec<u8> {
    let dk = DecapsulationKey::from(*seed);
    dk.encapsulation_key().to_bytes().to_vec()
}

fn kem_key(info: &str, ss: &[u8], pk: &[u8], ct: &[u8]) -> Key {
    let mut m = Zeroizing::new(Vec::with_capacity(96));
    m.extend_from_slice(ss);
    m.extend_from_slice(&h::<32>(&[pk]));
    m.extend_from_slice(&h::<32>(&[ct]));
    kdf(&format!("kem {info}"), &m)
}

/// Encrypt to a public key; `None` if it isn't a valid one.
pub fn kemseal(pk: &[u8], info: &str, ad: &[u8], m: &[u8], rng: Rng) -> Option<Vec<u8>> {
    let ek = EncapsulationKey::new_from_slice(pk).ok()?;
    let mut r = random::<64>(rng);
    let (ct, mut ss) = ek.encapsulate_deterministic(&r.into());
    r.zeroize();
    let k = kem_key(info, &ss, pk, &ct);
    ss.as_mut_slice().zeroize();
    let mut out = ct.to_vec();
    out.extend_from_slice(&seal(&k, ad, m));
    Some(out)
}

pub fn kemopen(seed: &[u8; 32], info: &str, ad: &[u8], sealed: &[u8]) -> Option<Zeroizing<Vec<u8>>> {
    if sealed.len() < KEM_OVERHEAD {
        return None;
    }
    let (c, body) = sealed.split_at(CT_LEN);
    let dk = DecapsulationKey::from(*seed);
    let ct = Ciphertext::try_from(c).ok()?;
    let mut ss = dk.decapsulate(&ct);
    let k = kem_key(info, &ss, &dk.encapsulation_key().to_bytes(), c);
    ss.as_mut_slice().zeroize();
    open(&k, ad, body)
}

// ------------------------------------------------------------- encodings ---

/// Zero-pad to a multiple of `k`, at least one.
pub fn pad(k: usize, m: &[u8]) -> Vec<u8> {
    let n = m.len().max(1).div_ceil(k) * k;
    let mut v = m.to_vec();
    v.resize(n, 0);
    v
}

const B32: &[u8; 32] = b"abcdefghijklmnopqrstuvwxyz234567";

pub fn b32(data: &[u8]) -> String {
    let mut out = String::with_capacity((data.len() * 8).div_ceil(5));
    let (mut acc, mut bits) = (0u32, 0);
    for &b in data {
        acc = (acc << 8) | b as u32;
        bits += 8;
        while bits >= 5 {
            bits -= 5;
            out.push(B32[(acc >> bits) as usize & 31] as char);
        }
    }
    if bits > 0 {
        out.push(B32[(acc << (5 - bits)) as usize & 31] as char);
    }
    out
}

/// Strict: rejects other characters, impossible lengths and stray bits.
pub fn un_b32(s: &str) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity(s.len() * 5 / 8);
    let (mut acc, mut bits) = (0u32, 0);
    for c in s.bytes() {
        let d = match c {
            b'a'..=b'z' => c - b'a',
            b'2'..=b'7' => c - b'2' + 26,
            _ => return None,
        };
        acc = (acc << 5) | d as u32;
        bits += 5;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
        }
    }
    (bits < 5 && acc & ((1 << bits) - 1) == 0).then_some(out)
}

const B64: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/// base64url without padding.
pub fn b64(data: &[u8]) -> String {
    let mut out = String::new();
    for c in data.chunks(3) {
        let v = (c[0] as u32) << 16 | (*c.get(1).unwrap_or(&0) as u32) << 8 | *c.get(2).unwrap_or(&0) as u32;
        for i in 0..=c.len() {
            out.push(B64[(v >> (18 - 6 * i)) as usize & 63] as char);
        }
    }
    out
}

pub fn un_b64(s: &str) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity(s.len() * 3 / 4);
    let (mut acc, mut bits) = (0u32, 0);
    for c in s.bytes() {
        let d = B64.iter().position(|&x| x == c)? as u32;
        acc = (acc << 6) | d;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
        }
    }
    (bits < 6 && acc & ((1 << bits) - 1) == 0).then_some(out)
}

pub fn hex(data: &[u8]) -> String {
    data.iter().map(|b| format!("{b:02x}")).collect()
}

/// A forward-only reader for the formats below.
pub struct Reader<'a>(pub &'a [u8]);

impl<'a> Reader<'a> {
    pub fn take(&mut self, n: usize) -> Option<&'a [u8]> {
        if n > self.0.len() {
            return None;
        }
        let (a, b) = self.0.split_at(n);
        self.0 = b;
        Some(a)
    }
    pub fn arr<const N: usize>(&mut self) -> Option<[u8; N]> {
        self.take(N)?.try_into().ok()
    }
    pub fn u8(&mut self) -> Option<u8> {
        Some(self.take(1)?[0])
    }
    pub fn u16(&mut self) -> Option<usize> {
        self.arr().map(|b| u16::from_le_bytes(b) as usize)
    }
    pub fn u32(&mut self) -> Option<u32> {
        self.arr().map(u32::from_le_bytes)
    }
    pub fn u64(&mut self) -> Option<u64> {
        self.arr().map(u64::from_le_bytes)
    }
    pub fn done(&self) -> bool {
        self.0.is_empty()
    }
}
