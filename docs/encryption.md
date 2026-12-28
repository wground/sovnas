# SovNAS encryption: the specification

This is the exact design of the encrypted host disk in SovNAS 2.0 and sovnasd 2.0: every key, format and check, in enough
detail to write another implementation. If you want to know what encryption does for you and how to use it well, start with
[security.md](security.md). To get files back, see [backup-and-recovery.md](backup-and-recovery.md).

**The short version.** Files on an encrypted host disk are encrypted and decrypted in your browser (or the local app).
The ship and the daemon store and relay them, but never hold a key that opens them, or see a name, a passphrase or a
recovery key. My Drive (files inside the ship) stays as Urbit makes it: encrypted on the network, not in the pier.

**Status.** Released in SovNAS 2.0 (December 2026).

- *Tested on fake ships:* two implementations of the formats checked against each other, tampering, key replacement cut off
  after each step in turn, sharing between two ships, and searches of both piers for anything that shouldn't be there.
- *Tested on a real ship* (a planet on x86-64 Linux): turning it on, everyday use, locking, recovery without the ship, and a
  search of its pier.
- *Not yet tested on real ships:* encrypted sharing and encrypted public links. *Not tested at all:* Firefox, Safari, phones,
  and the ARM daemon.
- It has **not** been reviewed by anyone independent. The building blocks are standard, but how they're put together here is
  our own.

## What protects what

| Where the data is | Protection | Why |
|---|---|---|
| Between ships | Ames (Urbit's own) | Already end to end between ships |
| Who a ship is | Its Azimuth networking key (Ed25519) | Signs encryption cards, offers and accepts |
| My Drive, in the pier | **None at rest** | Any key the ship could use would sit in the same pier. Use full-disk encryption |
| The host disk, encryption on | This document | The keys are never on the box, so neither is a way to read it |

## Who can see what

With encryption on, for files on the host disk:

| Party | Contents and names | Can still see |
|---|---|---|
| Your unlocked browser, the local app | yes | everything |
| Your ship: agent, loom, event log | **no** | how many files and folders, the shape of the tree, padded sizes, times, who shares with whom |
| sovnasd, the storage folder, backups, a pulled drive | **no** | the same, minus the sharing |
| A hosting provider, StarTram, the network | **no** | traffic and its timing |
| Someone you shared a folder with | that folder, in their unlocked browser | who shared it |
| Their ship | **no** | what your ship sees of that folder |

### What this does not protect against

- **A ship that attacks you.** The ship serves the web page, so a compromised ship, or a malicious desk update, could
  serve a page that steals your keys when you unlock. The browser version protects against stolen drives, backups, logs
  and curious hosts, not against that. The local app (`sovnas app`) runs a copy of the interface you installed yourself,
  so the ship can't swap it.
- **Other apps on your ship's web address.** Every Landscape app shares one web origin, so a malicious one could reach
  into an unlocked SovNAS tab. The local app has an origin of its own.
- **What was already copied.** Replacing keys or ending a share can't take back what someone has read.
- **Plaintext that was there before.** Encrypting existing files deletes the originals, but SSDs, snapshots and old
  backups may keep them. If a file was ever in My Drive or passed through the ship unencrypted, it can also be in the
  event log until you run `urbit roll` and `urbit chop`.
- **Someone at your unlocked browser.** While SovNAS is unlocked, whoever controls that browser has what you have: a person
  sitting at it, malware on the computer, or a browser extension that can read the page.
- **Losing every key.** Without your passphrase, recovery key and devices, nobody can open the files. Reinstalling the
  ship doesn't help, by design.

## Primitives

| Use | Primitive | Why this one |
|---|---|---|
| Encrypting | XChaCha20 | Fast in WebAssembly and on small CPUs, constant time without hardware support, nonces big enough to be random. Urbit's own directed messaging uses XChaCha8; files at rest get all 20 rounds |
| Authenticating, hashing, deriving | BLAKE3 | One primitive for MAC, KDF and hash; what Urbit's directed messaging uses. Tags are 32 bytes (Urbit's are 16) |
| Passphrases | Argon2id | Memory-hard; RFC 9106 |
| Sealing to a public key | X-Wing (X25519 + ML-KEM-768) | Copies of a disk can be kept for decades, so sealed keys must survive a quantum computer; still safe if either half fails |
| Signatures | Ed25519 | The ship's own networking key, which Azimuth publishes |

