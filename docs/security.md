# Security and privacy

What SovNAS protects, what it doesn't, and what's up to you. The exact design is in [encryption.md](encryption.md).

> **No one independent has reviewed SovNAS's encryption.** The algorithms are standard and widely used, two separate
> implementations of it are tested against each other, and so are tampering and interruption. None of that replaces a
> review by people who didn't write it. If your safety depends on it, wait for one, or don't rely on SovNAS alone.

## The short answer

| Someone who has | My Drive | Host disk, not encrypted | Host disk, encrypted |
|---|---|---|---|
| Your network traffic, over https | nothing | nothing | nothing |
| Your network traffic, over plain http | **everything you open** | **everything you open** | can't read it, but see [below](#if-the-ship-itself-is-taken-over) |
| A copy of the storage folder | – | **everything** | how many files, rough sizes, dates |
| The computer's drive, or a copy of your pier | **everything** | **everything** | the same as above |
| Control of the hosting computer | **everything** | **everything** | the same, but see [below](#if-the-ship-itself-is-taken-over) |
| Your ship's access key (`+code`) | **everything** | **everything** | the same, but see [below](#if-the-ship-itself-is-taken-over) |
| Your unlocked browser | **everything** | **everything** | **everything** |

Two things follow from this:

- **Use full-disk encryption on the computer that runs your ship.** It protects My Drive, and everything else in your
  ship, if the drive is stolen or thrown away. SovNAS can't do it for you: any key it kept in the ship would sit next to
  the files.
- **Put what must stay private on an encrypted host disk.** It's the only place where the computer storing your files
  can't read them.

## How the encrypted host disk works

Think of each folder as a locked box that contains the keys to the boxes inside it. One key at the top, your *account
key*, opens the first box. Your account key is made at random and never leaves your browser unlocked. What's stored is
that key, locked once for each way you have of getting in:

- your **passphrase**;
- your **recovery key**;
- each **browser** you've chosen to keep unlocked.

Your browser fetches the locked copy, opens it with what you type, and does all encrypting and decrypting from there.
Your ship and the daemon only move locked boxes around. They don't have a key that they promise not to use; they have
none.

This also explains some things you'll notice:

- Unlocking with your passphrase takes a second or so. That's deliberate: each guess at your passphrase costs an
  attacker the same time and 256 MB of memory.
- Your ship can't search an encrypted disk, or move files off it while you're away. Your browser does those things.
- Existing files are encrypted by the daemon, on the disk, using a public key that only locks.

## Using it well

**Take the suggested passphrase, or make one just as good.** *Suggest a strong one* gives you six random words of Urbit
syllables, 96 bits, which nobody will guess. If you choose your own, use six or more words picked at random, not a
phrase that means something to you. Someone with a copy of your disk can guess for as long as they like.

**Write the recovery key down and keep it somewhere else.** It opens everything, by itself. On paper in a safe place is
good. In a file on the same computer isn't.

**If you lose your passphrase, your recovery key and every unlocked browser, the files are gone.** Nobody can bring them
back, including us, and reinstalling your ship won't help.

**Only keep browsers unlocked on computers that are yours,** and that lock themselves. Whoever can open that browser can
open your files. SovNAS locks itself after 30 minutes without activity; you can change that under Settings → Your keys.

**If something may have leaked, replace it.** Changing your passphrase, making a new recovery key or forgetting a
browser gives every folder new keys, so the old one opens nothing you save afterwards. It can't undo a copy someone
already made. Tick *Re-encrypt contents too* if they may have had your keys and could get at the disk again.

**After turning encryption on, clear the event log.** Anything that went through your ship before is still in it. [How
to do that](storage.md#getting-the-space-back). Old backups and snapshots of the folder also hold the originals.

## What it doesn't hide

Your ship, the daemon and anyone with the disk can still see:

- how many files and folders there are, and how they're nested;
- roughly how big each file is (sizes are rounded up, by at most 12%), and when it changed;
- which ships you share with, and whether they can edit;
- when you use it.

## If the ship itself is taken over

The page that does your encryption is sent by your ship. If someone controls the ship, or the publisher sent a malicious
update, they could change that page to copy your keys the next time you unlock. **No encryption in a web page can
prevent this**, whoever makes it. Two others are in the same position: another malicious app on your ship, because
browsers treat all of a ship's apps as one website, and someone on your network who can alter traffic, if you use plain
http.

So in the browser, encryption protects you from stolen drives, leaked backups, curious hosts and what's in your logs. It
doesn't protect you from someone actively attacking you through your own ship.

### The local app

`sovnas app` closes that gap. It's a program you build from the source and run on your own computer. It brings its own
copy of the page, so your ship can't change it, and treats everything the ship sends as data, never as code. It also has
a web address of its own, out of reach of other apps on your ship.

```bash
sovnas app --ship https://<your-ship>
```

[The README](../README.md#the-local-app) says how to build it. Use it if someone attacking your ship is a real concern
for you, or if you run apps you don't fully trust.

## How it notices tampering

Every block, name and key carries a check that only someone with the key could have made. What the page tells you:

| Message | What it means |
|---|---|
| "replaced, moved or rolled back" | A file isn't the one your ship saw being saved. It may be an older version, or have been swapped with another |
| "gone from the disk" | A file your ship saw being saved isn't there |
| Can't be opened | The contents or the name were altered or damaged. SovNAS never shows you data that fails its check |
| "aren't encrypted" | Something was put in the folder from outside. SovNAS offers to encrypt it |
| "key has changed" | Someone you share with has a new key. [Check that it's really them](sharing.md#making-sure-its-really-them) |

If you've just restored a backup or tidied the folder by hand, that's the reason. If you haven't, someone or something
else has changed your disk, and it's worth finding out what.

Noticing old versions and missing files relies on your ship's memory of what it saw. A ship that has just been
reinstalled has to start over, and a ship that's been taken over could lie. Altered and swapped files are caught without
its help.

## Checking what you run

- **The daemon** runs as root by default, so [compare it with the
  source](daemon.md#checking-that-what-you-run-is-what-we-wrote) before you install it, or build it yourself. The page
  and the daemon can be rebuilt byte for byte from this repository.
- **The page** can be compared too: the files your ship serves are the ones in [desk/web](../desk/web).
- **The `sovnas` command** isn't distributed through ships at all. You build it, so there's nothing to take on trust but
  the source.

## Choices we made

Some of these go against habit, so here's the reasoning.

| | Why |
|---|---|
| **No password reset** | If we could let you back in, so could someone pretending to be you, or anyone who takes over the ship |
| **XChaCha20 and BLAKE3, not AES** | They're fast and safe on every computer without special hardware, and work in browsers over plain http, where the built-in AES isn't available. The newer version of Urbit's own network uses the same family |
| **Sealed for a quantum computer** | A stolen copy of a disk can be kept for decades. What's locked to a public key uses a new method (ML-KEM) and a long-trusted one (X25519) together, and stays safe if either one holds |
| **Rust, not C** | A daemon that reads network data as root is the wrong place for memory errors |

## Reporting a problem

For an ordinary bug, [open an issue](https://github.com/wground/sovnas/issues). If you've found something that would put
people's files at risk, please don't describe it in public first. Use GitHub's [private vulnerability
report](https://github.com/wground/sovnas/security/advisories/new) if it's available, or open an issue that says only
that you've found a security problem and would like a private way to send it.
