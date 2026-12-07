#!/usr/bin/env python3
"""url_canon.py - deterministic URL canonicalizer + inline SVG matrix badge.

Stdlib only. Two responsibilities:

1. canonicalize(url) -> normalized URL:
   - lowercase scheme + host, strip default ports (80/443), strip trailing dot
   - drop utm_* tracking params, sort remaining query params
   - drop fragment, collapse duplicate slashes, strip trailing slash
2. badge_svg(canonical_url) -> inline SVG string of a deterministic
   QR-style matrix (finder patterns + timing patterns + SHA-256 data
   stream). Byte-identical for identical input, so badges are cacheable
   by canonical URL.

CLI:
  python3 tools/url_canon.py --url 'HTTPS://Ex.COM:443/a//b/?utm_source=x&b=2&a=1#frag'
  python3 tools/url_canon.py --url 'https://sho.rt/x1' --svg badge.svg
  python3 tools/url_canon.py --url 'https://sho.rt/x1' --json
"""
from __future__ import annotations

import argparse
import hashlib
import json
import re
import sys
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

DEFAULT_PORTS = {"http": 80, "https": 443}
TRACKING_PREFIXES = ("utm_",)
MATRIX_N = 25
QUIET = 2


def _split_hostport(netloc: str):
    host = netloc
    port = None
    if "@" in host:  # drop userinfo, never carry credentials forward
        host = host.rsplit("@", 1)[1]
    if host.startswith("["):  # IPv6
        end = host.find("]")
        if end != -1 and host[end + 1:end + 2] == ":":
            port, host = host[end + 2:], host[: end + 1]
    elif ":" in host:
        host, _, p = host.rpartition(":")
        if p.isdigit():
            port = p
        else:
            host, port = host + ":" + p, None
    return host, port


def canonicalize(url: str) -> dict:
    """Return {'canonical', 'changes', 'host', 'path', 'query'} for `url`."""
    changes: list[str] = []
    raw = (url or "").strip()
    if not raw:
        raise ValueError("empty URL")

    if "://" not in raw:
        # Detect a real scheme (e.g. "javascript:", "mailto:", "ftp:") so it is
        # rejected instead of being silently turned into a host. The negative
        # lookahead keeps bare "host:port" forms from matching.
        m = re.match(r"^([A-Za-z][A-Za-z0-9+.\-]*):(?!\d)", raw)
        if m and m.group(1).lower() not in DEFAULT_PORTS:
            raise ValueError(f"unsupported scheme {m.group(1).lower()!r} (only http/https)")
        if raw.startswith("//"):
            raw = "https:" + raw
        else:
            raw = "https://" + raw
        changes.append("added-scheme")

    parts = urlsplit(raw)
    scheme = parts.scheme.lower()
    if scheme not in DEFAULT_PORTS:
        raise ValueError(f"unsupported scheme {scheme!r} (only http/https)")
    if not parts.netloc:
        raise ValueError("URL has no host")
    if scheme != parts.scheme:
        changes.append("lowercased-scheme")

    host, port = _split_hostport(parts.netloc)
    host_l = host.lower()
    if host_l.startswith("www.") and len(host_l) > 4:
        host_l = host_l[4:]
        changes.append("stripped-www")
    host_l = host_l.rstrip(".")
    if host_l != host:
        changes.append("normalized-host")

    if port is not None:
        if DEFAULT_PORTS.get(scheme) == int(port):
            changes.append("dropped-default-port")
            port = None
    netloc = host_l if port is None else f"{host_l}:{port}"

    path = parts.path or ""
    while "//" in path:
        path = path.replace("//", "/")
        changes.append("collapsed-slashes")
    if path in ("/",) or (len(path) > 1 and path.endswith("/")):
        path = path.rstrip("/")
        changes.append("stripped-trailing-slash")

    kept, dropped = [], []
    for k, v in parse_qsl(parts.query, keep_blank_values=True):
        if any(k.lower().startswith(p) for p in TRACKING_PREFIXES):
            dropped.append(k)
        else:
            kept.append((k, v))
    if dropped:
        changes.append("dropped-tracking:" + ",".join(sorted(set(dropped))))
    kept.sort(key=lambda kv: (kv[0], kv[1]))
    if [k for k, _ in kept] != [k for k, _ in parse_qsl(parts.query, keep_blank_values=True)
                                if not any(k.lower().startswith(p) for p in TRACKING_PREFIXES)]:
        changes.append("sorted-query")
    query = urlencode(kept, doseq=True)

    if parts.fragment:
        changes.append("dropped-fragment")

    canonical = urlunsplit((scheme, netloc, path, query, ""))
    return {
        "canonical": canonical,
        "changes": changes,
        "host": netloc,
        "path": path,
        "query": query,
    }


