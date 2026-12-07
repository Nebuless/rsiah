---
name: inkling-atelier-craft
title: "inkling-atelier-craft"
description: "Generative glyph/typography craft + WCAG/landmark lint for Inkling Micro-Atelier"
---

# inkling-atelier-craft

Reusable craft guidance for the Inkling Generative Typography & Micro-Atelier.

## Tools
- glyph_synth.py: /tmp/harsi-live-demo/inkling/tools/glyph_synth.py
  - `glyph_synth.py specimen --seed N [--variant specimen|grid|type] [--palette ink-atelier|paper-night|sunrise-editorial|mono-ink] [--format svg|json|all] [--out path]`
  - `glyph_synth.py palette --name NAME [--format json]`
  - `glyph_synth.py palette --all [--format json]`
  - Fully deterministic: same seed + variant + palette -> identical SVG bytes.
- contrast_lint.py: /tmp/harsi-live-demo/inkling/tools/contrast_lint.py
  - `contrast_lint.py contrast --fg HEX --bg HEX` (exit 2 if fails AA normal)
  - `contrast_lint.py html --file PATH` (exit 3 if landmark audit fails)
  - `contrast_lint.py audit --file PATH --palette NAME` (combined landmark + palette contrast; exit 3 on fail)

## Design invariants
- Always escape user/seed-derived text in SVG.
- Keep a single H1 per page and the header/nav/main/footer landmarks.
- Foreground/background pairs must meet at least WCAG AA normal (4.5:1); accents used only for large/decorative context or verified >= 3:1 (large) with non-text contrast needs (WCAG 1.4.11).
- Palette backgrounds must not rely on accents for essential state.
- Deterministic seeded generation: never let wall-clock/entropy leak into specimen output.

## Verification loop
1) Generate specimen + palette, 2) run contrast/audit, 3) report WCAG verdicts and landmark pass/fail.
