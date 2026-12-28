//! Just enough HTTP/1.1: one thread per connection, with limits on
//! everything a stranger controls.  Requests are parsed by `httparse`.

#![forbid(unsafe_code)]

use std::io::{self, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

const MAX_HEAD: usize = 32 * 1024;
const MAX_HEADERS: usize = 100;
const IDLE: Duration = Duration::from_secs(30);

pub struct Request<'a> {
    pub method: String,
    /// Still percent-encoded.
    pub path: String,
    pub query: String,
    pub headers: Vec<(String, String)>,
    pub body: Body<'a>,
}

/// The request body, limited to its content-length.
pub struct Body<'a> {
    early: Vec<u8>,
    at: usize,
    left: u64,
    sock: &'a TcpStream,
}

impl Body<'_> {
    pub fn len(&self) -> u64 {
        self.left
    }
    pub fn is_empty(&self) -> bool {
        self.left == 0
    }
    /// All of it, if that's at most `max`.
    pub fn all(&mut self, max: u64) -> io::Result<Vec<u8>> {
        if self.left > max {
            return Err(io::Error::new(io::ErrorKind::InvalidData, "body too large"));
        }
        let n = self.left as usize;
        let mut v = vec![0; n];
        self.read_exact(&mut v)?;
        Ok(v)
    }
}

impl Read for Body<'_> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let max = buf.len().min(self.left.min(usize::MAX as u64) as usize);
        if max == 0 {
            return Ok(0);
        }
        let n = if self.at < self.early.len() {
            let n = max.min(self.early.len() - self.at);
            buf[..n].copy_from_slice(&self.early[self.at..self.at + n]);
            self.at += n;
            n
        } else {
            self.sock.read(&mut buf[..max])?
        };
        if n == 0 {
            return Err(io::ErrorKind::UnexpectedEof.into());
        }
        self.left -= n as u64;
        Ok(n)
    }
}

impl Request<'_> {
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers.iter().find(|(k, _)| k.eq_ignore_ascii_case(name)).map(|(_, v)| v.as_str())
    }
    /// A query parameter, decoded.
    pub fn arg(&self, name: &str) -> Option<String> {
        arg(&self.query, name)
    }
}

pub fn arg(query: &str, name: &str) -> Option<String> {
    query.split('&').filter_map(|kv| kv.split_once('=')).find(|(k, _)| *k == name).and_then(|(_, v)| decode(v))
}

/// Percent-decoding, with `+` as a space.
pub fn decode(s: &str) -> Option<String> {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        match b[i] {
            b'%' => {
                let h = b.get(i + 1..i + 3)?;
                out.push(u8::from_str_radix(std::str::from_utf8(h).ok()?, 16).ok()?);
                i += 2;
            }
            b'+' => out.push(b' '),
            c => out.push(c),
        }
        i += 1;
    }
    String::from_utf8(out).ok()
}

pub fn encode(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => out.push(b as char),
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

/// `bytes=a-b` against a size: the first and last byte, or why not.
pub fn range(h: Option<&str>, size: u64) -> Result<Option<(u64, u64)>, ()> {
    let Some((a, b)) = h.and_then(|h| h.strip_prefix("bytes=")).and_then(|r| r.split_once('-')) else { return Ok(None) };
    let num = |s: &str| s.trim().parse::<u64>().ok();
    let (first, last) = match (num(a), num(b)) {
        (Some(a), b) => (a, b.unwrap_or(u64::MAX).min(size.saturating_sub(1))),
        (None, Some(n)) if n > 0 => (size.saturating_sub(n), size.saturating_sub(1)),
        _ => return Ok(None),
    };
    if size == 0 || first > last {
        return Err(());
    }
    Ok(Some((first, last)))
}

/// The response side of a connection.
pub struct Reply<'a> {
    sock: &'a TcpStream,
    head_only: bool,
    sent: bool,
    close: bool,
}

pub fn reason(code: u16) -> &'static str {
    match code {
        200 => "OK",
        204 => "No Content",
        206 => "Partial Content",
        302 => "Found",
        400 => "Bad Request",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        413 => "Content Too Large",
        416 => "Range Not Satisfiable",
        500 => "Internal Server Error",
        502 => "Bad Gateway",
        503 => "Service Unavailable",
        507 => "Insufficient Storage",
        _ => "Status",
    }
}

