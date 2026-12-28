//! sovnas: SovNAS on your own computer.

#[cfg(feature = "app")]
mod app;
mod recover;

use std::io::{self, BufRead, IsTerminal, Write};
use zeroize::Zeroizing;

const HELP: &str = "\
sovnas: SovNAS on your own computer

  sovnas app --ship https://my-ship.example.com
      Use your drive through this program instead of the page your ship serves.
      The interface is the copy built into this program, so a ship that has been
      taken over can't replace it to get at your keys.

      --lan HOST:PORT   also move files straight to and from sovnasd, for speed
      --port N          use this port (default: any free one)
      --no-open         print the address instead of opening a browser

  sovnas recover <storage folder> <output folder>
      Decrypt an encrypted host disk without a ship. Needs the recovery key or a
      passphrase, and a copy of the storage folder. Changes nothing in it.

      --key-file FILE   read the recovery key or passphrase from a file
      --include-trash   also recover what was deleted
      --copy-plain      also copy things that were never encrypted

  sovnas --version
";

pub fn die(m: &str) -> ! {
    eprintln!("{m}");
    std::process::exit(2)
}

/// Read a secret without showing it.
pub fn ask_secret(prompt: &str) -> Zeroizing<String> {
    let tty = io::stdin();
    let mut line = Zeroizing::new(String::new());
    let old = if tty.is_terminal() { rustix::termios::tcgetattr(&tty).ok() } else { None };
    if let Some(t) = &old {
        let mut quiet = t.clone();
        quiet.local_modes.remove(rustix::termios::LocalModes::ECHO);
        let _ = rustix::termios::tcsetattr(&tty, rustix::termios::OptionalActions::Now, &quiet);
    }
    eprint!("{prompt}");
    let _ = io::stderr().flush();
    let r = tty.lock().read_line(&mut line);
    if let Some(t) = &old {
        let _ = rustix::termios::tcsetattr(&tty, rustix::termios::OptionalActions::Now, t);
        eprintln!();
    }
    if r.is_err() {
        die("couldn't read that");
    }
    Zeroizing::new(line.trim_end_matches(['\r', '\n']).to_string())
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let (mut words, mut flags) = (vec![], vec![]);
    let mut it = args.iter().peekable();
    while let Some(a) = it.next() {
        match a.as_str() {
            "--ship" | "--lan" | "--port" | "--key-file" => {
                flags.push((a.clone(), it.next().cloned().unwrap_or_else(|| die(&format!("{a} needs a value")))))
            }
            "--no-open" | "--include-trash" | "--copy-plain" | "--help" | "-h" | "--version" | "-V" => flags.push((a.clone(), String::new())),
            _ if a.starts_with('-') => die(&format!("unknown option {a}\n\n{HELP}")),
            _ => words.push(a.clone()),
        }
    }
    let has = |n: &str| flags.iter().any(|(k, _)| k == n);
    let val = |n: &str| flags.iter().find(|(k, _)| k == n).map(|(_, v)| v.clone());
    if has("--version") || has("-V") {
        return println!("sovnas {}", env!("CARGO_PKG_VERSION"));
    }
    match (words.iter().map(String::as_str).collect::<Vec<_>>().as_slice(), has("--help") || has("-h")) {
        (["recover", from, to], false) => recover::main(from, to, val("--key-file"), has("--include-trash"), has("--copy-plain")),
        #[cfg(not(feature = "app"))]
        (["app"], false) => die("this copy was built for recovery only"),
        #[cfg(feature = "app")]
        (["app"], false) => {
            let ship = val("--ship").unwrap_or_else(|| die("where is your ship? For example: sovnas app --ship https://my-ship.example.com"));
            let port = val("--port").map_or(0, |p| p.parse().unwrap_or_else(|_| die("--port needs a number")));
            app::main(&ship, val("--lan"), port, !has("--no-open"))
        }
        _ => print!("{HELP}"),
    }
}
