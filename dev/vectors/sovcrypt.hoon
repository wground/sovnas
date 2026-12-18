::  dev/vectors/sovcrypt.hoon: the shared crypto vectors, and the Hoon
::  self-tests for lib/sovcrypt.
::
::    dev/test-crypto.sh copies this to /tests/sovcrypt/hoon on the
::    scratch desk %sovdev and builds it.  It produces
::    [digests=(list [@t @t]) failed=(list @t)], where each digest is the
::    first 16 bytes of BLAKE3 of the vector, in hex.  The inputs must
::    match ui/scripts/crypto-check.ts exactly.
::
/+  *sovcrypt
=/  seq
  |=  [n=@ud s=@ud]
  ^-  @
  ?:  =(0 n)  0
  (rep 3 (turn (gulf 0 (dec n)) |=(i=@ (end 3 (add i s)))))
=/  hex
  |=  [n=@ud a=@]
  ^-  @t
  (crip (zing (turn (gulf 0 (dec n)) |=(i=@ ((x-co:co 2) (cut 3 [i 1] a))))))
=/  dig  |=(o=octs `@t`(hex 16 (h3 16 o)))
=/  dit  |=(t=@t (dig [(met 3 t) t]))
=/  flip  |=([o=octs i=@ud] `octs`[p.o (mix q.o (lsh [3 i] 1))])
::
=/  vk  (seq 32 4)
=/  fk  (seq 32 5)
=/  nonce  (seq 16 6)
=/  diriv  (seq 16 8)
=/  vid  (seq 16 9)
=/  rk  (seq 32 10)
=/  ring  (seq 65 11)
=/  k  (seq 32 2)
=/  ad=octs  [16 (seq 16 3)]
=/  ks  (vol-keys vk)
=/  file  |=([lb=@ud n=@ud] (seal-file wrap.ks lb nonce fk [n (seq n 7)]))
=/  long  (crip (weld (reap 120 `@tD`'a') ".txt"))
=/  utf8  'ü日本語 🎉.txt'
=/  lname  (disk-name (seal-name name.ks diriv long))
=/  vault
  %^  seal-vault  vid  vk
  ~[[1 0 (recovery-kek rk)] [2 3 (ship-kek ring)]]
::
=/  digests=(list [@t @t])
  :~  ['kdf-names' (dig [32 name.ks])]
      ['kdf-wrap' (dig [32 wrap.ks])]
      ['siv-1' (dig (seal-siv k ad [13 'hello, sovnas']))]
      ['siv-empty' (dig (seal-siv k [0 0] [0 0]))]
      ['siv-long' (dig (seal-siv k ad [300 (seq 300 1)]))]
      ['head' (dig (seal-head wrap.ks 16 | nonce fk))]
      ['head-gz' (dig (seal-head wrap.ks 16 & nonce fk))]
      ['file-0' (dig (file 6 0))]
      ['file-1' (dig (file 6 1))]
      ['file-63' (dig (file 6 63))]
      ['file-64' (dig (file 6 64))]
      ['file-65' (dig (file 6 65))]
      ['file-200' (dig (file 6 200))]
      ['file-big' (dig (file 16 70.000))]
      ['name-1' (dit (seal-name name.ks diriv 'Quarterly Report.pdf'))]
      ['name-utf8' (dit (seal-name name.ks diriv utf8))]
      ['name-long-disk' (dit ?:(?=(%& -.lname) 'short!' disk.p.lname))]
      ['name-long-full' (dit ?:(?=(%& -.lname) 'short!' full.p.lname))]
      ['vault' (dig vault)]
      ['recovery-text' (dit (en-recovery rk))]
    ::
      :-  'plain-size'
      %-  dit  %-  crip  %-  zing
      %+  join  ","
      %+  turn  `(list @ud)`~[120 65.656 65.689 119 65.657 65.688]
      |=(s=@ud ?~(r=(plain-size 16 s) "x" (a-co:co u.r)))
  ==