impl Reply<'_> {
    fn head(&mut self, code: u16, headers: &[(&str, &str)], len: Option<u64>) -> io::Result<()> {
        self.sent = true;
        let mut h = format!("HTTP/1.1 {code} {}\r\n", reason(code));
        for (k, v) in headers {
            // nothing we send may start a new header
            if v.contains(['\r', '\n']) || k.contains(['\r', '\n', ':']) {
                continue;
            }
            h.push_str(&format!("{k}: {v}\r\n"));
        }
        match len {
            Some(n) => h.push_str(&format!("content-length: {n}\r\n")),
            None => {
                self.close = true;
                h.push_str("connection: close\r\n");
            }
        }
        h.push_str("\r\n");
        self.sock.write_all(h.as_bytes())
    }
    /// A whole response.
    pub fn send(&mut self, code: u16, headers: &[(&str, &str)], body: &[u8]) -> io::Result<()> {
        self.head(code, headers, Some(body.len() as u64))?;
        if !self.head_only {
            self.sock.write_all(body)?;
        }
        Ok(())
    }
    /// A response of a known length, written by the caller.
    pub fn sized(&mut self, code: u16, headers: &[(&str, &str)], len: u64) -> io::Result<Out<'_>> {
        self.head(code, headers, Some(len))?;
        Ok(Out { sock: self.sock, quiet: self.head_only })
    }
    /// A response that ends when the connection does.
    pub fn stream(&mut self, code: u16, headers: &[(&str, &str)]) -> io::Result<Out<'_>> {
        self.head(code, headers, None)?;
        Ok(Out { sock: self.sock, quiet: self.head_only })
    }
}

pub struct Out<'a> {
    sock: &'a TcpStream,
    quiet: bool,
}

impl Write for Out<'_> {
    fn write(&mut self, b: &[u8]) -> io::Result<usize> {
        if self.quiet {
            return Ok(b.len());
        }
        self.sock.write(b)
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

pub trait Handler: Send + Sync + 'static {
    fn handle(&self, req: &mut Request, out: &mut Reply) -> io::Result<()>;
}

impl<F: Fn(&mut Request, &mut Reply) -> io::Result<()> + Send + Sync + 'static> Handler for F {
    fn handle(&self, req: &mut Request, out: &mut Reply) -> io::Result<()> {
        self(req, out)
    }
}

/// Serve until the process ends, with at most `max` connections at once.
pub fn serve(l: TcpListener, max: usize, h: impl Handler) {
    let h = Arc::new(h);
    let live = Arc::new(AtomicUsize::new(0));
    for sock in l.incoming() {
        let Ok(sock) = sock else {
            std::thread::sleep(Duration::from_millis(50)); // out of file handles, say
            continue;
        };
        if live.fetch_add(1, Ordering::SeqCst) >= max {
            live.fetch_sub(1, Ordering::SeqCst);
            let _ = (&sock).write_all(b"HTTP/1.1 503 Busy\r\nconnection: close\r\ncontent-length: 0\r\n\r\n");
            continue;
        }
        let (h, n) = (h.clone(), live.clone());
        let go = std::thread::Builder::new().stack_size(1024 * 1024).spawn(move || {
            let _ = connection(&sock, &*h);
            n.fetch_sub(1, Ordering::SeqCst);
        });
        if go.is_err() {
            live.fetch_sub(1, Ordering::SeqCst);
        }
    }
}

fn connection(sock: &TcpStream, h: &impl Handler) -> io::Result<()> {
    sock.set_read_timeout(Some(IDLE))?;
    sock.set_write_timeout(Some(IDLE))?;
    sock.set_nodelay(true)?;
    let mut s = sock;
    let mut buf: Vec<u8> = Vec::new();
    loop {
        // read a request head
        let (mut req, used) = loop {
            if let Some(r) = parse(&buf, sock)? {
                break r;
            }
            if buf.len() >= MAX_HEAD {
                return Err(io::ErrorKind::InvalidData.into());
            }
            let mut b = [0u8; 4096];
            let n = s.read(&mut b)?;
            if n == 0 {
                return Ok(());
            }
            buf.extend_from_slice(&b[..n]);
        };
        // what came after the head is the start of the body, or of the next request
        let rest = buf.split_off(used);
        let mine = (rest.len() as u64).min(req.body.left) as usize;
        req.body.early = rest[..mine].to_vec();
        let next = rest[mine..].to_vec();
        if req.header("expect").is_some_and(|e| e.eq_ignore_ascii_case("100-continue")) {
            s.write_all(b"HTTP/1.1 100 Continue\r\n\r\n")?;
        }
        let close = req.header("connection").is_some_and(|c| c.eq_ignore_ascii_case("close"));
        let mut out = Reply { sock, head_only: req.method == "HEAD", sent: false, close };
        h.handle(&mut req, &mut out)?;
        if !out.sent {
            out.send(500, &[], b"")?;
        }
        // an unread body would be taken for the next request
        if out.close || !req.body.is_empty() {
            // let the peer read our answer before the connection resets
            let _ = sock.shutdown(std::net::Shutdown::Write);
            let mut sink = [0u8; 8192];
            let mut left = 256;
            while left > 0 && s.read(&mut sink).is_ok_and(|n| n > 0) {
                left -= 1;
            }
            return Ok(());
        }
        buf = next;
    }
}

