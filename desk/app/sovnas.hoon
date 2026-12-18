::  app/sovnas: an urbit-native drive
::
::    Files live in one of two volumes: %ship, inside this ship's own
::    state, or %host, a directory on the host disk reached through the
::    sovnasd daemon over %lick.  Every file on every volume has a
::    network address [ship vol path] and is served to other ships over
::    ames with the %sovnas-peer protocol.  The browser talks to this
::    agent over plain HTTP under /apps/sovnas.
::
/-  *sovnas
/+  default-agent, dbug, server, *sovnas, sc=sovcrypt
|%
+$  card  card:agent:gall
+$  perm  ?(%owner role)
+$  op    ?(%mkdir %rm %mv)
::  pre-1.0 state, kept only to carry host-disk shares forward
::
+$  old-share  [pof=@t who=(set @p) perm=?(%read %read-write)]
+$  state-1    [%1 * * * * * shares=(map @t old-share) * *]
::  the parts of state-2 that must survive any upgrade
::
+$  durable-2
  $:  %2
      files=tree
      blobs=(map @uvH blob)
      used=@ud
      trash=(map @uv trashed)
      =settings
      host=hostd
      shares=(map loc share)
      links=(map @t loc)
      offers=(map ship (list offer))
      peers=(map ship ?)
      *  *  *  *  *
      nonce=@ud
  ==
+$  durable-3
  $:  %3
      files=tree
      blobs=(map @uvH blob)
      used=@ud
      trash=(map @uv trashed)
      =settings
      host=hostd
      shares=(map loc share)
      links=(map @t loc)
      offers=(map ship (list offer))
      peers=(map ship ?)
      *  *  *  *  *
      nonce=@ud
      =prefs
      *
  ==
+$  durable-4
  $:  %4
      files=tree
      blobs=(map @uvH blob)
      used=@ud
      trash=(map @uv trashed)
      =settings
      host=hostd
      shares=(map loc share)
      links=(map @t loc)
      offers=(map ship (list offer))
      peers=(map ship ?)
      *  *  *  *  *
      nonce=@ud
      =prefs
      *
      v=[on=? vk=@ vid=@ box=octs ivs=(map pax @) root=@t *]
  ==
::
++  version  '1.2.0'
++  chunk    ^~((bex 22))                         ::  4MiB per message
++  window   3                                    ::  chunks in flight
++  base     `path`/apps/sovnas
--
::
%-  agent:dbug
=|  state-4
=*  state  -
^-  agent:gall
=<
  |_  =bowl:gall
  +*  this  .
      def   ~(. (default-agent this %.n) bowl)
      cor   ~(. +> [bowl ~])
  ++  on-init
    ^-  (quip card _this)
    =^  cards  state  abet:init:cor
    [cards this]
  ::
  ++  on-save  !>(state)
  ++  on-load
    |=  old=vase
    ^-  (quip card _this)
    =^  cards  state  abet:(load:cor old)
    [cards this]
  ::
  ++  on-poke
    |=  [=mark =vase]
    ^-  (quip card _this)
    =^  cards  state  abet:(poke:cor mark vase)
    [cards this]
  ::
  ++  on-watch
    |=  =path
    ^-  (quip card _this)
    =^  cards  state  abet:(watch:cor path)
    [cards this]
  ::
  ++  on-leave
    |=  =path
    ^-  (quip card _this)
    =^  cards  state  abet:(leave:cor path)
    [cards this]
  ::
  ++  on-agent
    |=  [=wire =sign:agent:gall]
    ^-  (quip card _this)
    =^  cards  state  abet:(agent:cor wire sign)
    [cards this]
  ::
  ++  on-arvo
    |=  [=wire =sign-arvo]
    ^-  (quip card _this)
    =^  cards  state  abet:(arvo:cor wire sign-arvo)
    [cards this]
  ::
  ++  on-peek  peek:cor
  ++  on-fail  on-fail:def
  --
::
|_  [=bowl:gall cards=(list card)]
++  abet  [(flop cards) state]
++  cor   .
++  emit  |=(=card cor(cards [card cards]))
++  emil  |=(caz=(list card) cor(cards (welp (flop caz) cards)))
::
::  +|  lifecycle
::
++  init
  ^+  cor
  =.  settings  [(bex 28) (bex 26) &]
  =.  prefs  [%ship (bex 26)]
  =.  host  [| '' 0 0 '' 0 (new-token %daemon)]
  ::  (a bunt would say encrypted: loobeans bunt to &)
  =.  vault  [| 0 0 [0 0] ~ '' '' ~ ~ ~]
  ::  a daemon may already be attached to the port (a reinstall, or an
  ::  upgrade from 0.x); re-spinning won't tell us, so say hello now
  (emil connect spin hello flush-cache)
::
++  connect  ^-  card  [%pass /eyre/connect %arvo %e %connect [~ base] dap.bowl]
::  +flush-cache: drop eyre's cached responses under our url
::
::    0.x's %sovnas-fileserver put every page it served (index.html,
::    404s, anything) into eyre's cache with %set-response.  eyre
::    answers a cached GET before routing to the bound agent, and
::    nothing cleared those entries when the fileserver was retired,
::    so they shadowed this ui (/apps/sovnas kept serving 0.x).  this
::    agent never caches, so anything under +base is stale.
::
++  flush-cache
  ^-  (list card)
  =/  ca=(map @t [@ud (unit cache-entry:eyre)])
    %-  fall  :_  ~
    %-  mole  |.
    .^  (map @t [@ud (unit cache-entry:eyre)])
        %e  /(scot %p our.bowl)/cache/(scot %da now.bowl)/$
    ==
  =/  pre  (spat base)
  =/  len  (met 3 pre)
  %+  murn  ~(tap by ca)
  |=  [url=@t * val=(unit cache-entry:eyre)]
  ^-  (unit card)
  ?~  val  ~
  ?.  =(pre (end [3 len] url))  ~
  ::  /apps/sovnas, /apps/sovnas/..., /apps/sovnas?..., not /apps/sovnasx
  =/  nex  (cut 3 [len 1] url)
  ?.  |(=(0 nex) =('/' nex) =('?' nex))  ~
  `[%pass /eyre/cache %arvo %e %set-response url ~]
::
++  spin    ^-  card  [%pass /lick %arvo %l %spin /sovnas]
++  hello
  ^-  card
  [%pass /lick %arvo %l %spit /sovnas %sovnas [%hello (scot %p our.bowl) token.host version]]
::
++  load
  |=  old=vase
  ^+  cor
  =/  ver  -.q.old
  ?:  |(=(%2 ver) =(%3 ver) =(%4 ver))
    ::  clam the noun rather than trusting the old type; if the shape
    ::  of in-flight bookkeeping changed, keep only durable state
    =.  state
      ?:  =(%4 ver)
        =/  full  (mole |.(;;(state-4 q.old)))
        ?^  full  u.full
        =/  o  ;;(durable-4 q.old)
        %*  .  *state-4
          files  files.o  blobs  blobs.o  used  used.o  trash  trash.o
          settings  settings.o  host  host.o  shares  shares.o
          links  links.o  offers  offers.o  peers  peers.o
          nonce  nonce.o  prefs  prefs.o
          vault  [on.v.o vk.v.o vid.v.o box.v.o ivs.v.o root.v.o '' ~ ~ ~]
        ==
      ::  3 -> 4 adds the encrypted host disk
      =/  o=state-3
      ?:  =(%3 ver)
        =/  full  (mole |.(;;(state-3 q.old)))
        ?^  full  u.full
        =/  o  ;;(durable-3 q.old)
        %*  .  *state-3
          files  files.o  blobs  blobs.o  used  used.o  trash  trash.o
          settings  settings.o  host  host.o  shares  shares.o
          links  links.o  offers  offers.o  peers  peers.o
          nonce  nonce.o  prefs  prefs.o
        ==
      ::  2 -> 3 adds upload preferences and moves between volumes
      =/  full  (mole |.(;;(state-2 q.old)))
      ?^  full
        =*  o  u.full
        :*  %3  files.o  blobs.o  used.o  trash.o  settings.o  host.o
            shares.o  links.o  offers.o  peers.o  ups.o  waits.o
            serves.o  dpends.o  acks.o  nonce.o  [%ship (bex 26)]  ~
        ==
      =/  o  ;;(durable-2 q.old)
      %*  .  *state-3
        files  files.o  blobs  blobs.o  used  used.o  trash  trash.o
        settings  settings.o  host  host.o  shares  shares.o
        links  links.o  offers  offers.o  peers  peers.o
        nonce  nonce.o  prefs  [%ship (bex 26)]
      ==
      :*  %4  files.o  blobs.o  used.o  trash.o  settings.o  host.o
          shares.o  links.o  offers.o  peers.o  ups.o  waits.o
          serves.o  dpends.o  acks.o  nonce.o  prefs.o  jobs.o
          [| 0 0 [0 0] ~ '' '' ~ ~ ~]
      ==
    ::  re-probe the daemon; it answers %info if it's still attached
    =.  live.host  |
    (emil connect hello flush-cache)
  ::  migrating from 0.x: start fresh, keep host-disk shares
  ::
  =.  cor  init
  ?.  =(%1 ver)  cor
  =/  o  ;;(state-1 q.old)
  =.  shares
    %-  malt
    %+  turn  ~(tap by shares.o)
    |=  [* s=old-share]
    ^-  [loc share]
    :-  [%host (cord-to-pax pof.s)]
    :+  &
      %-  malt
      %+  turn  ~(tap in who.s)
      |=(w=@p [w ?:(=(%read-write perm.s) %editor %viewer)])
    ~
  ::  tell everyone we share with, so their new agents list it
  =/  ws=(list ship)
    %~  tap  in
    %-  ~(gas in *(set ship))
    (zing (turn ~(val by shares) |=(s=share ~(tap in ~(key by who.s)))))
  |-
  ?~  ws  cor
  $(ws t.ws, cor (send i.ws [%offers (offers-for i.ws)] ~))
::
++  peek
  |=  =path
  ^-  (unit (unit cage))
  ?+  path  [~ ~]
    [%x %state ~]  ``json+!>(state-json)
  ==
::
::  +|  dispatch
::
++  poke
  |=  [=mark =vase]
  ^+  cor
  ?+    mark  ~|(bad-mark+mark !!)
      %handle-http-request
    =+  !<([rid=@ta req=inbound-request:eyre] vase)
    (handle-http rid req)
  ::
      %sovnas-peer
    (on-peer src.bowl !<(peer vase))
  ==
::
++  watch
  |=  =path
  ^+  cor
  ?+    path  ~|(bad-watch+path !!)
      [%http-response @ ~]  cor
      [%updates ~]
    ?>  =(our src):bowl
    (emit %give %fact ~ %json !>(state-update))
  ==
::
++  leave
  |=  =path
  ^+  cor
  ?.  ?=([%http-response @ ~] path)  cor
  =*  rid  i.t.path
  ::  the browser went away; stop anything streaming to it
  ::
  =/  ws  ~(tap by waits)
  =.  cor
    |-
    ?~  ws  cor
    =/  [id=@uv who=ship w=wait]  i.ws
    ?.  &(?=(%dl -.w) =(rid rid.w))  $(ws t.ws)
    =.  waits  (~(del by waits) id)
    $(ws t.ws, cor (send who [%halt id] ~))
  =/  ss  ~(tap by serves)
  |-
  ?~  ss  cor
  ?.  &(?=(%http -.to.q.i.ss) =(rid rid.to.q.i.ss))  $(ss t.ss)
  $(ss t.ss, serves (~(del by serves) p.i.ss))
::
++  agent
  |=  [=wire =sign:agent:gall]
  ^+  cor
  ?+    wire  cor
      [%peer @ ~]
    ?.  ?=(%poke-ack -.sign)  cor
    (on-ack (slav %p i.t.wire) p.sign)
  ==
::
++  arvo
  |=  [=wire sign=sign-arvo]
  ^+  cor
  ?+    wire  cor
      [%eyre %connect ~]  cor
  ::
      [%lick ~]
    ?.  ?=([%lick %soak *] sign)  cor
    =/  gift  +.sign
    (on-lick mark.gift noun.gift)
  ::
      [%timeout @ @ ~]
    (on-timeout (slav %uv i.t.wire) i.t.t.wire)
  ==
::
::  +|  updates for our own browser
::
++  state-update
  ^-  json
  (pairs:enjs:format ~[type+s+'state' state+state-json])
::
++  give-state
  ^+  cor
  (emit %give %fact ~[/updates] %json !>(state-update))
::
++  give-changed
  |=  [who=ship l=loc]
  ^+  cor
  %-  emit
  :^  %give  %fact  ~[/updates]
  :-  %json
  !>  %-  pairs:enjs:format
      :~  type+s+'changed'
          ship+s+(scot %p who)
          vol+s+vol.l
          path+s+(pax-to-cord pax.l)
      ==
::
++  state-json
  ^-  json
  =/  pub=(unit @p)  publisher
  =,  enjs:format
  %-  pairs
  :~  our+s+(scot %p our.bowl)
      version+s+version
      desk+s+q.byk.bowl
      publisher+?~(pub ~ s+(scot %p u.pub))
      used+(numb used)
      blobs+(numb ~(wyt by blobs))
    ::
      :-  'settings'
      %-  pairs
      :~  quota+(numb quota.settings)
          'maxFile'^(numb max-file.settings)
          compress+b+compress.settings
          default+s+default.prefs
          big+(numb big.prefs)
      ==
    ::
      jobs+a+(turn (sort ~(tap by jobs) |=([a=[@ j=job] b=[@ k=job]] (gth when.j.a when.k.b))) job-json)
    ::
      :-  'host'
      %-  pairs
      :~  live+b+live.host
          root+s+root.host
          free+(numb free.host)
          total+(numb total.host)
          ver+s+ver.host
          ::  an encrypted disk is only reached through the ship
          port+(numb ?:(on.vault 0 port.host))
          token+s+token.host
      ==
    ::
      vault+vault-json
    ::
      shares+a+(turn ~(tap by shares) share-json)
    ::
      :-  'offers'
      :-  %a
      %-  zing
      %+  turn  ~(tap by offers)
      |=  [h=@p os=(list offer)]
      (turn os |=(o=offer (offer-json h o)))
    ::
      :-  'peers'
      :-  %o
      %-  malt
      %+  turn  ~(tap by peers)
      |=([p=@p k=?] [(scot %p p) b+k])
    ::
      :-  'trash'
      :-  %a
      %+  turn  ~(tap by trash)
      |=  [id=@uv t=trashed]
      %-  pairs
      :~  id+s+(scot %uv id)
          vol+s+vol.loc.t
          path+s+(pax-to-cord pax.loc.t)
          name+s+(last-name pax.loc.t)
          dir+b+?=([~ %dir *] fil.tree.t)
          when+(unix-ms when.t)
      ==
  ==
::  +publisher: the ship this desk is distributed from, per desk.ship
::
++  publisher
  ^-  (unit ship)
  =/  pax=path  /(scot %p our.bowl)/[q.byk.bowl]/(scot %da now.bowl)/desk/ship
  ?.  .^(? %cu pax)  ~
  `.^(@p %cx pax)
::
::  +|  http
::
++  handle-http
  |=  [rid=@ta req=inbound-request:eyre]
  ^+  cor
  =*  r  request.req
  =/  [segs=(list @t) args=(map @t @t)]  (parse-url url.r)
  ?.  =(base (scag 2 segs))  (respond-text rid 404 'not found')
  =/  rest  (slag 2 segs)
  ?+    rest  (static rid req rest)
      [%api *]
    ::  only the owner's session may use the api
    ?.  authenticated.req
      (respond-json rid 403 (ok-json | 'login required'))
    ?:  ?&  =(%'POST' method.r)
            ?=(~ (get-hed 'x-sovnas' header-list.r))
        ==
      (respond-json rid 403 (ok-json | 'missing x-sovnas header'))
    (api rid r t.rest args)
  ::
      [%pub @ ~]
    (pub rid r i.t.rest args)
  ::
      [%daemon %'sovnasd.py' ~]
    (daemon-script rid)
  ==
