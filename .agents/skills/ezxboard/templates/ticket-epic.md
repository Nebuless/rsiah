## Objective

<!-- High-level goal and why it matters. -->

## Design Summary

- Key architectural decisions and constraints
- Invariants to preserve (security, API compatibility, performance)

## Vertical Slices

| Slice | Title                                  | Depends On | Dedupe Key                |
| ----- | -------------------------------------- | ---------- | ------------------------- |
| 1     | Data model & API tracer bullet         | —          | `plan:<EPIC_KEY>:slice-1` |
| 2     | UI / CLI integration                   | Slice 1    | `plan:<EPIC_KEY>:slice-2` |
| 3     | Polish, docs & end-to-end verification | Slice 2    | `plan:<EPIC_KEY>:slice-3` |

## Publishing Checklist

- [ ] All child tickets created with `--parent <EPIC_KEY> --no-dispatch --dedupe-key ...`
- [ ] Dependencies wired with `--blocked-by`
- [ ] Ready root slice(s) promoted to `todo` after plan approval
