//! The daemon against a real folder, playing the owner's client with real keys.

use crate::drive::{exists, Drive};
use crate::sealing;
use crate::vault::{self, Move, New};
use sovcrypt::file::{self, Blocks, Head, Sealer};
use sovcrypt::names::{self, bind, disk_name, open_name, seal_name};
use sovcrypt::prim::*;
use sovcrypt::ring::{self, Account, Ring, Slot};
use sovcrypt::{dir, names::DIR_REC};
use std::collections::BTreeMap;
use std::fs;
use std::path::Path;

fn rng(b: &mut [u8]) {
    getrandom::fill(b).unwrap();
}
fn rkey() -> Key {
    random_key(&mut rng)
}

struct Owner {
    _t: tempfile::TempDir,
    d: Drive,
    ak: Account,
    root: Key,
}

fn owner() -> Owner {
    let t = tempfile::tempdir().unwrap();
    let d = Drive::open(&t.path().join("drive")).unwrap();
    let ak = Account::new(&mut rng);
    let root = rkey();
    Owner { _t: t, d, ak, root }
}

impl Owner {
    fn turn_on(&self) {
        let mut r = Ring::new(&self.ak, &mut rng);
        r.slots.push(Slot::new(&r, &self.ak, ring::RECOVERY, &ring::recovery_seed(&rkey()), &[], "", 1, &mut rng));
        vault::write_ring(&self.d, &r.encode(&self.ak)).unwrap();
        vault::set_record(&self.d, "/", &dir::wrap(&self.ak.volume(), &self.root, &bind(names::ROOT), None)).unwrap();
    }
    fn p(&self) -> &Path {
        &self.d.path
    }
}

fn named(dk: &Key, name: &str) -> (String, String, String) {
    let enc = seal_name(dk, name).unwrap();
    let (disk, long) = disk_name(&enc);
    (disk, if long { enc.clone() } else { String::new() }, enc)
}

fn new_file(dk: &Key, name: &str, fk: &Key, nonce: [u8; 16], size: u64) -> New {
    let (disk, full, enc) = named(dk, name);
    let hd = Head { lb: 16, nonce, fk: fk.clone(), size, bind: bind(&enc) };
    New { name: disk, full, head: file::seal_head(dk, &hd).to_vec() }
}

fn new_dir(dk: &Key, name: &str, sub: &Key) -> New {
    let (disk, full, enc) = named(dk, name);
    New { name: disk, full, head: dir::wrap(dk, sub, &bind(&enc), None) }
}

fn upload(o: &Owner, p: &str, dk: &Key, name: &str, data: &[u8]) -> (New, Key, [u8; 16]) {
    let (fk, nonce) = (rkey(), random(&mut rng));
    let n = new_file(dk, name, &fk, nonce, data.len() as u64);
    let mut s = Sealer::new(Blocks::new(&fk, nonce, 16, data.len() as u64));
    let mut out = vec![];
    s.push(data, &mut out);
    while s.finish(&mut out).is_some() {}
    // out of order, as parallel chunks may be
    let tmp = format!(".sovnas-up-{}", hex(&random::<8>(&mut rng)));
    let cut = out.len() / 2;
    o.d.put(&tmp, (112 + cut) as u64, &out[cut..]).unwrap();
    o.d.put(&tmp, 112, &out[..cut]).unwrap();
    vault::commit(&o.d, p, &tmp, file::stored_size(16, data.len() as u64), false, &n).unwrap();
    (n, fk, nonce)
}

/// Decrypt everything the way a client would, following arrivals, checking
/// every binding: path -> contents (None for a folder).
fn read_all(o: &Owner) -> BTreeMap<String, Option<Vec<u8>>> {
    let mut out = BTreeMap::new();
    tree(&o.ak, o.p(), &o.root, "", &mut out);
    out
}