::
++  api
  |=  [rid=@ta r=request:http rest=(list @t) args=(map @t @t)]
  ^+  cor
  ?+  rest  (respond-json rid 404 (ok-json | 'no such endpoint'))
    [%state ~]   (respond-json rid 200 state-json)
    [%ls ~]      (api-ls rid args)
    [%file ~]    (api-file rid r args)
    [%upload ~]  (api-upload rid r args)
    [%op ~]      (api-op rid r)
    [%search ~]  (api-search rid args)
  ==
::
++  arg-loc
  |=  args=(map @t @t)
  ^-  (unit [who=ship =loc])
  =/  s  (~(get by args) 's')
  =/  who=(unit ship)  ?~(s `our.bowl (parse-ship u.s))
  ?~  who  ~
  =/  v  (parse-vol (~(gut by args) 'v' 'ship'))
  ?~  v  ~
  =/  p  (cord-to-pax (~(gut by args) 'p' '/'))
  ?.  (good-pax p)  ~
  `[u.who u.v p]
::
++  api-ls
  |=  [rid=@ta args=(map @t @t)]
  ^+  cor
  =/  t  (arg-loc args)
  ?~  t  (respond-json rid 400 (ok-json | 'bad location'))
  =*  l  loc.u.t
  ?.  =(our.bowl who.u.t)
    %^  ask  who.u.t  [%ls rid]
    |=(id=@uv `peer`[%ls id l])
  ?-    vol.l
      %ship
    =/  sub  (~(dip tr files) pax.l)
    ?~  sub  (respond-json rid 404 (ok-json | 'not found'))
    ?:  ?=([~ %file *] fil.u.sub)
      (respond-json rid 400 (ok-json | 'not a folder'))
    (respond-json rid 200 (listing-json %owner ~(ls tr u.sub)))
  ::
      %host
    ?.  live.host  (respond-json rid 503 (ok-json | 'host disk is offline'))
    (host-ls [%ls rid] pax.l)
  ==
::
++  listing-json
  |=  [p=perm ents=(list entry)]
  ^-  json
  %-  pairs:enjs:format
  :~  ok+b+&
      role+s+p
      entries+a+(turn ents entry-json)
  ==
::
++  api-file
  |=  [rid=@ta r=request:http args=(map @t @t)]
  ^+  cor
  =/  t  (arg-loc args)
  ?~  t  (respond-text rid 400 'bad location')
  =*  l  loc.u.t
  =/  dl  =('1' (~(gut by args) 'dl' ''))
  =/  rng  (get-hed 'range' header-list.r)
  =/  name  (last-name pax.l)
  ?:  =(our.bowl who.u.t)
    (serve-local rid l name dl rng)
  =/  [off=@ud lim=(unit @ud)]  (open-range rng)
  %^  ask  who.u.t  [%dl rid name dl ?=(^ rng) 0 0 |]
  |=(id=@uv `peer`[%read id l off (bind lim |=(e=@ud (sub e off)))])
::  +open-range: a range header before we know the file size
::
++  open-range
  |=  h=(unit @t)
  ^-  [@ud (unit @ud)]
  =/  r  (parse-range h (bex 64))
  ?~  r  [0 ~]
  ?:  (gte (add off.u.r len.u.r) (bex 64))  [off.u.r ~]
  [off.u.r `(add off.u.r len.u.r)]
::
++  serve-local
  |=  [rid=@ta l=loc name=@t dl=? rng=(unit @t)]
  ^+  cor
  ?-    vol.l
      %ship
    =/  n  (~(get tr files) pax.l)
    ?.  ?=([~ %file *] n)  (respond-text rid 404 'not found')
    =*  m  meta.u.n
    =/  b  (~(get by blobs) hash.m)
    ?~  b  (respond-text rid 500 'missing blob')
    =/  hed  (file-headers name mime.m dl enc.m)
    =/  r  ?:(?=(%gz enc.m) ~ (parse-range rng stored.m))
    ?~  r
      (give-http rid [200 hed] `dat.u.b)
    =/  piece=octs  [len.u.r (cut 3 [off.u.r len.u.r] q.dat.u.b)]
    %^  give-http  rid
      [206 (snoc hed ['content-range' (content-range off.u.r len.u.r stored.m)])]
    `piece
  ::
      %host
    ?.  live.host  (respond-text rid 503 'host disk is offline')
    =/  [off=@ud lim=(unit @ud)]  (open-range rng)
    =^  id  cor  new-id
    =/  s=serve  [[%http rid] l off lim 0 0 | name dl ?=(^ rng) ~]
    =.  serves  (~(put by serves) [our.bowl id] s)
    (pump [our.bowl id])
  ==
::
++  content-range
  |=  [off=@ud len=@ud size=@ud]
  ^-  @t
  %:  rap  3
    'bytes '  (crip (a-co:co off))  '-'
    (crip (a-co:co (dec (add off len))))  '/'
    (crip (a-co:co size))  ~
  ==
::
++  file-headers
  |=  [name=@t mime=@t dl=? =enc]
  ^-  header-list:http
  =/  mim  ?:(=('' mime) 'application/octet-stream' mime)
  =/  disp  ?:(|(dl (risky-mime mim)) 'attachment' 'inline')
  =/  hs=header-list:http
    :~  ['content-type' mim]
        ['content-disposition' (rap 3 disp '; filename*=UTF-8\'\'' (encode name) ~)]
        ['x-content-type-options' 'nosniff']
        ['cache-control' 'private, no-cache']
    ==
  ::  user content must never run script on our origin
  =?  hs  !=('application/pdf' mim)
    (snoc hs ['content-security-policy' 'sandbox'])
  ?-  enc
    %gz  (snoc hs ['content-encoding' 'gzip'])
    %id  (snoc hs ['accept-ranges' 'bytes'])
  ==
::
++  api-upload
  |=  [rid=@ta r=request:http args=(map @t @t)]
  ^+  cor
  =/  t  (arg-loc args)
  ?~  t  (respond-json rid 400 (ok-json | 'bad location'))
  =/  name  (~(gut by args) 'name' '')
  =/  id=(unit @uv)  (bind (num (~(gut by args) 'id' '')) |=(n=@ `@uv`n))
  =/  off   (num (~(gut by args) 'off' ''))
  =/  size  (num (~(gut by args) 'size' ''))
  ?.  &(?=(^ id) ?=(^ off) ?=(^ size))
    (respond-json rid 400 (ok-json | 'bad upload parameters'))
  =/  real  (fall (num (~(gut by args) 'real' '')) u.size)
  =/  mime  (~(gut by args) 'mime' '')
  =?  mime  =('' mime)  (guess-mime name)
  =/  =enc  ?:(=('gz' (~(gut by args) 'enc' '')) %gz %id)
  =/  data=octs  (fall body.r [0 0])
  ?:  =(our.bowl who.u.t)
    %:  up-chunk
      [our.bowl u.id]  [%http rid]  loc.u.t  name
      u.off  u.size  real  mime  enc  data
    ==
  ::  relay the chunk to the host ship
  =.  waits  (~(put by waits) u.id [who.u.t [%up rid]])
  =.  cor  (timer u.id rid ~m2)
  %^  send  who.u.t
    [%write u.id loc.u.t name u.off u.size real mime enc data]
  [%up u.id]
::
++  api-search
  |=  [rid=@ta args=(map @t @t)]
  ^+  cor
  =/  q  (crip (cass (trip (~(gut by args) 'q' ''))))
  ?:  =('' q)  (respond-json rid 400 (ok-json | 'empty query'))
  =/  v  (fall (parse-vol (~(gut by args) 'v' 'ship')) %ship)
  ?-    v
      %ship
    (respond-json rid 200 (search-json %ship (ship-search q)))
  ::
      %host
    ?.  live.host  (respond-json rid 503 (ok-json | 'host disk is offline'))
    ?.  on.vault  (dsend [%find rid] [%find '/' q])
    ?.  =('' vbusy)  (respond-json rid 400 (ok-json | vbusy))
    ::  the daemon can't match encrypted names; walk and decrypt them
    (dsend [%vfind rid q] [%walkv '/' |])
  ==
::
++  search-json
  |=  [v=vol hits=(list [pax entry])]
  ^-  json
  %-  pairs:enjs:format
  :~  ok+b+&
      :-  'results'
      :-  %a
      %+  turn  hits
      |=  [p=pax e=entry]
      =/  j  (entry-json e)
      ?>  ?=(%o -.j)
      o+(~(gas by p.j) ~[vol+s+v path+s+(pax-to-cord p)])
  ==
::
++  ship-search
  |=  q=@t
  ^-  (list [pax entry])
  =/  qt  (trip q)
  =/  all=(list [pax entry])
    =|  pre=pax
    =/  t=tree  files
    |-  ^-  (list [pax entry])
    %-  zing
    %+  turn  ~(tap by dir.t)
    |=  [n=@t sub=tree]
    =/  here  (snoc pre n)
    :-  [here (to-entry n fil.sub)]
    ^$(t sub, pre here)
  %+  scag  200
  %+  skim  all
  |=  [p=pax e=entry]
  ?=(^ (find qt (cass (trip name.e))))
::
++  to-entry
  |=  [name=@t fil=(unit node)]
  ^-  entry
  ?~  fil  [name & 0 *@da '']
  ?-  -.u.fil
    %dir   [name & 0 mod.u.fil '']
    %file  [name | size.meta.u.fil mod.meta.u.fil mime.meta.u.fil]
  ==
::
::  +api-op: everything that changes state, as a json post
::
++  api-op
  |=  [rid=@ta r=request:http]
  ^+  cor
  =/  j=(unit json)  ?~(body.r ~ (de:json:html q.u.body.r))
  ?.  ?=([~ %o *] j)  (respond-json rid 400 (ok-json | '(bad-req rid) json'))
  =/  o  p.u.j
  =/  who=ship  (fall (parse-ship (jstr o 'ship')) our.bowl)
  =/  v=vol     (fall (parse-vol (jstr o 'vol')) %ship)
  =/  p=pax     (cord-to-pax (jstr o 'path'))
  =/  l=loc     [v p]
  ?.  (good-pax p)  (respond-json rid 400 (ok-json | '(bad-req rid) path'))
  =/  kind  (jstr o 'op')
  ?:  =('mkdir' kind)  (op-fs rid who %mkdir l ~)
  ?:  =('rm' kind)     (op-fs rid who %rm l ~)
  ?:  =('mv' kind)
    =/  to=pax  (cord-to-pax (jstr o 'to'))
    ?.  (good-pax to)  (bad-req rid)
    (op-fs rid who %mv l `[v to])
  ?:  =('share' kind)
    =/  with  (parse-ship (jstr o 'with'))
    ?:  |(?=(~ with) =(our.bowl u.with))  (bad-req rid)
    =/  =role  ?:(=('editor' (jstr o 'role')) %editor %viewer)
    =/  sh=share  (~(gut by shares) l [(jbool o 'dir') ~ ~])
    =.  shares
      (~(put by shares) l sh(who (~(put by who.sh) u.with role)))
    =.  cor  (send u.with [%offers (offers-for u.with)] ~)
    =.  cor  give-state
    (ok-req rid)
  ?:  =('unshare' kind)
    =/  with  (parse-ship (jstr o 'with'))
    =/  sh  (~(get by shares) l)
    ?:  |(?=(~ with) ?=(~ sh))  (bad-req rid)
    =/  nu  u.sh(who (~(del by who.u.sh) u.with))
    =.  shares
      ?:  &(=(~ who.nu) =(~ link.nu))
        (~(del by shares) l)
      (~(put by shares) l nu)
    =.  cor  (send u.with [%offers (offers-for u.with)] ~)
    =.  cor  give-state
    (ok-req rid)
  ?:  =('link' kind)
    =/  sh=share  (~(gut by shares) l [(jbool o 'dir') ~ ~])
    ?.  (jbool o 'on')
      ?~  link.sh  (ok-req rid)
      =.  links  (~(del by links) u.link.sh)
      =/  nu  sh(link ~)
      =.  shares
        ?:(=(~ who.nu) (~(del by shares) l) (~(put by shares) l nu))
      =.  cor  give-state
      (ok-req rid)
    ?^  link.sh  (ok-req rid)
    =/  tok  (new-token (jam l))
    =.  links  (~(put by links) tok l)
    =.  shares  (~(put by shares) l sh(link `tok))
    =.  cor  give-state
    (ok-req rid)
  ?:  =('settings' kind)
    =/  q  (jnum o 'quota')
    =/  m  (jnum o 'maxFile')
    =?  quota.settings  ?=(^ q)  u.q
    =?  max-file.settings  ?=(^ m)  u.m
    =?  compress.settings  (~(has by o) 'compress')  (jbool o 'compress')
    =/  d  (parse-vol (jstr o 'default'))
    =?  default.prefs  ?=(^ d)  u.d
    =/  b  (jnum o 'big')
    =?  big.prefs  ?=(^ b)  u.b
    =.  cor  give-state
    (ok-req rid)
  ?:  =('hello' kind)
    =.  cor  (send who [%hello ~] ~)
    (ok-req rid)
  ?:  =('xfer' kind)
    ?.  =(our.bowl who)  (bad-req rid)
    (xfer-start rid l)
  ?:  =('dismiss-job' kind)
    =/  id  (slaw %uv (jstr o 'id'))
    ?~  id  (bad-req rid)
    =/  j  (~(get by jobs) u.id)
    ?:  &(?=(^ j) !?=(?(%done %fail) step.u.j))
      (respond-json rid 400 (ok-json | 'still running'))
    =.  jobs  (~(del by jobs) u.id)
    =.  cor  give-state
    (ok-req rid)
  ?:  =('cancel-upload' kind)
    =/  id  (rush (jstr o 'id') dem)
    ?~  id  (bad-req rid)
    =.  ups  (~(del by ups) [our.bowl `@uv`u.id])
    =.  vups.vault  (~(del by vups.vault) [our.bowl `@uv`u.id])
    (ok-req rid)
  ?:  =('forget' kind)
    =.  offers  (~(del by offers) who)
    =.  cor  give-state
    (ok-req rid)
  ?:  =('restore' kind)
    =/  id  (slaw %uv (jstr o 'id'))
    ?~  id  (bad-req rid)
    (restore rid u.id)
  ?:  =('purge' kind)
    =/  id  (slaw %uv (jstr o 'id'))
    ?~  id  (bad-req rid)
    =.  cor  (purge u.id)
    =.  cor  give-state
    (ok-req rid)
  ?:  =('vault' (end [3 5] kind))
    (vault-op rid kind o)
  ?:  =('empty-trash' kind)
    =/  ids  ~(tap in ~(key by trash))
    |-
    ?~  ids
      =.  cor  give-state
      (ok-req rid)
    $(ids t.ids, cor (purge i.ids))
  (bad-req rid)
::
++  ok-req   |=(rid=@ta (respond-json rid 200 (ok-json & '')))
++  bad-req  |=(rid=@ta (respond-json rid 400 (ok-json | 'bad request')))
::
++  jstr
  |=  [o=(map @t json) k=@t]
  ^-  @t
  =/  v  (~(get by o) k)
  ?.  ?=([~ %s *] v)  ''
  p.u.v
::
++  jbool
  |=  [o=(map @t json) k=@t]
  ^-  ?
  =(`b+& (~(get by o) k))
::
++  jnum
  |=  [o=(map @t json) k=@t]
  ^-  (unit @ud)
  =/  v  (~(get by o) k)
  ?.  ?=([~ %n *] v)  ~
  (rush p.u.v dem)
::
++  op-fs
  |=  [rid=@ta who=ship =op l=loc nu=(unit loc)]
  ^+  cor
  ?:  =(our.bowl who)  (do-op [%http rid] op l nu)
  %^  ask  who  [%op rid]
  |=  id=@uv
  ^-  peer
  ?-  op
    %mkdir  [%mkdir id l]
    %rm     [%rm id l]
    %mv     [%mv id l (need nu)]
  ==
::
::  +|  filesystem operations
::
++  do-op
  |=  [to=dest =op l=loc nu=(unit loc)]
  ^+  cor
  ?:  ?&  ?=(%mv op)
          |(?=(~ nu) !=(vol.l vol.u.nu))
      ==
    (finish to | 'cannot move between volumes')
  ?-    vol.l
      %host
    ?.  live.host  (finish to | 'host disk is offline')
    ?:  on.vault  (vdo-op to op l nu)
    %+  dsend  [%op to op l nu]
    ?-  op
      %mkdir  [%mkdir (pax-to-cord pax.l)]
      %rm     [%rm (pax-to-cord pax.l)]
      %mv     [%mv (pax-to-cord pax.l) (pax-to-cord pax:(need nu))]
    ==
  ::
      %ship
    ?-    op
        %mkdir
      =/  r  (ship-mkdir pax.l)
      ?:  ?=(%| -.r)  (finish to | p.r)
      =.  files  p.r
      =.  cor  (finish to & (last-name pax.l))
      (give-changed our.bowl [%ship (parent pax.l)])
    ::
        %rm
      ?~  pax.l  (finish to | 'cannot delete the root')
      =/  [gon=(unit tree) rest=tree]  (~(lop tr files) pax.l)
      ?~  gon  (finish to | 'not found')
      =^  tid  cor  new-id
      =.  files  (~(touch tr rest) (parent pax.l) now.bowl)
      =.  trash  (~(put by trash) tid [l u.gon now.bowl])
      =.  cor  (fix-shares op l ~)
      =.  cor  (finish to & (last-name pax.l))
      =.  cor  (give-changed our.bowl [%ship (parent pax.l)])
      give-state
    ::
        %mv
      =/  b  pax:(need nu)
      =/  r  (ship-mv pax.l b)
      ?:  ?=(%| -.r)  (finish to | p.r)
      =.  files  p.r
      =.  cor  (fix-shares op l nu)
      =.  cor  (finish to & (last-name b))
      =.  cor  (give-changed our.bowl [%ship (parent pax.l)])
      (give-changed our.bowl [%ship (parent b)])
    ==
  ==
::
++  ship-mkdir
  |=  p=pax
  ^-  (each tree @t)
  ?~  p  |+'cannot create the root'
  =/  par  (~(get tr files) (parent p))
  ?.  ?=([~ %dir *] par)  |+'parent folder not found'
  ?^  (~(get tr files) p)  |+'already exists'
  &+(~(touch tr (~(put tr files) p [%dir now.bowl])) (parent p) now.bowl)
::
++  ship-mv
  |=  [a=pax b=pax]
  ^-  (each tree @t)
  ?~  a  |+'cannot move the root'
  ?~  b  |+'bad destination'
  ?:  (is-prefix a b)  |+'cannot move a folder into itself'
  ?^  (~(get tr files) b)  |+'destination already exists'
  =/  par  (~(get tr files) (parent b))
  ?.  ?=([~ %dir *] par)  |+'destination folder not found'
  =/  [gon=(unit tree) rest=tree]  (~(lop tr files) a)
  ?~  gon  |+'not found'
  =/  moved  (~(graft tr rest) b u.gon)
  =.  moved  (~(touch tr moved) (parent a) now.bowl)
  &+(~(touch tr moved) (parent b) now.bowl)
::
++  unique-name
  |=  [dir=pax n=@t]
  ^-  @t
  =/  i  1
  =/  c  n
  |-
  ?~  (~(get tr files) (snoc dir c))  c
  $(i +(i), c (bump-name n i))
::  +fix-shares: keep shares attached to things that moved or vanished
::
++  fix-shares
  |=  [=op l=loc nu=(unit loc)]
  ^+  cor
  ?:  ?=(%mkdir op)  cor
  =/  hit=(list [loc share])
    %+  skim  ~(tap by shares)
    |=([k=loc *] &(=(vol.k vol.l) (is-prefix pax.l pax.k)))
  ?:  =(~ hit)  cor
  =|  who=(set ship)
  |-
  ?~  hit
    =/  ws  ~(tap in who)
    =.  cor  give-state
    |-
    ?~  ws  cor
    $(ws t.ws, cor (send i.ws [%offers (offers-for i.ws)] ~))
  =/  [k=loc s=share]  i.hit
  =.  shares  (~(del by shares) k)
  =?  links  ?=(^ link.s)  (~(del by links) u.link.s)
  =.  who  (~(gas in who) ~(tap in ~(key by who.s)))
  ?.  &(?=(%mv op) ?=(^ nu))
    $(hit t.hit)
  =/  k2=loc  [vol.u.nu (weld pax.u.nu (slag (lent pax.l) pax.k))]
  =.  shares  (~(put by shares) k2 s)
  =?  links  ?=(^ link.s)  (~(put by links) u.link.s k2)
  $(hit t.hit)
::
++  restore
  |=  [rid=@ta id=@uv]
  ^+  cor
  =/  t  (~(get by trash) id)
  ?~  t  (respond-json rid 404 (ok-json | 'not in trash'))
  =/  dir=pax  (parent pax.loc.u.t)
  =?  dir  !?=([~ %dir *] (~(get tr files) dir))  ~
  =/  name  (unique-name dir (last-name pax.loc.u.t))
  =.  files  (~(touch tr (~(graft tr files) (snoc dir name) tree.u.t)) dir now.bowl)
  =.  trash  (~(del by trash) id)
  =.  cor  (give-changed our.bowl [%ship dir])
  =.  cor  give-state
  (respond-json rid 200 (ok-json & name))
::
++  purge
  |=  id=@uv
  ^+  cor
  =/  t  (~(get by trash) id)
  ?~  t  cor
  =.  trash  (~(del by trash) id)
  (release tree.u.t)
::  +release: drop a tree's claim on its blobs, freeing unshared ones
::
++  release
  |=  t=tree
  ^+  cor
  =/  fs  ~(files tr t)
  |-
  ?~  fs  cor
  =/  h  hash.+.i.fs
  =/  b  (~(get by blobs) h)
  ?~  b  $(fs t.fs)
  ?:  (lte refs.u.b 1)
    $(fs t.fs, blobs (~(del by blobs) h), used (sub used (min used p.dat.u.b)))
  $(fs t.fs, blobs (~(put by blobs) h u.b(refs (dec refs.u.b))))
::
::
::  +|  moving between volumes
::
::    A job moves a file or folder to the same place on the other
::    volume: it plans the work, makes the destination folders, copies
::    one file at a time (4MiB per daemon request), and only deletes
::    the original once everything has been copied.  Shares follow.
::
++  other  |=(v=vol ^-(vol ?:(?=(%ship v) %host %ship)))
::  +jobs-ok: sovnasd 1.1 added the requests that moves need
::
++  jobs-ok
  ^-  ?
  =/  v  (rush ver.host ;~(plug dem ;~(pfix dot dem) ;~(pfix dot dem)))
  ?~  v  |
  |((gth -.u.v 1) &(=(1 -.u.v) (gte +<.u.v 1)))
::
++  job-json
  |=  [id=@uv j=job]
  ^-  json
  =,  enjs:format
  =/  prog  ?~(cur.j done.j (min total.j (add done.j off.u.cur.j)))
  %-  pairs
  :~  id+s+(scot %uv id)
      from+(pairs (loc-json from.j))
      to+(pairs (loc-json [vol.to.j ?~(root.j pax.to.j root.j)]))
      name+s+name.j
      dir+b+dir.j
      done+(numb prog)
      total+(numb total.j)
      step+s+step.j
      msg+s+msg.j
      when+(unix-ms when.j)
  ==
::
++  give-job
  |=  id=@uv
  ^+  cor
  =/  j  (~(get by jobs) id)
  ?~  j  cor
  %-  emit
  [%give %fact ~[/updates] %json !>((pairs:enjs:format ~[type+s+'job' job+(job-json id u.j)]))]
::  +tree-items: everything in a folder, parents before children
::
++  tree-items
  |=  t=tree
  ^-  (list item)
  =|  out=(list item)
  =/  stack=(list [pax tree])
    (turn ~(tap by dir.t) |=([n=@t k=tree] [~[n] k]))
  |-
  ?~  stack  (flop out)
  =/  p=pax  -.i.stack
  =/  sub=tree  +.i.stack
  =/  f=(unit node)  fil.sub
  =/  it=item
    ?:  ?=([~ %file *] f)  [p | stored.meta.u.f]
    [p & 0]
  =/  kids=(list [pax tree])
    ?.  dir.it  ~
    (turn ~(tap by dir.sub) |=([n=@t k=tree] [(snoc p n) k]))
  $(stack (weld kids t.stack), out [it out])
::  +ship-mkdirs: make every missing folder along a path
::
++  ship-mkdirs
  |=  p=pax
  ^-  (each tree @t)
  =/  t  files
  =|  pre=pax
  |-
  ?~  p  &+t
  =/  here  (snoc pre i.p)
  =/  n  (~(get tr t) here)
  ?:  ?=([~ %file *] n)  |+(rap 3 (pax-to-cord here) ' is a file' ~)
  =?  t  ?=(~ n)  (~(touch tr (~(put tr t) here [%dir now.bowl])) pre now.bowl)
  $(p t.p, pre here)
::
++  xfer-start
  |=  [rid=@ta l=loc]
  ^+  cor
  ?~  pax.l  (respond-json rid 400 (ok-json | 'cannot move the whole drive'))
  ?.  live.host  (respond-json rid 503 (ok-json | 'host disk is offline'))
  ?.  jobs-ok
    (respond-json rid 400 (ok-json | 'update sovnasd on your host to 1.1 or newer to move files between volumes'))
  ?.  =('' vbusy)  (respond-json rid 400 (ok-json | vbusy))
  =^  id  cor  new-id
  =/  j=job
    :*  l  [(other vol.l) (parent pax.l)]  (last-name pax.l)  |  ~  ~  ~
        0  0  %walk  ''  now.bowl
    ==
  ?-    vol.l
      %host
    =/  v  ?.(on.vault ~ (vpath pax.l))
    ?:  &(on.vault ?=(~ v))  (respond-json rid 404 (ok-json | 'not found'))
    =.  jobs  (~(put by jobs) id j)
    =.  cor  (respond-json rid 200 (ok-json & (scot %uv id)))
    =.  cor  give-state
    ?~  v  (job-ask id %walk [%walk (pax-to-cord pax.l)])
    (job-ask id %walk [%walkv (pax-to-cord dsk.u.v) |])
  ::
      %ship
    =/  sub  (~(dip tr files) pax.l)
    ?~  sub  (respond-json rid 404 (ok-json | 'not found'))
    =/  n=(unit node)  fil.u.sub
    ?~  n  (respond-json rid 404 (ok-json | 'not found'))
    =/  dir=?  ?=(%dir -.u.n)
    =/  todo=(list item)
      ?.  ?=(%file -.u.n)  (tree-items u.sub)
      ~[[~ | stored.meta.u.n]]
    =/  total  (roll (turn todo |=(i=item size.i)) add)
    =.  jobs  (~(put by jobs) id j(dir dir, todo todo, total total))
    =.  cor  (respond-json rid 200 (ok-json & (scot %uv id)))
    =.  cor  give-state
    (job-prepare id)
  ==
::
++  job-ask
  |=  [id=@uv =jstep r=dreq]
  ^+  cor
  =.  jobs  (~(jab by jobs) id |=(j=job j(step jstep)))
  (dsend [%job id] r)
::
++  job-fail
  |=  [id=@uv msg=@t]
  ^+  cor
  ?.  (~(has by jobs) id)  cor
  =.  jobs  (~(jab by jobs) id |=(j=job j(step %fail, msg msg, cur ~)))
  give-state
::  +job-prepare: make sure the destination folder exists
::
++  job-prepare
  |=  id=@uv
  ^+  cor
  =/  j  (~(got by jobs) id)
  ?-    vol.to.j
      %host
    ?.  on.vault  (job-ask id %mkdirs [%mkdirs (pax-to-cord pax.to.j)])
    (vjob-mkdirs id pax.to.j)
  ::
      %ship
    =/  r  (ship-mkdirs pax.to.j)
    ?:  ?=(%| -.r)  (job-fail id p.r)
    =.  files  p.r
    (job-root id)
  ==
::  +job-root: decide where the item lands, renaming if the name's taken
::
++  job-root
  |=  id=@uv
  ^+  cor
  =/  j  (~(got by jobs) id)
  ?-    vol.to.j
      %ship
    =/  root  (snoc pax.to.j (unique-name pax.to.j name.j))
    =?  files  dir.j
      (~(touch tr (~(put tr files) root [%dir now.bowl])) pax.to.j now.bowl)
    =.  jobs  (~(put by jobs) id j(root root))
    (job-next id)
  ::
      %host
    ?.  dir.j
      ::  a lone file is renamed, if need be, as its write completes
      =.  jobs  (~(put by jobs) id j(root (snoc pax.to.j name.j)))
      (job-next id)
    ?.  on.vault  (job-ask id %mkdu [%mkdu (pax-to-cord (snoc pax.to.j name.j))])
    =/  d  (vdir pax.to.j)
    ?~  d  (job-fail id 'destination folder not found')
    =^  niv  cor  (rand 16 %iv)
    =.  jobs  (~(put by jobs) id j(step %mkdu))
    (dsend [%vjob id niv] [%mkdirv (pax-to-cord dsk.u.d) (vcands iv.u.d name.j &) niv])
  ==
::
++  job-next
  |=  id=@uv
  ^+  cor
  =/  j  (~(got by jobs) id)
  ?~  todo.j  (job-clean id)
  =/  it  i.todo.j
  =/  j=job  j(todo t.todo.j)
  =/  dst=pax  (weld root.j rel.it)
  ?.  dir.it
    =.  jobs  (~(put by jobs) id j(cur `[it 0 '' ~ ~]))
    ?-  vol.to.j
      %host  (job-send id)
      %ship  (job-fetch id)
    ==
  ?-    vol.to.j
      %host
    =.  jobs  (~(put by jobs) id j)
    ?.  on.vault  (job-ask id %mkdir [%mkdir (pax-to-cord dst)])
    =/  v  (vpath dst)
    ?~  v  (job-fail id 'destination folder not found')
    =^  niv  cor  (rand 16 %iv)
    =.  ivs.vault  (~(put by ivs.vault) dsk.u.v niv)
    %^  job-ask  id  %mkdir
    [%mkdirv (pax-to-cord (snip dsk.u.v)) ~[[(rear dsk.u.v) full.u.v]] niv]
  ::
      %ship
    =/  r  (ship-mkdirs dst)
    ?:  ?=(%| -.r)  (job-fail id p.r)
    =.  files  p.r
    =.  jobs  (~(put by jobs) id j)
    $
  ==
::  +job-send: write the next chunk of an in-ship file to the host disk
::
++  job-send
  |=  id=@uv
  ^+  cor
  =/  j  (~(got by jobs) id)
  ?~  cur.j  cor
  =/  c  u.cur.j
  =/  src=pax  (weld pax.from.j rel.item.c)
  =/  n  (~(get tr files) src)
  ?.  ?=([~ %file *] n)
    (job-fail id (rap 3 (pax-to-cord src) ' changed during the move' ~))
  =/  m  meta.u.n
  =/  b  (~(get by blobs) hash.m)
  ?~  b  (job-fail id 'missing blob')
  =/  len  (min chunk (sub stored.m (min stored.m off.c)))
  =/  piece=octs  [len (cut 3 [off.c len] q.dat.u.b)]
  ?:  on.vault  (vjob-send id j c m piece)
  =/  dst=@t  (pax-to-cord (weld root.j rel.item.c))
  =/  tmp  (rap 3 '.sovnas-up-' (scot %uv (end [3 6] (sham id rel.item.c))) ~)
  =.  jobs  (~(put by jobs) id j(cur `c(off (add off.c len))))
  =.  cor  (give-job id)
  %^  job-ask  id  %write
  ::  gzipped in-ship files land on disk as the real thing
  ?:  ?=(%gz enc.m)
    [%wgz dst tmp off.c piece stored.m]
  [%write dst tmp off.c piece stored.m]
::  +job-fetch: read the next chunk of a host-disk file into the ship
::
++  job-fetch
  |=  id=@uv
  ^+  cor
  =/  j  (~(got by jobs) id)
  ?~  cur.j  cor
  =/  c  u.cur.j
  =.  cor  (give-job id)
  =/  src=pax  (weld pax.from.j rel.item.c)
  ?.  on.vault  (job-ask id %read [%read (pax-to-cord src) off.c chunk])
  ?.  =('' vbusy)  (job-fail id vbusy)
  ?~  cry.c
    ::  the header first: it holds the file key
    =/  v  (vpath src)
    ?~  v  (job-fail id (rap 3 (pax-to-cord src) ' is gone' ~))
    (job-ask id %head [%read (pax-to-cord dsk.u.v) 0 head-len:sc])
  =*  y  u.cry.c
  =/  bs  (bex lb.y)
  =/  at  (block-at:sc lb.y (div off.c bs))
  =/  len  (min (mul (max 1 (div chunk bs)) (add bs tag-len:sc)) (sub sto.y (min sto.y at)))
  (job-ask id %read [%read dsk.y at len])
::  +job-res: the daemon finished what the job asked for
::
++  job-res
  |=  [id=@uv body=* iv=@]
  ^+  cor
  =/  jo  (~(get by jobs) id)
  ?~  jo  cor
  =/  j  u.jo
  ?+    step.j  cor
      %walk
    ::  [rel dir size mod mime]; a lone file comes back with rel ''
    =/  ents  ?.(on.vault ;;((list [@t ? @ud @ud @t]) body) (vjob-ents body))
    =/  dir=?  !(lien ents |=([r=@t *] =('' r)))
    =/  todo=(list item)
      %+  turn  ents
      |=([r=@t d=? z=@ud *] `item`[(cord-to-pax r) d z])
    =/  total  (roll (turn todo |=(i=item size.i)) add)
    =/  big  (skim todo |=(i=item &(!dir.i (gth size.i max-file.settings))))
    ?^  big
      %+  job-fail  id
      (rap 3 (last-name (weld pax.from.j rel.i.big)) ' is too large for in-ship storage' ~)
    ?:  (gth (add used total) quota.settings)
      (job-fail id 'not enough in-ship storage left; raise the limit in Settings')
    =.  jobs  (~(put by jobs) id j(dir dir, todo todo, total total))
    =.  cor  give-state
    (job-prepare id)
  ::
      %mkdirs  (job-root id)
      %mkdir   (job-next id)
      %rm      (job-done id)
  ::
      %mkdu
    ?.  on.vault
      =.  jobs  (~(put by jobs) id j(root (snoc pax.to.j ;;(@t body))))
      (job-next id)
    =/  root  (snoc pax.to.j (snag ;;(@ud body) (vnames name.j &)))
    =/  v  (vpath root)
    =?  ivs.vault  ?=(^ v)  (~(put by ivs.vault) dsk.u.v iv)
    =.  jobs  (~(put by jobs) id j(root root))
    (job-next id)
  ::
      %write
    ?:  on.vault
      =/  res  ;;([done=? idx=@ud] body)
      ?~  cur.j  cor
      ?.  done.res  (job-send id)
      =/  nm  (snag idx.res (vnames (last-name (weld root.j rel.item.u.cur.j)) &))
      =?  root.j  =(~ rel.item.u.cur.j)  (snoc (parent root.j) nm)
      =.  jobs  (~(put by jobs) id j(cur ~, done (add done.j size.item.u.cur.j)))
      (job-next id)
    =/  res  ;;([done=? fp=@t] body)
    ?~  cur.j  cor
    ?.  done.res  (job-send id)
    =?  root.j  =(~ rel.item.u.cur.j)  (cord-to-pax fp.res)
    =.  jobs  (~(put by jobs) id j(cur ~, done (add done.j size.item.u.cur.j)))
    (job-next id)
  ::
      %head
    =+  ;;([size=@ud mime=@t mod=@ud off=@ud data=octs] body)
    ?~  cur.j  cor
    =/  c  u.cur.j
    =/  src  (weld pax.from.j rel.item.c)
    =/  h  (open-head:sc wrap:vkeys data)
    =/  len=(unit @ud)  ?~(h ~ (plain-size:sc lb.u.h size))
    ?:  |(?=(~ h) ?=(~ len))
      (job-fail id (rap 3 (last-name src) ' does not decrypt' ~))
    ?:  (gth u.len max-file.settings)
      (job-fail id (rap 3 (last-name src) ' is too large for in-ship storage' ~))
    =/  v  (vpath src)
    ?~  v  (job-fail id (rap 3 (pax-to-cord src) ' is gone' ~))
    =/  y=vread
      [(pax-to-cord dsk.u.v) fk.u.h nonce.u.h lb.u.h gz.u.h 0 (nblocks:sc lb.u.h u.len) size]
    =.  jobs  (~(put by jobs) id j(cur `c(cry `y, item item.c(size u.len))))
    (job-fetch id)
  ::
      %read
    ?:  on.vault
      =+  ;;([size=@ud mime=@t mod=@ud off=@ud data=octs] body)
      ?~  cur.j  cor
      =/  c  u.cur.j
      ?~  cry.c  (job-fail id 'lost the file key')
      =*  y  u.cry.c
      =/  bs  (bex lb.y)
      =/  bi  (div (sub off head-len:sc) (add bs tag-len:sc))
      =/  pt  (open-blocks:sc (file-keys:sc fk.y) nonce.y lb.y bi nb.y data)
      ?~  pt
        %+  job-fail  id
        (rap 3 (last-name (weld pax.from.j rel.item.c)) ' did not decrypt; it may have been tampered with' ~)
      =/  got  (add off.c p.u.pt)
      =.  c  c(off got, parts (~(put by parts.c) off.c u.pt))
      ?:  &((lth got size.item.c) !=(0 p.u.pt))
        =.  jobs  (~(put by jobs) id j(cur `c))
        (job-fetch id)
      (job-store id j c gz.y)
    =/  res  ;;([size=@ud mime=@t mod=@ud off=@ud data=octs] body)
    ?~  cur.j  cor
    =/  c  u.cur.j
    ?:  (gth size.res max-file.settings)
      (job-fail id (rap 3 (last-name pax.from.j) ' is too large for in-ship storage' ~))
    =/  got  (add off.c p.data.res)
    =.  c  c(off got, mime mime.res, parts (~(put by parts.c) off.c data.res))
    =.  item.c  item.c(size size.res)
    ?:  &((lth got size.res) !=(0 p.data.res))
      =.  jobs  (~(put by jobs) id j(cur `c))
      (job-fetch id)
    (job-store id j c |)
  ==
