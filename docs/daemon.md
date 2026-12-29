# The host-disk daemon

`sovnasd` is a small program that runs next to your ship and gives SovNAS a folder on the computer's own disk. My Drive
works without it. [The README](../README.md#host-disk-optional) has the short version of how to install it.

## What it does, and what it can't

It connects to your ship, waits for requests such as "list this folder" or "write these bytes", carries them out inside
one folder, and answers. It makes no decisions about who may do what; the ship has done that already.

When the host disk is encrypted, it has your *public* key, which can lock things and not unlock them. It can encrypt
files that were lying there in the clear. It can't read anything that's encrypted, including what it encrypted itself a
second ago.

It's one program with nothing to install alongside it. On a NativePlanet box with three ships it uses about 1 MB of
memory when idle. Moving files took 11 to 30 MB in [our tests](performance.md), however large the files were.

## Finding your ships

When SovNAS runs in a ship, there's a socket in the pier at `.urb/dev/sovnas/sovnas`. The daemon looks for that every
ten seconds in:

- NativePlanet's and Docker's volumes (`/media/data/docker/volumes`, `/var/lib/docker/volumes`);
- the home folder of the user it runs as, and `urbit`, `piers` and `ships` inside it;
- `/opt/urbit`, `/urbit`, `/data`, and the folder it was started in;
- anything you add with `--pier /path/to/pier`, which you can repeat, or in the variable `SOVNAS_PIERS`, separated by
  colons.

One daemon serves every ship it finds, each with a folder of its own. It notices ships that start later, and reconnects
when they restart.

## Where files go

By default, each ship gets `~/sovnas/<ship>`, where `~` is the home of **the user the daemon runs as**. The installed
service runs as root unless you say otherwise, so that's `/root/sovnas/<ship>`. To choose for yourself:

```bash
sudo ./sovnasd --install --root '/data/sovnas/{ship}'
```

`{ship}` is replaced by each ship's name. If you're upgrading from an earlier version, the folders you had are kept.

New files can be read only by the user the daemon runs as. If another program should be able to read the folder, for
example a media player, install with `--user <name>` so that both run as the same user. That user must be able to open
the pier too. On NativePlanet, piers belong to root, so there it has to stay root.

## Options

| | |
|---|---|
| `--install` | Run at boot, with whatever other options you give. Uses systemd on Linux and launchd on a Mac |
| `--uninstall` | Undo that. Your files stay where they are |
| `--root '/data/{ship}'` | Where files are kept |
| `--pier /path` | Serve this pier. Can be repeated |
| `--user name` | With `--install` on Linux: run as this user instead of root |
| `--http-port 8090` | The port for direct transfers |
| `--bind 0.0.0.0` | The address for direct transfers |
| `--no-http` | No direct transfers |
| `--once` | Look for ships once, and stop when they do |

Without `--install` it runs in the foreground until you press Ctrl-C, which is a good way to try it.

## How it's locked down

A program that writes to your disk because of what comes in over the network should be able to do as little as possible.
There are several layers, so that one mistake isn't enough:

- **It works inside one folder.** Paths aren't checked as text, which is easy to get wrong. The daemon holds the folder
  open and asks the operating system for things *relative to it*, one step at a time. `..`, symbolic links and links
  swapped at the last moment can't lead outside.
- **systemd limits the service.** The whole file system is read-only to it except its storage folders. It can't load
  kernel modules, change the clock, use devices, gain privileges or run generated code, and system calls it has no use
  for are blocked. `systemd-analyze security sovnasd` gives it about 2.4, where 10 is worst; a service with no limits
  gets 9.6.
- **It runs from outside the pier.** `--install` copies the program to `/usr/local/bin`. If it ran from the pier,
  anything that can write there, an app update included, could decide what runs as root on your computer.
- **It's written in Rust** without `unsafe` code in the parts that read messages and encrypt, which rules out the memory
  errors behind many break-ins.

## Surviving a power cut

Files are written so that a crash at any moment leaves either the old state or the new one:

- An upload goes to a temporary file, is flushed to the disk, and only then gets its real name.
- Nothing is overwritten. Renaming fails if the name is taken, and SovNAS picks another.
- On an encrypted disk, renaming changes a file's name and its header, which only work together. So the daemon first
  writes down what it's about to do, does it, and removes the note. If it finds a note when it starts, it finishes the
  job.
- When it encrypts existing files, it deletes each original only once the encrypted copy is safely on the disk.

## Direct transfers on your network

When you use SovNAS over plain **http** on the same network, the page moves file contents straight to and from the
daemon, on port 8090. That's faster, and [keeps them out of the event log](storage.md#the-event-log). Over https
browsers don't allow it, so files go through the ship, unless you use the [local app](security.md#the-local-app) with
`--lan`.

Every request needs a signature that only your logged-in session can make. Everything else gets "forbidden".

If the host disk **isn't** encrypted, though, files cross your network readable to anyone listening, and so do your
ship's login and everything else you do over plain http. On a network you don't trust, use https and turn this off with
`--no-http`.

## Checking that what you run is what we wrote

The daemon comes from your own ship, which got it from the publisher. Before running it as root, compare it with the
source:

```bash
sha256sum sovnasd
```

The result should be in [desk/daemon/sha256.txt](../desk/daemon/sha256.txt). To take nobody's word for it, [build it
yourself](../README.md#building-it-yourself). The build is reproducible: the same source gives the same file, byte for
byte.

## Updating

App updates reach your ship by themselves, but never the daemon. Settings → Host disk shows the version you're running.
To update, download it again and run `--install` again. Your settings and files are kept.

## When something's wrong

**See what it's doing:**

```bash
sudo journalctl -u sovnasd -n 50
```

| What you see | What to do |
|---|---|
| SovNAS says the host disk isn't connected | Is it running? `systemctl status sovnasd`. Does the log say it found your ship? |
| "no ships found yet" | Is SovNAS installed and running in the ship? If the pier is somewhere unusual, add `--pier /path/to/pier` |
| The log mentions no local network transfers | Another program uses port 8090. Choose another with `--http-port`, or ignore it; files go through the ship instead |
| "can't use …" | The storage folder can't be made or opened. Check that it exists, that its disk is mounted, and who owns it |
| "update sovnasd on your host" | The daemon is older than what you're trying to do needs. [Update it](#updating) |
| "the keyring file (.sovnas-vault) is missing" | The folder isn't the one it was, often because a disk isn't mounted. Check that before choosing anything in Settings |
| "this host disk belongs to a different keyring" | The folder was encrypted by another ship, or before you reinstalled and made new keys. See [backup-and-recovery.md](backup-and-recovery.md#a-new-ship-or-a-reinstalled-one) |
