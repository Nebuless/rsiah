# Local Backlog Sync & Offline Queue

Use this workflow when mirroring ezxboard tickets to a local file-backed task store (such as `Backlog.md` in `backlog/tasks/*.md`) or working offline with queued mutations.

## 1. Initialize Local Sync

Run from the primary git checkout (not a linked worktree):

```sh
ezxboard sync init backlog --dir backlog
```

This writes `sync: { backend: "backlog", dir: "backlog", autoSync: false }` into `.ezxboard/config.json`, creates `backlog/tasks/` and `backlog/config.yml`, and ensures `.ezxboard/backlog-sync-state.json` and `.ezxboard/offline-queue.json` are gitignored.

## 2. Two-Way 3-Way Sync

```sh
# Preview changes without modifying board or local files
ezxboard sync --dry-run --json

# Run full bidirectional sync (replays offline queue, imports new local tasks,
# exports new board tickets, and 3-way reconciles matched pairs)
ezxboard sync

# Restrict direction when needed
ezxboard sync --import-only
ezxboard sync --export-only
```

### Worktree Guard

Syncing from a secondary git worktree (`git worktree`) is blocked by default to avoid divergent local task mirrors across branches. Pass `--allow-worktree` only when you intentionally want to sync from a worktree.

### Field Mapping

- Board fields (`title`, `status`, `priority`, `assignee`, `labels`, `milestone`, `blockedBy`, and markdown `description` including Acceptance Criteria / Definition of Done) map bidirectionally to `Backlog.md` YAML frontmatter + body.
- Sync baselines and conflict records are stored in `.ezxboard/backlog-sync-state.json`.

## 3. Resolving Conflicts

When both the board and the local file changed the same field since the last sync baseline (or on a mismatched first sync), the item is quarantined as a conflict instead of silently overwriting either side.

```sh
# Inspect sync health, pending offline mutations, and active conflicts
ezxboard sync status --json

# Keep the local file's version and push it to ezxboard
ezxboard sync resolve <KEY|TASK-ID> --prefer local

# Keep the ezxboard version and overwrite the local file
ezxboard sync resolve <KEY|TASK-ID> --prefer board
```

## 4. Offline Fallback & Queue Replay

When the board is unreachable (network error, 5xx, or Cloudflare challenge), supported ticket commands (`ticket create`, `ticket propose`, `ticket update`, `ticket check-ac`, `ticket list`, `ticket show`, `inbox`) automatically fall back to the local backend and record pending mutations in `.ezxboard/offline-queue.json`.

Once connectivity is restored, run `ezxboard sync` to replay queued mutations in order and reconcile with the board.

Run `ezxboard doctor --json` at any time to check local sync backend health, unresolved sync conflicts, or pending offline queue items.