::  +job-store: a whole host file is here; keep it in the ship
::
++  job-store
  |=  [id=@uv j=job c=jcur gz=?]
  ^+  cor
  =/  size  size.item.c
  ?:  (gth (add used size) quota.settings)
    (job-fail id 'not enough in-ship storage left; raise the limit in Settings')
  =/  ps  (sort ~(tap by parts.c) |=([a=[@ud *] b=[@ud *]] (lth -.a -.b)))
  =/  dat=octs  [size (can 3 (turn ps tail))]
  =/  hash=@uvH  (shay p.dat q.dat)
  =/  old  (~(get by blobs) hash)
  =.  blobs  (~(put by blobs) hash ?~(old [1 dat] u.old(refs +(refs.u.old))))
  =?  used  ?=(~ old)  (add used p.dat)
  =/  dst=pax  (weld root.j rel.item.c)
  =/  mim  ?:(|(gz =('' mime.c)) (guess-mime (last-name dst)) mime.c)
  ::  a gzip stream ends with the decoded size, mod 2^32
  =/  real  ?.(&(gz (gte size 4)) size (cut 3 [(sub size 4) 4] q.dat))
  =/  m=meta  [real mim now.bowl ?:(gz %gz %id) hash size]
  =.  files  (~(touch tr (~(put tr files) dst [%file m])) (parent dst) now.bowl)
  =.  jobs  (~(put by jobs) id j(cur ~, done (add done.j size)))
  (job-next id)
