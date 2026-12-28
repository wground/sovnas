// Puts the built interface (desk/web) inside the program, so that it runs the
// copy you built or downloaded, never the one the ship serves.
use std::path::{Path, PathBuf};

fn walk(d: &Path, out: &mut Vec<PathBuf>) {
    let mut es: Vec<_> = std::fs::read_dir(d).unwrap_or_else(|e| panic!("{}: {e}; run `npm run build` in ui/ first", d.display())).flatten().map(|e| e.path()).collect();
    es.sort();
    for p in es {
        if p.is_dir() {
            walk(&p, out)
        } else {
            out.push(p)
        }
    }
}

fn main() {
    if std::env::var_os("CARGO_FEATURE_APP").is_none() {
        return;
    }
    let web = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../desk/web").canonicalize().expect("desk/web");
    println!("cargo::rerun-if-changed={}", web.display());
    let mut fs = vec![];
    walk(&web, &mut fs);
    let list: String = fs
        .iter()
        .map(|f| format!("({:?}, include_bytes!({:?}) as &[u8]),\n", f.strip_prefix(&web).unwrap().to_str().unwrap(), f.to_str().unwrap()))
        .collect();
    let out = Path::new(&std::env::var("OUT_DIR").unwrap()).join("web.rs");
    std::fs::write(out, format!("pub static WEB: &[(&str, &[u8])] = &[\n{list}];\n")).unwrap();
}
