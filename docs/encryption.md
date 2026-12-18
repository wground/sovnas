# SovNAS encryption: design (draft)

Status: phases 1 and 2 are implemented (SovNAS 1.2, sovnasd 1.2).

- Phase 1, the crypto core: `desk/lib/sovcrypt.hoon`, `ui/src/crypto/sovcrypt.ts` and `desk/daemon/sovnas-recover.py`,
  cross-checked by `dev/test-crypto.sh`.
- Phase 2, the encrypted host disk: the agent encrypts and decrypts everything itself, and sovnasd 1.2 is a blind store.
  `dev/test-vault.sh` tests it end to end.

Decisions:

| Question | Decision |
|---|---|
| Who must not be able to read host-disk files | Everything except the ship. sovnasd and the storage folder only ever hold ciphertext |
| Lost keys or wiped state | A recovery key, shown once when encryption is turned on |
| Sharing | End to end to the recipient's **browser**. The recipient's ship only relays ciphertext |
| What is encrypted | File contents **and** file/folder names |

## What Urbit and Ethereum give us, and what they don't

A hash of the ship's name or of its Azimuth record is **public**. Anyone can compute it, so it can't be an
encryption key. What Azimuth (on Ethereum) actually provides is a public directory of each ship's keys:

- an **authentication key** (Ed25519) and an **encryption key** (Curve25519), plus the ship's `life` (how many
  times its keys have been rotated) and `rift` (how many times it has been factory-reset);
- the matching **private keys exist only inside the ship** (Jael). An agent can read its own with
  `.^(ring %j /(scot %p our)/vein/(scot %da now)/(scot %ud life))` (this only works with the event's own `now`,
  as `lib/ring.hoon` does).

Ames already uses these keys to encrypt and authenticate every ship-to-ship message end to end, so StarTram and
galaxies only ever relay ciphertext. This design builds on the same keys:

- the host ship **signs** sharing handshakes with its Azimuth key, so the other side can check the signature
  against Ethereum;
- the bulk keys are **random** and kept inside the ship, because Azimuth keys change on `|rekey` and on a
  factory reset, and files must outlive that.

## Who can see what

| Party | Sees plaintext? | Sees |
|---|---|---|
| Host ship (agent, loom, event log) | yes | everything. It holds the keys |
| Host owner's browser | yes | its own files |
| Recipient's registered browsers | yes | what was shared with them |
| sovnasd, the storage folder, backups of it, a pulled drive | **no** | ciphertext, number of files, folder shape, sizes, mtimes |
| Recipient's ship (agent, event log) | **no** | ciphertext, sizes, timing, who shares with whom |
| StarTram, galaxies, the network | no | ames ciphertext (as today) |

Out of scope: root on the running host machine can pull the ship's keys out of the pier. That's true of any
Urbit app; the pier *is* the ship.

## Keys

```
recovery key RK (shown once) ─┐
ship key (Jael, life L) ──kdf─┴─ wrap ──▶ volume key VK   (random, 256-bit, in agent state)
                                             │
                     ┌───────────kdf─────────┼────────────────────┐
                 K_name (SIV)            K_wrap                share keys (per share)
                     │                       │
           encrypted names           per-file key FK (random per file *version*)
                                             │
                                    XChaCha20 + keyed BLAKE3 blocks
```

- **VK** is generated from `eny` when encryption is turned on and lives in agent state. It never leaves the ship.
- **`<root>/.sovnas-vault`** (on the host disk) holds VK wrapped twice: under RK, and under a key derived from the
  ship's Jael private key for the current life. Each wrapped copy is authenticated, so a wrong key is refused.
  - Agent state wiped, ship keys unchanged (a reinstall): VK is unwrapped from the vault automatically.
  - Keys rotated (`life` went up): the agent still holds VK, so it adds a slot for the new life the next time the
    daemon connects.
  - Factory reset (breach): the recovery key is the only way back.
- **RK** is 256 random bits, shown once as word groups. To finish setup you have to type the last group back.
  It can be regenerated later, which rewraps VK and leaves the files untouched.
