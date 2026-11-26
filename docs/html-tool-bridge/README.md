# HTML tools: sending results to the main text, reading the entry, saving results back

The HTML tools of this fork (the side panel with the toolbox icon, installed by a sysadmin as one `.html` file or a `.zip`) run in a
sandboxed frame: they cannot read the page or the session. A tool can still hand a result to the experiment being edited by posting a
message to the page around it. eLabFTW (`src/ts/html-tool-bridge.ts`) accepts messages only from the tool frame, rebuilds what they
carry (plain strings, colours checked) and **offers** it in a bar above the tool: *The tool has a table ready* with **Insert at cursor** and **Dismiss**. Nothing is written into the text until the user presses Insert at
cursor (edit page only; what a tool offered is dropped when the tool is closed or reloaded), so a tool can never change the entry silently, whatever it sends and whenever. Nothing is inserted when no entry is being edited. (The same bridge also reads the entry and saves results back; see below.)

```js
// inside the tool
const inElabftw = window.parent !== window;           // false when the page is opened on its own
window.parent.postMessage({ elabftw: 1, type: 'insert-table', caption: 'Master mix', columns: ['Gene', 'µL'], rows: [['GAPDH', 12.5]] }, '*');
```

| `type` | what it carries | what the entry gets |
|---|---|---|
| `insert-plate` | `plateSize` (6, 12, 24, 48, 96 or 384), `caption?`, `wells: { A1: { label?, group?, color? }, ... }`, `groups?: [{ name, color }]`, `table?: { columns: string[], rows: { A1: string[] } }` | a well plate with coloured wells, its legend and, when given, its plate table |
| `insert-table` | `caption?`, `columns: string[]`, `rows: (string \| number)[][]` | a grid spreadsheet (letters across the top, numbers down the side) whose first row is the bold header |
| `insert-text` | `text` (blank lines start a new paragraph) | paragraphs of plain text |

Limits: a message is ignored above 1 MB, text above 100 000 characters is cut, a table has at most 399 rows.

`qpcr.html` in this folder is the qPCR protocol builder of https://moors-code.github.io/Lab_Protocols/ with three buttons added, shown only
inside eLabFTW: **Plate → eLabFTW** (the plate map as a well plate, one colour group per sample, the sample and gene of each well in the
plate table), **Master mix → eLabFTW** (the master-mix volumes as a table) and **Protocol → eLabFTW** (the protocol text). The other tools
need the same small block (look for `eLabFTW BRIDGE` in the file) and one button per result.

Install a tool: Administration, HTML tools (sysadmin), upload the file. Open it from the toolbox icon on the edit page of an entry; the tool's buttons put what they send into the bar above the tool, and Insert at cursor puts it into the main text.

## Reading the entry and saving a result back (two-way)

