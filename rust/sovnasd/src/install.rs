//! `sovnasd --install`: run at boot.
//!
//! The program is copied out of the pier first.  Running it from there would
//! let anything that can write to the pier, desk updates included, choose
//! what runs as this service.  On Linux the service gets as little as it can
//! work with: its storage folders and its sockets.

use crate::{home, link, passwd_home, Options};
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::Command;

const UNIT: &str = "/etc/systemd/system/sovnasd.service";
const LABEL: &str = "org.urbit.sovnasd";

fn die(m: &str) -> ! {
    eprintln!("{m}");
    std::process::exit(1)
}

fn sh(cmd: &str, args: &[&str]) -> bool {
    Command::new(cmd).args(args).status().is_ok_and(|s| s.success())
}

fn copy_program(to: &Path) {
    let me = std::env::current_exe().unwrap_or_else(|e| die(&format!("can't find myself: {e}")));
    if me.canonicalize().ok() == to.canonicalize().ok() && to.exists() {
        return;
    }
    let dir = to.parent().unwrap();
    let tmp = dir.join(".sovnasd.new");
    let r = std::fs::create_dir_all(dir)
        .and_then(|_| std::fs::copy(&me, &tmp))
        .and_then(|_| std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o755)))
        .and_then(|_| std::fs::rename(&tmp, to));
    if let Err(e) = r {
        die(&format!("can't write {}: {e} (on Linux, run this with sudo)", to.display()));
    }
    println!("installed {}", to.display());
}

/// systemd's quoting: a path with spaces, quotes or % signs is still one word.
fn word(s: &str) -> String {
    format!("\"{}\"", s.replace('%', "%%").replace('\\', "\\\\").replace('"', "\\\""))
}

/// Arguments of the 1.x service, so upgrading keeps serving the same folders.
pub fn old_args(unit: &str) -> Vec<String> {
    let Some(line) = unit.lines().find_map(|l| l.strip_prefix("ExecStart=")) else { return vec![] };
    let mut words = line.split_whitespace().map(|w| w.trim_matches('"').to_string());
    // [python] program, then the arguments
    let mut rest: Vec<String> = words.by_ref().skip_while(|w| !w.ends_with("sovnasd.py") && !w.ends_with("/sovnasd")).collect();
    if !rest.is_empty() {
        rest.remove(0);
    }
    rest
}

/// `home` is that of the user the service runs as, which decides where files
/// go by default.
pub fn unit(program: &Path, args: &[String], opts: &Options, piers: &[PathBuf], user: Option<&str>, home: &Path) -> String {
    let mut writable: Vec<String> = vec![];
    let mut add = |p: PathBuf| {
        let w = word(&p.to_string_lossy());
        if !writable.contains(&w) {
            writable.push(w);
        }
    };
    match &opts.root {
        // the part before {ship} is where new ships' folders get made
        Some(r) => add(PathBuf::from(r.split("{ship}").next().unwrap_or("/"))),
        None => {
            add(home.join("sovnas"));
            opts.legacy.values().for_each(|p| add(p.clone()));
        }
    }
    let exec: Vec<String> = std::iter::once(program.to_string_lossy().into_owned()).chain(args.iter().cloned()).map(|a| word(&a)).collect();
    let root = user.is_none();
    let sockets = piers.iter().any(|p| std::fs::metadata(p).is_ok_and(|m| m.uid() != 0));
    format!(
        "[Unit]
Description=SovNAS host-disk daemon
Documentation=https://github.com/wground/sovnas
After=network.target docker.service

[Service]
ExecStart={exec}
Restart=always
RestartSec=5
{user}
# it can read what it must, and write only where files are kept
ProtectSystem=strict
{writable}
PrivateTmp=yes
PrivateDevices=yes
NoNewPrivileges=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectKernelLogs=yes
ProtectControlGroups=yes
ProtectClock=yes
ProtectHostname=yes
RestrictNamespaces=yes
RestrictRealtime=yes
RestrictSUIDSGID=yes
LockPersonality=yes
MemoryDenyWriteExecute=yes
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6
SystemCallArchitectures=native
SystemCallFilter=@system-service
SystemCallErrorNumber=ENOSYS
{caps}
UMask=0077

[Install]
WantedBy=multi-user.target
",
        exec = exec.join(" "),
        user = format!("{}Environment={}\n", user.map_or(String::new(), |u| format!("User={u}\n")), word(&format!("HOME={}", home.display()))),
        // '-' : a folder that doesn't exist yet isn't an error
        writable = writable.iter().map(|w| format!("ReadWritePaths={}{w}", "-")).collect::<Vec<_>>().join("\n"),
        // root without these can only do what an ordinary user can, plus
        // reach piers and folders that belong to someone else
        caps = if root || sockets {
            "CapabilityBoundingSet=CAP_DAC_OVERRIDE CAP_DAC_READ_SEARCH CAP_FOWNER"
        } else {
            "CapabilityBoundingSet="
        },
    )
}

