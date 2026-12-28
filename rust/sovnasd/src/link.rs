//! One ship: its socket, its requests, its storage folder.

use crate::drive::{fail, Drive, Entry, Fail, Res};
use crate::sealing::{self, Status};
use crate::vault::{self, Move, New};
use crate::{log, mime, Options, Ships};
use sovnoun::{cue, read_frame, write_frame, Jam, Noun};
use std::io;
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

/// What the LAN server needs to know about a connected ship.
pub struct Live {
    pub token: String,
    pub drive: Arc<Drive>,
    out: Out,
}

impl Live {
    /// Tell the ship a folder changed behind its back (a direct upload).
    pub fn changed(&self, dir: &str) {
        let _ = send(&self.out, |j| {
            j.cell().cord("changed").cord(dir);
        });
    }
}

type Out = Arc<Mutex<Option<UnixStream>>>;

pub struct Link {
    pub pier: PathBuf,
    pub opts: Arc<Options>,
    pub ships: Ships,
    out: Out,
    sealing: Arc<AtomicBool>,
}

fn socket(pier: &Path) -> PathBuf {
    pier.join(".urb/dev/sovnas/sovnas")
}

pub fn has_socket(pier: &Path) -> bool {
    socket(pier).exists()
}

/// Unix socket paths are limited to about 100 bytes, and piers can be deep;
/// connect relative to the socket's folder by way of a short link to it.
fn connect(pier: &Path) -> io::Result<UnixStream> {
    let p = socket(pier);
    if p.as_os_str().len() < 100 {
        return UnixStream::connect(p);
    }
    let dir = std::env::temp_dir().join(format!("sovnasd-{}", sovcrypt::prim::hex(&vault::random::<8>())));
    std::os::unix::fs::symlink(p.parent().unwrap(), &dir)?;
    let r = UnixStream::connect(dir.join("sovnas"));
    let _ = std::fs::remove_file(&dir);
    r
}

fn send(out: &Out, f: impl FnOnce(&mut Jam)) -> io::Result<()> {
    let mut j = Jam::default();
    j.cell().cord("sovnas");
    f(&mut j);
    let frame = j.finish();
    match &mut *out.lock().unwrap() {
        Some(s) => write_frame(s, &frame),
        None => Err(io::ErrorKind::NotConnected.into()),
    }
}

fn send_status(out: &Out, s: &Status) {
    let _ = send(out, |j| {
        j.cell().cord("sealing").cell().int(s.done).cell().int(s.total).cell().int(s.left);
        j.cell().int(s.bad).cell().cord(&s.msg).yes(s.fin);
    });
}

impl Link {
    pub fn new(pier: PathBuf, opts: Arc<Options>, ships: Ships) -> Link {
        Link { pier, opts, ships, out: Default::default(), sealing: Default::default() }
    }

    /// Stay connected until the ship's socket is gone for good.
    pub fn run(self) {
        let mut wait = 1;
        let mut ship = None;
        while has_socket(&self.pier) {
            if let Ok(s) = connect(&self.pier) {
                wait = 1;
                let r = self.session(s, &mut ship);
                *self.out.lock().unwrap() = None;
                if let Some(n) = &ship {
                    self.ships.lock().unwrap().remove(n);
                    log(&format!("{n} disconnected: {}", r.err().map_or("closed".into(), |e| Fail::from(e).0)));
                }
            }
            std::thread::sleep(Duration::from_secs(wait));
            wait = (wait * 2).min(30);
        }
    }

    fn session(&self, s: UnixStream, ship: &mut Option<String>) -> io::Result<()> {
        let mut r = s.try_clone()?;
        *self.out.lock().unwrap() = Some(s);
        let mut drive = None;
        loop {
            let frame = read_frame(&mut r)?;
            let bad = || io::Error::new(io::ErrorKind::InvalidData, "unreadable message");
            let n = cue(&frame).ok_or_else(bad)?;
            drop(frame);
            let [mark, tag, rest] = n.root().tuple().ok_or_else(bad)?;
            if mark.cord() != Some("sovnas") {
                continue;
            }
            match tag.cord() {
                Some("hello") => {
                    let [our, token, ver] = rest.tuple().ok_or_else(bad)?;
                    let (our, token) = (our.cord().ok_or_else(bad)?, token.cord().ok_or_else(bad)?);
                    drive = Some(self.hello(our, token, ver.cord().unwrap_or("?"), ship)?);
                }
                Some("req") => {
                    let (id, req) = rest.cell().ok_or_else(bad)?;
                    let id = id.int().ok_or_else(bad)?;
                    self.answer(id, req, drive.as_ref())?;
                }
                _ => {}
            }
        }
    }

