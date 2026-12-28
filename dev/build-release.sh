#!/bin/bash
# build-release.sh: everything in the desk that's compiled, from source.
#
#   desk/web/                        the interface (ui/ and rust/sovwasm)
#   desk/daemon/sovnasd-linux-*.bin  the daemon, static, for the ship's host
#   desk/daemon/sha256.txt           checksums, to compare with your own build
#
# The same source and Rust version give the same bytes on any machine, so
# anyone can check that what's in the desk is what's in this repository:
#
#   dev/build-release.sh && git diff --stat desk/
#
# Needs Rust (rustup, which reads rust/rust-toolchain.toml) and Node.
set -euo pipefail
cd "$(dirname "$0")/.."
export PATH="$HOME/.cargo/bin:$PATH"
( cd ui; [ -d node_modules ] || npm ci >/dev/null; npm run build 2>&1 | grep -E "^ +[0-9]+ |rror" )

OUT="${OUT:-desk/daemon}"
mkdir -p "$OUT"
build() {  # build <target> <name> [cargo options]
  local t="$1" n="$2"; shift 2
  # paths on this computer must not end up in the program
  RUSTFLAGS="-C linker=rust-lld -C link-self-contained=yes --remap-path-prefix=$HOME=~ --remap-path-prefix=$PWD=." \
    cargo build --quiet --release --locked --manifest-path rust/Cargo.toml -p sovnasd --target "$t" --target-dir "rust/target/$n" "$@"
  cp "rust/target/$n/$t/release/sovnasd" "$OUT/$n.bin"
  chmod 644 "$OUT/$n.bin"
}
build x86_64-unknown-linux-musl sovnasd-linux-x64 &
A=$!
build aarch64-unknown-linux-musl sovnasd-linux-arm64 --features sovcrypt/portable &
wait $A; wait $!
( cd "$OUT" && shasum -a 256 *.bin | tee sha256.txt )
