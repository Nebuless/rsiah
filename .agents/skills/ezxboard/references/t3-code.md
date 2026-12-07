# T3 Code Dispatcher & Webhook Setup

Use this guide to connect a **T3 Code** thread as a thin ezxboard dispatcher that receives signed webhooks and delegates coding work into isolated worktrees.

## 1. Architecture Rules (Keep the Dispatcher Thin)

- **Never do heavy coding directly in the dispatcher thread.** Keep the dispatcher context small so it stays fast across many webhook wakeups.
- **Delegate every coding ticket into an isolated worktree:**
  - Use `delegate_task({ isolation: "worktree", mode: "async", role: "implementation", ... })`
  - Branch convention: `ezxb/<KEY>-<slug>`
  - Give each child clear ownership: ticket key, assignee name, acceptance criteria, and instructions to run checks + `ezxboard ticket update <KEY> --status in_review --if-assigned-to <assignee>` while the PR awaits review/merge.
  - Once a PR has passed review, merged, and shipped, transition the ticket to `done` (`ezxboard ticket update <KEY> --status done --if-assigned-to <assignee>`) — never leave merged/shipped tickets in `in_review`.
- **Untrusted webhook payload invariant:** Webhook prompts must interpolate **only IDs/keys** (`{{body.event}}`, `{{body.eventId}}`, `{{body.ticket.key}}`) — never freeform titles or message bodies. Always fetch authoritative state with `ezxboard inbox --json` and `ezxboard ticket show <KEY> --json`.

## 2. Create the T3 Code Webhook Schedule

1. Inside the dedicated T3 Code dispatcher thread, inspect existing schedules with `list_scheduled_tasks` to avoid duplicates.
2. Generate a shared HMAC signing secret (for example: `openssl rand -hex 32`) that you will configure identically on both the T3 Code webhook and ezxboard.
3. Create a webhook-triggered scheduled task with `schedule_task`:
   - Set `bindToCurrentThread: true` so deliveries wake this dedicated dispatcher thread.
   - Configure the webhook trigger with `secret: "<T3_WEBHOOK_SECRET>"` and `filter: 'body.trigger == "dispatch"'` (without the dispatch-only filter, routine agent status updates and comments will re-wake the dispatcher).
   - Use the ID-only prompt returned by `ezxboard prompt dispatcher --slug <slug>` (or `ezxboard init` / `.ezxboard/AGENT.md`).
   - Record the returned **webhook URL** and **task ID**.

## 3. Register the Webhook in ezxboard

Pass the **exact same** `<T3_WEBHOOK_SECRET>` you configured in `schedule_task`:

```sh
ezxboard webhook add \
  --name t3-code \
  --surface t3-code \
  --url "<T3_WEBHOOK_URL>" \
  --secret "<T3_WEBHOOK_SECRET>" \
  --events ticket.created,ticket.updated,ticket.released,message.posted
```

Store the T3 task ID in `.ezxboard/config.json` (or pass `--task-id <id>` when verifying), then test and verify:

```sh
ezxboard webhook test t3-code
ezxboard webhook verify --json
ezxboard doctor --json
```

## 4. Dispatcher Wakeup Loop

When a webhook wakes the dispatcher thread:

1. Run `ezxboard inbox --json`.
2. Check `wip` (`inProgress` / `maxInProgress`).
3. For each item in `needsReply`: read `ezxboard ticket show <KEY> --json` and either reply/delegate a follow-up in its worktree.
4. For each item in `unclaimedTodo` (while `!wip.atCapacity`):
   - Claim the ticket: `ezxboard ticket claim <KEY> --assignee t3-agent`
   - Delegate into an isolated worktree (`delegate_task` with `isolation: "worktree"`, `mode: "async"`).
5. When a delegated PR passes review, merges, and ships, move its ticket from `in_review` to `done` (`ezxboard ticket update <KEY> --status done --if-assigned-to t3-agent`).
6. End the turn — do not poll delegated children in a loop.

## 5. Debugging Webhook Drift

- Check delivery attempts and HTTP status codes:
  ```sh
  ezxboard webhook logs --name t3-code --limit 20
  ```
- Re-check local vs server parity:
  ```sh
  ezxboard doctor --json
  ```
- Remember: agent CLI/MCP comments classify as `trigger: "update"` (not `"dispatch"`) so agents never self-wake in a loop; human web/Linear/GitHub comments classify as `trigger: "dispatch"`.
