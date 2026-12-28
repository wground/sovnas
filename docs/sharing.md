# Sharing

Right-click anything and choose **Share**. You can give it to other ships, or make a link for people without one.

There are two kinds of sharing, and SovNAS picks the right one for you:

- **Ordinary sharing**, for My Drive and a host disk that isn't encrypted. Your ship checks who's asking and sends the
  file.
- **End-to-end encrypted sharing**, for an encrypted host disk. Your ship still checks who's asking, but what it sends
  is readable only by the person you shared it with.

## Who can do what

| | Viewer | Editor | You |
|---|---|---|---|
| See, open and download | yes | yes | yes |
| Upload and make folders inside it | | yes | yes |
| Rename, move and delete things inside it | | yes | yes |
| Rename, move or delete the shared item itself | | | yes |
| See your trash | | | yes |

These hold for the thing you share and everything in it, now and later. If something is shared twice, say a folder as
viewer and a folder inside it as editor, the better of the two applies. Deleting never destroys anything: what an editor
deletes goes to your trash.

A single file from an encrypted disk can only be shared for viewing. To let someone change things, share a folder.

## How ships know each other

There are no accounts or invitations by email. A ship's identity comes with its networking key, which is registered on
Azimuth, and Ames, the network between ships, encrypts and authenticates every message with it. When your ship gets a
request from `~nec`, it really is from `~nec`.

Your ship checks access again for **every request**, not once at the start. When you stop sharing something, the next
request is refused.

The other person needs SovNAS as well. If they don't have it, the share dialog shows the command for installing it, and
what you shared appears once they do.

## What the other person's ship does

Your files stay where they are. Their ship asks yours for each folder it lists and each file it opens, and passes the
answer to their browser without storing a copy. So:

- when your ship or your host disk is offline, what you share is too;
- what they open passes through both ships, and [their event log](storage.md#the-event-log) keeps what came in;
- **you can't take back what someone has already seen.** They may have saved it.

### Speed

It depends on the connection and on which version of Urbit's protocol the two ships use with each other. Between two
test ships on one computer, SovNAS moved about 22 MB/s with the newer *directed messaging* and 0.65 MB/s with the older
protocol. Ships are moving to the new one over time, pair by pair.

## Public links

Choose **Anyone with the link** to get an ordinary web address that needs no ship and no login. The random part of it is
the only protection, so treat the link like the file: whoever has it can open it and pass it on. Turning the link off
makes the address stop working right away.

A link to a folder shows everything in it, including what you add later. Visitors can look and download, never change
anything.

The link uses the address you're using yourself. If you opened SovNAS at `localhost` or a home network address, the link
only works there; open SovNAS at your ship's public address before copying it.

## Sharing from an encrypted disk

Your ship can't read an encrypted disk, so it can't hand files over the ordinary way. Instead you give the other person
a key, and only that person can use it.

1. You share a folder with `~nec`. Your browser asks for `~nec`'s public key. It comes signed by their ship.
2. Your browser takes the key to *that folder*, seals it so that only `~nec`'s owner can open it, and your ship sends it
   as a signed offer.
3. It appears under **Shared with me** on `~nec`. Their browser checks the signature, opens the offer and shows what it
   is. When they accept, their ship signs that too.
4. Only then does your ship start answering their requests. From then on, their browser encrypts and decrypts with that
   key, and both ships carry data they can't read, names included.

They need SovNAS 2.0 or newer, and keys of their own, which SovNAS offers to create for them.

**What they get** is the key to that folder and everything below it, and nothing beside or above it. That follows from
how the keys are arranged, not from a check that could have a hole in it.

**When you stop sharing,** the folder and everything in it get new keys. What they had opens nothing you add or change
from then on, even if they also got hold of your disk. Keep the page open until it's done; if it's interrupted, it
carries on the next time you unlock. The same happens when you turn off a public link.

### Making sure it's really them

The first time you share with someone, your browser remembers their key. If it ever changes, SovNAS stops and asks you,
since that happens when they replace their keys, but also when their ship has been taken over. Ask them in some way that
doesn't go through their ship.

For anything important, check once that nobody is in between:

- **Compare the security code.** In the Share dialog, click *security code* next to their name. They'll see the same 60
  digits next to yours if you have each other's real keys. Compare them by phone or in person. For now, SovNAS only
  shows the code to whoever is sharing, so this takes a share in each direction.
- **Ask Azimuth.** In the [local app](security.md#the-local-app), the same place has a button that checks their ship's
  key against the public registry, so you don't rely on your own ship for it.

### Public links to encrypted files

These look like `https://…/pub/<token>#2.<key>`. Browsers never send the part after `#` to a server, so your ship can't
see the key, and the visitor's browser does the decrypting. Copy the whole link, including that part. The link changes
whenever the keys behind it are replaced, so copy it again after changing your passphrase.

## What ships can see

| | Ordinary sharing | Encrypted sharing |
|---|---|---|
| Contents and names | Both ships | Neither |
| That you share something with `~nec`, and whether they can edit | Both ships | Both ships |
| How many files, how big, and when they were opened | Both ships | Both ships, with sizes rounded |

[encryption.md](encryption.md#sharing) has the exact formats and signatures.
