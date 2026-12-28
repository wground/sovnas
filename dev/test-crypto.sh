#!/bin/bash
# test-crypto.sh: the Rust workspace's own tests, then rust/sovcrypt against a
# second implementation of docs/encryption.md on the @noble libraries.
set -euo pipefail
cd "$(dirname "$0")/.."
export PATH="$HOME/.cargo/bin:$PATH"
T="$(mktemp -d)"
cargo test --quiet --manifest-path rust/Cargo.toml > "$T/cargo.txt" 2>&1 || { cat "$T/cargo.txt"; exit 1; }
grep -E "^test result: ok. [1-9]" "$T/cargo.txt"
cargo run --quiet --manifest-path rust/Cargo.toml -p sovcrypt --example vectors > "$T/vectors.json"
ui/node_modules/.bin/esbuild ui/scripts/crypto-check.ts --bundle --format=esm --platform=node --outfile="$T/check.mjs" --log-level=warning
node "$T/check.mjs" "$T/vectors.json"
