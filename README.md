# SovNAS

**Your own drive on Urbit.** Store files inside your ship or on the computer that runs it, and share them with any other ship, wherever it's hosted. Think Google Drive, except the server is your ship and the network is Urbit.

```
|install ~topdys %sovnas
```

That's the whole setup. Open the **SovNAS** tile in Landscape, or go to `/apps/sovnas` on your ship.

**More documentation:** [where your files are](docs/storage.md) · [sharing](docs/sharing.md) · [security and privacy](docs/security.md) · [backups and recovery](docs/backup-and-recovery.md) · [the host-disk daemon](docs/daemon.md) · [how it all works](docs/architecture.md)

## What it does

- **My Drive (in-ship storage).** Files live inside your ship, so this works on any ship (hosted, NativePlanet, laptop) with no setup. Compressible files are gzipped in your browser before upload and served back transparently. Identical files are stored once.
- **Host disk (optional).** Run the small `sovnasd` daemon next to your ship and get a second volume backed by a real folder on that machine. Use it for big files and large libraries.
- **Encrypted host disk (optional).** Your browser encrypts names and contents with keys only you hold. Your ship and the daemon store and relay them but can't read them, and neither can anyone who gets the disk, a backup, or your ship's event log. If you lose your passphrase and your recovery key, nobody can get the files back. See [Encryption](#encryption).
- **You choose where files go.** In Settings, pick My Drive or Host disk as the default: SovNAS opens there, and the New button uploads there. Files bigger than a size you set (64 MB by default), or bigger than My Drive's per-file limit, go to the same folder on the host disk automatically when it's connected. Right-click anything and choose **Move to Host disk** or **Move to My Drive** to move files or whole folders between the two. The ship does the copying in the background, deletes the original only once everything has been copied, and shares move with the files. (With an encrypted host disk your browser does the copying, so keep the page open.)
- **Sharing.** Share any file or folder, on either volume, with any ship as a viewer or an editor. It shows up under *Shared with me* on their SovNAS, and they can browse, preview, stream, download, and (as editors) upload, rename, move and delete. Their ship fetches everything from yours over Urbit's network. Nothing needs to share a machine, a LAN, or a domain.
- **Public links.** Turn on "Anyone with the link" to give a plain web link to a file or folder to someone without Urbit.
- **Previews** for images, video and audio (seekable, even when streamed from another ship), PDFs, text and code.
- Folders, drag-and-drop uploads (including whole folders), move/rename, multi-select, search, trash with restore, and dark mode.

## How it works

```
 browser ──HTTP──▶ your ship (%sovnas agent) ◀──── ames (%sovnas-peer) ────▶ their ship (%sovnas)
                        │            │                                            │
                 in-ship storage   %lick                                    their storage
                 (agent state)       │
                                  sovnasd ──▶ folder on the host disk
```

Every file has a network address, `~ship/volume/path`, and the `%sovnas` agent on `~ship` serves it whether the bytes are in the ship's state or on its host disk. When you open a file on someone else's ship, your browser asks **your** ship, your ship asks theirs over ames, and theirs streams the file back in flow-controlled 4 MiB chunks that your ship relays straight to your browser. Range requests work end to end, so video seeks. Uploads to a ship you have edit rights on go the same way in reverse.

Access is checked on the host ship for every request, against the authenticated identity ames provides: viewers can only read inside what's shared with them, editors can change things inside it but can't delete or move the shared item itself, and anything deleted goes to the owner's trash.

[docs/architecture.md](docs/architecture.md) explains this in more depth. Pieces:

| Path | What |
|---|---|
| `desk/app/sovnas.hoon` | The agent: HTTP API and UI server, in-ship storage, sharing, the peer protocol, the daemon link |
| `desk/sur/sovnas.hoon`, `desk/lib/sovnas.hoon` | Types and helpers |
| `desk/mar/sovnas/peer.hoon` | The `%sovnas-peer` mark for ship-to-ship messages |
| `rust/sovnasd/` | The host-disk daemon. Built copies for Linux are in the desk (`desk/daemon/`), so people get it from their own ship |
| `rust/sovcrypt/` | The encryption formats in [docs/encryption.md](docs/encryption.md), used by the daemon, the `sovnas` command and (as WebAssembly, `rust/sovwasm/`) the browser |
| `rust/sovnas/` | The `sovnas` command: the local app, and offline recovery |
| `rust/sovnoun/`, `rust/sovhttp/` | Nouns and `%lick` framing; a small HTTP server |
| `ui/src/crypto/` | The encrypted drive as the browser sees it: folders, keys, sharing |
| `desk/web/` | The built UI, served from Clay |
| `ui/` | UI source (React, TypeScript, Tailwind) |
| `dev/` | Tools for developing against local fake ships |

## Host disk (optional)

On the machine that runs your ship (64-bit Linux; use `arm64` instead of `x64` on ARM):

```bash
curl -fo sovnasd https://<your-ship>/apps/sovnas/daemon/sovnasd-linux-x64.bin
```

```bash
sha256sum sovnasd
```

Compare that with [desk/daemon/sha256.txt](desk/daemon/sha256.txt) here, or with [your own build](#building-it-yourself). Then:

```bash
chmod +x sovnasd && sudo ./sovnasd --install
```

`--install` copies it to `/usr/local/bin` and sets up a systemd service that can write only to its storage folders. Run it without `--install` to try it in the foreground first. `--help` lists the options.

It's one static program of about 1 MB with no dependencies. It uses about 1 MB of memory when idle and 11 to 30 MB while moving files, however large they are ([measurements](docs/performance.md)). It needs no configuration:

- It finds ships by looking for the `%sovnas` socket: under NativePlanet's docker volumes, and in the current and home directories. One daemon serves every ship on the machine, and it notices ships that start later.
- Each ship tells the daemon who it is, so files go to `~/sovnas/<ship>` by default. That's the home of the user it runs as, which for the installed service is root: `/root/sovnas/<ship>`. Pass `--root '/data/sovnas/{ship}'` to choose elsewhere.
- Deleting on the host disk moves things into a `.sovnas-trash` folder inside the storage folder.
- On a LAN, when you use SovNAS over plain http, big transfers go straight between your browser and the daemon (port 8090). Each request is signed with a key only your logged-in session has. `--no-http` turns this off.

[docs/daemon.md](docs/daemon.md) has every option, how the daemon is locked down, and what to check when it doesn't connect.

**Upgrading from the Python daemon (`sovnasd.py`, 1.x)?** Just install the new one as above. It replaces the old service and keeps its settings and storage folders. The old one keeps working with SovNAS 2.0 until then, but without encryption or direct LAN transfers. Upgrading from 0.x also works: it reuses the storage folders from `/opt/sovnas/*.json`. Stop the old daemon first (`sudo systemctl disable --now sovnas-daemon`).

## Encryption

Turn it on in Settings → Host disk. You choose a passphrase and get a recovery key, and the daemon encrypts what's already there, on the disk itself.

**What you get**

- Only your unlocked browser (or the local app) can read names or contents. Your ship, the daemon, backups of the folder, a stolen drive and a hosting provider hold ciphertext, and so does the event log.
- Swapped, altered, truncated and rolled-back files are caught, and missing ones are pointed out.
- Sharing a folder gives someone its key, sealed to theirs. Neither ship can read what's shared, or its name. Your ship serves nothing until theirs has signed for it. Ending a share gives the folder new keys.
- Changing your passphrase or recovery key replaces every key on the disk, so an old one with an old backup opens nothing new.
- What's sealed to someone's public key uses X25519 and ML-KEM-768 together, so a copy made today shouldn't open for a quantum computer later.

**What you don't get**

- **My Drive isn't covered.** Urbit encrypts what it sends, not what it stores, and a key kept in the ship would sit right next to the files. Use full-disk encryption on the machine that runs your ship; it's worth having either way.
- **The web version trusts your ship to serve an honest page.** A ship that's been taken over, or another malicious app on it, could steal your keys while you're unlocked. The [local app](#the-local-app) doesn't have that weakness.
- **It hides less than you may think.** Your ship and disk still show how many files you have, roughly how big they are, when they changed, and who you share with.
- **Nobody independent has reviewed it yet.** The algorithms are standard and come from widely used libraries (not all of them audited), and two implementations are tested against each other. That isn't the same as a review.

[docs/security.md](docs/security.md) explains all this in plain words, with advice on using it well. The exact design and formats are in [docs/encryption.md](docs/encryption.md).

### The local app

`sovnas app` runs the interface from a program you built yourself, so your ship can't change it. It talks to your ship over https and nothing the ship sends is ever run:

```bash
sovnas app --ship https://<your-ship>
```

Add `--lan <host>:8090` when you're on the same network, for speed.

### Getting files back without a ship

With a copy of the storage folder (including the hidden `.sovnas-vault`) and your recovery key or passphrase:

```bash
sovnas recover <storage folder> <new folder>
```

On a server without a C compiler or a screen, a smaller build does only this: `cargo install --locked --path rust/sovnas --no-default-features`.

To back up an encrypted host disk, copy the folder with whatever you like. It's all ciphertext. Read [docs/backup-and-recovery.md](docs/backup-and-recovery.md) before you put a backup back in place.

## Building it yourself

You need [Rust](https://rustup.rs) and Node 20 or newer. The `sovnas` command isn't distributed through ships, on purpose:

```bash
cargo install --locked --path rust/sovnas
```

The daemon, for this computer (this is the way on a Mac):

```bash
cargo install --locked --path rust/sovnasd
```

To check that the programs in the desk come from this source, build them again and see whether anything changed:

```bash
dev/build-release.sh && git status --short desk/
```

## Publishing (for ~topdys)

1. Build the UI and the daemon: `dev/build-release.sh` (writes into `desk/web/` and `desk/daemon/`).
2. In the publishing ship's dojo, the first time: `|new-desk %sovnas` and `|mount %sovnas`. (If an old `%sovnas` is already there, just `|mount %sovnas`.)
3. On the ship's host: `./install-desk.sh /path/to/pier`
4. In dojo: `|commit %sovnas`, then the first time `|install our %sovnas` and `:treaty|publish %sovnas`.

Afterwards, `|commit %sovnas` on ~topdys is all it takes to ship an update: every ship that installed from ~topdys picks it up automatically. `desk.ship` names the publisher (`~topdys`); change it if you publish from another ship, since the UI tells people what to `|install`.

Upgrading a ship that ran SovNAS 0.x or 1.x: commit the new desk over the old one. From 1.x, files, shares, links, trash and settings are carried over; from 0.x, host-disk files and shares.

## Good to know

- **Ship memory.** In-ship files live in your ship's loom (2 GB by default, shared with everything else your ship does). SovNAS keeps them under a quota you set in Settings (default 256 MB, 64 MB per file). For more, start your ship with `--loom 32` (4 GB), `33` or `34`, or use the host disk.
- **Event log.** Everything your ship receives is recorded in its event log: uploads, files fetched from other ships, and files read from the host disk through the ship, each time ([details](docs/storage.md#the-event-log)). After moving lots of data, stop the ship and run `urbit roll <pier>` then `urbit chop <pier>` to reclaim disk space. Host-disk files sent over direct LAN transfers skip this entirely. What was in the log before you turned encryption on stays there until you do this.
- **Speed between ships** depends on Urbit's networking and the link between the machines. Between two local test ships, SovNAS moved files at about 22 MB/s over directed messaging ("mesa") and 0.65 MB/s over the older ames protocol. Ships are being migrated to directed messaging network-wide; until a pair of ships has migrated, transfers between them use the older protocol.
- Requires `[%zuse 408]` (Vere 4.4+). Tested on Vere 4.6.

## Development

`dev/` drives local fake ships through their control socket. No terminal juggling needed.

```bash
cd dev                            # put an urbit binary here as ./urbit (gitignored)
./urbit -F zod -c ships/zod -t --http-port 8081      # once, in the background
./sync.sh zod --install          # push ../desk into ~zod's %sovnas and install it
./check.sh zod                    # compile the agent on a scratch desk, print errors
python3 shipctl.py ships/zod eval '(add 2 2)'        # run Hoon on the ship
python3 api.py zod ls ship /                         # talk to the HTTP API
./daemon.sh zod                   # build sovnasd and run it for ~zod
./test-ship.sh; ./test-cross.sh; ./test-host.sh; ./test-misc.sh; ./test-xfer.sh   # end-to-end suites
./test-crypto.sh                  # Rust tests, and the formats against a second implementation
./test-linux.sh me@my-nas         # the Rust tests on a real Linux machine, over ssh (installs nothing)
./bench-daemon.py --help          # compare daemons: CPU, memory and speed (docs/performance.md)
./test-vault.sh bud               # the encrypted host disk and sharing (wipes %sovnas on both ships)
python3 pier-hunt.py secrets.json ships/zod ships/bud   # then, ships stopped: did anything secret get in?
python3 test-app.py ../rust/target/release/sovnas       # the local app against a hostile ship
```

For the UI, `cd ui && npm run dev` proxies the API to `localhost:8081` (run `npm run build` once first, for the WebAssembly module). `ui/scripts/browser-test.mjs` checks the built interface in headless Chrome: setting up encryption, streaming, plain http, and the local app.

## License

MIT
