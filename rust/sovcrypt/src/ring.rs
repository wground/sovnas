//! The keyring: the account key, sealed once for every way in.

use crate::prim::{
    b32, ct_eq, h, kdf, kem_public, kemopen, kemseal, key, mac, open, pad, random, seal, un_b32, Key, Reader, Rng,
    KEM_OVERHEAD, PK_LEN,
};
use zeroize::Zeroizing;

pub const RECOVERY: u8 = 1;
pub const PASSPHRASE: u8 = 2;
pub const DEVICE: u8 = 3;
/// No sane keyring is bigger (about 100 slots).
pub const MAX: usize = 1 << 18;

const HEAD: usize = 28;
const LABEL_PAD: usize = 16;

/// The account key, and everything that comes straight from it.
pub struct Account(pub Key);

impl Account {
    pub fn new(rng: Rng) -> Account {
        Account(crate::prim::random_key(rng))
    }
    pub fn volume(&self) -> Key {
        kdf("volume", &*self.0)
    }
    pub fn kem_seed(&self) -> Key {
        kdf("kem", &*self.0)
    }
    pub fn public(&self) -> Vec<u8> {
        kem_public(&self.kem_seed())
    }
    /// Seal or open the client's own notes; `id` is the keyring's.
    pub fn seal_book(&self, id: &[u8; 16], json: &[u8]) -> Vec<u8> {
        let mut out = b"SVNB\x02\0\0\0".to_vec();
        out.extend_from_slice(&seal(&kdf("book", &*self.0), &[b"SVNB", &id[..]].concat(), &pad(1024, json)));
        out
    }
    pub fn open_book(&self, id: &[u8; 16], b: &[u8]) -> Option<Zeroizing<Vec<u8>>> {
        let body = b.strip_prefix(b"SVNB\x02\0\0\0")?;
        let mut m = open(&kdf("book", &*self.0), &[b"SVNB", &id[..]].concat(), body)?;
        while m.last() == Some(&0) {
            m.pop();
        }
        Some(m)
    }
}

/// How a passphrase is stretched; kept in its slot.
#[derive(Clone, Copy, PartialEq, Debug)]
pub struct Stretch {
    pub kib: u32,
    pub passes: u32,
    pub lanes: u8,
    pub salt: [u8; 16],
}

impl Stretch {
    pub fn new(rng: Rng) -> Stretch {
        Stretch { kib: 256 * 1024, passes: 3, lanes: 1, salt: random(rng) }
    }
    pub fn encode(&self) -> Vec<u8> {
        [&self.kib.to_le_bytes()[..], &self.passes.to_le_bytes(), &[self.lanes], &self.salt].concat()
    }
    pub fn decode(p: &[u8]) -> Option<Stretch> {
        let mut r = Reader(p);
        let s = Stretch { kib: r.u32()?, passes: r.u32()?, lanes: r.u8()?, salt: r.arr()? };
        // refuse settings that are pointless, or that would hang the reader
        let ok = (19 * 1024..=1024 * 1024).contains(&s.kib) && (1..=16).contains(&s.passes) && (1..=8).contains(&s.lanes);
        (r.done() && ok).then_some(s)
    }
    /// The X-Wing seed for a passphrase (already NFKC).  Slow on purpose.
    pub fn seed(&self, passphrase: &str) -> Option<Key> {
        let p = argon2::Params::new(self.kib, self.passes, self.lanes as u32, Some(32)).ok()?;
        let a = argon2::Argon2::new(argon2::Algorithm::Argon2id, argon2::Version::V0x13, p);
        let mut out = Zeroizing::new([0u8; 32]);
        a.hash_password_into(passphrase.as_bytes(), &self.salt, &mut *out).ok()?;
        Some(kdf("passphrase", &*out))
    }
}

pub fn recovery_seed(rk: &[u8; 32]) -> Key {
    kdf("recovery", rk)
}

pub fn device_seed(secret: &[u8; 32]) -> Key {
    kdf("device", secret)
}

#[derive(Clone)]
pub struct Slot {
    pub kind: u8,
    pub sid: [u8; 8],
    pub created: u64,
    pub params: Vec<u8>,
    spk: Vec<u8>,
    sealed: Vec<u8>,
    label: Vec<u8>,
}

