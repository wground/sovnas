#!/bin/bash
# test-vault.sh: the encrypted host disk (docs/encryption.md), end to end on
# a fake ~zod running %sovnas 1.2+.  Starts its own sovnasd on a fresh
# folder of plaintext files (stop any other daemon attached to ~zod first),
# turns encryption on, and checks every host-disk operation, the recovery
# tool, unlocking with the recovery key, rekeying and tamper detection.
#
#   dev/test-vault.sh [peer]     peer: a second fake ship for sharing (bud)
cd "$(dirname "$0")"
DEV="$(pwd)"
PEER="${1:-}"
T="$(mktemp -d)"
ROOT="$T/root/zod"
PORT=8092
pass() { echo "PASS $*"; }
fail() { echo "FAIL $*"; FAILED=1; }
Z() { python3 api.py zod "$@"; }
P() { python3 api.py "$PEER" "$@"; }
js() { python3 -c "import json,sys; d=json.load(sys.stdin); print($1)"; }
same() { [ "$(shasum -a 256 < "$1")" = "$(shasum -a 256 < "$2")" ]; }
state() { Z state | js "$1"; }
until_true() {  # until_true <python expr on state> <seconds>
  for _ in $(seq 1 "$2"); do [ "$(state "$1" 2>/dev/null)" = "True" ] && return 0; sleep 1; done; return 1
}
cleanup() { [ -n "$DPID" ] && kill "$DPID" 2>/dev/null; rm -rf "$T"; }
trap cleanup EXIT

echo "== a fresh %sovnas on ~zod (this wipes its state)"
python3 shipctl.py ships/zod dojo nuke sovnas >/dev/null; sleep 1
python3 shipctl.py ships/zod dojo revive sovnas >/dev/null; sleep 2

echo "== a host disk with plaintext files"
mkdir -p "$ROOT/Photos/2026 Trip" "$ROOT/Docs" "$ROOT/Empty" "$ROOT/.sovnas-trash"
cp "testfiles/Quarterly Report.pdf" "$ROOT/Docs/"
printf 'MARKER-notes-%s' "$(seq 1 2000)" > "$ROOT/notes.txt"
head -c 5000000 /dev/urandom > "$ROOT/Photos/2026 Trip/big.bin"
: > "$ROOT/Photos/empty.txt"
printf 'MARKER-trash' > "$ROOT/.sovnas-trash/1700000000-old.txt"
LONG="$(printf 'n%.0s' $(seq 1 120)).txt"
printf 'MARKER-long' > "$ROOT/Docs/$LONG"
cp -R "$ROOT" "$T/orig"

python3 ../desk/daemon/sovnasd.py --pier ships/zod --root "$T/root/{ship}" --http-port $PORT > "$T/daemon.log" 2>&1 &
DPID=$!
until_true "d['host']['live'] and d['vault']['ok']" 20 && pass "sovnasd 1.2 connected" || { cat "$T/daemon.log"; fail "daemon"; exit 1; }
[ "$(state "d['vault']['on']")" = "False" ] && pass "starts unencrypted" || fail "vault on before setup"

