# Spreadsheet ledgers

docsync keeps a JSON ledger in a git repository and a spreadsheet in step. A
person answers in the spreadsheet. docsync moves the cells they are allowed to
move. It does not decide whether a citation is supported, and it does not know
what a project's columns mean beyond the rules in the ledger file.

The spreadsheet is one of three things:

- an `.xlsx` file, usually in a folder that OneDrive, Dropbox, or iCloud Drive
  syncs
- a Google Sheet
- an Office 365 workbook, read and written through Microsoft Graph

A pull or a push writes nothing without `--write`; it first prints what it
would change. `sheet bind` writes the binding files: `.docsync.json`, the
snapshot, `.gitattributes`, and this clone's git configuration.

## The ledger

The ledger is committed JSON:

```json
{
  "schema": "docsync.sheet/1",
  "columns": [
    {"id": "citation_id", "owner": "file", "key": true},
    {"id": "chapter", "owner": "file"},
    {"id": "status", "owner": "file"},
    {"id": "verdict", "owner": "sheet"},
    {"id": "fix", "owner": "sheet"},
    {"id": "reviewer", "owner": "sheet"},
    {"id": "note", "owner": "sheet"}
  ],
  "rows": []
}
```

`citation_id` is the only key, and the file owns it. Rows match on that key,
never on position. Column ids and which side owns each cell live in the file,
so docsync does not hard-code one project's ledger.

A blank `verdict` is allowed and means the row has not been checked. Any other
value than `supported`, `partly_supported`, or `unsupported` holds that row
back. `status` is written by the file side: `not_checked`, `current`, `stale`,
or `retired`. A blank `status` is allowed. A column a person added in the sheet
stays there and is not copied into the ledger.

The ledger file is refused when, among other cases:

- it has a top-level key other than `schema`, `columns`, and `rows`
- a column is repeated, or two rows have the same `citation_id`
- a row's `status` is not blank, `not_checked`, `current`, `stale`, or
  `retired`
- `verdict` is not sheet-owned, or `status` is not file-owned
- a column id, a row key, or a `citation_id` is `__proto__`, `constructor`, or
  `prototype`

A row key that is not a column is kept, and must be text.

## Commands

Exit 0 is done, 1 is refused with nothing written, 2 is usage.

| Command | Does |
|---|---|
| `sheet bind LEDGER --xlsx PATH [--name NAME] [--sheet TAB]` | Binds a committed ledger to a local `.xlsx`. The tab defaults to the first worksheet |
| `sheet bind LEDGER --google SPREADSHEET-ID [--sheet TAB] [--name NAME]` | Binds it to a Google Sheet |
| `sheet bind LEDGER --o365 ITEM-URL-OR-DRIVE-PATH [--sheet TAB] [--name NAME]` | Binds it to an Office 365 workbook |
| `sheet status LEDGER` | Prints JSON saying which side changed since the base, and names a problem reading the sheet |
| `sheet pull LEDGER [--write]` | Copies sheet-owned cells into the ledger |
| `sheet push LEDGER [--write]` | Copies file-owned cells into the sheet |

`bind` needs the ledger to be committed. A bind that starts a base refuses when
a row on the sheet for a ledger key has a sheet-owned cell that holds a formula,
or a verdict that is not blank, `supported`, `partly_supported`, or
`unsupported`. Commit `.docsync.json`, `.gitattributes`, and
`.docsync/sheet/<name>.json` together when the binding should be shared. The
`.xlsx`, the remote target, and the token are not committed; each clone names
them itself.

`sheet status` prints `path`, `bound`, `tool`, `backend`, `name`, `tab`, and
`fileChangedSinceBase`. It adds `sheetChangedSinceBase` and `notes` when the
sheet reads, or `problem` when it does not.

