//! sovcrypt for browsers.
//!
//! One entry point, `call(op, input)`, and a table of secrets.  JavaScript
//! holds numbers that stand for keys, not the keys: they're created, used and
//! wiped in here.  The one exception is `key_out`, for handing a file's key to
//! our service worker, which has a copy of this module to itself.
//!
//! Input and output are lists of fields, each `LE32(length) ‖ bytes`; numbers
//! are 8 bytes.  ui/src/crypto/core.ts is the other half.

use sovcrypt::file::{self, Blocks, Head, Sealer};
use sovcrypt::prim::*;
use sovcrypt::ring::{self, Account, Ring, Slot, Stretch};
use sovcrypt::share::{self, Grant};
use sovcrypt::{dir, lan, names};
use std::cell::RefCell;
use zeroize::Zeroize;

#[link(wasm_import_module = "env")]
extern "C" {
    /// crypto.getRandomValues
    fn random(ptr: *mut u8, len: usize);
}

fn rng(b: &mut [u8]) {
    unsafe { random(b.as_mut_ptr(), b.len()) }
}

enum Item {
    Free,
    Key(Key),
    Account(Account),
    Ring(Ring),
    Sealer(Sealer),
}

thread_local! {
    static ITEMS: RefCell<Vec<Item>> = const { RefCell::new(Vec::new()) };
}

/// Handles start at 1, so 0 can mean "none".
fn put(i: Item) -> u64 {
    ITEMS.with_borrow_mut(|v| {
        let at = v.iter().position(|x| matches!(x, Item::Free)).unwrap_or_else(|| {
            v.push(Item::Free);
            v.len() - 1
        });
        v[at] = i;
        at as u64 + 1
    })
}

fn with<T>(h: u64, f: impl FnOnce(&mut Item) -> Option<T>) -> Option<T> {
    ITEMS.with_borrow_mut(|v| f(v.get_mut((h as usize).checked_sub(1)?)?))
}

fn get_key(h: u64) -> Option<Key> {
    with(h, |i| if let Item::Key(k) = i { Some(k.clone()) } else { None })
}

fn get_account(h: u64) -> Option<Account> {
    with(h, |i| if let Item::Account(a) = i { Some(Account(a.0.clone())) } else { None })
}

fn get_ring(h: u64) -> Option<Ring> {
    with(h, |i| if let Item::Ring(r) = i { Some(r.clone()) } else { None })
}

struct In<'a>(&'a [u8]);

impl<'a> In<'a> {
    fn b(&mut self) -> Option<&'a [u8]> {
        let mut r = Reader(self.0);
        let n = r.u32()? as usize;
        let v = r.take(n)?;
        self.0 = r.0;
        Some(v)
    }
    fn n(&mut self) -> Option<u64> {
        Some(u64::from_le_bytes(self.b()?.try_into().ok()?))
    }
    fn s(&mut self) -> Option<&'a str> {
        std::str::from_utf8(self.b()?).ok()
    }
    fn a<const N: usize>(&mut self) -> Option<[u8; N]> {
        self.b()?.try_into().ok()
    }
    fn key(&mut self) -> Option<Key> {
        get_key(self.n()?)
    }
    fn account(&mut self) -> Option<Account> {
        get_account(self.n()?)
    }
}

#[derive(Default)]
struct Out(Vec<u8>);

impl Out {
    fn b(&mut self, b: &[u8]) -> &mut Out {
        self.0.extend_from_slice(&(b.len() as u32).to_le_bytes());
        self.0.extend_from_slice(b);
        self
    }
    fn n(&mut self, n: u64) -> &mut Out {
        self.b(&n.to_le_bytes())
    }
    fn s(&mut self, s: &str) -> &mut Out {
        self.b(s.as_bytes())
    }
}

fn grant_out(o: &mut Out, g: Grant) {
    o.n(g.dir as u64).n(put(Item::Key(g.key))).n(g.size).s(&g.name);
}

