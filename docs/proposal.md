# Proposal files

This document covers landing a round in a proposal instead of the working tree.
It applies to Claude Doc and Word bindings. Spreadsheet ledgers do not take it.

Some projects stop accepting direct changes to their content. The file's exact
bytes live in a server's database, and every change enters as a proposal that a
person other than the author approves. Git then records what was published.
Shared editing in a doc or a Word file still works: docsync writes the round as a
**proposal file**, and the agent sends it to the server's proposal tool. The
working tree and the binding's snapshot are not changed.

As elsewhere, the command works on files only. It never calls the server. The
agent does, as the signed-in person, through the server's MCP tools.

## Commands

```sh
docsync bind FILE ... --lands proposal
docsync apply FILE --edits EDITS.json --from-binding --proposal OUT.json [--onto PROPOSED [--since EARLIER.json]]
docsync pull FILE --proposal OUT.json [--onto PROPOSED [--since EARLIER.json]]
```

- `--lands proposal` on `bind` records that this binding lands only in
  proposals. Then `apply --write` and `pull --write` are refused. Without it, or
  with `--lands working-tree`, a binding works as before. `bind` keeps a binding's
  `lands` when the option is left out.
- `--proposal OUT.json` writes the proposal file. It is refused inside the
  repository, so it is not committed by accident. It cannot be combined with
  `--write`. `apply` needs `--from-binding` with it.
- `--onto PROPOSED` names a file holding the proposal's current text of the
  path, when the proposal already changed it. Without it, the edits apply to the
  working tree's file, which must then be the text the proposal starts from.
- `--since EARLIER.json` names the proposal file of this binding's previous
  round that was sent to the same proposal. The round is merged onto `PROPOSED`
  from that file's text. Without it, the merge starts from the working tree's
  file.

The doc's side is computed as for `--write`: the round is applied to the working
tree's file, merging from the binding's base. Onto a proposal, that result and
the proposal's text are merged by words, and a conflict goes to the binding's
`record` or `--prefer`, as for the working tree. Every resolved conflict is in
`report`.

## The file

```json
{
  "format": "docsync-proposal/1",
  "path": "knowledge/example.md",
  "base_sha256": "…",
  "sha256": "…",
  "edits": [{ "old": "repaired", "new": "mended" }],
  "bytes_base64": "…",
  "source": { "tool": "claude-docs", "origin": "https://…", "synced_rev": "12" },
  "onto": "working-tree",
  "report": []
}
```

| Field | Meaning |
|---|---|
| `format` | `docsync-proposal/1`. A change that breaks a reader of this table gets a new number |
| `path` | The file's path in the repository, with `/` separators |
| `base_sha256` | sha256 of the exact bytes the edits apply to: the working tree's file, or `PROPOSED` |
| `sha256` | sha256 of the exact bytes after the edits |
| `edits` | Exact-match replacements, in order of position. Empty when nothing changes |
| `bytes_base64` | The whole result, base64 of its bytes |
| `source` | The binding: `tool` (`claude-docs` or `word`), `origin`, and `synced_rev` |
| `onto` | `working-tree` or `proposal`: where `base_sha256` came from |
| `report` | Everything the round reported: conflicts resolved, changes left to a person |

Bytes are UTF-8 with LF line endings. A byte-order mark is kept. Front matter is
in the bytes and never changed by a doc round.

**Edits.** Each `old` is non-empty and occurs exactly once in the base bytes.
Applied in order, each `old` also occurs exactly once in the text the earlier
edits leave. Applying them one by one, or each against the base, therefore gives
the same bytes, whose sha256 is `sha256`. Text outside the edits is untouched.
An `old` holds the changed words and as little around them as makes it unique.
An empty base file has no text an edit could match, and is refused.

## Sending it

The proposal tools are the server's. For a server with the tools
`proposal_create`, `proposal_read`, `proposal_edit_file` and `proposal_put_files`,
the agent:

1. Checks that the text it applies to is the base: the proposal's current
   sha256 for the path, or the published head's sha256 when the proposal has not
   changed the path, equals `base_sha256`. If not, it reads the proposal's text,
   saves it outside the repository and runs the round again with `--onto`.
2. Sends `{proposal, path, edits}` to `proposal_edit_file` when `edits` is not
   empty, and checks that the returned sha256 equals `sha256`.
3. If the server reports a conflict or a different sha256, stops and tells the
   person. It never retries with changed edits.
4. Keeps the proposal file outside the repository for the next round's
   `--since`.

A server that takes only whole files gets `bytes_base64` with `base_sha256` as
the base: `{path, bytes_base64, base_sha256}`.

## Rounds and the binding

The binding's base does not move while rounds are in a proposal. Each round
still reads the doc from the binding's synced revision, so its result holds
every edit made in the doc since then. `--since` keeps the next round from
sending again what an earlier round sent. When the proposal is published and the
working tree holds the published file, the existing steps apply: `doc-ops` writes
the file's changes back into the doc, and `rebind` moves the base once the doc
equals the file. For Word, `push` does the same and moves the snapshot.

## Tested

`tests/proposal.test.ts` covers: edits that replay to the result both ways on
fixed cases (repeated words and lines, insertions at either end, a full deletion,
an edit that would recreate a later `old`, non-ASCII text with a byte-order mark)
and on 300 random edits to repetitive text; a doc round written as a proposal
file with the working tree unchanged; `--write` refused on a `lands: proposal`
binding; a second round onto the proposal with `--since` carrying only the new
edit; a forged `--since` file refused; a proposal file refused inside the
repository; bindings with no `lands` writing the working tree as before; and a
Word pull written as a proposal file with the Markdown file and snapshot
unchanged.

Not tested: a live MCP server. The sending steps follow a published design
whose tool schemas are not final, and are not exercised.

## Limits

- Without `--since`, a later round merges from the working tree's file. A
  paragraph that both the doc and the proposal added can then appear twice. Pass
  `--since` on every round after the first.
- docsync cannot read the proposal. The agent supplies its text with `--onto`.
- An older docsync ignores `lands` and would write the working tree.
