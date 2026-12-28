#!/bin/bash
# test-host.sh: the %host volume via sovnasd, locally and across ships
cd "$(dirname "$0")"
export PATH="$HOME/.cargo/bin:$PATH"
Z="python3 api.py zod"; N="python3 api.py nec"; T=testfiles
pass() { echo "PASS $*"; }; fail() { echo "FAIL $*"; }
same() { [ "$(shasum -a 256 < "$1")" = "$(shasum -a 256 < "$2")" ]; }
$Z op '{"op":"mkdir","vol":"host","path":"/Media"}'
$Z up $T/random.bin host /Media
$Z up "$T/Quarterly Report.pdf" host /Media
[ -f hostdisk/zod/Media/random.bin ] && same hostdisk/zod/Media/random.bin $T/random.bin && pass "upload landed on the host disk byte-exact"
$Z ls host /Media | python3 -c "import json,sys; print('listing', [(e['name'],e['size']) for e in json.load(sys.stdin)['entries']])"
$Z get host /Media/random.bin $T/h.bin
same $T/h.bin $T/random.bin && pass "host-disk download streamed through the ship" || fail "host download"
$Z get host /Media/random.bin $T/hr.bin --range 524000-1600000
cmp <(dd if=$T/random.bin bs=1 skip=524000 count=1076001 2>/dev/null) $T/hr.bin && pass "host range request (spans chunks)" || fail "host range"
$Z op '{"op":"mv","vol":"host","path":"/Media/random.bin","to":"/Media/renamed.bin"}'
[ -f hostdisk/zod/Media/renamed.bin ] && pass "rename on host disk"
$Z search host renamed | grep -q renamed.bin && pass "search on host disk" || fail "search"
$Z op '{"op":"rm","vol":"host","path":"/Media/renamed.bin"}' >/dev/null
ls hostdisk/zod/.sovnas-trash/ | grep -q renamed.bin && pass "delete moves to host trash" || fail "host trash"
echo "== straight to the daemon on the local network (signed, bypasses the ship)"
TOK=$($Z state | python3 -c "import json,sys; print(json.load(sys.stdin)['host']['token'])")
sign() { cargo run --quiet --manifest-path ../rust/Cargo.toml -p sovcrypt --example lan -- "$TOK" "$1" "/~zod/f" "$2"; }
Q="p=%2FMedia%2FQuarterly%20Report.pdf"
code() { curl -s -o /dev/null -w "%{http_code}" "$@"; }
[ "$(code "http://localhost:8090/~zod/f?$Q")" = 403 ] && [ "$(code -H "x-sovnas-token: $TOK" "http://localhost:8090/~zod/f?$Q")" = 403 ] && pass "refused without a signature, even with the token itself" || fail "unsigned request"
SQ=$(sign GET "$Q")
curl -s "http://localhost:8090/~zod/f?$SQ" -o $T/d.pdf
same $T/d.pdf "$T/Quarterly Report.pdf" && pass "signed download" || fail "signed download"
[ "$(code "http://localhost:8090/~zod/f?${SQ/Quarterly/Quarterlx}")" = 403 ] && [ "$(code -X PUT --data x "http://localhost:8090/~zod/f?$SQ")" = 403 ] && pass "a signature is for one request only" || fail "signature reuse"
curl -s -X PUT --data-binary @$T/notes.txt "http://localhost:8090/~zod/f?$(sign PUT 'p=%2FMedia&name=direct.txt')" >/dev/null
same hostdisk/zod/Media/direct.txt $T/notes.txt && pass "signed upload" || fail "signed upload"
echo "== share a host-disk folder with ~nec (no daemon there)"
$Z op '{"op":"share","vol":"host","path":"/Media","with":"~nec","role":"editor","dir":true}' >/dev/null; sleep 1
$N ls host /Media --on '~zod' | python3 -c "import json,sys; d=json.load(sys.stdin); print('nec sees', d.get('role'), [e['name'] for e in d.get('entries',[])])"
$N get host "/Media/Quarterly Report.pdf" $T/n.pdf --on '~zod'
same $T/n.pdf "$T/Quarterly Report.pdf" && pass "~nec read a file off ~zod's host disk over ames" || fail "cross host read"
$N get host /Media/direct.txt $T/n.txt --on '~zod'
same $T/n.txt $T/notes.txt && pass "~nec streamed a 3MB host-disk file" || fail "cross host stream"
$N up $T/random.bin host /Media --on '~zod' --name from-nec.bin
same hostdisk/zod/Media/from-nec.bin $T/random.bin && pass "~nec uploaded onto ~zod's host disk" || fail "cross host upload"