::
=/  m=octs  [13 'hello, sovnas']
=/  box  (seal-siv k ad m)
=/  f  (file 6 200)                                ::  3 x 96 bytes + 40
=/  rt  (en-recovery rk)
=/  self=(list [@t ?])
  :~  ['siv roundtrip' =((open-siv k ad box) `m)]
      ['siv tampered tag' =(~ (open-siv k ad (flip box 0)))]
      ['siv tampered body' =(~ (open-siv k ad (flip box (dec p.box))))]
      ['siv wrong ad' =(~ (open-siv k [16 (seq 16 4)] box))]
      ['siv short' =(~ (open-siv k ad [31 (end [3 31] q.box)]))]
      :-  'file roundtrips'
      %+  levy  `(list @ud)`~[0 1 63 64 65 200]
      |=(n=@ud =((open-file wrap.ks (file 6 n)) `[n (seq n 7)]))
      ['file big roundtrip' =((open-file wrap.ks (file 16 70.000)) `[70.000 (seq 70.000 7)])]
      ['file truncated' =(~ (open-file wrap.ks [376 (end [3 376] q.f)]))]
      :-  'file swapped blocks'
      =/  sw
        %-  cat-octs
        :~  [88 (end [3 88] q.f)]  [96 (cut 3 [184 96] q.f)]
            [96 (cut 3 [88 96] q.f)]  [136 (rsh [3 280] q.f)]
        ==
      =(~ (open-file wrap.ks sw))
      ['file flipped byte' =(~ (open-file wrap.ks (flip f 150)))]
      ['file appended' =(~ (open-file wrap.ks [(add p.f 32) q.f]))]
      ['file wrong key' =(~ (open-file wrap:(vol-keys (seq 32 5)) f))]
      ['file bad header' =(~ (open-file wrap.ks (flip f 5)))]
      ['file unknown flag' =(~ (open-file wrap.ks (flip f 6)))]
      :-  'head gz flag'
      =/  h  (open-head wrap.ks (seal-head wrap.ks 16 & nonce fk))
      &(?=(^ h) gz.u.h =(fk fk.u.h) =(16 lb.u.h))
      :-  'blocks match seal-file'
      =/  fks  (file-keys fk)
      %+  levy  `(list @ud)`~[0 1 64 65 200 256]
      |=  n=@ud
      =/  pt=octs  [n (seq n 7)]
      =/  cut  (mul 64 (div n 128))                ::  split on a block edge
      =/  a  (seal-blocks fks nonce 6 0 | [cut (end [3 cut] q.pt)])
      =/  b  (seal-blocks fks nonce 6 (div cut 64) & [(sub n cut) (rsh [3 cut] q.pt)])
      =((cat-octs ~[(seal-head wrap.ks 6 | nonce fk) a b]) (file 6 n))
      :-  'open-blocks'
      =/  fks  (file-keys fk)
      =/  body=octs  [(sub p.f 88) (rsh [3 88] q.f)]    ::  200 bytes: 4 blocks
      ?&  =((open-blocks fks nonce 6 0 4 body) `[200 (seq 200 7)])
          =((open-blocks fks nonce 6 1 4 [(sub p.body 96) (rsh [3 96] q.body)]) `[136 (rsh [3 64] (seq 200 7))])
          =(~ (open-blocks fks nonce 6 0 5 body))      ::  wrong block count
          =(~ (open-blocks fks nonce 6 1 4 body))      ::  wrong start
          =(~ (open-blocks fks nonce 6 0 4 [95 q.body]))
      ==
      :-  'vault-put'
      =/  v2  (vault-put vault vk 2 4 (ship-kek (seq 65 12)))
      ?&  ?=(^ v2)
          =((vault-slots u.v2) `[vid ~[[1 0] [2 4]]])
          =((open-vault 1 (recovery-kek rk) u.v2) `vk)
          =((open-vault 2 (ship-kek (seq 65 12)) u.v2) `vk)
          =(~ (open-vault 2 (ship-kek ring) u.v2))
      ==
      :-  'name roundtrips'
      %+  levy  `(list @t)`~['Quarterly Report.pdf' utf8 long 'x']
      |=(n=@t =((open-name name.ks diriv (seal-name name.ks diriv n)) `n))
      ['name wrong dir' =(~ (open-name name.ks (seq 16 9) (seal-name name.ks diriv 'a')))]
      ['name not base32' =(~ (open-name name.ks diriv 'Hello.txt'))]
      ['vault recovery slot' =((open-vault 1 (recovery-kek rk) vault) `vk)]
      ['vault ship slot' =((open-vault 2 (ship-kek ring) vault) `vk)]
      ['vault wrong kind' =(~ (open-vault 1 (ship-kek ring) vault))]
      ['vault wrong key' =(~ (open-vault 1 (recovery-kek (seq 32 11)) vault))]
      ['vault slots' =((vault-slots vault) `[vid ~[[1 0] [2 3]]])]
      ['recovery roundtrip' =((de-recovery rt) `rk)]
      :-  'recovery loose input'
      =/  loose  (crip (weld " " (weld (cass (turn (trip rt) |=(c=@tD ?:(=('-' c) ' ' c)))) "\0a")))
      =((de-recovery loose) `rk)
      :-  'recovery typo caught'
      =/  t  (trip rt)
      ?>  ?=(^ t)
      =(~ (de-recovery (crip [?:(=('A' i.t) 'B' 'A') t.t])))
      :-  'base32 roundtrip'
      %+  levy  (gulf 0 40)
      |=(n=@ud =((de-b32 (en-b32 [n (seq n n)])) `[n (seq n n)]))
      ['base32 bad length' =(~ (de-b32 'abc'))]
      :-  'sizes roundtrip'
      %+  levy  (gulf 0 300)
      |=(n=@ud =((plain-size 6 (stored-size 6 n)) `n))
  ==
[digests (murn self |=([n=@t ok=?] ?:(ok ~ `n)))]
