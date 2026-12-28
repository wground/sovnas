//! The local app: our copy of the interface, on this computer, talking to the
//! ship through here.
//!
//! What this is for: a page served by the ship can be changed by the ship.
//! Here the page comes from inside this program, and nothing the ship sends is
//! ever run: we pass on data from a short list of addresses, in types a browser
//! won't execute, and make up the rest ourselves.
//!
//! It listens on this computer only.  Other programs and web pages here can
//! reach it too, so every request needs a secret that only the browser tab we
//! opened has.

use sovcrypt::prim::{ct_eq, hex};
use sovhttp::{Reply, Request};
use std::io::{self, Read, Write};
use std::net::TcpListener;
use std::sync::Mutex;
use std::time::Duration;

include!(concat!(env!("OUT_DIR"), "/web.rs"));

const ROLLER: &str = "https://roller.urbit.org/v1/roller";
const MAX_BODY: u64 = 64 << 20;

struct App {
    ship: String,
    lan: Option<String>,
    host: String,
    secret: String,
    http: ureq::Agent,
    /// The ship's cookie and name, once logged in.  In memory only.
    login: Mutex<Option<(String, String)>>,
}

type R = io::Result<()>;

fn policy() -> &'static str {
    "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; font-src 'self'; \
     worker-src 'self'; img-src 'self' blob: data:; media-src 'self' blob:; frame-src 'self' blob:; connect-src 'self' blob:; \
     object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"
}

pub fn main(ship: &str, lan: Option<String>, port: u16, open: bool) {
    let ship = ship.trim_end_matches('/').trim_end_matches("/apps/sovnas").to_string();
    let local = ["http://localhost", "http://127.", "http://192.168.", "http://10.", "http://172."];
    if !ship.starts_with("https://") && !local.iter().any(|l| ship.starts_with(l)) {
        crate::die("--ship needs to start with https:// (http:// only works for addresses on your own network)");
    }
    if ship.starts_with("http://") && !ship.starts_with("http://localhost") && !ship.starts_with("http://127.") {
        eprintln!("note: over plain http, others on your network could read your ship's access key. Your files stay encrypted.");
    }
    let lan = lan.map(|l| l.trim_start_matches("http://").trim_end_matches('/').to_string());
    let l = TcpListener::bind(("127.0.0.1", port)).unwrap_or_else(|e| crate::die(&format!("can't listen on port {port}: {e}")));
    let port = l.local_addr().map_or(0, |a| a.port());
    let mut b = [0u8; 32];
    getrandom::fill(&mut b).expect("the system has no randomness");
    let http = ureq::Agent::config_builder()
        .http_status_as_error(false)
        .max_redirects(0)
        .timeout_connect(Some(Duration::from_secs(15)))
        .user_agent("sovnas-app")
        .build()
        .new_agent();
    // a name of its own, since cookies are shared between ports on "localhost"
    let app = App { ship, lan, host: format!("sovnas.localhost:{port}"), secret: hex(&b), http, login: Mutex::new(None) };
    let url = format!("http://{}/start?k={}", app.host, app.secret);
    if open {
        println!("SovNAS is at http://{}/ in your browser. Leave this running; Ctrl-C stops it.", app.host);
        let cmd = if cfg!(target_os = "macos") { "open" } else { "xdg-open" };
        if std::process::Command::new(cmd).arg(&url).status().map_or(true, |s| !s.success()) {
            println!("Open this address (it lets whoever has it in, so don't share it):\n{url}");
        }
    } else {
        println!("{url}");
    }
    sovhttp::serve(l, 64, move |r: &mut Request, o: &mut Reply| app.handle(r, o))
}

fn text(o: &mut Reply, code: u16, m: &str) -> R {
    o.send(code, &[("content-type", "text/plain; charset=utf-8"), ("x-content-type-options", "nosniff"), ("cache-control", "no-store")], m.as_bytes())
}

