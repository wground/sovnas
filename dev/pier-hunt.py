#!/usr/bin/env python3
"""
pier-hunt.py <secrets.json> <pier>...  (stop the ships first)

Looks for things a pier shouldn't hold: every file, at every bit offset, since
the event log is jammed.  secrets.json is a list of [name, hex]; names that
start with '+' are controls that should be found in at least one pier.
"""
import json, mmap, os, sys
from concurrent.futures import ProcessPoolExecutor


def hunt(path, wants):
    found = set()
    with open(path, 'rb') as f, mmap.mmap(f.fileno(), 0, access=mmap.ACCESS_READ) as m:
        for name, b in wants:
            n = int.from_bytes(b, 'little')
            for s in range(8):
                p = (n << s).to_bytes(len(b) + 1, 'little')
                if m.find(p[1:-1] if s else b) >= 0:
                    found.add(name)
                    break
    return found


if __name__ == '__main__':
    wants = [(n, bytes.fromhex(h)) for n, h in json.load(open(sys.argv[1]))]
    files = [os.path.join(d, f) for p in sys.argv[2:] for d, _, fs in os.walk(os.path.join(p, '.urb')) for f in fs]
    files = [f for f in files if os.path.isfile(f) and not os.path.islink(f) and 0 < os.path.getsize(f) < 1 << 33]
    found = set()
    with ProcessPoolExecutor() as ex:
        for r in ex.map(hunt, files, [wants] * len(files)):
            found |= r
    bad = 0
    for n, _ in wants:
        good = (n in found) == n.startswith('+')
        bad += not good
        print(f"{'PASS' if good else 'FAIL'} {n.lstrip('+ ')}: {'found' if n in found else 'not found'} in the piers{' (as it should be)' if n[0] == '+' else ''}")
    sys.exit(1 if bad else 0)
