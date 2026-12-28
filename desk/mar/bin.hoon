::  mar/bin: a program for the host, so the daemon can ship in the desk
::
|_  dat=octs
++  grow
  |%
  ++  mime  [/application/octet-stream dat]
  ++  noun  dat
  --
++  grab
  |%
  ++  mime  |=([=mite =octs] octs)
  ++  noun  octs
  --
++  grad  %mime
--