echo "== turn encryption on"
KEY=$(Z op '{"op":"vault-start"}' | js "d['msg']")
echo "$KEY" > "$T/rk.txt"
[ ${#KEY} = 65 ] && pass "recovery key shown (${KEY:0:5}-…)" || fail "recovery key: $KEY"
Z op '{"op":"vault-confirm","last":"ZZZZZ"}' | grep -q '"ok": false' && pass "wrong confirmation refused" || fail "wrong confirm accepted"
Z op "{\"op\":\"vault-confirm\",\"last\":\"${KEY: -5}\"}" | grep -q '"ok": true' && pass "confirmed" || fail "confirm"
until_true "d['vault']['on'] and d['vault']['mig'] and d['vault']['mig']['fin']" 60 && pass "encryption pass finished" || fail "migration did not finish: $(state "d['vault']")"
state "d['vault']['mig']" | grep -q "'bad': 0" && pass "every item encrypted" || fail "migration problems: $(state "d['vault']['mig']")"
[ "$(state "d['host']['port']")" = 0 ] && pass "direct LAN port hidden from the browser" || fail "port still advertised"
[ -f "$ROOT/.sovnas-vault" ] && [ -f "$ROOT/.sovnas-diriv" ] && pass "vault and root IV written" || fail "no vault"
names=$(cd "$ROOT" && find . -mindepth 1 ! -name '.sovnas-*' | sed 's|.*/||')
if echo "$names" | grep -qE 'Photos|Docs|Empty|notes|Quarterly|big|empty|old|Trip'; then fail "plaintext names on disk"; else pass "no plaintext names on disk"; fi
grep -rq MARKER "$ROOT" && fail "plaintext contents on disk" || pass "no plaintext contents on disk"
ls "$ROOT"/sl-* >/dev/null 2>&1 || ls "$ROOT"/*/sl-* >/dev/null 2>&1 && pass "long name stored as sl- with a sidecar" || fail "no long-name sidecar"

echo "== browse, read, upload"
Z ls host / | js "sorted(e['name'] for e in d['entries'])" | grep -q "\['Docs', 'Empty', 'Photos', 'notes.txt'\]" && pass "root lists decrypted names" || fail "root listing: $(Z ls host /)"
Z ls host /Docs | js "sorted((e['name'], e['size']) for e in d['entries'])" > "$T/docs.txt"
grep -q "'Quarterly Report.pdf', $(stat -f%z "testfiles/Quarterly Report.pdf")" "$T/docs.txt" && grep -q "$LONG" "$T/docs.txt" && pass "sizes and long names in listings" || fail "docs listing: $(cat "$T/docs.txt")"
Z get host "/Docs/Quarterly Report.pdf" "$T/q.pdf" >/dev/null; same "$T/q.pdf" "testfiles/Quarterly Report.pdf" && pass "read a migrated file" || fail "read pdf"
Z get host "/Photos/2026 Trip/big.bin" "$T/big.bin" >/dev/null; same "$T/big.bin" "$T/orig/Photos/2026 Trip/big.bin" && pass "read a 5 MB file (many blocks, window of reads)" || fail "read big"
Z get host "/Photos/2026 Trip/big.bin" "$T/r.bin" --range 65000-4300000 >/dev/null
cmp -s <(dd if="$T/orig/Photos/2026 Trip/big.bin" bs=1 skip=65000 count=4235001 2>/dev/null) "$T/r.bin" && pass "range across blocks and chunks" || fail "range"
Z get host /Photos/empty.txt "$T/e.txt" | grep -q "^200 0 bytes" && pass "empty file" || fail "empty file"
head -c 9000000 /dev/urandom > "$T/up.bin"
Z up "$T/up.bin" host /Photos | grep -q '"ok": true' && Z get host /Photos/up.bin "$T/up2.bin" >/dev/null && same "$T/up.bin" "$T/up2.bin" && pass "9 MB upload encrypted by the ship and read back" || fail "upload"
Z up "$T/up.bin" host /Photos | grep -q '"msg": "up (1).bin"' && pass "upload name clash gets a new name" || fail "clash rename"
: > "$T/zero.txt"; Z up "$T/zero.txt" host / >/dev/null; Z get host /zero.txt "$T/z2.txt" | grep -q "^200 0 bytes" && pass "empty upload" || fail "empty upload"
python3 - "$T/up.bin" "$ROOT" <<'EOF' && pass "upload stored encrypted" || fail "upload stored in the clear"
import os, sys
needle = open(sys.argv[1], 'rb').read(64)
for d, _, fs in os.walk(sys.argv[2]):
    for f in fs:
        if needle in open(os.path.join(d, f), 'rb').read():
            sys.exit(1)
EOF

echo "== folders, moves, trash, search"
Z op '{"op":"mkdir","vol":"host","path":"/New"}' | grep -q '"ok": true' && pass "mkdir" || fail "mkdir"
Z op '{"op":"mkdir","vol":"host","path":"/New"}' | grep -q '"ok": false' && pass "mkdir of an existing name refused" || fail "mkdir twice"
Z op '{"op":"mv","vol":"host","path":"/notes.txt","to":"/New/renamed notes.txt"}' | grep -q '"ok": true' && pass "move into a new folder" || fail "mv"
Z get host "/New/renamed notes.txt" "$T/n.txt" >/dev/null; same "$T/n.txt" "$T/orig/notes.txt" && pass "moved file reads back" || fail "moved read"
Z op '{"op":"mv","vol":"host","path":"/Photos","to":"/New/Photos"}' >/dev/null
Z get host "/New/Photos/2026 Trip/big.bin" "$T/b2.bin" >/dev/null; same "$T/b2.bin" "$T/orig/Photos/2026 Trip/big.bin" && pass "moved folder keeps its contents (IV cache follows)" || fail "folder move"
Z op '{"op":"mv","vol":"host","path":"/New/Photos","to":"/Photos"}' >/dev/null
Z op '{"op":"rm","vol":"host","path":"/zero.txt"}' | grep -q '"ok": true' && pass "delete" || fail "rm"
Z ls host / | grep -q zero.txt && fail "deleted file still listed" || pass "deleted file gone from listing"
Z search host quarterly | grep -q "/Docs/Quarterly Report.pdf" && pass "search decrypts names" || fail "search: $(Z search host quarterly)"
Z search host renamed | grep -q "renamed notes.txt" && pass "search finds moved files" || fail "search moved"

echo "== moving between My Drive and the encrypted host disk"
Z op '{"op":"xfer","vol":"host","path":"/Docs"}' >/dev/null
until_true "any(j['name']=='Docs' and j['step']=='done' for j in d['jobs'])" 30 && pass "host -> My Drive job" || fail "xfer to ship: $(state "d['jobs'][:1]")"
Z get ship "/Docs/Quarterly Report.pdf" "$T/q2.pdf" >/dev/null; same "$T/q2.pdf" "testfiles/Quarterly Report.pdf" && pass "file decrypted into the ship" || fail "xfer content"
Z op '{"op":"xfer","vol":"ship","path":"/Docs"}' >/dev/null
until_true "sum(j['name']=='Docs' and j['step']=='done' for j in d['jobs'])>=2" 30 && pass "My Drive -> host job" || fail "xfer to host"
Z get host "/Docs/Quarterly Report.pdf" "$T/q3.pdf" >/dev/null; same "$T/q3.pdf" "testfiles/Quarterly Report.pdf" && pass "file encrypted onto the host" || fail "xfer back content"
printf 'compress me %.0s' $(seq 1 3000) > "$T/text.txt"
Z up "$T/text.txt" ship / --gz >/dev/null
Z op '{"op":"xfer","vol":"ship","path":"/text.txt"}' >/dev/null
until_true "any(j['name']=='text.txt' and j['step']=='done' for j in d['jobs'])" 30 || fail "gz xfer"
Z get host /text.txt "$T/t2.txt" > "$T/gz.out"; same "$T/text.txt" "$T/t2.txt" && grep -q gzip "$T/gz.out" && pass "a gzipped in-ship file stays gzipped, served with content-encoding" || fail "gz file: $(cat "$T/gz.out")"

echo "== direct LAN transfers are off"
TOK=$(state "d['host']['token']")
code=$(curl -s -o /dev/null -w "%{http_code}" -H "x-sovnas-token: $TOK" "http://localhost:$PORT/~zod/ping")
[ "$code" = 403 ] && pass "daemon refuses direct access to an encrypted disk" || fail "direct ping got $code"

echo "== the recovery tool"
python3 -I ../desk/daemon/sovnas-recover.py --key-file "$T/rk.txt" --include-trash "$ROOT" "$T/rec" > "$T/rec.log" 2>&1 || { cat "$T/rec.log"; fail "recover"; }
same "$T/rec/Photos/2026 Trip/big.bin" "$T/orig/Photos/2026 Trip/big.bin" && same "$T/rec/New/renamed notes.txt" "$T/orig/notes.txt" \
  && same "$T/rec/Docs/$LONG" "$T/orig/Docs/$LONG" && same "$T/rec/text.txt" "$T/text.txt" && pass "recovered without the ship (incl. long and gzipped files)" || fail "recovered tree"
ls "$T/rec/.sovnas-trash" | grep -q "old.txt" && ls "$T/rec/.sovnas-trash" | grep -q "zero.txt" && pass "trash recovered: migrated and new deletions" || fail "trash: $(ls "$T/rec/.sovnas-trash")"

echo "== a file added outside SovNAS"
printf 'MARKER-outside' > "$ROOT/outside.txt"
Z ls host / | grep -q 'x-sovnas-unencrypted' && pass "listed and marked unencrypted" || fail "plain marker"
Z op '{"op":"vault-encrypt"}' >/dev/null; sleep 1
until_true "d['vault']['mig'] and d['vault']['mig']['fin']" 30
Z get host /outside.txt "$T/o.txt" >/dev/null; [ "$(cat "$T/o.txt")" = MARKER-outside ] && ! grep -rq MARKER "$ROOT" && pass "encrypted on request" || fail "encrypt outside file"

echo "== tampering"
# big.bin: 5000000 bytes in 77 blocks of 64 KiB is 88 + 5000000 + 77*32 stored
victim=$(find "$ROOT" -type f -size 5002552c ! -name '.sovnas-*' | head -1)
[ -n "$victim" ] || fail "can't find big.bin on disk"
cp "$victim" "$T/victim.bak"
printf '\x01' | dd of="$victim" bs=1 seek=200000 conv=notrunc 2>/dev/null
Z get host "/Photos/2026 Trip/big.bin" "$T/bad.bin" >/dev/null 2>&1
[ "$(stat -f%z "$T/bad.bin" 2>/dev/null || echo 0)" -lt 5000000 ] && pass "a tampered file stops streaming" || fail "tampered file served whole"
cp "$T/victim.bak" "$victim"

echo "== a reinstall: the ship's own key opens the vault"
python3 shipctl.py ships/zod dojo nuke sovnas >/dev/null; sleep 1
python3 shipctl.py ships/zod dojo revive sovnas >/dev/null
until_true "d['vault']['on'] and not d['vault']['locked']" 20 && pass "unlocked itself after losing its state" || fail "auto-unlock: $(state "d['vault']")"
Z get host "/Docs/Quarterly Report.pdf" "$T/q4.pdf" >/dev/null; same "$T/q4.pdf" "testfiles/Quarterly Report.pdf" && pass "reads after reinstall" || fail "read after reinstall"

echo "== locked: only the recovery key opens it"
python3 - "$ROOT/.sovnas-vault" <<'EOF'
import sys
p = sys.argv[1]; b = open(p, 'rb').read()
n = b[24]; slots = [b[25 + 69 * i:25 + 69 * (i + 1)] for i in range(n)]
keep = [s for s in slots if s[0] == 1]            # drop the ship-key slot
open(p, 'wb').write(b[:24] + bytes([len(keep)]) + b''.join(keep))
EOF
python3 shipctl.py ships/zod dojo nuke sovnas >/dev/null; sleep 1
python3 shipctl.py ships/zod dojo revive sovnas >/dev/null
until_true "d['vault']['locked']" 20 && pass "locked without a ship-key slot" || fail "not locked: $(state "d['vault']")"
Z ls host / | grep -q '"ok": false' && pass "listing refused while locked" || fail "listing while locked"
Z op '{"op":"vault-unlock","key":"AAAAA-AAAAA-AAAAA-AAAAA-AAAAA-AAAAA-AAAAA-AAAAA-AAAAA-AAAAA-AAAAA"}' | grep -q '"ok": false' && pass "wrong recovery key refused" || fail "bad key accepted"
Z op "{\"op\":\"vault-unlock\",\"key\":\"$(echo "$KEY" | tr 'A-Z-' 'a-z ')\"}" | grep -q '"ok": true' && pass "recovery key unlocks (any case, spaces)" || fail "unlock"
until_true "not d['vault']['locked']" 10
Z get host "/New/renamed notes.txt" "$T/n2.txt" >/dev/null; same "$T/n2.txt" "$T/orig/notes.txt" && pass "reads after unlocking" || fail "read after unlock"
python3 -c "import sys; b=open(sys.argv[1],'rb').read(); sys.exit(0 if any(b[25+69*i]==2 for i in range(b[24])) else 1)" "$ROOT/.sovnas-vault" \
  && pass "ship-key slot written back" || fail "no ship slot after unlock"

echo "== a new recovery key"
KEY2=$(Z op '{"op":"vault-start"}' | js "d['msg']")
Z op "{\"op\":\"vault-confirm\",\"last\":\"${KEY2: -5}\"}" | grep -q '"ok": true' && pass "rekeyed" || fail "rekey"
echo "$KEY2" > "$T/rk2.txt"
python3 -I ../desk/daemon/sovnas-recover.py --key-file "$T/rk2.txt" "$ROOT" "$T/rec2" >/dev/null 2>&1 && pass "new key recovers" || fail "new key"
python3 -I ../desk/daemon/sovnas-recover.py --key-file "$T/rk.txt" "$ROOT" "$T/rec3" >/dev/null 2>&1 && fail "old key still works" || pass "old key no longer works"

if [ -n "$PEER" ]; then
  echo "== sharing an encrypted host folder with ~$PEER"
  Z op "{\"op\":\"share\",\"vol\":\"host\",\"path\":\"/Docs\",\"with\":\"~$PEER\",\"role\":\"editor\",\"dir\":true}" >/dev/null; sleep 2
  P ls host /Docs --on '~zod' | grep -q "Quarterly Report.pdf" && pass "~$PEER lists decrypted names" || fail "peer ls"
  P get host "/Docs/Quarterly Report.pdf" "$T/p.pdf" --on '~zod' >/dev/null; same "$T/p.pdf" "testfiles/Quarterly Report.pdf" && pass "~$PEER reads a file" || fail "peer read"
  P up "$T/text.txt" host /Docs --on '~zod' --name from-peer.txt >/dev/null
  Z get host /Docs/from-peer.txt "$T/fp.txt" >/dev/null; same "$T/fp.txt" "$T/text.txt" && pass "~$PEER uploads, encrypted on arrival" || fail "peer upload"
fi

[ -z "$FAILED" ] && echo "ALL VAULT TESTS PASSED" || { echo "SOME VAULT TESTS FAILED"; exit 1; }
