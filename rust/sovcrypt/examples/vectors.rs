//! Prints test vectors as JSON for ui/scripts/crypto-check.ts, which has its
//! own implementation of docs/encryption.md and must agree with every one.

use sovcrypt::file::{self, Blocks, Head, Sealer};
use sovcrypt::prim::*;
use sovcrypt::ring::{self, Account, Ring, Slot, Stretch};
use sovcrypt::share::{self, Grant};
use sovcrypt::{dir, lan, names};

fn main() {
    // "random" bytes that count up, so runs are reproducible
    let mut n = 0u8;
    let mut rng = move |b: &mut [u8]| b.iter_mut().for_each(|x| { *x = n; n = n.wrapping_add(1) });
    let k = |n: u8| -> [u8; 32] { std::array::from_fn(|i| (i as u8).wrapping_add(n)) };
    let mut out: Vec<(String, String)> = vec![];
    let mut put = |name: &str, v: &[u8]| out.push((name.into(), hex(v)));

    put("kdf", &*kdf("names", &k(1)));
    put("mac", &mac(&k(1), &[b"abc"]));
    put("h16", &h::<16>(&[b"abc"]));
    put("seal", &seal(&k(1), b"ad", b"hello, sovnas"));
    put("seal-empty", &seal(&k(1), b"", b""));
    put("b32", b32(&k(3)).as_bytes());
    let pk = kem_public(&k(5));
    put("kem-pk", &pk);
    put("kemseal", &kemseal(&pk, "slot", b"ad", b"a message", &mut rng).unwrap());

    for (i, name) in ["Quarterly Report.pdf", "ü日本語 🎉.txt", &format!("{}.txt", "a".repeat(120))].iter().enumerate() {
        let e = names::seal_name(&k(1), name).unwrap();
        put(&format!("name-{i}"), e.as_bytes());
        put(&format!("disk-{i}"), names::disk_name(&e).0.as_bytes());
        put(&format!("bind-{i}"), &names::bind(&e));
    }
    for size in [0u64, 1, 4096, 4097, 5000, 65_536, 1_000_000, 123_456_789, 10_000_000_001] {
        put(&format!("stored-{size}"), file::stored_size(16, size).to_string().as_bytes());
    }
    for (lb, size) in [(16u8, 0usize), (12, 5000), (16, 70_000)] {
        let hd = Head { lb, nonce: random(&mut rng), fk: key(&k(7)).unwrap(), size: size as u64, bind: names::bind("x") };
        let mut f = file::seal_head(&k(1), &hd).to_vec();
        let mut s = Sealer::new(Blocks::of(&hd));
        s.push(&(0..size).map(|i| i as u8).collect::<Vec<_>>(), &mut f);
        while s.finish(&mut f).is_some() {}
        put(&format!("file-{lb}-{size}"), &f);
    }
    put("dir", &dir::wrap(&k(1), &k(2), &names::bind("/"), None));
    put("dir-prev", &dir::wrap(&k(1), &k(2), &names::bind("/"), Some(&k(9))));
    let a = dir::Arrival { dk: key(&k(6)).unwrap(), time: 1_700_000_000_000, origin: "/Docs/old.txt".into() };
    put("dir-sealed", &dir::wrap_sealed(&pk, &a, &mut rng).unwrap());

    let ak = Account(key(&k(40)).unwrap());
    let mut r = Ring::new(&ak, &mut rng);
    let st = Stretch { kib: 19 * 1024, passes: 2, lanes: 1, salt: random(&mut rng) };
    r.slots.push(Slot::new(&r, &ak, ring::RECOVERY, &ring::recovery_seed(&k(41)), &[], "", 1, &mut rng));
    r.slots.push(Slot::new(&r, &ak, ring::PASSPHRASE, &st.seed("correct horse").unwrap(), &st.encode(), "", 2, &mut rng));
    r.slots.push(Slot::new(&r, &ak, ring::DEVICE, &ring::device_seed(&k(42)), &[], "Firefox on a laptop", 3, &mut rng));
    put("ring", &r.encode(&ak));
    let (mut r2, _) = r.replace(&ak, &|s| s.kind != ring::DEVICE, &mut rng);
    let ak2 = Ring::unlock(&r2.clone().encode(&Account(key(&k(40)).unwrap())), 0, &k(0));
    assert!(ak2.is_none());
    r2.slots.truncate(1);
    put("recovery-text", ring::recovery_text(&k(41)).as_bytes());
    put("book", &ak.seal_book(&r.id, br#"{"rev":1}"#));

    let g = Grant { dir: false, key: key(&k(8)).unwrap(), size: 1234, name: "a b.txt".into() };
    let gs = g.seal(&pk, "~zod", "~nec", &mut rng).unwrap();
    put("grant", &gs);
    put("link", g.link().as_bytes());
    put("card-text", &share::card_text("~zod", 3, &pk));
    put("offer-text", &share::offer_text("~zod", "~nec", 3, true, &gs));
    put("accept-text", &share::accept_text("~nec", "~zod", 3, &gs));
    put("code", share::security_code(("~zod", &pk), ("~nec", &kem_public(&k(6)))).as_bytes());
    put("lan", lan::sign("tok", "GET", "/~zod/raw", "p=%2Fa", 1_700_000_000).as_bytes());

    let body: Vec<String> = out.iter().map(|(k, v)| format!("  \"{k}\": \"{v}\"")).collect();
    println!("{{\n{}\n}}", body.join(",\n"));
}
