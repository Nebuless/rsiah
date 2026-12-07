#!/usr/bin/env python3
"""contrast_lint.py - WCAG contrast + HTML5 landmark audit for Inkling micro-atelier.

Usage:
  contrast_lint.py contrast --fg "#1C1B19" --bg "#F5EFE4" [--text-size large]
  contrast_lint.py html --file index.html
  contrast_lint.py audit --file sample.html --palette ink-atelier

Stdlib only. Prints a JSON audit report on stdout.
"""
import argparse
import json
import re
import sys
from html.parser import HTMLParser

LANDMARK_TAGS = {
    "header": "banner",
    "main": "main",
    "nav": "navigation",
    "aside": "complementary",
    "footer": "contentinfo",
    "h1": "heading level 1",
    "h2": "heading level 2",
}

# WCAG 2.x thresholds
AA_NORMAL = 4.5
AA_LARGE = 3.0
AAA_NORMAL = 7.0
AAA_LARGE = 4.5

def hex_to_rgb(hexcolor):
    h = hexcolor.lstrip("#")
    if len(h) == 3:
        h = "".join(c * 2 for c in h)
    if len(h) != 6:
        raise ValueError(f"bad hex color: {hexcolor!r}")
    return tuple(int(h[i:i+2], 16) for i in (0, 2, 4))

def relative_luminance(rgb):
    def chan(c):
        c = c / 255.0
        return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4
    r, g, b = (chan(c) for c in rgb)
    return 0.2126 * r + 0.7152 * g + 0.0722 * b

def ratio(hex_a, hex_b):
    la = relative_luminance(hex_to_rgb(hex_a))
    lb = relative_luminance(hex_to_rgb(hex_b))
    hi, lo = max(la, lb), min(la, lb)
    return (hi + 0.05) / (lo + 0.05)

def verdict(r, size="normal"):
    if size == "large":
        aa = r >= AA_LARGE
        aaa = r >= AAA_LARGE
    else:
        aa = r >= AA_NORMAL
        aaa = r >= AAA_NORMAL
    return {
        "ratio": round(r, 2),
        "size": size,
        "aa": aa,
        "aa_large_or_normal": "large" if size == "large" else "normal",
        "aaa": aaa,
        "floor": "large_text" if size == "large" else "normal_text",
    }