Binding the same ledger again with the same backend only tells this clone
where to look: for an `.xlsx`, where the file is; for `--google` or `--o365`,
which spreadsheet to call. It does not move the base, and it lists what it
notices on the sheet; `sheet status` says what changed since the base. Leave
`--sheet` and `--name` off, or pass the ones the binding already names. A
different backend is refused; remove the entry from `.docsync.json` first. If
the snapshot was made by an older reader version, binding again rebuilds the
base from the ledger and says so. A snapshot from a newer reader version is
refused until docsync is upgraded.

## Push

Push updates file-owned cells of the matched row. It appends a row for a key
the sheet does not have, including the sheet-owned cells the ledger already
holds, so a row put back does not arrive blank. It does not delete a sheet
row. When the ledger no longer has a key, and the ledger has a file-owned
`status` column, push sets that cell to `retired` and leaves the reviewer
cells.

Comments, formulas, formatting, other worksheets, and columns the ledger does
not name are left as they are. A formula in a cell push would write holds that
row back. A file-owned cell changed on both sides since the base, to two
different values, holds that row back and is listed. Other rows still update.
When the workbook looks structurally damaged, nothing is written.

Push requires the ledger and the snapshot to match what is committed, so a
discarded pull cannot be written out unseen.

## Pull

Pull reads sheet-owned cells into the ledger. It does not overwrite file-owned
fields from the sheet. A file-owned cell the sheet changed is listed, and the
ledger value stays. An unknown verdict holds that row back. A blank verdict is
stored as an empty string. A formula in a sheet-owned cell holds that row back
rather than copying the formula text. The ledger and the text snapshot change
together: commit them together, or discard them together.

A row on the sheet that the ledger does not have is listed and not added. A
ledger key with no row on the sheet is listed too.

## State

`.docsync.json` keeps its version 1 shape. A sheet binding adds:

| Field | Value |
|---|---|
| `tool` | `sheet` |
| `origin` | `sheet:<name>` |
| `backend` | `xlsx`, `google`, or `o365` |
| `tab` | the worksheet title |
| `record` | `git`. A row that both sides changed is held back, not settled |
| `syncedRev` | digest of the snapshot file |
| `baseSha256` | digest of the sheet-owned cells in the snapshot |

The snapshot is `.docsync/sheet/<name>.json`. It holds the sheet-owned cells
and the file-owned cells from the last sync, keyed by `citation_id`. The file
side is there so a later push can see that both sides changed. Bind records
the ledger's cells. A value the sheet already has, and the ledger does not,
is a sheet change until pull. A row left on the sheet as `retired` is not a
sheet change. The snapshot is committed with the binding. It holds no path
and no token.

Older Claude Doc and Word bindings do not have `backend` or `tab`, and a
binding that is not a sheet is refused if it does.

The path of a local `.xlsx` differs between machines, so it is stored in this
clone's git configuration as `docsync.sheet.<name>.path`. A repository cannot
make docsync read a file the person at this machine did not name. The sync
service may move the file. docsync reads it where it sits. Run `sheet bind`
with `--xlsx` again to point a new clone at its copy.

A remote target differs between clones too, so it is stored in this clone's
git configuration as `docsync.sheet.<name>.target`, never in `.docsync.json`.
A repository cannot make docsync spend this machine's token on a spreadsheet
another repository named. Run `sheet bind` with `--google` or `--o365` again
on each clone. A `.docsync.json` written by an older docsync may still carry a
`target`; every command refuses it until that bind runs again, which drops the
stored target from the file.

Before a push replaces a local file, the old one is copied into
`.git/docsync-backups/`. docsync never removes those copies.

## A local `.xlsx`

docsync reads and patches the workbook as OOXML: a ZIP of XML parts, the same
way it treats a `.docx`. It does not use a spreadsheet library. Cells it
changes become inline strings, so the shared-string table is left alone.
Everything else is copied through, compressed bytes and all.

