//! Signed requests to the daemon on the local network.

use crate::prim::{ct_eq, hex, kdf, mac};

pub fn sign(token: &str, method: &str, path: &str, query: &str, expiry: u64) -> String {
    let e = expiry.to_string();
    let parts = [method, "\n", path, "\n", query, "\n", &e].map(str::as_bytes);
    hex(&mac(&kdf("lan", token.as_bytes()), &parts))
}

pub fn check(token: &str, method: &str, path: &str, query: &str, expiry: u64, now: u64, sig: &str) -> bool {
    // at most a day ahead, so a leaked link can't live forever
    !token.is_empty()
        && now <= expiry
        && expiry <= now + 86_400
        && ct_eq(sign(token, method, path, query, expiry).as_bytes(), sig.as_bytes())
}
