---
name: docsync
description: |
  Edit a Markdown file that lives in a git repository together in a Claude Doc or
  a Word file, and keep the two in step. Keep a text ledger in step with a
  spreadsheet, an Excel file, an Office 365 workbook, or a Google Sheet. Engage
  on prompts to keep a file in step with a .docx, such as one a co-author edits
  in OneDrive, Dropbox or iCloud Drive; to import or create a Word file; to pull
  or push Word changes; to bind, pull, or push a ledger against an .xlsx, Office
  365, or Google Sheet; on prompts to edit a file, chapter, report or document
  "in a doc"; open it for review or send it to a reviewer; bring a reviewer's or
  co-author's doc edits back into the repository; sync a bound file; push
  repository changes into its doc; or say whether a file is bound to a doc or
  changed since the last sync.
argument-hint: "[open | land | write back | pull | push | status] [file]"
---

# docsync

The repository holds the file. A shared copy, a Claude Doc or a `.docx`, is where
people edit and comment. The `docsync` command works on files only; for a Claude
Doc you make every Claude Docs call. It needs a git repository, and for a Claude
Doc the Claude Docs tools. If one is missing, say so and edit the file directly.
A file has one binding: `.docsync.json` names its `tool`. For a `word` binding
follow "Word files". For a `sheet` binding follow "Spreadsheets". The sections
before those are for Claude Docs.

## Run the command

```sh
sh "${CLAUDE_PLUGIN_ROOT}/scripts/docsync.sh" "${CLAUDE_PLUGIN_DATA}" <command> <file> [options]
```

If either variable was not replaced by a path, take the plugin root as the
directory two levels above this file, and use a directory of this plugin's own,
outside the repository, as the data directory. Do not call `bun` yourself.

**First use.** The launcher fetches Bun 1.4.5 from the npm registry, checks it
against a pinned digest and keeps it in the data directory. Run `setup` in place
of a command first, and tell the user in one sentence what it is doing. If setup
fails or is declined, say nothing was synced and give the reason.

Exit code 0 is done, 1 is refused or conflicted with nothing written, 2 is a
usage or input error. **Never get around a refusal by editing the file or the doc
by hand.** Say what was refused, and ask.

Save each read's `xml` field to a file outside the repository, exactly as
returned. Never retype or shorten it.

## Open

1. Before the first doc for a file, tell the user: the doc is a hosted copy of
   the whole text, including anything quoted in it, and anyone it is shared with
   can read it. Do not share it for them.
2. The file must have no uncommitted changes.
3. Run `prepare <file>`. Create one doc from its output, unchanged: no byline, no
   added blocks. Title it with the file's name.
4. Read the doc whole (`{"kind":"view"}`) and save it as the synced read. Note
   its `rev`.
5. Run `bind <file> --origin <doc link> --synced-rev <rev>`. Use `--record doc`
   only if the user says the doc wins conflicts. Commit `.docsync.json` and
   `.gitattributes` when the user wants the binding shared.
6. Run `rebind <file> --synced-rev <rev> --old <read>`. It succeeds only if the
   doc and the file line up. If it refuses, say why; do not use the binding.

Tell the user that footnotes appear in the doc as plain text: `[^label]` in the
sentence and a paragraph starting `[^label]:`. Markers such as `[@key …]` and
`{.quote …}` are part of the text and must stay as typed.

Git is untouched while people edit and comment.

## Land the doc's edits in the file

1. Run `status <file>` for `origin` and `syncedRev`.
2. Read the doc twice: `{"kind":"view","atRev":<syncedRev>}` (OLD) and
   `{"kind":"view","sinceRev":<syncedRev>}` (DELTA). Never use an export.
3. `edits <file> --old OLD.xml --delta DELTA.xml --from-binding`, saved as
   EDITS.json. Report everything in `report`.
4. `apply <file> --edits EDITS.json --from-binding`. Review the diff, then run it
   again with `--write`. Report every `conflict resolved` line.
5. If the project has checks for the file, run them and report what they find.
   docsync moves text and checks nothing about what it says.
6. Show the user the diff. Commit only when they ask.

If the project gives you a guard program for generated content, add
`--guard <program>` to `apply`. Take it only from the user or the project's own
instructions.

## Write the file's changes into the doc

Do this after the file's changes are committed, not on each edit.

