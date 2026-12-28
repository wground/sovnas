//! Encrypting what's still plain, on the disk itself.
//!
//! All this has is the owner's public key.  Whatever is plain in an encrypted
//! folder goes into an *arrival*: a folder with a key we make up, sealed to
//! that public key, and forget.  The owner's client moves arrivals into place
//! when it's next unlocked.  Nothing about the files goes through the ship,
//! not even their names: it hears only how far along we are.
//!
//! An original is deleted only once its encrypted copy is certainly on the
//! disk.  Stopping at any point loses nothing: the next pass starts from
//! whatever is still plain.

use crate::drive::*;
use crate::vault;
use cap_std::fs::{Dir, OpenOptions};
use sovcrypt::dir::{self, Arrival};
use sovcrypt::file::{self, Blocks, Head, Sealer};
use sovcrypt::names::{self, is_arrival, is_enc, DIR_REC, TRASH};
use sovcrypt::prim::{hex, random_key, Key};
use std::io::{Read, Write};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

#[derive(Clone, Default)]
pub struct Status {
    pub done: u64,
    pub total: u64,
    pub left: u64,
    pub bad: u64,
    /// Never says which file: this goes to the ship.
    pub msg: String,
    pub fin: bool,
}

/// Each holds two open folders, and macOS allows 256 files by default.
const FLUSH_FILES: usize = 32;

struct Pass<'a> {
    d: &'a Drive,
    pk: &'a [u8],
    st: Status,
    told: Instant,
    tell: &'a mut dyn FnMut(&Status),
    /// Encrypted, renamed into place, not yet known to be durable.
    pending: Vec<(Dir, String, Dir)>,
}

fn fill(b: &mut [u8]) {
    b.copy_from_slice(&{
        let mut v = vec![0; b.len()];
        getrandom::fill(&mut v).expect("the system has no randomness");
        v
    });
}

pub fn run(d: &Drive, pk: &[u8], tell: &mut dyn FnMut(&Status)) {
    let mut p = Pass { d, pk, st: Status::default(), told: Instant::now(), tell, pending: vec![] };
    if let Err(Fail(m)) = p.all() {
        p.st.bad += 1;
        p.st.msg = m;
    }
    p.st.fin = true;
    p.st.left = 0;
    (p.tell)(&p.st);
}

/// Things in an encrypted folder that aren't encrypted.
fn plain(f: &Dir) -> Res<(Vec<String>, Vec<String>)> {
    let (mut plain, mut enc) = (vec![], vec![]);
    for e in f.entries()? {
        let Ok(n) = e?.file_name().into_string() else { continue };
        if n.starts_with(".sovnas-up-") {
            let _ = f.remove_file(&n); // left behind by an older daemon
        } else if hidden(&n) || (n.ends_with(".name") && n.starts_with("sl-") && is_enc(&n[..n.len() - 5])) {
            continue;
        } else if vault::head_of(f, &n).is_none() {
            plain.push(n);
        } else if f.symlink_metadata(&n).is_ok_and(|m| m.is_dir()) {
            enc.push(n);
        }
    }
    plain.sort();
    Ok((plain, enc))
}

fn measure(f: &Dir, names: &[String]) -> (u64, u64) {
    let (mut items, mut bytes) = (0, 0);
    for n in names.iter().filter(|n| !n.starts_with(".sovnas-up-")) {
        let Ok(m) = f.symlink_metadata(n) else { continue };
        items += 1;
        if m.is_file() {
            bytes += m.len();
        } else if m.is_dir() {
            let Ok(s) = f.open_dir(n) else { continue };
            let all: Vec<String> =
                s.entries().into_iter().flatten().flatten().filter_map(|e| e.file_name().into_string().ok()).collect();
            let (i, b) = measure(&s, &all);
            items += i;
            bytes += b;
        }
    }
    (items, bytes)
}

