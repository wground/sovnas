use sovcrypt::file::{self, Blocks, Head, Sealer, HEAD, LB};
use sovcrypt::prim::*;
use sovcrypt::ring::{self, Account, Ring, Slot, Stretch};
use sovcrypt::share::{self, Grant};
use sovcrypt::{dir, lan, names};

fn rng(b: &mut [u8]) {
    getrandom::fill(b).unwrap();
}
fn k(n: u8) -> [u8; 32] {
    std::array::from_fn(|i| (i as u8).wrapping_add(n))
}

/// Encrypt like the browser does: contents in odd-sized pieces.
fn seal_file(dk: &[u8; 32], enc: &str, lb: u8, data: &[u8], step: usize) -> Vec<u8> {
    let hd = Head { lb, nonce: random(&mut rng), fk: random_key(&mut rng), size: data.len() as u64, bind: names::bind(enc) };
    let mut out = file::seal_head(dk, &hd).to_vec();
    let mut s = Sealer::new(Blocks::of(&hd));
    for c in data.chunks(step) {
        assert!(s.push(c, &mut out));
    }
    while s.finish(&mut out).is_some() {}
    assert!(s.complete());
    assert_eq!(out.len() as u64, file::stored_size(lb, data.len() as u64));
    out
}
fn open_file(dk: &[u8; 32], enc: &str, stored: &[u8]) -> Option<Vec<u8>> {
    let hd = file::open_head(dk, stored)?;
    if hd.bind != names::bind(enc) || stored.len() as u64 != file::stored_size(hd.lb, hd.size) {
        return None;
    }
    let mut b = stored[HEAD..].to_vec();
    let n = Blocks::of(&hd).open(0, &mut b)?;
    b.truncate(n);
    Some(b)
}

#[test]
fn seal_catches_everything() {
    let s = seal(&k(1), b"ad", b"hello");
    assert_eq!(&**open(&k(1), b"ad", &s).unwrap(), b"hello");
    assert!(open(&k(2), b"ad", &s).is_none() && open(&k(1), b"aD", &s).is_none());
    for i in 0..s.len() {
        let mut t = s.clone();
        t[i] ^= 1;
        assert!(open(&k(1), b"ad", &t).is_none(), "byte {i}");
    }
    assert!(open(&k(1), b"ad", &s[..31]).is_none());
    // moving a byte between ad and message must not go unnoticed
    assert_ne!(seal(&k(1), b"ab", b"c")[..32], seal(&k(1), b"a", b"bc")[..32]);
}

#[test]
fn kemseal_opens_only_with_the_seed() {
    let pk = kem_public(&k(3));
    let s = kemseal(&pk, "x", b"ad", b"msg", &mut rng).unwrap();
    assert_eq!(s.len(), KEM_OVERHEAD + 3);
    assert_eq!(&**kemopen(&k(3), "x", b"ad", &s).unwrap(), b"msg");
    assert!(kemopen(&k(4), "x", b"ad", &s).is_none());
    assert!(kemopen(&k(3), "y", b"ad", &s).is_none());
    assert!(kemopen(&k(3), "x", b"", &s).is_none());
    for i in [0, 500, 1087, 1088, 1119, 1120, s.len() - 1] {
        let mut t = s.clone();
        t[i] ^= 1;
        assert!(kemopen(&k(3), "x", b"ad", &t).is_none(), "byte {i}");
    }
    assert_ne!(s, kemseal(&pk, "x", b"ad", b"msg", &mut rng).unwrap());
    assert!(kemseal(&pk[1..], "x", b"", b"", &mut rng).is_none());
}

#[test]
fn encodings_are_strict() {
    for n in 0..70 {
        let d: Vec<u8> = (0..n).map(|i| (i * 37 + n) as u8).collect();
        assert_eq!(un_b32(&b32(&d)).unwrap(), d);
        assert_eq!(un_b64(&b64(&d)).unwrap(), d);
    }
    assert!(un_b32("ABCD").is_none() && un_b32("a").is_none() && un_b32("ac").is_none() && un_b64("AB=").is_none());
}