pub fn run(mut args: Vec<String>, opts: Options, user: Option<String>) {
    if cfg!(target_os = "macos") {
        return launchd(&args);
    }
    if !Path::new("/run/systemd/system").exists() {
        die("this system doesn't use systemd; start sovnasd from whatever starts things at boot");
    }
    let old = std::fs::read_to_string(UNIT).unwrap_or_default();
    let mut opts = opts;
    if args.is_empty() && !old.is_empty() {
        args = old_args(&old);
        println!("keeping the settings of the service that's already there: {}", if args.is_empty() { "(none)".into() } else { args.join(" ") });
        opts = crate::parse(&args).unwrap_or_else(|e| die(&e)).opts;
    }
    let piers = crate::find_piers(&opts);
    let program = Path::new("/usr/local/bin/sovnasd");
    copy_program(program);
    // not $HOME: sudo may keep yours, and then the service would look for its
    // files in the wrong place (1.x ran as root, with root's home)
    let who = user.as_deref().unwrap_or("root");
    let passwd = std::fs::read_to_string("/etc/passwd").unwrap_or_default();
    let home = passwd_home(&passwd, who).unwrap_or_else(|| die(&format!("there is no user {who}")));
    // what it may write to has to exist before systemd can let it
    let base = match &opts.root {
        Some(r) => PathBuf::from(r.split("{ship}").next().unwrap_or("/")),
        None => home.join("sovnas"),
    };
    if !base.exists() {
        if let Err(e) = std::fs::create_dir_all(&base) {
            die(&format!("can't make {}: {e}", base.display()));
        }
        if let Some(u) = &user {
            sh("chown", &[u, &base.to_string_lossy()]);
        }
    }
    println!("files go in {}", opts.root.clone().unwrap_or_else(|| base.join("<ship>").to_string_lossy().into_owned()));
    let text = unit(program, &args, &opts, &piers, user.as_deref(), &home);
    if let Err(e) = std::fs::write(UNIT, &text) {
        die(&format!("can't write {UNIT}: {e}; run this with sudo"));
    }
    if !sh("systemctl", &["daemon-reload"]) || !sh("systemctl", &["enable", "sovnasd"]) || !sh("systemctl", &["restart", "sovnasd"]) {
        die("systemd didn't start it; see: journalctl -u sovnasd");
    }
    println!("sovnasd is running and will start at boot. Its log: journalctl -u sovnasd");
    if piers.is_empty() {
        println!("no ships found yet; it will pick them up when they start");
    }
    for p in piers.iter().filter(|p| !link::has_socket(p)) {
        println!("note: {} has no %sovnas socket yet", p.display());
    }
}

pub fn uninstall() {
    if cfg!(target_os = "macos") {
        let p = home().join(format!("Library/LaunchAgents/{LABEL}.plist"));
        sh("launchctl", &["unload", &p.to_string_lossy()]);
        let _ = std::fs::remove_file(p);
    } else {
        sh("systemctl", &["disable", "--now", "sovnasd"]);
        if let Err(e) = std::fs::remove_file(UNIT) {
            die(&format!("can't remove {UNIT}: {e}; run this with sudo"));
        }
        let _ = std::fs::remove_file("/usr/local/bin/sovnasd");
        sh("systemctl", &["daemon-reload"]);
    }
    println!("removed the service. Your files are where they were.");
}

fn launchd(args: &[String]) {
    let program = home().join("Library/Application Support/sovnas/sovnasd");
    copy_program(&program);
    let esc = |s: &str| s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;");
    let items: String = std::iter::once(program.to_string_lossy().into_owned())
        .chain(args.iter().cloned())
        .map(|a| format!("<string>{}</string>", esc(&a)))
        .collect();
    let plist = home().join(format!("Library/LaunchAgents/{LABEL}.plist"));
    let text = format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>{LABEL}</string>
<key>ProgramArguments</key><array>{items}</array>
<key>RunAtLoad</key><true/><key>KeepAlive</key><true/>
<key>Umask</key><integer>63</integer>
<key>StandardErrorPath</key><string>{}</string>
</dict></plist>
"#,
        esc(&home().join("Library/Logs/sovnasd.log").to_string_lossy())
    );
    let p = plist.to_string_lossy().into_owned();
    if let Err(e) = std::fs::create_dir_all(plist.parent().unwrap()).and_then(|_| std::fs::write(&plist, text)) {
        die(&format!("can't write {p}: {e}"));
    }
    sh("launchctl", &["unload", &p]);
    if !sh("launchctl", &["load", &p]) {
        die("launchd didn't start it");
    }
    println!("sovnasd is running and will start when you log in. Its log: ~/Library/Logs/sovnasd.log");
}
