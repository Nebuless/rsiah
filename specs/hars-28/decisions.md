# Adopted decisions

2026-12-09: maintainer explicitly approved framed-paste provenance guarantee and renewed repair cycle. Unframed bytes retain keyboard semantics; identical unframed bytes cannot be required to route as both paste and shortcut. Other C1–C5 obligations remain. No timing/cap/internal-count adoption, historical compliance waiver or gap waiver. Codex high actor / independent Codex medium critic; coordinator performs eventual integration and installation. Fresh max3, stall2 apply to this expressly renewed cycle, not retroactively to the old cycle. Old outcome2 and reports remain archived.

## Maintainer decision2026-12-09

2026-12-09 maintainer explicitly approved the 100ms marker window: Escape waits100ms for a complete paste-start marker, measured from its initial ESC; chunk-safety applies when that complete start marker arrives within the window. Payload and end-marker delays remain safe after start recognition. This supersedes the earlier open timing question only. No silent paste-size cap, internal call-count promise, history/process waiver or further timing exclusion adopted.

2026-12-09 owner explicitly approved keeping public Escape API and enforcing handled result. Adopt semantic return checkpoint (true=hook handled Escape, false=default caller handling). Preserve hooks and independent action checks; no internal-count law, coverage waiver or cycle reset.

2026-12-09 owner approved “Keep public output; test it (Recommended)”: preserve and enforce unfinished C1-prefix emission on public flush/settlement while open, separate from subsequent input. No exact timeout/count law; existing disposal semantics retained. Pending incomplete-control decision now adopted.
