# Run 2: GPT-6 Luna vs DeepSeek-V4.1-Flash — URL Shortener Web Apps

- **Date:** 2026-12-07
- **Harness Commit:** `6905253` (`specloop/harsi-agent-v1-core`)
- **Models:**
  - `custom.crtxi-1/gpt-6-luna` (`[frontier]` profile) — built **LunaLink** (`http://omx.tailc3b28.ts.net:54687`)
  - `custom.crtxi-1/hf:deepseek-ai/DeepSeek-V4.1-Flash-1017` (`[small]` profile) — built **FlashCut** (`http://omx.tailc3b28.ts.net:43426`)

## Archived Reusable Tools & Skills

### GPT-6 Luna (`luna/`)
- `luna/tools/slug_gen.py` — URL normalizer/validator + collision-safe base62 & memorable slug generator (`--url`, `--style`, `--json`)
- `luna/tools/shortener_smoke.py` — Automated HTTP smoke verifier for `POST /api/shorten`, `GET /<slug>` 302 `Location` check, and click-count increment
- `luna/skills/luna-url-shortener-craft/SKILL.md` — Reusable SQLite-WAL URL shortener engineering skill
- Session Tier-1 prompt note: `luna-url-craft` (verified present in `harness.list()`)

### DeepSeek-V4.1-Flash (`deepseek/`)
- `deepseek/tools/url_canon.py` — URL canonicalizer (scheme/host normalization + `utm_*` tracking-param stripping) + deterministic inline SVG matrix badge generator
- `deepseek/tools/link_bench.py` — Automated HTTP 302 verifier + p50/p95 latency micro-benchmark
- `deepseek/tools/_fixture_shortener.py`, `_selftest.py`, `_selftest_url_canon.py` — Standalone verification fixtures