fn slot_ad(id: &[u8; 16], kind: u8, sid: &[u8; 8], params: &[u8]) -> Vec<u8> {
    [&b"SVNK"[..], id, &[kind], sid, params].concat()
}

impl Slot {
    /// A new way in, for the secret behind `seed`.
    pub fn new(ring: &Ring, ak: &Account, kind: u8, seed: &[u8; 32], params: &[u8], label: &str, now: u64, rng: Rng) -> Slot {
        let mut s = Slot {
            kind,
            sid: random(rng),
            created: now,
            params: params.to_vec(),
            spk: kem_public(seed),
            sealed: vec![],
            label: vec![],
        };
        s.reseal(ring, ak, label, rng);
        s
    }

    fn reseal(&mut self, ring: &Ring, ak: &Account, label: &str, rng: Rng) {
        let ad = slot_ad(&ring.id, self.kind, &self.sid, &self.params);
        self.sealed = kemseal(&self.spk, "slot", &ad, &*ak.0, rng).expect("slot keys are checked when read");
        self.label = seal(&kdf("labels", &*ak.0), &self.sid, &pad(LABEL_PAD, label.as_bytes()));
    }

    pub fn label(&self, ak: &Account) -> Option<String> {
        let m = open(&kdf("labels", &*ak.0), &self.sid, &self.label)?;
        let end = m.iter().rposition(|&b| b != 0).map_or(0, |i| i + 1);
        String::from_utf8(m[..end].to_vec()).ok()
    }

    fn encode(&self) -> Vec<u8> {
        let mut b = vec![];
        b.extend_from_slice(&self.sid);
        b.extend_from_slice(&self.created.to_le_bytes());
        b.extend_from_slice(&(self.params.len() as u16).to_le_bytes());
        b.extend_from_slice(&self.params);
        b.extend_from_slice(&self.spk);
        b.extend_from_slice(&self.sealed);
        b.extend_from_slice(&(self.label.len() as u16).to_le_bytes());
        b.extend_from_slice(&self.label);
        [&[self.kind][..], &(b.len() as u16).to_le_bytes(), &b].concat()
    }

    fn decode(kind: u8, body: &[u8]) -> Option<Slot> {
        let mut r = Reader(body);
        let sid = r.arr()?;
        let created = r.u64()?;
        let n = r.u16()?;
        let params = r.take(n)?.to_vec();
        let spk = r.take(PK_LEN)?.to_vec();
        let sealed = r.take(KEM_OVERHEAD + 32)?.to_vec();
        let n = r.u16()?;
        let label = r.take(n)?.to_vec();
        r.done().then_some(Slot { kind, sid, created, params, spk, sealed, label })
    }
}

#[derive(Clone)]
pub struct Ring {
    pub id: [u8; 16],
    pub epoch: u32,
    pub pk: Vec<u8>,
    pub slots: Vec<Slot>,
    /// The old account key under the new one, while keys are being replaced.
    prev: Vec<u8>,
}

impl Ring {
    /// An empty keyring; add at least one slot before encoding it.
    pub fn new(ak: &Account, rng: Rng) -> Ring {
        Ring { id: random(rng), epoch: 0, pk: ak.public(), slots: vec![], prev: vec![] }
    }

    fn body(&self) -> Vec<u8> {
        let mut b = b"SVNK\x02\0\0\0".to_vec();
        b.extend_from_slice(&self.id);
        b.extend_from_slice(&self.epoch.to_le_bytes());
        debug_assert_eq!(b.len(), HEAD);
        b.extend_from_slice(&self.pk);
        b.push(self.slots.len() as u8);
        for s in &self.slots {
            b.extend_from_slice(&s.encode());
        }
        b.extend_from_slice(&(self.prev.len() as u16).to_le_bytes());
        b.extend_from_slice(&self.prev);
        b
    }

    /// The bytes to store.  Every write is a new epoch.
    pub fn encode(&mut self, ak: &Account) -> Vec<u8> {
        assert!(!self.slots.is_empty() && self.slots.len() < 256, "a keyring needs a way in");
        self.epoch += 1;
        let mut b = self.body();
        b.extend_from_slice(&mac(&kdf("keyring mac", &*ak.0), &[&b]));
        b
    }