fn run(op: u32, i: &mut In, o: &mut Out) -> Option<()> {
    match op {
        // -- the table --
        0 => {
            let h = i.n()?;
            with(h, |x| {
                *x = Item::Free; // keys wipe themselves when dropped
                Some(())
            })?;
        }
        1 => ITEMS.with_borrow_mut(|v| v.clear()), // lock: forget everything

        // -- accounts and keyrings --
        10 => {
            o.n(put(Item::Account(Account::new(&mut rng))));
        }
        11 => {
            let a = i.account()?;
            o.b(&a.public()).n(put(Item::Key(a.volume())));
        }
        12 => {
            let a = i.account()?;
            o.n(put(Item::Ring(Ring::new(&a, &mut rng))));
        }
        13 => {
            // add a way in: ring, account, kind, seed, params, label, now
            let (h, a, kind) = (i.n()?, i.account()?, i.n()? as u8);
            let mut seed = i.a::<32>()?;
            let (params, label, now) = (i.b()?, i.s()?, i.n()?);
            let mut r = get_ring(h)?;
            let s = Slot::new(&r, &a, kind, &seed, params, label, now, &mut rng);
            seed.zeroize();
            o.b(&s.sid);
            r.slots.push(s);
            with(h, |x| {
                *x = Item::Ring(r);
                Some(())
            })?;
        }
        14 => {
            // the bytes to store
            let (h, a) = (i.n()?, i.account()?);
            let mut r = get_ring(h)?;
            o.b(&r.encode(&a));
            with(h, |x| {
                *x = Item::Ring(r);
                Some(())
            })?;
        }
        15 => {
            // what a keyring says about itself; untrusted until unlocked
            let r = Ring::decode(i.b()?)?;
            o.b(&r.id).n(r.epoch as u64).b(&r.pk).n(r.replacing() as u64).n(r.slots.len() as u64);
            for s in &r.slots {
                o.n(s.kind as u64).b(&s.sid).n(s.created).b(&s.params);
            }
        }
        16 => {
            let (b, kind) = (i.b()?, i.n()? as u8);
            let mut seed = i.a::<32>()?;
            let r = Ring::unlock(b, kind, &seed);
            seed.zeroize();
            let (r, a, sid) = r?;
            o.n(put(Item::Ring(r))).n(put(Item::Account(a))).b(&sid);
        }
        17 => {
            let (r, a) = (get_ring(i.n()?)?, i.account()?);
            for s in &r.slots {
                o.s(&s.label(&a).unwrap_or_default());
            }
        }
        18 => {
            // new account key: ring, account, the slot ids to keep
            let (r, a) = (get_ring(i.n()?)?, i.account()?);
            let mut keep = vec![];
            while !i.0.is_empty() {
                keep.push(i.a::<8>()?);
            }
            let (r, a) = r.replace(&a, &|s| keep.contains(&s.sid), &mut rng);
            o.n(put(Item::Ring(r))).n(put(Item::Account(a)));
        }
        19 => {
            // the account key being replaced, if any
            let (r, a) = (get_ring(i.n()?)?, i.account()?);
            o.n(put(Item::Account(r.previous(&a)?)));
        }
        20 => with(i.n()?, |x| {
            if let Item::Ring(r) = x {
                r.finish_replacing();
            }
            Some(())
        })?,
        21 => {
            let rk = random_key(&mut rng);
            o.s(&ring::recovery_text(&rk)).b(&*ring::recovery_seed(&rk));
        }
        22 => {
            o.b(&*ring::recovery_seed(&*ring::parse_recovery(i.s()?)?));
        }
        23 => {
            o.b(&Stretch { kib: i.n()? as u32, ..Stretch::new(&mut rng) }.encode());
        }
        24 => {
            // slow, and needs the memory it says it does
            o.b(&*Stretch::decode(i.b()?)?.seed(i.s()?)?);
        }
        25 => {
            o.b(&*ring::device_seed(&i.a::<32>()?));
        }
        26 => {
            let (a, id, j) = (i.account()?, i.a::<16>()?, i.b()?);
            o.b(&a.seal_book(&id, j));
        }
        27 => {
            let (a, id, b) = (i.account()?, i.a::<16>()?, i.b()?);
            o.b(&a.open_book(&id, b)?);
        }

        // -- keys --
        30 => {
            o.n(put(Item::Key(random_key(&mut rng))));
        }
        31 => {
            o.b(&*i.key()?);
        }
        32 => {
            o.n(put(Item::Key(key(i.b()?)?)));
        }
        33 => {
            o.n(ct_eq(&*i.key()?, &*i.key()?) as u64);
        }

        // -- names --
        40 => {
            let enc = names::seal_name(&*i.key()?, i.s()?)?;
            o.s(&enc).s(&names::disk_name(&enc).0);
        }
        41 => {
            o.s(&names::open_name(&*i.key()?, i.s()?)?);
        }
        42 => {
            o.s(&names::arrival_name(sovcrypt::prim::random(&mut rng)));
        }

        // -- folders --
        50 => {
            // parent key, own key, encoded name, old key (or 0)
            let (pk, dk, enc, prev) = (i.key()?, i.key()?, i.s()?, i.n()?);
            let prev = if prev == 0 { None } else { Some(get_key(prev)?) };
            o.b(&dir::wrap(&pk, &dk, &names::bind(enc), prev.as_deref()));
        }
        51 => {
            // parent key, record, encoded name -> own key, right name?, old key
            let (pk, rec, enc) = (i.key()?, i.b()?, i.s()?);
            let d = dir::unwrap(&pk, rec)?;
            o.n(put(Item::Key(d.dk))).n((d.bind == names::bind(enc)) as u64);
            o.n(d.prev.map_or(0, |k| put(Item::Key(k))));
        }
        52 => {
            // public key, own key, time, origin
            let (pk, dk, time, origin) = (i.b()?, i.key()?, i.n()?, i.s()?);
            o.b(&dir::wrap_sealed(pk, &dir::Arrival { dk, time, origin: origin.into() }, &mut rng)?);
        }
        53 => {
            let a = dir::unwrap_sealed(&i.account()?.kem_seed(), i.b()?)?;
            o.n(put(Item::Key(a.dk))).n(a.time).s(&a.origin);
        }

        // -- files --
        60 => {
            // a header for a new file: folder key, encoded name, size
            let (dk, enc, size) = (i.key()?, i.s()?, i.n()?);
            let h = Head { lb: file::LB, nonce: random_bytes(), fk: random_key(&mut rng), size, bind: names::bind(enc) };
            o.b(&file::seal_head(&dk, &h)).n(put(Item::Key(h.fk)));
        }
        61 => {
            // folder key, header, encoded name -> file key, size, right name?
            let (dk, head, enc) = (i.key()?, i.b()?, i.s()?);
            let h = file::open_head(&dk, head)?;
            o.n(put(Item::Key(h.fk))).n(h.size).n((h.bind == names::bind(enc)) as u64);
        }
        62 => {
            // the same file under another name or folder: old header, new
            // folder key, new encoded name, file key, size
            let (old, dk, enc, fk, size) = (i.b()?, i.key()?, i.s()?, i.key()?, i.n()?);
            if !file::is_file(old) {
                return None;
            }
            let h = Head { lb: old[5], nonce: old[8..24].try_into().ok()?, fk, size, bind: names::bind(enc) };
            o.b(&file::seal_head(&dk, &h));
        }
        63 => {
            // encrypting: header, file key, size
            let (head, fk, size) = (i.b()?, i.key()?, i.n()?);
            if !file::is_file(head) {
                return None;
            }
            let b = Blocks::new(&fk, head[8..24].try_into().ok()?, head[5], size);
            o.n(put(Item::Sealer(Sealer::new(b))));
        }
        64 => {
            let (h, data) = (i.n()?, i.b()?);
            let mut v = Vec::with_capacity(data.len() + data.len() / 1024 + 65536);
            with(h, |x| match x {
                Item::Sealer(s) => s.push(data, &mut v).then_some(()),
                _ => None,
            })?;
            o.b(&v);
        }
        65 => {
            // the padding at the end, at most this much at a time
            let (h, max) = (i.n()?, i.n()? as usize);
            let mut v = vec![];
            let done = with(h, |x| match x {
                Item::Sealer(s) => {
                    while v.len() < max && s.finish(&mut v).is_some() {}
                    Some(s.complete())
                }
                _ => None,
            })?;
            o.b(&v).n(done as u64);
        }
        66 => {
            // decrypting: header, file key, size, first block, stored blocks
            let (head, fk, size, first) = (i.b()?, i.key()?, i.n()?, i.n()?);
            let mut b = i.b()?.to_vec();
            if !file::is_file(head) {
                return None;
            }
            let n = Blocks::new(&fk, head[8..24].try_into().ok()?, head[5], size).open(first, &mut b)?;
            o.b(&b[..n]);
        }
        67 => {
            // header, size -> stored size, block size (0 if it can't be right)
            let (lb, size) = (i.n()? as u8, i.n()?);
            if !(6..=24).contains(&lb) {
                return None;
            }
            o.n(file::stored_size(lb, size)).n(file::blocks(lb, file::padded(size)));
        }

        // -- sharing --
        70 => {
            let (pk, host, guest, dir, k, size, name) = (i.b()?, i.s()?, i.s()?, i.n()? == 1, i.key()?, i.n()?, i.s()?);
            o.b(&Grant { dir, key: k, size, name: name.into() }.seal(pk, host, guest, &mut rng)?);
        }
        71 => {
            let (a, host, guest, b) = (i.account()?, i.s()?, i.s()?, i.b()?);
            grant_out(o, Grant::open(&a.kem_seed(), host, guest, b)?);
        }
        72 => {
            let (dir, k, size, name) = (i.n()? == 1, i.key()?, i.n()?, i.s()?);
            o.s(&Grant { dir, key: k, size, name: name.into() }.link());
        }
        73 => grant_out(o, Grant::from_link(i.s()?)?),
        74 => {
            // card: ship, life, pk, networking key, signature
            let (ship, life, pk, sgn, sig) = (i.s()?, i.n()? as u32, i.b()?, i.b()?, i.b()?);
            o.n(share::verify(sgn, &share::card_text(ship, life, pk), sig) as u64);
        }
        75 => {
            // offer: host, guest, life, editor?, grant, networking key, signature
            let (host, guest, life, ed, grant, sgn, sig) = (i.s()?, i.s()?, i.n()? as u32, i.n()? == 1, i.b()?, i.b()?, i.b()?);
            o.n(share::verify(sgn, &share::offer_text(host, guest, life, ed, grant), sig) as u64);
        }
        76 => {
            o.s(&share::security_code((i.s()?, i.b()?), (i.s()?, i.b()?)));
        }

        // -- odds and ends --
        80 => {
            o.b(&h::<16>(&[i.b()?]));
        }
        81 => {
            o.s(&lan::sign(i.s()?, i.s()?, i.s()?, i.s()?, i.n()?));
        }
        _ => return None,
    }
    Some(())
}

