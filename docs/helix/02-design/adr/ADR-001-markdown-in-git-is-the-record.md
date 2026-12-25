---
ddx:
  id: ADR-001
  authoring:
    home: repo
  links:
    - prd
---

# ADR-001: Markdown in git is the record, and each binding names which side wins a conflict

## Problem

A file and its shared copy can both change between syncs. When the same words
change on both sides, one version must win, and the loss must be visible. A
rule kept outside the binding, such as a project convention, can differ
between clones and between agents.

## Decision

We will keep the Markdown file (or JSON ledger) in git as the record, and store
in each binding a `record` field of `git` (the default) or `doc`. A conflict
goes to the side named for that one run, or else to the binding's `record`.
Every loss is listed. A sheet binding keeps `git` and holds a row changed on
both sides back instead of settling it.

Evidence: `src/binding.ts` (`record`), `src/cli.ts` and `src/docx/cli.ts`
(default `git`, override per run), [docs/design.md](../../../design.md),
[docs/word.md](../../../word.md), [docs/sheet.md](../../../sheet.md).

## Why We Chose This

### Over a front-matter field in the Markdown file

draftsync used `ddx.authoring.home` in front matter. docsync never patches or
sends front matter, and a project-neutral tool should not require one. The
binding already holds every other sync fact.

### Over the shared copy as the only record

A doc or a synced-folder file has no reviewable history in the repository.
Git gives diffs, review and a base to merge from.

### Over merging both sides with no winner

A word-level merge with no winner would leave a conflict in the text, or need a
person every time. Naming a side keeps the run deterministic, and the list of
losses keeps it reviewable.

## Consequences

**Good**: Conflict handling is the same for Claude Docs and Word. The agent can
say which side won and what was lost.

**Trade-offs**: A conflict resolved toward the record discards the other side's
words. The agent must relay every loss line.

**Drift signals to watch**: A change that settles a conflict without listing it;
a sheet path that settles a row instead of holding it.