#[test]
fn names_roundtrip_and_hide_length() {
    for n in ["x", "Quarterly Report.pdf", "ü日本語 🎉.txt", &"a".repeat(255), "exactly-16-bytes"] {
        let e = names::seal_name(&k(1), n).unwrap();
        assert_eq!(names::open_name(&k(1), &e).unwrap(), n);
        assert!(names::open_name(&k(2), &e).is_none());
        let (d, side) = names::disk_name(&e);
        assert!(names::is_enc(&d) && side == (e.len() > 200) && d.len() <= 200, "{n}: {d}");
    }
    assert_eq!(names::seal_name(&k(1), "a").unwrap().len(), names::seal_name(&k(1), "abcdefgh.txt").unwrap().len());
    for bad in ["", ".", "..", "a/b", "a\0", &"a".repeat(256)] {
        assert!(names::seal_name(&k(1), bad).is_none(), "{bad:?}");
    }
    for not in [".sovnas-dir", "notes.txt", "sl-x", "..", "in-abc", ""] {
        assert!(!names::is_enc(not));
    }
    let a = names::arrival_name(random(&mut rng));
    assert!(names::is_arrival(&a) && !names::is_enc(&a));
}

#[test]
fn padding_is_padme() {
    assert_eq!([0, 1, 4096].map(file::padded), [4096; 3]);
    let mut last = 0;
    for s in (4096..3_000_000u64).step_by(777).chain((0..40).map(|i| (1 << i) + 12345)) {
        let p = file::padded(s);
        assert!(p >= s && (p - s) as f64 <= 0.12 * s as f64 || p == 4096, "{s} -> {p}");
        assert_eq!(file::padded(p), p, "padding is stable");
        if s > last && s < 3_000_000 {
            assert!(p >= file::padded(last));
            last = s;
        }
    }
}

#[test]
fn files_roundtrip_at_every_edge() {
    let enc = names::seal_name(&k(1), "f").unwrap();
    for lb in [6, 12, LB] {
        let b = 1usize << lb;
        for n in [0, 1, b - 1, b, b + 1, 4095, 4096, 4097, 3 * b + 5, 200_000] {
            let d: Vec<u8> = (0..n).map(|i| (i * 7 + i / 256) as u8).collect();
            let s = seal_file(&k(1), &enc, lb, &d, 1000.max(n / 3 + 1));
            assert_eq!(open_file(&k(1), &enc, &s).unwrap(), d, "lb {lb} n {n}");
        }
    }
}

#[test]
fn files_catch_tampering() {
    let enc = names::seal_name(&k(1), "f").unwrap();
    let d = vec![7u8; 20_000];
    let s = seal_file(&k(1), &enc, 12, &d, 999);
    let at = |i| file::block_at(12, i) as usize;
    for i in [0, 5, 8, 30, 111, 112, at(1) - 1, at(2) + 3, s.len() - 1] {
        let mut t = s.clone();
        t[i] ^= 1;
        assert!(open_file(&k(1), &enc, &t).is_none(), "byte {i}");
    }
    let mut swapped = s.clone();
    let (a, b) = (s[at(0)..at(1)].to_vec(), s[at(1)..at(2)].to_vec());
    swapped[at(0)..at(1)].copy_from_slice(&b);
    swapped[at(1)..at(2)].copy_from_slice(&a);
    assert!(open_file(&k(1), &enc, &swapped).is_none(), "blocks swapped");
    assert!(open_file(&k(1), &enc, &s[..at(3)]).is_none(), "cut at a block");
    assert!(open_file(&k(1), "other", &s).is_none(), "under another name");
    assert!(open_file(&k(2), &enc, &s).is_none(), "in another folder");
    // even if the length check were skipped, a cut file has no last block
    let hd = file::open_head(&k(1), &s).unwrap();
    let mut cut = s[HEAD..at(3)].to_vec();
    assert_eq!(Blocks::of(&hd).open(0, &mut cut), Some(3 * 4096));
    let mut wrong = s[at(1)..at(2)].to_vec();
    assert!(Blocks::of(&hd).open(0, &mut wrong).is_none(), "a block at the wrong index");
}

#[test]
fn ranges_read_only_their_blocks() {
    let enc = names::seal_name(&k(1), "f").unwrap();
    let d: Vec<u8> = (0..100_000u32).map(|i| (i % 251) as u8).collect();
    let s = seal_file(&k(1), &enc, 12, &d, 5000);
    let b = Blocks::of(&file::open_head(&k(1), &s).unwrap());
    let (first, last) = (3u64, 7u64);
    let mut part = s[file::block_at(12, first) as usize..file::block_at(12, last + 1) as usize].to_vec();
    let n = b.open(first, &mut part).unwrap();
    assert_eq!(&part[..n], &d[3 * 4096..8 * 4096]);
    let tail = b.count - 1;
    let mut part = s[file::block_at(12, tail) as usize..].to_vec();
    assert_eq!(b.open(tail, &mut part), Some(100_000 - tail as usize * 4096), "padding is cut off");
    let s = seal_file(&k(1), &enc, 6, &d, 5000);
    let b = Blocks::of(&file::open_head(&k(1), &s).unwrap());
    let mut part = s[file::block_at(6, b.count - 1) as usize..].to_vec();
    assert_eq!(b.open(b.count - 1, &mut part), Some(0), "a block that is all padding");
}

