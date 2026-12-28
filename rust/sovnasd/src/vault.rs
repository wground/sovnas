//! The encrypted host disk, as seen by something without keys.
//!
//! Names, records and headers arrive from the owner's client already
//! encrypted (docs/encryption.md).  All this does is put them where they're
//! told, never replacing anything, and in an order that survives a power cut.

use crate::drive::*;
use cap_std::fs::{Dir, OpenOptions};
use sovcrypt::names::{is_arrival, is_enc, DIR_REC, JOURNAL, TRASH, VAULT};
use sovcrypt::prim::{ct_eq, h};
use sovcrypt::{dir, file, ring};
use std::io::{self, Read, Seek, SeekFrom, Write};

/// What something is to be called: its name on disk, the full encoded name
/// if that's a long one, and its header (a file) or record (a folder).
pub struct New {
    pub name: String,
    pub full: String,
    pub head: Vec<u8>,
}

/// Listing flags.
pub const DIR: u8 = 1;
/// Not encrypted; its name is left out, since the ship isn't to see it.
pub const PLAIN: u8 = 2;

/// Check a path of encrypted names; only the trash may come first.
pub fn check(p: &str) -> Res<Vec<&str>> {
    let v = parts(p)?;
    let ok = v.iter().enumerate().all(|(i, s)| is_enc(s) || is_arrival(s) || (i == 0 && *s == TRASH));
    if ok {
        Ok(v)
    } else {
        fail("bad path")
    }
}

impl New {
    fn check(&self, is_dir: bool) -> Res<()> {
        let long = self.name.starts_with("sl-");
        let head = if is_dir { dir::is_record(&self.head) } else { file::is_file(&self.head) && self.head.len() == file::HEAD };
        if !is_enc(&self.name) || long == self.full.is_empty() || self.full.len() > 1024 || !head {
            return fail("bad name");
        }
        Ok(())
    }

    /// A long name's other half goes first, so the name is never a puzzle.
    fn sidecar(&self, d: &Dir) -> Res<()> {
        if !self.full.is_empty() {
            write_atomic(d, &format!("{}.name", self.name), self.full.as_bytes())?;
        }
        Ok(())
    }
}

fn drop_sidecar(d: &Dir, name: &str) {
    if name.starts_with("sl-") {
        let _ = d.remove_file(format!("{name}.name"));
    }
}

fn is_dir(d: &Dir, name: &str) -> bool {
    d.symlink_metadata(name).is_ok_and(|m| m.is_dir())
}

pub fn on(d: &Drive) -> bool {
    exists(&d.root, VAULT)
}

pub fn record(d: &Dir) -> Option<Vec<u8>> {
    read_small(d, DIR_REC, dir::MAX).ok().filter(|r| dir::is_record(r))
}

/// The header or record of something in `d`, if it's one of ours.
pub fn head_of(d: &Dir, name: &str) -> Option<Vec<u8>> {
    if is_dir(d, name) {
        return (is_enc(name) || is_arrival(name)).then(|| record(&d.open_dir(name).ok()?)).flatten();
    }
    if !is_enc(name) {
        return None;
    }
    let mut b = [0u8; file::HEAD];
    d.open(name).ok()?.read_exact(&mut b).ok()?;
    file::is_file(&b).then(|| b.to_vec())
}

// -------------------------------------------------------------- listings ---

fn row(out: &mut Vec<u8>, flags: u8, name: &str, full: &str, size: u64, modified: u64, head: &[u8]) {
    out.push(flags);
    for s in [name.as_bytes(), full.as_bytes()] {
        out.extend_from_slice(&(s.len() as u16).to_le_bytes());
        out.extend_from_slice(s);
    }
    out.extend_from_slice(&size.to_le_bytes());
    out.extend_from_slice(&modified.to_le_bytes());
    out.extend_from_slice(&(head.len() as u16).to_le_bytes());
    out.extend_from_slice(head);
}

/// One folder's rows; returns the encrypted folders in it.
fn rows(d: &Dir, pre: &str, dirs_only: bool, out: &mut Vec<u8>) -> Res<Vec<String>> {
    let es = entries(d, "")?;
    let mut sub = vec![];
    for e in &es {
        if e.name.strip_suffix(".name").is_some_and(|n| n.starts_with("sl-") && is_enc(n)) {
            continue;
        }
        let head = head_of(d, &e.name);
        if dirs_only && !(e.dir && head.is_some()) {
            continue;
        }
        let flags = if e.dir { DIR } else { 0 };
        let Some(head) = head else {
            row(out, flags | PLAIN, "", "", 0, 0, &[]);
            continue;
        };
        let full = if e.name.starts_with("sl-") {
            read_small(d, format!("{}.name", e.name), 1024).ok().and_then(|b| String::from_utf8(b).ok()).unwrap_or_default()
        } else {
            String::new()
        };
        row(out, flags, &format!("{pre}{}", e.name), &full, e.size, e.modified, &head);
        if e.dir {
            sub.push(e.name.clone());
        }
    }
    Ok(sub)
}