::  +vjob-ents: an encrypted %walkv answer as a plain %walk one
::
++  vjob-ents
  |=  body=*
  ^-  (list [@t ? @ud @ud @t])
  =/  r  ;;([(unit @) (list vent)] body)
  ?:  ?=([[%'' *] ~] +.r)
    =*  v  i.+.r
    ~[['' | (fall (plain-size:sc 16 size.v) 0) mod.v '']]
  %+  murn  (vwalk body)
  |=  [dsk=pax pla=pax enc=? v=vent]
  ^-  (unit [@t ? @ud @ud @t])
  ?.  enc  ~
  =/  e  (ventry (rear pla) v)
  `[(pax-to-cord pla) dir.e size.e mod.v mime.e]
::  +vjob-mkdirs: make the folders along a path that don't exist yet
::
++  vjob-mkdirs
  |=  [id=@uv p=pax]
  ^+  cor
  =/  kn  name:vkeys
  =/  d=pax  ~
  =/  iv  (~(got by ivs.vault) ~)
  =|  reqs=(list dreq)
  |-
  ?^  p
    =/  [dn=@t full=@t]  (vname kn iv i.p)
    =/  here  (snoc d dn)
    =/  nx  (~(get by ivs.vault) here)
    ?^  nx  $(p t.p, d here, iv u.nx)
    =^  niv  cor  (rand 16 %iv)
    =.  ivs.vault  (~(put by ivs.vault) here niv)
    $(p t.p, d here, iv niv, reqs [[%mkdirv (pax-to-cord d) ~[[dn full]] niv] reqs])
  ?~  reqs  (job-root id)
  ::  the daemon answers in order, so only the last one needs waiting on
  =/  rs  (flop reqs)
  =.  jobs  (~(jab by jobs) id |=(j=job j(step %mkdirs)))
  |-
  ?~  rs  cor
  ?~  t.rs  (dsend [%job id] i.rs)
  $(rs t.rs, cor (dsend [%vfix ~] i.rs))
::  +vjob-send: encrypt and write the next chunk of an in-ship file
::
++  vjob-send
  |=  [id=@uv j=job c=jcur m=meta piece=octs]
  ^+  cor
  ?.  =('' vbusy)  (job-fail id vbusy)
  =/  dst=pax  (weld root.j rel.item.c)
  =/  d  (vdir (parent dst))
  ?~  d  (job-fail id 'destination folder not found')
  =^  up=vup  cor
    ?^  cry.c  [[fk.u.cry.c nonce.u.cry.c gz.u.cry.c off.c sto.u.cry.c [0 0]] cor]
    (new-vup ?=(%gz enc.m))
  =/  at  sto.up
  =^  out  up  (vseal up piece =(stored.m (add off.c p.piece)))
  =/  y=vread  [(pax-to-cord dsk.u.d) fk.up nonce.up 16 gz.up 0 0 sto.up]
  =.  jobs  (~(put by jobs) id j(cur `c(off (add off.c p.piece), cry `y)))
  =.  cor  (give-job id)
  =/  tmp  (rap 3 '.sovnas-up-' (scot %uv (end [3 6] (sham id rel.item.c))) ~)
  %^  job-ask  id  %write
  :*  %wv  (pax-to-cord dsk.u.d)  tmp  at  out
      (stored-size:sc 16 stored.m)  (vcands iv.u.d (last-name dst) &)
  ==
::  +job-clean: everything is copied; now remove the original
::
++  job-clean
  |=  id=@uv
  ^+  cor
  =/  j  (~(got by jobs) id)
  =.  cor  (fix-shares %mv from.j `[vol.to.j root.j])
  ?-    vol.from.j
      %host
    ?.  on.vault  (job-ask id %rm [%rm (pax-to-cord pax.from.j)])
    =/  v  (vpath pax.from.j)
    =/  r  ?~(v ~ (to-trash dsk.u.v full.u.v (last-name pax.from.j)))
    ?:  |(?=(~ v) ?=(~ r))  (job-fail id 'could not move the original to the trash')
    =.  ivs.vault  (ivs-move dsk.u.v ~)
    (job-ask id %rm u.r)
  ::
      %ship
    =/  [gon=(unit tree) rest=tree]  (~(lop tr files) pax.from.j)
    =.  files  (~(touch tr rest) (parent pax.from.j) now.bowl)
    =?  cor  ?=(^ gon)  (release u.gon)
    (job-done id)
  ==
::
++  job-done
  |=  id=@uv
  ^+  cor
  =/  j  (~(got by jobs) id)
  =.  jobs  (~(put by jobs) id j(step %done, cur ~, done total.j))
  =.  cor  (give-changed our.bowl [vol.from.j (parent pax.from.j)])
  =.  cor  (give-changed our.bowl [vol.to.j (parent root.j)])
  give-state
::
::  +|  uploads
::
++  up-chunk
  |=  $:  key=[ship @uv]  to=dest  l=loc  name=@t
          off=@ud  size=@ud  real=@ud  mime=@t  =enc  data=octs
      ==
  ^+  cor
  ?.  (good-name name)  (finish to | 'bad file name')
  ?:  (gth (add off p.data) size)  (finish to | 'chunk past end of file')
  ?-    vol.l
      %host
    ?.  live.host  (finish to | 'host disk is offline')
    ?:  on.vault  (vup-chunk key to l name off size enc data)
    =/  tmp  (rap 3 '.sovnas-up-' (scot %uv (end [3 6] (sham key))) ~)
    %+  dsend  [%write key to =(size (add off p.data))]
    [%write (pax-to-cord (snoc pax.l name)) tmp off data size]
  ::
      %ship
    =/  u=(unit upload)  (~(get by ups) key)
    ?~  u
      ?.  =(0 off)  (finish to | 'upload not started')
      ?:  (gth size max-file.settings)
        (finish to | 'file too large for in-ship storage')
      ?:  (gth (add used size) quota.settings)
        (finish to | 'in-ship storage is full')
      ?.  ?=([~ %dir *] (~(get tr files) pax.l))
        (finish to | 'folder not found')
      $(ups (~(put by ups) key [l name size real mime enc 0 ~ '']))
    =/  up  u.u
    ?.  =(off got.up)
      =.  ups  (~(del by ups) key)
      (finish to | 'chunk out of order')
    =.  up  up(got (add got.up p.data), parts (~(put by parts.up) off data))
    ?.  =(got.up size.up)
      =.  ups  (~(put by ups) key up)
      (finish to & '')
    =.  ups  (~(del by ups) key)
    (commit-ship to up)
  ==
::
++  commit-ship
  |=  [to=dest up=upload]
  ^+  cor
  =/  ps  (sort ~(tap by parts.up) |=([a=[@ud *] b=[@ud *]] (lth -.a -.b)))
  =/  dat=octs  [size.up (can 3 (turn ps tail))]
  =/  hash=@uvH  (shay p.dat q.dat)
  =/  old  (~(get by blobs) hash)
  =.  blobs
    %+  ~(put by blobs)  hash
    ?~(old [1 dat] u.old(refs +(refs.u.old)))
  =?  used  ?=(~ old)  (add used p.dat)
  =/  dir  pax.loc.up
  =/  name  (unique-name dir name.up)
  =/  m=meta  [real.up mime.up now.bowl enc.up hash size.up]
  =.  files  (~(touch tr (~(put tr files) (snoc dir name) [%file m])) dir now.bowl)
  =.  cor  (finish to & name)
  =.  cor  (give-changed our.bowl loc.up)
  give-state
