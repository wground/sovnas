//! One ship's storage folder.
//!
//! Every path from outside is resolved by `cap-std` relative to an open
//! handle on the folder, so nothing (not `..`, not a symlink, not a race)
//! can reach outside it.  Anything that replaces or deletes data first makes
//! sure what it leaves behind is really on the disk.

use cap_std::ambient_authority;
use cap_std::fs::{Dir, File, Metadata, OpenOptions};
use rustix::fs::{openat, renameat_with, Mode, OFlags, RenameFlags};
use rustix::io::Errno;
use sovcrypt::names::{TMP, TRASH};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

/// Why something couldn't be done, in words for the person who asked.
#[derive(Debug)]
pub struct Fail(pub String);
pub type Res<T> = Result<T, Fail>;

pub fn fail<T>(s: &str) -> Res<T> {
    Err(Fail(s.into()))
}

impl From<io::Error> for Fail {
    fn from(e: io::Error) -> Fail {
        let s = e.to_string();
        Fail(s.split(" (os error").next().unwrap_or(&s).to_string())
    }
}
impl From<Errno> for Fail {
    fn from(e: Errno) -> Fail {
        io::Error::from(e).into()
    }
}

pub struct Entry {
    pub name: String,
    pub dir: bool,
    pub size: u64,
    pub modified: u64,
}

pub struct Drive {
    pub root: Dir,
    pub path: PathBuf,
}

pub fn hidden(name: &str) -> bool {
    name.starts_with(".sovnas")
}

/// The parts of a drive path like `/a/b`.
pub fn parts(p: &str) -> Res<Vec<&str>> {
    let v: Vec<&str> = p.split('/').filter(|s| !s.is_empty()).collect();
    if v.iter().any(|s| matches!(*s, "." | "..") || s.contains(['\0', '\\'])) {
        return fail("bad path");
    }
    Ok(v)
}

fn rel(parts: &[&str]) -> PathBuf {
    if parts.is_empty() {
        ".".into()
    } else {
        parts.iter().collect()
    }
}

pub fn mtime(m: &Metadata) -> u64 {
    m.modified().ok().and_then(|t| t.into_std().duration_since(UNIX_EPOCH).ok()).map_or(0, |d| d.as_secs())
}

pub fn exists(d: &Dir, name: impl AsRef<Path>) -> bool {
    d.symlink_metadata(name).is_ok()
}

/// 'a.txt' -> 'a (1).txt' and so on, until it's free.
pub fn unique(d: &Dir, name: &str) -> String {
    if !exists(d, name) {
        return name.into();
    }
    let (stem, ext) = match name.rfind('.') {
        Some(i) if i > 0 => name.split_at(i),
        _ => (name, ""),
    };
    (1..).map(|i| format!("{stem} ({i}){ext}")).find(|n| !exists(d, n)).unwrap()
}

/// Make a directory's own entries durable.
pub fn sync_dir(d: &Dir) -> Res<()> {
    // on Linux a Dir is an O_PATH handle, which can't be synced
    let f = openat(d, ".", OFlags::RDONLY | OFlags::DIRECTORY | OFlags::CLOEXEC, Mode::empty()).map_err(std::io::Error::from)?;
    Ok(std::fs::File::from(f).sync_all()?)
}

/// Rename without ever replacing anything; `false` if the name is taken.
pub fn place(from: &Dir, name: &str, to: &Dir, new: &str) -> Res<bool> {
    match renameat_with(from, name, to, new, RenameFlags::NOREPLACE) {
        Ok(()) => Ok(true),
        Err(Errno::EXIST | Errno::NOTEMPTY) => Ok(false),
        // filesystems without it (some network and FUSE ones)
        Err(Errno::INVAL | Errno::NOSYS | Errno::NOTSUP) => {
            if exists(to, new) {
                return Ok(false);
            }
            from.rename(name, to, new)?;
            Ok(true)
        }
        Err(e) => Err(e.into()),
    }
}

pub fn create_new(d: &Dir, name: &str) -> io::Result<File> {
    d.open_with(name, OpenOptions::new().write(true).read(true).create_new(true))
}