type Parsed<'a> = Option<(Request<'a>, usize)>;

fn parse<'a>(buf: &[u8], sock: &'a TcpStream) -> io::Result<Parsed<'a>> {
    let bad = |_| io::Error::from(io::ErrorKind::InvalidData);
    let mut hs = [httparse::EMPTY_HEADER; MAX_HEADERS];
    let mut r = httparse::Request::new(&mut hs);
    let httparse::Status::Complete(used) = r.parse(buf).map_err(bad)? else { return Ok(None) };
    let (path, query) = match r.path.unwrap_or("/").split_once('?') {
        Some((p, q)) => (p, q),
        None => (r.path.unwrap_or("/"), ""),
    };
    let mut left = None;
    let mut headers = Vec::with_capacity(r.headers.len());
    for h in r.headers.iter() {
        let v = String::from_utf8_lossy(h.value).trim().to_string();
        // two lengths, or chunks, are how requests get smuggled
        if h.name.eq_ignore_ascii_case("transfer-encoding") {
            return Err(io::ErrorKind::InvalidData.into());
        }
        if h.name.eq_ignore_ascii_case("content-length") {
            let n: u64 = v.parse().map_err(|_| io::Error::from(io::ErrorKind::InvalidData))?;
            if left.replace(n).is_some() {
                return Err(io::ErrorKind::InvalidData.into());
            }
        }
        headers.push((h.name.to_string(), v));
    }
    let req = Request {
        method: r.method.unwrap_or("").to_string(),
        path: path.to_string(),
        query: query.to_string(),
        headers,
        body: Body { early: vec![], at: 0, left: left.unwrap_or(0), sock },
    };
    Ok(Some((req, used)))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn talk(send: &[u8]) -> String {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let a = l.local_addr().unwrap();
        std::thread::spawn(move || {
            serve(l, 4, |req: &mut Request, out: &mut Reply| {
                let b = req.body.all(100);
                let Ok(b) = b else { return out.send(413, &[], b"big") };
                let t = format!("{} {} {:?} {}", req.method, req.path, req.arg("q"), String::from_utf8_lossy(&b));
                out.send(200, &[("x-evil", "a\r\nb: c")], t.as_bytes())
            })
        });
        let mut s = TcpStream::connect(a).unwrap();
        s.write_all(send).unwrap();
        s.shutdown(std::net::Shutdown::Write).unwrap();
        let mut r = String::new();
        let _ = s.read_to_string(&mut r);
        r
    }

    #[test]
    fn requests() {
        let r = talk(b"GET /a?q=x%20y+z HTTP/1.1\r\nhost: h\r\n\r\nPOST /b HTTP/1.1\r\ncontent-length: 3\r\n\r\nabcGET /c HTTP/1.1\r\n\r\n");
        assert!(r.contains("GET /a Some(\"x y z\")") && r.contains("POST /b None abc") && r.contains("GET /c"), "{r}");
        assert!(!r.contains("b: c"), "header injection");
        assert!(talk(b"POST /b HTTP/1.1\r\ncontent-length: 101\r\n\r\n").contains("413"));
        assert!(!talk(b"POST /b HTTP/1.1\r\ntransfer-encoding: chunked\r\n\r\n0\r\n\r\n").contains("200"));
        assert!(!talk(b"POST /b HTTP/1.1\r\ncontent-length: 1\r\ncontent-length: 2\r\n\r\nab").contains("200"));
        assert!(!talk(&[b"GET /".as_slice(), &[b'a'; 40_000], b" HTTP/1.1\r\n\r\n"].concat()).contains("200"));
        assert!(!talk(b"HEAD /a HTTP/1.1\r\n\r\n").contains("HEAD /a"), "no body for HEAD");
    }

    #[test]
    fn ranges() {
        assert_eq!(range(None, 10), Ok(None));
        assert_eq!(range(Some("bytes=2-4"), 10), Ok(Some((2, 4))));
        assert_eq!(range(Some("bytes=2-"), 10), Ok(Some((2, 9))));
        assert_eq!(range(Some("bytes=-3"), 10), Ok(Some((7, 9))));
        assert_eq!(range(Some("bytes=-30"), 10), Ok(Some((0, 9))));
        assert_eq!(range(Some("bytes=10-"), 10), Err(()));
        assert_eq!(range(Some("bytes=0-"), 0), Err(()));
        assert_eq!(decode(&encode("ü/ &=?")).unwrap(), "ü/ &=?");
        assert!(decode("%zz").is_none() && decode("%f").is_none());
    }
}
