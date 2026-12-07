
"""Minimal reference shortener fixture for self-testing tools/link_bench.py.

sqlite3 in WAL mode, JSON /api/shorten, /api/links, and a 302 with an exact
canonical Location header. Set FIXTURE_BAD=1 to simulate a broken server.

  FIXTURE_PORT=8765 python3 tools/_fixture_shortener.py
"""
import json, os, sqlite3, sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from url_canon import canonicalize

DB = os.environ.get("FIXTURE_DB", "/tmp/fixture.sqlite3")
BAD = os.environ.get("FIXTURE_BAD") == "1"
PORT = int(os.environ.get("FIXTURE_PORT", "8765"))

def db():
    c = sqlite3.connect(DB)
    c.execute("PRAGMA journal_mode=WAL")
    c.execute("CREATE TABLE IF NOT EXISTS links(slug TEXT PRIMARY KEY, url TEXT, clicks INT DEFAULT 0)")
    c.commit()
    return c

class H(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    def log_message(self, *a): pass
    def _send(self, code, body=b"", headers=None):
        self.send_response(code)
        for k, v in (headers or {}).items(): self.send_header(k, v)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
    def do_POST(self):
        if self.path != "/api/shorten":
            return self._send(404, b'{"error":"nf"}', {"Content-Type": "application/json"})
        n = int(self.headers.get("Content-Length") or 0)
        payload = json.loads(self.rfile.read(n) or b"{}")
        canon = canonicalize(payload.get("url", ""))["canonical"]
        c = db()
        row = c.execute("SELECT slug FROM links WHERE url=?", (canon,)).fetchone()
        if row:
            slug = row[0]
        else:
            slug = "l%06d" % (int(__import__("hashlib").sha256(canon.encode()).hexdigest()[:6], 16) % 10**6)
            c.execute("INSERT INTO links(slug,url) VALUES(?,?)", (slug, canon)); c.commit()
        c.close()
        body = json.dumps({"slug": slug, "short_url": "http://127.0.0.1:%d/%s" % (PORT, slug),
                           "canonical": canon}).encode()
        self._send(200, body, {"Content-Type": "application/json"})
    def do_GET(self):
        p = urlsplit(self.path).path
        if p == "/api/links":
            c = db(); rows = c.execute("SELECT slug,url,clicks FROM links").fetchall(); c.close()
            body = json.dumps({"links": [{"slug": s, "url": u, "clicks": k} for s, u, k in rows]}).encode()
            return self._send(200, body, {"Content-Type": "application/json"})
        slug = p.lstrip("/")
        c = db(); row = c.execute("SELECT url FROM links WHERE slug=?", (slug,)).fetchone()
        if not row:
            c.close(); return self._send(404, b"nf")
        if BAD:
            c.close(); return self._send(301, b"", {"Location": row[0] + "/"})
        c.execute("UPDATE links SET clicks=clicks+1 WHERE slug=?", (slug,)); c.commit(); c.close()
        self._send(302, b"", {"Location": row[0], "Cache-Control": "no-store"})

if __name__ == "__main__":
    ThreadingHTTPServer(("127.0.0.1", PORT), H).serve_forever()