fn tree(ak: &Account, at: &Path, dk: &Key, pre: &str, out: &mut BTreeMap<String, Option<Vec<u8>>>) {
    for e in fs::read_dir(at).unwrap() {
        let e = e.unwrap();
        let disk = e.file_name().into_string().unwrap();
        if e.file_type().unwrap().is_symlink() || disk.starts_with(".sovnas") || (disk.starts_with("sl-") && disk.ends_with(".name")) {
            continue;
        }
        if names::is_arrival(&disk) {
            let a = dir::unwrap_sealed(&ak.kem_seed(), &fs::read(e.path().join(DIR_REC)).unwrap()).unwrap();
            tree(ak, &e.path(), &a.dk, pre, out);
            continue;
        }
        let enc = if disk.starts_with("sl-") { fs::read_to_string(at.join(format!("{disk}.name"))).unwrap() } else { disk.clone() };
        let name = open_name(dk, &enc).unwrap_or_else(|| panic!("{disk} doesn't decrypt"));
        let path = format!("{pre}/{name}");
        if e.path().is_dir() {
            let r = dir::unwrap(dk, &fs::read(e.path().join(DIR_REC)).unwrap()).unwrap();
            assert_eq!(r.bind, bind(&enc));
            out.insert(path.clone(), None);
            tree(ak, &e.path(), &r.dk, &path, out);
        } else {
            let b = fs::read(e.path()).unwrap();
            let h = file::open_head(dk, &b).unwrap();
            assert_eq!(h.bind, bind(&enc), "{path}");
            let mut c = b[112..].to_vec();
            let n = Blocks::of(&h).open(0, &mut c).unwrap();
            c.truncate(n);
            out.insert(path, Some(c));
        }
    }
}

#[test]
fn plain_disk_like_before() {
    let o = owner();
    let d = &o.d;
    d.mkdir("/a", false).unwrap();
    assert!(d.mkdir("/a", false).unwrap_err().0.contains("exists"));
    assert_eq!(d.mkdir("/a", true).unwrap(), "a (1)");
    assert_eq!(d.write("/a/x.txt", ".sovnas-up-1", 0, b"hel", 5, false).unwrap(), None);
    assert_eq!(d.write("/a/x.txt", ".sovnas-up-1", 3, b"lo", 5, false).unwrap().unwrap(), "/a/x.txt");
    assert_eq!(d.write("/a/x.txt", ".sovnas-up-1", 0, b"hello", 5, false).unwrap().unwrap(), "/a/x (1).txt");
    assert_eq!(d.read("/a/x.txt", 1, 100).unwrap().2, b"ello");
    assert_eq!(d.read("/a/x.txt", 100, 100).unwrap().2, b"");
    assert_eq!(d.ls("/a").unwrap().iter().map(|e| e.name.as_str()).collect::<Vec<_>>(), ["x (1).txt", "x.txt"]);
    d.mkdirs("/a/b/c").unwrap();
    assert!(d.mkdirs("/a/x.txt/no").is_err());
    let w: Vec<String> = d.walk("/a").unwrap().into_iter().map(|e| e.name).collect();
    assert_eq!(w, ["b", "x (1).txt", "x.txt", "b/c"]);
    assert_eq!(d.walk("/a/x.txt").unwrap()[0].name, "");
    assert_eq!(d.find("/", "X (").unwrap()[0].name, "/a/x (1).txt");
    d.mv("/a/x.txt", "/a/b/y.txt").unwrap();
    assert!(d.mv("/a", "/a/b/q").is_err() && d.mv("/a/b/y.txt", "/a/x (1).txt").is_err());
    d.rm("/a/b").unwrap();
    assert!(d.ls("/a/b").is_err() && o.p().join(".sovnas-trash").read_dir().unwrap().count() == 1);
    for bad in ["/../x", "/a/../../x", "/a/./x", "a\\b"] {
        assert!(d.ls(bad).is_err() && d.read(bad, 0, 1).is_err() && d.rm(bad).is_err());
    }
    for bad in ["x", ".sovnas-up-", ".sovnas-up-../../x", ".sovnas-dir"] {
        assert!(d.put(bad, 0, b"x").is_err(), "{bad}");
    }
    // gzipped on the way in
    use std::io::Write;
    let mut z = flate2::write::GzEncoder::new(vec![], flate2::Compression::fast());
    z.write_all(&vec![b'z'; 100_000]).unwrap();
    let z = z.finish().unwrap();
    d.write("/a/z.txt", ".sovnas-up-2", 0, &z, z.len() as u64, true).unwrap();
    assert_eq!(fs::read(o.p().join("a/z.txt")).unwrap(), vec![b'z'; 100_000]);
}