    fn hello(&self, our: &str, token: &str, ver: &str, ship: &mut Option<String>) -> io::Result<Arc<Drive>> {
        let name = our.strip_prefix('~').unwrap_or(our);
        if name.is_empty() || !name.bytes().all(|c| c.is_ascii_lowercase() || c == b'-') {
            return Err(io::Error::new(io::ErrorKind::InvalidData, "bad ship name"));
        }
        let root = self.opts.root_for(name);
        let d = Drive::open(&root).map_err(|Fail(m)| {
            log(&format!("~{name}: can't use {}: {m}", root.display()));
            io::Error::other(m)
        })?;
        let d = Arc::new(d);
        let ship_name = format!("~{name}");
        // the token is a secret: it's never logged
        self.ships.lock().unwrap().insert(ship_name.clone(), Live { token: token.into(), drive: d.clone(), out: self.out.clone() });
        if ship.as_ref() != Some(&ship_name) {
            log(&format!("{ship_name} connected (agent {ver}), files in {}", d.path.display()));
        }
        *ship = Some(ship_name);
        let (free, total) = d.df();
        send(&self.out, |j| {
            j.cell().cord("info").cell().cord(&d.path.to_string_lossy()).cell().int(free).cell().int(total);
            j.cell().cord(env!("CARGO_PKG_VERSION")).int(self.opts.http_port() as u64);
        })?;
        Ok(d)
    }

    fn answer(&self, id: u64, req: Noun, d: Option<&Arc<Drive>>) -> io::Result<()> {
        // the whole answer in one go: [%sovnas %res id ok body]
        let start = || {
            let mut j = Jam::default();
            j.cell().cord("sovnas").cell().cord("res").cell().int(id).cell();
            j
        };
        let mut j = start();
        let r = match d {
            None => fail("the daemon isn't ready"),
            Some(d) => self.request(req, d, &mut j),
        };
        let frame = match r {
            Ok(()) => j.finish(),
            Err(Fail(m)) => {
                let mut j = start();
                j.yes(false).cord(&m);
                j.finish()
            }
        };
        match &mut *self.out.lock().unwrap() {
            Some(s) => write_frame(s, &frame),
            None => Err(io::ErrorKind::NotConnected.into()),
        }
    }