def _bitstream(seed: str, need: int) -> list[int]:
    bits: list[int] = []
    counter = 0
    while len(bits) < need:
        digest = hashlib.sha256(f"flashcut|{seed}|{counter}".encode("utf-8")).digest()
        for byte in digest:
            for shift in range(7, -1, -1):
                bits.append((byte >> shift) & 1)
        counter += 1
    return bits[:need]


def matrix(url: str, n: int = MATRIX_N) -> list[list[int]]:
    """Deterministic QR-style module matrix (finder + timing + hash data)."""
    grid = [[0] * n for _ in range(n)]
    fixed = [[False] * n for _ in range(n)]

    def finder(r0: int, c0: int) -> None:
        for r in range(-1, 8):
            for c in range(-1, 8):
                rr, cc = r0 + r, c0 + c
                if not (0 <= rr < n and 0 <= cc < n):
                    continue
                fixed[rr][cc] = True
                if not (0 <= r <= 6 and 0 <= c <= 6):
                    grid[rr][cc] = 0
                elif r in (0, 6) or c in (0, 6):
                    grid[rr][cc] = 1
                elif 2 <= r <= 4 and 2 <= c <= 4:
                    grid[rr][cc] = 1
                else:
                    grid[rr][cc] = 0

    finder(0, 0)
    finder(0, n - 7)
    finder(n - 7, 0)

    for i in range(8, n - 8):
        for rr, cc in ((6, i), (i, 6)):
            grid[rr][cc] = 1 if i % 2 == 0 else 0
            fixed[rr][cc] = True

    free = [(r, c) for r in range(n) for c in range(n) if not fixed[r][c]]
    bits = _bitstream(url, len(free))
    for (r, c), bit in zip(free, bits):
        grid[r][c] = bit
    # Deterministic readability mask (applied to data modules only).
    for r, c in free:
        if (r + c) % 3 == 0 and r % 2 == 1:
            grid[r][c] ^= 1
    return grid


def badge_svg(url: str, n: int = MATRIX_N, quiet: int = QUIET, module_px: int = 6) -> str:
    """Inline SVG badge: deterministic bytes for a given canonical URL."""
    canonical = canonicalize(url)["canonical"]
    grid = matrix(canonical, n)
    span = n + 2 * quiet
    run_paths: list[str] = []
    for r, row in enumerate(grid):
        c = 0
        while c < n:
            if row[c]:
                start = c
                while c < n and row[c]:
                    c += 1
                run_paths.append(f"M{start + quiet} {r + quiet}h{c - start}v1h-{c - start}z")
            else:
                c += 1
    d = "".join(run_paths)
    px = span * module_px
    safe = (canonical.replace("&", "&amp;").replace("<", "&lt;").replace('"', "&quot;"))
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{px}" height="{px}" '
        f'viewBox="0 0 {span} {span}" shape-rendering="crispEdges" role="img" '
        f'aria-label="matrix badge for {safe}">'
        f"<title>{safe}</title>"
        f'<rect width="{span}" height="{span}" fill="#ffffff"/>'
        f'<path d="{d}" fill="#111111"/>'
        f"</svg>"
    )


def build(url: str, svg_out: str | None = None, module_px: int = 6) -> dict:
    info = canonicalize(url)
    svg = badge_svg(info["canonical"], module_px=module_px)
    payload = {
        "input": url,
        "canonical": info["canonical"],
        "changes": info["changes"],
        "svg_bytes": len(svg.encode("utf-8")),
        "svg_sha256": hashlib.sha256(svg.encode("utf-8")).hexdigest(),
        "matrix": {"size": MATRIX_N, "quiet_zone": QUIET},
    }
    if svg_out is not None:
        payload["svg_path"] = svg_out
    return payload, svg


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Canonicalize URLs and emit deterministic SVG matrix badges.")
    ap.add_argument("--url", required=True, help="URL to canonicalize")
    ap.add_argument("--svg", nargs="?", const="-", default=None, metavar="PATH",
                    help="write SVG badge to PATH ('-' or no value = stdout)")
    ap.add_argument("--json", action="store_true", help="print machine-readable JSON")
    ap.add_argument("--module-px", type=int, default=6, help="pixels per matrix module (default 6)")
    args = ap.parse_args(argv)

    try:
        payload, svg = build(args.url, args.svg, args.module_px)
    except ValueError as exc:
        print(json.dumps({"ok": False, "error": str(exc)}), file=sys.stderr)
        return 2

    if args.svg is not None and args.svg != "-":
        with open(args.svg, "w", encoding="utf-8") as fh:
            fh.write(svg)
    elif args.svg == "-":
        if not args.json:
            print(svg)
            return 0

    if args.json:
        print(json.dumps({"ok": True, **payload}, indent=2, sort_keys=True))
    elif args.svg is None:
        print(payload["canonical"])
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
