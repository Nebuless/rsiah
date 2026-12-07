#!/usr/bin/env python3
"""glyph_synth.py - deterministic generative geometric/typographic SVG specimen generator.

Usage examples:
  glyph_synth.py specimen --seed 7 --palette ink-atelier --format svg --out /tmp/specimen.svg
  glyph_synth.py specimen --seed 7 --palette ink-atelier --format json
  glyph_synth.py palette --name sunrise-editorial --format json
  glyph_synth.py palette --all --format json

Stdlib only. Deterministic: output for a given seed/variant/palette is stable.
"""
import argparse
import hashlib
import json
import math
import random
import sys
from xml.sax.saxutils import escape

PALETTES = {
    "ink-atelier": {
        "name": "ink-atelier",
        "description": "Deep ink on warm paper; single vermilion accent.",
        "bg": "#F5EFE4",
        "fg": "#1C1B19",
        "accents": ["#C43D2B", "#2A5D4E", "#E1A03A"],
        "ink": "#1C1B19",
        "paper": "#F5EFE4",
    },
    "paper-night": {
        "name": "paper-night",
        "description": "Night paper with phosphor teal and amber type.",
        "bg": "#122322",
        "fg": "#E9F2EE",
        "accents": ["#43E0C0", "#F2B23E", "#FF7A6B"],
        "ink": "#E9F2EE",
        "paper": "#122322",
    },
    "sunrise-editorial": {
        "name": "sunrise-editorial",
        "description": "Editorial sunrise: coral, plum, gold on cream.",
        "bg": "#FFF6E9",
        "fg": "#2D1B29",
        "accents": ["#E4572E", "#7B2D6E", "#F2B23E"],
        "ink": "#2D1B29",
        "paper": "#FFF6E9",
    },
    "mono-ink": {
        "name": "mono-ink",
        "description": "Strict two-tone specimen; use for audit contrast checks.",
        "bg": "#FFFFFF",
        "fg": "#111111",
        "accents": ["#111111", "#555555", "#999999"],
        "ink": "#111111",
        "paper": "#FFFFFF",
    },
}

VARIANTS = ["specimen", "grid", "type"]

def _rng(seed, salt=""):
    return random.Random(hashlib.sha256(f"{seed}|{salt}".encode()).hexdigest())

def _hex_to_rgb(hexcolor):
    h = hexcolor.lstrip("#")
    if len(h) == 3:
        h = "".join(c * 2 for c in h)
    r, g, b = (int(h[i:i+2], 16) for i in (0, 2, 4))
    return r, g, b

def _luminance(rgb):
    def chan(c):
        c = c / 255.0
        return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4
    r, g, b = (chan(c) for c in rgb)
    return 0.2126 * r + 0.7152 * g + 0.0722 * b

def contrast_ratio(hex_a, hex_b):
    la = _luminance(_hex_to_rgb(hex_a))
    lb = _luminance(_hex_to_rgb(hex_b))
    hi, lo = max(la, lb), min(la, lb)
    return (hi + 0.05) / (lo + 0.05)

def _fmt_color(h):
    return str(h).upper()

def _bezier_path(rng, x, y, w, h):
    # Deterministic smooth curve inside bounding box
    p0x, p0y = x + rng.uniform(0, w * 0.3), y + rng.uniform(0, h)
    p3x, p3y = x + rng.uniform(w * 0.7, w), y + rng.uniform(0, h)
    c1x, c1y = x + rng.uniform(0, w), y + rng.uniform(0, h)
    c2x, c2y = x + rng.uniform(0, w), y + rng.uniform(0, h)
    return f"M {p0x:.1f} {p0y:.1f} C {c1x:.1f} {c1y:.1f}, {c2x:.1f} {c2y:.1f}, {p3x:.1f} {p3y:.1f}"

