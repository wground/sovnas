::  lib/sovcrypt: sovnas encryption formats, v1
::
::    Normative spec: docs/encryption.md, "Formats, v1".  The same formats
::    are implemented in ui/src/crypto/sovcrypt.ts and in the recovery
::    tool daemon/sovnas-recover.py; dev/test-crypto.sh checks all three
::    against each other.
::
::    Every byte string is an octs, byte 0 being the low byte of q.  Data
::    uses only XChaCha20 and BLAKE3, both jetted.
::
|%
++  head-len  88                                    ::  file header
++  tag-len   32                                    ::  per-block tag
++  slot-len  69                                    ::  vault slot
++  long-at   200                                   ::  longest short name
::
::  +|  bytes
::
++  cat-octs
  |=  l=(list octs)
  ^-  octs
  :-  (roll l |=([o=octs n=@ud] (add n p.o)))
  (can 3 l)
::
++  le64  |=(n=@ `octs`[8 (end [3 8] n)])
++  le32  |=(n=@ `octs`[4 (end [3 4] n)])
::
::  +|  primitives
::
::  +kdf: BLAKE3 derive_key, 32 bytes
::
++  kdf
  |=  [purpose=tape keymat=octs]
  ^-  @
  (kdf:blake3:blake:crypto 32 (weld "sovnas 2026-11-28 " purpose) keymat)
::  +mac: keyed BLAKE3, 32 bytes
::
++  mac
  |=  [key=@ msg=octs]
  ^-  @
  ((keyed:blake3:blake:crypto [32 key]) 32 msg)
::  +h3: plain BLAKE3, n bytes
::
::    the Vere 4.6 jet rounds its output up to a multiple of 4 bytes
::    (n=2 gives 4), unlike the Hoon it jets, so truncate ourselves
::
++  h3
  |=  [n=@ud msg=octs]
  ^-  @
  (end [3 n] (blake3:blake:crypto n msg))
::  +xc: XChaCha20 with a 24-byte nonce, counter 0
::
++  xc
  |=  [key=@ nonce=@ msg=octs]
  ^-  octs
  =/  x  (xchacha:chacha:crypto 20 key nonce)
  (chacha:crypto 20 key.x nonce.x 0 msg)
::
::  +|  siv: deterministic authenticated encryption
::
++  siv-keys  |=(k=@ [km=(kdf "siv mac" [32 k]) ke=(kdf "siv enc" [32 k])])
::
++  siv-tag
  |=  [km=@ ad=octs m=octs]
  ^-  @
  (mac km (cat-octs ~[(le64 p.ad) ad m]))
::
++  seal-siv
  |=  [k=@ ad=octs m=octs]
  ^-  octs
  =/  [km=@ ke=@]  (siv-keys k)
  =/  t  (siv-tag km ad m)
  (cat-octs ~[[32 t] (xc ke (end [3 24] t) m)])
::
++  open-siv
  |=  [k=@ ad=octs box=octs]
  ^-  (unit octs)
  ?.  (gte p.box 32)  ~
  =/  t  (end [3 32] q.box)
  =/  [km=@ ke=@]  (siv-keys k)
  =/  m  (xc ke (end [3 24] t) [(sub p.box 32) (rsh [3 32] q.box)])
  ?.  =(t (siv-tag km ad m))  ~
  `m
::
::  +|  keys
::
++  vol-keys  |=(vk=@ [name=(kdf "names" [32 vk]) wrap=(kdf "file keys" [32 vk])])
++  file-keys  |=(fk=@ [enc=(kdf "block enc" [32 fk]) mac=(kdf "block mac" [32 fk])])
++  recovery-kek  |=(rk=@ (kdf "recovery" [32 rk]))
++  ship-kek  |=(ring=@ (kdf "ship key" [(met 3 ring) ring]))
::
::  +|  files
::
++  nblocks
  |=  [lb=@ud len=@ud]
  ^-  @ud
  ?:  =(0 len)  1
  (div (add len (dec (bex lb))) (bex lb))
::
++  stored-size
  |=  [lb=@ud len=@ud]
  ^-  @ud
  (add head-len (add len (mul tag-len (nblocks lb len))))
::  +plain-size: plaintext size of a stored file, if the size is valid
::
++  plain-size
  |=  [lb=@ud stored=@ud]
  ^-  (unit @ud)
  ?.  (gte stored (add head-len tag-len))  ~
  =/  body  (sub stored head-len)
  =/  step  (add (bex lb) tag-len)
  =/  rem  (mod body step)
  =/  len
    ?:  =(0 rem)  (mul (div body step) (bex lb))
    ?:  (lth rem tag-len)  0
    (add (mul (div body step) (bex lb)) (sub rem tag-len))
  ?.  =(stored (stored-size lb len))  ~
  `len
