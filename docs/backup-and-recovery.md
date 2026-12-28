# Backups and recovery

SovNAS keeps one copy of your files. The trash catches mistakes, but not a dead drive, so keep a backup of anything
you'd miss.

## Backing up

### An encrypted host disk

Copy the folder with whatever you like, to wherever you like. It's all ciphertext, so a cloud service you don't trust is
fine. You can do it while SovNAS is running.

```bash
sudo rsync -a --delete --exclude .sovnas-tmp <storage folder>/ <backup folder>/
```

Settings → Host disk shows where the folder is. **Include the hidden files.** `.sovnas-vault` holds your keys in locked
form, and every folder's `.sovnas-dir` holds the key to what's in it. Without them the rest can't be opened by anyone.

You also need your recovery key or passphrase, kept somewhere other than the backup.

> **A backup opens with the passphrase and recovery key you had when you made it.** If you change them later, keep the
> old recovery key for as long as you keep the old backup, or make a new backup and delete the old one.

### A host disk that isn't encrypted

Copy the folder. The files in it are just your files.

### My Drive

These files are part of your ship's state, inside the pier. **Don't treat a copy of the pier as a backup you can go back
to.** A ship that restarts from an old copy has forgotten messages it already exchanged with others, and its connections
with them break. The way out of that is a factory reset of the ship, which erases My Drive.

SovNAS can't yet export My Drive in one go, and folders can't be downloaded whole. So for anything you can't lose:

- keep the original somewhere else, or
- move it to the host disk, and back that up.

### Try it once

A backup you've never restored is a guess. With an encrypted disk, [recover a copy](#getting-files-out-without-a-ship)
into an empty folder and open a few files. It changes nothing, and tells you that your recovery key is right.

## Getting files out without a ship

`sovnas recover` needs a copy of the storage folder and your recovery key or passphrase. It doesn't need a ship, a
network or SovNAS itself. [Build it](../README.md#building-it-yourself) on any computer, then:

```bash
sovnas recover <storage folder> <new folder>
```

It asks for the key, writes your files into the new folder under their own names, and changes nothing in the storage
folder. At the end it lists anything it couldn't recover, and why. It works even if the keys were in the middle of being
replaced when things went wrong.

| Option | |
|---|---|
| `--include-trash` | Also recover what was deleted, into a folder called `Trash` |
| `--copy-plain` | Also copy things that were never encrypted |
| `--key-file <file>` | Read the key from a file instead of asking |

On a server, the storage folder may belong to root. Copy it first and make the copy yours, instead of running the
program as root:

```bash
sudo cp -a <storage folder> ./copy && sudo chown -R "$USER" ./copy
```

## When something has gone wrong

### You forgot your passphrase

Choose *Use my recovery key* where SovNAS asks you to unlock. Then go to Settings → Your keys → **Change passphrase**.
If you have neither, a browser that stays unlocked can do the same.

### You lost your recovery key

Unlock with your passphrase, then Settings → Your keys → **New recovery key**. The old one stops working, except on old
backups.

### A new ship, or a reinstalled one

Your keyring is on the host disk as well as in the ship, so an encrypted disk survives the loss of the ship.

1. Install SovNAS and the daemon.
2. Make sure the daemon uses the old folder. The folder is named after the ship, so if the new ship has another name,
   rename the folder to match, or pass `--root`.
3. Open SovNAS and unlock with your passphrase or recovery key.

Don't create new keys first. If you already have, SovNAS says that "this host disk belongs to a different keyring".
Choose *Use this disk's keyring* in Settings → Host disk.

Your files and folders are all there. Shares, public links and settings lived in the ship, so set those up again. Files
in My Drive are gone unless you had copies.

### You need files from a backup

> **Never move your only backup into place.** Work with a copy. If your keys have changed since the backup was made,
> SovNAS 2.0 replaces the older keyring in a folder you put back with its own newer one, and then *neither* passphrase
> opens it.

**A few files:** recover the backup [without a ship](#getting-files-out-without-a-ship), using the passphrase or
recovery key from when you made it. Then upload what you need.

**The whole disk, and you haven't changed your passphrase or recovery key, or forgotten a browser, since the backup:**

1. Stop the daemon: `sudo systemctl stop sovnasd`
2. Copy the backup to where the storage folder was, hidden files included.
3. Start it again: `sudo systemctl start sovnasd`
4. Unlock as usual.

SovNAS warns about files that were rolled back or are missing. That's what happened, so it's right to. If a folder you
stopped sharing in the meantime refuses changes, use the next method.

**The whole disk, and you have changed one of those, or you aren't sure:**

1. Recover the backup [without a ship](#getting-files-out-without-a-ship), using the passphrase or recovery key from
   when you made it. You now have ordinary, unencrypted files.
2. Give the daemon an empty storage folder: stop it, move the old folder aside, make a new empty one, and start it
   again.
3. SovNAS says the keyring file is missing. In Settings → Host disk, choose *This folder isn't encrypted*.
4. Copy the recovered files into the storage folder, then turn encryption on again. You keep the passphrase you have
   now.
5. When everything is there, delete the unencrypted copy.

### The keyring file is missing

First check that the disk is mounted and that it's the right folder. An empty folder in its place looks exactly like
this. If only that file is gone, choose *Write it again from this ship* in Settings → Host disk. If you mean to start
over with an empty folder, choose *This folder isn't encrypted*.

### Files turned up damaged

SovNAS refuses to open anything that fails its check, so what it does open is intact. Restore the damaged files from a
backup, and check the health of the drive.

### You deleted something by accident

It's in the **Trash**. For a host disk that isn't encrypted, look in the `.sovnas-trash` folder inside the storage
folder. Nothing is removed from either until you do it.

### You lost everything that unlocks it

Without the passphrase, the recovery key and a browser that's still unlocked, the files can't be opened. No tool or
person can change that. If you find an old backup, try the passphrase you used at the time.