AES-256-GCM is faster where the browser's own implementation can be used, but browsers only offer it on https and
localhost, not on a plain-http LAN page, and in WebAssembly it is slower and hard to make constant-time.

One Rust library (`rust/sovcrypt`) implements everything here for the daemon, the command line and, as WebAssembly, the
browser. `ui/scripts/crypto-check.ts` is a separate implementation on the `@noble` libraries that only the tests use.

## Notation

Byte strings are written in order. `‖` is concatenation, `LE16/LE32/LE64(n)` are little-endian integers, `[b]` is one
byte.

```
KDF(purpose, k)       = BLAKE3 derive_key, context "sovnas 2026-12-28 v2 " ‖ purpose, 32-byte output
MAC(k, m)             = BLAKE3 keyed hash, 32-byte output
H(n, m)               = BLAKE3 hash, n-byte output
XC(k, nonce24, m)     = XChaCha20, counter 0
pad(k, m)             = m ‖ zero bytes up to the next multiple of k (at least one multiple)
b32                   = RFC 4648 base32, lowercase, no padding
```

**seal / open**: deterministic authenticated encryption (the generic SIV construction), for small things such as names and
keys. Sealing the same thing twice gives the same bytes; it leaks nothing else.

```
Km = KDF("siv mac", K)      Ke = KDF("siv enc", K)
seal(K, ad, m) = T ‖ XC(Ke, T[0..24], m)      T = MAC(Km, LE64(len ad) ‖ ad ‖ m)
```

`open` recomputes `T` and compares in constant time. It is 32 bytes longer than the message.

**kemseal / kemopen**: encryption to an X-Wing public key. Anyone can seal; only the secret key opens.

```
(ct, ss) = X-Wing encapsulate(pk)                                          ct is 1120 bytes, pk 1216
kemseal(pk, info, ad, m) = ct ‖ seal(KDF("kem " ‖ info, ss ‖ H(32, pk) ‖ H(32, ct)), ad, m)
```

An X-Wing secret key is a 32-byte seed.

## Keys

```
passphrase ──Argon2id──▶ keypair ┐
recovery key ──────────▶ keypair ├─ slots, each sealing ──▶ account key AK (random)
device secret ─────────▶ keypair ┘                             │
                                          ┌────────────────────┼───────────────────┐
                                   volume key VK         keypair (pk public)   keys for the keyring,
                                          │              receives shares and   the book and labels
                                     root folder key     what the daemon seals
                                          │
                                   folder key ── folder key ── …          every folder has its own random key
                                          │
                                       file key                           every file has its own random key
```

- Wrapping goes one way: a key opens what's below it and nothing beside or above it. Sharing a folder is giving away one
  folder key.
- **Every wrapped key is random.** None is derived from another wrapped key, a passphrase or an older key, so learning an
  old one never reveals a newer one.
- What the ship and the daemon hold is `pk`. With it they can lock things, not unlock them.

```
VK       = KDF("volume", AK)         kem seed = KDF("kem", AK)
K_mac    = KDF("keyring mac", AK)    K_label  = KDF("labels", AK)
K_book   = KDF("book", AK)           K_prev   = KDF("previous", AK or DK)
K_names  = KDF("names", DK)          K_files  = KDF("file keys", DK)      K_dirs = KDF("folder keys", DK or VK)
FK_enc   = KDF("block enc", FK)      FK_mac   = KDF("block mac", FK)
```

## The keyring