    /// Reads the structure only; nothing in it is trusted until `unlock`.
    pub fn decode(b: &[u8]) -> Option<Ring> {
        if b.len() > MAX || b.len() < HEAD + 32 {
            return None;
        }
        let mut r = Reader(&b[..b.len() - 32]);
        if r.take(8)? != b"SVNK\x02\0\0\0" {
            return None;
        }
        let id = r.arr()?;
        let epoch = r.u32()?;
        let pk = r.take(PK_LEN)?.to_vec();
        let mut slots = vec![];
        for _ in 0..r.u8()? {
            let kind = r.u8()?;
            let n = r.u16()?;
            slots.push(Slot::decode(kind, r.take(n)?)?);
        }
        let n = r.u16()?;
        let prev = r.take(n)?.to_vec();
        r.done().then_some(Ring { id, epoch, pk, slots, prev })
    }

    /// Is this account key the one behind these bytes, untouched?
    pub fn verify(b: &[u8], ak: &Account) -> bool {
        let Some(ring) = Ring::decode(b) else { return false };
        let (body, tag) = b.split_at(b.len() - 32);
        ct_eq(&ring.pk, &ak.public()) && ct_eq(tag, &mac(&kdf("keyring mac", &*ak.0), &[body]))
    }

    /// Open the keyring with the seed of any slot of this kind.
    pub fn unlock(b: &[u8], kind: u8, seed: &[u8; 32]) -> Option<(Ring, Account, [u8; 8])> {
        let ring = Ring::decode(b)?;
        for s in ring.slots.iter().filter(|s| s.kind == kind) {
            let ad = slot_ad(&ring.id, s.kind, &s.sid, &s.params);
            let Some(ak) = kemopen(seed, "slot", &ad, &s.sealed).and_then(|m| key(&m)) else { continue };
            let ak = Account(ak);
            if Ring::verify(b, &ak) {
                let sid = s.sid;
                return Some((ring, ak, sid));
            }
        }
        None
    }

    /// The account key this one is replacing, if that isn't finished.
    pub fn previous(&self, ak: &Account) -> Option<Account> {
        if self.prev.is_empty() {
            return None;
        }
        let m = open(&kdf("previous", &*ak.0), &[b"SVNK", &self.id[..]].concat(), &self.prev)?;
        Some(Account(key(&m)?))
    }

    pub fn replacing(&self) -> bool {
        !self.prev.is_empty()
    }

    pub fn finish_replacing(&mut self) {
        self.prev.clear();
    }

    /// Start using a new account key, for every slot `keep` says yes to.
    /// The caller must have unlocked `self`, which checked the MAC: that's
    /// what guarantees the slots' public keys are really ours.
    pub fn replace(&self, old: &Account, keep: &dyn Fn(&Slot) -> bool, rng: Rng) -> (Ring, Account) {
        let ak = Account::new(rng);
        let mut ring = Ring { id: self.id, epoch: self.epoch, pk: ak.public(), slots: vec![], prev: vec![] };
        for s in self.slots.iter().filter(|s| keep(s)) {
            let mut n = s.clone();
            let label = s.label(old).unwrap_or_default();
            n.reseal(&ring, &ak, &label, rng);
            ring.slots.push(n);
        }
        ring.prev = seal(&kdf("previous", &*ak.0), &[b"SVNK", &self.id[..]].concat(), &*old.0);
        (ring, ak)
    }
}

// ---------------------------------------------------------- recovery key ---

/// `RK` and two check bytes, in groups of five: ABCDE-FGHIJ-…
pub fn recovery_text(rk: &[u8; 32]) -> Zeroizing<String> {
    let t = b32(&[&rk[..], &h::<2>(&[rk])].concat()).to_uppercase();
    let groups: Vec<&str> = (0..t.len()).step_by(5).map(|i| &t[i..(i + 5).min(t.len())]).collect();
    Zeroizing::new(groups.join("-"))
}

pub fn parse_recovery(text: &str) -> Option<Key> {
    let t: String = text.chars().filter(|c| !c.is_whitespace() && *c != '-').collect();
    let b = Zeroizing::new(un_b32(&t.to_lowercase())?);
    if b.len() != 34 || !ct_eq(&b[32..], &h::<2>(&[&b[..32]])) {
        return None;
    }
    key(&b[..32])
}
