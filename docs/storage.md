# Where your files are

SovNAS has two places to put a file, and they behave quite differently.

| | **My Drive** | **Host disk** |
|---|---|---|
| Where it is | Inside your ship | A folder on the computer your ship runs on |
| Setup | None | [Install the daemon](daemon.md) |
| Works on a hosted ship | Yes | Only if you can run a program next to it |
| Best for | Documents, photos, things you share a lot | Video, large libraries, anything over 64 MB |
| Limits | 256 MB in all and 64 MB per file, until you raise them | The disk |
| Limited by | The ship's memory | Nothing in the ship |
| Can be encrypted at rest | No, but full-disk encryption covers it | Yes, [by your browser](security.md) |
| Backed up by copying | The pier, with care ([why](backup-and-recovery.md#my-drive)) | The folder |

You can choose which one SovNAS opens and uploads to, and big files bound for My Drive go to the host disk by themselves
when there is one. Right-click anything to move it between the two.

## My Drive

### How files are kept

The agent keeps a tree of folders and names, and separately the contents of files, each filed under its SHA-256 hash. A
name in the tree points to a hash.

- **Identical files are stored once.** Upload the same photo into three folders and it takes the space of one. It's
  really deleted when the last name pointing to it is gone.
- **Moving and renaming are instant**, whatever the size, since only the tree changes.

Files that compress well are gzipped in your browser before they're sent, if that saves at least a tenth. Your ship
stores and sends the compressed copy, and browsers unpack it on arrival. You can turn this off in Settings.

### Why there's a limit

In-ship files live in the ship's **loom**, the memory it shares with everything else it does. If the loom fills up, the
whole ship stops working, not just SovNAS. The limits are there to stop that from happening by accident.

To keep more in your ship, start it with a bigger loom first (`--loom 32` is 4 GB, `33` is 8 GB, `34` is 16 GB), then
raise the limits in Settings. The computer needs that much memory or swap to spare. For anything large, the host disk is
the better place.

**The trash counts too.** Deleted files take up space until you empty it.

## The host disk

The host disk is an ordinary folder. Without encryption, what you see in SovNAS is what's in it, under the same names,
and you can add or change files there with any other program.

- Anything deleted goes to a `.sovnas-trash` folder inside it, with the time in front of the name. Delete things there
  yourself when you need the space; SovNAS only lists the host disk's trash when it's encrypted.
- Unfinished uploads are in `.sovnas-tmp`. Ones older than a week are removed the next time the daemon connects to your
  ship.
- Names starting with `.sovnas` are reserved and not shown.
- An uploaded file never replaces another one. If the name is taken, it becomes `name (1)`.

With encryption, the folder holds only encrypted names and contents. Leave its structure alone: a file you move by hand
shows up in SovNAS as moved or missing, because that's also what tampering would look like. You can still drop new files
in. SovNAS notices them and offers to encrypt them.

## The event log

A ship records everything that comes *into* it, and keeps that record in the pier. This is how Urbit survives crashes,
and it applies to every app. For something that stores files, it matters more than usual:

| What you do | Added to the event log |
|---|---|
| Upload to My Drive | The file, once |
| Open a file from My Drive | Next to nothing |
| Upload to the host disk through the ship | The file |
| Open a file from the host disk through the ship | **The file, every time** |
| Upload or open a host-disk file directly, on your own network | Next to nothing |
| Open a file on another ship | The file, every time |
| Someone else opens a file in your My Drive | A little: their ship's acknowledgements |
| Someone else opens a file on your host disk | The file, every time |

So streaming a 4 GB film from the host disk over https adds 4 GB to the pier, and watching it twice adds 8. Direct
transfers avoid this. They happen by themselves when you use SovNAS over plain http on the same network as the daemon,
or through the [local app](security.md#the-local-app) with `--lan`.

### Getting the space back

Stop the ship, then:

```bash
urbit roll <pier>
```

```bash
urbit chop <pier>
```

`roll` starts a new section of the log from the ship's current state and `chop` deletes the old ones. Your files aren't
affected: they're part of the state, or on the host disk. Make sure there's free space for a copy of the ship's memory
before you start.

This matters for privacy as well. **Anything that passed through the ship before you turned encryption on is still
readable in the old log until you do this.** The same goes for files you've deleted.

## Moving between the two

Moving something from one to the other copies all of it, and deletes the original only when the copy is complete. If
it's interrupted, the original is untouched, and whatever had been copied is left for you to delete. Shares move along
with what they belong to.

Normally your ship does the copying, and you can close the page. When the host disk is encrypted, only your browser can
read and write there, so your browser does it and the page has to stay open. Shares don't follow in that case, because
an encrypted share is a different kind of thing.
