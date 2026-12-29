#!/usr/bin/env python3
"""
bench-daemon.py -- compare host-disk daemons: CPU, memory and speed.

  git show a06a411:desk/daemon/sovnasd.py > /tmp/sovnasd-1.1.0.py
  ./bench-daemon.py --daemon "Python 1.1.0=python3 /tmp/sovnasd-1.1.0.py" \\
                    --daemon "Rust 2.0.0=../rust/target/release/sovnasd"

Runs each daemon as a separate process, exactly as it's installed, and speaks
the ship's side of the %lick protocol to it, so nothing but the daemon is
measured.  With --ship zod it goes through that running fake ship instead
(from dev/ships; --port if it isn't on the usual one), and also measures what
the ship spends and what lands in its event log.  Every answer is checked
against what was sent.  Daemons take turns, and the order flips each round.

CPU is what the kernel charged the process, user and system.  Memory is
resident memory, as `ps` shows it.  Direct transfers to a 2.x daemon are signed
with rust/target/release/examples/lan (cargo build --release -p sovcrypt
--example lan).  Results are medians, with the lowest and highest behind them.
"""

import argparse
import ctypes
import http.client
import json
import os
import shlex
import shutil
import socket
import statistics
import struct
import subprocess
import sys
import tempfile
import time
import urllib.parse

import api
from shipctl import Cell, cord, cue, jam, tup, uncord

DEV = os.path.dirname(os.path.abspath(__file__))
MB = 1 << 20
CHUNK = 4 * MB                    # what the agent asks for and the page sends
SIZE = 64 * MB
MANY = 5000
HTTP = 18090
LAN = os.environ.get('LAN', os.path.join(DEV, '../rust/target/release/examples/lan'))


# ------------------------------------------------------------- measuring ---

if sys.platform == 'darwin':
    _lib = ctypes.CDLL('/usr/lib/libproc.dylib')
    _tb = (ctypes.c_uint32 * 2)()
    ctypes.CDLL('/usr/lib/libSystem.dylib').mach_timebase_info(_tb)

    def usage(pid):
        """(cpu seconds, resident bytes)"""
        b = (ctypes.c_uint64 * 64)()                    # rusage_info_v4
        if _lib.proc_pid_rusage(pid, 4, b):
            raise ProcessLookupError(pid)
        return (b[2] + b[3]) * _tb[0] / _tb[1] / 1e9, b[8]
else:
    _hz, _page = os.sysconf('SC_CLK_TCK'), os.sysconf('SC_PAGE_SIZE')

    def usage(pid):
        f = open(f'/proc/{pid}/stat').read().rsplit(')', 1)[1].split()
        return (int(f[11]) + int(f[12])) / _hz, int(f[21]) * _page


class Daemon:
    """One daemon process, started without a shell so its pid is its own."""

    def __init__(self, cmd, pier, root, home, port=HTTP):
        self.err = open(os.path.join(home, 'daemon.log'), 'w+')
        self.t0 = time.perf_counter()
        # an empty home and folder, so it can't find any other ship
        self.p = subprocess.Popen(
            shlex.split(cmd) + ['--pier', pier, '--root', root, '--http-port', str(port)],
            cwd=home, env={'HOME': home, 'PATH': os.environ['PATH']}, stdout=self.err, stderr=self.err)
        self.pid = self.p.pid

    def stop(self):
        """Stop it; returns the most memory it ever held."""
        self.p.terminate()
        _, _, ru = os.wait4(self.pid, 0)
        self.p.returncode = 0
        return ru.ru_maxrss * (1 if sys.platform == 'darwin' else 1024)


def transfer(method, query, token, ver, body=None):
    """Straight to the daemon, as the page does on a local network."""
    h = {}
    if ver.startswith('1.'):
        h['x-sovnas-token'] = token
    else:
        query = subprocess.check_output([LAN, token, method, '/~zod/f', query], text=True).strip()
    c = http.client.HTTPConnection('127.0.0.1', HTTP)
    c.request(method, '/~zod/f?' + query, body=body, headers=h)
    r = c.getresponse()
    out = r.read()
    assert r.status == 200, (method, r.status, out[:100])
    c.close()
    return out