impl App {
    fn handle(&self, r: &mut Request, o: &mut Reply) -> R {
        // our own name only, or a web page could point its domain at us
        if r.header("host") != Some(&self.host) {
            return text(o, 403, "Open SovNAS with the address the sovnas command printed.");
        }
        let origin = format!("http://{}", self.host);
        if r.path == "/start" {
            if !ct_eq(r.arg("k").unwrap_or_default().as_bytes(), self.secret.as_bytes()) {
                return text(o, 403, "This address has expired. Run sovnas app again.");
            }
            let c = format!("sovnas-app={}; Path=/; HttpOnly; SameSite=Strict", self.secret);
            return o.send(302, &[("location", "/apps/sovnas/"), ("set-cookie", &c), ("referrer-policy", "no-referrer")], b"");
        }
        let mine = r.header("cookie").into_iter().flat_map(|c| c.split(';')).filter_map(|c| c.trim().strip_prefix("sovnas-app="));
        if !mine.into_iter().any(|c| ct_eq(c.as_bytes(), self.secret.as_bytes())) {
            return text(o, 403, "Run sovnas app, and use the tab it opens.");
        }
        let cross = r.header("sec-fetch-site").is_some_and(|s| s != "same-origin" && s != "none");
        if cross || r.header("origin").is_some_and(|x| x != origin) || (r.method != "GET" && r.method != "HEAD" && r.header("origin").is_none()) {
            return text(o, 403, "forbidden");
        }
        let path = r.path.clone();
        match path.as_str() {
            "/" => o.send(302, &[("location", "/apps/sovnas/")], b""),
            "/~/login" if r.method == "POST" => self.log_in(r, o),
            "/~/login" => login_page(o, 200, ""),
            "/session.js" => self.session(o),
            _ if path.starts_with("/apps/sovnas/api/") || path.starts_with("/~/channel/") => self.ship(r, o),
            _ if path.starts_with("/lan/") => self.lan(r, o),
            _ if path.starts_with("/azimuth/") => self.azimuth(&path[9..], o),
            _ if path == "/apps/sovnas" || path.starts_with("/apps/sovnas/") => self.page(path.trim_start_matches("/apps/sovnas").trim_start_matches('/'), o),
            _ => text(o, 404, "not found"),
        }
    }

    fn page(&self, name: &str, o: &mut Reply) -> R {
        let name = if name.is_empty() { "index.html" } else { name };
        if name == "index.html" && self.login.lock().unwrap().is_none() {
            return o.send(302, &[("location", "/~/login")], b"");
        }
        let Some((_, b)) = WEB.iter().find(|(n, _)| *n == name) else { return text(o, 404, "not found") };
        let kind = match name.rsplit('.').next() {
            Some("html") => "text/html; charset=utf-8",
            Some("js") => "text/javascript; charset=utf-8",
            Some("css") => "text/css; charset=utf-8",
            Some("wasm") => "application/wasm",
            _ => "application/octet-stream",
        };
        let h = [("content-type", kind), ("content-security-policy", policy()), ("x-content-type-options", "nosniff"), ("cache-control", "no-cache"), ("referrer-policy", "no-referrer")];
        o.send(200, &h, b)
    }

    /// What the ship would say in a script, we say ourselves.
    fn session(&self, o: &mut Reply) -> R {
        let l = self.login.lock().unwrap();
        let ship = l.as_ref().map_or("", |(_, s)| s.as_str());
        let js = format!("window.ship={ship:?};window.sovnasApp={{version:{:?},lan:{}}};", env!("CARGO_PKG_VERSION"), self.lan.is_some());
        o.send(200, &[("content-type", "text/javascript"), ("cache-control", "no-store")], js.as_bytes())
    }

