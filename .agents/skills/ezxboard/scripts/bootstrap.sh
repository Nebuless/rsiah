#!/usr/bin/env sh
# ezxboard CLI bootstrapper & preflight
# Checks Node >= 22.18.0, detects Cloudflare Managed Challenges on 403,
# installs $HOME/.local/bin/ezxboard, and verifies authentication.
set -eu

EZXBOARD_URL="${EZXBOARD_URL:-}"
EZXBOARD_TOKEN="${EZXBOARD_TOKEN:-}"
INSTALL_DIR="${EZXBOARD_BIN_DIR:-$HOME/.local/bin}"

if [ -z "$EZXBOARD_URL" ]; then
  echo "Error: EZXBOARD_URL is required (e.g. https://ezxboard.apps.<domain>)." >&2
  exit 1
fi
if [ -z "$EZXBOARD_TOKEN" ]; then
  echo "Error: EZXBOARD_TOKEN is required (Gateway PAT starting with epat_)." >&2
  exit 1
fi

# Strip trailing slash
EZXBOARD_URL="${EZXBOARD_URL%/}"

# 1. Check Node.js >= 22.18.0
if ! command -v node >/dev/null 2>&1; then
  echo "Error: node is required (>= 22.18.0) but was not found on PATH." >&2
  exit 1
fi
NODE_OK="$(node -e 'const [maj,min]=process.versions.node.split(".").map(Number); process.stdout.write((maj>22||(maj===22&&min>=18))?"ok":"old")')"
if [ "$NODE_OK" != "ok" ]; then
  echo "Error: Node.js >= 22.18.0 is required (found $(node -v))." >&2
  exit 1
fi

# 2. Download CLI while capturing headers & HTTP status to disambiguate 401 vs 403 WAF
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT
HDR_FILE="$TMP_DIR/headers.txt"
BODY_FILE="$TMP_DIR/ezxboard"

HTTP_CODE="$(printf 'header = "Authorization: Bearer %s"\n' "$EZXBOARD_TOKEN" | curl -sS -L -K - -D "$HDR_FILE" \
  -o "$BODY_FILE" \
  -w '%{http_code}' \
  "$EZXBOARD_URL/cli?format=executable")"

if [ "$HTTP_CODE" = "403" ]; then
  if grep -iq '^cf-mitigated:[[:space:]]*challenge' "$HDR_FILE" || grep -q 'challenges.cloudflare.com' "$BODY_FILE"; then
    CF_RAY="$(grep -i '^cf-ray:' "$HDR_FILE" | head -n 1 | tr -d '\r' | sed 's/^[^:]*:[[:space:]]*//')"
    echo "Error: Cloudflare Managed Challenge (HTTP 403, cf-mitigated: challenge${CF_RAY:+, cf-ray: $CF_RAY}) blocked $EZXBOARD_URL/cli." >&2
    echo "Your EZXBOARD_TOKEN is NOT necessarily invalid. Disable Bot Fight Mode (Free plan) or add a Cloudflare WAF Skip rule for /api/*, /cli, /llms.txt, and /webhooks/* on this zone." >&2
    exit 2
  fi
  echo "Error: Access forbidden (HTTP 403) from $EZXBOARD_URL/cli. Check that your token has access to ezxboard." >&2
  head -c 300 "$BODY_FILE" >&2 || true
  echo "" >&2
  exit 1
fi

if [ "$HTTP_CODE" = "401" ]; then
  echo "Error: Authentication rejected (HTTP 401) by $EZXBOARD_URL/cli. Check or refresh EZXBOARD_TOKEN (epat_...)." >&2
  exit 1
fi

if [ "$HTTP_CODE" != "200" ]; then
  echo "Error: Failed to download ezxboard CLI (HTTP $HTTP_CODE) from $EZXBOARD_URL/cli." >&2
  head -c 300 "$BODY_FILE" >&2 || true
  echo "" >&2
  exit 1
fi

mkdir -p "$INSTALL_DIR"
mv "$BODY_FILE" "$INSTALL_DIR/ezxboard"
chmod +x "$INSTALL_DIR/ezxboard"
echo "Installed ezxboard CLI to $INSTALL_DIR/ezxboard"

# 3. Save login (reads EZXBOARD_TOKEN from env, avoiding argv exposure) & verify
EZXBOARD_TOKEN="$EZXBOARD_TOKEN" "$INSTALL_DIR/ezxboard" login --url "$EZXBOARD_URL"
"$INSTALL_DIR/ezxboard" whoami