def build_specimen(seed, variant, palette, width=640, height=480):
    pal = PALETTES[palette]
    rng = _rng(seed, f"variant:{variant}")
    accents = pal["accents"]
    parts = []
    meta = {"variant": variant, "seed": seed, "palette": palette, "width": width, "height": height, "elements": []}
    # Background
    parts.append(f'<rect x="0" y="0" width="{width}" height="{height}" fill="{_fmt_color(pal["bg"])}"/>')
    meta["elements"].append({"type": "background", "color": pal["bg"]})

    if variant == "specimen":
        # Central glyph disc + construction arcs + label strip
        cx, cy = width / 2, height / 2 - 20
        r = min(width, height) * rng.uniform(0.20, 0.30)
        parts.append(f'<circle cx="{cx:.1f}" cy="{cy:.1f}" r="{r:.1f}" fill="none" stroke="{_fmt_color(accents[0])}" stroke-width="2" stroke-dasharray="6 4"/>')
        parts.append(f'<circle cx="{cx:.1f}" cy="{cy:.1f}" r="{r * 0.62:.1f}" fill="{_fmt_color(pal["fg"])}"/>')
        # orbiting accent dots
        for i, c in enumerate(accents):
            ang = rng.uniform(0, 2 * math.pi)
            rad = r * rng.uniform(1.15, 1.45)
            dx, dy = cx + rad * math.cos(ang), cy + rad * math.sin(ang)
            parts.append(f'<circle cx="{dx:.1f}" cy="{dy:.1f}" r="{7 + i * 2}" fill="{_fmt_color(c)}"/>')
            meta["elements"].append({"type": "orbit_dot", "color": c, "angle": round(ang, 3), "radius": round(rad, 1)})
        parts.append(f'<line x1="0" y1="{height - 64:.1f}" x2="{width}" y2="{height - 64:.1f}" stroke="{_fmt_color(pal["fg"])}" stroke-width="1.5"/>')
        parts.append(f'<text x="24" y="{height - 30:.1f}" font-family="monospace" font-size="18" fill="{_fmt_color(pal["fg"])}">{escape(f"seed={seed}")}</text>')
        meta["elements"].append({"type": "label", "text": f"seed={seed}"})

    elif variant == "grid":
        # Typographic grid of glyph tiles
        cols = 4 if rng.random() < 0.5 else 5
        rows = 3
        margin = 40
        cell = (min(width, height) - 2 * margin) / cols
        glyphs = "AaBbGgXxZz*&"
        for row in range(rows):
            for col in range(cols):
                gx = margin + col * cell + cell / 2
                gy = margin + row * cell + cell / 2
                ch = glyphs[(seed + row * cols + col) % len(glyphs)]
                accent = accents[(seed + row + col) % len(accents)]
                parts.append(f'<rect x="{gx - cell * 0.42:.1f}" y="{gy - cell * 0.42:.1f}" width="{cell * 0.84:.1f}" height="{cell * 0.84:.1f}" rx="6" fill="none" stroke="{_fmt_color(pal["fg"])}" stroke-width="1.5"/>')
                parts.append(f'<circle cx="{gx:.1f}" cy="{gy:.1f}" r="{cell * 0.30:.1f}" fill="{_fmt_color(accent)}" opacity="0.18"/>')
                parts.append(f'<text x="{gx:.1f}" y="{gy + cell * 0.14:.1f}" font-family="monospace" font-size="{cell * 0.42:.1f}" text-anchor="middle" fill="{_fmt_color(pal["fg"])}">{escape(ch)}</text>')
        meta["elements"].append({"type": "tile_grid", "cols": cols, "rows": rows})

    elif variant == "type":
        # Large typographic specimen with Bezier accents
        ch = "Inkling"
        parts.append(f'<text x="40" y="{height * 0.52:.1f}" font-family="serif" font-size="{height * 0.34:.1f}" font-weight="700" fill="{_fmt_color(pal["fg"])}">{escape(ch)}</text>')
        parts.append(f'<path d="{_bezier_path(rng, width * 0.08, height * 0.62, width * 0.84, height * 0.22)}" fill="none" stroke="{_fmt_color(accents[0])}" stroke-width="3"/>')
        parts.append(f'<rect x="40" y="{height * 0.82:.1f}" width="{width * 0.5:.1f}" height="6" fill="{_fmt_color(accents[1])}"/>')
        parts.append(f'<text x="40" y="{height * 0.94:.1f}" font-family="monospace" font-size="16" fill="{_fmt_color(pal["fg"])}">{escape(f"seed={seed}")}</text>')
        meta["elements"].append({"type": "large_type", "text": ch})

    svg = (f'<?xml version="1.0" encoding="UTF-8"?>\n'
           f'<svg xmlns="http://www.w3.org/2000/svg" width="{width}" height="{height}" viewBox="0 0 {width} {height}" role="img" aria-label="Generative glyph specimen seed {seed} variant {variant}">\n'
           + "\n".join(parts) + "\n</svg>\n")
    meta["svg_bytes"] = len(svg.encode("utf-8"))
    return svg, meta

