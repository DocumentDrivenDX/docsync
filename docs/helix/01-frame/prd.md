---
ddx:
  id: prd
  authoring:
    home: repo
kind: product
---

# Product Requirements Document

## Summary

docsync keeps a Markdown file in a git repository in step with a shared copy
that people edit elsewhere. The shared copy is a Claude Doc, a Word `.docx`
file, or a spreadsheet: a local `.xlsx`, a Google Sheet, or an Office 365
workbook. It ships as a Claude plugin with one skill; the agent runs the
command line, and for a Claude Doc the agent makes every docs call.

Only the words or cells that changed move. Everything else in the file and in
the shared copy stays as it was. When docsync cannot carry a change with
certainty, it refuses by name and writes nothing. It moves text; it never
judges what the text says.

The solution designs are [Claude Docs](../../design.md),
[Word files](../../word.md) and [spreadsheet ledgers](../../sheet.md). This PRD
states what those designs and the code already deliver. It adds no feature.

## Problem and Goals

### Problem

Authors keep manuscripts and reports as Markdown in git. Co-authors and
reviewers work in a doc, a Word file in a synced folder, or a spreadsheet.
Copying text between the two by hand loses edits, rewrites unchanged bytes,
breaks citation markers, and drops comments in the shared copy.

### Goals

1. Edits made in the shared copy land in the Markdown file as a small diff.
2. Committed Markdown changes go into the current shared copy without
   rebuilding it, so comments and formatting there survive.
3. Nothing is lost silently: every refusal, conflict loss and change left to a
   person is listed.

### Success Metrics

| Metric | Target | Measurement Method |
|--------|--------|--------------------|
| Round trips that change only the edited words | Hypothesis: every round trip in the test suite | `bun test` over `tests/` |
| Changes lost without a report | Hypothesis: none in randomized two-sided runs | Randomized tests in `tests/word/sync.test.ts` |

### Non-Goals

- Checking citations, quotations, or anything else about what the text says.
- A background watcher, automatic commits, or merging two Word files.
- Formats other than Markdown, `.docx` and `.xlsx` (no `.doc`, `.odt`,
  `.pages`).
- One Markdown file bound to two shared copies at once.
- Running with no working tree and no git. The proposal mode an external consumer asked for runs inside a checkout; the mode without one is declined until a consumer runs agents with no checkout at all ([ADR-002](../02-design/adr/ADR-002-binding-state-stays-in-a-git-checkout.md)).
- A sign-in flow for Google or Office 365. The user supplies a token file.

## Users and Scope

### Primary Persona: Author

**Role**: Keeps a manuscript, chapter or report as Markdown in git.
**Goals**: Let others edit in familiar tools and keep git as the record.
**Pain Points**: Hand copying loses edits and markers; full rewrites hide the
real change in a large diff.

### Secondary Persona: Co-author or reviewer

**Role**: Edits and comments in a Claude Doc, a Word file, or a spreadsheet.
**Goals**: Work in their own tool without touching git.
**Pain Points**: Comments and formatting vanish when a file is regenerated.

### Secondary Persona: Agent

**Role**: Claude, running the skill and the command line for the author.
**Goals**: Clear exit codes, previews before writes, and reports it can relay.
**Pain Points**: Ambiguous changes that tempt a hand edit around a refusal.

### Secondary Persona: Maintainer

**Role**: Builds, tests and releases the plugin.
**Goals**: A reproducible toolchain and a release that holds only what users
run.

## User Stories

### US-1: Open a file in a Claude Doc

As an author, I want to open a committed Markdown file in a Claude Doc so that
others can edit and comment on it.

- **US-1-AC1**: The text prepared for the doc leaves out front matter and the
  attribute line under a quote, and shows footnotes as plain text.
- **US-1-AC2**: Binding records the doc, its synced revision and the body's
  digest in `.docsync.json`, and marks the file with a git attribute.
- **US-1-AC3**: Rebinding succeeds only when the doc and the file line up;
  otherwise it is refused and the old binding stays.

### US-2: Land a doc's edits in the file

As an author, I want the doc's edits brought into the Markdown file so that git
holds them as a small diff.

- **US-2-AC1**: Only the changed words change; every other byte of the file
  stays.
- **US-2-AC2**: A change with no certain Markdown form is refused by name, and
  nothing is written.
- **US-2-AC3**: Unaccepted suggestions are left out and counted. Comments are
  not part of the text.
- **US-2-AC4**: When the file moved since the base, a three-way word merge
  runs. A conflict stops the apply unless a winner is named, and each loss is
  listed.
- **US-2-AC5**: A guard program the caller names refuses an edit that makes the
  file fail it, and a guard that cannot run fails closed.

### US-3: Write the file's changes into the doc

As an author, I want committed changes written into the existing doc so that
comments there stay attached.

- **US-3-AC1**: Only the file's own changes are sent, as operations addressed by
  block id or quoted words and guarded by revision.
- **US-3-AC2**: A block the doc added and git already holds is not inserted
  again.