impl Pass<'_> {
    fn all(&mut self) -> Res<()> {
        // the size of the job first, for the progress bar
        let mut todo = vec![self.d.root.try_clone()?];
        if let Ok(t) = self.d.root.open_dir(TRASH) {
            todo.push(t);
        }
        while let Some(f) = todo.pop() {
            let (p, enc) = plain(&f)?;
            let (i, b) = measure(&f, &p);
            self.st.left += i;
            self.st.total += b;
            for n in enc {
                todo.push(f.open_dir(n)?);
            }
        }
        (self.tell)(&self.st);

        let mut todo = vec![self.d.root.try_clone()?];
        while let Some(f) = todo.pop() {
            let (p, enc) = plain(&f)?;
            if !p.is_empty() {
                let now = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64);
                let (a, dk) = self.arrival(&f, now)?;
                for n in p {
                    self.item(&f, &n, &a, &dk);
                }
                self.flush();
                if vault::record(&a).is_some() && a.entries()?.count() == 1 {
                    self.undo(&f, &a); // nothing could be moved into it
                }
            }
            for n in enc {
                todo.push(f.open_dir(n)?);
            }
        }
        // in the trash each thing has an arrival of its own, as when the
        // owner deletes something
        if let Ok(t) = self.d.root.open_dir(TRASH) {
            for n in plain(&t)?.0 {
                // what older versions called it: 1700000000-name
                let (when, name) = match n.split_once('-') {
                    Some((w, r)) if w.len() == 10 && !r.is_empty() => (w.parse().unwrap_or(0u64) * 1000, r),
                    _ => (0, n.as_str()),
                };
                let (a, dk) = self.arrival(&t, when)?;
                self.item_as(&t, &n, name, &a, &dk);
                self.flush();
                if a.entries()?.count() == 1 {
                    self.undo(&t, &a);
                }
            }
        }
        Ok(())
    }

    /// An empty arrival in `f`, and the key we'll forget.
    fn arrival(&self, f: &Dir, time: u64) -> Res<(Dir, Key)> {
        let dk = random_key(&mut fill);
        let a = Arrival { dk: dk.clone(), time, origin: String::new() };
        let Some(rec) = dir::wrap_sealed(self.pk, &a, &mut fill) else { return fail("bad public key") };
        let name = names::arrival_name(vault::random());
        self.make(f, &name, &rec)?;
        Ok((f.open_dir(name)?, dk))
    }

    fn make(&self, f: &Dir, name: &str, rec: &[u8]) -> Res<()> {
        let t = self.d.tmp()?;
        let tmp = format!("dir-{}", hex(&vault::random::<8>()));
        t.create_dir(&tmp)?;
        write_atomic(&t.open_dir(&tmp)?, DIR_REC, rec)?;
        if !place(&t, &tmp, f, name)? {
            t.remove_dir_all(&tmp)?;
            return fail("a name was taken");
        }
        sync_dir(f)
    }

    fn undo(&self, f: &Dir, a: &Dir) {
        let mine = vault::record(a);
        let same = |n: &String| is_arrival(n) && f.open_dir(n).ok().and_then(|d| vault::record(&d)) == mine;
        if let Some(n) = f.entries().into_iter().flatten().flatten().filter_map(|e| e.file_name().into_string().ok()).find(same) {
            let _ = a.remove_file(DIR_REC);
            let _ = f.remove_dir(n);
        }
    }

    fn oops(&mut self, m: &str) {
        self.st.bad += 1;
        self.st.msg = m.into();
    }

    fn step(&mut self) {
        self.st.left = self.st.left.saturating_sub(1);
        if self.told.elapsed().as_millis() > 500 {
            self.told = Instant::now();
            (self.tell)(&self.st);
        }
    }

    fn item(&mut self, from: &Dir, name: &str, to: &Dir, dk: &Key) {
        self.item_as(from, name, name, to, dk)
    }

    /// Move one plain thing into an encrypted folder whose key we have.
    fn item_as(&mut self, from: &Dir, name: &str, called: &str, to: &Dir, dk: &Key) {
        let r = match from.symlink_metadata(name) {
            Ok(m) if m.is_dir() => self.folder(from, name, called, to, dk),
            Ok(m) if m.is_file() => self.file(from, name, called, to, dk),
            Ok(_) => fail("left a link or special file as it was"),
            Err(e) => Err(e.into()),
        };
        if let Err(Fail(m)) = r {
            self.oops(&m);
        }
        self.step();
    }

    /// The encrypted name to use, and its sidecar already in place.
    fn name(&self, called: &str, to: &Dir, dk: &Key) -> Res<(String, String)> {
        let Some(enc) = names::seal_name(dk, called) else { return fail("a name can't be encrypted") };
        let (disk, long) = names::disk_name(&enc);
        if long {
            write_atomic(to, &format!("{disk}.name"), enc.as_bytes())?;
        }
        Ok((disk, enc))
    }

    fn folder(&mut self, from: &Dir, name: &str, called: &str, to: &Dir, dk: &Key) -> Res<()> {
        let (disk, enc) = self.name(called, to, dk)?;
        let sub = random_key(&mut fill);
        self.make(to, &disk, &dir::wrap(dk, &sub, &names::bind(&enc), None))?;
        let (src, dst) = (from.open_dir(name)?, to.open_dir(&disk)?);
        let mut all: Vec<String> = vec![];
        for e in src.entries()? {
            match e?.file_name().into_string() {
                Ok(n) if n.starts_with(".sovnas-up-") => {
                    let _ = src.remove_file(&n);
                }
                Ok(n) => all.push(n),
                Err(_) => self.oops("left a file whose name isn't text"),
            }
        }
        all.sort();
        for n in all {
            self.item(&src, &n, &dst, &sub);
        }
        self.flush();
        if from.remove_dir(name).is_err() {
            return fail("kept a folder that wasn't empty");
        }
        Ok(())
    }

    fn file(&mut self, from: &Dir, name: &str, called: &str, to: &Dir, dk: &Key) -> Res<()> {
        let mut src = from.open(name)?;
        let before = src.metadata()?;
        let size = before.len();
        let (disk, enc) = self.name(called, to, dk)?;
        let hd = Head {
            lb: file::LB,
            nonce: vault::random(),
            fk: random_key(&mut fill),
            size,
            bind: names::bind(&enc),
        };
        let t = self.d.tmp()?;
        let tmp = format!("seal-{}", hex(&vault::random::<8>()));
        let r = (|| -> Res<()> {
            let mut out = t.open_with(&tmp, OpenOptions::new().write(true).create_new(true))?;
            out.write_all(&file::seal_head(dk, &hd))?;
            let mut s = Sealer::new(Blocks::of(&hd));
            let (mut buf, mut enc) = (vec![0u8; 1 << 20], Vec::with_capacity(2 << 20));
            loop {
                let n = src.read(&mut buf)?;
                if n == 0 {
                    break;
                }
                if !s.push(&buf[..n], &mut enc) {
                    return fail("a file changed while it was being encrypted");
                }
                out.write_all(&enc)?;
                enc.clear();
                self.st.done += n as u64;
                if self.told.elapsed().as_millis() > 500 {
                    self.told = Instant::now();
                    (self.tell)(&self.st);
                }
            }
            while s.finish(&mut enc).is_some() {
                if enc.len() > 1 << 20 {
                    out.write_all(&enc)?;
                    enc.clear();
                }
            }
            out.write_all(&enc)?;
            let after = from.metadata(name)?;
            if !s.complete() || after.len() != size || after.modified().ok() != before.modified().ok() {
                return fail("a file changed while it was being encrypted");
            }
            let f = out.into_std();
            if let Ok(m) = before.modified() {
                let _ = f.set_times(std::fs::FileTimes::new().set_modified(m.into_std()));
            }
            f.sync_all()?;
            Ok(())
        })();
        if let Err(e) = r {
            let _ = t.remove_file(&tmp);
            return Err(e);
        }
        if !self.d.land(&t, &tmp, to, &disk)? {
            let _ = t.remove_file(&tmp);
            return fail("a name was taken");
        }
        self.pending.push((from.try_clone()?, name.into(), to.try_clone()?));
        if self.pending.len() >= FLUSH_FILES {
            self.flush();
        }
        Ok(())
    }

    /// Make the encrypted copies durable, then delete their originals.
    fn flush(&mut self) {
        for (from, name, to) in std::mem::take(&mut self.pending) {
            // the first of a batch does the work; the rest find it done
            if sync_dir(&to).and_then(|_| Ok(from.remove_file(&name)?)).is_err() {
                self.oops("couldn't delete an original after encrypting it");
            }
        }
    }
}
