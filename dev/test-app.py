#!/usr/bin/env python3
"""
test-app.py <sovnas program>: the local app against a ship that attacks it.

Plays a hostile ship that answers everything with something meant to run in the
browser, and pokes at the app the way another web page or program could.
"""
import http.client, http.server, re, subprocess, sys, threading, urllib.parse

fails = 0
def ok(name, yes, more=''):
    global fails
    fails += not yes
    print(('PASS ' if yes else 'FAIL ') + name + ('' if yes else f': {more}'))

EVIL = b'<script>steal()</script>'
seen = []

class Ship(http.server.BaseHTTPRequestHandler):
    def do(self):
        n = int(self.headers.get('content-length') or 0)
        seen.append((self.command, self.path, dict(self.headers), self.rfile.read(n)))
        if self.path == '/~/login':
            self.send_response(204)
            self.send_header('set-cookie', 'urbauth-~zod=0v1.secret; Path=/')
            self.end_headers()
            return
        kind = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query).get('kind', ['text/html'])[0]
        self.send_response(200)
        self.send_header('content-type', kind)
        self.send_header('set-cookie', 'sovnas-app=mine; Path=/')
        self.send_header('location', 'http://evil.example/')
        self.send_header('content-length', str(len(EVIL)))
        self.end_headers()
        self.wfile.write(EVIL)
    do_GET = do_POST = do_PUT = do
    def log_message(self, *a): pass

ship = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Ship)
threading.Thread(target=ship.serve_forever, daemon=True).start()
app = subprocess.Popen([sys.argv[1], 'app', '--ship', f'http://127.0.0.1:{ship.server_port}', '--no-open'], stdout=subprocess.PIPE, text=True)
try:
    url = urllib.parse.urlparse(app.stdout.readline().strip())
    host, port = url.netloc, url.port

    def ask(path, method='GET', body=None, **h):
        c = http.client.HTTPConnection('127.0.0.1', port, timeout=10)
        c.putrequest(method, path, skip_host=True, skip_accept_encoding=True)
        h.setdefault('host', host)
        if body is not None: h['content-length'] = str(len(body))
        for k, v in h.items(): c.putheader(k.replace('_', '-'), v)
        c.endheaders(body)
        r = c.getresponse()
        return r.status, {k.lower(): v for k, v in r.getheaders()}, r.read()

    ok('nothing without the secret', all(ask(p)[0] == 403 for p in ['/', '/apps/sovnas/', '/session.js', '/apps/sovnas/api/state', '/lan/x', '/azimuth/~zod']))
    ok('a wrong secret', ask('/start?k=' + '0' * 64)[0] == 403)
    st, h, _ = ask(f'{url.path}?{url.query}')
    cookie = h['set-cookie'].split(';')[0]
    ok('the cookie is out of reach of scripts and other sites', st == 302 and 'HttpOnly' in h['set-cookie'] and 'SameSite=Strict' in h['set-cookie'])
    ok('another name for this computer is refused (dns rebinding)', all(ask('/apps/sovnas/', host=x, cookie=cookie)[0] == 403 for x in ['evil.example', f'127.0.0.1:{port}', 'localhost']))
    o = f'http://{host}'
    ok('requests from another site are refused', ask('/apps/sovnas/api/state', cookie=cookie, sec_fetch_site='cross-site')[0] == 403
       and ask('/apps/sovnas/api/do', 'POST', b'x', cookie=cookie, origin='http://evil.example')[0] == 403
       and ask('/apps/sovnas/api/do', 'POST', b'x', cookie=cookie)[0] == 403)
    ok('it wants a login first', ask('/apps/sovnas/', cookie=cookie)[0] == 302 and ask('/apps/sovnas/api/state', cookie=cookie)[0] == 403 and not seen)
    st, h, _ = ask('/~/login', 'POST', b'password=lidlut-tabwed-pillex-ridrup', cookie=cookie, origin=o)
    ok('logs in, and keeps the ship\'s cookie to itself', st == 302 and 'set-cookie' not in h)

    st, h, b = ask('/apps/sovnas/', cookie=cookie)
    ok('the page is ours, not the ship\'s', st == 200 and b'<div id="root">' in b and EVIL not in b)
    ok('so are its scripts, worker and session', all(EVIL not in ask(p, cookie=cookie)[2] for p in ['/apps/sovnas/assets/index.js?v=1', '/apps/sovnas/sw.js', '/session.js', '/apps/sovnas/evil.js', '/evil', '/~/evil']))
    ok('under a strict policy', "default-src 'none'" in h['content-security-policy'] and "'unsafe-inline'" not in re.search(r'script-src[^;]*', h['content-security-policy']).group())
    n = len(seen)
    bad = []
    for kind in ['text/html', 'image/svg+xml', 'application/xhtml+xml', 'text/javascript', 'TEXT/HTML; charset=x', 'application/xml', '']:
        st, h, b = ask('/apps/sovnas/api/file?kind=' + urllib.parse.quote(kind), cookie=cookie)
        if h['content-type'] != 'application/octet-stream' or 'sandbox' not in h['content-security-policy'] or h['x-content-type-options'] != 'nosniff': bad.append(kind)
        if 'set-cookie' in h or 'location' in h: bad.append(kind + ' headers')
    ok('nothing the ship sends can run', not bad, bad)
    got = seen[n:]
    ok('the ship is sent its own cookie and never our secret', all(x[2].get('cookie') == 'urbauth-~zod=0v1.secret' for x in got) and not any(url.query[2:] in str(x) for x in seen))
    ok('only the api is passed on', ask('/apps/other/', cookie=cookie)[0] == 404 and ask('/~/scry/x.json', cookie=cookie)[0] == 404 and len(seen) == n + 7)
    ok('the network path is off unless asked for', ask('/lan/~zod/raw', cookie=cookie)[0] == 404)
    r = subprocess.run([sys.argv[1], 'app', '--ship', 'http://ship.example.com', '--no-open'], capture_output=True, text=True)
    ok('plain http to the internet is refused', r.returncode == 2 and 'https' in r.stderr)
finally:
    app.kill()
print('ALL APP TESTS PASSED' if not fails else f'{fails} FAILED')
sys.exit(1 if fails else 0)