/// Replace a small file atomically and durably.
pub fn write_atomic(d: &Dir, name: &str, data: &[u8]) -> Res<()> {
    let tmp = format!("{name}.new");
    let mut f = d.open_with(&tmp, OpenOptions::new().write(true).create(true).truncate(true))?;
    f.write_all(data)?;
    f.sync_all()?;
    d.rename(&tmp, d, name)?;
    sync_dir(d)
}

pub fn read_small(d: &Dir, name: impl AsRef<Path>, max: usize) -> io::Result<Vec<u8>> {
    let mut v = vec![];
    d.open(name)?.take(max as u64 + 1).read_to_end(&mut v)?;
    if v.len() > max {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(v)
}

impl Drive {
    pub fn open(path: &Path) -> Res<Drive> {
        if !path.exists() {
            std::fs::create_dir_all(path)?;
            // only whoever runs the daemon needs to get in
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700))?;
        }
        let root = Dir::open_ambient_dir(path, ambient_authority())?;
        let d = Drive { root, path: path.canonicalize()? };
        d.clean_tmp();
        crate::vault::replay_journal(&d);
        Ok(d)
    }

    /// Unfinished uploads live in one place, so old ones are easy to find.
    pub fn tmp(&self) -> Res<Dir> {
        self.root.create_dir_all(TMP)?;
        Ok(self.root.open_dir(TMP)?)
    }

    fn clean_tmp(&self) {
        let week = std::time::Duration::from_secs(7 * 86400);
        let Ok(t) = self.root.open_dir(TMP) else { return };
        for e in t.entries().into_iter().flatten().flatten() {
            let old = e.metadata().ok().and_then(|m| m.modified().ok()).and_then(|m| m.into_std().elapsed().ok());
            if old.is_some_and(|a| a > week) {
                let _ = if e.file_type().is_ok_and(|t| t.is_dir()) { t.remove_dir_all(e.file_name()) } else { t.remove_file(e.file_name()) };
            }
        }
    }

    /// An open handle on the folder something is in, and its name there.
    pub fn parent<'a>(&self, p: &'a str) -> Res<(Dir, &'a str)> {
        let v = parts(p)?;
        let Some((name, up)) = v.split_last() else { return fail("not on the root") };
        match self.root.open_dir(rel(up)) {
            Ok(d) => Ok((d, name)),
            Err(e) if matches!(e.kind(), io::ErrorKind::NotFound | io::ErrorKind::NotADirectory) => fail("folder not found"),
            Err(e) => Err(e.into()),
        }
    }

    pub fn folder(&self, p: &str) -> Res<Dir> {
        match self.root.open_dir(rel(&parts(p)?)) {
            Ok(d) => Ok(d),
            Err(e) if e.kind() == io::ErrorKind::NotFound => fail("not found"),
            Err(e) if e.kind() == io::ErrorKind::NotADirectory => fail("not a folder"),
            Err(e) => Err(e.into()),
        }
    }

    pub fn ls(&self, p: &str) -> Res<Vec<Entry>> {
        entries(&self.folder(p)?, "")
    }

    pub fn stat(&self, p: &str) -> Res<Entry> {
        let v = parts(p)?;
        let m = self.root.metadata(rel(&v))?;
        Ok(entry(v.last().unwrap_or(&""), &m))
    }

    pub fn open_file(&self, p: &str) -> Res<(File, Metadata)> {
        let f = self.root.open(rel(&parts(p)?))?;
        let m = f.metadata()?;
        if m.is_dir() {
            return fail("is a folder");
        }
        Ok((f, m))
    }

    /// `[size mtime data]`
    pub fn read(&self, p: &str, off: u64, len: u64) -> Res<(u64, u64, Vec<u8>)> {
        let (mut f, m) = self.open_file(p)?;
        let n = len.min(m.len().saturating_sub(off)).min(sovnoun::MAX_FRAME as u64 / 2);
        f.seek(SeekFrom::Start(off))?;
        let mut v = Vec::with_capacity(n as usize);
        f.take(n).read_to_end(&mut v)?;
        Ok((m.len(), mtime(&m), v))
    }

    /// Write part of an upload; returns how big the temporary file is now.
    pub fn put(&self, tmp: &str, off: u64, data: &[u8]) -> Res<u64> {
        let ok = tmp.strip_prefix(".sovnas-up-").is_some_and(|r| {
            (1..=80).contains(&r.len()) && r.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'.')
        });
        if !ok {
            return fail("bad temp name");
        }
        let mut f = self.tmp()?.open_with(tmp, OpenOptions::new().write(true).create(true).truncate(false))?;
        f.seek(SeekFrom::Start(off))?;
        f.write_all(data)?;
        Ok(f.metadata()?.len())
    }

    /// `%write`: chunks in order; the last one puts the file in place.
    /// Returns where it landed.
    pub fn write(&self, p: &str, tmp: &str, off: u64, data: &[u8], total: u64, gunzip: bool) -> Res<Option<String>> {
        let (dir, name) = self.parent(p)?;
        let t = self.tmp()?;
        if off == 0 {
            let _ = t.remove_file(tmp);
        } else if !exists(&t, tmp) {
            return fail("upload not started");
        }
        let size = self.put(tmp, off, data)?;
        if off + (data.len() as u64) < total {
            return Ok(None);
        }
        if size != total {
            let _ = t.remove_file(tmp);
            return fail("upload incomplete");
        }
        let mut done = tmp.to_string();
        if gunzip {
            // in-ship files may be stored gzipped; land the real thing
            done.push_str(".gz");
            let r = gunzip_to(&t, tmp, &done, total);
            let _ = t.remove_file(tmp);
            if let Err(e) = r {
                let _ = t.remove_file(&done);
                return Err(e);
            }
        }
        t.open(&done)?.sync_all()?;
        let mut new = unique(&dir, name);
        while !self.land(&t, &done, &dir, &new)? {
            new = unique(&dir, name);
        }
        sync_dir(&dir)?;
        let up = parts(p)?;
        Ok(Some(up[..up.len() - 1].iter().chain([&new.as_str()]).map(|s| format!("/{s}")).collect()))
    }

    /// Move a finished temporary file into a folder, even one on another
    /// filesystem mounted inside the drive.
    pub fn land(&self, t: &Dir, tmp: &str, dir: &Dir, name: &str) -> Res<bool> {
        match renameat_with(t, tmp, dir, name, RenameFlags::NOREPLACE) {
            Ok(()) => Ok(true),
            Err(Errno::XDEV) => {
                let near = format!(".sovnas-up-{name}");
                let near = &near[..near.len().min(200)];
                let r = (|| -> Res<bool> {
                    let mut out = dir.open_with(near, OpenOptions::new().write(true).create(true).truncate(true))?;
                    io::copy(&mut t.open(tmp)?, &mut out)?;
                    out.sync_all()?;
                    place(dir, near, dir, name)
                })();
                if matches!(r, Ok(true)) {
                    t.remove_file(tmp)?;
                } else {
                    let _ = dir.remove_file(near);
                }
                r
            }
            Err(_) => place(t, tmp, dir, name),
        }
    }

    /// Everything under a path, parents first; a file yields itself as ''.
    pub fn walk(&self, p: &str) -> Res<Vec<Entry>> {
        let v = parts(p)?;
        let m = self.root.metadata(rel(&v)).map_err(|_| Fail("not found".into()))?;
        if !m.is_dir() {
            return Ok(vec![entry("", &m)]);
        }
        let mut out = vec![];
        let mut todo = vec![(self.folder(p)?, String::new())];
        while let Some((d, pre)) = todo.pop() {
            let es = entries(&d, &pre)?;
            for e in es.iter().filter(|e| e.dir).rev() {
                // links to folders are listed but not followed
                let base = &e.name[pre.len()..];
                if d.symlink_metadata(base).is_ok_and(|m| m.is_dir()) {
                    todo.push((d.open_dir(base)?, format!("{}/", e.name)));
                }
            }
            out.extend(es);
        }
        Ok(out)
    }

    pub fn mkdirs(&self, p: &str) -> Res<String> {
        let v = parts(p)?;
        let r = rel(&v);
        if self.root.metadata(&r).is_ok_and(|m| !m.is_dir()) {
            return fail(&format!("{} is a file", v.last().unwrap_or(&"")));
        }
        self.root.create_dir_all(r)?;
        Ok(v.last().unwrap_or(&"").to_string())
    }

    /// Make a folder; if the name is taken, either fail or pick another.
    pub fn mkdir(&self, p: &str, bump: bool) -> Res<String> {
        let (d, name) = self.parent(p)?;
        loop {
            let n = if bump { unique(&d, name) } else { name.into() };
            match d.create_dir(&n) {
                Err(e) if e.kind() == io::ErrorKind::AlreadyExists && !bump => return fail("already exists"),
                Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
                r => {
                    r?;
                    return Ok(n);
                }
            }
        }
    }

    /// Delete into the trash folder.
    pub fn rm(&self, p: &str) -> Res<String> {
        if parts(p)?.is_empty() {
            return fail("cannot delete the root");
        }
        let (d, name) = self.parent(p)?;
        if !exists(&d, name) {
            return fail("not found");
        }
        self.root.create_dir_all(TRASH)?;
        let t = self.root.open_dir(TRASH)?;
        let now = std::time::SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs());
        while !place(&d, name, &t, &unique(&t, &format!("{now}-{name}")))? {}
        Ok(name.into())
    }

    pub fn mv(&self, a: &str, b: &str) -> Res<String> {
        let (va, vb) = (parts(a)?, parts(b)?);
        if va.is_empty() || vb.is_empty() {
            return fail("cannot move the root");
        }
        if vb.starts_with(&va) {
            return fail("cannot move a folder into itself");
        }
        let (da, na) = self.parent(a)?;
        if !exists(&da, na) {
            return fail("not found");
        }
        let Ok((db, nb)) = self.parent(b) else { return fail("destination folder not found") };
        if !place(&da, na, &db, nb)? {
            return fail("destination already exists");
        }
        Ok(nb.into())
    }

    /// Up to 200 things whose name contains `q`, with their full paths.
    pub fn find(&self, p: &str, q: &str) -> Res<Vec<Entry>> {
        let q = q.to_lowercase();
        let pre: String = parts(p)?.iter().map(|s| format!("/{s}")).collect();
        let hit = |e: &Entry| e.name.rsplit('/').next().unwrap_or("").to_lowercase().contains(&q);
        Ok(self
            .walk(p)?
            .into_iter()
            .filter(hit)
            .take(200)
            .map(|e| Entry { name: format!("{pre}/{}", e.name), ..e })
            .collect())
    }

    /// `[free total]` in bytes
    pub fn df(&self) -> (u64, u64) {
        rustix::fs::fstatvfs(&self.root).map_or((0, 0), |s| (s.f_bavail * s.f_frsize, s.f_blocks * s.f_frsize))
    }
}

