---
ddx:
  id: ADR-003
  authoring:
    home: repo
  links:
    - prd
---

# ADR-003: Each clone's local path or remote target lives in git configuration

## Problem

The path to a shared `.docx` or `.xlsx` differs between machines and can name a
person. A remote spreadsheet target spends this machine's token. If either were
committed, a repository could make docsync read, write or call something the
person at this machine never named.

## Decision

We will store a local path in the clone's git configuration as
`docsync.<name>.path` (Word) or `docsync.sheet.<name>.path` (sheet), and a
remote target as `docsync.sheet.<name>.target`. Committed state holds neither.
A `.docsync.json` that carries a path or target is refused until the clone
binds again.

Evidence: `src/docx/state.ts`, `src/sheet/state.ts` (`git config --local`),
`sheetProblem` in `src/binding.ts`, [docs/word.md](../../../word.md) "On each
machine", [docs/sheet.md](../../../sheet.md) "State".

## Why We Chose This

### Over a path or target in `.docsync.json`

It would leak a personal path into history and let a cloned repository steer
reads, writes and token use.

### Over a separate per-user configuration file

Git configuration is already per clone, needs no new file format, and is never
committed.

## Consequences

**Good**: A repository cannot make docsync touch a file or spend a token that
the person at this machine did not name.

**Trade-offs**: Each clone must run `locate` or bind again before it can sync.

**Drift signals to watch**: A new field in `.docsync.json` that holds a path,
URL or identifier of a shared copy on one machine.