- **FK**: every file version gets a fresh random key, stored in the file's header wrapped under VK (SIV key wrap,
  see below). Per-file keys are what make sharing cheap (see below).

Only two primitives are used for data, **XChaCha20** and **BLAKE3**, both jetted in Vere 4.6 (`chacha:crypto`
incl. `xchacha`, `blake3:blake:crypto` with `keyed`/`kdf`). Handshakes add Ed25519 (`sign-octs`/`veri-octs`) and
ECDH (`shar:ed`). Browsers get the same primitives from the audited `@noble/ciphers`, `@noble/hashes` and
`@noble/curves` libraries, since WebCrypto has no XChaCha20 or BLAKE3. All of these were checked byte for byte
between Hoon and noble on Vere 4.6 (including `shar:ed` = noble X25519 after the Edwards→Montgomery conversion).

AES-SIV (RFC 5297) was the first idea for names and key wrap, but noble has no RFC 5297 AES-SIV (its `siv` is
AES-GCM-SIV). Instead, names and wrapped keys use the generic SIV construction (Rogaway–Shrimpton) built from the
same two primitives, so every implementation, including the pure-Python recovery tool, needs only XChaCha20 and
BLAKE3.

## Formats, v1 (normative)

Byte strings are written in order. `‖` is concatenation, `LE64(n)`/`LE32(n)` are little-endian integers, and
`[b]` is a single byte. In Hoon a byte string is an `octs`, byte 0 being the low byte of `q`.

**Primitives**

```
KDF(purpose, keymat)  = BLAKE3 derive_key, context "sovnas 2026-11-28 " ‖ purpose, 32-byte output
MAC(key, msg)         = BLAKE3 keyed hash, 32-byte output
H(n, msg)             = BLAKE3 hash, n-byte output
XC(key, nonce24, msg) = XChaCha20 (HChaCha20 subkey from nonce[0..16], ChaCha20 with nonce[16..24], counter 0)
```

**SIV** (deterministic authenticated encryption, for names and key wrap). For a 32-byte key `K`:

```
Km = KDF("siv mac", K)    Ke = KDF("siv enc", K)
seal(K, ad, m) = T ‖ XC(Ke, T[0..24], m)        where T = MAC(Km, LE64(len ad) ‖ ad ‖ m)
open(K, ad, T ‖ c): m = XC(Ke, T[0..24], c); accept only if T = MAC(Km, LE64(len ad) ‖ ad ‖ m)
```

**Keys**

```
K_name = KDF("names", VK)          K_wrap = KDF("file keys", VK)
FK_enc = KDF("block enc", FK)      FK_mac = KDF("block mac", FK)
KEK_rk = KDF("recovery", RK)       KEK_ship = KDF("ship key", <Jael ring atom, as its bytes>)
```

**File**: an 88-byte header, then blocks of `B = 2^lb` plaintext bytes (`lb` = 16 in production; 6 to 24 allowed).

```
pre    = "SVNF" ‖ [1] ‖ [lb] ‖ [flags] ‖ [0] ‖ N              (24 bytes; N = 16-byte random file nonce)
header = pre ‖ seal(K_wrap, pre, FK)                        (24 + 64 = 88 bytes)
block i, for i = 0 .. n-1:
  C_i   = XC(FK_enc, N ‖ LE64(i), P_i)
  tag_i = MAC(FK_mac, LE64(i) ‖ [last ? 1 : 0] ‖ C_i)
  stored C_i ‖ tag_i
```

- `flags` bit 0 (`gz`): the plaintext is a gzip stream of the real file. In-ship files stored gzipped keep that
  form when they move to the host disk, since the ship can't gunzip. Readers gunzip after decrypting (browsers via
  `content-encoding: gzip`; the recovery tool by itself). Every other bit must be 0. `pre` is bound into the
  header's SIV, so flags can't be changed.
- `n = ceil(L / B)`, but at least 1: an empty file is one empty last block, so cutting a file down to its header
  is detected. Every block but the last holds exactly `B` bytes, and the last holds 1 to `B` (0 only when `L = 0`).