#[test]
fn links_cannot_lead_outside() {
    let o = owner();
    let secret = o._t.path().join("secret");
    fs::create_dir(&secret).unwrap();
    fs::write(secret.join("key"), "s3cret").unwrap();
    std::os::unix::fs::symlink(&secret, o.p().join("out")).unwrap();
    std::os::unix::fs::symlink(secret.join("key"), o.p().join("k")).unwrap();
    assert!(o.d.read("/out/key", 0, 10).is_err() && o.d.read("/k", 0, 10).is_err() && o.d.ls("/out").is_err());
    assert!(o.d.write("/out/x", ".sovnas-up-1", 0, b"x", 1, false).is_err());
    o.turn_on();
    sealing::run(&o.d, &o.ak.public(), &mut |_| {});
    assert_eq!(fs::read_to_string(secret.join("key")).unwrap(), "s3cret", "a link's target is left alone");
    assert!(!read_all(&o).keys().any(|k| k.contains("key")));
}

#[test]
fn encrypted_changes() {
    let o = owner();
    o.turn_on();
    let sub = rkey();
    let docs = new_dir(&o.root, "Docs", &sub);
    vault::mkdir(&o.d, "/", &docs).unwrap();
    assert!(vault::mkdir(&o.d, "/", &docs).unwrap_err().0.contains("exists"));
    let dp = format!("/{}", docs.name);
    let long = "n".repeat(150);
    let big: Vec<u8> = (0..300_000u32).map(|i| (i % 253) as u8).collect();
    let (f, fk, nonce) = upload(&o, &dp, &sub, "report.pdf", &big);
    upload(&o, "/", &o.root, &long, b"long");
    let all = read_all(&o);
    assert_eq!(all["/Docs/report.pdf"].as_ref().unwrap(), &big);
    assert_eq!(all[&format!("/{long}")].as_ref().unwrap(), b"long");

    // move between folders: new name, new header, same blocks
    let to = new_file(&o.root, &format!("{long}2"), &fk, nonce, big.len() as u64);
    vault::moves(&o.d, &[Move { from: &dp, name: &f.name, to: "/", new: &to }]).unwrap();
    let all = read_all(&o);
    assert_eq!(all[&format!("/{long}2")].as_ref().unwrap(), &big);
    assert!(!all.contains_key("/Docs/report.pdf") && o.p().join(format!("{}.name", to.name)).exists());
    let back = new_file(&sub, "r.pdf", &fk, nonce, big.len() as u64);
    vault::moves(&o.d, &[Move { from: "/", name: &to.name, to: &dp, new: &back }]).unwrap();
    assert!(!o.p().join(format!("{}.name", to.name)).exists(), "the long name's sidecar goes too");

    // refused: over something, into itself, a header for another file
    let other = new_file(&o.root, &long, &fk, nonce, big.len() as u64);
    assert!(vault::moves(&o.d, &[Move { from: &dp, name: &back.name, to: "/", new: &other }]).unwrap_err().0.contains("exists"));
    let wrong = new_file(&sub, "z", &fk, [9; 16], 3);
    assert!(vault::moves(&o.d, &[Move { from: &dp, name: &back.name, to: &dp, new: &wrong }]).unwrap_err().0.contains("changed"));
    let inner = new_dir(&sub, "x", &rkey());
    assert!(vault::moves(&o.d, &[Move { from: "/", name: &docs.name, to: &dp, new: &inner }]).is_err());

    // delete, restore, delete for good
    let (adk, a) = (rkey(), names::arrival_name(random(&mut rng)));
    let rec = dir::wrap_sealed(&o.ak.public(), &dir::Arrival { dk: adk.clone(), time: 5, origin: "/Docs/r.pdf".into() }, &mut rng).unwrap();
    let gone = new_file(&adk, "r.pdf", &fk, nonce, big.len() as u64);
    vault::trash(&o.d, &dp, &back.name, &a, &rec, &gone).unwrap();
    assert!(!read_all(&o).contains_key("/Docs/r.pdf"));
    let tp = format!("/.sovnas-trash/{a}");
    vault::moves(&o.d, &[Move { from: &tp, name: &gone.name, to: &dp, new: &back }]).unwrap();
    vault::drop(&o.d, &tp).unwrap();
    assert_eq!(read_all(&o)["/Docs/r.pdf"].as_ref().unwrap(), &big);
    assert!(vault::drop(&o.d, &dp).is_err() && vault::drop(&o.d, "/.sovnas-trash").is_err());

    // paths that aren't encrypted names go nowhere
    for bad in ["/.sovnas-tmp", "/Docs", &format!("{dp}/.sovnas-trash"), "/.sovnas-dir", "/.."] {
        assert!(vault::ls(&o.d, bad).is_err() && vault::mkdir(&o.d, bad, &inner).is_err(), "{bad}");
    }
    assert!(vault::open_raw(&o.d, "/.sovnas-vault").is_err() && vault::open_raw(&o.d, &format!("{dp}/{}", back.name)).is_ok());
}

