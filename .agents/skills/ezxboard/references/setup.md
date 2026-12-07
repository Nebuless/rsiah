# Setup, Auth & Troubleshooting

Use this guide when connecting a machine or repository to **ezxboard** for the first time, or when debugging `ezxboard doctor --json` / HTTP errors.

## 1. Prerequisites

- **Node.js `>= 22.18.0`** (`node -v`).
- **ezxboard URL** (e.g. `https://ezxboard.apps.<domain>`) — passed via `EZXBOARD_URL` or `--url`.
- **Auth token**: EveryApp Gateway Personal Access Token (`epat_...`) created in the Gateway under **Manage workspace → Tokens**, or interactive `ezxboard login`.

## 2. Install the CLI

Prefer running `scripts/bootstrap.sh` (it checks Node, probes headers for Cloudflare challenges, installs `$HOME/.local/bin/ezxboard`, and verifies `ezxboard whoami`):

```sh
EZXBOARD_URL="https://ezxboard.apps.<domain>" \
EZXBOARD_TOKEN="epat_..." \
sh .agents/skills/ezxboard/scripts/bootstrap.sh
```

Or install directly if `ezxboard` is already present:

```sh
ezxboard update
ezxboard skill install
```

Make sure `$HOME/.local/bin` is on `PATH`.

## 3. Authenticate

- **Headless / remote agent (recommended):** Save or export your Gateway PAT:
  ```sh
  ezxboard login --url "https://ezxboard.apps.<domain>" --token "$EZXBOARD_TOKEN"
  ```
  If another EveryApp CLI on this machine already has a Gateway `epat_...` token, test it first — **do not** ask the user for a new token until you verify whether a `403` is a real scope error vs a Cloudflare edge challenge (see §5).
- **Interactive terminal:** `ezxboard login --url "https://ezxboard.apps.<domain>"`.
- Verify: `ezxboard whoami --json`.

## 4. Connect the Current Repository

Always connect to the project matching the **current repository** (do not hardcode another repo's slug unless the user explicitly asked):

```sh
ezxboard projects --json
ezxboard init --slug <repo-slug> --name "<Project Name>"
ezxboard doctor --json
```

`ezxboard init` writes `.ezxboard/config.json`, `.ezxboard/AGENT.md`, and appends the concise pointer block to `AGENTS.md`.

## 5. Error Disambiguation (`401` vs `403` vs Cloudflare WAF)

Never blindly blame the token on a `403`. Inspect HTTP status, `content-type`, and `cf-mitigated`:

| Response                                                                         | Meaning                                                                                                      | Action                                                                                                                                                                                                                                                                                         |
| -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `401` JSON (`bearer_required` / `invalid_token`)                                 | Missing, expired, or invalid `epat_...` token                                                                | Ask user for a valid Gateway PAT (`Manage workspace → Tokens`) and re-run `ezxboard login`                                                                                                                                                                                                     |
| `403` JSON (`no_app_access` / `token_scope`)                                     | Token is valid at the Gateway but lacks access to `ezxboard`                                                 | Ask user to grant app access or mint a token scoped to `ezxboard`                                                                                                                                                                                                                              |
| `403` HTML with `cf-mitigated: challenge` (or `<title>Just a moment...</title>`) | **Cloudflare Bot Fight Mode / WAF Managed Challenge** intercepted the datacenter IP before reaching ezxboard | **Do NOT request a new token or try to bypass the challenge.** Stop and report the Cloudflare block (include the `cf-ray` header) and tell the user to disable Bot Fight Mode (Free plan) or add a WAF Skip rule for `/api/*`, `/cli`, `/llms.txt`, and `/webhooks/*` on their Cloudflare zone |
