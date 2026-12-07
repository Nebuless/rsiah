#!/usr/bin/env python3
"""Audit a static HTML page. Local links only; contrast comes from a JSON token file."""

import argparse
import json
import re
from html.parser import HTMLParser
from pathlib import Path
from urllib.parse import unquote, urlsplit

VOID = set("area base br col embed hr img input link meta param source track wbr".split())
LANDMARKS = {"header": "banner", "nav": "navigation", "main": "main", "footer": "contentinfo"}
HEX = re.compile(r"#[0-9a-fA-F]{6}")


class Page(HTMLParser):
    """Check explicit nesting (optional HTML end tags are not inferred)."""

    def __init__(self) -> None:
        super().__init__()
        self.stack: list[str] = []
        self.hidden_depth: int | None = None
        self.seen: dict[str, int] = {}
        self.ids: set[str] = set()
        self.links: list[tuple[str, str, int]] = []
        self.issues: list[dict] = []
        self.landmarks: dict[str, int] = dict.fromkeys(LANDMARKS.values(), 0)
        self.doctype = False
        self.title = False

    def issue(self, check: str, message: str, line: int | None = None) -> None:
        item = {"check": check, "message": message}
        if line is not None:
            item["line"] = line
        self.issues.append(item)

    def handle_decl(self, decl: str) -> None:
        if decl.lower().split() == ["doctype", "html"]:
            if self.doctype or self.seen.get("html"):
                self.issue("structure", "HTML doctype must appear once before <html>", self.getpos()[0])
            self.doctype = True

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        values = {key: value or "" for key, value in attrs}
        line = self.getpos()[0]
        parent = self.stack[-1] if self.stack else None
        self.seen[tag] = self.seen.get(tag, 0) + 1
        if parent is None and tag != "html":
            self.issue("structure", f"<{tag}> is outside <html>", line)
        if ((tag == "html" and parent is not None)
                or (tag in {"head", "body"} and parent != "html")
                or (tag == "title" and parent != "head")
                or (parent == "html" and tag not in {"head", "body"})
                or (tag == "head" and self.seen.get("body"))):
            self.issue("structure", f"Misplaced <{tag}>", line)
        if tag == "html" and not values.get("lang", "").strip():
            self.issue("accessibility", "<html> needs a lang attribute", line)
        if tag == "img" and "alt" not in values:
            self.issue("accessibility", "<img> needs an alt attribute", line)
        if tag == "base":
            self.issue("links", "<base> is unsupported by this static link audit", line)
        implicit = LANDMARKS.get(tag, "")
        if tag in {"header", "footer"} and any(
            ancestor in {"article", "aside", "main", "nav", "section"} for ancestor in self.stack
        ):
            implicit = ""
        role = values.get("role", implicit).strip().split()
        hidden = bool({"hidden", "inert"} & values.keys()) or values.get("aria-hidden", "").lower() == "true"
        if not hidden and self.hidden_depth is None and role and role[0] in self.landmarks and "body" in self.stack:
            self.landmarks[role[0]] += 1
        if identifier := values.get("id"):
            if identifier in self.ids:
                self.issue("structure", f"Duplicate id {identifier!r}", line)
            self.ids.add(identifier)
        for attr in ("href", "src"):
            if attr in values and tag != "base":
                self.links.append((attr, values[attr], line))
        if tag not in VOID:
            if hidden and self.hidden_depth is None:
                self.hidden_depth = len(self.stack)
            self.stack.append(tag)

    def handle_startendtag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        foreign = "svg" in self.stack or "math" in self.stack or tag in {"svg", "math"}
        self.handle_starttag(tag, attrs)
        if tag not in VOID:
            if not foreign:
                self.issue("structure", f"<{tag}/> is not self-closing in HTML", self.getpos()[0])
            self.pop_element()

    def handle_endtag(self, tag: str) -> None:
        if self.stack and self.stack[-1] == tag:
            self.pop_element()
        else:
            self.issue("structure", f"Unexpected closing tag </{tag}>", self.getpos()[0])

    def pop_element(self) -> None:
        self.stack.pop()
        if self.hidden_depth == len(self.stack):
            self.hidden_depth = None

    def handle_data(self, data: str) -> None:
        if data.strip():
            if self.stack[-2:] == ["head", "title"]:
                self.title = True
            elif not self.stack or self.stack[-1] == "html":
                self.issue("structure", "Text outside <head> or <body>", self.getpos()[0])

    def finish(self) -> None:
        if not self.doctype:
            self.issue("structure", "Missing <!doctype html>")
        for tag in ("html", "head", "title", "body"):
            if self.seen.get(tag) != 1:
                self.issue("structure", f"Expected exactly one <{tag}>")
        if not self.title:
            self.issue("structure", "Missing nonempty <title>")
        if self.stack:
            self.issue("structure", f"Unclosed elements: {', '.join(self.stack)}")
        for role, count in self.landmarks.items():
            if not count or (role != "navigation" and count != 1):
                rule = "at least one" if role == "navigation" else "exactly one"
                self.issue("landmarks", f"Expected {rule} {role} landmark; found {count}")