#[test]
fn interrupted_moves_are_finished() {
    // stop a move at each point a crash could, then open the drive again
    for stage in 0..4 {
        let o = owner();
        o.turn_on();
        let (f, fk, nonce) = upload(&o, "/", &o.root, "a.txt", b"contents");
        let to = new_file(&o.root, "b.txt", &fk, nonce, 8);
        let before = fs::read(o.p().join(&f.name)).unwrap();
        vault::moves(&o.d, &[Move { from: "/", name: &f.name, to: "/", new: &to }]).unwrap();
        let after = fs::read(o.p().join(&to.name)).unwrap();
        // rebuild the state mid-way, with the journal still there
        vault::write_journal_for_test(&o.d, "/", &f.name, "/", &to, &before[..112]);
        match stage {
            0 => {
                fs::remove_file(o.p().join(&to.name)).unwrap();
                fs::write(o.p().join(&f.name), &before).unwrap();
            }
            1 => fs::write(o.p().join(&to.name), &before).unwrap(),
            2 => {
                let mut half = before.clone();
                half[..60].copy_from_slice(&after[..60]);
                fs::write(o.p().join(&to.name), &half).unwrap();
            }
            _ => {}
        }
        let d = Drive::open(o.p()).unwrap();
        assert!(!exists(&d.root, names::JOURNAL));
        let all = read_all(&o);
        assert_eq!(all.len(), 1, "stage {stage}");
        assert_eq!(all["/b.txt"].as_ref().unwrap(), b"contents", "stage {stage}");
    }
    // a journal left over from long ago must not touch a new file of the same name
    let o = owner();
    o.turn_on();
    let (f, fk, nonce) = upload(&o, "/", &o.root, "a.txt", b"old");
    let old = fs::read(o.p().join(&f.name)).unwrap();
    let to = new_file(&o.root, "b.txt", &fk, nonce, 3);
    fs::remove_file(o.p().join(&f.name)).unwrap();
    upload(&o, "/", &o.root, "b.txt", b"brand new");
    vault::write_journal_for_test(&o.d, "/", &f.name, "/", &to, &old[..112]);
    Drive::open(o.p()).unwrap();
    assert_eq!(read_all(&o)["/b.txt"].as_ref().unwrap(), b"brand new");
    // a torn journal means nothing happened yet
    fs::write(o.p().join(names::JOURNAL), b"garbage").unwrap();
    Drive::open(o.p()).unwrap();
    assert_eq!(read_all(&o).len(), 1);
}