::
::  +|  streaming files out
::
::  +pump: keep a stream's window full.  For the %host volume the
::  first read also tells us the file size, so we wait for it.
::
++  pump
  |=  key=[ship @uv]
  ^+  cor
  =/  s  (~(get by serves) key)
  ?~  s  cor
  =/  s  u.s
  ?:  &(?=(%host vol.loc.s) on.vault)  (vpump key s)
  ?:  &(!started.s (gth out.s 0))  cor
  ?:  &(started.s (gte off.s end.s))
    ?:  (gth out.s 0)  cor
    (stream-done key s)
  ?:  (gte out.s window)  cor
  =/  cap  ?.(started.s ?~(lim.s off.s u.lim.s) end.s)
  =/  len  ?:(&(!started.s ?=(~ lim.s)) chunk (min chunk (sub (max cap off.s) off.s)))
  ?-    vol.loc.s
      %host
    =.  serves  (~(put by serves) key s(off (add off.s len), out +(out.s)))
    =.  cor  (dsend [%read key] [%read (pax-to-cord pax.loc.s) off.s len])
    ?.  started.s  cor
    $
  ::
      %ship
    =/  n  (~(get tr files) pax.loc.s)
    ?.  ?=([~ %file *] n)  (abort-stream key s 'file is gone')
    =/  b  (~(get by blobs) hash.meta.u.n)
    ?~  b  (abort-stream key s 'missing blob')
    =/  piece=octs  [len (cut 3 [off.s len] q.dat.u.b)]
    =.  serves  (~(put by serves) key s(off (add off.s len), out +(out.s)))
    =.  cor  (send-piece s off.s piece)
    $
  ==