class LandmarkParser(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.stack = []
        self.found = []
        self.missing_required = []
        self.roles = []
        self.lang = None
        self.has_title = False
        self.has_meta_viewport = False
        self.form_controls_without_labels = 0
        self.in_label_for = None

    def handle_starttag(self, tag, attrs):
        a = {k.lower(): (v if v is not None else "") for k, v in attrs}
        self.stack.append((tag, a))
        if tag == "html" and "lang" not in a:
            self.missing_required.append("html[lang]")
        if tag == "html" and "lang" in a:
            self.lang = a["lang"]
        if tag == "title":
            self.has_title = True
        if tag == "meta" and ("viewport" in a.get("name", "").lower() or "viewport" in a.get("content", "").lower()):
            self.has_meta_viewport = True
        if tag == "label":
            self.in_label_for = a.get("for") or "?"
        if tag in ("header", "main", "nav", "aside", "footer"):
            self.found.append({"tag": tag, "role": LANDMARK_TAGS.get(tag), "line": self.getpos()[0]})
        if tag == "h1":
            self.found.append({"tag": "h1", "role": LANDMARK_TAGS["h1"], "line": self.getpos()[0]})
        if tag == "role" or "role" in a:
            pass
        if "role" in a:
            self.roles.append({"role": a["role"], "tag": tag, "line": self.getpos()[0]})
        if tag in ("input", "select", "textarea"):
            # look for wrapping label: handled via in_label heuristics
            if not a.get("aria-label") and not a.get("aria-labelledby") and a.get("id") is None:
                self.form_controls_without_labels += 1

    def handle_startendtag(self, tag, attrs):
        self.handle_starttag(tag, attrs)
        self.handle_endtag(tag)

    def handle_endtag(self, tag):
        if self.stack and self.stack[-1][0] == tag:
            self.stack.pop()
        if tag == "label":
            self.in_label_for = None

def audit_html(html_text):
    parser = LandmarkParser()
    parser.feed(html_text)
    parser.close()
    found_tags = {f["tag"] for f in parser.found}
    required = ["header", "main", "nav", "footer"]
    missing = [t for t in required if t not in found_tags]
    h1_count = sum(1 for f in parser.found if f["tag"] == "h1")
    findings = []
    if not parser.lang:
        findings.append({"severity": "error", "code": "missing_lang", "message": "<html> missing lang attribute"})
    if not parser.has_title:
        findings.append({"severity": "warn", "code": "missing_title", "message": "missing <title>"})
    if not parser.has_meta_viewport:
        findings.append({"severity": "warn", "code": "missing_viewport", "message": "missing viewport meta"})
    if missing:
        findings.append({"severity": "error", "code": "missing_landmarks", "message": f"missing required semantic landmarks: {', '.join(missing)}", "missing": missing})
    if h1_count == 0:
        findings.append({"severity": "error", "code": "missing_h1", "message": "missing <h1>"})
    elif h1_count > 1:
        findings.append({"severity": "warn", "code": "multiple_h1", "message": f"{h1_count} <h1> elements (prefer one)"})
    if parser.form_controls_without_labels:
        findings.append({"severity": "warn", "code": "unlabeled_form_control", "message": f"{parser.form_controls_without_labels} form control(s) lack explicit label/aria-label/id"})
    for m in missing:
        pass
    score = 100
    for f in findings:
        score -= 20 if f["severity"] == "error" else 5
    score = max(0, score)
    return {
        "lang": parser.lang,
        "has_title": parser.has_title,
        "has_viewport": parser.has_meta_viewport,
        "landmarks": sorted(found_tags),
        "h1_count": h1_count,
        "roles": parser.roles,
        "findings": findings,
        "score": score,
        "pass": not any(f["severity"] == "error" for f in findings),
    }

def _wcag_table(hex_fg, hex_bg, size="normal"):
    r = ratio(hex_fg, hex_bg)
    return verdict(r, size)

def cmd_contrast(args):
    r = ratio(args.fg, args.bg)
    for size in ("normal", "large"):
        pass
    result = {
        "kind": "contrast",
        "fg": args.fg,
        "bg": args.bg,
        "ratio": round(r, 2),
        "normal": verdict(r, "normal"),
        "large": verdict(r, "large"),
        "pass": r >= AA_NORMAL,
    }
    print(json.dumps(result, indent=2))
    return 0 if result["pass"] else 2

def cmd_html(args):
    try:
        with open(args.file, "r", encoding="utf-8") as fh:
            html = fh.read()
    except OSError as exc:
        print(json.dumps({"success": False, "error": str(exc)}), file=sys.stderr)
        return 1
    report = audit_html(html)
    print(json.dumps({"success": True, "kind": "landmarks", "report": report}, indent=2))
    return 0 if report["pass"] else 3

def cmd_audit(args):
    try:
        with open(args.file, "r", encoding="utf-8") as fh:
            html = fh.read()
    except OSError as exc:
        print(json.dumps({"success": False, "error": str(exc)}), file=sys.stderr)
        return 1
    report = audit_html(html)
    palette_contrast = None
    if args.palette:
        # Inline palette lookup mirroring glyph_synth palettes
        PALETTES = {
            "ink-atelier": {"bg": "#F5EFE4", "fg": "#1C1B19", "accents": ["#C43D2B", "#2A5D4E", "#E1A03A"]},
            "paper-night": {"bg": "#122322", "fg": "#E9F2EE", "accents": ["#43E0C0", "#F2B23E", "#FF7A6B"]},
            "sunrise-editorial": {"bg": "#FFF6E9", "fg": "#2D1B29", "accents": ["#E4572E", "#7B2D6E", "#F2B23E"]},
            "mono-ink": {"bg": "#FFFFFF", "fg": "#111111", "accents": ["#111111", "#555555", "#999999"]},
        }
        pal = PALETTES[args.palette]
        palette_contrast = {
            "palette": args.palette,
            "bg_vs_fg": _wcag_table(pal["fg"], pal["bg"], "normal"),
            "bg_vs_accent0": _wcag_table(pal["accents"][0], pal["bg"], "normal"),
        }
    out = {
        "success": True,
        "kind": "audit",
        "landmarks": report,
        "palette_contrast": palette_contrast,
        "pass": report["pass"] and (palette_contrast is None or palette_contrast["bg_vs_fg"]["aa"]),
    }
    print(json.dumps(out, indent=2))
    return 0 if out["pass"] else 3

def main():
    parser = argparse.ArgumentParser(description="WCAG contrast + HTML5 semantic landmark audit.")
    sub = parser.add_subparsers(dest="cmd", required=True)

    c = sub.add_parser("contrast", help="Check a single fg/bg pair")
    c.add_argument("--fg", required=True)
    c.add_argument("--bg", required=True)
    c.set_defaults(func=cmd_contrast)

    h = sub.add_parser("html", help="Audit HTML5 semantic landmarks")
    h.add_argument("--file", required=True)
    h.set_defaults(func=cmd_html)

    a = sub.add_parser("audit", help="Combined landmark + palette contrast audit")
    a.add_argument("--file", required=True)
    a.add_argument("--palette", choices=["ink-atelier", "paper-night", "sunrise-editorial", "mono-ink"], default="ink-atelier")
    a.set_defaults(func=cmd_audit)

    args = parser.parse_args()
    try:
        return args.func(args)
    except Exception as exc:
        print(json.dumps({"success": False, "error": str(exc)}), file=sys.stderr)
        return 1

if __name__ == "__main__":
    sys.exit(main())