/// A folder: its own record, then a row for everything in it.
pub fn ls(d: &Drive, p: &str) -> Res<Vec<u8>> {
    check(p)?;
    let f = d.folder(p)?;
    let mut out = own(&f, p)?;
    rows(&f, "", false, &mut out)?;
    Ok(out)
}

fn own(f: &Dir, p: &str) -> Res<Vec<u8>> {
    let rec = record(f).unwrap_or_default();
    if rec.is_empty() && p != format!("/{TRASH}") {
        return fail("this folder has lost its key record (.sovnas-dir)");
    }
    let mut out = (rec.len() as u16).to_le_bytes().to_vec();
    out.extend_from_slice(&rec);
    Ok(out)
}

/// The same for everything below, parents first, names relative to `p`.
pub fn walk(d: &Drive, p: &str, dirs_only: bool) -> Res<Vec<u8>> {
    check(p)?;
    let f = d.folder(p)?;
    let mut out = own(&f, p)?;
    let mut todo = vec![(f, String::new())];
    while let Some((f, pre)) = todo.pop() {
        for n in rows(&f, &pre, dirs_only, &mut out)?.iter().rev() {
            todo.push((f.open_dir(n)?, format!("{pre}{n}/")));
        }
    }
    Ok(out)
}

// --------------------------------------------------------------- changes ---

pub fn read_ring(d: &Drive) -> Option<Vec<u8>> {
    read_small(&d.root, VAULT, ring::MAX).ok()
}

pub fn write_ring(d: &Drive, b: &[u8]) -> Res<()> {
    if ring::Ring::decode(b).is_none() {
        return fail("not a keyring");
    }
    write_atomic(&d.root, VAULT, b)
}

pub fn set_record(d: &Drive, p: &str, rec: &[u8]) -> Res<()> {
    if !dir::is_record(rec) || rec.len() > dir::MAX {
        return fail("bad folder record");
    }
    if check(p)?.is_empty() {
        d.root.create_dir_all(TRASH)?;
    }
    write_atomic(&d.folder(p)?, DIR_REC, rec)
}

fn write_head(d: &Dir, name: &str, head: &[u8]) -> Res<()> {
    let mut f = d.open_with(name, OpenOptions::new().write(true))?;
    f.write_all(head)?;
    Ok(f.sync_all()?)
}

/// Finish an upload: its blocks are all in the temporary file.
pub fn commit(d: &Drive, p: &str, tmp: &str, total: u64, over: bool, new: &New) -> Res<()> {
    check(p)?;
    new.check(false)?;
    let dst = d.folder(p)?;
    let t = d.tmp()?;
    d.put(tmp, 0, &new.head)?;
    let f = t.open_with(tmp, OpenOptions::new().read(true).write(true))?;
    if f.metadata()?.len() != total {
        return fail("upload incomplete");
    }
    f.sync_all()?;
    new.sidecar(&dst)?;
    if over && exists(&dst, &new.name) {
        t.rename(tmp, &dst, &new.name)?;
    } else if !d.land(&t, tmp, &dst, &new.name)? {
        // the blocks stay, so the client can try another name
        return fail("already exists");
    }
    sync_dir(&dst)
}

/// A folder with its record already inside, or nothing.
fn make_dir(d: &Drive, dst: &Dir, name: &str, rec: &[u8]) -> Res<bool> {
    let t = d.tmp()?;
    let tmp = format!("dir-{}", sovcrypt::prim::hex(&random::<8>()));
    t.create_dir(&tmp)?;
    let made = (|| {
        write_atomic(&t.open_dir(&tmp)?, DIR_REC, rec)?;
        place(&t, &tmp, dst, name)
    })();
    if !matches!(made, Ok(true)) {
        let _ = t.remove_dir_all(&tmp);
    }
    if matches!(made, Ok(true)) {
        sync_dir(dst)?;
    }
    made
}

pub fn random<const N: usize>() -> [u8; N] {
    let mut b = [0; N];
    getrandom::fill(&mut b).expect("the system has no randomness");
    b
}

pub fn mkdir(d: &Drive, p: &str, new: &New) -> Res<()> {
    check(p)?;
    new.check(true)?;
    let dst = d.folder(p)?;
    if exists(&dst, &new.name) {
        return fail("already exists");
    }
    new.sidecar(&dst)?;
    if !make_dir(d, &dst, &new.name, &new.head)? {
        return fail("already exists");
    }
    Ok(())
}