::
++  send-piece
  |=  [s=serve off=@ud piece=octs]
  ^+  cor
  ?-  -.to.s
    %peer  (send ship.to.s [%data id.to.s off piece] [%serve id.to.s])
    %http  (emit %give %fact ~[/http-response/[rid.to.s]] %http-response-data !>(`piece))
  ==
::
++  stream-done
  |=  [key=[ship @uv] s=serve]
  ^+  cor
  =.  serves  (~(del by serves) key)
  ?-  -.to.s
    %peer  cor
    %http  (kick-http rid.to.s)
  ==
::
++  abort-stream
  |=  [key=[ship @uv] s=serve msg=@t]
  ^+  cor
  =.  serves  (~(del by serves) key)
  ?-    -.to.s
      %peer  (send ship.to.s [%result id.to.s | msg] ~)
      %http
    ?:  started.s  (kick-http rid.to.s)
    (respond-text rid.to.s 404 msg)
  ==
::
++  serve-ack
  |=  [key=[ship @uv] err=(unit tang)]
  ^+  cor
  =/  s  (~(get by serves) key)
  ?~  s  cor
  ?^  err  cor(serves (~(del by serves) key))
  =.  serves  (~(put by serves) key u.s(out ?:(=(0 out.u.s) 0 (dec out.u.s))))
  (pump key)
::  +got-read: the daemon produced a chunk of a %host file.  The first
::  chunk also carries the file size, which lets us send headers.
::
++  got-read
  |=  [key=[ship @uv] body=*]
  ^+  cor
  =/  s  (~(get by serves) key)
  ?~  s  cor
  =/  s  u.s
  ?^  cry.s  (vgot-read key s body)
  =+  ;;([size=@ud mime=@t mod=@ud off=@ud data=octs] body)
  =?  mime  =('' mime)  (guess-mime name.s)
  ?:  started.s  (deliver key s off data)
  =/  end  ?~(lim.s size (min size u.lim.s))
  ?:  &((gte off end) !=(0 size))
    (abort-stream key s 'range not satisfiable')
  =.  s  s(end end, started &)
  =.  serves  (~(put by serves) key s)
  =.  cor  (start-stream s off size mime (from-unix mod) %id)
  (deliver key s off data)
::
++  deliver
  |=  [key=[ship @uv] s=serve off=@ud data=octs]
  ^+  cor
  =/  n  (min p.data (sub end.s (min end.s off)))
  =/  piece=octs  [n (end [3 n] q.data)]
  ::  a peer stream's slot frees up when the peer acks the data
  ?:  &(?=(%peer -.to.s) !=(0 n))
    (send-piece s off piece)
  =?  cor  !=(0 n)  (send-piece s off piece)
  =.  serves  (~(put by serves) key s(out ?:(=(0 out.s) 0 (dec out.s))))
  (pump key)
::
::  +start-stream: headers for a stream.  No content-length: vere
::  replaces it with the size of the (empty) first frame.
::
++  start-stream
  |=  [s=serve off=@ud size=@ud mime=@t mod=@da =enc]
  ^+  cor
  =/  len  (sub end.s (min end.s off))
  ?-    -.to.s
      %peer
    (send ship.to.s [%head id.to.s size mime enc mod off len] ~)
  ::
      %http
    =/  hed  (file-headers name.s mime dl.s enc)
    =/  code  ?:(partial.s 206 200)
    =?  hed  &(partial.s !=(0 len))
      (snoc hed ['content-range' (content-range off len size)])
    (emit %give %fact ~[/http-response/[rid.to.s]] %http-response-header !>([code hed]))
  ==
::
::
::  +|  peers
::
++  send
  |=  [who=ship msg=peer tag=atag]
  ^+  cor
  =.  acks  (~(put by acks) who (~(put to (~(gut by acks) who ~)) tag))
  %-  emit
  [%pass /peer/(scot %p who) %agent [who dap.bowl] %poke %sovnas-peer !>(msg)]
::
++  on-ack
  |=  [who=ship err=(unit tang)]
  ^+  cor
  =/  had  (~(get by peers) who)
  =.  peers  (~(put by peers) who =(~ err))
  =?  cor  !=(had `=(~ err))  give-state
  =/  q  (~(gut by acks) who ~)
  ?:  =(~ q)  cor
  =/  nx  ~(get to q)
  =/  tag=atag  p.nx
  =.  acks  (~(put by acks) who q.nx)
  ?~  tag  cor
  ?-  -.tag
    %serve  (serve-ack [who id.tag] err)
    %up     (up-ack id.tag err)
  ==
::
++  up-ack
  |=  [id=@uv err=(unit tang)]
  ^+  cor
  ?~  err  cor
  =/  w  (~(get by waits) id)
  ?~  w  cor
  ?.  ?=(%up -.wait.u.w)  cor
  =.  waits  (~(del by waits) id)
  (respond-json rid.wait.u.w 502 (ok-json | 'the remote ship rejected the upload'))
::
::  +ask: send a request to another ship and remember who's waiting
::
++  ask
  |=  [who=ship w=wait mk=$-(@uv peer)]
  ^+  cor
  =^  id  cor  new-id
  =.  waits  (~(put by waits) id [who w])
  =.  cor  (timer id (wait-rid w) ?:(?=(%dl -.w) ~m2 ~s45))
  (send who (mk id) ~)
::
++  wait-rid
  |=  w=wait
  ^-  @ta
  ?-  -.w
    %ls  rid.w
    %op  rid.w
    %dl  rid.w
    %up  rid.w
  ==
::
++  timer
  |=  [id=@uv rid=@ta d=@dr]
  ^+  cor
  (emit %pass /timeout/(scot %uv id)/[rid] %arvo %b %wait (add now.bowl d))
::
++  on-timeout
  |=  [id=@uv rid=@ta]
  ^+  cor
  =/  w  (~(get by waits) id)
  ?~  w  cor
  ?.  =(rid (wait-rid wait.u.w))  cor
  ?:  &(?=(%dl -.wait.u.w) started.wait.u.w)  cor
  =.  waits  (~(del by waits) id)
  =.  cor  (send host.u.w [%halt id] ~)
  (fail-wait wait.u.w 504 (rap 3 (scot %p host.u.w) ' did not respond' ~))
::
++  fail-wait
  |=  [w=wait code=@ud msg=@t]
  ^+  cor
  ?-  -.w
    %ls  (respond-json rid.w code (ok-json | msg))
    %op  (respond-json rid.w code (ok-json | msg))
    %up  (respond-json rid.w code (ok-json | msg))
    %dl  ?:(started.w (kick-http rid.w) (respond-text rid.w code msg))
  ==
::
++  finish
  |=  [to=dest ok=? msg=@t]
  ^+  cor
  ?-  -.to
    %http  (respond-json rid.to ?:(ok 200 400) (ok-json ok msg))
    %peer  (send ship.to [%result id.to ok msg] ~)
  ==
::
++  on-peer
  |=  [who=ship msg=peer]
  ^+  cor
  ?-  -.msg
    %hello    (send who [%offers (offers-for who)] ~)
    %ls       (peer-ls who id.msg loc.msg)
    %read     (peer-read who +.msg)
    %halt     cor(serves (~(del by serves) [who id.msg]))
    %mkdir    (peer-op who id.msg %mkdir loc.msg ~)
    %rm       (peer-op who id.msg %rm loc.msg ~)
    %mv       (peer-op who id.msg %mv from.msg `to.msg)
  ::
      %write
    =,  msg
    ?.  (can-edit who loc |)
      (send who [%result id | 'permission denied'] ~)
    (up-chunk [who id] [%peer who id] loc name off size real mime enc data)
  ::
      %offers
    =.  offers  (~(put by offers) who offers.msg)
    =.  peers  (~(put by peers) who &)
    give-state
  ::
    %listing  (got-listing who +.msg)
    %head     (got-head who +.msg)
    %data     (got-data who +.msg)
    %result   (got-result who +.msg)
  ==
::  +access: the best role a ship holds over a location
::
++  access
  |=  [who=ship l=loc]
  ^-  (unit perm)
  ?:  =(our.bowl who)  `%owner
  ?.  (good-pax pax.l)  ~
  =/  best=(unit perm)  ~
  =/  ss  ~(tap by shares)
  |-
  ?~  ss  best
  =/  [sl=loc s=share]  i.ss
  =/  r  (~(get by who.s) who)
  ?.  &(?=(^ r) =(vol.sl vol.l) (is-prefix pax.sl pax.l))
    $(ss t.ss)
  $(ss t.ss, best ?:(|(=(`%editor best) =(`%editor r)) `%editor `%viewer))
::  +can-edit: editors may change things inside a share; with .strict,
::  not the shared item itself
::
++  can-edit
  |=  [who=ship l=loc strict=?]
  ^-  ?
  ?:  =(our.bowl who)  &
  ?.  (good-pax pax.l)  |
  %+  lien  ~(tap by shares)
  |=  [sl=loc s=share]
  ?&  =(vol.sl vol.l)
      =(`%editor (~(get by who.s) who))
      (is-prefix pax.sl pax.l)
      |(!strict (lth (lent pax.sl) (lent pax.l)))
  ==
::
++  offers-for
  |=  who=ship
  ^-  (list offer)
  %+  murn  ~(tap by shares)
  |=  [l=loc s=share]
  ^-  (unit offer)
  =/  r  (~(get by who.s) who)
  ?~  r  ~
  `[l u.r dir.s (last-name pax.l)]
::
++  peer-ls
  |=  [who=ship id=@uv l=loc]
  ^+  cor
  =/  a  (access who l)
  ?~  a  (send who [%result id | 'access denied'] ~)
  =/  r=role  ?:(?=(%viewer u.a) %viewer %editor)
  ?-    vol.l
      %ship
    =/  sub  (~(dip tr files) pax.l)
    ?~  sub  (send who [%result id | 'not found'] ~)
    (send who [%listing id r ~(ls tr u.sub)] ~)
  ::
      %host
    ?.  live.host  (send who [%result id | 'host disk is offline'] ~)
    (host-ls [%peer-ls who id r] pax.l)
  ==
::
++  peer-read
  |=  [who=ship id=@uv l=loc off=@ud len=(unit @ud)]
  ^+  cor
  ?~  (access who l)  (send who [%result id | 'access denied'] ~)
  =/  key  [who id]
  =/  lim  (bind len |=(n=@ud (add off n)))
  ?-    vol.l
      %host
    ?.  live.host  (send who [%result id | 'host disk is offline'] ~)
    =.  serves  (~(put by serves) key [[%peer who id] l off lim 0 0 | '' | | ~])
    (pump key)
  ::
      %ship
    =/  n  (~(get tr files) pax.l)
    ?.  ?=([~ %file *] n)  (send who [%result id | 'not found'] ~)
    =*  m  meta.u.n
    ::  gzipped files always go whole
    =/  o  ?:(?=(%gz enc.m) 0 (min off stored.m))
    =/  e  ?:(|(?=(%gz enc.m) ?=(~ lim)) stored.m (min stored.m u.lim))
    =/  e  (max o e)
    =.  serves  (~(put by serves) key [[%peer who id] l o `e e 0 & '' | | ~])
    =.  cor  (send who [%head id stored.m mime.m enc.m mod.m o (sub e o)] ~)
    (pump key)
  ==
::
++  peer-op
  |=  [who=ship id=@uv =op l=loc nu=(unit loc)]
  ^+  cor
  =/  ok=?
    ?-  op
      %mkdir  (can-edit who [vol.l (parent pax.l)] |)
      %rm     (can-edit who l &)
      %mv     ?&  ?=(^ nu)
                  (can-edit who l &)
                  (can-edit who [vol.u.nu (parent pax.u.nu)] |)
              ==
    ==
  ?.  ok  (send who [%result id | 'permission denied'] ~)
  (do-op [%peer who id] op l nu)
::
++  got-listing
  |=  [who=ship id=@uv =role ents=(list entry)]
  ^+  cor
  =/  w  (~(get by waits) id)
  ?~  w  cor
  ?.  &(=(who host.u.w) ?=(%ls -.wait.u.w))  cor
  =.  waits  (~(del by waits) id)
  (respond-json rid.wait.u.w 200 (listing-json role ents))
::
++  got-head
  |=  [who=ship id=@uv size=@ud mime=@t =enc mod=@da off=@ud len=@ud]
  ^+  cor
  =/  w  (~(get by waits) id)
  ?~  w  (send who [%halt id] ~)
  ?.  &(=(who host.u.w) ?=(%dl -.wait.u.w))  cor
  =/  d  wait.u.w
  ?>  ?=(%dl -.d)
  =/  part  &(partial.d ?=(%id enc) !=(0 len))
  =/  hed  (file-headers name.d mime dl.d enc)
  =?  hed  part  (snoc hed ['content-range' (content-range off len size)])
  =.  cor
    %-  emit
    [%give %fact ~[/http-response/[rid.d]] %http-response-header !>([?:(part 206 200) hed])]
  ?:  =(0 len)
    =.  waits  (~(del by waits) id)
    (kick-http rid.d)
  =.  waits  (~(put by waits) id [who d(at off, left len, started &)])
  cor
::
++  got-data
  |=  [who=ship id=@uv off=@ud data=octs]
  ^+  cor
  =/  w  (~(get by waits) id)
  ?~  w  cor
  ?.  =(who host.u.w)  cor
  =/  d  wait.u.w
  ?.  &(?=(%dl -.d) started.d)  cor
  ?.  =(off at.d)
    ::  never pass along a gap; the stream is broken
    ~&  [%sovnas %stream-gap host=who want=at.d got=off]
    =.  waits  (~(del by waits) id)
    =.  cor  (send who [%halt id] ~)
    (kick-http rid.d)
  =.  cor
    (emit %give %fact ~[/http-response/[rid.d]] %http-response-data !>(`data))
  =/  left  (sub left.d (min left.d p.data))
  ?.  =(0 left)
    =.  waits  (~(put by waits) id [who d(at (add at.d p.data), left left)])
    cor
  =.  waits  (~(del by waits) id)
  (kick-http rid.d)
::
++  got-result
  |=  [who=ship id=@uv ok=? msg=@t]
  ^+  cor
  =/  w  (~(get by waits) id)
  ?~  w  cor
  ?.  =(who host.u.w)  cor
  =.  waits  (~(del by waits) id)
  =/  d  wait.u.w
  ?-  -.d
    %ls  (respond-json rid.d 400 (ok-json | msg))
    %op  (respond-json rid.d ?:(ok 200 400) (ok-json ok msg))
    %up  (respond-json rid.d ?:(ok 200 400) (ok-json ok msg))
    %dl  ?:(started.d (kick-http rid.d) (respond-text rid.d 404 msg))
  ==
::
::  +|  daemon
::
++  dsend
  |=  [p=dpend r=dreq]
  ^+  cor
  =/  id  nonce
  =.  dpends  (~(put by dpends) id p)
  =.  nonce  +(nonce)
  (emit %pass /lick %arvo %l %spit /sovnas %sovnas [%req id r])
::
++  on-lick
  |=  [=mark noun=*]
  ^+  cor
  ?+    mark  ~&(sovnas+lick-mark+mark cor)
      %connect
    =.  token.host  (new-token %daemon)
    (emit hello)
  ::
      %disconnect  daemon-down
      %error       cor                   ::  no daemon attached
  ::
      %sovnas
    =/  m  ((soft dres) noun)
    ?~  m  ~&(%sovnas-bad-daemon-message cor)
    ?-    -.u.m
        %info
      =,  u.m
      =.  host  [& root free total ver port token.host]
      =.  cor  give-state
      vault-probe
    ::
        %changed
      ?:  on.vault  cor
      (give-changed our.bowl [%host (cord-to-pax p.u.m)])
      %res      (on-dres id.u.m ok.u.m body.u.m)
    ==
  ==
::
++  daemon-down
  ^+  cor
  =.  live.host  |
  =/  ds  ~(tap by dpends)
  =.  dpends  ~
  =.  vups.vault  ~
  =.  cor  give-state
  =.  cor
    |-
    ?~  ds  cor
    $(ds t.ds, cor (dpend-fail q.i.ds 'host disk disconnected'))
  ::  an encryption pass starts over when the daemon is back
  =?  mig.vault  &(?=(^ mig.vault) !fin.u.mig.vault)  `new-mig
  cor
::
++  dpend-fail
  |=  [p=dpend msg=@t]
  ^+  cor
  ?-  -.p
    %ls       (respond-json rid.p 502 (ok-json | msg))
    %html     (respond-text rid.p 502 msg)
    %op       (finish to.p | msg)
    %peer-ls  (send ship.p [%result id.p | msg] ~)
    %find     (respond-json rid.p 502 (ok-json | msg))
    %df       cor
    %job      (job-fail id.p msg)
  ::
      %read
    =/  s  (~(get by serves) key.p)
    ?~  s  cor
    (abort-stream key.p u.s msg)
  ::
    %write    (finish to.p | msg)
  ::
      %vault
    ?~  rid.p
      ?.  &(=(%info step.p) on.vault)  cor
      =.  lock.vault  (rap 3 'cannot read the vault file: ' msg ~)
      give-state
    (respond-json u.rid.p 502 (ok-json | msg))
  ::
      %vhead
    =/  s  (~(get by serves) key.p)
    ?~  s  cor
    (abort-stream key.p u.s msg)
  ::
      %vop
    =.  cor  vault-resync
    (finish to.p | msg)
  ::
      %vjob
    =.  cor  vault-resync
    (job-fail id.p msg)
  ::
    %vwrite  (finish to.p | msg)
    %vfind   (respond-json rid.p 502 (ok-json | msg))
    %mig     (mig-fail step.p msg)
    %vfix    vault-resync
  ==
::
++  on-dres
  |=  [id=@ud ok=? body=*]
  ^+  cor
  =/  p  (~(get by dpends) id)
  ?~  p  cor
  =.  dpends  (~(del by dpends) id)
  ?.  ok
    (dpend-fail u.p ?@(body ;;(@t body) 'daemon error'))
  ?-    -.u.p
    %ls       (respond-json rid.u.p 200 (listing-json %owner (xdents body)))
    %html     (pub-page rid.u.p token.u.p sub.u.p (xdents body))
    %peer-ls  (send ship.u.p [%listing id.u.p role.u.p (xdents body)] ~)
    %read     (got-read key.u.p body)
    %df       cor
    %job      (job-res id.u.p body 0)
    %vjob     (job-res id.u.p body iv.u.p)
    %vhead    (vgot-head key.u.p body)
    %vault    (vault-res step.u.p rid.u.p body)
    %mig      (mig-res step.u.p body)
    %vfix     cor
  ::
      %vop
    =*  q  u.p
    =.  ivs.vault
      ?-  op.q
        %mkdir  (~(put by ivs.vault) dst.q iv.q)
        %rm     (ivs-move src.q ~)
        %mv     (ivs-move src.q `dst.q)
      ==
    =.  cor  (fix-shares [op loc nu]:q)
    =.  cor  (finish to.q & (last-name pax:(fall nu.q loc.q)))
    =.  cor  (give-changed our.bowl [%host (parent pax.loc.q)])
    ?~  nu.q  cor
    (give-changed our.bowl [%host (parent pax.u.nu.q)])
  ::
      %vwrite
    =/  res  ;;([done=? idx=@ud] body)
    ?.  done.res  (finish to.u.p & '')
    =.  cor  (finish to.u.p & (snag idx.res names.u.p))
    (give-changed our.bowl [%host dir.u.p])
  ::
      %vfind
    =/  qt  (trip q.u.p)
    =/  hits=(list [pax entry])
      %+  murn  (vwalk body)
      |=  [dsk=pax pla=pax enc=? v=vent]
      ^-  (unit [pax entry])
      ?.  enc  ~
      =/  nm  (rear pla)
      ?~  (find qt (cass (trip nm)))  ~
      `[pla (ventry nm v)]
    (respond-json rid.u.p 200 (search-json %host (scag 200 hits)))
  ::
      %op
    =/  name  ?@(body ;;(@t body) '')
    =.  cor  (fix-shares [op loc nu]:u.p)
    =.  cor  (finish to.u.p & name)
    =.  cor  (give-changed our.bowl [%host (parent pax.loc.u.p)])
    ?.  ?=([~ *] nu.u.p)  cor
    (give-changed our.bowl [%host (parent pax.u.nu.u.p)])
  ::
      %write
    =/  res  ;;([done=? fp=@t] body)
    ?.  done.res  (finish to.u.p & '')
    =/  pp  (cord-to-pax fp.res)
    =.  cor  (finish to.u.p & (last-name pp))
    (give-changed our.bowl [%host (parent pp)])
  ::
      %find
    =/  hits
      %+  turn  ;;((list [@t ? @ud @ud @t]) body)
      |=  [p=@t d=? s=@ud m=@ud t=@t]
      ^-  [pax entry]
      =/  pp  (cord-to-pax p)
      [pp (last-name pp) d s (from-unix m) t]
    (respond-json rid.u.p 200 (search-json %host hits))
  ==
::
++  dents
  |=  body=*
  ^-  (list entry)
  %+  turn  ;;((list [@t ? @ud @ud @t]) body)
  |=  [name=@t dir=? size=@ud mod=@ud mime=@t]
  [name dir size (from-unix mod) mime]
::
::  +|  the encrypted host disk
::
::    With encryption on, sovnasd only ever holds ciphertext under
::    encrypted names (docs/encryption.md).  Every host path is
::    translated here: each part of a path is sealed with the IV of
::    the folder it's in, and we cache folder IVs by disk path in
::    ivs.vault.  The volume key lives only in our state; the vault
::    file on disk holds it wrapped under the recovery key and under
::    this ship's Jael key.
::
++  vkeys  (vol-keys:sc vk.vault)
++  trash-dsk  `pax`~['.sovnas-trash']
++  unencrypted  'application/x-sovnas-unencrypted'
::  +vok: sovnasd 1.2 added what an encrypted disk needs
::
++  vok
  ^-  ?
  =/  v  (rush ver.host ;~(plug dem ;~(pfix dot dem) ;~(pfix dot dem)))
  ?~  v  |
  |((gth -.u.v 1) &(=(1 -.u.v) (gte +<.u.v 2)))
::  +vbusy: why the encrypted host disk can't be used now, or ''
::
++  vbusy
  ^-  @t
  ?.  on.vault  ''
  ?.  =('' lock.vault)  lock.vault
  ?:  =(0 vk.vault)  'the host disk is locked; unlock it with your recovery key in Settings'
  ?:  &(?=(^ mig.vault) !fin.u.mig.vault)
    'the host disk is being encrypted; try again when that finishes'
  ''
::  +vls-ok: listing works while encrypting, too
::
++  vls-ok  &(on.vault !=(0 vk.vault) =('' lock.vault))
::
++  rand
  |=  [n=@ud salt=@]
  ^-  [@ _cor]
  :-  (end [3 n] (shas %sovnas-rand (mix salt (mix eny.bowl nonce))))
  cor(nonce +(nonce))
::
++  our-ring
  ^-  (unit [life=@ud ring=@])
  %-  mole  |.
  =/  l=@ud  .^(@ud %j /(scot %p our.bowl)/life/(scot %da now.bowl)/(scot %p our.bowl))
  [l .^(@ %j /(scot %p our.bowl)/vein/(scot %da now.bowl)/(scot %ud l))]
::
++  ship-open
  |=  box=octs
  ^-  (unit @)
  =/  r  our-ring
  ?~  r  ~
  (open-vault:sc 2 (ship-kek:sc ring.u.r) box)
::  +vname: a name as stored in a folder with this IV, [disk full]
::
++  vname
  |=  [kn=@ iv=@ n=@t]
  ^-  [@t @t]
  =/  e  (disk-name:sc (seal-name:sc kn iv n))
  ?-(-.e %& [p.e ''], %| [disk.p.e full.p.e])
::  +vnames: names to try for n: n, then n (1), n (2)... if .many
::
++  vnames
  |=  [n=@t many=?]
  ^-  (list @t)
  ?.  many  ~[n]
  [n (turn (gulf 1 40) |=(i=@ud (bump-name n i)))]
::
++  vcands
  |=  [iv=@ n=@t many=?]
  ^-  (list [@t @t])
  =/  kn  name:vkeys
  (turn (vnames n many) |=(m=@t (vname kn iv m)))
::  +vpath-at: where plaintext path .p under the folder at disk path
::  .top is on disk: its disk path, the full encoded name of its last
::  part if that's long ('' if not), and the IV of the folder it's in
::  (for p ~, the folder's own).  ~ if a folder on the way is unknown.
::
++  vpath-at
  |=  [top=pax p=pax]
  ^-  (unit [dsk=pax full=@t iv=@])
  =/  iv  (~(get by ivs.vault) top)
  ?~  iv  ~
  ?~  p  `[top '' u.iv]
  =/  kn  name:vkeys
  =/  d  top
  =/  i  u.iv
  |-
  =/  [dn=@t full=@t]  (vname kn i i.p)
  =/  here  (snoc d dn)
  ?~  t.p  `[here full i]
  =/  nx  (~(get by ivs.vault) here)
  ?~  nx  ~
  $(p t.p, d here, i u.nx)
::
++  vpath  |=(p=pax (vpath-at ~ p))
::  +vdir: a plaintext folder's disk path and its own IV
::
++  vdir
  |=  p=pax
  ^-  (unit [dsk=pax iv=@])
  =/  v  (vpath p)
  ?~  v  ~
  ?~  p  `[dsk.u.v iv.u.v]
  =/  iv  (~(get by ivs.vault) dsk.u.v)
  ?~  iv  ~
  `[dsk.u.v u.iv]
::  +ivs-move: folders under disk path .a moved to .b, or went (~)
::
++  ivs-move
  |=  [a=pax b=(unit pax)]
  ^+  ivs.vault
  =/  n  (lent a)
  %-  ~(gas by *(map pax @))
  %+  murn  ~(tap by ivs.vault)
  |=  [k=pax v=@]
  ^-  (unit [pax @])
  ?.  =(a (scag n k))  `[k v]
  ?~  b  ~
  `[(weld u.b (slag n k)) v]
::
::  a row of an %lsv or %walkv answer; for %walkv, .name is the disk
::  path relative to where the walk started
::
+$  vent  [name=@t full=@t dir=? size=@ud mod=@ud sub=(unit @)]
::
++  ventry
  |=  [n=@t v=vent]
  ^-  entry
  :*  n  dir.v
      ?:(dir.v 0 (fall (plain-size:sc 16 size.v) (sub size.v (min size.v head-len:sc))))
      (from-unix mod.v)
      ?:(dir.v '' (guess-mime n))
  ==
::  +vdents: a listing with names decrypted.  Anything that isn't
::  encrypted is listed as it is, marked as such.
::
++  vdents
  |=  body=*
  ^-  (list entry)
  =/  r  ((soft ,[(unit @) (list vent)]) body)
  ?~  r  (dents body)
  =/  kn  name:vkeys
  =/  iv  -.u.r
  %+  turn  +.u.r
  |=  v=vent
  ^-  entry
  =/  n=(unit @t)
    ?~  iv  ~
    (open-name:sc kn u.iv ?:(=('' full.v) name.v full.v))
  ?~  n  [name.v dir.v size.v (from-unix mod.v) unencrypted]
  (ventry u.n v)
::  +xdents: a listing, whichever kind
::
++  xdents  |=(body=* ?.(on.vault (dents body) (vdents body)))
::  +vwalk: a %walkv answer, parents first, with plaintext paths
::  relative to where the walk started.  .enc says whether the entry
::  itself is encrypted; the rest keep their names as they are.
::
++  vwalk
  |=  body=*
  ^-  (list [dsk=pax pla=pax enc=? v=vent])
  =/  r  ;;([(unit @) (list vent)] body)
  =/  kn  name:vkeys
  =|  seen=(map pax [pla=pax iv=(unit @)])
  =/  es  +.r
  =|  out=(list [dsk=pax pla=pax enc=? v=vent])
  |-
  ?~  es  (flop out)
  =/  dsk  (cord-to-pax name.i.es)
  ?~  dsk  $(es t.es)
  =/  par  (snip `pax`dsk)
  =/  pi=[pla=pax iv=(unit @)]
    ?~  par  [~ -.r]
    (~(gut by seen) par [par ~])
  =/  raw  (rear dsk)
  =/  n=(unit @t)
    ?~  iv.pi  ~
    (open-name:sc kn u.iv.pi ?:(=('' full.i.es) raw full.i.es))
  =/  pla  (snoc pla.pi (fall n raw))
  =?  seen  dir.i.es  (~(put by seen) dsk [pla ?~(n ~ sub.i.es)])
  $(es t.es, out [[dsk pla ?=(^ n) i.es] out])
::
::  +host-ls: list a host folder, for whoever .p is
::
++  host-ls
  |=  [p=dpend l=pax]
  ^+  cor
  ?.  on.vault  (dsend p [%ls (pax-to-cord l)])
  ?.  vls-ok  (dpend-fail p vbusy)
  =/  v  (vpath l)
  ?~  v  (dpend-fail p 'not found')
  (dsend p [%lsv (pax-to-cord dsk.u.v)])
::
::  +vault-probe: what's on the disk?  Each time the daemon connects.
::
++  vault-probe
  ^+  cor
  ?:  vok  (dsend [%vault %info ~] [%vault ~])
  ?.  on.vault  cor
  =.  lock.vault  'update sovnasd on your host to 1.2 or newer; this host disk is encrypted'
  give-state
::
++  vault-res
  |=  [step=?(%info %put %root %trash %sync) rid=(unit @ta) body=*]
  ^+  cor
  ?-    step
      %info
    =+  ;;([v=(unit octs) riv=(unit @) tiv=(unit @)] body)
    ?~  v
      ?.  on.vault  cor
      ::  the daemon serves another folder now, a plain one.  Keep the
      ::  key, in case it comes back to the encrypted one.
      ?.  =(root.host root.vault)
        =.  vault  vault(on |, lock '', mig ~, ivs ~)
        give-state
      ::  the vault file is gone from this folder; the owner decides
      =.  lock.vault  'the vault file is missing from the host disk'
      give-state
    =/  vs  (vault-slots:sc u.v)
    ?~  vs
      =.  vault  vault(on &, lock 'the vault file on the host disk is damaged')
      give-state
    ::  someone else's vault? (the root moved to another one)
    =?  vk.vault  !=(vid.u.vs vid.vault)  0
    =.  vault  vault(on &, vid vid.u.vs, box u.v, lock '', root root.host)
    =?  vk.vault  =(0 vk.vault)  (fall (ship-open u.v) 0)
    ?:  =(0 vk.vault)  give-state                   ::  locked
    ?~  riv
      =.  lock.vault  'the root of the host disk has lost its .sovnas-diriv'
      give-state
    =.  ivs.vault  (~(put by ivs.vault) ~ u.riv)
    =?  ivs.vault  ?=(^ tiv)  (~(put by ivs.vault) trash-dsk u.tiv)
    ::  a key for this ship's current life, after a rekey
    =.  cor  ship-slot
    =^  niv  cor  (rand 16 %iv)
    =?  cor  ?=(~ tiv)  (dsend [%vault %trash ~] [%setiv '/.sovnas-trash' niv])
    =.  cor  (dsend [%vault %sync ~] [%walkv '/' &])
    ::  an encryption pass cut short by a disconnect starts over
    =.  cor  give-state
    =/  mu  mig.vault
    ?.  &(?=(^ mu) !fin.u.mu)  cor
    =.  mig.vault  ~
    mig-start
  ::
      %put
    ?~  rid  cor
    ?.  on.vault
      ::  setting up: give the root an IV
      =^  niv  cor  (rand 16 %iv)
      (dsend [%vault %root rid] [%setiv '/' niv])
    ::  a new recovery key
    =.  cor  (respond-json u.rid 200 (ok-json & ''))
    give-state
  ::
      %root
    =.  ivs.vault  (~(put by ivs.vault) ~ ;;(@ body))
    =^  niv  cor  (rand 16 %iv)
    (dsend [%vault %trash rid] [%setiv '/.sovnas-trash' niv])
  ::
      %trash
    =.  ivs.vault  (~(put by ivs.vault) trash-dsk ;;(@ body))
    ?~  rid  cor
    ?:  on.vault
      ::  the vault file was put back
      =.  lock.vault  ''
      =.  cor  (respond-json u.rid 200 (ok-json & ''))
      vault-probe
    =/  w  want.vault
    ?~  w  (respond-json u.rid 400 (ok-json | 'setup was cancelled'))
    =.  vault  vault(on &, vk vk.u.w, vid vid.u.w, want ~, lock '', root root.host)
    =.  cor  (respond-json u.rid 200 (ok-json & ''))
    mig-start
  ::
      %sync
    =/  keep=(list [pax @])
      %+  murn  `(list pax)`~[~ trash-dsk]
      |=(k=pax (bind (~(get by ivs.vault) k) |=(v=@ [k v])))
    =.  ivs.vault
      %-  ~(gas by (~(gas by *(map pax @)) keep))
      %+  murn  (vwalk body)
      |=  [dsk=pax pla=pax enc=? v=vent]
      ^-  (unit [pax @])
      ?.  &(enc dir.v ?=(^ sub.v))  ~
      `[dsk u.sub.v]
    cor
  ==
::  +vault-resync: reload folder IVs (after something failed)
::
++  vault-resync
  ^+  cor
  ?.  &(live.host vls-ok)  cor
  (dsend [%vault %sync ~] [%walkv '/' &])
::  +ship-slot: make sure the vault opens with this ship's current key
::
++  ship-slot
  ^+  cor
  =/  r  our-ring
  ?~  r  cor
  =/  vs  (vault-slots:sc box.vault)
  ?~  vs  cor
  ?^  (find ~[[2 life.u.r]] slots.u.vs)  cor
  =/  nb  (vault-put:sc box.vault vk.vault 2 life.u.r (ship-kek:sc ring.u.r))
  ?~  nb  cor
  =.  box.vault  u.nb
  (dsend [%vault %put ~] [%put-vault u.nb])
::
::  +vault-op: the owner's encryption settings
::
++  vault-op
  |=  [rid=@ta kind=@t o=(map @t json)]
  ^+  cor
  ?:  =('vault-start' kind)
    ?:  &(on.vault !=('' vbusy))  (respond-json rid 400 (ok-json | vbusy))
    ?.  |(on.vault &(live.host vok))
      (respond-json rid 400 (ok-json | 'connect sovnasd 1.2 or newer on your host first'))
    =^  vk  cor  (rand 32 %vk)
    =^  rk  cor  (rand 32 %rk)
    =^  vid  cor  (rand 16 %vid)
    =.  want.vault  `[?:(on.vault vk.vault vk) rk ?:(on.vault vid.vault vid)]
    (respond-json rid 200 (ok-json & (en-recovery:sc rk)))
  ?:  =('vault-cancel' kind)
    =.  want.vault  ~
    (ok-req rid)
  ?:  =('vault-confirm' kind)
    =/  w  want.vault
    ?~  w  (respond-json rid 400 (ok-json | 'nothing to confirm'))
    =/  [vk=@ rk=@ vid=@]  u.w
    =/  txt  (trip (en-recovery:sc rk))
    =/  end  (crip (slag (sub (lent txt) 5) txt))
    =/  got  (crip (cuss (skip (trip (jstr o 'last')) |=(c=@tD |(=(' ' c) =('-' c))))))
    ?.  =(end got)
      (respond-json rid 400 (ok-json | 'that is not how your recovery key ends'))
    ?:  on.vault
      ::  replace the recovery key; the files don't change
      ?.  =('' vbusy)  (respond-json rid 400 (ok-json | vbusy))
      =/  nb  (vault-put:sc box.vault vk.vault 1 0 (recovery-kek:sc rk))
      ?~  nb  (respond-json rid 500 (ok-json | 'the vault file is damaged'))
      =.  vault  vault(box u.nb, want ~)
      (dsend [%vault %put `rid] [%put-vault u.nb])
    ?.  &(live.host vok)
      (respond-json rid 400 (ok-json | 'connect sovnasd 1.2 or newer on your host first'))
    =/  r  our-ring
    =/  slots=(list [@ud @ud @])
      :-  [1 0 (recovery-kek:sc rk)]
      ?~(r ~ [2 life.u.r (ship-kek:sc ring.u.r)]~)
    =/  box  (seal-vault:sc vid vk slots)
    =.  vault  vault(box box, ivs ~)
    (dsend [%vault %put `rid] [%put-vault box])
  ?:  =('vault-unlock' kind)
    ?.  &(on.vault =(0 vk.vault))  (respond-json rid 400 (ok-json | 'the host disk is not locked'))
    =/  rk  (de-recovery:sc (jstr o 'key'))
    ?~  rk
      (respond-json rid 400 (ok-json | 'that is not a valid recovery key; check it for typos'))
    =/  vk  (open-vault:sc 1 (recovery-kek:sc u.rk) box.vault)
    ?~  vk
      (respond-json rid 400 (ok-json | 'that recovery key does not open this host disk'))
    =.  vk.vault  u.vk
    =.  cor  (respond-json rid 200 (ok-json & ''))
    ::  wrap the key for this ship again, then load folder IVs
    =.  cor  ship-slot
    vault-probe
  ?:  =('vault-restore' kind)
    ?.  &(on.vault !=(0 vk.vault) live.host vok)  (bad-req rid)
    =.  cor  (dsend [%vault %put ~] [%put-vault box.vault])
    =^  niv  cor  (rand 16 %iv)
    (dsend [%vault %root `rid] [%setiv '/' niv])
  ?:  =('vault-forget' kind)
    ::  this folder isn't encrypted after all (its vault file is gone)
    ?.  &(on.vault =('the vault file is missing from the host disk' lock.vault))
      (bad-req rid)
    =.  vault  vault(on |, lock '', mig ~, ivs ~)
    =.  cor  give-state
    (ok-req rid)
  ?:  =('vault-encrypt' kind)
    ?.  vls-ok  (bad-req rid)
    ?:  &(?=(^ mig.vault) !fin.u.mig.vault)  (ok-req rid)
    =.  mig.vault  ~
    =.  cor  mig-start
    (ok-req rid)
  ?:  =('vault-dismiss' kind)
    =?  mig.vault  &(?=(^ mig.vault) fin.u.mig.vault)  ~
    =.  cor  give-state
    (ok-req rid)
  (bad-req rid)
