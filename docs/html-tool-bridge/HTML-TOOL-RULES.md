# Rules for building (or adapting) an HTML tool that sends its data into eLabFTW

Give this file to whoever, or whatever AI, writes or edits an HTML tool. A tool that follows it works on its own in any browser and,
when opened inside eLabFTW (HTML tools side panel, toolbox icon), can put its results into the main text of the experiment being edited.

> Status: the HTML tools feature is on in this fork (`FeatureFlags::HTML_TOOLS = true`). These rules describe the bridge as it is
> built (`src/ts/html-tool-bridge.ts` for tool to text, `src/ts/html-tool-entry-bridge.ts` for reading the entry and saving a result back).

> Where tools show: only on the **edit page of an entry** (side-rail toolbox icon, tools panel and the editor's HTML tools button). Each user can bookmark tools (listed first) and hide tools from their own lists;
> the sysadmin's enable/disable is global. Tools never need to know about either.

## 1. How it works (what you can and cannot do)

- A tool is one self-contained `.html` file, or a `.zip` with an `index.html` (at most 25 MB packed, 75 MB unpacked, 500 files).
- eLabFTW runs it in a **sandboxed iframe**: no access to the page, the session, cookies or the logged-in user, and **no network**
  (`connect-src 'none'`). `fetch`, XHR, WebSocket, Google Sheets/Apps Script, CDNs and web fonts do not work. Put every script, style,
  font and image inside the file (inline or `data:` URIs, or files in the zip).
- The only way out (and in) is `window.parent.postMessage(message, '*')` and the answers that come back as messages. eLabFTW accepts a message only from the tool's own frame, rebuilds its content
  from plain values (it never runs anything the tool sends) and offers it to the user, who inserts it at the cursor of the entry being edited with **Insert at cursor** (a bar above the tool). A tool never writes into the text by itself, so send only on a click of the user.
- Nothing is inserted until the user presses Insert at cursor; if no entry is open in edit mode, the user is told so. The tool must not depend on a reply to an insert, and may send several results (the bar holds up to five).
- A tool can also **read the entry it was opened from and save a result back** (section 10): the page does it with the signed-in user's own rights, refuses locked entries and
  anything the user may not write, and answers only the tool that asked. A tool opened on its own (new window) or from a page that is not an entry gets `no-entry`.
- `localStorage` may be unavailable in the sandbox: wrap it in `try/catch` and keep the tool working without it.

## 2. Rules for every tool

1. **Work standalone.** All buttons and calculations must work when the file is opened on its own.
2. **Detect eLabFTW, do not assume it.** `const inElabftw = window.parent !== window;`. Show the "→ eLabFTW" buttons only when it is true.
3. **One button per result**, labelled with the destination, e.g. `Plate → eLabFTW`, `Master mix → eLabFTW`, `Protocol → eLabFTW`.
   Send what the user sees on screen, in the same order, with the same numbers (already rounded and in the same units).
4. **Send values, not markup.** Strings and numbers only. No HTML, no Markdown, no scripts. Anything else is escaped or dropped.
5. **Send once per click.** Never send automatically on load or on every keystroke.
6. **Put the meaning in the data.** Use real column names (`Gene`, `Volume (µL)`), not `Column 1`. Put the unit in the header, not in every cell.
7. **Keep numbers as numbers or plain strings** the user could paste into a spreadsheet (`12.5`, not `12.5 µL (approx.)`).
8. **Stay inside the limits** in section 4; split big results into several messages instead of one huge one.
9. **Do not remove or rename** the tool's existing features when adding the bridge; only add.
10. **No secrets, no personal data** in anything sent; it ends up in the lab notebook.

## 3. Messages

Every message is `{ elabftw: 1, type: '...', ... }`.

### `insert-table` → a spreadsheet with a header row
```js
window.parent.postMessage({
  elabftw: 1, type: 'insert-table',
  caption: 'Master mix',                       // optional
  columns: ['Reagent', 'Volume (µL)'],         // header row
  rows: [['SYBR Green', 10], ['Primer mix', 1], ['Water', 7]]   // strings or numbers
}, '*');
```

### `insert-plate` → a well plate (coloured wells, legend, optional plate table)
```js
window.parent.postMessage({
  elabftw: 1, type: 'insert-plate',
  plateSize: 96,                               // 6, 12, 24, 48, 96 or 384
  caption: 'qPCR plate 1',                     // optional
  groups: [{ name: 'Control', color: '#3b82f6' }, { name: 'Treated', color: '#ef4444' }],   // optional legend
  wells: {                                     // keys are well names: A1 .. H12 (rows A.., columns 1..)
    A1: { label: 'Ctrl 1', group: 'Control' },
    A2: { label: 'Trt 1',  group: 'Treated' },
    B1: { label: 'Own colour', color: '#10b981' }   // a well colour overrides its group colour
  },
  table: {                                     // optional: one row per used well
    columns: ['Sample', 'Gene'],
    rows: { A1: ['Ctrl 1', 'GAPDH'], A2: ['Trt 1', 'GAPDH'] }
  }
}, '*');
```
Colours must be hex (`#rgb`, `#rrggbb`, `#rrggbbaa`); anything else is ignored. One colour group per sample/condition/treatment is the convention.

### `insert-protocol` → a whole protocol as headings, a key/value table, numbered steps, tables and a well plate
Send a protocol as blocks instead of text drawn with `═`, `─` and spaces (those arrive as a flat monospace paragraph at best):
```js
window.parent.postMessage({ elabftw: 1, type: 'insert-protocol', sections: [
  { type: 'title', text: 'qPCR protocol · My run', meta: ['Date: 2026-11-25   Lab: My lab'] },
  { type: 'heading', text: 'Reaction setup' },
  { type: 'keyvalue', columns: ['Setting', 'Value'], rows: [['Instrument', 'QS3'], ['Reaction volume', '20 µL']] },
  { type: 'heading', text: 'Master mix preparation' },
  { type: 'step', number: 1, text: 'Prepare the base mix' },
  { type: 'table', columns: ['Component', 'Per rxn', 'Total'], rows: [['SYBR', '10 µL', '231 µL']] },
  { type: 'step', number: 2, text: 'Split it', lines: ['404 µL ÷ 2 = 202 µL per tube'] },
  { type: 'table', caption: 'Eppendorf A: GAPDH', columns: ['Item', 'Amount'], rows: [['Base', '250 µL'], ['= Total', '257 µL']] },
  { type: 'heading', text: 'Plate map' },
  { type: 'plate', plateSize: 96, wells: { A1: { label: 'A', group: 'GAPDH', color: '#3b82f6' } }, groups: [{ name: 'GAPDH', color: '#3b82f6' }] },
  { type: 'text', text: 'Key: A=GAPDH' },
] }, '*');
```
Blocks: `title`, `heading` (`level` 2 to 4), `text`, `keyvalue`, `step` (`number`, `text`, `lines?`), `table`, `plate` (the `insert-plate` fields); at most 200; the limits of `insert-table` and `insert-plate` apply. One step per
numbered item, a table after it for its component list; use `plate` for any plate map (never a grid of letters). If a tool can only produce text, `insert-text` still works: text in the banner/underlined-title/`Step N —` layout is tidied into the
same structure by the page, and anything else is inserted as plain text (the user can also paste it and choose Tidy pasted protocol).

### `insert-text` → paragraphs of plain text
```js
window.parent.postMessage({ elabftw: 1, type: 'insert-text',
  text: 'Step 1: denature 95 °C, 3 min.\n\nStep 2: 40 cycles of 95 °C 10 s, 60 °C 30 s.' }, '*');   // a blank line starts a new paragraph
```
Link an inventory entry (a resource) with `[[item:ID|label]]`: it becomes a link and the entry is added to the experiment's linked resources.
Use only IDs you got from a search (section 5); labels may not contain `]` or `|`.

## 4. Limits (anything above is cut or refused)

| What | Limit |
|---|---|
| One message | 1 MB (larger is ignored) |
| `insert-text` text | 100 000 characters |
| Table | 399 data rows, 100 columns, 2 000 characters per cell, 120 per column name |
| Caption | 120 characters |
| `insert-protocol` | 200 blocks; 399 rows and 100 columns per table; step number 1 to 999; text blocks 20 000 characters |
| Plate | sizes 6/12/24/48/96/384; well label 500 characters; group name 80; plate table 20 columns |
| Inventory links per text | 50 |

## 5. Optional: search the eLabFTW inventory from the tool

The tool has no login; the page around it searches with the signed-in user's own session (read-only, sees only what that user may read).
```js
window.parent.postMessage({ elabftw: 1, type: 'search-items', requestId: 'r1', query: 'pLKO', category: 'Plasmid', limit: 20 }, '*');
window.addEventListener('message', e => {
  if (e.source !== window.parent || !e.data || e.data.elabftw !== 1) return;
  // { type: 'items', requestId, items: [{ id, title, category, url, fields: { 'Concentration (ng/µL)': '380' } }] }
  // or { type: 'items-error', requestId, message }
});
```
Always check `e.source === window.parent` and ignore replies whose `requestId` you did not send. Give up after about 15 seconds.
A tool may define `window.elabftwItemLinks = () => [{ id, title }]` to have an "Inventory: ..." line with links added after each table or plate it sends.

## 6. Adapting an existing tool (no rewrite)

1. **Do not touch the tool's logic.** Read what each result block shows and decide which message type fits: a grid of numbers → `insert-table`;
   a plate/rack layout → `insert-plate`; a protocol or summary → `insert-text`.
2. **Quick way, any tool:** add the generic bridge from `pick-bridge.html` with `python3 add-bridge.py in.html out.html`. Inside eLabFTW it adds a bar:
   **Pick → eLabFTW** (click a table or result block to send it) and **Selection → eLabFTW** (send the selected text). Outside eLabFTW it does nothing.
3. **Better way, per tool:** after step 2 add one button per important result, calling `elabftwSend({ type: 'insert-table', ... })` (and `elabftwNote('Sent')`);
   see `extras/` for examples and `qpcr.html` for a full one (look for `eLabFTW BRIDGE`).
4. **Remove everything that needs the network** or replace it (see section 7); otherwise it fails silently in the sandbox.
5. Keep a copy of the original file; the adapted file must still pass the checklist below when opened on its own.

## 7. Things that do not work in the sandbox (and what to do instead)

| Tool feature | Replacement |
|---|---|
| Google Sheets / Apps Script sync, any `fetch` | Search the inventory (section 5) or keep the data in the file; export/import as a file the user selects |
| CDN scripts, fonts, icons | Inline them or put them in the zip |
| `window.open`, popups, downloads via links to other sites | Show the result on the page or send it to the entry |
| Reading the entry's text, tables or extra fields | `get-entry` (section 10) |
| Keeping a result with the entry | `save-result` with an extra field or a `.json`/`.csv`/`.png` file (section 10) |
| Saving settings between sessions | `localStorage` in `try/catch`, or nothing |

## 8. Checklist (tick every line before installing)

- [ ] Opens and works on its own in a browser, no console errors, no network calls.
- [ ] The eLabFTW buttons appear only inside eLabFTW (`window.parent !== window`).
- [ ] Each button sends one message of type `insert-table`, `insert-plate` or `insert-text` with plain values only.
- [ ] Column names, units, captions and well/group names are meaningful; numbers match what the screen shows.
- [ ] Nothing is sent on load; nothing exceeds the limits in section 4.
- [ ] Plate wells use names `A1`..; sizes 6/12/24/48/96/384; colours are `#hex`.
- [ ] Inventory IDs in `[[item:ID|label]]` came from a search.
- [ ] A tool that reads or saves: it works when the answer is `no-entry`, `locked`, `forbidden` or `timeout` (shows the message, loses nothing), and it saves only on a click.
- [ ] Tested inside eLabFTW: with an entry open in edit mode the result appears at the cursor and one Ctrl+Z removes it; with no entry open the user gets a message and nothing breaks.

## 9. Install

Administration → HTML tools (sysadmin) → upload the `.html` or `.zip`. Open it from the toolbox icon in the side rail.

## 10. Reading the entry and saving a result back

Every request is `{ elabftw: 1, type, requestId, ... }` and is answered with `{ elabftw: 1, type: 'result', request, requestId, ok, data | error: { code, message } }`.
Check `e.source === window.parent` and the `requestId` of every answer; give up after about 20 seconds. Copy the `eLabFTW BRIDGE (entry)` block of `entry-example.html`, which does this and gives
`elabftw.context()`, `getEntry()`, `listAttachments()`, `readAttachment()` and `saveResult()`.

| Request | What you send | What you get |
|---|---|---|
| `get-context` | nothing | `{ entry: { type, id, mode, locked, canWrite } }` or `{ entry: null }` |
| `get-entry` | `include?: ['body', 'tables', 'extra_fields', 'metadata', 'tags']` | `title`, `body_text` (the editor's text with unsaved changes on the edit page), `tables: [{ caption, kind, rows }]`, `extra_fields: { name: { type, value, options? } }`, `metadata`, `tags`, `locked`, `canWrite` |
| `list-attachments` | nothing | `attachments: [{ id, name, size, created_at }]` (newest version of each name) |
| `read-attachment` | `name` or `id`, `as?: 'text' \| 'base64'` | `text` (text-like files) or `base64` |
| `save-result` | `extra_fields?: { 'Field name': value }`, `attachment?: { name, text \| base64 }`, `comment?` | what was written |

Rules for tools that save:

1. **Save only on a click** ("Save result to entry"), never on load or on a timer; say what was saved from the answer.
2. **`extra_fields` can only set the value of a field the entry already has** (the template defines it). Use the exact field name. Numbers for number fields, one of the options for select/radio fields, `true`/`false` for checkboxes. A read-only field is refused. All fields are checked before any is written.
3. **Attachments**: a plain file name ending in `.json` (valid JSON), `.csv`, `.tsv`, `.txt` (send `text`) or `.png` (send `base64`), up to 5 MB. Saving the same name again makes the next version; the old one stays in the entry's history. Use a stable name (`qpcr-result.json`), not a new name per click.
4. **Handle the refusals**: `no-entry` (not opened from an entry), `locked`, `forbidden` (the user may not write; the tool may still read), `no-such-field`, `read-only`, `bad-value`, `bad-name`, `bad-request`, `too-large`, `not-found`, `busy`, `failed`. Show `error.message`; keep the tool's own result on screen so nothing is lost.
5. **Do not assume more than the entry in front of the user.** There is no way to name another entry, user or URL; do not try. At most 4 requests at once.
6. **Put the data in one place**: a small value the entry should show or search (a count, a concentration, a verdict) goes to an extra field; the full result goes to one JSON/CSV/PNG file.
7. Tables come back as the text the cells show (formulas as results); parse numbers yourself (`Number('12.5')`) and never rely on a table having a header row.

Limits: request message 8 MB; `body_text` 200 000 characters; at most 30 tables (400 rows, 100 columns, 2 000 characters per cell); at most 50 fields written at once, 5 000 characters per value; attachment name 120 characters.
