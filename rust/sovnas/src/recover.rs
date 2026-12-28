//! Decrypting a storage folder without a ship.

use sovcrypt::file::{self, Blocks, HEAD};
use sovcrypt::names::{self, bind, DIR_REC, ROOT, TRASH, VAULT};
use sovcrypt::prim::{Key, TAG};
use sovcrypt::ring::{self, Account, Ring, Stretch};
use sovcrypt::dir;
use std::fs::{self, File};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use unicode_normalization::UnicodeNormalization;

/// Open the keyring with a recovery key or, failing that, a passphrase.
pub fn unlock(vault: &[u8], secret: &str) -> Option<(Ring, Account)> {
    if let Some(rk) = ring::parse_recovery(secret) {
        if let Some((r, a, _)) = Ring::unlock(vault, ring::RECOVERY, &ring::recovery_seed(&rk)) {
            return Some((r, a));
        }
    }
    let text = zeroize::Zeroizing::new(secret.nfkc().collect::<String>());
    for s in Ring::decode(vault)?.slots.iter().filter(|s| s.kind == ring::PASSPHRASE) {
        let Some(seed) = Stretch::decode(&s.params).and_then(|st| st.seed(&text)) else { continue };
        if let Some((r, a, _)) = Ring::unlock(vault, ring::PASSPHRASE, &seed) {
            return Some((r, a));
        }
    }
    None
}

pub struct Recovery {
    accounts: Vec<Account>,
    copy_plain: bool,
    pub files: u64,
    pub problems: Vec<String>,
}

/// The keys a folder's contents may be under: its own, and its old one while
/// they're being replaced.
type Keys = Vec<Key>;

fn free_name(to: &Path, name: &str) -> PathBuf {
    let (stem, ext) = match name.rfind('.') {
        Some(i) if i > 0 => name.split_at(i),
        _ => (name, ""),
    };
    let mut p = to.join(name);
    let mut i = 1;
    while p.symlink_metadata().is_ok() {
        p = to.join(format!("{stem} ({i}){ext}"));
        i += 1;
    }
    p
}

impl Recovery {
    pub fn new(r: &Ring, a: Account, copy_plain: bool) -> Recovery {
        let mut accounts = vec![];
        accounts.extend(r.previous(&a));
        accounts.insert(0, a);
        Recovery { accounts, copy_plain, files: 0, problems: vec![] }
    }

    fn oops(&mut self, p: &Path, m: &str) {
        self.problems.push(format!("{}: {m}", p.display()));
    }

    pub fn run(&mut self, from: &Path, to: &Path, trash: bool) -> io::Result<()> {
        let rec = fs::read(from.join(DIR_REC)).unwrap_or_default();
        let volumes: Vec<Key> = self.accounts.iter().map(|a| a.volume()).collect();
        match volumes.iter().find_map(|v| dir::unwrap(v, &rec)) {
            Some(d) => {
                if d.bind != bind(ROOT) {
                    self.oops(from, "this isn't the top of the drive; recovering it anyway");
                }
                self.folder(from, to, &keys(d))?;
            }
            None => self.oops(from, "the top folder's key record is missing or doesn't open"),
        }
        if trash && from.join(TRASH).is_dir() {
            // deleted things have keys of their own
            self.folder(&from.join(TRASH), &to.join("Trash"), &vec![])?;
        }
        Ok(())
    }

    fn folder(&mut self, from: &Path, to: &Path, ks: &Keys) -> io::Result<()> {
        fs::create_dir_all(to)?;
        let mut es: Vec<_> = fs::read_dir(from)?.flatten().collect();
        es.sort_by_key(|e| e.file_name());
        for e in es {
            let p = e.path();
            let Ok(disk) = e.file_name().into_string() else {
                self.oops(&p, "a name that isn't text");
                continue;
            };
            let is_dir = e.file_type()?.is_dir();
            if disk.starts_with(".sovnas") || (disk.starts_with("sl-") && disk.ends_with(".name")) {
                continue;
            }
            if is_dir && names::is_arrival(&disk) {
                // locked with our public key, not yet moved into place
                let rec = fs::read(p.join(DIR_REC)).unwrap_or_default();
                match self.accounts.iter().find_map(|a| dir::unwrap_sealed(&a.kem_seed(), &rec)) {
                    Some(a) => self.folder(&p, to, &vec![a.dk])?,
                    None => self.oops(&p, "doesn't open with these keys"),
                }
                continue;
            }
            let enc = if disk.starts_with("sl-") { fs::read_to_string(from.join(format!("{disk}.name"))).unwrap_or_default() } else { disk.clone() };
            let Some((name, _)) = ks.iter().find_map(|k| Some((names::open_name(k, enc.trim())?, k))) else {
                if self.copy_plain && !names::is_enc(&disk) {
                    copy(&p, &free_name(to, &disk))?;
                    self.files += 1;
                } else {
                    self.oops(&p, "isn't encrypted, or not with these keys");
                }
                continue;
            };
            let out = free_name(to, &name);
            if is_dir {
                let rec = fs::read(p.join(DIR_REC)).unwrap_or_default();
                match ks.iter().find_map(|k| dir::unwrap(k, &rec)) {
                    Some(d) => {
                        if d.bind != bind(enc.trim()) {
                            self.oops(&out, "this folder was renamed or swapped by something other than SovNAS");
                        }
                        self.folder(&p, &out, &keys(d))?
                    }
                    None => self.oops(&out, "the folder's key record is missing or doesn't open"),
                }
            } else {
                match self.file(&p, &out, ks, enc.trim()) {
                    Ok(None) => self.files += 1,
                    Ok(Some(note)) => {
                        self.files += 1;
                        self.oops(&out, note)
                    }
                    Err(e) => self.oops(&out, &e.to_string()),
                }
            }
        }
        Ok(())
    }

