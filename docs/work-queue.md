# docsync alignment and work queue

Date: 2026-12-24. Base: main at 795e919.

## Method

The repository has no HELIX artifacts. It has no `.helix.yml`, no
`docs/helix/`, no vision, no PRD, no ADRs and no test plan. The HELIX skill
therefore finds no active flow. This alignment uses the documents that act as
the desired state instead:

- `README.md`
- `docs/design.md` (Claude Docs)
- `docs/word.md`
- `docs/sheet.md`
- `skills/docsync/SKILL.md`
- `AGENTS.md`

It compares them with `src/`, `tests/`, `scripts/`, `.github/workflows/`, the
open pull requests, the remote branches and the issues. Five parallel readers
did the reading and the lead verified the key findings. There are no issues.
The one open pull request is #6, a draft that another session owns.

## Summary

1. No governing HELIX artifacts exist. The design docs are detailed and mostly
   accurate: about 125 of about 165 material claims are implemented and
   tested.
2. Main is green: typecheck plus 287 of 287 tests pass in 72 s. There is no PR
   CI; `publish.yml` runs only on tags and runs no tests, by its own recorded
   choice. On this host, 39–49 tests time out because a git wrapper on PATH
   adds about 1.7 s to each git call. The repository is not at fault.
3. Code is behind spec in one place: re-binding a Google or Office 365 sheet
   moves the base, which `docs/sheet.md` forbids. The Word `push` preview also
   does not refuse an open file.
4. Specs are behind code mostly in `docs/sheet.md` (limits, ledger rules,
   status JSON, the Office 365 `=` refusal). The rest is stale lines in
   `docs/word.md`, `docs/design.md` and `README.md`. About 25 implemented
   behaviours have no test.
5. The release tree ships a development-only script
   (`skills/helix/scripts/check-comments.py`). The comment contract has 513
   repository-wide violations that predate the gate. The Bun, `@types/bun`,
   TypeScript and one action pin are behind upstream.

## Findings

### Governing artifacts missing (INCOMPLETE)

- G1. There is no product vision or PRD. Scope across Claude Docs, Word and
  Sheet is stated only in `README.md`.
- G2. There are no ADRs. Several standing decisions live in prose or in YAML
  comments with no decision record:
  - offline core, with the network only for sheets;
  - no tests in CI (`publish.yml`);
  - the per-clone target in git config;
  - one binding per file;
  - the comment contract.
