//! sovnasd: the host-disk daemon for the %sovnas Urbit drive.
//!
//! Run it on the machine that runs your ship, and SovNAS gets a "Host disk"
//! backed by a real folder.  It finds ships by their %sovnas socket and
//! serves every one on the machine.  When the host disk is encrypted it has
//! no way to read it: see docs/encryption.md.

mod drive;
mod install;
mod lan;
mod link;
mod mime;
mod sealing;
#[cfg(test)]
mod tests;
mod vault;

use std::collections::{HashMap, HashSet};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU16, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const HELP: &str = "\
sovnasd: the host-disk daemon for the %sovnas Urbit drive

  sovnasd                              find ships and serve them
  sovnasd --pier /path/to/pier         serve this pier (repeatable)
  sovnasd --root '/data/sovnas/{ship}' where files are kept (default ~/sovnas/{ship})
  sovnasd --install [other options]    run at boot (systemd or launchd)
  sovnasd --uninstall                  stop that

  --http-port N    port for transfers on the local network (default 8090)
  --bind ADDR      address for those (default 0.0.0.0)
  --no-http        no local network transfers
  --user NAME      with --install on Linux: run as this user, not root
  --once           look for ships once, and stop when they do
  --version
";

pub type Ships = Arc<Mutex<HashMap<String, link::Live>>>;

pub struct Options {
    piers: Vec<PathBuf>,
    root: Option<String>,
    legacy: HashMap<String, PathBuf>,
    http: AtomicU16,
    bind: String,
    once: bool,
}

pub struct Args {
    opts: Options,
    install: bool,
    user: Option<String>,
    /// What to run the installed service with.
    rest: Vec<String>,
}

pub fn log(m: &str) {
    let t = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs());
    // days to a date (Howard Hinnant's civil_from_days)
    let (z, s) = ((t / 86400) as i64 + 719_468, t % 86400);
    let doe = z % 146_097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let (d, m0) = (doy - (153 * mp + 2) / 5 + 1, if mp < 10 { mp + 3 } else { mp - 9 });
    let y = yoe + z / 146_097 * 400 + (m0 <= 2) as i64;
    eprintln!("{y:04}-{m0:02}-{d:02}T{:02}:{:02}:{:02}Z sovnasd {m}", s / 3600, s / 60 % 60, s % 60);
}

pub fn home() -> PathBuf {
    if let Some(h) = std::env::var_os("HOME").filter(|h| !h.is_empty()) {
        return h.into();
    }
    // system services often have no HOME
    let uid = rustix::process::getuid().as_raw().to_string();
    let p = std::fs::read_to_string("/etc/passwd").unwrap_or_default();
    passwd_home(&p, &uid).unwrap_or_else(|| "/".into())
}

/// A user's home folder, by name or number, from /etc/passwd.
pub fn passwd_home(passwd: &str, who: &str) -> Option<PathBuf> {
    passwd.lines().map(|l| l.split(':').collect::<Vec<_>>()).find(|f| f.len() > 5 && (f[0] == who || f[2] == who)).map(|f| f[5].into())
}

impl Options {
    pub fn root_for(&self, ship: &str) -> PathBuf {
        if let Some(r) = &self.root {
            return expand_home(&r.replace("{ship}", ship));
        }
        // keep using a 0.x install's folder if there is one
        self.legacy.get(ship).cloned().unwrap_or_else(|| home().join("sovnas").join(ship))
    }
    pub fn http_port(&self) -> u16 {
        self.http.load(Ordering::Relaxed)
    }
}

fn expand_home(p: &str) -> PathBuf {
    match p.strip_prefix("~/") {
        Some(r) => home().join(r),
        None => std::path::absolute(p).unwrap_or_else(|_| p.into()),
    }
}

pub fn parse(args: &[String]) -> Result<Args, String> {
    let mut o = Options { piers: vec![], root: None, legacy: legacy_roots(), http: AtomicU16::new(8090), bind: "0.0.0.0".into(), once: false };
    let (mut install, mut user, mut rest) = (false, None, vec![]);
    let mut it = args.iter();
    while let Some(a) = it.next() {
        let (name, inline) = match a.split_once('=') {
            Some((n, v)) if n.starts_with("--") => (n, Some(v.to_string())),
            _ => (a.as_str(), None),
        };
        let mut val = || inline.clone().or_else(|| it.next().cloned()).ok_or(format!("{name} needs a value"));
        match name {
            "--install" => install = true,
            "--user" => user = Some(val()?),
            "--pier" => {
                let v = val()?;
                o.piers.push(expand_home(&v));
                rest.extend([name.into(), expand_home(&v).to_string_lossy().into_owned()]);
            }
            "--root" => {
                let v = val()?;
                rest.extend([name.into(), expand_home(&v).to_string_lossy().into_owned()]);
                o.root = Some(v);
            }
            "--http-port" => {
                let v = val()?;
                o.http = AtomicU16::new(v.parse().map_err(|_| "--http-port needs a port number")?);
                rest.extend([name.into(), v]);
            }
            "--bind" => {
                o.bind = val()?;
                rest.extend([name.into(), o.bind.clone()]);
            }
            "--no-http" => {
                o.http = AtomicU16::new(0);
                rest.push(name.into());
            }
            "--once" => o.once = true,
            // accepted from 1.x service files
            "--log-level" => drop(val()?),
            _ => return Err(format!("unknown option {a}\n\n{HELP}")),
        }
    }
    Ok(Args { opts: o, install, user, rest })
}

