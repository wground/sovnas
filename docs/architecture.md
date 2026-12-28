# How SovNAS works

SovNAS is three programs that each do one job, and none of them trusts the others more than it has to.

```
 your browser                     your ship                          their ship
┌──────────────┐    HTTP    ┌────────────────────┐     Ames     ┌────────────────────┐
│ the page     │◀──────────▶│ the %sovnas agent  │◀────────────▶│ the %sovnas agent  │
│ (interface,  │            │ who may do what;   │ %sovnas-peer │                    │
│  encryption) │            │ in-ship files      │              └────────────────────┘
└──────┬───────┘            └─────────┬──────────┘
       │                              │ %lick (a local socket)
       │  on your own network,        │
       │  over plain http             ▼
       └───────────────────▶ ┌────────────────────┐
                             │ sovnasd, the daemon│──▶ a folder on the host's disk
                             └────────────────────┘
```

| Part | Where it runs | Its job |
|---|---|---|
| **The agent** (`%sovnas`, in Hoon) | Inside your ship | Decides who may do what, keeps your in-ship files, talks to other ships, serves the page |
| **The page** (TypeScript, plus Rust compiled to WebAssembly) | Your browser | The interface. If the host disk is encrypted, also all encryption and decryption |
| **The daemon** (`sovnasd`, in Rust) | The computer your ship runs on. Optional | Reads and writes one folder on that computer's disk |