- **US-3-AC3**: Operations come in ordered, bounded batches. A rerun after a
  failed batch sends only what is left.
- **US-3-AC4**: A change docsync cannot make with certainty is listed for a
  person.
- **US-3-AC5**: When the binding names the doc as the record, the doc wins a
  conflict.

### US-4: Bind a Word file

As an author, I want to bind a Markdown file to a Word file so that both can be
synced.

- **US-4-AC1**: A first `.docx` can be created from the Markdown file, and
  creating never overwrites a file.
- **US-4-AC2**: A `.docx` with no Markdown yet can be imported as Markdown, with
  notes on what has no Markdown form.
- **US-4-AC3**: Binding refuses when the two differ block for block, lists the
  differences, and writes nothing.
- **US-4-AC4**: The `.docx` path is kept in this clone's git configuration.
  Another clone names its own copy; a different document is refused.

### US-5: Pull Word changes

As an author, I want a co-author's Word edits in my Markdown file so that git
holds them.

- **US-5-AC1**: A pull shows what it would change and writes only when asked.
- **US-5-AC2**: Changed words land and every other byte stays. A repeated pull
  with no new Word changes changes nothing.
- **US-5-AC3**: Moves, new tables and lists, and changed block kinds are left to
  a person and reported again on every pull.
- **US-5-AC4**: Every citation or footnote marker removed, changed or moved is
  listed.
- **US-5-AC5**: A pending tracked change lands only once it is accepted in Word.
- **US-5-AC6**: A copy that seems to have lost its structure is refused unless
  the loss is accepted explicitly.

### US-6: Push committed changes into Word

As an author, I want committed Markdown changes put into the current Word file
without rebuilding it.

- **US-6-AC1**: Push requires the file and its snapshot to match what is
  committed.
- **US-6-AC2**: Only the changed words move. Comments, bookmarks, footnote
  references and parts docsync does not read stay.
- **US-6-AC3**: The patched bytes are read back. If any block reads other than
  intended, nothing is written.
- **US-6-AC4**: The old file is copied into `.git/docsync-backups/` before it is
  replaced. A file that appears open, or changed during the push, is not
  replaced.
- **US-6-AC5**: A conflict goes to the named side or else to the binding's
  record, and each loss is listed.

### US-7: Bind a ledger to a spreadsheet

As an author, I want a committed JSON ledger bound to a spreadsheet so that a
reviewer can answer in the sheet.

- **US-7-AC1**: The ledger must be committed and well formed. Repeated keys and
  reserved names are refused.
- **US-7-AC2**: A bind that starts a base refuses a sheet-owned cell holding a
  formula or an unknown verdict.
- **US-7-AC3**: The local path or remote target is kept in this clone's git
  configuration. A target stored in `.docsync.json` is refused.
- **US-7-AC4**: Binding again with the same backend only sets this clone's
  location and leaves the base alone.

### US-8: Pull answers from the sheet

As an author, I want the reviewer's answers in the ledger so that git holds
them.

- **US-8-AC1**: Sheet-owned cells move into the ledger. A file-owned cell the
  sheet changed is listed and the ledger value stays.
- **US-8-AC2**: An unknown verdict or a formula in a sheet-owned cell holds
  that row back. Other rows still move.
- **US-8-AC3**: A sheet row the ledger does not have is listed and not added.

### US-9: Push the ledger into the sheet

As an author, I want file-owned cells written to the sheet so that reviewers
see the current rows.

- **US-9-AC1**: File-owned cells of matched rows update. A new key is appended
  with the sheet-owned cells the ledger holds. A key the ledger dropped is
  marked retired, and its reviewer cells stay.
- **US-9-AC2**: A file-owned cell changed on both sides holds that row back and
  lists it. Other rows still update.
- **US-9-AC3**: A formula in a cell push would write holds that row back.
- **US-9-AC4**: A local workbook that looks damaged, or does not read back as
  intended after patching, is not written. The old file is kept in
  `.git/docsync-backups/`.
- **US-9-AC5**: Push requires the ledger and snapshot to match what is
  committed.
- **US-9-AC6**: Google Sheets and Office 365 round trips run against recorded
  responses in tests and never open a network connection there.

### US-10: See where a binding stands

As an agent, I want a status report so that I can tell the author what changed.

- **US-10-AC1**: Status says whether the file is bound and which side changed
  since the base.
- **US-10-AC2**: For Word it reports owner files, conflict copies and pending
  tracked changes. For a sheet it names a problem reading the sheet.

### US-11: Run with a pinned toolchain

As an author, I want the plugin to fetch a known runtime so that installation
is the only step.

- **US-11-AC1**: The launcher fetches the pinned Bun version and checks it
  against a digest shipped in the plugin. A mismatch unpacks and runs nothing.
- **US-11-AC2**: A local archive named by the caller is checked against the
  same digest.
- **US-11-AC3**: An unsupported platform is refused with a plain message.