def read_page(path: Path) -> Page:
    page = Page()
    page.feed(path.read_text(encoding="utf-8"))
    page.close()
    return page


def audit_links(page: Page, source: Path, root: Path) -> dict[str, int]:
    cache = {source: page.ids}
    stats = {"local": 0, "external_skipped": 0}
    for attr, raw, line in page.links:
        try:
            url = urlsplit(raw.strip())
            if url.scheme or url.netloc:
                stats["external_skipped"] += 1
                continue
            stats["local"] += 1
            if attr == "src" and not raw.strip():
                raise ValueError("empty src")
            path = unquote(url.path)
            if "\x00" in path or "\\" in path:
                raise ValueError("invalid local URL path")
            base = root if path.startswith("/") else source.parent
            target = (base / path.lstrip("/")).resolve() if path else source
            if not target.is_relative_to(root):
                raise ValueError("target is outside the site root")
            if target.is_dir():
                target = (target / "index.html").resolve()
            if not target.is_relative_to(root):
                raise ValueError("target is outside the site root")
            if not target.is_file():
                raise ValueError("target file is missing")
            if url.fragment and (target == source or target.suffix.lower() in {".html", ".htm"}):
                if target not in cache:
                    cache[target] = read_page(target).ids
                if unquote(url.fragment) not in cache[target]:
                    raise ValueError("fragment id is missing")
        except (OSError, RuntimeError, ValueError) as exc:
            page.issue("links", f"{attr}={raw!r}: {exc}", line)
    return stats


def luminance(color: str) -> float:
    channels = [int(color[i:i+2], 16) / 255 for i in (1, 3, 5)]
    linear = [x / 12.92 if x <= 0.04045 else ((x + 0.055) / 1.055) ** 2.4 for x in channels]
    return sum(weight * channel for weight, channel in zip((0.2126, 0.7152, 0.0722), linear))


def audit_contrast(page: Page, path: Path) -> list[dict]:
    results = []
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(data, dict):
            raise ValueError("expected a JSON object")
        tokens, pairs = data.get("tokens"), data.get("pairs")
        if not isinstance(tokens, dict) or not tokens:
            raise ValueError("expected a nonempty 'tokens' object")
        if not isinstance(pairs, list) or not pairs:
            raise ValueError("expected a nonempty 'pairs' array")
    except (OSError, ValueError) as exc:
        page.issue("contrast", str(exc))
        return results
    values = {}
    for name, color in tokens.items():
        if isinstance(color, str) and HEX.fullmatch(color):
            values[name] = luminance(color)
        else:
            page.issue("contrast", f"Token {name!r} must use #RRGGBB")
    for index, pair in enumerate(pairs, 1):
        fg = pair.get("foreground") if isinstance(pair, dict) else None
        bg = pair.get("background") if isinstance(pair, dict) else None
        large = pair.get("large_text", False) if isinstance(pair, dict) else False
        if not all(isinstance(name, str) and name in values for name in (fg, bg)) or not isinstance(large, bool):
            page.issue("contrast", f"Pair {index} needs valid foreground and background token names and optional boolean large_text")
            continue
        low, high = sorted((values[fg], values[bg]))
        ratio = (high + 0.05) / (low + 0.05)
        minimum = 3.0 if large else 4.5
        passed = ratio >= minimum
        results.append({"foreground": fg, "background": bg, "ratio": round(ratio, 3),
                        "minimum": minimum, "passed": passed})
        if not passed:
            page.issue("contrast", f"{fg!r} on {bg!r} is {ratio:.3f}:1; needs {minimum}:1")
    return results


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("html", type=Path, help="Page to audit (UTF-8, with explicit closing tags)")
    parser.add_argument("--root", type=Path, help="Site root for local URLs (default: HTML directory)")
    parser.add_argument("--tokens", required=True, type=Path,
                        help='JSON with tokens {"name":"#RRGGBB"} and pairs [{"foreground":"name","background":"name"}]')
    args = parser.parse_args()
    page = Page()
    report: dict = {"source": str(args.html), "links": {}, "contrast": []}
    try:
        source = args.html.resolve()
        root = args.root.resolve() if args.root else source.parent
        if not root.is_dir() or not source.is_relative_to(root):
            raise ValueError("HTML page must be inside the site root")
        page = read_page(source)
        page.finish()
        report["links"] = audit_links(page, source, root)
    except (OSError, RuntimeError, ValueError) as exc:
        page.issue("input", str(exc))
    report["contrast"] = audit_contrast(page, args.tokens)
    report.update(ok=not page.issues, landmarks=page.landmarks, issues=page.issues)
    print(json.dumps(report, indent=2))
    return int(not report["ok"])


if __name__ == "__main__":
    raise SystemExit(main())