There is also the `sovnas` command, which you build yourself. It runs the page from your own computer ([why you might
want that](security.md#the-local-app)) and recovers files without a ship.

## Every file has an address

A file is named by `~ship / volume / path`. The volume is `ship` (My Drive) or `host` (the host disk). The agent on
`~ship` answers for that address wherever the bytes are, so everything else, from previews to sharing, works the same
for both.

Your browser only ever talks to **your own** ship. When you open something on `~nec`, your ship asks `~nec` for it and
passes the answer along. This has three consequences:

- Nothing needs a shared network, a domain or a cloud account, only two ships that can reach each other.
- Your identity is your ship's. There's no SovNAS login, only your ship's own.
- `~nec` sees requests from your *ship*, which Ames has authenticated, never from an anonymous browser.

## What happens when you open a file

**From My Drive.** The agent looks the path up in its state, finds the bytes and answers. Everything happens in memory.

**From your host disk.** The agent asks the daemon for the first 4 MiB. The answer carries the file's size, which is
enough to start the response, and from then on the agent keeps three requests going at once until the file is done.

**From another ship.** Your agent sends `%read` to theirs. Theirs checks that you have access, sends back a header, and
then the file in 4 MiB pieces, with at most three on the way at any time. A new piece goes out when your ship
acknowledges an earlier one. Your ship hands each piece to your browser as it arrives.

That limit is called **flow control**. Without it, a fast disk could push gigabytes at a ship on a slow connection, and
all of it would pile up in memory. With it, one stream never has more than about 12 MiB in flight.

Range requests work the whole way through, which is why you can skip around in a video on someone else's ship. If the
browser goes away, the agent tells the other ship to stop. If a ship doesn't answer, you get an error after 45 seconds,
or two minutes for transfers, not a page that hangs.

**From an encrypted disk**, the same thing happens to bytes nobody along the way can read, and the page decrypts them
last. On https and localhost a *service worker* does this piece by piece, so a large video plays without being
downloaded first. Browsers don't allow service workers on plain http, so there the page decrypts the whole file in
memory, up to 1 GB.

## The ship and the daemon

They talk through **`%lick`**, the part of Urbit that lets a program on the same computer connect to a ship over a Unix
socket. The socket is a file inside the pier, so only someone who can already open the pier can connect. Nothing listens
on the network for this.

What goes over it are **nouns**, Urbit's only data type: a noun is a number, or a pair of nouns. `jam` turns any noun
into a compact string of bits and `cue` turns it back. The ship does both natively, so there's no JSON to parse, no
base64 making files a third bigger, and no second format to keep in step. A message is one byte (`0`), a four-byte
length, and `jam([%sovnas something])`.

The daemon has its own small implementation of this ([rust/sovnoun](../rust/sovnoun/src/lib.rs)). Since it reads what
comes from outside, it refuses frames over 64 MiB and nouns with more than about four million cells, and unpacks into a
flat list rather than by recursion, so that no message can exhaust its memory or its stack.

Each request has a number and the answer repeats it, so many can be under way at once. If the daemon stops, everything
waiting on it fails with "host disk disconnected", and it reconnects by itself when it's back.

## The page

The page is served by your ship, straight from its desk. A few rules keep other content from interfering with it:

- **A strict Content-Security-Policy.** The page may only run scripts that came with it, and only connect to your ship
  and its daemon. There are no analytics, no fonts from elsewhere, and no third-party code loaded at run time.
- **Your files can't act as pages.** Files are served in a sandbox, with types that a browser could execute (HTML, SVG,
  JavaScript, XML) only ever offered as downloads. Otherwise someone could share an HTML file that ran with your ship's
  login.
- **Only your own session can use the API**, and anything that changes something needs a header that other websites
  aren't able to send, so a page elsewhere can't make your browser delete files.
- **Versions don't mix.** Every script is requested by a fingerprint of the build it belongs to.

## In the agent's state

The agent's state holds your in-ship files, your shares and links, what others share with you, the trash, moves that are
under way, and settings. If you use encryption, it also holds your keyring and your notes on other people's keys, both
sealed so that the ship can't open them, and fingerprints of what's on the encrypted disk.

State is what survives an upgrade. Each version of SovNAS reads what earlier ones saved, but not the other way round:
1.x can't read what 2.0 saved, so **there's no going back** once a ship has upgraded.

## Updates

SovNAS reaches your ship as a *desk*, a versioned set of files that your ship copies from the publisher. When `~topdys`
publishes a new version, your ship fetches and starts it without being asked. The daemon does **not** update this way.
It runs outside the ship with access to your disk, so what runs there is your decision: see
[daemon.md](daemon.md#updating).

Mixed versions keep working together where they can:

| | Daemon 1.x | Daemon 2.0 |
|---|---|---|
| **Ship on 1.x** | works | works, but big transfers on your own network go through the ship |
| **Ship on 2.0** | works, without encryption or direct transfers | everything |

A 2.0 ship and a 1.x ship can share unencrypted files with each other. Encrypted shares need 2.0 on both.

## Where to look in the code

| Path | What |
|---|---|
| [desk/app/sovnas.hoon](../desk/app/sovnas.hoon) | The agent |
| [desk/sur/sovnas.hoon](../desk/sur/sovnas.hoon) | Its types, including every message between ships and to the daemon. The best place to start |
| [rust/sovnasd](../rust/sovnasd/src) | The daemon |
| [rust/sovcrypt](../rust/sovcrypt/src) | The encryption, shared by the daemon, the command line and the browser |
| [rust/sovnas](../rust/sovnas/src) | The `sovnas` command |
| [ui/src](../ui/src) | The page. The encrypted drive is in `ui/src/crypto/` |

## Urbit words used in these documents

| Word | Meaning |
|---|---|
| **Ship** | An Urbit computer with a permanent identity, such as `~sampel-palnet` |
| **Pier** | The folder on a real computer that holds a ship |
| **Loom** | A ship's working memory. 2 GB unless you start it with more |
| **Event log** | The record of everything that has ever come into a ship, kept in the pier. A ship *is* the result of replaying it |
| **Agent** | An app running inside a ship |
| **Desk** | A versioned folder of code in a ship. Apps are distributed as desks |
| **Ames** | The encrypted network between ships |
| **Directed messaging** | The newer, much faster version of that protocol, also called *mesa* |
| **Eyre** | The ship's web server |
| **Lick** | How a ship talks to programs on the same computer |
| **Azimuth** | The public registry of who owns which ship, and its networking keys |
| **Life** | How many times a ship has changed its networking keys |