### US-12: Release only what users run

As a maintainer, I want a release tree that holds the plugin and nothing else.

- **US-12-AC1**: Every stated version agrees, and a mismatch is refused.
- **US-12-AC2**: The release tree runs on its own and holds no tests or
  development scripts.
- **US-12-AC3**: Publishing writes only the plugin's own directory, and changed
  content needs a new version.

## Requirements

### Must Have (P0)

1. Land shared-copy edits in the Markdown file as a word-level diff (US-2,
   US-5, US-8).
2. Write committed changes into the existing shared copy without rebuilding it
   (US-3, US-6, US-9).
3. Refuse, by name and with nothing written, any change that cannot be carried
   with certainty (US-2, US-5, US-6, US-9).
4. List every conflict loss and every change left to a person (US-2, US-3,
   US-6, US-9).
5. Keep binding state in the git checkout, and keep each clone's local path or
   remote target out of committed state (US-1, US-4, US-7).

### Should Have (P1)

1. Create and import a first Word file (US-4).
2. Status for every kind of binding (US-10).
3. Google Sheets and Office 365 backends (US-7, US-9).
4. A pinned, digest-checked runtime (US-11).
5. A release tree with no development files (US-12).

## Functional Requirements

### Subsystem: Claude Docs sync

- **FR-1** — Prepare a file's text for a new doc and bind the two (US-1).
- **FR-2** — Land doc edits with a word-level three-way merge (US-2).
- **FR-3** — Produce guarded, batched doc operations for committed changes
  (US-3).

### Subsystem: Word sync

- **FR-4** — Create, import, bind and locate a Word file (US-4).
- **FR-5** — Pull Word changes block by block, with marker and structure-loss
  reports (US-5).
- **FR-6** — Push committed changes as byte-range patches, read back before
  replacing, with a backup (US-6).

### Subsystem: Spreadsheet ledger sync

- **FR-7** — Bind a ledger to an `.xlsx`, Google Sheet or Office 365 workbook
  (US-7).
- **FR-8** — Pull sheet-owned cells by key (US-8).
- **FR-9** — Push file-owned cells by key, appending and retiring rows (US-9).

### Subsystem: Status

- **FR-10** — Report binding state and changes since the base (US-10).

### Subsystem: Packaging and release

- **FR-11** — Run the command through a digest-checked runtime (US-11).
- **FR-12** — Build and publish a release tree with only shipped files (US-12).

## Acceptance Test Sketches

| Requirement | Scenario | Input | Expected Output |
|-------------|----------|-------|-----------------|
| P0-1 | Land a recorded doc edit | Bound file and recorded doc reads | Only the edited words differ in the file |
| P0-2 | Push a git edit into Word | Committed edit, `.docx` with a comment | Edited words change; the comment stays |
| P0-3 | Pull a moved paragraph from Word | `.docx` with a block moved | Move reported; file unchanged at that block |
| P0-4 | Conflict on both sides | Same words changed in git and in Word | Recorded side wins; the loss is listed |
| P0-5 | Second clone of a bound repository | Committed binding, no local path | Commands ask for this clone's location |

## Technical Context

- **Language/Runtime**: TypeScript 5.9.3 on Bun 1.4.5, pinned by digest in
  `scripts/docsync.sh`.
- **Key Libraries**: none at run time. ZIP, XML and OOXML handling are in
  `src/`.
- **Data/Storage**: `.docsync.json` (version 1), snapshots under `.docsync/`,
  clone-local keys in git configuration.
- **APIs**: Claude Docs through the agent; Google Sheets API v4 and Microsoft
  Graph v1.0 through `curl` for remote sheets.
- **Platform Targets**: macOS and Linux on x86_64 and arm64; Windows x86_64 in
  the launcher, untested.

## Constraints, Assumptions, Dependencies

### Constraints

- **Technical**: Needs git. Remote sheets need `curl`; first setup needs `curl`
  (or a local archive), `openssl` and `tar`.

### Assumptions

- Sync services move a renamed file without losing its share link or history.
  [docs/word.md](../../word.md) marks this untested.

### Dependencies

- Claude Docs tools in the agent's session, for the Claude Doc target.

## Risks

| Risk | Probability | Impact | Mitigation |
|------|-------------|--------|------------|
| An editor saves a `.docx` docsync has not seen | Med | High | Read back before replace; structure-loss refusal; backup copy |
| Live Google or Graph responses differ from fixtures | Med | Med | Responses with unknown fields are refused and nothing is written |
| A conflict resolved toward the record discards words | Med | Med | Every loss is listed; the skill relays every report line |

## Open Questions

- [ ] Does a rename keep share links and version history on each sync
  service? Blocks a claim of support for OneDrive and Dropbox; a tester with
  those services can answer.

## Success Criteria

- `sh scripts/dev.sh check` passes: type check and every test under `tests/`.
- Every P0 acceptance criterion maps to a test file in the
  [test plan](../03-test/test-plan.md), or is listed there as a known gap.