fn entry(name: &str, m: &Metadata) -> Entry {
    Entry { name: name.into(), dir: m.is_dir(), size: if m.is_dir() { 0 } else { m.len() }, modified: mtime(m) }
}

/// What's in a folder, sorted, without our own files or anything unreadable.
pub fn entries(d: &Dir, pre: &str) -> Res<Vec<Entry>> {
    let mut out = vec![];
    for e in d.entries()? {
        let Ok(name) = e?.file_name().into_string() else { continue };
        if hidden(&name) {
            continue;
        }
        if let Ok(m) = d.metadata(&name) {
            out.push(entry(&format!("{pre}{name}"), &m));
        }
    }
    out.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(out)
}

fn gunzip_to(t: &Dir, from: &str, to: &str, packed: u64) -> Res<()> {
    let src = flate2::read::MultiGzDecoder::new(io::BufReader::with_capacity(1 << 16, t.open(from)?));
    let mut out = t.open_with(to, OpenOptions::new().write(true).create(true).truncate(true))?;
    // a small file that unpacks to fill the disk isn't anyone's document
    let most = (packed * 200).max(1 << 30);
    if io::copy(&mut src.take(most + 1), &mut out)? > most {
        return fail("this compressed file expands to an unreasonable size");
    }
    Ok(())
}