#[test]
fn sealer_refuses_the_wrong_amount() {
    let mut s = Sealer::new(Blocks::new(&k(1), [0; 16], 12, 10));
    let mut out = vec![];
    assert!(!s.push(&[0; 11], &mut out));
    assert!(s.push(&[0; 9], &mut out));
    assert!(s.finish(&mut out).is_none() && !s.complete());
}

#[test]
fn folder_records() {
    let b = names::bind("x");
    let r = dir::wrap(&k(1), &k(2), &b, None);
    assert_eq!(r.len(), 88);
    let d = dir::unwrap(&k(1), &r).unwrap();
    assert!(*d.dk == k(2) && d.bind == b && d.prev.is_none());
    let r = dir::wrap(&k(1), &k(2), &b, Some(&k(9)));
    assert_eq!(r.len(), 152);
    assert_eq!(*dir::unwrap(&k(1), &r).unwrap().prev.unwrap(), k(9));
    assert!(dir::unwrap(&k(1), &r[..88]).is_none(), "prev cut off");
    let mut hid = r[..88].to_vec();
    hid[5] = 0;
    assert!(dir::unwrap(&k(1), &hid).is_none(), "prev hidden");
    assert!(dir::unwrap(&k(3), &r).is_none());

    let pk = kem_public(&k(5));
    let a = dir::Arrival { dk: key(&k(6)).unwrap(), time: 1234, origin: "/Docs/old.txt".into() };
    let r = dir::wrap_sealed(&pk, &a, &mut rng).unwrap();
    assert!(dir::is_sealed(&r) && dir::unwrap(&k(5), &r).is_none() && r.len() <= dir::MAX);
    let g = dir::unwrap_sealed(&k(5), &r).unwrap();
    assert!(*g.dk == k(6) && g.time == 1234 && g.origin == "/Docs/old.txt");
    assert!(dir::unwrap_sealed(&k(4), &r).is_none());
}

fn quick() -> Stretch {
    Stretch { kib: 19 * 1024, passes: 1, lanes: 1, salt: [3; 16] }
}

#[test]
fn keyring_slots_replacing_and_tampering() {
    let ak = Account::new(&mut rng);
    let mut r = Ring::new(&ak, &mut rng);
    let rk = random_key(&mut rng);
    let st = quick();
    let pass = st.seed("correct horse").unwrap();
    let phone = random_key(&mut rng);
    r.slots.push(Slot::new(&r, &ak, ring::RECOVERY, &ring::recovery_seed(&rk), &[], "", 1, &mut rng));
    r.slots.push(Slot::new(&r, &ak, ring::PASSPHRASE, &pass, &st.encode(), "", 2, &mut rng));
    r.slots.push(Slot::new(&r, &ak, ring::DEVICE, &ring::device_seed(&phone), &[], "my phone", 3, &mut rng));
    let b = r.encode(&ak);
    assert_eq!(Ring::decode(&b).unwrap().epoch, 1);
    for (kind, seed) in [(ring::RECOVERY, ring::recovery_seed(&rk)), (ring::PASSPHRASE, pass.clone()), (ring::DEVICE, ring::device_seed(&phone))] {
        let (_, got, _) = Ring::unlock(&b, kind, &seed).unwrap();
        assert_eq!(*got.0, *ak.0);
        assert!(Ring::unlock(&b, kind, &k(8)).is_none());
    }
    assert!(Ring::unlock(&b, ring::DEVICE, &ring::recovery_seed(&rk)).is_none(), "the wrong kind");
    assert_eq!(r.slots[2].label(&ak).unwrap(), "my phone");

    // replacing a leaked phone: the others keep working, untouched secrets
    let (mut r2, ak2) = r.replace(&ak, &|s| s.kind != ring::DEVICE, &mut rng);
    let b2 = r2.encode(&ak2);
    assert_ne!(*ak.0, *ak2.0);
    assert!(Ring::unlock(&b2, ring::DEVICE, &ring::device_seed(&phone)).is_none());
    let (got, a, _) = Ring::unlock(&b2, ring::RECOVERY, &ring::recovery_seed(&rk)).unwrap();
    assert!(*a.0 == *ak2.0 && got.replacing() && got.epoch == 2);
    assert_eq!(*got.previous(&ak2).unwrap().0, *ak.0, "new opens old");
    assert!(got.previous(&ak).is_none() && !Ring::verify(&b2, &ak), "old doesn't open new");
    r2.finish_replacing();
    let b3 = r2.encode(&ak2);
    assert!(!Ring::unlock(&b3, ring::PASSPHRASE, &pass).unwrap().0.replacing());

    // every byte of it is authenticated
    for i in (0..b.len()).step_by(97).chain(24..28) {
        let mut t = b.clone();
        t[i] ^= 1;
        assert!(Ring::unlock(&t, ring::RECOVERY, &ring::recovery_seed(&rk)).is_none(), "byte {i}");
    }
    // someone else's public key slipped into a slot is caught before it's used
    let evil = kem_public(&k(66));
    let at = b.windows(1216).position(|w| w == kem_public(&pass)).unwrap();
    let mut t = b.clone();
    t[at..at + 1216].copy_from_slice(&evil);
    assert!(!Ring::verify(&t, &ak) && Ring::unlock(&t, ring::RECOVERY, &ring::recovery_seed(&rk)).is_none());
}