The keyring holds `AK`, sealed once for every way in. The ship keeps it in its state and writes the same bytes to
`.sovnas-vault` in the storage folder, so a copy of the folder and one key is enough to recover everything. If the two ever
differ, the higher `epoch` wins and replaces the other. That's also why an older storage folder can't simply be put back
after the keys were replaced: see [backup-and-recovery.md](backup-and-recovery.md#you-need-files-from-a-backup).

```
head  = "SVNK" ‖ [2 0 0 0] ‖ id (16 random bytes) ‖ LE32(epoch)                          28 bytes
ring  = head ‖ pk (1216) ‖ [slot count] ‖ slot… ‖ LE16(len prev) ‖ prev ‖ MAC(K_mac, everything before)
slot  = [kind] ‖ LE16(len body) ‖ body
body  = sid (8 random bytes) ‖ LE64(created, unix ms) ‖ LE16(len params) ‖ params ‖ spk (1216)
        ‖ kemseal(spk, "slot", "SVNK" ‖ id ‖ [kind] ‖ sid ‖ params, AK)                   1184 bytes
        ‖ LE16(len label) ‖ label
label = seal(K_label, sid, pad(16, text))
prev  = empty, or seal(K_prev(AK), "SVNK" ‖ id, old AK) while keys are being replaced
```

| Kind | Secret | X-Wing seed for `spk` | params |
|---|---|---|---|
| 1 recovery key | 32 random bytes `RK` | `KDF("recovery", RK)` | none |
| 2 passphrase | text, NFKC | `KDF("passphrase", Argon2id(text, salt))` | `LE32(KiB) ‖ LE32(passes) ‖ [lanes] ‖ salt (16)` |
| 3 device | 32 random bytes, kept by the browser | `KDF("device", secret)` | none |

- `epoch` goes up by one with every write. The ship refuses a write that isn't based on the keyring it has.
- A reader opens a slot, checks that `pk` belongs to the `AK` it got, then checks the MAC. Because each slot carries a
  public key, a client can seal a **new** `AK` to the slots that stay without knowing their secrets. The MAC is what makes
  that safe: nobody without `AK` can put their own public key in a slot.
- Argon2id uses 256 MiB, 3 passes and 1 lane by default. Readers accept 19 MiB to 1 GiB, 1 to 16 passes and 1 to 8 lanes,
  and refuse anything else, so an altered keyring can't make them hang or weaken the work.
- Slots of an unknown kind are kept and skipped. A keyring is at most 256 KiB.
- The browser keeps a device's secret in IndexedDB, encrypted with an AES-GCM key that the browser won't export. That stops a
  copied database from being enough; it doesn't stop someone using that browser. It needs `crypto.subtle`, so browsers only
  offer it on https and localhost.

**The recovery key** is shown once, as `RK ‖ H(2, RK)` in uppercase base32 in groups of five. Case, spaces and dashes are
ignored when reading it back.

## The storage folder

```
.sovnas-vault              the keyring
.sovnas-dir                the folder's own key, wrapped by its parent's (in every folder)
.sovnas-trash/             deleted things
.sovnas-tmp/               uploads that haven't finished
.sovnas-journal            moves that were under way when the power went out
in-<random>/               an arrival: something locked with only the public key
<encrypted name>           a file, or a folder
<sl-…>, <sl-…>.name        a long name, and the rest of it
```

**Names.** `enc = b32(seal(K_names(DK), "", pad(16, name)))` with the `DK` of the folder it's in, so names only leak their
length to the nearest 16 bytes, and the same name in two folders looks different. A name is 1 to 255 bytes of UTF-8 with
no `/` or NUL, and not `.` or `..`. If `enc` is longer than 200 characters the entry is called `sl-` ‖ `b32(H(20, enc))`
and `enc` goes in a file of that name plus `.name`.

`bind = H(16, enc)` ties a wrapped key to the name it's under, so swapping two files, or two folders, is caught. For the
root, `enc` is `/`.

**Folder keys** (`.sovnas-dir`). `PK` is the parent folder's `DK`; for the root it's `VK`.

```
pre    = "SVND" ‖ [2] ‖ [flags] ‖ [0 0]
record = pre ‖ seal(K_dirs(PK), pre, DK ‖ bind)                                            88 bytes, flags 0
       ‖ seal(K_prev(DK), pre, old DK)                                                     +64, flag 1: being replaced
sealed = pre ‖ kemseal(pk, "arrival", pre, pad(256, DK ‖ LE64(unix ms) ‖ LE16(len) ‖ origin))     flag 2
```

**Files.** A 112-byte header, then blocks of `B = 2^lb` bytes of padded plaintext, `lb` = 16 (6 to 24 allowed).

```
pre     = "SVNF" ‖ [2] ‖ [lb] ‖ [0 0] ‖ N (16 random bytes)                                 24 bytes
header  = pre ‖ seal(K_files(DK), pre, FK ‖ LE64(size) ‖ bind)                             112 bytes
padded  = contents ‖ zero bytes up to P = max(4096, padmé(size))
C_i     = XC(FK_enc, N ‖ LE64(i), padded_i)
stored  = C_i ‖ MAC(FK_mac, LE64(i) ‖ [last block ? 1 : 0] ‖ C_i)
```

- Padmé rounds a size up so that only its magnitude and top few bits show, at a cost of at most 12% and usually far less.
  A stored size that isn't `112 + P + 32·ceil(P / B)` with `P` matching the size in the header is refused.
- Block numbers stop blocks being reordered, the last-block flag stops truncation, and `FK` is new for every version of a
  file. Block `i` starts at `112 + i·(B + 32)`, so video can seek without reading the whole file.
- Renaming or moving something rewrites its header or folder record, never its contents.

**Arrivals.** Someone who only has `pk` can still put things in a folder: they make `in-<random>` with a random `DK` in a
*sealed* folder record, and everything inside is encrypted in the ordinary way under that key. The owner's client moves
arrivals to where they belong the next time it's unlocked. Two things use this:

- **the daemon**, encrypting files that were already there (or were added outside SovNAS). It does this on the disk itself;
  the plaintext never goes through the ship. It forgets each key as soon as it's done, and deletes an original only once the
  encrypted copy is certainly on the disk. The ship hears how far along it is, not which files;
- **the trash.** Whatever is deleted goes to `.sovnas-trash/in-<random>/`, with where it came from as `origin`. Editors on
  other ships can delete things this way without being able to read your trash.

## The ship's part

The ship checks who may do what, by encrypted path, and relays bytes. For every host-disk request on an encrypted disk:

- a write names the folder record it was based on. If that isn't the current one (someone replaced keys meanwhile), the
  ship refuses and the client reloads;
- the ship remembers a fingerprint, `H(16, header or record)`, of every file and folder it saw written, and sends them along
  with listings. A client that finds a different header warns that the file was **replaced or rolled back** outside SovNAS,
  and warns when something is **missing**. Swapped and altered files are caught without the ship's help, by `bind` and the
  MACs. Noticing rollbacks and missing files relies on the ship telling the truth;
- a path from outside must be made of encrypted names, and only the owner may touch the trash. Something on the disk that
  isn't encrypted is reported to the client without its name, which the ship isn't meant to see.

None of the ship's memory is needed to decrypt. A reinstalled ship picks up the keyring from the storage folder; the only
loss is fingerprints, which it starts collecting again.

## Replacing keys

Taking away a way in (a lost device, a leaked recovery key, a changed passphrase) always replaces `AK`, because old copies
of the keyring live on in backups and in the event log, and the old secret still opens those. The client:

1. makes a new random `AK`, seals it to every slot that stays, and stores the old one encrypted under the new
   (`prev`). The new key opens old things, never the other way round;
2. seals the book and the trash to the new key;
3. gives every folder a new random key, from the root down. Each folder's record holds its old key under its new one while
   its contents are renamed and rewrapped;
4. seals the folder keys again for the people you share with, and drops `prev`.

File contents aren't touched, so this costs a few hundred bytes per file. An old key then opens nothing written since, and
nothing that wasn't already copied. *Re-encrypt contents too* additionally gives every file a new `FK`.

It can stop at any point: a `prev` in the keyring or in a folder record means it isn't finished there, and any unlocked
client picks it up.

Ending a share, or turning off a public link, replaces the keys of that folder and everything in it the same way. For a
single file, which is shared by its own `FK`, the contents are encrypted again under a new one.

## Locking

The keys live in the memory of one browser tab. Reloading, *Lock now*, or a time without activity (30 minutes unless you
change it) wipes them, along with the decrypted files and names the page was holding. An upload in progress holds off the
automatic lock until it's done; *Lock now* stops it. The keys themselves stay inside the WebAssembly module: the page's own
code only holds numbers that refer to them, except for the key of a file being streamed, which goes to the service worker.

## Sharing

My Drive and unencrypted host disks are shared the way Urbit works: your ship checks access and sends the file over Ames,
and the other ship sees it. Sharing from an encrypted host disk is end to end between the two people's clients.

**Cards.** A ship publishes its owner's `pk`, signed with its networking key:

```
card  = Ed25519("sovnas card v2\n~ship\n" ‖ LE32(life) ‖ pk)
offer = Ed25519("sovnas offer v2\n~host\n~guest\n" ‖ LE32(life) ‖ [editor ? 1 : 0] ‖ H(32, grant))
accept = Ed25519("sovnas accept v2\n~guest\n~host\n" ‖ LE32(life) ‖ H(32, grant))
grant = kemseal(guest pk, "grant", "~host\n~guest",
                pad(256, [folder ? 1 : 0] ‖ key ‖ LE64(size) ‖ LE16(len) ‖ name))         key is DK, or FK for a file
```

1. Your client asks for ~guest's card, checks the signature, and remembers ("pins") the key. If a pinned key changes, you're
   told, and nothing is shared until you agree.
2. It seals the folder's key to that card. Your ship signs the offer and sends it.
3. ~guest's client checks the signature, opens the grant and shows what it is. Accepting signs it back. **Your ship serves
   nothing until it has checked that signature.**
4. From then on ~guest's client reads and, as an editor, writes the folder with its key. Both ships relay ciphertext.

Signatures are checked against the networking key the client's *own ship* reports. A ship that lies about that can be caught
two ways: compare the **security code** (60 digits, the same on both sides) over another channel, or have the local app ask
Azimuth directly.

```
code = 12 groups of five digits, from H(60, "sovnas code v2" ‖ for both ships in alphabetical order: ~ship ‖ [0] ‖ pk)
```

The interface shows the code in the Share dialog, so in 2.0 each side sees it only for people they share with themselves.

**The book** is the client's own notes (pinned cards, keys of folders shared with you), kept in the ship as
`"SVNB" ‖ [2 0 0 0] ‖ seal(K_book, "SVNB" ‖ id, pad(1024, json))`.

**Public links** carry the key in the part of the address after `#`, which browsers don't send to the server:
`…/pub/<token>#2.<base64url([folder ? 1 : 0] ‖ key ‖ LE64(size) ‖ name)>`. The visitor's browser decrypts. Whoever has the
link can read the file, so treat it like the file.

## Transfers on the local network

The browser can move encrypted blocks straight to and from the daemon, past the ship and its event log. Every request is
signed: `MAC(KDF("lan", token), method ‖ "\n" ‖ path ‖ "\n" ‖ query ‖ "\n" ‖ expiry)`. The ship makes a new token each time
the daemon connects, gives it to the daemon over their local socket, and to you with your session. The browser never sends
the token to the daemon, only signatures made with it. Browsers sign for six hours; the daemon refuses anything more than a
day ahead.

Someone listening on the network gets ciphertext, and signatures that expire. A signature covers the request's address, not
its body, so within that time they could repeat a request, or send other bytes for an upload that's still in progress. The
MACs catch altered blocks when the file is read. Only blocks go this way: making, naming, moving and deleting always go
through the ship.

On a host disk that **isn't** encrypted, the same signatures decide who gets in, but the files cross the network as they
are.

## Why it's built this way

**Why the ship doesn't encrypt.** The obvious design is for the ship to hold a key and encrypt files as they pass. We built
that first and threw it away before releasing it:

- the key would be in the pier, and most people's pier and storage folder are on the same drive, so whoever takes the drive
  has both;
- everything the ship receives is written to its event log, so every file would pass through the log in plaintext, and so
  would every *existing* file at the moment encryption was turned on.

**Why a new passphrase replaces everything.** It would be cheaper to lock the same volume key with the new passphrase. But
old copies of the keyring survive in backups and event logs, and the old passphrase would go on opening the same key through
them. That would make changing a leaked passphrase look like a fix without being one.

**Why folders have keys of their own.** One key for the whole disk would make sharing a folder impossible without either
giving away everything or having the ship re-encrypt. With a key per folder, sharing is handing over one key, and ending a
share is changing the keys below that point.

**Why the trash is sealed to a public key.** Someone you let edit a folder can delete from it, and what they delete has to
land somewhere you can restore it from. Sealing it to your public key lets them put things in your trash without being able
to look inside.

**Why names are deterministic.** The same name in the same folder always encrypts to the same text. That's what lets the
ship and the daemon refuse duplicates and find a file by its path without understanding it. Two folders have different keys,
so nobody can tell that a name occurs in both.