/// Something to move: from a folder and name, to a folder and new name.
pub struct Move<'a> {
    pub from: &'a str,
    pub name: &'a str,
    pub to: &'a str,
    pub new: &'a New,
}

/// Move or rename things, giving each its new header.  A header and a name
/// only work together, so both changes go through the journal.
pub fn moves(d: &Drive, ms: &[Move]) -> Res<()> {
    let mut jobs = vec![];
    for m in ms {
        let (mut from, to) = (check(m.from)?, check(m.to)?);
        if !(is_enc(m.name) || is_arrival(m.name)) {
            return fail("bad name");
        }
        let src = d.folder(m.from)?;
        let Some(old) = head_of(&src, m.name) else { return fail("not found") };
        let folder = is_dir(&src, m.name);
        m.new.check(folder)?;
        from.push(m.name);
        if to.starts_with(&from) {
            return fail("cannot move a folder into itself");
        }
        // a file keeps its nonce for life; anything else is another file
        if !folder && old[..24] != m.new.head[..24] {
            return fail("this file has changed");
        }
        let dst = d.folder(m.to)?;
        let same = m.from == m.to && m.name == m.new.name;
        if !same && exists(&dst, &m.new.name) {
            return fail("already exists");
        }
        jobs.push(Job {
            from: m.from.into(),
            name: m.name.into(),
            to: m.to.into(),
            new: m.new.name.clone(),
            full: m.new.full.clone(),
            old: h(&[&old]),
            head: m.new.head.clone(),
        });
    }
    // one that failed half way (a full disk, say) has to finish first
    if exists(&d.root, JOURNAL) {
        replay_journal(d);
        if exists(&d.root, JOURNAL) {
            return fail("an earlier move could not be finished; check the disk");
        }
    }
    write_atomic(&d.root, JOURNAL, &encode_journal(&jobs))?;
    let mut touched = vec![];
    for j in &jobs {
        let (src, dst) = (d.folder(&j.from)?, d.folder(&j.to)?);
        let new = New { name: j.new.clone(), full: j.full.clone(), head: vec![] };
        new.sidecar(&dst)?;
        let same = j.from == j.to && j.name == j.new;
        if !same && !place(&src, &j.name, &dst, &j.new)? {
            return fail("already exists");
        }
        rehead(&dst, j)?;
        if !same {
            drop_sidecar(&src, &j.name);
        }
        for p in [&j.from, &j.to] {
            if !touched.contains(p) {
                touched.push(p.clone());
            }
        }
    }
    for p in &touched {
        sync_dir(&d.folder(p)?)?;
    }
    let _ = d.root.remove_file(JOURNAL);
    Ok(())
}

fn rehead(dst: &Dir, j: &Job) -> Res<()> {
    if is_dir(dst, &j.new) {
        write_atomic(&dst.open_dir(&j.new)?, DIR_REC, &j.head)
    } else {
        write_head(dst, &j.new, &j.head)
    }
}

/// Delete: into an arrival of its own in the trash, which only the owner
/// can open.
pub fn trash(d: &Drive, p: &str, name: &str, arrival: &str, rec: &[u8], new: &New) -> Res<()> {
    if !is_arrival(arrival) || !dir::is_sealed(rec) || check(p)?.first() == Some(&TRASH) {
        return fail("bad request");
    }
    if head_of(&d.folder(p)?, name).is_none() {
        return fail("not found");
    }
    d.root.create_dir_all(TRASH)?;
    let t = d.root.open_dir(TRASH)?;
    if !make_dir(d, &t, arrival, rec)? {
        return fail("already exists");
    }
    let to = format!("/{TRASH}/{arrival}");
    let r = moves(d, &[Move { from: p, name, to: &to, new }]);
    if r.is_err() {
        let _ = t.remove_dir_all(arrival);
    }
    r
}

/// Delete for good: a trash arrival with what's in it, or an arrival
/// elsewhere once it's empty.
pub fn drop(d: &Drive, p: &str) -> Res<()> {
    let v = check(p)?;
    let Some((name, up)) = v.split_last() else { return fail("bad path") };
    if !is_arrival(name) {
        return fail("only the trash can be emptied");
    }
    let (dir, _) = d.parent(p)?;
    if up == [TRASH] {
        dir.remove_dir_all(name)?;
    } else {
        let a = dir.open_dir(name)?;
        if a.entries()?.flatten().any(|e| e.file_name() != DIR_REC) {
            return fail("not empty");
        }
        a.remove_file(DIR_REC)?;
        dir.remove_dir(name)?;
    }
    sync_dir(&dir)
}

// --------------------------------------------------------------- journal ---

struct Job {
    from: String,
    name: String,
    to: String,
    new: String,
    full: String,
    /// What the header or record was, so a stale journal can't touch
    /// something else that has taken the name since.
    old: [u8; 32],
    head: Vec<u8>,
}