- G3. There is no test plan. The test inventory lives only in
  `docs/design.md` ("92 of 97 ported") and `docs/word.md` ("What has been
  tested").
- G4. There is no `.helix.yml` marker, so HELIX tooling cannot bind to the
  repository.

### Code behind spec (DIVERGENT)

- C1. Re-binding a Google or Office 365 sheet moves the base. It rebuilds and
  saves the snapshot (`src/sheet/cli.ts:229-239`), and it accepts a different
  worksheet and name. `docs/sheet.md:65-68` says the base does not move and
  the same worksheet must be passed. Only `.xlsx` behaves as documented.
- C2. Word `push` without `--write` notes an open file but does not refuse
  it. `docs/word.md` (Push, step 2) says it refuses. The code refuses only in
  `replaceShared` (`src/docx/files.ts:56-72`).
- C3. `push --guard` on Word is accepted and silently ignored
  (`src/docx/cli.ts:173`). The help text lists `--guard` on `pull` only.
- C4. The release tree includes `skills/helix/scripts/check-comments.py`,
  because `scripts/build.ts:21` ships all of `skills/`. The release test says
  the tree holds no development scripts but does not check it. This is
  unpublished: the file arrived after v0.2.0.

- C5. `apply` checks `--prefer` only when the file differs from the base
  (`src/cli.ts:275`), so `apply --prefer both` on an unchanged file exits 0.
  `doc-ops` always checks it. Found while writing PR #21.

### Spec behind code (SPEC_BEHIND_CODE / STALE)

- D1. `docs/sheet.md` and `README.md` say "nothing is written without
  `--write`", but `sheet bind` writes. Also missing from the doc:
  - the Office 365 refusal of values starting with `=`;
  - the bind-time refusals of formula cells and unknown verdicts;
  - the row, column, size, name and id limits;
  - the ledger key rules;
  - the `sheet status` JSON fields;
  - Graph request details;
  - the per-clone remote target in `SKILL.md`.

  PR #17 closes D1.
- D2. `docs/word.md:36` says creating a `.docx` from Markdown is "a separate,
  later command", but `create` exists. The "Not in the first version" list
  reads as pre-0.2.0. Also unstated: the Word limits, the binding name rule,
  `.gitattributes`, the `locate` similarity rule and the `status` JSON fields.
- D3. `README.md` release step 1 omits `.antigravity-plugin/plugin.json`. The
  README also calls docsync "a Claude plugin" when it also ships an
  Antigravity plugin.
- D4. `docs/design.md` says "the command never uses the network". That is
  true for Claude Docs and Word but not for sheets.
- D5. The `SKILL.md` `argument-hint` omits the sheet, import, create, bind and
  locate verbs. `blocks` and `--connector` are not described in `SKILL.md`.
- D6. The `--o365` placeholder is `ITEM-URL-OR-DRIVE-PATH` in the help text
  and `PATH-OR-URL` in the doc. PR #17 aligns the doc to the help text.
- D7. The "92 of 97 ported" count in `docs/design.md` needs a recount:
  `tests/draftsync.test.ts` has 94 `test(` calls.

### Specified and untested (UNTESTED)

- T1. Sheet:
  - bind refuses an uncommitted ledger, a formula cell and an unknown verdict;
  - push refuses an uncommitted snapshot;
  - the backup copy under `.git/docsync-backups/`;
  - an `.xlsx` path stored in `.docsync.json` is refused;
  - `status` against Google and Office 365;
  - the Google 500-row batch failure path;
  - token file strictness and the config-dir lookup order.
- T2. Word:
  - the `lostStructure` thresholds;
  - refusal of a snapshot from another reader version;
  - CLI `--prefer` / `--record doc`;
  - `status` reporting a tracked change;
  - the online-only note.
- T3. Claude Docs:
  - `--connector`;
  - the `--prefer` value check;
  - the `edits`, `apply`, `doc-ops` and `rebind` refusals on Word-bound or
    sheet-bound files.

### Broken or stale outside the code

- S1. There is no CI on pull requests. Every check is local
  (`sh scripts/dev.sh check`, `sh scripts/dev.sh lint`).
- S2. Comment contract: `check-comments.py --repo-wide` reports 513
  violations in 49 files. The worst are `src/docx/units.ts`,
  `src/claude-docs.ts`, `src/docx/read.ts` and `src/docx/sync.ts`. The gate
  passes because it checks only added lines. `publish.yml` comments are not
  scanned, because YAML is not in the checker's list.
- S3. Pins are consistent with each other: Bun 1.4.5 in `package.json`,
  `docsync.sh`, `dev.sh`, `bun.lock` and `SKILL.md`. They are behind upstream:
  Bun and `@types/bun` 1.5.0, TypeScript 7.x (a major version). In
  `publish.yml`, `actions/create-github-app-token` is v3.4.0 and v3.5.0 is
  out. `dev.sh` hard-codes `.tools/bun-1.4.5` separately from `docsync.sh`.
- S4. Draft PR #6 (proposal files) conflicts with main in `src/binding.ts` and
  is 10 commits behind. Its reviewer approved it, with follow-ups: a Word
  `--since` test with a real change, and the Atlas `base_sha256` meaning. It
  belongs to another session and is untouched here.
- S4a. External request D1 (Atlas authoring requests, Atlas main): sync a
  bound document to an MCP proposal file, with bytes in and `{old, new}` edits
  out, and docsync offline. Draft PR #6 implements steps 1–3: `--onto` for the
  bytes, `edits` built so that each `old` occurs exactly once, and
  `base_sha256` sent as `expect_sha256`. D1's acceptance also says "the mode
  needs no working tree and no git". PR #6 still applies the round to the
  working tree's file and reads the binding, base and snapshot from the
  repository, so that line is not met. D1 is off Atlas's critical path
  (slice M6).
- S5. Fifteen remote branches are fully merged or squash-merged and can be
  deleted. That is for the owner to do; none of them are this session's.
- S6. Main has ten merged fixes (#7–#16) since v0.2.0 and no release. When to
  release is the owner's call.

## Ranked queue

Ready now means it needs no owner decision and collides with no open pull
request. Model is the model suggested for the builder.

| # | Slice | Closes | Proof | Size | Model | Depends on | Files | Status |
|---|---|---|---|---|---|---|---|---|
| 1 | Re-binding a remote sheet keeps the base, worksheet and name | C1 | `remote.test.ts` asserts the snapshot and `.docsync.json` are byte-identical across a re-bind, and a different `--sheet` is refused | S | Opus | — | `src/sheet/cli.ts`, `tests/sheet/remote.test.ts` | PR #19 (review changes applied) |
| 2 | Sheet docs match the code | D1, D6 | Read against the code; check is green | S | Sonnet | 1 (stacked on PR #19) | `docs/sheet.md`, `README.md`, `skills/docsync/SKILL.md` | PR #17 |
| 3 | Sheet CLI tests for the bind and push refusals, the backup and the stored path | T1 (part) | New tests in `cli.test.ts` | S | Sonnet | — | `tests/sheet/cli.test.ts` | PR #18 |
| 4 | Word tests for `lostStructure`, the reader version, `--prefer` and `status` with tracked changes | T2 (part) | New tests | S | Sonnet | — | `tests/word/sync.test.ts`, `tests/word/cli.test.ts` | PR #20 |
| 5 | Claude Docs CLI tests for `--connector`, `--prefer` and refusals on foreign bindings, plus removing a duplicate release assertion | T3 | New tests | S | Sonnet | — | `tests/claude-docs.test.ts`, `tests/release.test.ts` | PR #21 |
| 6 | Ship only `skills/docsync`; assert the release tree has no `skills/helix` | C4 | `release.test.ts` | XS | Sonnet | — | `scripts/build.ts`, `tests/release.test.ts` | PR #23 |
| 7 | Remote sheet test gaps: Google `status`, Office 365 `status`, the Google batch failure, token strictness, config-dir order | T1 (rest) | New tests | S | Sonnet | 1 (same test file) | `tests/sheet/remote.test.ts`, new `tests/sheet/state.test.ts` | Ready after 1 |
| 8 | Fix the `design.md` network claim and the README release steps and Antigravity mention | D3, D4, D7 | Read against `build.ts` and `src/sheet/http.ts`; recount the draftsync tests | XS | Sonnet | 2 (`README.md`) | `docs/design.md`, `README.md` | Ready after 2 |
| 9 | Remove comment-contract violations, one directory per PR: `src/docx`, `src/sheet`, `src/*.ts`, `tests`, `scripts` | S2 | `check-comments.py --repo-wide` count reaches 0 per directory; check is green | M (5 × S) | Sonnet | Q3 for the gate only | per directory | PRs #24 (src core), #25 (src/docx A), #26 (src/docx B), #27 (src/sheet), #28 (scripts), #29 (tests); still to do: `src/cli.ts`, `src/binding.ts`, `src/docx/cli.ts`, `src/sheet/cli.ts`, `scripts/build.ts` and the test files that open PRs change, after those merge. The checker flags 5 regex and fixture literals as false positives |
| 10 | Word docs match the code: `create` exists, limits, names, `status` JSON, the guard on push | D2, C3 (doc half) | Read against the code | S | Sonnet | #6 (touches `docs/word.md`) | `docs/word.md` | Waits on #6 |
| 11 | Word `push` preview refuses an open file, as the spec says | C2 | CLI test of the preview on an open file | XS | Sonnet | — | `src/docx/cli.ts`, `tests/word/cli.test.ts` | Settled technically (the spec governs); collides with #6 in `src/docx/cli.ts`, so after #6 |
| 12 | `push --guard` on Word is a usage error | C3 | CLI test | XS | Sonnet | #6 | `src/cli.ts`, `src/docx/cli.ts` | After #6 |
| 13 | `SKILL.md` `argument-hint`, plus `blocks` and `--connector` | D5 | Read | XS | Sonnet | 2, #6 | `skills/docsync/SKILL.md` | After 2 and #6 |
| 13a | `apply` rejects a bad `--prefer` before any other work | C5 | CLI test: exit 2 on an unchanged file | XS | Sonnet | 5 (same test file) | `src/cli.ts`, `tests/claude-docs.test.ts` | After 5 and #6 (`src/cli.ts`) |
| 13b | D1: land PR #6 (its owner rebases it onto main), then close D1's no-working-tree, no-git line: take the binding state and base as input files beside `--onto` | S4a | D1 acceptance: no edits gives `edits: []`; one changed paragraph changes only that paragraph; runs outside a git repository | M | Opus | #6 merged; Q7 | `src/proposal.ts`, `src/cli.ts`, `src/binding.ts`, `docs/proposal.md`, `tests/proposal.test.ts` | Blocked on #6 and Q7 |
| 14 | Add PR CI that runs `dev.sh check` and the comment lint | S1 | A green run on its own PR | S | Sonnet | Q1 | `.github/workflows/ci.yml` | Owner decision |
| 15 | Add the HELIX backfill: vision, PRD, ADRs for the standing decisions, a test plan, `.helix.yml` | G1–G4 | HELIX validate | M | Opus | Q2 | `docs/helix/**`, `.helix.yml` | Owner decision |
| 16 | Pin bumps: Bun 1.5.0 with new digests, the `create-github-app-token` SHA; keep TypeScript at 5.x | S3 | Check is green; `plugin-check` | S | Sonnet | Q4 | `package.json`, `bun.lock`, `scripts/docsync.sh`, `scripts/dev.sh`, `SKILL.md`, `publish.yml` | Owner decision |

## Owner questions

- Q1. Should pull requests run `sh scripts/dev.sh check` and the comment lint
  in GitHub Actions? `publish.yml` records the choice to run no tests in CI.
  Recommendation: yes. One workflow calling the existing `dev.sh`, Ubuntu
  only, pinned actions, read-only token. Nothing that merges today is checked
  except by hand.
- Q2. Should docsync be put under HELIX, with a marker and backfilled vision,
  PRD, ADRs and test plan? Recommendation: yes, but lightly. Backfill a PRD,
  four or five ADRs for the standing decisions and a test plan. Leave
  `docs/design.md`, `docs/word.md` and `docs/sheet.md` as the solution designs
  and link them.
- Q3. Should the comment check become a repository-wide gate once slice 9 is
  done, or stay diff-only? Recommendation: repository-wide after the cleanup,
  so the contract cannot drift back.
- Q4. Should the pins move to Bun 1.5.0 now, and should TypeScript stay on 5.x?
  Recommendation: bump Bun and the action SHA in one PR after Q1, so CI proves
  them. Hold TypeScript 7 until it is shown to type-check this tree.
- Q5. Should there be a release (0.2.1 or 0.3.0) carrying #7–#16, and should
  slice 6 land first? Recommendation: yes, land slice 6 first so the
  development script is not published, then cut 0.3.0.
- Q6. The fifteen merged remote branches: should they be deleted?
  Recommendation: yes; none holds unmerged work.
- Q7. Atlas request D1 asks for a proposal mode that "needs no working tree
  and no git". Draft PR #6 delivers D1 but still reads the binding and base
  from the repository. Should D1 be accepted with the repository as the home
  of binding state, or should a later slice make the mode run without git?
  Recommendation: merge #6 as the D1 delivery once its owner rebases it, and
  agree with Atlas that the binding state stays in a checkout. Without git,
  the round has no base to merge from unless the caller supplies one, which
  adds a second state format. Revisit only if Atlas M6 runs agents with no
  checkout at all.