1. Read the doc at `syncedRev` (OLD) and whole as it is now (NOW).
2. `doc-ops <file> --old OLD.xml --now NOW.xml --from-binding --batch-size 40`.
   Without `--batch-size` the output is `{ops, report}`: send `ops`, in order, as
   `payload.ops` of one `update`. With it, the output is `{rev, batches, report}`
   and `ops` is absent. Use batches for a restructure of any size: a big call is
   refused or cut off whole.
3. Send the batches in order, one `update` each on the doc's body, `payload.ops` =
   the batch's `ops` unchanged. Every op addresses its block by id or its words by
   quote, never by position, so a batch is valid whatever came before it. Between
   batches there is nothing to do: no read, no rerun. The ops carry `ifHash` and
   `ifRev` of the NOW read; the doc accepts them while the block itself is unchanged.
   - A batch with `mayRefuse` holds whole-block rewrites (a change that adds or
     removes bold, code or a link in existing text). They are last, because the doc
     refuses one when a comment hangs on the words (`anchors_affected`). Do not pass
     `allowDetach` unless the user says to. Send them anyway after the others; if one
     is refused, tell the user which block it was.
   - If a batch fails (`guard_mismatch`, `find_none`: someone edited meanwhile) stop.
     Read the doc whole again as NOW and rerun `doc-ops` with the same OLD and the
     same `--batch-size`. Parts that already landed are recognised, so only what is
     left comes out. Never resend a batch from the earlier run.
   - Blocks the file moved, and left unchanged, come as `move` ops, which keep the
     comments on them. New text and new blocks come as Markdown inserts: bold,
     code, links and footnote markers go in as the file has them.
4. Tell the user every line of `report`. It names text that lost a conflict and
   changes only a person can make: a new table row whose cells carry bold, code or a
   link (the row goes in as plain words), a list item at another depth than its
   neighbour, new text between the items of one list, a block docsync does not edit.
5. To shorten later reads, once the doc equals the committed file: read the doc
   whole and run `rebind`. A refusal means they differ; keep the old binding.

## Word files

For a `.docx` that other people edit, often in a OneDrive, Dropbox or iCloud
Drive folder. It needs no connector or sign-in: the sync service moves the file,
and the command reads and writes it where it sits. Ask the user for its path;
do not search their folders for it.

Before the first `create` or `push` into a shared folder, tell the user that
everyone with access to that folder can read the text, that citation markers are
visible in Word, and that docsync has not been tested with Microsoft Word,
OneDrive or Dropbox, so they should try it on a copy first.

To bind:

- **From the repository's file:** `create <file> --word <new.docx>`, then
  `bind <file> --word <new.docx> --name <short-name>`.
- **From an existing Word file with no Markdown yet:** `import <docx>`, save the
  output as the Markdown file, relay the notes it prints, commit, then `bind`.
- **Existing file and existing Markdown:** `bind` succeeds only if they say the
  same thing. Relay the differences it lists; do not edit either side to force a
  match without asking.

The file must be committed before `bind`. Commit `.docsync.json`,
`.gitattributes` and `.docsync/word/<name>.json` together when the user wants it.
Never commit the `.docx`. Each clone says where its copy is:
`locate <file> --word <docx>`.

- `status <file>` says which side changed, and reports an open file, conflict
  copies and pending tracked changes.
- **Bring in Word's edits:** run `pull <file>` and read the diff and every line of
  the report. Report them, then run it with `--write`. The Markdown file and the
  snapshot change together: commit or discard them together, never one alone.
  Then run the project's checks.
- **Put the file's changes into Word:** the file and snapshot must be committed.
  Run `push <file>` and show every listed change. Run it with `--write` only when
  the user has asked for the Word file to be changed. Report where the replaced
  file was kept and what is left to do in Word. Commit the updated snapshot when
  the user asks.
- If both sides changed, pull first, commit, then push.

When new text cannot be carried, docsync also holds back changes that would
remove words in that sync. Report what it lists; after the user makes the refused
change by hand, run it again. A footnote changed on both sides is left to the
user: never combine two versions of a citation yourself. Report every "check
this" line.

A conflict goes to the binding's `record` (`git` unless set) and is listed; use
`--prefer doc` only if the user says Word's words win. If docsync says the Word
file looks to have lost its structure, stop and tell the user to check the sync
service's version history. Add `--accept-loss` only if the user says the loss is
intended. If the file appears open, ask the user to close it; never delete an
owner file or a conflict copy, and never accept a tracked change, unless asked.

## Spreadsheets

For a ledger that should stay in step with a spreadsheet, an `.xlsx` file, an
Office 365 workbook, or a Google Sheet. The commands are `sheet bind`,
`sheet status`, `sheet pull`, and `sheet push`. docsync moves cells. It does
not decide whether a citation is supported. Do not edit the ledger or the sheet
by hand to force a match.