#[test]
fn stretch_limits() {
    let s = quick();
    assert_eq!(Stretch::decode(&s.encode()), Some(s));
    for (kib, passes, lanes) in [(1024, 3, 1), (2 << 20, 3, 1), (65536, 0, 1), (65536, 99, 1), (65536, 3, 0)] {
        assert!(Stretch::decode(&Stretch { kib, passes, lanes, salt: [0; 16] }.encode()).is_none());
    }
    assert_ne!(*s.seed("a").unwrap(), *s.seed("b").unwrap());
}

#[test]
fn recovery_text_is_forgiving_but_checked() {
    let rk = random_key(&mut rng);
    let t = ring::recovery_text(&rk);
    assert_eq!(t.len(), 65);
    assert_eq!(*ring::parse_recovery(&format!(" {}\n", t.to_lowercase().replace('-', " "))).unwrap(), *rk);
    let c = if t.starts_with('A') { "B" } else { "A" };
    assert!(ring::parse_recovery(&format!("{c}{}", &t[1..])).is_none());
}

#[test]
fn sharing() {
    let pk = kem_public(&k(5));
    let g = Grant { dir: true, key: key(&k(1)).unwrap(), size: 0, name: "Фото".into() };
    let s = g.seal(&pk, "~zod", "~nec", &mut rng).unwrap();
    let o = Grant::open(&k(5), "~zod", "~nec", &s).unwrap();
    assert!(o.dir && *o.key == k(1) && o.name == "Фото");
    assert!(Grant::open(&k(5), "~bud", "~nec", &s).is_none(), "grants name both ships");
    let l = Grant { dir: false, key: key(&k(1)).unwrap(), size: 99, name: "a b.txt".into() };
    let o = Grant::from_link(&l.link()).unwrap();
    assert!(!o.dir && o.size == 99 && o.name == "a b.txt" && *o.key == k(1));
    assert!(Grant::from_link("2.AAAA").is_none() && Grant::from_link("1.AAAA").is_none());

    use ed25519_dalek::{Signer, SigningKey};
    let sk = SigningKey::from_bytes(&k(9));
    let text = share::offer_text("~zod", "~nec", 1, true, &s);
    let sig = sk.sign(&text).to_bytes();
    let vk = sk.verifying_key().to_bytes();
    assert!(share::verify(&vk, &text, &sig));
    assert!(!share::verify(&vk, &share::offer_text("~zod", "~nec", 1, false, &s), &sig), "the role is signed");
    assert!(!share::verify(&vk, &share::accept_text("~nec", "~zod", 1, &s), &sig));
    let a = share::security_code(("~zod", &pk), ("~nec", &kem_public(&k(6))));
    assert_eq!(a, share::security_code(("~nec", &kem_public(&k(6))), ("~zod", &pk)));
    assert_eq!(a.len(), 71);
    assert_ne!(a, share::security_code(("~zod", &pk), ("~nec", &kem_public(&k(7)))));
}

#[test]
fn lan_signatures_expire() {
    let s = lan::sign("tok", "GET", "/~zod/raw", "p=%2Fa", 1000);
    assert!(lan::check("tok", "GET", "/~zod/raw", "p=%2Fa", 1000, 999, &s));
    assert!(!lan::check("tok", "GET", "/~zod/raw", "p=%2Fa", 1000, 1001, &s), "expired");
    assert!(!lan::check("tok", "PUT", "/~zod/raw", "p=%2Fa", 1000, 999, &s));
    assert!(!lan::check("tok", "GET", "/~zod/raw", "p=%2Fb", 1000, 999, &s));
    assert!(!lan::check("", "GET", "/~zod/raw", "p=%2Fa", 1000, 999, &lan::sign("", "GET", "/~zod/raw", "p=%2Fa", 1000)));
}
