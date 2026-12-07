#!/usr/bin/env python3
"""link_bench.py - HTTP verifier + latency micro-benchmark for a URL shortener.

Checks, per iteration, against --base-url:
  1. POST /api/shorten  -> 2xx with a slug/code and (optionally) canonical target
  2. GET  /<slug>       -> exactly 302 and Location header == expected canonical
                           target (redirects are never followed)
  3. GET  /api/links    -> click counter for the slug advanced by one

Prints a JSON report with p50/p95 latencies (redirect round-trips).
Exit code 0 when every check passed, 1 otherwise.

  python3 tools/link_bench.py --base-url http://127.0.0.1:8000 --count 25
"""
from __future__ import annotations

import argparse
import http.client
import json
import os
import socket
import statistics
import sys
import time
from urllib.parse import urlsplit

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from url_canon import canonicalize  # noqa: E402

REQUIRED_STATUS = 302


def _pct(samples: list[float], q: float) -> float:
    if not samples:
        return 0.0
    ordered = sorted(samples)
    if len(ordered) == 1:
        return round(ordered[0], 3)
    rank = max(1, min(len(ordered), int(round(q * len(ordered) + 0.5))))
    return round(ordered[rank - 1], 3)


class Client:
    def __init__(self, base_url: str, timeout: float = 10.0):
        parts = urlsplit(base_url)
        if parts.scheme not in ("http", "https"):
            raise ValueError(f"unsupported scheme: {parts.scheme!r}")
        self.scheme = parts.scheme
        self.netloc = parts.netloc
        self.prefix = (parts.path or "").rstrip("/")
        self.timeout = timeout

    def request(self, method: str, path: str, body: bytes | None = None,
                headers: dict | None = None):
        cls = http.client.HTTPSConnection if self.scheme == "https" else http.client.HTTPConnection
        conn = cls(self.netloc, timeout=self.timeout)
        hdrs = {"Connection": "close", "User-Agent": "link-bench/1.0", **(headers or {})}
        try:
            conn.request(method, self.prefix + path, body=body, headers=hdrs)
            resp = conn.getresponse()
            raw = resp.read()
            return resp.status, dict(resp.getheaders()), raw
        finally:
            conn.close()


def _json(raw: bytes):
    try:
        return json.loads(raw.decode("utf-8"))
    except Exception:
        return None


def _pick(obj: dict | None, *keys, default=None):
    if not isinstance(obj, dict):
        return default
    for k in keys:
        if k in obj and obj[k] is not None:
            return obj[k]
    return default


def _find_link(payload, slug: str):
    if isinstance(payload, dict):
        for key in ("links", "items", "data", "results"):
            if isinstance(payload.get(key), list):
                payload = payload[key]
                break
        else:
            payload = [payload]
    if not isinstance(payload, list):
        return None
    for item in payload:
        if isinstance(item, dict) and str(_pick(item, "slug", "code", "id", default="")) == slug:
            return item
    return None


def _clicks(item) -> int:
    val = _pick(item, "clicks", "click_count", "hits", "count", default=0)
    try:
        return int(val)
    except (TypeError, ValueError):
        return 0


def bench(base_url: str, count: int, target: str, timeout: float) -> dict:
    client = Client(base_url, timeout)
    failures: list[str] = []
    latencies: list[float] = []
    report: dict = {"base_url": base_url.rstrip("/"), "target": target, "iterations": count}

    t0 = time.perf_counter()
    status, _, raw = client.request(
        "POST", "/api/shorten", json.dumps({"url": target}).encode(),
        {"Content-Type": "application/json", "Accept": "application/json"})
    shorten_ms = (time.perf_counter() - t0) * 1000.0
    payload = _json(raw)
    report["shorten"] = {"status": status, "ms": round(shorten_ms, 3)}

    slug = _pick(payload, "slug", "code", "id", "short_code")
    if not (200 <= status < 300) or not slug:
        failures.append(f"POST /api/shorten -> {status} (slug={slug!r})")
        report["failures"] = failures
        report["ok"] = False
        return report
    slug = str(slug)
    short_url = _pick(payload, "short_url", "shortUrl", "url_short", default="")
    expected = _pick(payload, "canonical", "canonical_url", "target", "url", default=None)
    if not expected:
        expected = canonicalize(target)["canonical"]

    report.update({"slug": slug, "short_url": short_url, "expected_location": expected})
    report["shorten"]["canonicalized"] = expected != target

    _, _, raw = client.request("GET", "/api/links", headers={"Accept": "application/json"})
    before = _clicks(_find_link(_json(raw), slug))

    status_ok = loc_ok = 0
    observed_locations: set[str] = set()
    for i in range(count):
        started = time.perf_counter()
        try:
            code, headers, _ = client.request("GET", f"/{slug}", headers={"Accept": "*/*"})
        except (socket.timeout, OSError, http.client.HTTPException) as exc:
            failures.append(f"iter {i}: transport error {type(exc).__name__}: {exc}")
            continue
        latencies.append((time.perf_counter() - started) * 1000.0)
        if code == REQUIRED_STATUS:
            status_ok += 1
        else:
            failures.append(f"iter {i}: status {code} != {REQUIRED_STATUS}")
        location = headers.get("Location") or headers.get("location") or ""
        observed_locations.add(location)
        if location == expected:
            loc_ok += 1
        else:
            failures.append(f"iter {i}: Location {location!r} != {expected!r}")

    _, _, raw = client.request("GET", "/api/links", headers={"Accept": "application/json"})
    after = _clicks(_find_link(_json(raw), slug))
    delta = after - before
    clicks_ok = delta == len(latencies) and len(latencies) == count

    report["redirect"] = {
        "status_302": f"{status_ok}/{count}",
        "exact_location": f"{loc_ok}/{count}",
        "distinct_locations": sorted(observed_locations)[:5],
        "followed_redirects": False,
    }
    report["clicks"] = {"before": before, "after": after, "delta": delta,
                        "expected_delta": len(latencies), "ok": clicks_ok}
    report["latency_ms"] = {
        "count": len(latencies),
        "p50": _pct(latencies, 0.50),
        "p95": _pct(latencies, 0.95),
        "min": round(min(latencies), 3) if latencies else 0.0,
        "max": round(max(latencies), 3) if latencies else 0.0,
        "mean": round(statistics.fmean(latencies), 3) if latencies else 0.0,
    }
    if not clicks_ok:
        failures.append(f"clicks delta {delta} != expected {len(latencies)}")
    report["failures"] = failures
    report["ok"] = not failures
    return report


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Verify 302 redirects + click tracking, report p50/p95 latency.")
    ap.add_argument("--base-url", required=True, help="e.g. http://127.0.0.1:8000")
    ap.add_argument("--count", type=int, default=20, help="redirect iterations (default 20)")
    ap.add_argument("--target-url", default="https://example.com/docs?utm_source=bench&b=2&a=1",
                    help="long URL to shorten (tracking params are stripped)")
    ap.add_argument("--timeout", type=float, default=10.0, help="per-request timeout seconds")
    args = ap.parse_args(argv)

    try:
        report = bench(args.base_url, max(1, args.count), args.target_url, args.timeout)
    except Exception as exc:  # noqa: BLE001 - CLI boundary
        print(json.dumps({"ok": False, "base_url": args.base_url,
                          "error": f"{type(exc).__name__}: {exc}"}, indent=2))
        return 1
    print(json.dumps(report, indent=2, sort_keys=True))
    return 0 if report.get("ok") else 1


if __name__ == "__main__":
    raise SystemExit(main())
