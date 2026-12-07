# Herdr (`herdr-app` / `hc`) Setup, Mod & Watcher

Use this guide to connect **Herdr** to ezxboard for local terminal-based ticket dispatch, live reply forwarding, and the native `herdr-app` GUI mod.

## 1. Prerequisites

- `ezxboard` CLI installed and authenticated (`ezxboard whoami`).
- Repository initialized (`ezxboard init --slug <repo-slug>`).
- `hc` CLI (and optionally `herdr-app` desktop GUI) installed on the machine.

## 2. Install the Native `herdr-app` Mod

```sh
ezxboard herdr install-mod
```

This installs `mod.json` and `main.js` into your local `herdr-app` mods directory so you can view and dispatch tickets directly from Herdr's command palette and sidebar.

## 3. Start the Herdr Watcher

Start the background watcher terminal (long-polls `/api/v1/projects/:project/events`, launches ticket terminals via `hc`, and forwards human web/Linear/GitHub replies into live ticket terminals):

```sh
ezxboard herdr start
```

Or run the watcher directly with custom flags:

```sh
ezxboard watch \
  --surface hc \
  --agent claude \
  --machine "$(hostname)"
```

Useful operational commands:

```sh
ezxboard herdr status            # inspect watcher & active ticket terminals
ezxboard herdr dispatch <KEY>    # manually launch a terminal for a specific ticket
ezxboard herdr focus <KEY>       # focus the live terminal for a ticket
ezxboard herdr stop              # stop the background watcher
```

## 4. Optional Webhook Integration with Herdr

If you run a remote/HTTPS Herdr webhook receiver instead of (or alongside) the local event-stream watcher:

```sh
ezxboard webhook add \
  --name herdr \
  --surface herdr \
  --url "https://<your-herdr-endpoint>/webhook" \
  --secret "<HERDR_WEBHOOK_SECRET>" \
  --events ticket.created,ticket.updated,ticket.released,message.posted

ezxboard webhook test herdr
ezxboard webhook logs --name herdr --limit 20
```

Note: Outbound ezxboard webhooks require a public `https://` URL (localhost and RFC1918 private IPs are blocked by SSRF validation). For local machines without a public HTTPS tunnel, use `ezxboard herdr start` / `ezxboard watch` (outbound long-polling over HTTPS — no inbound port required).

## 5. Verify Health

```sh
ezxboard doctor --json
```

`ezxboard doctor` verifies CLI/server parity, local `.ezxboard/` config, and whether the `herdr-app` mod is installed when `herdr-app` is present.