    /// Do what's asked and write `[%.y answer]`.
    fn request(&self, req: Noun, d: &Arc<Drive>, j: &mut Jam) -> Res<()> {
        let bad = || Fail("malformed request".into());
        // a request without arguments may come as [%tag ~]
        let (tag, a) = req.cell().ok_or_else(bad)?;
        fn s<'a>(n: Noun<'a>) -> Res<&'a str> {
            n.cord().ok_or(Fail("malformed request".into()))
        }
        fn i(n: Noun) -> Res<u64> {
            n.int().ok_or(Fail("malformed request".into()))
        }
        fn o(n: Noun) -> Res<Vec<u8>> {
            n.octs().ok_or(Fail("malformed request".into()))
        }
        fn new(n: Noun) -> Res<New> {
            let [name, full, head] = n.tuple().ok_or(Fail("malformed request".into()))?;
            Ok(New { name: s(name)?.into(), full: s(full)?.into(), head: o(head)? })
        }
        let row = |j: &mut Jam, e: Entry| {
            let m = if e.dir { "" } else { mime::of(&e.name) };
            j.cell().cord(&e.name).cell().yes(e.dir).cell().int(e.size).cell().int(e.modified).cord(m);
        };
        match s(tag)? {
            "ls" => {
                let v = d.ls(s(a)?)?;
                j.yes(true).list(v, row);
            }
            "stat" => row(j.yes(true), d.stat(s(a)?)?),
            "read" => {
                let [p, off, len] = a.tuple().ok_or_else(bad)?;
                let (p, off) = (s(p)?, i(off)?);
                let (size, modified, data) = d.read(p, off, i(len)?)?;
                j.yes(true).cell().int(size).cell().cord(mime::of(p)).cell().int(modified).cell().int(off).octs(&data);
            }
            t @ ("write" | "wgz") => {
                let [p, tmp, off, data, total] = a.tuple().ok_or_else(bad)?;
                let r = d.write(s(p)?, s(tmp)?, i(off)?, &o(data)?, i(total)?, t == "wgz")?;
                j.yes(true).cell().yes(r.is_some()).cord(&r.unwrap_or_default());
            }
            "walk" => {
                let v = d.walk(s(a)?)?;
                j.yes(true).list(v, row);
            }
            "mkdirs" => {
                j.yes(true).cord(&d.mkdirs(s(a)?)?);
            }
            t @ ("mkdu" | "mkdir") => {
                j.yes(true).cord(&d.mkdir(s(a)?, t == "mkdu")?);
            }
            "rm" => {
                j.yes(true).cord(&d.rm(s(a)?)?);
            }
            "mv" => {
                let (x, y) = a.cell().ok_or_else(bad)?;
                j.yes(true).cord(&d.mv(s(x)?, s(y)?)?);
            }
            "find" => {
                let (p, q) = a.cell().ok_or_else(bad)?;
                let v = d.find(s(p)?, s(q)?)?;
                j.yes(true).list(v, row);
            }
            "df" => {
                let (free, total) = d.df();
                j.yes(true).cell().int(free).int(total);
            }

            // -- the encrypted host disk --
            "vault" => {
                let oct = |j: &mut Jam, b: Vec<u8>| {
                    j.octs(&b);
                };
                j.yes(true).cell().unit(vault::read_ring(d), oct).unit(vault::record(&d.root), oct);
            }
            "vring" => {
                vault::write_ring(d, &o(a)?)?;
                j.yes(true).int(0);
            }
            "vrec" => {
                let (p, r) = a.cell().ok_or_else(bad)?;
                vault::set_record(d, s(p)?, &o(r)?)?;
                j.yes(true).int(0);
            }
            "vls" => {
                j.yes(true).octs(&vault::ls(d, s(a)?)?);
            }
            "vwalk" => {
                let (p, dirs) = a.cell().ok_or_else(bad)?;
                j.yes(true).octs(&vault::walk(d, s(p)?, dirs.yes().ok_or_else(bad)?)?);
            }
            "vput" => {
                let [tmp, off, data] = a.tuple().ok_or_else(bad)?;
                d.put(s(tmp)?, i(off)?, &o(data)?)?;
                j.yes(true).int(0);
            }
            "vcommit" => {
                let [p, tmp, total, over, n] = a.tuple().ok_or_else(bad)?;
                vault::commit(d, s(p)?, s(tmp)?, i(total)?, over.yes().ok_or_else(bad)?, &new(n)?)?;
                j.yes(true).int(0);
            }
            "vmkdir" => {
                let (p, n) = a.cell().ok_or_else(bad)?;
                vault::mkdir(d, s(p)?, &new(n)?)?;
                j.yes(true).int(0);
            }
            "vmv" => {
                let [p, name, to, n] = a.tuple().ok_or_else(bad)?;
                vault::moves(d, &[Move { from: s(p)?, name: s(name)?, to: s(to)?, new: &new(n)? }])?;
                j.yes(true).int(0);
            }
            "vswap" => {
                let (p, l) = a.cell().ok_or_else(bad)?;
                let p = s(p)?;
                let mut v = vec![];
                for e in l.list().ok_or_else(bad)? {
                    let (name, n) = e.cell().ok_or_else(bad)?;
                    v.push((s(name)?, new(n)?));
                }
                let ms: Vec<Move> = v.iter().map(|(name, new)| Move { from: p, name, to: p, new }).collect();
                vault::moves(d, &ms)?;
                j.yes(true).int(0);
            }
            "vtrash" => {
                let [p, name, arrival, rec, n] = a.tuple().ok_or_else(bad)?;
                vault::trash(d, s(p)?, s(name)?, s(arrival)?, &o(rec)?, &new(n)?)?;
                j.yes(true).int(0);
            }
            "vdrop" => {
                vault::drop(d, s(a)?)?;
                j.yes(true).int(0);
            }
            "vseal" => {
                self.seal(o(a)?, d);
                j.yes(true).int(0);
            }
            _ => return fail("this daemon doesn't know that request; update sovnasd"),
        }
        Ok(())
    }

    /// Encrypt whatever is still plain, in the background.
    fn seal(&self, pk: Vec<u8>, d: &Arc<Drive>) {
        if self.sealing.swap(true, Ordering::SeqCst) {
            return; // already at it; it reports as it goes
        }
        let (d, out, busy) = (d.clone(), self.out.clone(), self.sealing.clone());
        std::thread::spawn(move || {
            sealing::run(&d, &pk, &mut |s| {
                if s.fin {
                    busy.store(false, Ordering::SeqCst);
                    log(&format!("encryption pass finished: {} bytes, {} problems", s.done, s.bad));
                }
                send_status(&out, s)
            });
        });
    }
}
