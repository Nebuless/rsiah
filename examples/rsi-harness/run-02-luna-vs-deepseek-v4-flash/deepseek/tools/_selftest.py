#!/usr/bin/env python3
"""Self-tests for tools/url_canon.py and tools/link_bench.py (stdlib only).

  python3 tools/_selftest.py
"""
import json, os, socket, subprocess, sys, time

HERE = os.path.dirname(os.path.abspath(__file__))
PY = sys.executable
results = []


def check(name, ok, detail=""):
    results.append({"test": name, "ok": bool(ok), "detail": detail})
    return ok


def start_fixture(port, bad=False):
    for suffix in ("", "-wal", "-shm"):
        p = f"/tmp/selftest-{port}.sqlite3{suffix}"
        if os.path.exists(p):
            os.remove(p)
    env = {**os.environ, "FIXTURE_DB": f"/tmp/selftest-{port}.sqlite3",
           "FIXTURE_PORT": str(port), "FIXTURE_BAD": "1" if bad else "0"}
    proc = subprocess.Popen([PY, os.path.join(HERE, "_fixture_shortener.py"), str(port)],
                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=env)
    for _ in range(100):
        try:
            socket.create_connection(("127.0.0.1", port), 0.3).close()
            return proc
        except OSError:
            if proc.poll() is not None:
                raise RuntimeError(f"fixture died on port {port}")
            time.sleep(0.1)
    proc.terminate()
    raise RuntimeError(f"fixture not ready on port {port}")


def bench(port, count):
    r = subprocess.run([PY, os.path.join(HERE, "link_bench.py"),
                        "--base-url", f"http://127.0.0.1:{port}", "--count", str(count)],
                       capture_output=True, text=True)
    try:
        return r.returncode, json.loads(r.stdout)
    except json.JSONDecodeError:
        return r.returncode, {"parse_error": r.stdout + r.stderr}


# ---- url_canon -----------------------------------------------------------
r = subprocess.run([PY, os.path.join(HERE, "_selftest_url_canon.py")], capture_output=True, text=True)
try:
    canon = json.loads(r.stdout)
except json.JSONDecodeError:
    canon = {"ok": False, "failures": [r.stdout + r.stderr]}
check("url_canon: canonicalization/svg/cli", r.returncode == 0 and canon.get("ok"), canon.get("failures"))

# ---- link_bench: happy path ---------------------------------------------
proc = start_fixture(8766)
try:
    code, good = bench(8766, 25)
    check("link_bench: 302 + exact Location + clicks + latency", code == 0 and good.get("ok"),
          f"302={good.get('redirect', {}).get('status_302')} "
          f"loc={good.get('redirect', {}).get('exact_location')} "
          f"p50={good.get('latency_ms', {}).get('p50')} p95={good.get('latency_ms', {}).get('p95')}")
    check("link_bench: canonical target (utm_* stripped)",
          good.get("expected_location") == "https://example.com/docs?a=1&b=2", good.get("expected_location"))
    check("link_bench: no redirect following", good.get("redirect", {}).get("followed_redirects") is False)
    check("link_bench: p50 <= p95", good.get("latency_ms", {}).get("p50", 1e9) <= good.get("latency_ms", {}).get("p95", -1))
finally:
    proc.terminate(); proc.wait(timeout=10)

# ---- link_bench: broken server must fail loudly --------------------------
proc = start_fixture(8767, bad=True)
try:
    code, bad = bench(8767, 3)
    check("link_bench: detects 301 instead of 302", code == 1 and bad.get("ok") is False,
          bad.get("failures", [])[:1])
    check("link_bench: detects wrong Location", bad.get("redirect", {}).get("exact_location") == "0/3")
    check("link_bench: detects missing click tracking", bad.get("clicks", {}).get("ok") is False,
          bad.get("clicks"))
finally:
    proc.terminate(); proc.wait(timeout=10)

# ---- link_bench: unreachable host -> JSON error, exit 1 ------------------
code, down = bench(8799, 2)
check("link_bench: unreachable base-url reports JSON error", code == 1 and "error" in down, down.get("error"))

failed = [x for x in results if not x["ok"]]
print(json.dumps({"ok": not failed, "passed": len(results) - len(failed),
                  "total": len(results), "results": results}, indent=2))
raise SystemExit(0 if not failed else 1)
