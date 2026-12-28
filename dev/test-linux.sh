#!/bin/bash
# test-linux.sh <user@host>: the Rust tests, on a real Linux machine over ssh.
#
# Folders, renames and syncing don't work the same on macOS and Linux, so
# tests that only ever ran on a Mac prove little about a NAS.  Builds static
# tests for x86-64, runs them in a new temporary folder there, and removes it.
# Installs nothing.  Extra ssh options go in $SSH_OPTS.
set -euo pipefail
cd "$(dirname "$0")/.."
export PATH="$HOME/.cargo/bin:$PATH"
[ $# = 1 ] || { echo "usage: $0 user@host" >&2; exit 1; }
T="$(mktemp -d)"
RUSTFLAGS="-C linker=rust-lld -C link-self-contained=yes" \
  cargo test --quiet --release --locked --no-run --message-format=json --manifest-path rust/Cargo.toml \
  -p sovcrypt -p sovnoun -p sovhttp -p sovnasd --target x86_64-unknown-linux-musl --target-dir rust/target/linux-tests > "$T/build.json"
mkdir "$T/bin"
python3 - "$T" <<'P'
import json, shutil, sys
for l in open(sys.argv[1] + '/build.json'):
    d = json.loads(l)
    if d.get('executable') and d['profile']['test']:
        shutil.copy(d['executable'], sys.argv[1] + '/bin/' + d['target']['name'])
P
tar -C "$T/bin" -cf - . | ssh $SSH_OPTS "$1" 'set -e; D=$(mktemp -d "$HOME/.sovnas-test.XXXXXX"); trap "rm -rf \"$D\"" EXIT; cd "$D"; tar -xf - 2>/dev/null
  mkdir tmp; export TMPDIR="$D/tmp"; bad=0
  for t in formats sovnoun sovhttp sovnasd; do echo "== $t"; ./$t --quiet || bad=1; done; exit $bad'
