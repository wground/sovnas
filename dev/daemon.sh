#!/bin/bash
# daemon.sh [ship]: build sovnasd and run it for a dev ship, on dev/hostdisk/
cd "$(dirname "$0")"
export PATH="$HOME/.cargo/bin:$PATH"
cargo build --quiet --release --manifest-path ../rust/Cargo.toml -p sovnasd || exit 1
exec ../rust/target/release/sovnasd --pier "ships/${1:-zod}" --root "$PWD/hostdisk/{ship}"