::
++  vault-json
  ^-  json
  =,  enjs:format
  %-  pairs
  :~  on+b+on.vault
      locked+b+&(on.vault =(0 vk.vault))
      problem+s+lock.vault
      ok+b+vok
      setup+b+?=(^ want.vault)
    ::
      :-  'mig'
      ?~  mig.vault  ~
      =*  m  u.mig.vault
      %-  pairs
      :~  done+(numb done.m)
          total+(numb total.m)
          left+(numb (add (lent todo.m) ?~(cur.m 0 1)))
          bad+(numb bad.m)
          msg+s+msg.m
          fin+b+fin.m
      ==
  ==
::
::  +|  encrypted streams and uploads
::
::  +vpump: like +pump, for an encrypted host file.  The header comes
::  first (it holds the file key), then whole blocks, decrypted here.
::
++  vpump
  |=  [key=[ship @uv] s=serve]
  ^+  cor
  ?.  =('' vbusy)  (abort-stream key s vbusy)
  ?~  cry.s
    ?:  (gth out.s 0)  cor
    =/  v  (vpath pax.loc.s)
    ?~  v  (abort-stream key s 'not found')
    =.  serves  (~(put by serves) key s(out 1))
    (dsend [%vhead key] [%read (pax-to-cord dsk.u.v) 0 head-len:sc])
  =*  c  u.cry.s
  ?:  (gte off.s end.s)
    ?:  (gth out.s 0)  cor
    (stream-done key s)
  ?:  (gte out.s window)  cor
  =/  bs  (bex lb.c)
  =/  bi  (div off.s bs)
  =/  k  (min (max 1 (div chunk bs)) (sub (div (add end.s (dec bs)) bs) bi))
  =/  at  (block-at:sc lb.c bi)
  =/  len  (min (mul k (add bs tag-len:sc)) (sub sto.c (min sto.c at)))
  =.  s  s(off (mul (add bi k) bs), out +(out.s))
  =.  serves  (~(put by serves) key s)
  =.  cor  (dsend [%read key] [%read dsk.c at len])
  $
::
++  vgot-head
  |=  [key=[ship @uv] body=*]
  ^+  cor
  =/  s  (~(get by serves) key)
  ?~  s  cor
  =/  s  u.s
  =+  ;;([size=@ud mime=@t mod=@ud off=@ud data=octs] body)
  =/  h  (open-head:sc wrap:vkeys data)
  =/  len=(unit @ud)  ?~(h ~ (plain-size:sc lb.u.h size))
  ?:  |(?=(~ h) ?=(~ len))  (abort-stream key s 'this file does not decrypt')
  =/  v  (vpath pax.loc.s)
  ?~  v  (abort-stream key s 'not found')
  =*  hd  u.h
  =/  nm  (last-name pax.loc.s)
  ::  gzipped files always go whole
  =/  beg  ?:(gz.hd 0 off.s)
  =/  end  ?:(gz.hd u.len ?~(lim.s u.len (min u.len u.lim.s)))
  ?:  &((gte beg end) !=(0 u.len))
    (abort-stream key s 'range not satisfiable')
  =/  bs  (bex lb.hd)
  =.  s
    %=  s
      off      (mul bs (div beg bs))
      end      end
      started  &
      out      0
      partial  &(partial.s !gz.hd)
      cry      `[(pax-to-cord dsk.u.v) fk.hd nonce.hd lb.hd gz.hd beg (nblocks:sc lb.hd u.len) size]
    ==
  =.  serves  (~(put by serves) key s)
  =.  cor  (start-stream s beg u.len (guess-mime nm) (from-unix mod) ?:(gz.hd %gz %id))
  (vpump key s)
::
++  vgot-read
  |=  [key=[ship @uv] s=serve body=*]
  ^+  cor
  ?~  cry.s  cor
  =*  c  u.cry.s
  =+  ;;([size=@ud mime=@t mod=@ud off=@ud data=octs] body)
  =/  bs  (bex lb.c)
  =/  bi  (div (sub off head-len:sc) (add bs tag-len:sc))
  =/  pt  (open-blocks:sc (file-keys:sc fk.c) nonce.c lb.c bi nb.c data)
  ?~  pt
    (abort-stream key s 'this file did not decrypt; it may have been tampered with')
  =/  at  (mul bi bs)
  =/  from  (max at beg.c)
  =/  to  (min end.s (add at p.u.pt))
  =/  n  (sub (max from to) from)
  =/  piece=octs  [n (cut 3 [(sub from at) n] q.u.pt)]
  ::  a peer stream's slot frees up when the peer acks the data
  ?:  &(?=(%peer -.to.s) !=(0 n))
    (send-piece s from piece)
  =?  cor  !=(0 n)  (send-piece s from piece)
  =.  serves  (~(put by serves) key s(out ?:(=(0 out.s) 0 (dec out.s))))
  (pump key)
::  +vseal: encrypt the next piece of a file; the start of a block is
::  held back until the rest of it arrives, unless this is the end
::
++  vseal
  |=  [up=vup data=octs last=?]
  ^-  [octs vup]
  =/  bs  (bex 16)
  =/  buf=octs  (cat-octs:sc ~[rest.up data])
  =/  take  ?:(last p.buf (mul bs (div p.buf bs)))
  =/  blk  (div (sub got.up p.rest.up) bs)
  =/  body
    (seal-blocks:sc (file-keys:sc fk.up) nonce.up 16 blk last [take (end [3 take] q.buf)])
  =/  hed=octs
    ?.  =(0 sto.up)  [0 0]
    (seal-head:sc wrap:vkeys 16 gz.up nonce.up fk.up)
  =/  out  (cat-octs:sc ~[hed body])
  :-  out
  up(got (add got.up p.data), sto (add sto.up p.out), rest [(sub p.buf take) (rsh [3 take] q.buf)])
::
++  new-vup
  |=  gz=?
  ^-  [vup _cor]
  =^  fk  cor  (rand 32 %fk)
  =^  nc  cor  (rand 16 %nonce)
  [[fk nc gz 0 0 [0 0]] cor]
::
++  vup-chunk
  |=  [key=[ship @uv] to=dest l=loc name=@t off=@ud size=@ud =enc data=octs]
  ^+  cor
  ?.  =('' vbusy)  (finish to | vbusy)
  ?:  ?=(%gz enc)  (finish to | 'compressed uploads cannot go to an encrypted host disk')
  =/  d  (vdir pax.l)
  ?~  d  (finish to | 'folder not found')
  =/  u  (~(get by vups.vault) key)
  ?:  &(?=(~ u) !=(0 off))  (finish to | 'upload not started')
  =^  up=vup  cor  ?^(u [u.u cor] (new-vup |))
  ?.  =(off got.up)
    =.  vups.vault  (~(del by vups.vault) key)
    (finish to | 'chunk out of order')
  =/  last  =(size (add off p.data))
  =/  at  sto.up
  =^  out  up  (vseal up data last)
  =.  vups.vault
    ?:(last (~(del by vups.vault) key) (~(put by vups.vault) key up))
  ?:  &(!last =(0 p.out))  (finish to & '')
  =/  tmp  (rap 3 '.sovnas-up-' (scot %uv (end [3 6] (sham key))) ~)
  %+  dsend  [%vwrite key to pax.l (vnames name &) last]
  [%wv (pax-to-cord dsk.u.d) tmp at out (stored-size:sc 16 size) (vcands iv.u.d name &)]
::
++  vdo-op
  |=  [to=dest =op l=loc nu=(unit loc)]
  ^+  cor
  ?.  =('' vbusy)  (finish to | vbusy)
  ?~  pax.l  (finish to | 'not on the root')
  =/  v  (vpath pax.l)
  ?~  v  (finish to | 'not found')
  ?-    op
      %mkdir
    =^  iv  cor  (rand 16 %iv)
    %+  dsend  [%vop to op l nu dsk.u.v dsk.u.v iv]
    [%mkdirv (pax-to-cord (snip dsk.u.v)) ~[[(rear dsk.u.v) full.u.v]] iv]
  ::
      %rm
    =/  r  (to-trash dsk.u.v full.u.v (last-name pax.l))
    ?~  r  (finish to | 'the host-disk trash is missing')
    (dsend [%vop to op l nu dsk.u.v trash-dsk 0] u.r)
  ::
      %mv
    ?~  nu  (finish to | 'bad destination')
    ?:  (is-prefix pax.l pax.u.nu)  (finish to | 'cannot move a folder into itself')
    =/  w  (vpath pax.u.nu)
    ?:  |(?=(~ w) ?=(~ pax.u.nu))  (finish to | 'destination folder not found')
    %+  dsend  [%vop to op l nu dsk.u.v dsk.u.w 0]
    :^  %mvv  (pax-to-cord dsk.u.v)  !=('' full.u.v)
    [(pax-to-cord (snip dsk.u.w)) ~[[(rear dsk.u.w) full.u.w]]]
  ==
::  +to-trash: move something into the encrypted trash
::
++  to-trash
  |=  [dsk=pax full=@t name=@t]
  ^-  (unit dreq)
  =/  tiv  (~(get by ivs.vault) trash-dsk)
  ?~  tiv  ~
  =/  tn  (rap 3 (crip (a-co:co (div (sub now.bowl ~1970.1.1) ~s1))) '-' name ~)
  `[%mvv (pax-to-cord dsk) !=('' full) (pax-to-cord trash-dsk) (vcands u.tiv tn &)]
