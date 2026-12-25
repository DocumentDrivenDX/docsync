---
ddx:
  id: TP-001
  authoring:
    home: repo
  links:
    - prd
---

# Test Plan

## Strategy

**Goal**: Every user story in the [PRD](../01-frame/prd.md) has its acceptance
criteria proved by automated tests that run offline, on invented files and
recorded service responses.

**Out of scope**: Live Claude Docs, Microsoft Word, LibreOffice, OneDrive,
Dropbox, a live Google account and a live Office 365 tenant. The designs record
what was tried by hand: [Claude Docs](../../design.md),
[Word files](../../word.md), [spreadsheet ledgers](../../sheet.md).

## Framework Selection & Cost

| Layer | Framework | Justification | CI Time Impact | Maintenance Burden |
|-------|-----------|---------------|---------------|--------------------|
| Type check | `tsc` from `typescript` 5.9.3 | Catches shape errors before tests run | Not measured | Low |
| Unit | `bun:test` in the pinned Bun | Built into the runtime users run; no extra packages | Not measured | Low |
| Command line | `bun:test` spawning `src/cli.ts` in temporary git repositories | Proves bindings, git state and refusals end to end | Not measured | Med |
| Release | `bun:test` over `scripts/build.ts` output | Proves the shipped tree | Not measured | Low |
| Comment lint | `skills/helix/scripts/check-comments.py` through `uv` | Enforces the comment contract in `AGENTS.md` on new lines | Not measured | Low |

**Cost/benefit summary**: One test runner, the same runtime as production, and
no test-only packages. Command-line tests are slower than unit tests but are the
only layer that proves git state.

## Critical Paths (P0)

1. Doc edits land with only the changed words (US-2).
2. Committed changes go into the doc as guarded operations (US-3).
3. Word pull and push change only the edited words and refuse what they cannot
   carry (US-5, US-6).
4. A push reads the result back and keeps a backup before replacing a shared
   file (US-6, US-9).
5. Sheet pull and push move only owned cells by key and hold conflicting rows
   (US-8, US-9).
6. Clone-local paths and targets stay out of committed state (US-4, US-7).

## Acceptance Criteria Layer Allocation

| User story | Primary layer | Test files |
|------------|---------------|------------|
| US-1 Open in a Claude Doc | Unit; command line for AC2 and AC3 | `tests/engine.test.ts`, `tests/claude-docs.test.ts` |
| US-2 Land doc edits | Command line | `tests/claude-docs.test.ts`, `tests/draftsync.test.ts`, `tests/engine.test.ts` |
| US-3 Write back to the doc | Command line | `tests/claude-docs.test.ts`, `tests/doc-ops-restructure.test.ts`, `tests/draftsync.test.ts` |
| US-4 Bind a Word file | Command line | `tests/word/cli.test.ts`, `tests/word/codec.test.ts` |
| US-5 Pull Word changes | Unit | `tests/word/sync.test.ts`, `tests/word/regressions.test.ts`, `tests/word/cli.test.ts` |
| US-6 Push into Word | Unit; command line for AC1 and AC4 | `tests/word/sync.test.ts`, `tests/word/regressions.test.ts`, `tests/word/cli.test.ts`, `tests/word/codec.test.ts` |
| US-7 Bind a ledger | Command line | `tests/sheet/cli.test.ts`, `tests/sheet/remote.test.ts`, `tests/sheet/ledger-reserved.test.ts` |
| US-8 Pull from the sheet | Unit | `tests/sheet/plan.test.ts`, `tests/sheet/cli.test.ts` |
| US-9 Push to the sheet | Unit; command line for AC4 to AC6 | `tests/sheet/plan.test.ts`, `tests/sheet/xlsx.test.ts`, `tests/sheet/cli.test.ts`, `tests/sheet/remote.test.ts` |
| US-10 Status | Command line | `tests/claude-docs.test.ts`, `tests/word/cli.test.ts`, `tests/sheet/cli.test.ts` |
| US-11 Pinned toolchain | None | Known gap |
| US-12 Release tree | Release | `tests/release.test.ts` |

The comment contract in `AGENTS.md` is checked by `tests/check-comments.test.ts`
(the checker itself) and by the lint run on each change.

## Secondary Paths (P1-P2)

- **P1**: Create and import Word files (US-4); Google Sheets and Office 365
  backends against recorded responses (US-9-AC6); status (US-10).
- **P2**: Hostile archives, XML edge cases and marker escaping in
  `tests/word/codec.test.ts` and `tests/engine.test.ts`.

## Test Data Strategy

Tests build small `.docx` and `.xlsx` files in code (`tests/word/make.ts`,
`tests/sheet/make.ts`) from invented sentences. Claude Docs reads are recorded
fixtures under `tests/fixtures/`. Google and Graph responses are fixture files
that `tests/sheet/remote.test.ts` writes and passes to the command. Randomized
two-sided edits in `tests/word/sync.test.ts` use a small run. Command-line
tests make temporary git repositories and never use the network; a `curl` put
first on the path is not run while a fixture is set.

## Known Gaps

- `scripts/docsync.sh` (US-11) has no automated test: the digest check, the
  local archive path and the platform refusal are checked by hand.
- Five draftsync tests are not ported; `tests/draftsync.test.ts` says why for
  each.
- The randomized comparison with draftsync needs Python and is not part of the
  tests.
- Live editors, sync services, Google and Office 365, and Windows are untested.
  The designs list each. The risk is accepted because every write reads back,
  keeps a backup, and refuses unknown response shapes.

## Build Commands

```bash
sh scripts/dev.sh check
bun test ./tests --timeout 60000
BASE=origin/main sh scripts/dev.sh lint
sh scripts/dev.sh plugin-check
```

`sh scripts/dev.sh check` fetches the pinned Bun, type checks and runs every
test. The second line is the unit run on its own, with a longer per-test limit.
The lint checks comments added since `BASE` and needs `uv`. `plugin-check`
builds the release tree and installs it into an isolated profile before a
release.

**Blocking gate**: the type check, the unit run and the comment lint pass on a
pull request before it merges. A GitHub Actions workflow on pull requests is to
run them; until it does, a reviewer runs them. The publish workflow runs no
tests.