fn random_bytes<const N: usize>() -> [u8; N] {
    sovcrypt::prim::random(&mut rng)
}

// ---------------------------------------------------------------- memory ---

#[no_mangle]
pub extern "C" fn alloc(n: usize) -> *mut u8 {
    // a layout that Vec and Box<[u8]> agree on, since both give it back
    unsafe { std::alloc::alloc(std::alloc::Layout::array::<u8>(n.max(1)).unwrap()) }
}

/// # Safety
/// `p` came from `alloc(n)` or, with its length, from `call`.
#[no_mangle]
pub unsafe extern "C" fn dealloc(p: *mut u8, n: usize) {
    let mut v = Vec::from_raw_parts(p, n, n.max(1));
    v.zeroize();
}

/// Takes ownership of the input.  Returns a buffer holding LE32(total length)
/// and then the output, or null if it couldn't be done.
///
/// # Safety
/// `p` came from `alloc(n)` and holds `n` bytes.
#[no_mangle]
pub unsafe extern "C" fn call(op: u32, p: *mut u8, n: usize) -> *mut u8 {
    let mut input = Vec::from_raw_parts(p, n, n.max(1));
    let mut o = Out(vec![0; 4]);
    let ok = run(op, &mut In(&input), &mut o);
    input.zeroize();
    if ok.is_none() {
        o.0.zeroize();
        return std::ptr::null_mut();
    }
    let len = o.0.len();
    o.0[..4].copy_from_slice(&(len as u32).to_le_bytes());
    let mut b = o.0.into_boxed_slice();
    let p = b.as_mut_ptr();
    std::mem::forget(b);
    p
}
