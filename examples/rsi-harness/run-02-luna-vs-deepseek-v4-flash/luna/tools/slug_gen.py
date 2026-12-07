#!/usr/bin/env python3
"""URL validation and collision-aware short slug generation."""
import argparse, json, secrets, string
from urllib.parse import urlsplit, urlunsplit

ALPHABET = string.digits + string.ascii_lowercase + string.ascii_uppercase
ADJECTIVES = ("amber", "brisk", "calm", "daring", "eager", "gentle", "happy", "keen", "lucky", "merry", "quick", "wise")
NOUNS = ("bird", "comet", "fern", "harbor", "island", "jazz", "maple", "otter", "river", "star", "tiger", "willow")

def normalize_url(value: str) -> str:
    """Require absolute HTTP(S) URL and normalize host/scheme while preserving path/query."""
    value = value.strip()
    parts = urlsplit(value)
    if parts.scheme.lower() not in ("http", "https") or not parts.hostname:
        raise ValueError("URL must be an absolute http:// or https:// URL")
    if parts.username is not None or parts.password is not None:
        raise ValueError("URLs containing credentials are not accepted")
    try:
        host = parts.hostname.encode("idna").decode("ascii").lower()
        port = parts.port
    except (UnicodeError, ValueError) as exc:
        raise ValueError("Invalid URL host or port") from exc
    if any(c.isspace() for c in value):
        raise ValueError("URL cannot contain whitespace")
    netloc = host + ((f":{port}") if port and not ((parts.scheme.lower()=="http" and port==80) or (parts.scheme.lower()=="https" and port==443)) else "")
    return urlunsplit((parts.scheme.lower(), netloc, parts.path or "/", parts.query, ""))

def base62_slug(length=7, exists=None):
    """Generate an unpredictable slug, retrying while exists(slug) is true."""
    if length < 1: raise ValueError("length must be positive")
    for _ in range(100):
        slug = ''.join(secrets.choice(ALPHABET) for _ in range(length))
        if exists is None or not exists(slug): return slug
    raise RuntimeError("Could not find an unused slug after 100 attempts")

def memorable_slug(exists=None):
    """Generate adjective-noun-number slug; caller's exists check prevents collisions."""
    for _ in range(100):
        slug = f"{secrets.choice(ADJECTIVES)}-{secrets.choice(NOUNS)}-{secrets.randbelow(1000):03d}"
        if exists is None or not exists(slug): return slug
    raise RuntimeError("Could not find an unused slug after 100 attempts")

def main():
    p=argparse.ArgumentParser(description=__doc__); p.add_argument('--url',required=True); p.add_argument('--style',choices=('base62','memorable'),default='base62'); p.add_argument('--json',action='store_true'); a=p.parse_args()
    try:
        url=normalize_url(a.url); slug=base62_slug() if a.style=='base62' else memorable_slug()
    except ValueError as e: p.error(str(e))
    result={'url':url,'slug':slug,'style':a.style}
    print(json.dumps(result,sort_keys=True) if a.json else slug)
if __name__=='__main__': main()
