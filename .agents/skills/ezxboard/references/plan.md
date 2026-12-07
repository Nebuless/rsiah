# Planning & Decomposing Tickets

Use this workflow when turning a rough request, spec, or large ticket into clear, executable vertical-slice tickets.

## 1. Clarify Before Writing Tickets

- Inspect the codebase first to ground assumptions in real files and architecture.
- If key requirements, UX choices, or scope boundaries are ambiguous, ask concise, targeted questions (either directly in chat or via `ezxboard ticket ask <KEY> "..."`) before creating child tickets.
- Share a short proposal (goal, approach, slice breakdown, verification plan) and confirm alignment before publishing a batch.

## 2. Use the Ticket Templates

Structure ticket bodies consistently using the bundled templates:

- Feature slice: `templates/ticket-feature.md`
- Bug fix: `templates/ticket-bug.md`
- Parent / epic tracker: `templates/ticket-epic.md`

Every executable ticket must include:

- Concrete file paths / modules likely touched
- Clear, testable acceptance criteria
- Verification commands to run before `in_review`

## 3. Publish Idempotently Without Webhook Storms

When creating child tickets under a parent `<EPIC_KEY>`:

1. **Always pass `--no-dispatch`** during batch creation (or use `ezxboard ticket propose`, which defaults to `--status backlog --no-dispatch`) so you don't trigger a storm of dispatcher webhooks before dependencies are wired.
2. **Always pass `--dedupe-key`** (e.g. `plan:<EPIC_KEY>:<slice-slug>`) so re-running planning is idempotent.
3. **Wire dependencies with `--blocked-by`** (and optionally `--milestone <name>` / `--backlog-id <id>`) so the board only surfaces unblocked slices in `ezxboard inbox --json`.

Example:

```sh
# 1. Create Slice 1 (unblocked, in backlog while staging)
ezxboard ticket create \
  --title "Slice 1: Add data model and API route" \
  --description-file /tmp/slice-1.md \
  --parent <EPIC_KEY> \
  --status backlog \
  --priority high \
  --dedupe-key "plan:<EPIC_KEY>:slice-1" \
  --no-dispatch

# 2. Create Slice 2 blocked by Slice 1
ezxboard ticket create \
  --title "Slice 2: Build UI and end-to-end tests" \
  --description-file /tmp/slice-2.md \
  --parent <EPIC_KEY> \
  --status backlog \
  --priority high \
  --blocked-by <SLICE_1_KEY> \
  --dedupe-key "plan:<EPIC_KEY>:slice-2" \
  --no-dispatch

# 3. Once reviewed/approved, promote ready root slices to todo
ezxboard ticket update <SLICE_1_KEY> --status todo
```

## 4. Keep Parent Tickets Updated

Post a summary comment on `<EPIC_KEY>` listing all child keys, dependency order, and which slice is ready first.