::  +block-at: where block i starts in the stored file
::
++  block-at
  |=  [lb=@ud i=@ud]
  ^-  @ud
  (add head-len (mul i (add (bex lb) tag-len)))
::
++  good-lb  |=(lb=@ud &((gte lb 6) (lte lb 24)))
::
::  +seal-head: .gz means the plaintext is a gzip stream of the real
::  file (in-ship files stored gzipped), for readers to gunzip
::
++  seal-head
  |=  [wrap=@ lb=@ud gz=? nonce=@ fk=@]
  ^-  octs
  ?>  (good-lb lb)
  =/  pre=octs
    (cat-octs ~[[4 'SVNF'] [1 1] [1 lb] [1 ?:(gz 1 0)] [1 0] [16 nonce]])
  (cat-octs ~[pre (seal-siv wrap pre [32 fk])])
::
++  open-head
  |=  [wrap=@ box=octs]
  ^-  (unit [lb=@ud gz=? nonce=@ fk=@])
  ?.  (gte p.box head-len)  ~
  =/  pre=octs  [24 (end [3 24] q.box)]
  ?.  =('SVNF' (end [3 4] q.pre))  ~
  ?.  =(1 (cut 3 [4 1] q.pre))  ~
  =/  lb  (cut 3 [5 1] q.pre)
  ?.  (good-lb lb)  ~
  =/  flags  (cut 3 [6 1] q.pre)
  ?.  &((lte flags 1) =(0 (cut 3 [7 1] q.pre)))  ~
  =/  fk  (open-siv wrap pre [64 (cut 3 [24 64] q.box)])
  ?~  fk  ~
  ?.  =(32 p.u.fk)  ~
  `[lb =(1 flags) (cut 3 [8 16] q.pre) q.u.fk]
::
++  block-nonce  |=([nonce=@ i=@ud] `@`(can 3 ~[[16 nonce] (le64 i)]))
::
++  block-tag
  |=  [km=@ i=@ud last=? ct=octs]
  ^-  @
  (mac km (cat-octs ~[(le64 i) [1 ?:(last 1 0)] ct]))
::  +seal-block: encrypt block i (fk-keys from +file-keys)
::
++  seal-block
  |=  [ks=[enc=@ mac=@] nonce=@ i=@ud last=? pt=octs]
  ^-  octs
  =/  ct  (xc enc.ks (block-nonce nonce i) pt)
  (cat-octs ~[ct [tag-len (block-tag mac.ks i last ct)]])
::
++  open-block
  |=  [ks=[enc=@ mac=@] nonce=@ i=@ud last=? box=octs]
  ^-  (unit octs)
  ?.  (gte p.box tag-len)  ~
  =/  ct=octs  [(sub p.box tag-len) (end [3 (sub p.box tag-len)] q.box)]
  ?.  =((rsh [3 p.ct] q.box) (block-tag mac.ks i last ct))  ~
  `(xc enc.ks (block-nonce nonce i) ct)
::  +seal-blocks: encrypt consecutive blocks starting at block i.  All
::  but the last piece are 2^lb bytes; with .last the final piece ends
::  the file (an empty file is one empty last block).
::
++  seal-blocks
  |=  [ks=[enc=@ mac=@] nonce=@ lb=@ud i=@ud last=? pt=octs]
  ^-  octs
  =/  bs  (bex lb)
  =/  n  (div (add p.pt (dec bs)) bs)
  ?:  =(0 n)
    ?.  last  [0 0]
    (seal-block ks nonce i & [0 0])
  ?>  |(last =(0 (mod p.pt bs)))
  =/  ps=(list @)  (rip [3 bs] q.pt)
  =/  j  0
  =|  out=(list octs)
  |-  ^-  octs
  ?:  =(j n)  (cat-octs (flop out))
  =/  len  ?:(=(+(j) n) (sub p.pt (mul j bs)) bs)
  =/  blk  ?~(ps 0 i.ps)
  %=  $
    j    +(j)
    ps   ?~(ps ~ t.ps)
    out  [(seal-block ks nonce (add i j) &(last =(+(j) n)) [len blk]) out]
  ==
