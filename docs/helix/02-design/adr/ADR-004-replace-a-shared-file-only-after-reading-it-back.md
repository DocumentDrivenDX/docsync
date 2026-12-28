---
ddx:
  id: ADR-004
  authoring:
    home: repo
  links:
    - prd
---

# ADR-004: Replace a shared file only after reading the result back, and keep a backup

## Problem

A push patches a `.docx` or `.xlsx` that other people use, often in a folder a
sync service moves. A patch that damages the file, or a file that changes
during the push, would reach every co-author. docsync cannot lock a cloud file.

## Decision

We will patch the file's bytes in memory, read the result back, and refuse to
write unless every changed block or cell reads as intended and every other one
reads as before. Just before replacing, we check again that the file is not
open and has not changed. We copy the old file into `.git/docsync-backups/`,
write the new one beside it as a temporary file, and rename it over the old
one. docsync never removes the backups.

Evidence: `replaceShared` in `src/docx/files.ts`; the read-back refusals in
`src/docx/sync.ts` and `src/sheet/xlsx.ts`;
[docs/word.md](../../../word.md) "Push" and "Synced folders".

## Why We Chose This

### Over writing the file in place

A reader could see half a file, and a failed write would leave nothing to
restore.

### Over relying on the sync service's version history

Version history differs by service and is untested for every service. A local
backup works the same everywhere.

## Consequences

**Good**: A defect in the patcher refuses instead of damaging a shared file.
The previous bytes are always on disk.

**Trade-offs**: Backups accumulate under `.git/`. A sync service might treat
the renamed file as new and lose its share link; this is untested.

**Drift signals to watch**: A write path that skips the read-back or the
backup; a cleanup that deletes backups.
