//! Moving blocks straight between a browser on the local network and the
//! disk, past the ship.  Requests are signed with a key only the owner's
//! session has; the token itself never comes here over the network.
//!
//! On an encrypted disk only stored blocks go this way, in either direction.
//! Naming, moving and deleting always go through the ship.

use crate::drive::{sync_dir, unique, Drive, Fail};
use crate::vault::{self, copy_range};
use crate::{mime, Ships};
use sovcrypt::lan;
use sovhttp::{encode, range, Reply, Request};
use std::io;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

const MAX_CHUNK: u64 = 32 << 20;

const CORS: [(&str, &str); 5] = [
    ("access-control-allow-origin", "*"),
    ("access-control-allow-methods", "GET, PUT, OPTIONS"),
    ("access-control-allow-headers", "content-type, range"),
    ("access-control-expose-headers", "content-range, content-length"),
    ("access-control-allow-private-network", "true"),
];

fn text(out: &mut Reply, code: u16, body: &str) -> io::Result<()> {
    let mut h = CORS.to_vec();
    h.push(("content-type", "text/plain"));
    out.send(code, &h, body.as_bytes())
}

pub fn handle(ships: &Ships, req: &mut Request, out: &mut Reply) -> io::Result<()> {
    if req.method == "OPTIONS" {
        return out.send(204, &CORS, b"");
    }
    let Some((d, kind)) = signed(ships, req) else { return text(out, 403, "forbidden") };
    match (req.method.as_str(), kind.as_str(), vault::on(&d)) {
        ("GET", "ping", _) => text(out, 200, "ok"),
        ("GET", "raw", true) => raw(&d, req, out),
        ("PUT", "put", true) => put(&d, req, out),
        ("GET", "f", false) => get(&d, req, out),
        ("PUT", "f", false) => {
            if upload(&d, req, out)? {
                let ship = req.path[1..].split('/').next().unwrap_or("").to_string();
                if let Some(l) = ships.lock().unwrap().get(&ship) {
                    l.changed(&req.arg("p").unwrap_or_default());
                }
            }
            Ok(())
        }
        _ => text(out, 403, "forbidden"),
    }
}

/// `/~ship/kind?…&e=<expiry>&s=<signature>`, the signature last.
fn signed(ships: &Ships, req: &Request) -> Option<(Arc<Drive>, String)> {
    let (ship, kind) = req.path.strip_prefix('/')?.split_once('/')?;
    let (rest, sig) = req.query.rsplit_once("&s=")?;
    let (query, exp) = rest.rsplit_once("e=")?;
    let query = query.strip_suffix('&').unwrap_or(query);
    let now = SystemTime::now().duration_since(UNIX_EPOCH).ok()?.as_secs();
    let ships = ships.lock().unwrap();
    let live = ships.get(&sovhttp::decode(ship)?)?;
    lan::check(&live.token, &req.method, &req.path, query, exp.parse().ok()?, now, sig)
        .then(|| (live.drive.clone(), kind.to_string()))
}

fn raw(d: &Drive, req: &Request, out: &mut Reply) -> io::Result<()> {
    match vault::open_raw(d, &req.arg("p").unwrap_or_default()) {
        Err(_) => text(out, 404, "not found"),
        Ok((f, size)) => serve(f, size, req, out, vec![("content-type", "application/octet-stream".into())]),
    }
}

fn serve(mut f: cap_std::fs::File, size: u64, req: &Request, out: &mut Reply, extra: Vec<(&str, String)>) -> io::Result<()> {
    let Ok(r) = range(req.header("range"), size) else { return text(out, 416, "bad range") };
    let (first, len) = r.map_or((0, size), |(a, b)| (a, b - a + 1));
    let cr = format!("bytes {first}-{}/{size}", first + len.max(1) - 1);
    let mut h = CORS.to_vec();
    h.push(("accept-ranges", "bytes"));
    h.push(("cache-control", "private, no-store"));
    h.extend(extra.iter().map(|(k, v)| (*k, v.as_str())));
    if r.is_some() {
        h.push(("content-range", &cr));
    }
    copy_range(&mut f, first, len, &mut out.sized(if r.is_some() { 206 } else { 200 }, &h, len)?)
}

fn put(d: &Drive, req: &mut Request, out: &mut Reply) -> io::Result<()> {
    let (Some(tmp), Some(off)) = (req.arg("t"), req.arg("o").and_then(|o| o.parse().ok())) else {
        return text(out, 400, "bad request");
    };
    if req.body.len() > MAX_CHUNK {
        return text(out, 413, "chunk too large");
    }
    let data = req.body.all(MAX_CHUNK)?;
    match d.put(&tmp, off, &data) {
        Ok(_) => text(out, 200, "ok"),
        Err(Fail(m)) => text(out, 507, &m),
    }
}

// -- a disk that isn't encrypted --

fn get(d: &Drive, req: &Request, out: &mut Reply) -> io::Result<()> {
    let p = req.arg("p").unwrap_or_default();
    let Ok((f, m)) = d.open_file(&p) else { return text(out, 404, "not found") };
    let name = p.rsplit('/').next().unwrap_or("file");
    let kind = if req.arg("dl").as_deref() == Some("1") { "attachment" } else { "inline" };
    let extra = vec![
        ("content-type", mime::of(name).to_string()),
        ("content-disposition", format!("{kind}; filename*=UTF-8''{}", encode(name))),
        ("content-security-policy", "sandbox".into()),
        ("x-content-type-options", "nosniff".into()),
    ];
    serve(f, m.len(), req, out, extra)
}

fn upload(d: &Drive, req: &mut Request, out: &mut Reply) -> io::Result<bool> {
    let (dir, name) = (req.arg("p").unwrap_or_default(), req.arg("name").unwrap_or_default());
    if name.is_empty() || crate::drive::parts(&name).map_or(true, |v| v != [name.as_str()]) || crate::drive::hidden(&name) {
        return text(out, 400, "bad name").map(|_| false);
    }
    let tmp = format!("put-{}", sovcrypt::prim::hex(&vault::random::<8>()));
    let r = (|| -> Result<String, Fail> {
        let (to, t) = (d.folder(&dir)?, d.tmp()?);
        let mut f = crate::drive::create_new(&t, &tmp)?;
        let got = io::copy(&mut req.body, &mut f).and_then(|_| f.sync_all());
        if let Err(e) = got {
            let _ = t.remove_file(&tmp);
            return Err(e.into());
        }
        let mut n = unique(&to, &name);
        while !d.land(&t, &tmp, &to, &n)? {
            n = unique(&to, &name);
        }
        sync_dir(&to)?;
        Ok(n)
    })();
    match r {
        Ok(n) => {
            let body = serde_json::json!({ "ok": true, "msg": n }).to_string();
            let mut h = CORS.to_vec();
            h.push(("content-type", "application/json"));
            out.send(200, &h, body.as_bytes()).map(|_| true)
        }
        Err(Fail(m)) => text(out, 400, &m).map(|_| false),
    }
}