    fn log_in(&self, r: &mut Request, o: &mut Reply) -> R {
        let b = zeroize::Zeroizing::new(r.body.all(4096)?);
        let code = std::str::from_utf8(&b).ok().and_then(|b| sovhttp::arg(b, "password")).unwrap_or_default();
        let code = zeroize::Zeroizing::new(code.trim().trim_start_matches('~').to_string());
        if code.is_empty() || !code.bytes().all(|c| c.is_ascii_lowercase() || c == b'-') {
            return login_page(o, 400, "That doesn’t look like an access key.");
        }
        let res = self.http.post(format!("{}/~/login", self.ship)).content_type("application/x-www-form-urlencoded").send(format!("password={}", *code));
        let res = match res {
            Err(e) => return login_page(o, 502, &format!("Couldn’t reach your ship: {}", esc(&e.to_string()))),
            Ok(res) => res,
        };
        // urbauth-~sampel-palnet=0v…
        let cookie = res.headers().get_all("set-cookie").iter().filter_map(|c| c.to_str().ok()).map(|c| c.split(';').next().unwrap_or("").trim().to_string()).find(|c| c.starts_with("urbauth-~"));
        let good = res.status().as_u16() < 400;
        match cookie.filter(|_| good) {
            Some(c) => {
                let ship = c["urbauth-~".len()..].split('=').next().unwrap_or("").to_string();
                if ship.is_empty() || !ship.bytes().all(|c| c.is_ascii_lowercase() || c == b'-') {
                    return login_page(o, 502, "That doesn’t seem to be a ship.");
                }
                *self.login.lock().unwrap() = Some((c, ship));
                o.send(302, &[("location", "/apps/sovnas/")], b"")
            }
            None => login_page(o, 403, "Your ship didn’t accept that."),
        }
    }

    /// Pass a request on, and bring back data that can't run here.
    fn ship(&self, r: &mut Request, o: &mut Reply) -> R {
        let Some((cookie, _)) = self.login.lock().unwrap().clone() else { return text(o, 403, "log in first") };
        self.pass(&self.ship, r, o, Some(&cookie), &["content-type", "range", "accept", "x-sovnas", "last-event-id"], r.path.clone())
    }

    fn lan(&self, r: &mut Request, o: &mut Reply) -> R {
        let Some(l) = &self.lan else { return text(o, 404, "not found") };
        self.pass(&format!("http://{l}"), r, o, None, &["content-type", "range"], r.path[4..].to_string())
    }

    fn pass(&self, base: &str, r: &mut Request, o: &mut Reply, cookie: Option<&str>, keep: &[&str], path: String) -> R {
        let q = if r.query.is_empty() { String::new() } else { format!("?{}", r.query) };
        let mut b = ureq::http::Request::builder().method(r.method.as_str()).uri(format!("{base}{path}{q}"));
        for k in keep {
            if let Some(v) = r.header(k) {
                b = b.header(*k, v);
            }
        }
        if let Some(c) = cookie {
            b = b.header("cookie", c);
        }
        let body = r.body.all(MAX_BODY)?;
        let bad = |e: String| io::Error::other(e);
        let sent = if r.method == "GET" || r.method == "HEAD" {
            self.http.run(b.body(()).map_err(|e| bad(e.to_string()))?)
        } else {
            self.http.run(b.body(body).map_err(|e| bad(e.to_string()))?)
        };
        let res = match sent {
            Err(e) => return text(o, 502, &format!("Couldn’t reach your ship: {e}")),
            Ok(res) => res,
        };
        let get = |k: &str| res.headers().get(k).and_then(|v| v.to_str().ok()).unwrap_or("").to_string();
        let kind = get("content-type");
        let risky = ["html", "svg", "xml", "javascript", "ecmascript"].iter().any(|t| kind.to_ascii_lowercase().contains(t));
        let mut h: Vec<(&str, String)> = vec![("x-content-type-options", "nosniff".into()), ("cache-control", "no-store".into())];
        h.push(("content-type", if risky || kind.is_empty() { "application/octet-stream".into() } else { kind.clone() }));
        if !kind.starts_with("application/pdf") {
            h.push(("content-security-policy", "sandbox".into()));
        }
        for k in ["content-range", "accept-ranges", "content-encoding"] {
            if !get(k).is_empty() {
                h.push((k, get(k)));
            }
        }
        match get("content-disposition") {
            _ if risky => h.push(("content-disposition", "attachment".into())),
            d if !d.is_empty() => h.push(("content-disposition", d)),
            _ => {}
        }
        let h: Vec<(&str, &str)> = h.iter().map(|(k, v)| (*k, v.as_str())).collect();
        let (code, len) = (res.status().as_u16(), get("content-length").parse::<u64>().ok());
        let mut body = res.into_body().into_reader();
        let mut out = match len {
            Some(n) => o.sized(code, &h, n)?,
            None => o.stream(code, &h)?,
        };
        // as it comes, or live updates would wait for a full buffer
        let mut buf = vec![0u8; 64 * 1024];
        loop {
            match body.read(&mut buf) {
                Ok(0) => return Ok(()),
                Ok(n) => out.write_all(&buf[..n])?,
                Err(e) => return Err(e),
            }
        }
    }