The header is row 1, starting at column A. A workbook with macros, or one that
uses Strict Open XML, is refused. A cell past column XFD, or more columns than
this version reads, is refused. If the patched workbook does not read back
as intended, nothing is written. Appending a row extends the worksheet's
dimension. It does not shrink a range that already reaches past the header.

The file checks are the same ones a Word file gets. An online-only file, an
iCloud placeholder, a file that changes while it is read, an owner file
(`~$…` or `.~lock.…#`), and a sibling that looks like a conflict copy are
reported. Push refuses to replace a file that appears open, or that changed
during the push. Conflict copies are never merged, renamed, or deleted.

## Google Sheets

docsync talks only to `sheets.googleapis.com`, and only to the Sheets API v4.
The token is a file outside the repository, `google.json`, containing exactly
`{"access_token": "…"}`. docsync does not run a sign-in flow. The token needs
the scope `https://www.googleapis.com/auth/spreadsheets`.

The file lives in `DOCSYNC_CONFIG_DIR`, or else `$XDG_CONFIG_HOME/docsync`, or
else `~/.config/docsync`.

The Sheet is a hosted copy. Anyone it is shared with can read it. This has not
been tested against a live Google account. Try a copy first.

Reads ask only for the fields the tests record. A response with any other
field is refused, and nothing is written. Writes use `values:batchUpdate` with
`RAW`, in batches. A later batch can fail after an earlier one was sent. The
ledger is not changed in that case. The message says to look at the sheet
before running the command again, and it does not also say that nothing was
written.

## Office 365

docsync talks only to `graph.microsoft.com` v1.0, with
`Accept: application/json;odata.metadata=none`. The token file is `o365.json`,
in the same directory as the Google one, and has the same shape.

For a workbook in the signed-in user's drive, the token needs `Files.ReadWrite`.
`Sites.ReadWrite.All` is only for a workbook on another site. Prefer a copy in
the user's own drive.

The item request asks for `id`, `name`, `file`, and `parentReference`, and
refuses an item whose `mimeType` is not xlsx.

The `--o365` location is one of:

- a drive path starting with `/`, such as `/Documents/ledger.xlsx`
- a Graph item URL with no query and no fragment
- an `https` sharing link with no query and no fragment

A query is refused, including a sharing link's `?e=` value, because that URL
can carry a secret, and the location is kept in this clone's git
configuration and printed in output. A location that looks like it contains a
token is refused.

The workbook is a hosted copy. Anyone it is shared with can read it. This has
not been tested against a live tenant. Try a copy first.

Reads use the worksheet `usedRange` and ask only for `address`, `formulas`, and
`values`. The range has to start at A1. Writes go through Graph `$batch`, in
batches of 20. A value that starts with `=` refuses the whole `push --write`
before any batch is sent, because Graph would read it as a formula. Nothing is
written, and the preview does not show it. One batch can apply some of its
updates and fail the rest. A later batch can fail after an earlier one was sent.
The ledger is left unchanged. The message says to look at the sheet, and it does
not claim that nothing was written once a batch has been sent.

## Limits

- 5000 rows and 702 columns, on every backend. More is refused.
- A local workbook over 100 MB is refused.
- A binding name is 1 to 63 lowercase letters, digits, and hyphens, and starts
  with a letter or digit.
- A worksheet name is up to 31 characters for a local workbook or Office 365,
  as Excel allows, and up to 100 for Google. It has no leading or trailing space
  and none of `'` `\` `/` `?` `*` `[` `]` `:`.
- A Google spreadsheet id is 8 to 128 letters, digits, `_`, or `-`.

## What has been tested

The automated tests build small `.xlsx` files, round-trip a ledger against
one, and play recorded Google and Graph responses. They do not open a network
connection. A `curl` placed first on the path is not run while a fixture is
set.

**Untested**: Microsoft Excel, Excel for the web, Google Sheets in a real
account, and a real Office 365 tenant. A live response with a field the
fixtures do not record is refused on purpose. Try a copy, and read the preview,
before pointing docsync at a workbook anyone else uses.
