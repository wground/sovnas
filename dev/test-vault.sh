#!/bin/bash
# test-vault.sh [guest]: the encrypted host disk (docs/encryption.md) end to
# end, with the browser's own client code, on a fake ~zod running %sovnas.
#
# Wipes %sovnas's state on ~zod (and the guest).  Starts its own sovnasd on a
# new temporary folder, so stop any other daemon attached to ~zod first.  With
# a guest (a second fake ship, e.g. bud) it tests sharing too.
#
# Afterwards, to check that nothing secret reached the piers, stop the ships and
#   python3 pier-hunt.py secrets.json ships/zod ships/bud
cd "$(dirname "$0")"
export PATH="$HOME/.cargo/bin:$PATH"
T="$(mktemp -d)"
trap '[ -n "$P" ] && kill $P 2>/dev/null' EXIT
cargo build --quiet --release --manifest-path ../rust/Cargo.toml -p sovnasd -p sovnas || exit 1
( cd ../ui && node_modules/.bin/esbuild scripts/vault-test.ts --bundle --format=esm --platform=node --outfile="$T/vault-test.mjs" --log-level=warning ) || exit 1
mkdir -p "$T/disk/zod"
../rust/target/release/sovnasd --pier ships/zod --root "$T/disk/{ship}" --http-port 8092 2> "$T/daemon.log" &
P=$!
node "$T/vault-test.mjs" "$PWD" "$T/disk/zod" ../desk/web/assets/sovcrypt.wasm "$PWD/../rust/target/release/sovnas" "$@"