    fn file(&mut self, from: &Path, to: &Path, ks: &Keys, enc: &str) -> io::Result<Option<&'static str>> {
        let bad = |m: &str| io::Error::other(m.to_string());
        let mut f = File::open(from)?;
        let meta = f.metadata()?;
        let mut head = [0u8; HEAD];
        f.read_exact(&mut head)?;
        let h = ks.iter().find_map(|k| file::open_head(k, &head)).ok_or_else(|| bad("the file's key doesn't open"))?;
        if meta.len() != file::stored_size(h.lb, h.size) {
            return Err(bad("damaged: the wrong length"));
        }
        let b = Blocks::of(&h);
        // next to where it goes, so a half-decrypted file is never mistaken for a whole one
        let part = to.with_file_name(format!("{}.part", to.file_name().unwrap().to_string_lossy()));
        let r = (|| {
            let mut out = File::create(&part)?;
            let step = (1usize << h.lb) + TAG;
            let many = (1 << 20) / step + 1;
            let mut buf = vec![0u8; step * many];
            let (mut i, mut left) = (0u64, meta.len() - HEAD as u64);
            while left > 0 {
                let n = (buf.len() as u64).min(left) as usize;
                f.read_exact(&mut buf[..n])?;
                let got = b.open(i, &mut buf[..n]).ok_or_else(|| bad("damaged, or tampered with"))?;
                out.write_all(&buf[..got])?;
                left -= n as u64;
                i += many as u64;
            }
            if let Ok(m) = meta.modified() {
                let _ = out.set_times(fs::FileTimes::new().set_modified(m));
            }
            drop(out);
            fs::rename(&part, to)
        })();
        if r.is_err() {
            let _ = fs::remove_file(&part);
        }
        r.map(|_| (h.bind != bind(enc)).then_some("recovered, but it was renamed or swapped by something other than SovNAS, so this may not be its real name"))
    }
}

fn keys(d: dir::Dir) -> Keys {
    std::iter::once(d.dk).chain(d.prev).collect()
}

fn copy(from: &Path, to: &Path) -> io::Result<()> {
    if from.is_dir() {
        fs::create_dir_all(to)?;
        for e in fs::read_dir(from)?.flatten() {
            copy(&e.path(), &to.join(e.file_name()))?;
        }
        return Ok(());
    }
    fs::copy(from, to).map(|_| ())
}

pub fn main(from: &str, to: &str, key_file: Option<String>, trash: bool, copy_plain: bool) {
    let (from, to) = (Path::new(from), Path::new(to));
    let vault = fs::read(from.join(VAULT)).unwrap_or_else(|e| crate::die(&format!("can't read {VAULT} in {}: {e}", from.display())));
    let Some(r) = Ring::decode(&vault) else { crate::die("the keyring file is damaged, or from a version this program doesn't know") };
    if to.read_dir().is_ok_and(|mut d| d.next().is_some()) {
        crate::die(&format!("{} isn't empty; give a new folder to write to", to.display()));
    }
    if let (Ok(a), Ok(b)) = (from.canonicalize(), std::path::absolute(to)) {
        if b.starts_with(&a) {
            crate::die("the output folder can't be inside the storage folder");
        }
    }
    let secret = match key_file {
        Some(f) => zeroize::Zeroizing::new(fs::read_to_string(&f).unwrap_or_else(|e| crate::die(&format!("can't read {f}: {e}"))).trim_end_matches(['\r', '\n']).to_string()),
        None => crate::ask_secret("Recovery key or passphrase: "),
    };
    let Some((_, a)) = unlock(&vault, &secret) else { crate::die("that doesn't open this keyring; check it for typos") };
    let mut rec = Recovery::new(&r, a, copy_plain);
    if let Err(e) = rec.run(from, to, trash) {
        eprintln!("stopped: {e}");
        rec.problems.push(e.to_string());
    }
    println!("{} files recovered into {}", rec.files, to.display());
    for p in &rec.problems {
        eprintln!("problem: {p}");
    }
    if !rec.problems.is_empty() {
        std::process::exit(1);
    }
}
