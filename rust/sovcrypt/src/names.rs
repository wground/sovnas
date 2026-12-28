//! Encrypted names and the names of things on disk.

use crate::prim::{b32, h, kdf, open, pad, seal, un_b32};

/// The longest encoded name kept as is; longer ones go in a sidecar.
pub const LONG_AT: usize = 200;
pub const NAME_PAD: usize = 16;
pub const DIR_REC: &str = ".sovnas-dir";
pub const VAULT: &str = ".sovnas-vault";
pub const TRASH: &str = ".sovnas-trash";
pub const TMP: &str = ".sovnas-tmp";
pub const JOURNAL: &str = ".sovnas-journal";
/// What the root's folder record is bound to, in place of a name.
pub const ROOT: &str = "/";

/// Is this a name a file or folder may have?
pub fn good_name(n: &str) -> bool {
    !n.is_empty() && n.len() <= 255 && n != "." && n != ".." && !n.contains(['/', '\0'])
}

/// `enc`: a name as encrypted under its folder's key.
pub fn seal_name(dk: &[u8; 32], name: &str) -> Option<String> {
    good_name(name).then(|| b32(&seal(&kdf("names", dk), b"", &pad(NAME_PAD, name.as_bytes()))))
}

pub fn open_name(dk: &[u8; 32], enc: &str) -> Option<String> {
    let m = open(&kdf("names", dk), b"", &un_b32(enc)?)?;
    if m.is_empty() || m.len() % NAME_PAD != 0 {
        return None;
    }
    let end = m.iter().rposition(|&b| b != 0)? + 1;
    let name = std::str::from_utf8(&m[..end]).ok()?;
    // only what we'd have written ourselves
    (good_name(name) && pad(NAME_PAD, name.as_bytes()).len() == m.len()).then(|| name.to_string())
}

/// What `enc` is called on disk, and whether that needs a sidecar.
pub fn disk_name(enc: &str) -> (String, bool) {
    if enc.len() <= LONG_AT {
        (enc.to_string(), false)
    } else {
        (format!("sl-{}", b32(&h::<20>(&[enc.as_bytes()]))), true)
    }
}

/// Ties a wrapped key to the (full, encoded) name it's stored under.
pub fn bind(enc: &str) -> [u8; 16] {
    h(&[enc.as_bytes()])
}

fn is_b32(s: &str) -> bool {
    s.bytes().all(|c| matches!(c, b'a'..=b'z' | b'2'..=b'7'))
}

/// Could this be an encrypted name on disk?  (Its shape only.)
pub fn is_enc(disk: &str) -> bool {
    match disk.strip_prefix("sl-") {
        Some(r) => r.len() == 32 && is_b32(r),
        // a tag and at least one unit of padding: 48 bytes, 77 characters
        None => (77..=LONG_AT).contains(&disk.len()) && is_b32(disk),
    }
}

pub fn is_arrival(disk: &str) -> bool {
    disk.strip_prefix("in-").is_some_and(|r| r.len() == 26 && is_b32(r))
}

pub fn arrival_name(r: [u8; 16]) -> String {
    format!("in-{}", b32(&r))
}