# ------------------------------------------------------- the ship's side ---

class Stub:
    """Just enough of a ship: the socket, %hello, and requests."""

    def __init__(self, pier):
        d = os.path.join(pier, '.urb/dev/sovnas')
        os.makedirs(d)
        self.l = socket.socket(socket.AF_UNIX)
        self.l.bind(os.path.join(d, 'sovnas'))
        self.l.listen()
        self.l.settimeout(20)
        self.buf = bytearray(8 * MB)
        self.id = 0

    def accept(self, token):
        self.s, _ = self.l.accept()
        self.s.settimeout(60)
        self.raw(frame(tup(cord('hello'), cord('~zod'), cord(token), cord('2.0.0'))))
        n = self.noun().tail                            # [%info root free total version port]
        assert uncord(n.head) == 'info'
        self.ver = uncord(n.tail.tail.tail.tail.head)

    def raw(self, b):
        self.s.sendall(b)

    def recv(self):
        """The next frame, undecoded, so that our decoding isn't timed."""
        def fill(n):
            v, at = memoryview(self.buf)[:n], 0
            while at < n:
                k = self.s.recv_into(v[at:])
                assert k, 'the daemon hung up'
                at += k
            return v
        n = struct.unpack('<xI', fill(5))[0]
        return fill(n)

    def noun(self):
        return cue(int.from_bytes(self.recv(), 'little'))

    def make(self, *req):
        self.id += 1
        return frame(tup(cord('req'), self.id, tup(*req)))

    def ask(self, *req):
        self.raw(self.make(*req))
        n = self.noun().tail.tail.tail                  # [%sovnas %res id ok body]
        assert n.head == 0, uncord(n.tail)
        return n.tail


