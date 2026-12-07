
import json, os, sys, hashlib, subprocess
sys.path.insert(0, "tools")
import url_canon as uc

cases = {
 "HTTPS://WWW.Ex.COM:443//a//b/?utm_source=x&utm_medium=y&b=2&a=1#frag": "https://ex.com/a/b?a=1&b=2",
 "http://Example.COM:80/p/?UTM_Campaign=z": "http://example.com/p",
 "example.com/x": "https://example.com/x",
 "//cdn.example.com/a/": "https://cdn.example.com/a",
 "https://ex.com/?utm_source=a": "https://ex.com",
 "https://ex.com/a?b=2&a=1": "https://ex.com/a?a=1&b=2",
 "https://[::1]:8443/a": "https://[::1]:8443/a",
 "  https://ex.com/a  ": "https://ex.com/a",
 "https://ex.com:443/": "https://ex.com",
}
fails = []
for raw, want in cases.items():
    got = uc.canonicalize(raw)["canonical"]
    if got != want: fails.append((raw, want, got))
for raw in list(cases):
    once = uc.canonicalize(raw)["canonical"]
    if once != uc.canonicalize(once)["canonical"]: fails.append(("idem", raw, once))

u = "https://sho.rt/x1"
s1, s2 = uc.badge_svg(u), uc.badge_svg(u)
assert s1 == s2, "svg not deterministic"
assert uc.badge_svg("https://sho.rt/x2") != s1, "svg collided"
assert s1.startswith("<svg") and s1.endswith("</svg>")
assert uc.canonicalize(u)["changes"] == [], uc.canonicalize(u)["changes"]
assert uc.badge_svg("HTTPS://WWW.Ex.com:443/a/?utm_source=1") == uc.badge_svg("https://ex.com/a")

g = uc.matrix(u); n = len(g)
assert all(len(r) == n for r in g)
for (r0, c0) in ((0,0),(0,n-7),(n-7,0)):
    assert g[r0][c0] == 1 and g[r0+6][c0+6] == 1 and g[r0+2][c0+2] == 1, "finder"
    assert g[r0][c0+1] == 1 and g[r0+1][c0+1] == 0, "finder ring"

os.makedirs("/tmp/uc", exist_ok=True)
def run(*a):
    return subprocess.run([sys.executable, "tools/url_canon.py", *a], capture_output=True, text=True)

r = run("--url", "HTTPS://WWW.Ex.com:443/a/?utm_source=1&b=2", "--svg", "/tmp/uc/b.svg", "--json")
assert r.returncode == 0, r.stderr
j = json.loads(r.stdout); assert j["ok"] and j["canonical"] == "https://ex.com/a?b=2"
assert hashlib.sha256(open("/tmp/uc/b.svg").read().encode()).hexdigest() == j["svg_sha256"]

r = run("--url", "https://sho.rt/x1", "--svg"); assert r.returncode == 0 and r.stdout.startswith("<svg")
r = run("--url", "https://sho.rt/x1", "--svg", "-"); assert r.stdout.startswith("<svg")
r = run("--url", "https://sho.rt/x1"); assert r.stdout.strip() == "https://sho.rt/x1"
r = run("--url", "   "); assert r.returncode == 2 and "empty URL" in r.stderr, (r.returncode, r.stderr)
for bad_url, needle in (("ftp://ex.com/a", "unsupported scheme"), ("javascript:alert(1)", "unsupported scheme"),
                        ("https:///nohost", "no host"), ("", "empty URL")):
    r = run("--url", bad_url)
    assert r.returncode == 2 and needle in r.stderr, (bad_url, r.returncode, r.stderr)

print(json.dumps({"ok": not fails, "failures": fails, "cases": len(cases), "svg_bytes": len(s1)}, indent=2))
