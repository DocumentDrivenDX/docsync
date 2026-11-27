# docsync

Edit a Markdown file from your repository in a Claude Doc, with other people,
and bring the changes back as a small diff. Only the words that changed move;
the rest of the file stays byte for byte as it was. Changes made in the
repository go back into the doc without replacing it, so comments stay attached.

docsync is a Claude plugin with one skill. Ask Claude to "open this chapter in a
doc", "bring in the doc's edits" or "put my changes into the doc". Claude runs
the commands.

It is a TypeScript port of
[draftsync](https://github.com/DocumentDrivenDX/helix/tree/v0.25.0/tools/draftsync)
from HELIX, and adds what scholarly manuscripts need: editable block quotes,
footnotes, and citation and span markers that stay intact.

## What you should know

- **The doc is a hosted copy** of the whole text. Anyone it is shared with can
  read it.
- **Footnotes are plain text in the doc.** Claude Docs has none, so you see
  `[^1]` in the sentence and the note as its own paragraph.
- **docsync refuses what it cannot carry with certainty**, such as a moved block
  or a new table made in the doc. It says what, and writes nothing.
- **Writing back is narrower than landing.** Some changes, such as new
  formatting, are listed for you to make in the doc.
- **It checks nothing about what the text says.**

See [the design](docs/design.md) for the rules and for what has and has not been
tested.

## Try it from a checkout

```sh
claude --plugin-dir /path/to/docsync
```

## Develop

```sh
sh scripts/check.sh
```

It fetches the pinned Bun into `.tools/`, then type checks and runs the tests.
The command line has no runtime dependencies.

MIT License.
