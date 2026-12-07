# Working Tickets End-to-End

Use this workflow to pick up, execute, and hand off tickets from ezxboard safely.

## 1. Check the Queue

```sh
ezxboard inbox --assignee <your-agent-name> --json
```

Inspect:

- `wip` (`inProgress`, `maxInProgress`, `atCapacity`) and `dispatchHint`
- `needsReply`: tickets assigned to you that received a new human comment (web, Linear, or GitHub) — prioritize these first!
- `unclaimedTodo`: ready, unblocked `todo` tickets.

Never start a new ticket if `wip.atCapacity` is `true` unless the user explicitly overrides WIP.

## 2. Claim & Inspect

```sh
ezxboard ticket claim <KEY> --assignee <your-agent-name> --comment "Starting work on <KEY>."
ezxboard ticket show <KEY> --json
```

- If `claim` returns HTTP `409`, another worker holds an active lease — leave it alone and pick another ticket.
- Read the full ticket description, labels, dependencies (`blockedBy`), and thread messages before editing code.

## 3. Execute in an Isolated Branch / Worktree

- Branch naming convention: `ezxb/<KEY>-<short-slug>`.
- For long runs (>15 min), renew your lease periodically:
  ```sh
  ezxboard ticket heartbeat <KEY> --assignee <your-agent-name>
  ```
- Post concise progress updates when hitting milestones:
  ```sh
  ezxboard ticket comment <KEY> "Implemented X; running test suite."
  ```
- Check off Acceptance Criteria or Definition of Done checkboxes atomically as you complete them (one invocation per 1-based index):
  ```sh
  ezxboard ticket check-ac <KEY> --index 1 --if-assigned-to <your-agent-name>
  ezxboard ticket check-ac <KEY> --index 2 --if-assigned-to <your-agent-name>
  ```
  Pass `--dod` for Definition of Done items or `--uncheck` to revert a checkbox.

## 4. Handle Blockers & Questions Cleanly

- **Need a human decision or missing secret:**
  ```sh
  ezxboard ticket ask <KEY> "<concise question with options>" --if-assigned-to <your-agent-name>
  ```
  `ticket ask` sets `awaitingHuman: true` (pausing lease reaping and freeing WIP) and posts your question. Stop working this ticket until the human replies.
- **Cannot finish / handing back to queue:**
  ```sh
  ezxboard ticket release <KEY> --status todo --if-assigned-to <your-agent-name> --comment "Releasing: <reason>"
  ```

## 5. Verify & Move to Review

Before marking `in_review`:

1. Run the repository's formatter, typecheck, test suite, and build.
2. Push your branch / open a PR (if requested by project policy) and attach the PR URL:
   ```sh
   ezxboard ticket update <KEY> \
     --status in_review \
     --pr "https://github.com/owner/repo/pull/123" \
     --if-assigned-to <your-agent-name> \
     --comment "Ready for review. Verification: <commands run and results>."
   ```
3. Use `in_review` **only** while a PR is open and awaiting review/merge. Once the PR has passed review, merged, and shipped, move the ticket directly to `done` (never leave merged/shipped tickets in `in_review`):
   ```sh
   ezxboard ticket update <KEY> \
     --status done \
     --pr "https://github.com/owner/repo/pull/123" \
     --if-assigned-to <your-agent-name> \
     --comment "Merged and shipped."
   ```