def build_palette(name):
    pal = PALETTES[name]
    contrasts = {
        "bg_vs_fg": round(contrast_ratio(pal["bg"], pal["fg"]), 2),
        "bg_vs_accent0": round(contrast_ratio(pal["bg"], pal["accents"][0]), 2),
        "bg_vs_accent1": round(contrast_ratio(pal["bg"], pal["accents"][1]), 2),
        "bg_vs_accent2": round(contrast_ratio(pal["bg"], pal["accents"][2]), 2),
    }
    return {
        "name": pal["name"],
        "description": pal["description"],
        "colors": {"bg": pal["bg"], "fg": pal["fg"], "accents": pal["accents"], "ink": pal["ink"], "paper": pal["paper"]},
        "contrast": contrasts,
        "wcag": {
            "bg_vs_fg": _wcag_verdict(contrasts["bg_vs_fg"]),
            "bg_vs_accent0": _wcag_verdict(contrasts["bg_vs_accent0"]),
        },
    }

def _wcag_verdict(ratio):
    return {
        "aa_normal": ratio >= 4.5,
        "aa_large": ratio >= 3.0,
        "aaa_normal": ratio >= 7.0,
        "aaa_large": ratio >= 4.5,
    }

def cmd_specimen(args):
    svg, meta = build_specimen(args.seed, args.variant, args.palette, args.width, args.height)
    if args.format in ("svg", "all"):
        if args.out:
            with open(args.out, "w", encoding="utf-8") as fh:
                fh.write(svg)
            meta["out"] = args.out
        elif args.format == "svg":
            print(svg, end="")
            return 0
    if args.format in ("json", "all"):
        print(json.dumps({"success": True, "kind": "specimen", "meta": meta}, indent=2))
        return 0
    return 0

def cmd_palette(args):
    if args.all:
        payload = {"success": True, "kind": "palettes", "palettes": {n: build_palette(n) for n in PALETTES}}
    else:
        payload = {"success": True, "kind": "palette", "palette": build_palette(args.name)}
    print(json.dumps(payload, indent=2))
    return 0

def main():
    parser = argparse.ArgumentParser(description="Deterministic generative SVG specimen + curated palettes for Inkling.")
    sub = parser.add_subparsers(dest="cmd", required=True)

    sp = sub.add_parser("specimen", help="Generate a deterministic SVG specimen")
    sp.add_argument("--seed", type=int, required=True)
    sp.add_argument("--variant", choices=VARIANTS, default="specimen")
    sp.add_argument("--palette", choices=list(PALETTES), default="ink-atelier")
    sp.add_argument("--width", type=int, default=640)
    sp.add_argument("--height", type=int, default=480)
    sp.add_argument("--format", choices=["svg", "json", "all"], default="svg")
    sp.add_argument("--out", default=None, help="Output SVG path (json format ignores --out)")
    sp.set_defaults(func=cmd_specimen)

    pa = sub.add_parser("palette", help="Emit a curated color palette (JSON)")
    pa.add_argument("--name", choices=list(PALETTES), default="ink-atelier")
    pa.add_argument("--all", action="store_true", help="Emit every palette")
    pa.add_argument("--format", choices=["json"], default="json")
    pa.set_defaults(func=cmd_palette)

    args = parser.parse_args()
    try:
        return args.func(args)
    except Exception as exc:
        print(json.dumps({"success": False, "error": str(exc)}), file=sys.stderr)
        return 1

if __name__ == "__main__":
    sys.exit(main())