    /// Ask Azimuth itself for a ship's networking key, so that nobody has to
    /// take their own ship's word for it.  This tells urbit.org which ship
    /// you're asking about; the page says so before it calls this.
    fn azimuth(&self, ship: &str, o: &mut Reply) -> R {
        let ship = sovhttp::decode(ship).unwrap_or_default();
        if !ship.starts_with('~') || !ship[1..].bytes().all(|c| c.is_ascii_lowercase() || c == b'-') {
            return text(o, 400, "bad ship");
        }
        let q = serde_json::json!({ "jsonrpc": "2.0", "id": "1", "method": "getPoint", "params": { "ship": ship } });
        let r = self.http.post(ROLLER).content_type("application/json").send(q.to_string()).map_err(|e| e.to_string());
        let r = r.and_then(|mut r| r.body_mut().read_to_string().map_err(|e| e.to_string()));
        let j: serde_json::Value = match r.and_then(|t| serde_json::from_str(&t).map_err(|e| e.to_string())) {
            Ok(j) => j,
            Err(e) => return text(o, 502, &format!("Couldn’t ask Azimuth: {e}")),
        };
        let k = &j["result"]["network"]["keys"];
        let out = serde_json::json!({ "life": k["life"], "suite": k["suite"], "auth": k["auth"].as_str().unwrap_or("").trim_start_matches("0x") });
        o.send(200, &[("content-type", "application/json"), ("cache-control", "no-store")], out.to_string().as_bytes())
    }
}

fn esc(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;")
}

fn login_page(o: &mut Reply, code: u16, err: &str) -> R {
    let page = format!(
        r#"<!DOCTYPE html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>SovNAS</title>
<style>:root{{color-scheme:light dark}}body{{font:15px system-ui;display:grid;place-items:center;height:90vh;margin:0}}form{{width:22rem;display:grid;gap:.7rem}}
h1{{font-size:1.25rem;font-weight:500;margin:0}}p{{margin:0;opacity:.7;font-size:.85rem}}input,button{{font:inherit;padding:.6rem .8rem;border-radius:.6rem;border:1px solid #8886}}
input{{font-family:ui-monospace,monospace}}button{{background:#b31b1b;color:#fff;border:0}}.e{{color:#d33;opacity:1}}</style>
<form method="post" action="/~/login"><h1>SovNAS</h1><p>Your ship’s access key, from <code>+code</code> in its dojo. It’s sent to your ship and kept only until you close this program.</p>
<input name="password" type="password" autofocus autocomplete="off" placeholder="sampel-ticlyt-migfun-falmel"><button>Continue</button>{}</form></html>"#,
        if err.is_empty() { String::new() } else { format!("<p class=\"e\">{err}</p>") }
    );
    let csp = "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";
    o.send(code, &[("content-type", "text/html; charset=utf-8"), ("content-security-policy", csp), ("cache-control", "no-store")], page.as_bytes())
}