#[test]
fn encrypting_what_was_there() {
    let o = owner();
    let put = |p: &str, d: &[u8]| {
        let f = o.p().join(p);
        fs::create_dir_all(f.parent().unwrap()).unwrap();
        fs::write(f, d).unwrap();
    };
    let long = format!("{}.txt", "л".repeat(100));
    let big: Vec<u8> = (0..3_000_000u32).map(|i| (i * 7 % 255) as u8).collect();
    put("notes.txt", b"MARKER notes");
    put("Photos/2026 Trip/big.bin", &big);
    put("Photos/empty.txt", b"");
    put(&format!("Docs/{long}"), b"MARKER long");
    put(".sovnas-trash/1700000000-old.txt", b"MARKER trash");
    put("Docs/.sovnas-up-stale", b"MARKER stale");
    fs::create_dir(o.p().join("Empty")).unwrap();
    let when = fs::metadata(o.p().join("notes.txt")).unwrap().modified().unwrap();
    o.turn_on();
    let mut last = sealing::Status::default();
    sealing::run(&o.d, &o.ak.public(), &mut |s| last = s.clone());
    assert!(last.fin && last.bad == 0 && last.done == last.total && last.total > 3_000_000, "{}", last.msg);

    let all = read_all(&o);
    assert_eq!(all["/notes.txt"].as_ref().unwrap(), b"MARKER notes");
    assert_eq!(all["/Photos/2026 Trip/big.bin"].as_ref().unwrap(), &big);
    assert_eq!(all["/Photos/empty.txt"].as_ref().unwrap(), b"");
    assert_eq!(all[&format!("/Docs/{long}")].as_ref().unwrap(), b"MARKER long");
    assert!(all["/Empty"].is_none() && all.len() == 8, "{:?}", all.keys());
    let mut t = BTreeMap::new();
    tree(&o.ak, &o.p().join(".sovnas-trash"), &rkey(), "", &mut t);
    assert_eq!(t["/old.txt"].as_ref().unwrap(), b"MARKER trash");

    // nothing readable is left, in names or contents
    let mut todo = vec![o.p().to_path_buf()];
    while let Some(p) = todo.pop() {
        for e in fs::read_dir(p).unwrap() {
            let e = e.unwrap();
            let n = e.file_name().into_string().unwrap();
            assert!(!["notes", "Photos", "Trip", "big", "Docs", "л", "old", "stale", "Empty"].iter().any(|w| n.contains(w)), "{n}");
            if e.path().is_dir() {
                todo.push(e.path());
            } else {
                assert!(!fs::read(e.path()).unwrap().windows(6).any(|w| w == b"MARKER"), "{n}");
            }
        }
    }
    assert!(o.p().join(".sovnas-tmp").read_dir().unwrap().next().is_none());
    // the file keeps its date
    let a = fs::read_dir(o.p()).unwrap().flatten().find(|e| names::is_arrival(e.file_name().to_str().unwrap())).unwrap().path();
    assert!(fs::read_dir(a).unwrap().flatten().any(|e| e.metadata().unwrap().modified().unwrap() == when));

    // again: nothing to do; then something dropped in later, deep inside
    let mut n = 0;
    sealing::run(&o.d, &o.ak.public(), &mut |s| n += s.total);
    assert_eq!((n, read_all(&o).len()), (0, 8));
    let docs = names::seal_name(&o.root, "x").unwrap();
    assert!(vault::ls(&o.d, &format!("/{docs}")).is_err());
    put("later.txt", b"later");
    let l = vault::ls(&o.d, "/").unwrap();
    assert!(!l.windows(5).any(|w| w == b"later"), "plain names aren't told to the ship");
    sealing::run(&o.d, &o.ak.public(), &mut |_| {});
    assert_eq!(read_all(&o)["/later.txt"].as_ref().unwrap(), b"later");
}

#[test]
fn upgrading_keeps_the_old_services_settings() {
    let unit = "[Service]\nExecStart=/usr/bin/python3 /urbit/zod/sovnas/daemon/sovnasd.py --root /data/{ship} --http-port 9000\n";
    let a = crate::install::old_args(unit);
    assert_eq!(a, ["--root", "/data/{ship}", "--http-port", "9000"]);
    let p = crate::parse(&a).unwrap();
    assert_eq!((p.opts.root_for("zod"), p.opts.http_port()), ("/data/zod".into(), 9000));
    assert_eq!(crate::install::old_args("ExecStart=\"/usr/local/bin/sovnasd\" \"--no-http\"\n"), ["--no-http"]);
    let u = crate::install::unit(Path::new("/usr/local/bin/sovnasd"), &p.rest, &p.opts, &[], None, Path::new("/root"));
    assert!(u.contains("ExecStart=\"/usr/local/bin/sovnasd\" \"--root\" \"/data/{ship}\" \"--http-port\" \"9000\""), "{u}");
    assert!(u.contains("ReadWritePaths=-\"/data/\"") && u.contains("ProtectSystem=strict") && !u.contains("/urbit/"));
    assert!(crate::parse(&["--nope".into()]).is_err());

    // without --root, files are where the 1.x service kept them: root's home,
    // whatever $HOME sudo passed on
    let passwd = "root:x:0:0:root:/root:/bin/bash\nurbit:x:1000:1000::/home/urbit:/bin/sh\nodd:x:7\n";
    assert_eq!(crate::passwd_home(passwd, "root"), Some("/root".into()));
    assert_eq!(crate::passwd_home(passwd, "1000"), Some("/home/urbit".into()));
    assert_eq!(crate::passwd_home(passwd, "odd"), None);
    let p = crate::parse(&[]).unwrap();
    let u = crate::install::unit(Path::new("/x"), &p.rest, &p.opts, &[], Some("urbit"), Path::new("/home/urbit"));
    assert!(u.contains("User=urbit\nEnvironment=\"HOME=/home/urbit\"") && u.contains("ReadWritePaths=-\"/home/urbit/sovnas\"") && u.contains("CapabilityBoundingSet=\n"), "{u}");
}
