//! `cargo run --example lan -- <token> <method> <path> [query]`: the query
//! with a signature the daemon accepts, for the test scripts.
fn main() {
    let a: Vec<String> = std::env::args().collect();
    let e = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs() + 600;
    let q = a.get(4).map_or("", |q| q.as_str());
    println!("{q}{}e={e}&s={}", if q.is_empty() { "" } else { "&" }, sovcrypt::lan::sign(&a[1], &a[2], &a[3], q, e));
}
