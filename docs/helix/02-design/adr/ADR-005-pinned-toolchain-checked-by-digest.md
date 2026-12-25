---
ddx:
  id: ADR-005
  authoring:
    home: repo
  links:
    - prd
---

# ADR-005: Run on a pinned Bun checked against a shipped digest, with no runtime packages

## Problem

Installing the plugin should be the only install step. A runtime taken from the
user's path, or packages fetched at run time, would vary between machines and
widen what an attacker could change.

## Decision

We will pin one Bun version in `scripts/docsync.sh`, with the npm registry
`sha512` integrity of each platform's archive. On first use the launcher fetches
the archive into the plugin's data directory, checks the digest, and unpacks
only the `bun` binary. A mismatch unpacks and runs nothing. The command line
has no runtime packages; the development tools are pinned in `package.json` and
`bun.lock`.

Evidence: `scripts/docsync.sh`, `scripts/dev.sh`, `package.json`,
[README.md](../../../../README.md) "Install".

## Why We Chose This

### Over the user's installed runtime

Versions and behavior would differ between machines, and tests would not cover
what users run.

### Over runtime npm packages

Each package is more code fetched at run time. ZIP, XML and OOXML handling are
small enough to keep in `src/`.

## Consequences

**Good**: Every machine runs the tested runtime. A tampered download is refused.

**Trade-offs**: First use downloads some tens of MB. A new Bun version needs a
change to the launcher and new digests.

**Drift signals to watch**: A `dependencies` entry in `package.json`; a call to
`bun` outside the launcher in the skill; a digest removed or not checked.
