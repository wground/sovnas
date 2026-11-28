# SovNAS encryption: design (draft)

Status: proposal, nothing implemented yet. Decisions taken so far:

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
                 K_name (AES-256-SIV)    K_wrap                share keys (per share)
                     │                       │
           encrypted names           per-file key FK (random per file *version*)
                                             │
                                    XChaCha20 + keyed BLAKE3 blocks
```

- **VK** is generated from `eny` when encryption is turned on and lives in agent state. It never leaves the ship.
- **`<root>/.sovnas-vault`** (on the host disk) holds VK wrapped twice: under RK, and under a key derived from the
  ship's Jael private key for the current life. A key-check value tells a wrong key from a corrupt vault.
  - Agent state wiped, ship keys unchanged (a reinstall): VK is unwrapped from the vault automatically.
  - Keys rotated (`life` went up): on load the agent rewraps VK under the new life (if Jael still holds the
    old life's key; otherwise it asks for the recovery key).
  - Factory reset (breach): the recovery key is the only way back.
- **RK** is 256 random bits, shown once as word groups. To finish setup you have to type the last group back.
  It can be regenerated later, which rewraps VK and leaves the files untouched.
- **FK**: every file version gets a fresh random key, stored in the file's header wrapped under VK (AES-SIV key
  wrap, deterministic AEAD as in RFC 5297). Per-file keys are what make sharing cheap (see below).

All of these primitives are jetted in Vere 4.6 (`chacha:crypto` incl. `xchacha`, `blake3` with `keyed`/`kdf`,
`siva`/`sivc`, Ed25519 `sign`/`veri`, `shar`). Browsers get the same primitives from the audited `@noble/ciphers`,
`@noble/hashes` and `@noble/curves` libraries, since WebCrypto has no XChaCha20 or BLAKE3.

## On-disk format

**Files**: a header, then fixed-size blocks.

```
header   magic "SVNF" | version | log2(block) | flags | nonce (24 B) | wrap(VK, FK) (48 B)
block i  XChaCha20(FK_enc, nonce, counter = i·B/64) of plaintext block i   (≤ 64 KiB)
         ‖ tag_i = BLAKE3-keyed(FK_mac, nonce ‖ u64 i ‖ last? ‖ ciphertext)[0..32]
```

- Encrypt-then-MAC with independent subkeys (`FK_enc`, `FK_mac` = BLAKE3 kdf of FK). The block index stops
  blocks being reordered, the last-block flag stops truncation, and the nonce ties every block to its file.
- Random access: block *i* starts at `header + i·(B + 32)`, so range requests (video seeking) read only the
  blocks they cover. Overhead is about 0.05%.
- The same format is used **everywhere** (at rest, ship to browser, ship to ship), so in most cases bytes go from
  disk to the browser that decrypts them without being re-encrypted.

**Names**: each path component is `base32(AES-SIV(K_name, ad = dir IV, name))`.

- Each folder has a `.sovnas-diriv` (16 random bytes), as in gocryptfs. The same name in two folders encrypts
  differently, and renaming a folder only re-encrypts that folder's own name, never its contents.
- Names whose ciphertext exceeds 255 bytes (plaintext over ~140 bytes) are stored as `sn-<hash>`, with the
  encrypted full name in a sidecar `sn-<hash>.name`.
- Still visible on disk: how many files and folders there are, the tree shape, exact sizes and mtimes. Size
  padding could be added later if that matters.

## sovnasd becomes a blind store (sovnasd 1.2)

- It reads and writes opaque names and bytes, as today; the ship does all the translating.
- Its `find` can't match encrypted names, so search walks (`%walk`) and decrypts names in the ship.
- `%wgz` (gunzip on write) can't apply to ciphertext. Uploads bound for an encrypted host disk aren't gzipped.
- LAN direct transfers (`:8090`) serve and accept raw ciphertext ranges, gated as today. They come back once
  browsers can decrypt (phase 3).
- The ship refuses to turn on encryption with a daemon older than 1.2.

## Owner flows

- **Turning it on** (Settings → *Encrypt host disk*): generate VK, show and confirm the recovery key, write the
  vault, then start a background job (like today's moves). For each plaintext file the job reads it, encrypts it,
  writes it under its encrypted name, checks the result, then deletes the original. The job is resumable and
  shows progress. Deleting originals **permanently** is the point, and needs a warning that SSDs and journaling
  filesystems may keep old blocks around. The existing `.sovnas-trash` is encrypted the same way.
- **Reading**: in phase 2 the ship decrypts blocks (jetted) and streams plaintext to its own browser. In phase 3
  the browser decrypts instead, so the ship and daemon only move ciphertext, and the LAN fast path returns.
- **Uploading**: in phase 2 the browser sends plaintext to the ship, which encrypts it. Plaintext lands in the
  host ship's event log, which is still inside the ship. In phase 3 the ship hands the browser a fresh FK, the
  browser encrypts, and only ciphertext enters the event log.
- **Moving** between My Drive and the host disk: the ship encrypts or decrypts on the way.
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
  device key (ECDH from the share key to the device key → kdf → AES-SIV wrap). The host ship does no per-byte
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
- Delete plaintext originals permanently during migration (with the SSD caveat), or keep them until the user
  confirms?
- Pad sizes to hide exact file lengths, or accept that sizes are visible?