Since the entry-bridge a tool can also ask the page for the entry it was opened from and hand a result back to it. The page does everything with the
signed-in user's own session (the same API the page itself uses): a tool reads what that user may read and writes only where that user may write, a
locked entry is refused, and nothing a tool sends is ever run. Code: `src/ts/html-tool-entry-bridge.ts` (the messages) and `src/ts/html-tool-bridge.ts`
(the listener: only the tool frame's window is listened to, whatever origin the message claims; the answer goes to that frame only).

Every request is `{ elabftw: 1, type, requestId, ... }` (`requestId`: your own string, at most 64 characters). The answer is
`{ elabftw: 1, type: 'result', request: <type>, requestId, ok: true, data }` or `{ ..., ok: false, error: { code, message } }`.

| request | extra keys | `data` of the answer |
|---|---|---|
| `get-context` | none | `{ entry: { type, id, mode: 'view' \| 'edit', locked, canWrite } }`, or `{ entry: null }` on a page that is not an entry |
| `get-entry` | `include?` (any of `body`, `tables`, `extra_fields`, `metadata`, `tags`; default all) | `{ id, type, title, mode, locked, canWrite, body_text, body_truncated, body_from_editor, tables, extra_fields, metadata, tags }` |
| `list-attachments` | none | `{ attachments: [{ id, name, size, comment, created_at, extension }] }`, the newest version of each name |
| `read-attachment` | `id` or `name`, `as?` (`'text'` or `'base64'`) | `{ id, name, size, created_at, text }` (text, json, csv, tsv, fasta, GenBank, ...) or `{ ..., base64 }` (everything else) |
| `save-result` | `extra_fields?: { 'Field name': value }`, `attachment?: { name, text \| base64 }`, `comment?` | `{ extra_fields: [names written], attachment: { name, size, id, newVersion } }` |

Details that matter:

- **Which entry.** The tool belongs to the entry whose page is open (an experiment, a resource, a template). Opened on a page that is not an entry (a list, the
  dashboard) `get-context` gives `entry: null` and every other request answers `no-entry`. Opened in a new window (not a frame) there is no page around the tool at all:
  `window.parent === window`, so nothing can be asked.
- **`body_text`** is the plain text of the main text (tables included as tab-separated text), cut at 200 000 characters. On the edit page it is the text of the editor as it is
  *now*, unsaved changes included (`body_from_editor: true`).
- **`tables`**: `[{ index, kind, caption, rows }]` for every table of the text (at most 30; 400 rows, 100 columns, 2 000 characters per cell). `kind` is `table` for a
  plain table and `standard`, `notebook` or `well-plate` for a spreadsheet; `rows` are the values the cells show (a formula as its result), without the row and column labels (A, B, 1, 2).
- **`extra_fields`**: `{ name: { type, value, unit?, options?, readonly? } }`; `metadata` is the whole metadata object (left out above 200 000 characters, then `metadata_truncated: true`).
- **`save-result` with `extra_fields`** writes the *value* of a field the entry already has (the same call the page makes when a field is edited, so it is in the changelog). A field the
  entry does not have is refused (`no-such-field`: add the field to the entry or to its template first), so is a read-only field (`read-only`), a number field given text, a select/radio value
  that is not one of its options, and a checkbox given anything but `true`/`false` (`bad-value`). Everything is checked before the first write: either all the fields are saved or none.
  A tool sends numbers as numbers or strings.
- **`save-result` with `attachment`**: `name` is a plain file name (letters, digits, space, `. _ - ( )`, one extension, at most 120 characters) ending in `.json` (must parse), `.csv`, `.tsv`, `.txt`
  (all sent as `text`) or `.png` (sent as `base64`, checked to be a PNG). Up to 5 MB. When the entry already has a file of that name the new one is saved as its **next version**, the same call the sequence
  viewer makes (`POST uploads/ID` with `action=replace`): the old version stays in the entry's history as an archived file. Fields are saved first, then the file; the answer says what was written.
- **Refusals** (`error.code`): `no-entry`, `locked`, `forbidden` (the user may not write here), `no-such-field`, `read-only`, `bad-value`, `bad-name`, `bad-request`, `too-large`, `not-found`, `busy`
  (more than 4 requests at once), `failed`. A message of more than 8 MB is answered `too-large`. A request with a `type` the page does not know gets no answer at all.
- **Limits of trust.** A tool is sandboxed (no network, opaque origin); the page never lets it choose a URL, an entry or a user. It can only talk about the entry the page shows.

The helper block in `entry-example.html` (look for `eLabFTW BRIDGE (entry)`) wraps this as promises: `elabftw.context()`, `elabftw.getEntry(include?)`, `elabftw.listAttachments()`,
`elabftw.readAttachment(nameOrId, as?)`, `elabftw.saveResult({ extra_fields, attachment, comment })`; a refused request rejects with an `Error` whose `code` is the code above (`timeout` after 20 s;
`no-entry` at once when the tool is not in a frame). Copy that block into any tool.

```js
elabftw.getEntry(['tables', 'extra_fields']).then(entry => {
  const volumes = entry.tables[0].rows.slice(1).map(row => Number(row[1]));
  return elabftw.saveResult({
    extra_fields: { 'Total volume (µL)': volumes.reduce((a, b) => a + b, 0) },
    attachment: { name: 'volumes.json', text: JSON.stringify({ volumes }) },
  });
}).catch(error => console.warn(error.code, error.message));
```

**Example tool:** `entry-example.html` ("Entry reader"): *Read entry* shows the title, word count, number of tables, the numbers found in the tables and the extra-field names; *Save result to
entry* saves `entry-reader-result.json` (a new version each time) and, when the entry has a text extra field named `Reader result`, fills it. Install it like any tool (Administration, HTML tools).
`tests/manual/html-tool-bridge-check.js` installs it, clicks through it and checks every message above (and that it fails when the bridge is broken: `--broken`).

## Where the tools show, and your own list

The HTML tools exist **only on the edit page of an entry** (an experiment, a resource or a template opened with Edit): the toolbox icon in the side rail, the tools panel, the
tool workspace and the **HTML tools** button of the editor toolbar are not on the view page, the lists, the dashboard or any page without an entry in edit mode
(`base.html`, `head.html`: the flag and `mode=edit` with an `id`). A tool opened in a new window has no page around it and no entry.

Each user keeps a list of their own, stored on the account (`custom_html_tool_user_prefs`, migration 159; `PATCH api/v2/html_tools/ID` with `{ bookmarked: 0|1 }` and/or `{ hidden: 0|1 }`, allowed for every
user and only for enabled tools; anything else in that PATCH, such as the name or `enabled`, needs a sysadmin):

- **Bookmark** (star button on a tool card): bookmarked tools are listed first, under a **Bookmarked** group, in the panel and in the editor's HTML tools menu (marked with a star).
- **Hide** (eye button): a hidden tool leaves your panel list and your editor menu. **Manage: show N hidden tools** at the bottom of the panel (also **Manage tools** in the editor menu) lists them under
  **Hidden**, where the eye button brings a tool back.
- Both are only for you. A tool the sysadmin switched off (Administration, HTML tools) is never listed to anybody else and a star or hide of it is refused; enabling and disabling stays global.

## Protocols: structure instead of monospace text

`insert-protocol` puts a whole protocol into the text as structure: `{ elabftw: 1, type: 'insert-protocol', sections: [ ...blocks ] }`, at the cursor (Ctrl+Z steps back through it, one step per table; `src/ts/protocol-text.ts` validates, `src/ts/html-tool-protocol.ts` inserts).

| block | fields | in the entry |
|---|---|---|
| `title` | `text`, `meta?: string[]` | a large heading and a line per `meta` (for example `Date: ...   Lab: ...`) |
| `heading` | `text`, `level?` (2 to 4, default 3) | a heading |
| `text` | `text` (blank line = new paragraph) | paragraphs |
| `keyvalue` | `columns?` (default `Name`, `Value`), `rows: [key, value][]`, `caption?` | a two-column spreadsheet (the reaction setup) |
| `step` | `number`, `text`, `lines?: string[]` | a numbered list item that starts at `number` (Step 4 is "4.") |
| `table` | `caption?`, `columns`, `rows` | a grid spreadsheet whose first row is the bold header (component lists, an "Eppendorf A" block with its total) |
| `plate` | the fields of `insert-plate` (`plateSize`, `wells`, `groups`, `table`, `caption`) | a well plate with a colour per group and its legend |

At most 200 blocks; the strings, tables and plates keep the limits of `insert-table` and `insert-plate`; unknown blocks are dropped, and a message with nothing usable inserts nothing.
`qpcr.html` sends its protocol this way (look for `protocolSections`): title, setup table, steps 1 to 5 with the component table and one table per Eppendorf, and the plate map as a 96-well plate
with one colour per gene (letter in each well), the NTC wells grey and the key line under it.

**Tidy pasted protocol.** Plain text that clearly is a protocol in the layout the qPCR builder used to send (a banner of `═` lines with a title and a date line, titles underlined with `─`, a list of `Key   value` lines,
`Step N —` lines, a table of text columns under a `──  ──` rule, `Name: title` blocks with indented item lines, a plate map with a row of column numbers, letter rows and a `Key:` line) is converted to the same blocks
in three places: an `insert-text` message, a plain-text **paste** into the editor, and **Tidy pasted protocol** in the HTML tools menu (for the selected text). Every word and number is kept. When the text is not clearly
a protocol (no banner and fewer than two titled sections, or nothing beyond titles) nothing is converted: the paste or `insert-text` goes through as plain text, and the menu item says so. The converter is
`protocolFromText()` in `src/ts/protocol-text.ts`, checked by `tests/manual/html-tool-protocol-check.js` on `tests/manual/fixtures/qpcr-protocol-sample.txt`.

## Bundled tools (installed switched off)

`src/html-tools-bundled/` holds the tools that ship with the fork: the qPCR protocol builder (`qpcr.html`, the same file as in this folder), the Lentivirus Production & Transduction tool (`lentivirus.html`, with `extras/lenti-plates.html` and the pick bridge applied) and the
Transfection Batch Calculator (`transfection.html`, with `extras/transfection-plate.html` and `extras/transfection-inventory.html` applied). The Lab Calculator (`lab-calculator.html`) is the lab's public calculator page with the lab name in the footer, the Google Fonts links and the favicon link removed (the tool CSP blocks them; system fonts are used) and the plain pick bridge applied; its maths is untouched. The `extras/*.html` files are the button blocks that `add-bridge.py` appends; they are not tools of their own, so the finished
tools are what is bundled. Test-only files (`entry-example.html`, `pick-bridge.html`, `tests/manual/html-tool-bridge-driver.html`) are not shipped. The first time a sysadmin opens the tools list (Administration, HTML tools, or the panel) the bundled tools are installed once into the registry,
**switched off** (migration 160 keeps the list of what was installed, so a tool a sysadmin deletes is not brought back; nothing is hand-applied: a fresh clone and build seeds them). A sysadmin can **download the HTML** of any tool in Administration, HTML tools (the arrow button; for a tool
that is off it is the only way to open it, as a file, never run) and reads it before ticking Enabled. A tool that is off does not exist for anybody else: it is not listed, cannot be starred or opened, and its address answers 404.

What the bundled tools send: every one has the pick bridge (**Pick → eLabFTW**, **Selection → eLabFTW**), a **Protocol → eLabFTW** button that appears only where the page has numbered steps (the headings, steps and tables of the open tab as one `insert-protocol`: real headings, flat numbered steps that continue 1 to N, tables with a header row), and
their own plate buttons. In the transfection calculator a condition can have any number of plasmids (**＋ Add plasmid**, ✕ to remove), each with its name, stock concentration and amount (%); they all go into the calculation and the plate table sent to the text has a **Plasmids (amount %)** column. Everything the tools send waits for **Insert at cursor**.

## The other tools: the pick bridge

`pick-bridge.html` is a small block that `add-bridge.py` adds to any tool (`python3 add-bridge.py in.html out.html [extra.html]`). Inside eLabFTW it shows
a bar at the bottom right: **Pick → eLabFTW** (click a table and it is sent as a table; click a result block and it is sent as text; hovering outlines what
will be sent, Esc cancels) and **Selection → eLabFTW** (the text you have selected). Outside eLabFTW it does nothing. Tool-specific buttons go in an extra
file and use `elabftwSend(message)` / `elabftwNote(text)`: `extras/transfection-plate.html` (the painted plate, one colour group per condition) and
`extras/lenti-plates.html` (every filled plate: production, transduction, organoids). Installed this way: AAV Production, Lentivirus, Transfection Batch
Calculator, Golden Gate, Lab Calculator (qPCR has its own buttons, above). Mouse Registry and Freezer Inventory were left as they are.

Tools run with `connect-src 'none'` (see `HtmlToolController.php`), so anything that talks to the network, such as the Google Sheets sync of Mouse
Registry and Freezer Inventory, cannot work inside eLabFTW.

## Inventory search and links

A tool can search the eLabFTW inventory (resources) through the page around it. The tool has no login and no network; the page searches with the
signed-in user's own session, so a tool sees only what that user may read, and a search never writes anything.

```js
elabftwSearchItems('pLKO', { category: 'Plasmid', limit: 20 }).then(items => { /* [{ id, title, category, url, fields: { 'Concentration (ng/µL)': '380', ... } }] */ });
elabftwPickItem({ title: 'Pick a plasmid' }).then(item => { /* a search box with the matches; the chosen entry, or null */ });
```

Both are in `pick-bridge.html` (a tool without it can post `{ elabftw: 1, type: 'search-items', requestId, query, category?, limit? }` and listen for `items` / `items-error`).
`fields` are the entry's extra fields as plain name: value text.

Links: in `insert-text`, `[[item:ID|label]]` becomes a link to that entry and the entry is added to the experiment's linked resources, the same as the `#` mention in
the editor. A tool that defines `window.elabftwItemLinks = () => [{ id, title }]` gets an "Inventory: ..." line with those links inserted after every table or plate it sends.
`extras/transfection-inventory.html` does this for the Transfection Batch Calculator: its plasmid button (📦) searches the eLabFTW inventory instead of opening the Google Sheets
popup, fills the name, concentration (the first extra field with "conc" or "ng" in its name) and stock volume (first field with "vol"), and the plasmids of the conditions that have wells
are linked when the plate or table is inserted.

