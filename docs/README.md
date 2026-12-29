# SovNAS documentation

The [main README](../README.md) covers installing and using SovNAS. These documents explain how it works underneath, and
what that means for your files.

## Start here

| If you want to know | Read |
|---|---|
| Where your files actually are, what fills your disk, and which storage to use | [storage.md](storage.md) |
| How sharing works, what others can see and do, and how public links work | [sharing.md](sharing.md) |
| What encryption protects you from, what it doesn't, and how to use it well | [security.md](security.md) |
| How to back up, and how to get your files back when something breaks | [backup-and-recovery.md](backup-and-recovery.md) |
| How to run the host-disk daemon, and what to check when it doesn't connect | [daemon.md](daemon.md) |

## Going deeper

| Document | For |
|---|---|
| [architecture.md](architecture.md) | How the browser, the ship and the daemon fit together, and why. Includes a short glossary of Urbit words |
| [performance.md](performance.md) | What transfers cost in CPU time, memory and event log, and how 2.0's daemon compares with 1.x's |
| [encryption.md](encryption.md) | The exact encryption design: keys, formats and checks. A specification, not an introduction |

## Found a mistake?

If one of these documents disagrees with what SovNAS does, that's a bug in one or the other. Please open an issue at
[github.com/wground/sovnas](https://github.com/wground/sovnas/issues). For a security problem that could hurt people if
it were public, [security.md](security.md#reporting-a-problem) says what to do instead.