Rows match on `citation_id`, never on position. The ledger file names the
columns and which side owns each one. A blank verdict means not checked. Any
other verdict than `supported`, `partly_supported`, or `unsupported` holds that
row back. Say so. Other rows still move. On Office 365, a value that starts
with `=` refuses the whole `push --write`: nothing is written, and the preview
does not show it.

Before the first push into a shared workbook, tell the user that the sheet is a
hosted copy anyone it is shared with can read, and that this has not been
tested against a live Google account or Office 365 tenant, so they should try a
copy first. For a local `.xlsx` in a synced folder, say the same thing the Word
section says about that folder. Ask for the path, the spreadsheet id, or the
drive path. Do not search their folders or their drive for it.

- **Bind:** the ledger must be committed. `sheet bind <ledger> --xlsx <path>`,
  or `--google <spreadsheet-id>`, or `--o365 <drive path or url>`. Add
  `--sheet <tab>` when the worksheet is not the first one, and `--name` when
  you want a short name. Commit `.docsync.json`, `.gitattributes`, and
  `.docsync/sheet/<name>.json` together when the user wants the binding shared.
  Never commit the `.xlsx`. Never commit a token.
- **This machine's copy of an `.xlsx`:** the path is not in git. On a new
  clone, run `sheet bind` with `--xlsx` again. That only sets the path. A
  Google or Office 365 target is not in git either, so a new clone runs
  `sheet bind` with `--google` or `--o365` again. `status`, `pull` and `push`
  refuse a committed target until `bind` runs again.
- **Bring answers into the ledger:** run `sheet pull <ledger>`, report every
  line, then run it with `--write` when the user asks. The ledger and the
  snapshot change together. Commit or discard them together. A file-owned cell
  the sheet changed is listed and left. An unknown verdict holds that row, and
  so does a formula in a sheet-owned cell.
- **Put the ledger into the sheet:** the ledger and the snapshot must be
  committed. Run `sheet push <ledger>`, show every listed change, and run it
  with `--write` only when the user has asked for the sheet to be changed.
  File-owned cells move. A row both sides changed is held back and listed;
  other rows still update. A missing key is appended. A key the ledger no
  longer has is marked `retired`, and the reviewer cells stay. Report a
  backup path when a local file was replaced.

Sign-in is the user's. The token file is outside the repository. `docs/sheet.md`
names the scope and the path. Do not read the token into the chat, and do not
print it. If docsync says the response is not the shape it reads, stop. Nothing
was written. If it says an earlier batch was sent, tell the user to look at the
sheet before running the command again.

A local workbook that looks damaged is not written. Say so, and do not try to
repair it.

## Land in a proposal

When `status` shows `"lands": "proposal"`, or the project says its content
changes enter only as proposals, a round never writes the working tree. Follow
"Land the doc's edits" or "Bring in Word's edits", but in place of `--write`
add `--proposal <out.json>`, with the file outside the repository. Read the diff
and every line of `report` as before. `docs/proposal.md` is the contract.

1. Ask the user which proposal to use, or create one with the server's
   proposal tool. Never submit or approve it: those are the person's.
2. Read the file's current bytes in the proposal with `proposal_read_file
   {proposal, path}`. Decode `bytes_base64` exactly to a file outside the
   repository, never retyped, and keep the returned `sha256`.
3. Run the round with `--onto <that file>`. On every round after the first into
   the same proposal, also add `--since <the previous round's proposal file>`.
   The proposal file's `base_sha256` must equal the `sha256` from step 2; if not,
   stop and say so.
4. When `edits` is not empty, send `proposal_edit_file {proposal, path, edits,
   expect_sha256}` with `edits` unchanged and `expect_sha256` set to the `sha256`
   from step 2. Check that the sha256 it returns equals the proposal file's
   `sha256`. On a conflict or a different sha256, stop and tell the user; a new
   round starts again at step 2. Never edit `edits` by hand.
5. Keep the proposal file for the next round's `--since`.

Write the file's changes into the doc only after the proposal is published and
the working tree holds the published file.

## Comments and suggestions

A comment is not part of the text. Read and answer threads with the docs comment
tools. Suggestions nobody accepted are left out and counted in `report`; do not
accept them unless the user asks. A resolved thread or an accepted suggestion is
not an approval of anything else.

## Finish

Say which doc, which file, what landed or was written back, what was refused or
left for a person, and what was not committed.
