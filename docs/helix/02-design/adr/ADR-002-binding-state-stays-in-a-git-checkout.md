---
ddx:
  id: ADR-002
  authoring:
    home: repo
  links:
    - prd
---

# ADR-002: Binding state stays in a git checkout

## Problem

An external consumer asked for a proposal mode that runs with no git checkout.
docsync's binding is `.docsync.json`, a base snapshot or committed base, and a
per-clone path or target in git configuration. All three live in a git
repository today.

## Decision

We will keep binding state in a git checkout. docsync does not offer a mode
that runs without one. The owner decided this in answer to that request.

Evidence: `locate` in `src/binding.ts` resolves the repository with
`git rev-parse`; `findBase` reads the base for a Claude Doc from git history;
Word and sheet pushes require the file and snapshot to match what is
committed; [skills/docsync/SKILL.md](../../../../skills/docsync/SKILL.md) says
the command needs a git repository.

## Why We Chose This

### Over a mode with no git checkout

Without git there is no committed base to merge from, unless the caller
supplies one. A caller-supplied base would add a second state format beside
`.docsync.json` and the snapshots, with its own rules for when it moves. The
push checks that stop a discarded pull from undoing words unseen also depend on
comparing with what is committed.

### Over storing the base outside the repository

A base kept in a separate store would not travel with the file in review, and
two clones could disagree about it.

## Consequences

**Good**: One state format. The base, the binding and the file are reviewed and
committed together.

**Trade-offs**: A consumer with no git checkout cannot use docsync. It must
create a checkout or edit the file directly.

**Drift signals to watch**: A flag or environment variable that takes a base or
binding from outside the repository; a command that runs where `git rev-parse`
fails.
