# Performance

SovNAS 2.0 replaced the host-disk daemon, `sovnasd`, which was a Python script in 1.x, with a Rust program. This compares
the two, and shows what a transfer costs your ship.

Measured on 29 December 2026 with `sovnasd.py` 1.1.0, as released in SovNAS 1.1.1, and `sovnasd` 2.0.0, built for the Mac
from the released source. The machine was an M5 Pro (macOS 27, Python 3.14) running fake ships on Vere 4.6. **A NativePlanet
box or a small server is much slower than that**, so don't expect these times there. The ratios should be closer, but we
haven't measured them on one yet.

## Through a ship

A 64 MB file, moved the way the page does it. The first column is SovNAS 1.1.1 as people ran it, the second 2.0.0.

| | 1.1.1, Python | 2.0.0, Rust | |
|---|---|---|---|
| Daemon's CPU time, upload | 240 ms | 40 ms | 6 times less |
| Daemon's CPU time, download | 186 ms | 34 ms | 5.5 times less |
| CPU time of ship and daemon together, upload | 634 ms | 446 ms | 30% less |
| CPU time of ship and daemon together, download | 500 ms | 355 ms | 29% less |
| Most memory the daemon used | 153 MB | 11 MB | 14 times less |
| The same, with a 512 MB file | 594 MB | 11 MB | 53 times less |
| Upload speed | 88 MB/s | 114 MB/s | 29% faster |
| Download speed | 217 MB/s | 227 MB/s | about the same |
| Added to the event log, each way | 64 MB | 64 MB | the same |

Medians of five rounds, except the 512 MB file, which was moved in one round, with both daemons on a 2.0.0 ship.

**Memory is the big difference.** The Python daemon's grew with the file. The Rust daemon's didn't.

**The ship is now nearly all of the cost.** It takes 320 to 400 ms of CPU time for those 64 MB whichever daemon is on the
other end, and a faster daemon can't change that. Nor can it change the [event log](storage.md#the-event-log).

## The daemon by itself

The same programs, with a stand-in for the ship, so that nothing else is measured.

| | Python 1.1.0 | Rust 2.0.0 | |
|---|---|---|---|
| Memory when idle | 30 MB | 2.4 MB | 12 times less |
| CPU time per minute when idle | 12 ms | 4 ms | 3 times less |
| CPU time to read 4 MiB | 11.1 ms | 1.6 ms | 7 times less |
| CPU time to write 4 MiB | 15.2 ms | 2.7 ms | 5.6 times less |
| CPU time to list a folder of 5,000 files | 48 ms | 9 ms | 5 times less |
| Most memory used, moving 4 MiB pieces without a pause | 512 MB | 24 MB | 21 times less |

On Linux the Rust daemon is smaller still when idle: about 1 MB on a NativePlanet box with three ships.

## Direct transfers

On your own network, over plain http, the page can skip the ship. That costs the ship next to nothing and adds nothing to
its event log. The network is the limit, not the daemon: both daemons moved over 1,000 MB/s within this machine, and
gigabit Ethernet carries about 115.

**This is where 2.0.0 isn't better.** For 64 MB:

| | Python 1.1.0 | Rust 2.0.0 |
|---|---|---|
| Daemon's CPU time, download | 12 ms | 11 ms |
| Daemon's CPU time, unencrypted upload | 13 ms | 47 ms |

Unencrypted uploads cost more because 2.0.0 copies them 8 KB at a time. With a larger buffer the same upload takes 11 ms, so
this can be fixed. Uploads to 2.0.0 also wait until the file is safely on the disk, which 1.x didn't do.

## Encryption

1.x had none, so there's nothing to compare. With 2.0.0, for a 64 MB file:

| | Upload | Download |
|---|---|---|
| Daemon's CPU time, through the ship | 47 ms | 33 ms |
| Speed, through the ship | 140 MB/s | 221 MB/s |
| Daemon's CPU time, direct | 18 ms | 10 ms |
| Speed, direct | 366 MB/s | 347 MB/s |
| CPU time in the client, which does the encrypting | about 190 ms | about 195 ms |

That's about as much work for the daemon as plain files, because it never encrypts or decrypts what you move. Its memory
went up to 30 MB, since the client sends several pieces at once. Encrypting 64 MB that was already on the disk took the
daemon 70 ms of CPU time.

These are medians of three rounds, with the page's own code running in Node instead of a browser. The script below doesn't
include them.

## Measuring it yourself

```bash
cargo build --release --manifest-path rust/Cargo.toml -p sovnasd
cargo build --release --manifest-path rust/Cargo.toml -p sovcrypt --example lan
git show a06a411:desk/daemon/sovnasd.py > /tmp/sovnasd-1.1.0.py
cd dev
./bench-daemon.py --daemon "Python=python3 /tmp/sovnasd-1.1.0.py" --daemon "Rust=../rust/target/release/sovnasd"
```

That runs the daemons by themselves, in under a minute. Add `--ship zod` to go through a running fake ship, or `--idle 40`
to watch them do nothing. [`dev/bench-daemon.py`](../dev/bench-daemon.py) says what it measures and how. It checks every
file it moves, and the daemons take turns so that neither gets the quieter moments.