- Stored size is `88 + L + 32·n`, so the plaintext size can be read off the stored size, and a stored size that
  isn't `88 + L + 32·n` for any `L` is invalid. Block *i* starts at `88 + i·(B + 32)`.
- Encrypt-then-MAC with independent subkeys. The block index stops blocks being reordered, the last-block flag
  stops truncation, the header's SIV binds `lb` and `N` to FK, and FK is fresh for every file version.
- Random access: block *i* starts at `header + i·(B + 32)`, so range requests (video seeking) read only the
  blocks they cover. Overhead is about 0.05%.
- The same format is used **everywhere** (at rest, ship to browser, ship to ship), so in most cases bytes go from
  disk to the browser that decrypts them without being re-encrypted.

**Names**: each path component (UTF-8) is stored as `b32(seal(K_name, D, name))`, where `D` is the folder's IV.

- `b32` is RFC 4648 base32 in **lowercase**, without padding (safe on case-insensitive filesystems such as
  macOS's). The output alphabet never contains `.` or `-`, so it can't collide with `.sovnas-*` files or long
  names.
- Each folder has a `.sovnas-diriv` holding its 16 random bytes `D`, as in gocryptfs. The same name in two folders
  encrypts differently, and renaming a folder only re-encrypts that folder's own name, never its contents.
- An encoded name over 200 characters (plaintext names over about 93 bytes) is stored as
  `sl-` ‖ `b32(H(20, encoded name))`, with the full encoded name in a sidecar file of that name plus `.name`.
- Still visible on disk: how many files and folders there are, the tree shape, exact sizes and mtimes. Size
  padding could be added later if that matters.
- Not protected: someone with **write** access to the folder can swap whole files between names, roll a file back
  to an older version, or delete things. Each file is authenticated on its own, but the tree as a whole isn't
  (the same holds for gocryptfs and rclone crypt).

**Vault** (`<root>/.sovnas-vault`):

```
pre    = "SVNV" ‖ [1] ‖ [0 0 0] ‖ vault id (16 random bytes)  (24 bytes)
vault  = pre ‖ [slot count] ‖ slot…
slot   = [kind] ‖ LE32(life) ‖ seal(KEK, pre ‖ [kind] ‖ LE32(life), VK)   (5 + 64 bytes)
kind   1 = recovery key (life 0, KEK_rk)    2 = ship key (life = Jael life, KEK_ship)
```

**Recovery key**: `RK ‖ H(2, RK)` (34 bytes) in uppercase base32 (55 characters), shown in groups of five joined by
`-`. When reading it back, case, spaces and dashes are ignored and the two check bytes catch typos.

## sovnasd becomes a blind store (sovnasd 1.2)

The ship translates every path. Each part of a plaintext path is sealed with the IV of the folder it's in. The agent
caches every folder's IV by disk path: it reloads them with one `%walkv` each time the daemon connects, and keeps the
cache current as it makes, moves and deletes folders. The daemon only gets disk names, and it adds these requests:

| Request | What it does |
|---|---|
| `%vault` | `.sovnas-vault`'s bytes, and the root's and the trash's IVs |
| `%put-vault` | writes `.sovnas-vault` atomically |
| `%setiv` | gives a folder (the root, `.sovnas-trash`) an IV unless it already has one; returns the IV in use |
| `%lsv`, `%walkv` | list a folder, or everything under one: disk names, long-name sidecars folded in, each folder's IV |
| `%mkdirv` | makes a folder with a given IV at the first free name of a list of candidates |
| `%wv` | `%write` that ends by moving the file to the first free candidate name, never over anything |
| `%mvv` | moves to the first free candidate (rename, move, and delete-to-trash) |
| `%rmv` | deletes for good (encrypted originals of migrated files; empty plain folders) |

- Name clashes are decided by the ship, in plaintext: it sends `name`, `name (1)`, `name (2)`… already encrypted, and
  the daemon uses the first that's free. Long names come with their sidecar text.
- Search can't run in the daemon, so the ship walks the tree (`%walkv`) and matches decrypted names.
- Reads are block aligned. The ship reads the 88-byte header first to get the file key, then about 4 MiB of whole
  blocks per request (window of 3), checks and decrypts each block, and streams plaintext. A bad tag ends the stream.
- Uploads: the browser sends plaintext (never gzipped) to the ship, which keeps a fresh file key per upload, holds back
  partial blocks between chunks and writes ciphertext with `%wv`.
- LAN direct transfers are off: the ship advertises no port, and the daemon refuses direct requests for a folder that
  has a `.sovnas-vault`. They come back once browsers can decrypt (phase 3).
- The ship refuses to turn on encryption with a daemon older than 1.2.

## Owner flows (as built)

- **Turning it on** (Settings → Host disk → *Encrypt host disk…*): the dialog explains what happens, the ship
  generates VK and RK from `eny` and shows the recovery key once (copy, or download as text), and the owner types its
  last five characters back. Only then does the ship write the vault (a recovery slot and a slot for this ship's
  current Jael key) and the root's and trash's IVs, and start an encryption pass.
- **The encryption pass** encrypts every plain file into its encrypted place (folders first, then files, then removes
  the emptied plain folders), deleting each original once its encrypted copy is written. Plaintext in
  `.sovnas-trash` is encrypted too, with the trash's own IV, so the recovery tool's `--include-trash` gets it back. The
  pass plans from the disk itself, so it can start over at any time: it does after a daemon disconnect, anything
  already encrypted is left alone, and a file that was encrypted just before a crash only has its original deleted.
  Other host-disk requests are refused until it finishes (listing still works). The UI shows progress and any items
  that failed. Deleting originals can't be made unrecoverable on SSDs; the dialog says so.
- **Files added outside SovNAS** show up in listings marked *not encrypted*, with an *Encrypt now* button that runs
  the same pass. They can't be opened until then.
- **Reinstall** (agent state wiped): on connecting, the ship opens the vault with its own Jael key and carries on.
- **New keys** (`|rekey`): the next time the daemon connects, the ship adds a slot for the new life (it still holds
  VK).
- **Locked** (factory reset, or another ship's disk): no slot opens, so the host disk is locked and the UI asks for the
  recovery key. Unlocking also writes a slot for this ship's current key.
- **New recovery key**: same show-and-confirm dialog. Only the recovery slot is replaced; the old key stops working.
- **The vault follows the folder.** If the daemon is pointed at another folder that has no vault, it's simply a plain
  host disk (the ship keeps the key for when the encrypted folder comes back). If the vault file vanishes from the same
  folder, the ship says so and offers to write it again from its copy, or to treat the folder as unencrypted.
- **Moving** between My Drive and the host disk decrypts or encrypts on the way. Gzipped in-ship files stay gzipped
  (header flag `gz`).
- **Sharing** works as before: the host ship decrypts for peers, and peers' uploads are encrypted on arrival. (Phase 4
  makes this end to end.)
- **Public links** to encrypted files are served decrypted by the ship, as before (phase 5 moves the key into the
  link's fragment).
- Not yet: turning encryption back off (decrypting everything), and browsing the encrypted host-disk trash from the UI.

## Owner flows (design, for later phases)

- **Reading**: in phase 3 the browser decrypts instead, so the ship and daemon only move ciphertext, and the LAN fast
  path returns.
- **Uploading**: in phase 3 the ship hands the browser a fresh FK, the browser encrypts, and only ciphertext enters
  the event log. (In phase 2, plaintext uploads land in the host ship's event log, which is still inside the ship.)
- **Public links**: the key goes in the URL fragment (`…/pub/<token>#k=…`). Browsers never send the fragment to
  the server, so the host serves ciphertext and the visitor's browser decrypts. Anyone with the full link can
  read the file, exactly as today.

## End-to-end sharing

**Device keys.** Each browser that opens SovNAS generates a keypair, keeps the private half in IndexedDB
(non-extractable where WebCrypto allows), and registers the public half with its own ship. Settings → *Devices*
lists them with fingerprints and can revoke them.

**Handshake** (before any bytes move):

```
~host ship                          ~recipient ship                  recipient browser
  │ offer: share id, item, role,          │                                 │
  │   policy, share key, time             │                                 │
  │   signed with ~host's Azimuth key ───▶│ stores it as pending ──────────▶│ checks the signature against
  │                                       │                                 │ ~host's Azimuth key: via its own
  │                                       │                                 │ ship, cross-checked with Ethereum
  │                                       │◀── accept + device public keys ─│ (user clicks Accept)
  │◀─ accept, signed with ~recipient's ───│                                 │
  │   Azimuth key                         │                                 │
  │ serves only after a valid accept      │                                 │
```

- The signed policy says, in words: *~host holds this item encrypted at rest. Only ~host and ~recipient's
  registered browsers can decrypt it. ~recipient's ship relays ciphertext.* Both UIs show it with a
  "verified on Azimuth (life N)" badge and key fingerprints that can be compared out of band.
- The browser checks the signature itself (Ed25519). It gets ~host's key from its own ship (Jael `%deed`) and can
  cross-check it against Azimuth directly (the L2 roller or an Ethereum RPC), so a lying recipient ship can't
  fake "verified".

**Content.**

- **Host-disk files**: the host sends the at-rest blocks straight from disk, plus FK wrapped to each accepted
  device key (ECDH from the share key to the device key → KDF → SIV wrap). The host ship does no per-byte
  crypto at all.
- **My Drive files**: the host encrypts on the fly with a fresh FK, in the same format.
- **Listings and paths**: listings go back encrypted to the devices. Each entry carries an opaque handle
  (`SIV(share key, path)`), and the browser navigates by handle, so the recipient's ship never sees names.
- **Editor uploads**: the browser encrypts with a fresh FK and wraps it to the share key. The host unwraps FK,
  rewraps it under VK, and writes the ciphertext to disk as is.
- **A Service Worker** in the UI decrypts on the fly, so image/PDF/text previews, seekable video and downloads
  keep working. It checks every tag and shows an error if anything was tampered with.
- **Revoking** a share stops serving it (recipients keep what they already downloaded, as today). FKs change with
  every file version, so there's nothing to rotate.

**Compatibility.** This needs peer protocol v2, negotiated in `%hello`. Ships on older SovNAS can't open
end-to-end shares and see "ask ~host to update"; there is deliberately no plaintext fallback. Existing shares
are re-offered as signed offers that the recipient has to accept.

## Phases

1. **Crypto core**: a Hoon library (block format, SIV names, vault, key wrap), a matching TypeScript module, and
   test vectors that both must pass (Hoon ⇄ TS), plus a slow pure-Python decrypter for offline recovery.
2. **Encrypted host disk**: vault, recovery key, migrating existing files, ship-side encryption for every owner
   flow, daemon 1.2.
3. **Browser crypto**: device keys, the Service Worker, owner reads and uploads as ciphertext, the LAN fast path
   for encrypted files.
4. **End-to-end sharing**: signed handshake, peer protocol v2, wrapped keys, opaque handles, editor uploads.
5. **Public links** with fragment keys.

Each phase can ship on its own. After phase 2 the storage folder is already opaque to everything except the ship.

## Risks and unknowns

- `shar:ed` does ECDH on Ed25519-format keys (via orlp ed25519's key exchange), so browsers need the matching
  Edwards → Montgomery conversion. Phase 1 test vectors settle this before anything relies on it.
- JavaScript decryption speed for large videos (noble XChaCha20 and BLAKE3). Needs measuring, and the block
  size may need tuning.
- Service Worker scope under `/apps/sovnas/`, and iOS Safari's streaming quirks.
- Whether Jael keeps old lives' private keys after `|rekey`, which affects the automatic rewrap. If it
  doesn't, the user is asked for the recovery key.
- Secure deletion of plaintext originals can't be guaranteed on SSDs.

## Open questions

- Public links through the URL fragment: is a link that carries its key acceptable?
- ~~Delete plaintext originals permanently during migration, or keep them until the user confirms?~~ Decided:
  each original is deleted as soon as its encrypted copy is written, with the SSD caveat shown before turning
  encryption on.
- Pad sizes to hide exact file lengths, or accept that sizes are visible?
