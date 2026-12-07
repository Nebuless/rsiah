#!/usr/bin/env python3
"""Generate deterministic, synthetic orbital telemetry (no live tracking data)."""

import argparse
import json
import math
from datetime import datetime, timedelta, timezone
from html import escape
from pathlib import Path

EPOCH = datetime(2042, 1, 1, tzinfo=timezone.utc)
PANEL = (240, 48)
METRICS = {
    "altitude_km": "Altitude (km)",
    "speed_km_s": "Speed (km/s)",
    "battery_pct": "Battery (%)",
    "temperature_c": "Temperature (°C)",
}


def sparkline(values: list[float], label: str) -> str:
    """Render a series with at least two points; labels are escaped for SVG."""
    width, height = PANEL
    low, high = min(values), max(values)
    points = " ".join(
        f"{2 + (width - 4) * i / (len(values) - 1):.2f},"
        f"{height / 2 if high == low else height - 2 - (height - 4) * (value - low) / (high - low):.2f}"
        for i, value in enumerate(values)
    )
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {width} {height}" '
        f'role="img" aria-label="{escape(label, quote=True)}"><polyline points="{points}" '
        'fill="none" stroke="currentColor" stroke-width="2"/></svg>'
    )


def build_telemetry(satellites: int, samples: int, interval: int, seed: int) -> dict:
    times = [
        (EPOCH + timedelta(seconds=i * interval)).isoformat().replace("+00:00", "Z")
        for i in range(samples)
    ]
    fleet = []
    for index in range(satellites):
        orbit_km = 420 + 6 * index
        period_s = math.tau * math.sqrt((6371 + orbit_km) ** 3 / 398600.4418)
        start_angle = math.tau * ((seed * 97 + index * 271) % 1024) / 1024
        series: dict[str, list[float]] = {key: [] for key in METRICS}
        for i in range(samples):
            phase = start_angle + math.tau * i * interval / period_s
            altitude = orbit_km + 12 * math.sin(phase)
            series["altitude_km"].append(round(altitude, 3))
            series["speed_km_s"].append(round(math.sqrt(398600.4418 / (6371 + altitude)), 4))
            series["battery_pct"].append(round(83 + 11 * math.cos(phase), 2))
            series["temperature_c"].append(round(19 + 7 * math.cos(phase - 0.4), 2))
        fleet.append({
            "id": f"SOL-{index + 1:03d}",
            "metrics": {key: values[-1] for key, values in series.items()},
            "series": series,
            "sparklines": {key: sparkline(series[key], label) for key, label in METRICS.items()},
        })
    return {
        "schema_version": 1, "synthetic": True, "seed": seed,
        "interval_seconds": interval, "timestamps": times, "satellites": fleet,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--satellites", type=int, default=3, help="Fleet size (1–100)")
    parser.add_argument("--samples", type=int, default=24, help="Samples per satellite (2–1000)")
    parser.add_argument("--interval", type=int, default=60, help="Sample interval in seconds (1–86400)")
    parser.add_argument("--seed", type=int, default=0, help="Synthetic orbit phase seed")
    parser.add_argument("-o", "--output", type=Path, help="Write JSON to this path instead of stdout")
    args = parser.parse_args()
    for name, lo, hi in (("satellites", 1, 100), ("samples", 2, 1000), ("interval", 1, 86400)):
        if not lo <= getattr(args, name) <= hi:
            parser.error(f"--{name} must be between {lo} and {hi}")
    payload = json.dumps(build_telemetry(args.satellites, args.samples, args.interval, args.seed),
                         ensure_ascii=False, indent=2, allow_nan=False) + "\n"
    if args.output is None:
        print(payload, end="")
    else:
        try:
            args.output.write_text(payload, encoding="utf-8")
        except OSError as exc:
            parser.exit(1, f"{parser.prog}: {exc}\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