/// 0.x kept a JSON config per ship; its storage folder still counts.
fn legacy_roots() -> HashMap<String, PathBuf> {
    let mut out = HashMap::new();
    for f in std::fs::read_dir("/opt/sovnas").into_iter().flatten().flatten().map(|e| e.path()) {
        if f.extension().is_none_or(|e| e != "json") {
            continue;
        }
        let Some(j) = std::fs::read(&f).ok().and_then(|b| serde_json::from_slice::<serde_json::Value>(&b).ok()) else { continue };
        if let (Some(ship), Some(root)) = (j["ship"]["name"].as_str(), j["daemon"]["storage_root"].as_str()) {
            out.insert(ship.trim_start_matches('~').to_string(), PathBuf::from(root));
        }
    }
    out
}

fn children(p: &Path) -> Vec<PathBuf> {
    std::fs::read_dir(p).into_iter().flatten().flatten().map(|e| e.path()).collect()
}

/// Every pier we can find with a %sovnas socket in it.
pub fn find_piers(o: &Options) -> Vec<PathBuf> {
    let mut c: Vec<PathBuf> = o.piers.clone();
    // from a |mount'ed desk: <pier>/<desk>/daemon/sovnasd-…
    if let Some(p) = std::env::current_exe().ok().and_then(|e| Some(e.parent()?.parent()?.parent()?.to_path_buf())) {
        c.push(p);
    }
    if let Ok(d) = std::env::current_dir() {
        c.extend(children(&d));
        c.push(d);
    }
    let h = home();
    for d in [h.clone(), h.join("urbit"), h.join("piers"), h.join("ships"), "/opt/urbit".into(), "/urbit".into(), "/data".into()] {
        c.extend(children(&d));
    }
    // NativePlanet's, and docker's own
    for d in ["/media/data/docker/volumes", "/var/lib/docker/volumes"] {
        for v in children(Path::new(d)) {
            c.extend(children(&v.join("_data")));
        }
    }
    if let Ok(more) = std::env::var("SOVNAS_PIERS") {
        c.extend(more.split(':').filter(|s| !s.is_empty()).map(PathBuf::from));
    }
    let mut seen = HashSet::new();
    c.into_iter().filter(|p| link::has_socket(p)).filter_map(|p| p.canonicalize().ok()).filter(|p| seen.insert(p.clone())).collect()
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        Some("--version" | "-V") => return println!("sovnasd {}", env!("CARGO_PKG_VERSION")),
        Some("--help" | "-h") => return print!("{HELP}"),
        Some("--uninstall") => return install::uninstall(),
        _ => {}
    }
    let a = parse(&args).unwrap_or_else(|e| {
        eprintln!("{e}");
        std::process::exit(2)
    });
    if a.install {
        return install::run(a.rest, a.opts, a.user);
    }
    // files we make are for whoever runs us
    rustix::process::umask(rustix::fs::Mode::from_raw_mode(0o077));
    let opts = Arc::new(a.opts);
    let ships: Ships = Default::default();
    if opts.http_port() != 0 {
        match TcpListener::bind((opts.bind.as_str(), opts.http_port())) {
            Ok(l) => {
                log(&format!("local network transfers on port {}", opts.http_port()));
                let s = ships.clone();
                std::thread::spawn(move || sovhttp::serve(l, 64, move |r: &mut sovhttp::Request, o: &mut sovhttp::Reply| lan::handle(&s, r, o)));
            }
            Err(e) => {
                log(&format!("no local network transfers (port {}: {e})", opts.http_port()));
                opts.http.store(0, Ordering::Relaxed);
            }
        }
    }
    log(&format!("sovnasd {} looking for ships running %sovnas", env!("CARGO_PKG_VERSION")));
    let known: Arc<Mutex<HashSet<PathBuf>>> = Default::default();
    let mut quiet = false;
    loop {
        for p in find_piers(&opts) {
            if !known.lock().unwrap().insert(p.clone()) {
                continue;
            }
            let (l, k) = (link::Link::new(p.clone(), opts.clone(), ships.clone()), known.clone());
            std::thread::spawn(move || {
                l.run();
                k.lock().unwrap().remove(&p);
            });
        }
        let none = known.lock().unwrap().is_empty();
        if none && !quiet {
            log("no ships found yet; start your ship and install %sovnas, or pass --pier. Still looking");
            quiet = true;
        }
        if opts.once && none {
            return;
        }
        std::thread::sleep(Duration::from_secs(if opts.once { 1 } else { 10 }));
    }
}