::
::  +|  encrypting what's still plain
::
::    Turning encryption on, or finding plain files later, starts a
::    pass that encrypts each plain file into its encrypted place and
::    then deletes the original.  It plans from the disk itself, so it
::    can start over at any time: anything already encrypted is left
::    alone, and a file encrypted just before a crash is only deleted.
::
++  new-mig  ^-  mig  [~ ~ ~ ~ 0 0 0 '' |]   ::  (a bunt has fin=&)
::
++  mig-start
  ^+  cor
  ?.  &(vls-ok live.host)  cor
  ?:  &(?=(^ mig.vault) !fin.u.mig.vault)  cor
  =.  mig.vault  `new-mig
  =.  cor  give-state
  (dsend [%mig %walk] [%walkv '/' |])
::
++  mig-plan
  |=  [tr=? body=*]
  ^+  cor
  =/  mu  mig.vault
  ?~  mu  cor
  =/  m  u.mu
  =/  top=pax  ?:(tr trash-dsk ~)
  =/  es  (vwalk body)
  ::  what's encrypted already, to pick up after a crash
  =/  have=(map pax @ud)
    %-  ~(gas by *(map pax @ud))
    %+  murn  es
    |=  [dsk=pax pla=pax enc=? v=vent]
    ^-  (unit [pax @ud])
    ?.  &(enc !dir.v)  ~
    `[pla (fall (plain-size:sc 16 size.v) 0)]
  =.  m
    |-
    ?~  es  m
    =/  [dsk=pax pla=pax enc=? v=vent]  i.es
    ?:  enc  $(es t.es)
    =/  src  (weld top dsk)
    ?:  dir.v  $(es t.es, dirs.m [[tr pla] dirs.m], rms.m [src rms.m])
    =/  dst  ?:(=(`size.v (~(get by have) pla)) ~ pla)
    $(es t.es, todo.m [[tr src dst size.v] todo.m], total.m (add total.m size.v))
  =.  mig.vault  `m
  ?.  tr  (dsend [%mig %twalk] [%walkv '/.sovnas-trash' |])
  =.  mig.vault  `m(dirs (flop dirs.m), todo (flop todo.m))
  =.  cor  give-state
  mig-next
::
++  mig-next
  ^+  cor
  ?.  live.host  cor
  =/  mu  mig.vault
  ?~  mu  cor
  =/  m  u.mu
  ?:  fin.m  cor
  ::  folders first
  ?^  dirs.m
    =.  mig.vault  `m(dirs t.dirs.m)
    =/  v  (vpath-at ?:(tr.i.dirs.m trash-dsk ~) dst.i.dirs.m)
    ?~  v  (mig-bad (rap 3 'no folder for ' (pax-to-cord dst.i.dirs.m) ~))
    ?:  (~(has by ivs.vault) dsk.u.v)  mig-next
    =^  niv  cor  (rand 16 %iv)
    =.  ivs.vault  (~(put by ivs.vault) dsk.u.v niv)
    %+  dsend  [%mig %mkdir]
    [%mkdirv (pax-to-cord (snip dsk.u.v)) ~[[(rear dsk.u.v) full.u.v]] niv]
  ::  then files
  ?^  todo.m
    =/  it  i.todo.m
    ?~  dst.it
      ::  encrypted already; drop the original
      =.  mig.vault  `m(todo t.todo.m, cur `[it 0 *vup])
      (dsend [%mig %rm] [%rmv (pax-to-cord src.it) | |])
    =^  up  cor  (new-vup |)
    =.  mig.vault  `m(todo t.todo.m, cur `[it 0 up])
    mig-read
  ::  then the plain folders, now empty
  ?^  rms.m
    =.  mig.vault  `m(rms t.rms.m)
    (dsend [%mig %rmdir] [%rmv (pax-to-cord i.rms.m) | |])
  =.  mig.vault  `m(fin &)
  =.  cor  give-state
  vault-resync
::
++  mig-read
  ^+  cor
  =/  mu  mig.vault
  ?~  mu  cor
  ?~  cur.u.mu  mig-next
  =/  [it=mitem off=@ud *]  u.cur.u.mu
  (dsend [%mig %read] [%read (pax-to-cord src.it) off chunk])
::  +mig-bad: an item failed; note it and go on
::
++  mig-bad
  |=  msg=@t
  ^+  cor
  =/  mu  mig.vault
  ?~  mu  cor
  =/  m  u.mu
  =.  mig.vault  `m(cur ~, bad +(bad.m), msg msg)
  =.  cor  give-state
  mig-next
::
++  mig-res
  |=  [step=?(%walk %twalk %mkdir %head %read %write %rm %rmdir) body=*]
  ^+  cor
  =/  mu  mig.vault
  ?~  mu  cor
  =/  m  u.mu
  ?+    step  mig-next
      %walk   (mig-plan | body)
      %twalk  (mig-plan & body)
  ::
      %read
    ?~  cur.m  mig-next
    =/  [it=mitem o=@ud up=vup]  u.cur.m
    =+  ;;([size=@ud mime=@t mod=@ud off=@ud data=octs] body)
    ?.  =(size size.it)
      (mig-bad (rap 3 (pax-to-cord dst.it) ' changed while it was being encrypted' ~))
    =/  v  (vpath-at ?:(tr.it trash-dsk ~) dst.it)
    ?~  v  (mig-bad (rap 3 'no folder for ' (pax-to-cord dst.it) ~))
    =/  last  =(size (add off p.data))
    ?:  &(!last =(0 p.data))
      (mig-bad (rap 3 (pax-to-cord dst.it) ' changed while it was being encrypted' ~))
    =/  at  sto.up
    =^  out  up  (vseal up data last)
    =.  mig.vault  `m(cur `[it (add off p.data) up])
    =/  tmp  (rap 3 '.sovnas-up-' (scot %uv (end [3 6] (sham src.it))) ~)
    %+  dsend  [%mig %write]
    :*  %wv  (pax-to-cord (snip dsk.u.v))  tmp  at  out
        (stored-size:sc 16 size.it)  (vcands iv.u.v (rear dst.it) &)
    ==
  ::
      %write
    ?~  cur.m  mig-next
    ?.  -:;;([? @ud] body)  mig-read
    (dsend [%mig %rm] [%rmv (pax-to-cord src.it.u.cur.m) | |])
  ::
      %rm
    =/  sz  ?~(cur.m 0 size.it.u.cur.m)
    =.  mig.vault  `m(cur ~, done (add done.m sz))
    =.  cor  give-state
    ::  let the browser see the encrypted file where the plain one was
    =?  cor  &(?=(^ cur.m) !tr.it.u.cur.m ?=(^ dst.it.u.cur.m))
      (give-changed our.bowl [%host (parent dst.it.u.cur.m)])
    mig-next
  ==
::
++  mig-fail
  |=  [step=?(%walk %twalk %mkdir %head %read %write %rm %rmdir) msg=@t]
  ^+  cor
  =/  mu  mig.vault
  ?~  mu  cor
  =/  m  u.mu
  ?+    step  (mig-bad msg)
      %twalk                                        ::  no trash yet
    =.  mig.vault  `m(dirs (flop dirs.m), todo (flop todo.m))
    =.  cor  give-state
    mig-next
  ::
      %walk
    =.  mig.vault  `m(fin &, msg msg, bad +(bad.m))
    give-state
  ::
      %rmdir                                        ::  not empty; keep it
    =.  mig.vault  `m(bad +(bad.m), msg (rap 3 'kept a folder that was not empty: ' msg ~))
    mig-next
  ==
::
::  +|  public links
::
++  pub
  |=  [rid=@ta r=request:http tok=@t args=(map @t @t)]
  ^+  cor
  =/  l  (~(get by links) tok)
  ?~  l  (respond-text rid 404 'This link is invalid or has been turned off.')
  =/  sh  (~(get by shares) u.l)
  =/  sub=pax  (cord-to-pax (~(gut by args) 'p' '/'))
  ?.  (good-pax sub)  (respond-text rid 400 'bad path')
  =/  target=loc  [vol.u.l (weld pax.u.l sub)]
  =/  dl  =('1' (~(gut by args) 'dl' ''))
  =/  rng  (get-hed 'range' header-list.r)
  ?-    vol.target
      %ship
    =/  n  (~(get tr files) pax.target)
    ?~  n  (respond-text rid 404 'not found')
    ?:  ?=(%file -.u.n)
      (serve-local rid target (last-name pax.target) dl rng)
    (pub-page rid tok sub ~(ls tr (need (~(dip tr files) pax.target))))
  ::
      %host
    ?.  live.host  (respond-text rid 503 'This drive is offline right now.')
    =/  is-file
      ?~  sub  ?~(sh | !dir.u.sh)
      =('1' (~(gut by args) 'f' ''))
    ?:  is-file
      (serve-local rid target (last-name pax.target) dl rng)
    (host-ls [%html rid tok sub] pax.target)
  ==
::
++  pub-page
  |=  [rid=@ta tok=@t sub=pax ents=(list entry)]
  ^+  cor
  =/  ents
    %+  sort  ents
    |=  [a=entry b=entry]
    ?:  !=(dir.a dir.b)  dir.a
    (aor (cass (trip name.a)) (cass (trip name.b)))
  =/  here  (pax-to-cord sub)
  =/  link
    |=  [p=pax file=? dl=?]
    ^-  tape
    %-  trip
    %:  rap  3
      '/apps/sovnas/pub/'  tok  '?p='  (encode (pax-to-cord p))
      ?:(file '&f=1' '')  ?:(dl '&dl=1' '')  ~
    ==
  =/  rows=marl
    %+  turn  ents
    |=  e=entry
    =/  p  (snoc sub name.e)
    ;tr
      ;td
        ;a(href (link p !dir.e |)): {(trip name.e)}{?:(dir.e "/" "")}
      ==
      ;td: {?:(dir.e "" (a-co:co size.e))}
      ;td
        ;+  ?:  dir.e  ;span;
            ;a(href (link p & &)): download
      ==
    ==
  =/  page=manx
    ;html
      ;head
        ;meta(charset "utf-8");
        ;meta(name "viewport", content "width=device-width, initial-scale=1");
        ;title: {(trip ?~(sub 'Shared folder' (last-name sub)))}
        ;style
          ;-  %+  weld  "body\{font-family:system-ui,sans-serif;max-width:52rem;"
              "margin:2rem auto;padding:0 1rem}td\{padding:.35rem .8rem}a\{color:#b31b1b}"
        ==
      ==
      ;body
        ;h2: {(trip ?~(sub 'Shared folder' (last-name sub)))}
        ;p: {(trip here)}
        ;+  ?~  sub  ;span;
            ;a(href (link (parent sub) | |)): ← up
        ;table
          ;*  rows
        ==
      ==
    ==
  %^  give-http  rid
    [200 ~[['content-type' 'text/html; charset=utf-8'] ['cache-control' 'no-store']]]
  `(manx-to-octs:server page)
::
::  +|  static files
::
++  static
  |=  [rid=@ta req=inbound-request:eyre rest=(list @t)]
  ^+  cor
  =/  file=(list @t)  ?~(rest ~['index.html'] rest)
  =/  nm  (rear file)
  =/  ext  (ext-of nm)
  ::  unknown paths fall back to the single-page app
  =?  file  =('' ext)  ~['index.html']
  =?  ext   =('' ext)  'html'
  ?:  &(=(~['index.html'] file) !authenticated.req)
    =/  to  (cat 3 '/~/login?redirect=' (encode '/apps/sovnas/'))
    (give-http rid [302 ~[['location' to]]] ~)
  =/  nm  (rear file)
  =/  stem  (end [3 (sub (met 3 nm) +((met 3 ext)))] nm)
  =/  pth=path
    %+  weld  /web
    (turn (snoc (snip file) stem) |=(t=@t ;;(@ta t)))
  =/  bek=path  /(scot %p our.bowl)/[q.byk.bowl]/(scot %da now.bowl)
  =/  full=path  (weld bek (snoc pth ;;(@ta ext)))
  ?.  .^(? %cu full)  (respond-text rid 404 'not found')
  =/  tub  .^(tube:clay %cc (weld bek /[;;(@ta ext)]/mime))
  =/  mim  !<(mime (tub .^(vase %cr full)))
  =/  cache
    ?:(=('html' ext) 'no-cache' 'public, max-age=31536000, immutable')
  %^  give-http  rid
    [200 ~[['content-type' (rsh [3 1] (spat p.mim))] ['cache-control' cache]]]
  `q.mim
::
++  daemon-script
  |=  rid=@ta
  ^+  cor
  =/  pax=path  /(scot %p our.bowl)/[q.byk.bowl]/(scot %da now.bowl)/daemon/sovnasd/py
  ?.  .^(? %cu pax)  (respond-text rid 404 'not found')
  =/  txt  .^(@t %cx pax)
  %^  give-http  rid
    :-  200
    :~  ['content-type' 'text/x-python; charset=utf-8']
        ['content-disposition' 'attachment; filename="sovnasd.py"']
    ==
  `(as-octs:mimes:html txt)
::
::  +|  http responses
::
++  give-http
  |=  [rid=@ta hed=response-header:http dat=(unit octs)]
  ^+  cor
  (emil (give-simple-payload:app:server rid [hed dat]))
::
++  respond-json
  |=  [rid=@ta code=@ud j=json]
  ^+  cor
  %^  give-http  rid
    [code ~[['content-type' 'application/json'] ['cache-control' 'no-store']]]
  `(json-octs j)
::
++  respond-text
  |=  [rid=@ta code=@ud t=@t]
  ^+  cor
  %^  give-http  rid
    [code ~[['content-type' 'text/plain; charset=utf-8']]]
  `(as-octs:mimes:html t)
::
++  kick-http
  |=  rid=@ta
  ^+  cor
  (emit %give %kick ~[/http-response/[rid]] ~)
::
::  +|  misc
::
++  new-id
  ^-  [@uv _cor]
  :-  `@uv`(end [3 16] (shas %sovnas-id (mix eny.bowl nonce)))
  cor(nonce +(nonce))
::
++  new-token
  |=  salt=@
  ^-  @t
  =/  raw  (scot %uw (end [3 18] (shas %sovnas-token (mix salt (mix eny.bowl nonce)))))
  (crip (skip (trip raw) |=(c=@t |(=(c '.') =(c '~')))))
--
