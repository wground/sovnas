#!/bin/bash
# test-crypto.sh [ship]: check the three implementations of the SovNAS
# encryption formats against each other (docs/encryption.md, "Formats, v1"):
#
#   desk/lib/sovcrypt.hoon        built on a fake ship (default ~zod)
#   ui/src/crypto/sovcrypt.ts     run with node
#   desk/daemon/sovnas-recover.py run with python3
#
# Each computes the same vectors from the same inputs and runs its own
# self-tests (tampering, truncation, wrong keys...).  Then a folder tree is
# encrypted with TypeScript and recovered with the Python tool.
set -e
DEV="$(cd "$(dirname "$0")" && pwd)"
ROOT="$DEV/.."
SHIP="${1:-zod}"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
fail=0

echo "== typescript"
( cd "$ROOT/ui" && node --experimental-strip-types --no-warnings scripts/crypto-check.ts ) > "$TMP/ts.json"

echo "== python"
python3 -I "$ROOT/desk/daemon/sovnas-recover.py" --vectors > "$TMP/py.json"

echo "== hoon (~$SHIP)"
mkdir -p "$TMP/desk"
rsync -a --exclude '.DS_Store' --exclude '__pycache__' --exclude '*.pyc' "$ROOT/desk/" "$TMP/desk/"
mkdir -p "$TMP/desk/tests"
cp "$DEV/vectors/sovcrypt.hoon" "$TMP/desk/tests/sovcrypt.hoon"
DESK=sovdev SRC="$TMP/desk" "$DEV/sync.sh" "$SHIP" >/dev/null
python3 "$DEV/shipctl.py" "$DEV/ships/$SHIP" run '=/  m  (strand ,vase)
;<  bol=bowl:spider  bind:m  get-bowl
=/  v  .^(vase %ca /(scot %p our.bol)/sovdev/(scot %da now.bol)/tests/sovcrypt/hoon)
=/  r  !<([d=(list [@t @t]) f=(list @t)] v)
%-  pure:m  !>
%-  en:json:html
%-  pairs:enjs:format
:~  digests+(pairs:enjs:format (turn d.r |=([k=@t v=@t] [k s+v])))
    failed+a+(turn f.r |=(t=@t s+t))
==' > "$TMP/hoon.out" || { cat "$TMP/hoon.out"; echo "FAIL: hoon build"; exit 1; }

python3 - "$TMP/ts.json" "$TMP/py.json" "$TMP/hoon.out" <<'EOF' || fail=1
import json, sys
ts, py = (json.load(open(p)) for p in sys.argv[1:3])
raw = open(sys.argv[3]).read().strip()
hoon = json.loads(raw[1:-1].replace("\\'", "'"))       # shipctl prints the cord in quotes
bad = 0
for who, self in (('typescript', ts['self']), ('python', py['self'])):
    failed = [k for k, ok in self.items() if not ok]
    print(f'{who:10} self-tests: {len(self) - len(failed)}/{len(self)} pass', *failed)
    bad += len(failed)
print(f'hoon       self-tests: failed {hoon["failed"] or "none"}')
bad += len(hoon['failed'])
for k, v in ts['vectors'].items():
    p, h = py['vectors'].get(k), hoon['digests'].get(k)
    if p != v or h != v['digest']:
        print(f'MISMATCH {k}: python {"ok" if p == v else "differs"}, hoon {"ok" if h == v["digest"] else "differs"}')
        bad += 1
extra = set(py['vectors']) ^ set(ts['vectors']) | set(hoon['digests']) ^ set(ts['vectors'])
if extra:
    print('vectors not in all three:', sorted(extra)); bad += 1
print(f'vectors: {len(ts["vectors"])} compared across hoon, typescript and python')
sys.exit(1 if bad else 0)
EOF

echo "== recovery: encrypt a tree with typescript, decrypt it with python"
P="$TMP/plain"
mkdir -p "$P/Photos/2026/Trip" "$P/Empty folder" "$P/Docs"
printf 'hello' > "$P/hello.txt"
: > "$P/empty.bin"
head -c 70000 /dev/urandom > "$P/Photos/2026/Trip/big.bin"
head -c 256 /dev/urandom > "$P/Photos/exactly-one-block.bin"
printf 'unicode' > "$P/Docs/ü日本語 🎉.txt"
printf 'long' > "$P/Docs/$(printf 'x%.0s' $(seq 1 150)).txt"
( cd "$ROOT/ui" && node --experimental-strip-types --no-warnings scripts/crypto-tree.ts "$P" "$TMP/enc" "$TMP/key.txt" )
if ls -R "$TMP/enc" | grep -qE 'hello|Photos|Trip|big|Docs|unicode'; then
  echo "FAIL: plaintext names visible on disk"; fail=1
fi
python3 -I "$ROOT/desk/daemon/sovnas-recover.py" --key-file "$TMP/key.txt" "$TMP/enc" "$TMP/out" > "$TMP/rec.log" 2>&1 \
  || { cat "$TMP/rec.log"; fail=1; }
if diff -r "$P" "$TMP/out" > "$TMP/diff.txt"; then
  echo "recovered tree matches the original ($(grep -c '^  ' "$TMP/rec.log") files)"
else
  cat "$TMP/diff.txt"; echo "FAIL: recovered tree differs"; fail=1
fi
# a tampered file must be reported, not silently written
victim="$(find "$TMP/enc" -type f -size +60000c | head -1)"
printf '\x01' | dd of="$victim" bs=1 seek=1000 conv=notrunc 2>/dev/null
if python3 -I "$ROOT/desk/daemon/sovnas-recover.py" --key-file "$TMP/key.txt" "$TMP/enc" "$TMP/out2" > "$TMP/rec2.log" 2>&1; then
  echo "FAIL: tampered file was not reported"; fail=1
elif grep -q 'tampered' "$TMP/rec2.log" && [ ! -e "$TMP/out2/Photos/2026/Trip/big.bin" ]; then
  echo "tampered file reported and not written"
else
  cat "$TMP/rec2.log"; echo "FAIL: tampering handled wrongly"; fail=1
fi
# a wrong recovery key must be refused
printf 'AAAAA-AAAAA-AAAAA-AAAAA-AAAAA-AAAAA-AAAAA-AAAAA-AAAAA-AAAAA-AAAAA\n' > "$TMP/bad.txt"
if python3 -I "$ROOT/desk/daemon/sovnas-recover.py" --key-file "$TMP/bad.txt" "$TMP/enc" "$TMP/out3" > /dev/null 2>&1; then
  echo "FAIL: bad recovery key accepted"; fail=1
else
  echo "bad recovery key refused"
fi

[ "$fail" = 0 ] && echo "ALL CRYPTO CHECKS PASSED" || { echo "SOME CRYPTO CHECKS FAILED"; exit 1; }
