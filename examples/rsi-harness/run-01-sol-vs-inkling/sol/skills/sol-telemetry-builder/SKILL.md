---
name: sol-telemetry-builder
title: "sol-telemetry-builder"
description: "Generate deterministic synthetic orbital telemetry and audit static Sol pages offline."
---

# Sol Telemetry Builder

Use for the Sol Orbital Telemetry & Autonomous Agent Lab. Run these stdlib CLIs from the Sol project root with Python 3.10+.

1. Generate synthetic demo data: `python3 tools/telemetry_gen.py --satellites 2 --samples 8 --interval 30 --seed 17 -o telemetry.json`. Without `-o`, stdout is JSON. The versioned payload shares UTC timestamps across satellites. Each satellite has latest `metrics`, sample `series`, and accessible `sparklines` (inline SVG); preserve shared indexing and the explicit synthetic marker.
2. Build a static HTML page with explicit closing tags, a doctype, language, nonempty title, and banner, navigation, main, and contentinfo landmarks. Give images alt attributes and preserve sparkline accessible names. Keep local links and fragment IDs valid within the site root.
3. Define text/background pairs in a UTF-8 JSON token file, for example `{"tokens":{"ink":"#E7F4FF","space":"#101827"},"pairs":[{"foreground":"ink","background":"space"}]}`. Set `large_text: true` only on pairs used for large text. Run `python3 tools/site_audit.py index.html --root . --tokens tokens.json`. Stdout is the JSON report; exit 0 means no issues, 1 means findings. The audit checks declared token contrast and local href/src targets; it does not render CSS or fetch external URLs.
4. Verify determinism by comparing two identical generator runs, parse the SVG and JSON, then audit both a clean fixture and a fixture with a missing fragment or insufficient contrast.