fn encode_journal(jobs: &[Job]) -> Vec<u8> {
    let mut b = vec![];
    for j in jobs {
        for s in [j.from.as_bytes(), j.name.as_bytes(), j.to.as_bytes(), j.new.as_bytes(), j.full.as_bytes(), &j.old, &j.head] {
            b.extend_from_slice(&(s.len() as u32).to_le_bytes());
            b.extend_from_slice(s);
        }
    }
    [&h::<32>(&[&b])[..], &b].concat()
}

fn decode_journal(b: &[u8]) -> Option<Vec<Job>> {
    let (sum, b) = b.split_at_checked(32)?;
    if !ct_eq(sum, &h::<32>(&[b])) {
        return None; // it never finished being written, so nothing was moved
    }
    let mut r = sovcrypt::prim::Reader(b);
    let mut jobs = vec![];
    while !r.done() {
        let mut f = || -> Option<Vec<u8>> {
            let n = r.u32()? as usize;
            Some(r.take(n)?.to_vec())
        };
        let mut s = || String::from_utf8(f()?).ok();
        let (from, name, to, new, full) = (s()?, s()?, s()?, s()?, s()?);
        jobs.push(Job { from, name, to, new, full, old: f()?.try_into().ok()?, head: f()? });
    }
    Some(jobs)
}

#[cfg(test)]
pub fn write_journal_for_test(d: &Drive, from: &str, name: &str, to: &str, new: &New, old: &[u8]) {
    let j = Job {
        from: from.into(),
        name: name.into(),
        to: to.into(),
        new: new.name.clone(),
        full: new.full.clone(),
        old: h(&[old]),
        head: new.head.clone(),
    };
    write_atomic(&d.root, JOURNAL, &encode_journal(&[j])).unwrap();
}

/// Finish whatever a crash interrupted.
pub fn replay_journal(d: &Drive) {
    let Ok(b) = read_small(&d.root, JOURNAL, 64 << 20) else { return };
    let (mut done, mut failed) = (0, 0);
    for j in decode_journal(&b).unwrap_or_default() {
        let step = || -> Res<bool> {
            let (src, dst) = (d.folder(&j.from)?, d.folder(&j.to)?);
            let is_old = |f: &Dir, n: &str| head_of(f, n).is_some_and(|x| h::<32>(&[&x]) == j.old);
            if is_old(&src, &j.name) {
                New { name: j.new.clone(), full: j.full.clone(), head: vec![] }.sidecar(&dst)?;
                if !(j.from == j.to && j.name == j.new) && !place(&src, &j.name, &dst, &j.new)? {
                    return Ok(false);
                }
                drop_sidecar(&src, &j.name);
            } else {
                // renamed already; a file is known by its nonce, even if
                // its header was only half written
                let now = head_of(&dst, &j.new);
                let ours = match &now {
                    Some(x) if is_dir(&dst, &j.new) => h::<32>(&[x]) == j.old,
                    Some(x) => x[..24] == j.head[..24] && *x != j.head,
                    None => false,
                };
                if !ours {
                    return Ok(false);
                }
            }
            rehead(&dst, &j)?;
            sync_dir(&dst)?;
            Ok(true)
        };
        match step() {
            Ok(yes) => done += yes as u32,
            // gone since: nothing to finish
            Err(Fail(m)) if m == "not found" => {}
            Err(_) => failed += 1,
        }
    }
    if done > 0 {
        crate::log(&format!("finished {done} interrupted moves"));
    }
    if failed > 0 {
        crate::log(&format!("{failed} interrupted moves still can't be finished; will try again"));
        return;
    }
    let _ = d.root.remove_file(JOURNAL);
}

/// Part of a stored file, for the local network.
pub fn open_raw(d: &Drive, p: &str) -> Res<(cap_std::fs::File, u64)> {
    let v = check(p)?;
    if v.first() == Some(&TRASH) && v.len() < 3 || v.is_empty() {
        return fail("bad path");
    }
    let (f, m) = d.open_file(p)?;
    Ok((f, m.len()))
}

pub fn copy_range(f: &mut (impl Read + Seek), at: u64, mut left: u64, out: &mut impl Write) -> io::Result<()> {
    f.seek(SeekFrom::Start(at))?;
    let mut buf = vec![0u8; 256 * 1024];
    while left > 0 {
        let n = buf.len().min(left.min(usize::MAX as u64) as usize);
        let n = f.read(&mut buf[..n])?;
        if n == 0 {
            return Err(io::ErrorKind::UnexpectedEof.into());
        }
        out.write_all(&buf[..n])?;
        left -= n as u64;
    }
    Ok(())
}