def frame(n):
    j = jam(tup(cord('sovnas'), n))
    b = j.to_bytes((j.bit_length() + 7) // 8, 'little')
    return struct.pack('<BI', 0, len(b)) + b


def octs(b):
    return tup(len(b), int.from_bytes(b, 'little'))


def timed(pid, n, f):
    """Run f(i) n times: (cpu ms each, wall ms each)."""
    c, t = usage(pid)[0], time.perf_counter()
    for i in range(n):
        f(i)
    return (usage(pid)[0] - c) * 1e3 / n, (time.perf_counter() - t) * 1e3 / n


def alone(cmd, data):
    """One daemon with nothing but us on the other end."""
    home = tempfile.mkdtemp(prefix='sn-')
    root, pier = os.path.join(home, 'disk'), os.path.join(home, 'pier')
    os.makedirs(os.path.join(root, 'many'))
    for i in range(MANY):
        open(os.path.join(root, 'many', 'file %05d.txt' % i), 'w').close()
    with open(os.path.join(root, 'f.bin'), 'wb') as f:
        f.write(data)
    s, r = Stub(pier), {}
    d = Daemon(cmd, pier, root, home)
    try:
        s.accept('a-token-for-testing')
        r['start ms'] = (time.perf_counter() - d.t0) * 1e3
        time.sleep(1)
        r['fresh MB'] = usage(d.pid)[1] / MB

        # reading: a 64 MB file in 4 MiB pieces, checked once, then timed
        k = SIZE // CHUNK
        pieces = [data[i * CHUNK:(i + 1) * CHUNK] for i in range(k)]
        for i, p in enumerate(pieces):
            body = s.ask(cord('read'), cord('/f.bin'), i * CHUNK, CHUNK)
            # [size mime modified offset length data]
            assert body.tail.tail.tail.tail.tail == int.from_bytes(p, 'little'), 'wrong bytes'
        reqs = [s.make(cord('read'), cord('/f.bin'), i * CHUNK, CHUNK) for i in range(k)]
        r['read cpu ms'], r['read ms'] = timed(d.pid, 4 * k, lambda i: (s.raw(reqs[i % k]), s.recv()))
        r['after reads MB'] = usage(d.pid)[1] / MB

        # writing: the same file, four times, each one finished and in place
        files = [[s.make(cord('write'), cord(f'/w{n}.bin'), cord(f'.sovnas-up-{n}'), i * CHUNK, octs(p), SIZE)
                  for i, p in enumerate(pieces)] for n in range(4)]
        r['write cpu ms'], r['write ms'] = timed(d.pid, 4 * k, lambda i: (s.raw(files[i // k][i % k]), s.recv()))
        for n in range(4):
            assert open(os.path.join(root, f'w{n}.bin'), 'rb').read() == data, 'written wrong'
        del files
        r['after writes MB'] = usage(d.pid)[1] / MB

        # a folder of 5000 files
        l, n = s.ask(cord('ls'), cord('/many')), 0
        while isinstance(l, Cell):
            l, n = l.tail, n + 1
        assert n == MANY, n
        q = s.make(cord('ls'), cord('/many'))
        r['ls cpu ms'], r['ls ms'] = timed(d.pid, 10, lambda i: (s.raw(q), s.recv()))
        r['after list MB'] = usage(d.pid)[1] / MB

        # straight to it over HTTP
        def get(_):
            assert transfer('GET', 'p=%2Ff.bin', 'a-token-for-testing', s.ver) == data
        def put(i):
            transfer('PUT', f'p=%2F&name=d{i}.bin', 'a-token-for-testing', s.ver, data)
            s.recv()                                    # [%changed dir]
        r['direct down cpu ms'], _ = timed(d.pid, 4, get)
        r['direct up cpu ms'], _ = timed(d.pid, 4, put)
        assert open(os.path.join(root, 'd3.bin'), 'rb').read() == data
        r['after direct MB'] = usage(d.pid)[1] / MB
    finally:
        r['peak MB'] = d.stop() / MB
        r['version'] = getattr(s, 'ver', '?')
        shutil.rmtree(home)
    return r


def idle(ds, secs):
    """All of them at once, connected to a ship that asks for nothing."""
    out = {}
    with tempfile.TemporaryDirectory(prefix='sn-') as t:
        up = []
        for i, (n, cmd) in enumerate(ds):
            home = os.path.join(t, str(i))
            s = Stub(os.path.join(home, 'pier'))
            d = Daemon(cmd, os.path.join(home, 'pier'), os.path.join(home, 'disk'), home, HTTP + i)
            s.accept('a-token-for-testing')
            up.append((n, s, d))
        time.sleep(2)
        c = [usage(d.pid)[0] for _, _, d in up]
        time.sleep(secs)
        for (n, s, d), c0 in zip(up, c):
            c1, m = usage(d.pid)
            out[n] = [{'idle cpu ms/min': (c1 - c0) * 1e3 * 60 / secs, 'idle MB': m / MB}]
            d.stop()
    return out


# ---------------------------------------------------- through a real ship ---

def ship_pids(pier):
    """The king and the serf of a ship, by the pier the serf was given."""
    out = subprocess.check_output(['ps', '-axo', 'pid=,ppid=,command='], text=True).splitlines()
    for l in out:
        pid, ppid, cmd = l.split(None, 2)
        if ' work ' in cmd and f'--snap-dir {os.path.realpath(pier)} ' in cmd + ' ':
            return int(ppid), int(pid)
    raise SystemExit(f'no ship is running from {pier}')


def through(cmd, data, ship, tag, chunk):
    """Uploads and downloads as the page does them, by way of the ship."""
    pier = os.path.join(DEV, 'ships', ship)
    home = tempfile.mkdtemp(prefix='sn-')
    king, serf = ship_pids(pier)
    d, r = Daemon(cmd, pier, os.path.join(home, 'disk'), home), {}
    log = os.path.join(pier, '.urb/log')
    size = lambda: int(subprocess.check_output(['du', '-sk', log], text=True).split()[0]) / 1024
    try:
        c = api.Client(ship)
        for _ in range(100):
            h = c.state()['host']
            if h['live'] and h['port'] == HTTP and usage(d.pid)[1] and os.path.isdir(os.path.join(home, 'disk')):
                break
            time.sleep(.2)
        else:
            raise SystemExit('the daemon never connected: ' + open(d.err.name).read())
        r['agent'], r['version'] = c.state()['version'], h['ver']
        assert c.opj({'op': 'mkdir', 'vol': 'host', 'path': '/B'})['ok']

        def run(name, n, f):
            a, g, t = [usage(p)[0] for p in (d.pid, king, serf)], size(), time.perf_counter()
            for _ in range(n):
                f()
            t = time.perf_counter() - t
            b = [usage(p)[0] for p in (d.pid, king, serf)]
            r[name + ' MB/s'] = n * len(data) / t / 1e6
            r[name + ' daemon ms'] = (b[0] - a[0]) * 1e3 / n
            r[name + ' ship ms'] = (b[1] + b[2] - a[1] - a[2]) * 1e3 / n
            r[name + ' log MB'] = (size() - g) / n

        def up():
            x = c.upload(data, tag, 'host', '/B', chunk=chunk)
            assert x['ok'], x
        def down():
            assert c.get('host', '/B/' + tag)[2] == data
        run('up', 1, up)
        assert open(os.path.join(home, 'disk/B', tag), 'rb').read() == data
        run('down', 3, down)
        r['after MB'] = usage(d.pid)[1] / MB
        run('direct down', 3, lambda: transfer('GET', f'p=%2FB%2F{tag}', h['token'], h['ver']))
        run('direct up', 1, lambda: transfer('PUT', f'p=%2FB&name=x{tag}', h['token'], h['ver'], data))
        assert open(os.path.join(home, 'disk/B', 'x' + tag), 'rb').read() == data
        r['ship MB'] = (usage(king)[1] + usage(serf)[1]) / MB
    finally:
        r['peak MB'] = d.stop() / MB
        shutil.rmtree(home)
    return r


# --------------------------------------------------------------- results ---

def main():
    p = argparse.ArgumentParser(description=__doc__.split('\n\n')[0])
    p.add_argument('--daemon', action='append', required=True, metavar='NAME=COMMAND')
    p.add_argument('--rounds', type=int, default=5)
    p.add_argument('--idle', type=int, default=0, help='only watch them do nothing for this many seconds')
    p.add_argument('--ship', help='go through this running fake ship')
    p.add_argument('--port', type=int, help="the ship's http port")
    p.add_argument('--chunk', type=int, default=4, help='MiB per upload request, with --ship')
    p.add_argument('--size', type=int, default=64, help='MB in the file to move')
    p.add_argument('--json', help='write every measurement here')
    a = p.parse_args()
    global SIZE
    SIZE = a.size * MB
    if a.port:
        api.PORTS[a.ship] = a.port
    ds = [x.split('=', 1) for x in a.daemon]
    ds = [(n, ' '.join(os.path.abspath(w) if os.path.exists(w) else w for w in shlex.split(c))) for n, c in ds]
    all_ = {n: [] for n, _ in ds}
    data = os.urandom(SIZE - 1) + b'\x01'
    if a.idle:
        all_ = idle(ds, a.idle)
    for i in range(0 if a.idle else a.rounds):
        for n, c in ds if i % 2 == 0 else ds[::-1]:
            tag = f'{time.time_ns()}.bin'
            r = through(c, data, a.ship, tag, a.chunk * MB) if a.ship else alone(c, data)
            all_[n].append(r)
            print(f'round {i + 1}/{a.rounds}: {n} done', file=sys.stderr, flush=True)
    if a.json:
        json.dump(all_, open(a.json, 'w'), indent=1)
    names = [n for n, _ in ds]
    print(f'{"":22s}' + ''.join(f'{n:>30s}' for n in names))
    for k in all_[names[0]][0]:
        row = []
        for n in names:
            v = [r[k] for r in all_[n]]
            row.append(v[0] if isinstance(v[0], str) else f'{statistics.median(v):.2f} ({min(v):.2f}-{max(v):.2f})')
        print(f'{k:22s}' + ''.join(f'{x:>30s}' for x in row))


if __name__ == '__main__':
    main()