::  +open-blocks: decrypt consecutive stored blocks starting at block i,
::  in a file of n blocks; ~ if any is bad or the bytes don't fit
::
++  open-blocks
  |=  [ks=[enc=@ mac=@] nonce=@ lb=@ud i=@ud n=@ud box=octs]
  ^-  (unit octs)
  =/  step  (add (bex lb) tag-len)
  =|  out=(list octs)
  =/  at  0
  |-  ^-  (unit octs)
  ?:  =(at p.box)  ?~(out ~ `(cat-octs (flop out)))
  ?.  (lth i n)  ~
  =/  last  =(+(i) n)
  =/  sz  ?:(last (sub p.box at) (min step (sub p.box at)))
  ?.  |(last =(sz step))  ~
  ?.  (gte sz tag-len)  ~
  =/  pt  (open-block ks nonce i last [sz (cut 3 [at sz] q.box)])
  ?~  pt  ~
  $(i +(i), at (add at sz), out [u.pt out])
::
::  +seal-file: a whole file in memory (small files and tests;
::  big ones go block by block)
::
++  seal-file
  |=  [wrap=@ lb=@ud nonce=@ fk=@ pt=octs]
  ^-  octs
  =/  ks  (file-keys fk)
  =/  bs  (bex lb)
  =/  n  (nblocks lb p.pt)
  %-  cat-octs
  :-  (seal-head wrap lb | nonce fk)
  %+  turn  (gulf 0 (dec n))
  |=  i=@ud
  =/  off  (mul i bs)
  =/  len  (min bs (sub p.pt off))
  (seal-block ks nonce i =(+(i) n) [len (cut 3 [off len] q.pt)])
::
++  open-file
  |=  [wrap=@ box=octs]
  ^-  (unit octs)
  =/  h  (open-head wrap box)
  ?~  h  ~
  =/  len  (plain-size lb.u.h p.box)
  ?~  len  ~
  =/  ks  (file-keys fk.u.h)
  =/  n  (nblocks lb.u.h u.len)
  =|  out=(list octs)
  =/  i  0
  |-  ^-  (unit octs)
  ?:  =(i n)  `(cat-octs (flop out))
  =/  at  (block-at lb.u.h i)
  =/  last  =(+(i) n)
  =/  sz  ?.(last (add (bex lb.u.h) tag-len) (sub p.box at))
  =/  pt  (open-block ks nonce.u.h i last [sz (cut 3 [at sz] q.box)])
  ?~  pt  ~
  $(i +(i), out [u.pt out])
::
::  +|  names
::
++  b32-alpha  'abcdefghijklmnopqrstuvwxyz234567'
::  +en-b32: rfc 4648 base32, lowercase, no padding
::
++  en-b32
  |=  o=octs
  ^-  @t
  ?:  =(0 p.o)  ''
  =/  bits  (mul 8 p.o)
  =/  n  (div (add bits 4) 5)
  =/  v  (lsh [0 (sub (mul 5 n) bits)] (rev 3 p.o q.o))
  %-  crip
  %+  turn  (gulf 1 n)
  |=  j=@ud
  ^-  @tD
  (cut 3 [(cut 0 [(mul 5 (sub n j)) 5] v) 1] b32-alpha)
::
++  de-b32
  |=  t=@t
  ^-  (unit octs)
  =/  cs  (trip t)
  =/  n  (lent cs)
  =/  len  (div (mul 5 n) 8)
  =/  pad  (sub (mul 5 n) (mul 8 len))
  ?:  (gte pad 5)  ~
  =/  al  (trip b32-alpha)
  =|  acc=@
  |-  ^-  (unit octs)
  ?^  cs
    =/  d  (find ~[i.cs] al)
    ?~  d  ~
    $(cs t.cs, acc (add (lsh [0 5] acc) u.d))
  ?.  =(0 (end [0 pad] acc))  ~
  `[len (rev 3 len (rsh [0 pad] acc))]
::  +seal-name: a path component as stored on disk (before +disk-name)
::
++  seal-name
  |=  [kn=@ diriv=@ name=@t]
  ^-  @t
  (en-b32 (seal-siv kn [16 diriv] [(met 3 name) name]))
::
++  open-name
  |=  [kn=@ diriv=@ enc=@t]
  ^-  (unit @t)
  =/  o  (de-b32 enc)
  ?~  o  ~
  =/  m  (open-siv kn [16 diriv] u.o)
  ?~  m  ~
  ::  a name with trailing NULs isn't something we'd have sealed
  ?.  =(p.u.m (met 3 q.u.m))  ~
  `q.u.m
::  +disk-name: short names as they are; long ones become
::  sl-<hash>, with the full encoded name in sl-<hash>.name
::
++  disk-name
  |=  enc=@t
  ^-  (each @t [disk=@t full=@t])
  ?:  (lte (met 3 enc) long-at)  [%& enc]
  [%| (cat 3 'sl-' (en-b32 [20 (h3 20 [(met 3 enc) enc])])) enc]
::
::  +|  vault
::
++  vault-pre
  |=  vid=@
  ^-  octs
  (cat-octs ~[[4 'SVNV'] [1 1] [3 0] [16 vid]])
::  +seal-vault: slots are [kind life kek]; kind 1 = recovery key
::  (life 0), kind 2 = ship key
::
++  seal-vault
  |=  [vid=@ vk=@ slots=(list [kind=@ud life=@ud kek=@])]
  ^-  octs
  ?>  (lth (lent slots) 256)
  =/  pre  (vault-pre vid)
  %-  cat-octs
  :+  pre  [1 (lent slots)]
  %+  turn  slots
  |=  [kind=@ud life=@ud kek=@]
  =/  sp=octs  (cat-octs ~[[1 kind] (le32 life)])
  (cat-octs ~[sp (seal-siv kek (cat-octs ~[pre sp]) [32 vk])])
::  +vault-slots: [vault-id [kind life] ...], if well-formed
::
++  vault-slots
  |=  box=octs
  ^-  (unit [vid=@ slots=(list [kind=@ud life=@ud])])
  ?.  (gte p.box 25)  ~
  ?.  =('SVNV' (end [3 4] q.box))  ~
  ?.  =(1 (cut 3 [4 1] q.box))  ~
  =/  n  (cut 3 [24 1] q.box)
  ?.  =(p.box (add 25 (mul n slot-len)))  ~
  :+  ~  (cut 3 [8 16] q.box)
  %+  turn  (gulf 1 n)
  |=  j=@ud
  =/  at  (add 25 (mul (dec j) slot-len))
  [(cut 3 [at 1] q.box) (cut 3 [+(at) 4] q.box)]
::  +open-vault: VK from the first slot of this kind that kek opens
::
++  open-vault
  |=  [kind=@ud kek=@ box=octs]
  ^-  (unit @)
  ?~  vs=(vault-slots box)  ~
  =/  pre  (vault-pre vid.u.vs)
  =/  i  0
  |-  ^-  (unit @)
  ?:  =(i (lent slots.u.vs))  ~
  =/  at  (add 25 (mul i slot-len))
  ?.  =(kind (cut 3 [at 1] q.box))  $(i +(i))
  =/  sp=octs  [5 (cut 3 [at 5] q.box)]
  =/  vk  (open-siv kek (cat-octs ~[pre sp]) [64 (cut 3 [(add at 5) 64] q.box)])
  ?~  vk  $(i +(i))
  ?.  =(32 p.u.vk)  $(i +(i))
  `q.u.vk
::  +vault-put: the vault with every slot of this kind replaced by one
::  for [life kek]; other slots are kept byte for byte (we can't reseal
::  the recovery slot without the recovery key)
::
++  vault-put
  |=  [box=octs vk=@ kind=@ud life=@ud kek=@]
  ^-  (unit octs)
  ?~  vs=(vault-slots box)  ~
  =/  pre  (vault-pre vid.u.vs)
  =/  keep=(list octs)
    ?~  slots.u.vs  ~
    %+  murn  (gulf 0 (dec (lent slots.u.vs)))
    |=  i=@ud
    =/  at  (add 25 (mul i slot-len))
    ?:  =(kind (cut 3 [at 1] q.box))  ~
    `[slot-len (cut 3 [at slot-len] q.box)]
  ?.  (lth (lent keep) 255)  ~
  =/  sp=octs  (cat-octs ~[[1 kind] (le32 life)])
  =/  new  (cat-octs ~[sp (seal-siv kek (cat-octs ~[pre sp]) [32 vk])])
  `(cat-octs :(weld ~[pre [1 +((lent keep))]] keep ~[new]))
::
::  +|  recovery key
::
::  +en-recovery: RK and two check bytes, uppercase base32 in groups
::  of five, e.g. ABCDE-FGHIJ-...
::
++  en-recovery
  |=  rk=@
  ^-  @t
  =/  t  (cuss (trip (en-b32 [34 (can 3 ~[[32 rk] [2 (h3 2 [32 rk])]])])))
  %-  crip
  |-  ^-  tape
  ?:  (lte (lent t) 5)  t
  (weld (scag 5 t) ['-' $(t (slag 5 t))])
::  +de-recovery: case, spaces and dashes don't matter
::
++  de-recovery
  |=  txt=@t
  ^-  (unit @)
  =/  cs
    %-  cass
    (skip (trip txt) |=(c=@tD |(=('-' c) =(' ' c) =('\0a' c) =('\09' c) =('\0d' c))))
  =/  o  (de-b32 (crip cs))
  ?~  o  ~
  ?.  =(34 p.u.o)  ~
  =/  rk  (end [3 32] q.u.o)
  ?.  =((rsh [3 32] q.u.o) (h3 2 [32 rk]))  ~
  `rk
--
