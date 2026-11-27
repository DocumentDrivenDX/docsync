// Invented .docx files shaped like those editors save: split runs, proofing
// marks, comments, bookmarks, tracked changes, content controls and fields.
import { createDocx } from "../../src/docx/create.ts";
import { entryText, newEntry, readZip, replaceParts, writeZip } from "../../src/docx/zip.ts";

export const CHAPTER = `---
id: CH-1
---
# Harbours {#sec-harbours}

[The mole was rebuilt at least once.[@example-1987 page="41"]]{.claim ids="clm-1"}
One survey calls it ["a patched wall"]{.quote cite="1"}.[@example-1990 page="12"][^dates]
The harbour_master kept *two* ledgers and **one** diary.

> The quay was repaired in stages over many years.
>
> A second quoted paragraph about the harbour wall.
{.quote cite="1"}

- first point about tides
- second point about silt

1. dredge the basin
2. rebuild the stair

| Year | Work |
| --- | --- |
| 1804 | new stair |
| 1822 | longer mole |

\`\`\`
left alone
\`\`\`

Trade fell afterwards, according to [the port book](https://example.org/port).

[^dates]: The dates are disputed; see [@example-2001 chapter="3" prefix="especially"].
`;

export const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math"';

export const t = (text: string, rPr = "") => `<w:r>${rPr ? `<w:rPr>${rPr}</w:rPr>` : ""}<w:t xml:space="preserve">${text}</w:t></w:r>`;
export const p = (content: string, style = "") => `<w:p>${style ? `<w:pPr><w:pStyle w:val="${style}"/></w:pPr>` : ""}${content}</w:p>`;

/** A document with the given body XML, on top of the styles `create` writes. */
export function docx(body: string, parts: Record<string, string> = {}): Buffer {
  const entries = readZip(createDocx("x\n"));
  return writeZip(replaceParts(entries, new Map(Object.entries({
    "word/document.xml": `<?xml version="1.0" encoding="UTF-8"?>\n<w:document ${W}><w:body>${body}<w:sectPr/></w:body></w:document>`,
    ...parts,
  }))));
}

export const part = (bytes: Uint8Array, name = "word/document.xml") => entryText(readZip(bytes), name)!;

/** `bytes` with one part's text changed, as an editor that saved the file would. */
export function edit(bytes: Uint8Array, change: (xml: string) => string, name = "word/document.xml"): Buffer {
  const before = part(bytes, name);
  const after = change(before);
  if (after === before) throw new Error("the test's edit changed nothing");
  return writeZip(replaceParts(readZip(bytes), new Map([[name, after]])));
}

export const swap = (bytes: Uint8Array, from: string, to: string, name?: string) =>
  edit(bytes, (xml) => xml.replace(from, to), name);

export { newEntry, writeZip };
