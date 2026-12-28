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

An external consumer asked for a proposal mode: land a round from a Claude Doc
or Word file as a proposal file, which an agent sends to a server's proposal
tool, instead of writing it into the working tree. The request also asked that
the mode need no working tree and no git.

docsync's binding is `.docsync.json`, a base snapshot or committed base, and a
per-clone path or target in git configuration. All three live in a git
repository today.

## Decision

The proposal mode is accepted. It runs inside a git checkout and reads the
binding, the base and the snapshot from it, like every other command. It is
not built yet, so this record does not describe how it works.

Only the "no working tree and no git" part of the request is declined. The
owner decided this in answer to the request.

Evidence for where binding state lives today: `locate` in `src/binding.ts`
resolves the repository with `git rev-parse`; `findBase` reads the base for a
Claude Doc from git history; Word and sheet pushes require the file and
snapshot to match what is committed;
[skills/docsync/SKILL.md](../../../../skills/docsync/SKILL.md) says the command
needs a git repository.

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
committed together. The consumer gets the proposal mode it asked for, run from a
checkout.

**Trade-offs**: A caller must have a checkout of the repository that holds the
binding.

**Drift signals to watch**: The consumer runs agents with no checkout at all;
that is the condition to revisit this decision. Also: a flag or environment
variable that takes a base or binding from outside the repository; a command
that runs where `git rev-parse` fails.
