# The soak test: what it checks and everything it has covered

The soak test (`tests/manual/spreadsheet-soak.js`, 2,179 lines) works the spreadsheet editor like a person does for a long
time, again and again, and looks for three things: **data lost**, **a layout or menu that breaks**, and **the editor getting
slower**. It is a script for the browser console; it is not run by `node --test`.

This file lists every check, every scenario and the history of what was added, so a new fault can be added in the right
place. Keep it current: when a change to the spreadsheet is made, add a scenario or a check to the script and a line here
(see "How to add to it", at the end).

Scope: the spreadsheet editor in an experiment (inline grid, popup, saved table). The Database features of this branch
(primers, orders, locking, the sequence editor) are not driven by the soak; what covers them is listed in section 9.

---

## 1. How to run it

Use a **scratch experiment** (a new empty one, in edit mode, logged in). The test adds and removes its own spreadsheets and
leaves what was on the page alone (the "date-then-header" scenario puts the page's own text back when it is done).

Keep the window fully visible and stay on the tab: a hidden tab stalls the run (see "INCONCLUSIVE" below). A full run takes about
25 to 30 minutes.

Chrome or Firefox, from the console (Firefox: type `allow pasting` and press Enter the first time):

```js
const report = await spreadsheetSoak({ seed: 1, sessions: 3 });
console.log(JSON.stringify(report, null, 2));
```

Firefox in one paste: `tests/manual/firefox-soak.js` (it contains the soak itself).

| Option | Meaning | Default |
|---|---|---|
| `seed` | start of the random choices (the same seed repeats the same run) | 1 |
| `sessions` | how many times the whole set of scenarios is repeated | 2 |
| `randomRounds` | steps in the `mixed` scenario | 30 |
| `scenarios` | names of the scenarios to run (a list) | all (the default list at the top of the script) |
| `settleMs` | wait after a step before reading | 900 |
| `quick` | shorter waits, at most 10 random rounds | off |
| `keepTables` | do not remove the scratch tables at the end | off |

Without waiting: `spreadsheetSoak({...})` then read `window.spreadsheetSoakProgress` (session, scenario, how many data losses and
failures so far) and `window.spreadsheetSoakLive` (the findings as they come) while it runs, and `window.spreadsheetSoakReport` when it
is done.

**After the run, reload the page** and run:

```js
const after = await spreadsheetSoakAfterReload();
```

It compares what was saved with the script's own record, then removes the scratch tables (only when everything agreed).
Only cell text that the script itself typed is ever held by it.

## 2. Reading the verdict

| Verdict | Meaning |
|---|---|
| `CLEAN` | no data lost, sizes and menus correct, nothing slowed down |
| `DATA LOSS FOUND` | a typed value is missing or different (the most important result) |
| `PROBLEMS FOUND (no data lost)` | a size, menu, scroll, anomaly or timing problem |
| `INCONCLUSIVE` | the page was hidden for more than 20% of the steps (screen asleep, window covered, tab in the background): the browser slows timers and redraws then, so size and speed checks mean little. Run it again with the window in front. |

The report also gives: `scrollJiggleEvents`, `editorSize` (checks, widest editor, most extra and most missing height, problems),
`menus` (how many checked, problems), `slowingDown` (the steps that got slower, per-step first/last third timings, heap growth, steps run
while hidden), `otherFailures`, `steps` (how many of each kind of step ran), `editorSyncEvents` (stale-overlay-write, sync-mismatch,
popup-write-mismatch, recovery-copy), and `samples` (one per step: time, memory, page size, leftover grids).

## 3. What is checked, and when

### 3.1 Data loss (most important)
- Every cell typed, or kept through an insert or delete of rows and columns, a popup Update, a copy and paste, a save, is
  compared with the script's own record, in the live grid **and** in the saved table, after every step (`verify`), and once more after
  the page is reloaded (`spreadsheetSoakAfterReload`).
- The record follows what rows and columns really did: it is changed only by what happened (read back from the table, waiting up to 5 s),
  then compared strictly.
- Empty trailing rows and columns are trimmed the same way as in the editor's diagnostics.
- A formula in the record matches its shown result; after a row or column change a formula's references may be rewritten (`=A1+1`
  becomes `=B1+1`), which is accepted, but a formula cell must never lose its formula and no other cell may change.
- A well plate is stored as a plate, not as a grid of text: after a reload it only has to come back.

### 3.2 Anomalies (cells and text)
- Cells are compared exactly (`exactCellCheck`): a stray space, a non-breaking space or a hidden character that was not typed is a fault.
- The text outside the spreadsheets must change only when the test changes it (`outsideSignature`); nothing may appear around a table on
  its own: an empty line, a spacer, a non-breaking space; spacers must not pile up; a table must not vanish.
- Consistency of the three copies (`consistency`): inline grid, popup and the stored HTML agree cell for cell.

### 3.3 Editor size and layout (`measure`, `layoutCheck`)
- After every step the editor's width and height are measured: the frame is not wider than the page and does not scroll sideways, grids
  stay inside it, the editor is not much taller than its content and does not cut it off (reported only when the frame's own document overflows).
- The editor must fit the table right after rows are added or removed.
- Nothing may cover or cut off the last row (the Add rows bar, a scroll bar).
- Rows added by the Add rows bar or the menu are as tall as the others (they were once 4 px shorter); row heights may differ by 3 px; the
  popup's Update must not save row heights it was not asked to.
- Every cell of the grid and of the stored table sits in the vertical middle (`verticalAlignCheck`).
- A well plate keeps its labels (1, 2, 3 across, A, B, C down) and its fixed size; no Add rows bar; Enter in the last row adds nothing (`plateCheck`).
- The "number of rows + Add rows" bar works (`addRowsBar`).
- The size and plate-label checks are skipped while the page is hidden (nothing is redrawn then) and the run says how much was hidden.

### 3.4 Right-click menus (`menuTour`, `menuCheck`, `closeMenu`)
- Right-click a cell, a row number and a column letter, at the top and at the bottom of the screen. The menu must be fully on screen, next to
  the pointer, on top of everything else, close again, and leave nothing behind.
- Menu items are pressed like a mouse (they act on mouse down and up; a bare `click()` does nothing).
- Insert and delete rows and columns go through the real menu (`structureOp`); several at once through click and shift-click (`multiDelete`).

### 3.5 Scrolling (`scrollCheck`)
- Scroll down and up in small steps. At every stop each grid must sit exactly on its table (no drift, 3 px allowed), the editor keeps its height,
  and tables keep their place in the text. The check waits for the editor to settle first and names the table that changes.

### 3.6 Slowing down (end of the run)
- Time of every kind of step, memory, page size and leftover grids are tracked across the sessions. For each step the median of the first third
  of its runs is compared with the last third; flagged when the last is more than 1.6 times the first and 60 ms slower (at least 9 runs).
- Memory: flagged when the heap grows by more than 50% and 40 MB.
- Menu elements left in the page may not be more than the number of grids plus 2.
- Steps that ran while the page was hidden are not counted.

## 4. The scenarios (27, each is a way of working)

Default order. The year is 2026; the date is when the scenario was added (from the history of the script).

| # | Name | Added | What it does | What it guards |
|---|---|---|---|---|
| 1 | `plate-day` | 15 Oct | inserts a 96-well plate; types 20 well values (fewer in quick); a popup edit and Update; menu tour; scroll check; save | data in a plate, the plate view skipping grid steps, popup Update, plate labels and size |
| 2 | `back-to-back` | 15 Oct | three spreadsheets inserted one after the other (4x4, 6x5, 8x3); three rounds of typing in each; menu tour of each; popup on the second | tables next to each other not leaking into one another, size of the editor with several grids |
| 3 | `spaced-out` | 15 Oct | four spreadsheets with text between them; typing top to bottom and back with page scrolls; row and column inserts and multi-deletes on each | tables keeping their place in the text, saved heights |
| 4 | `copy-paste` | 15 Oct | a table copied and pasted right after itself and further down; each copy edited alone | edits leaking between copies, the three-copy consistency |
| 5 | `wide-plate` | 15 Oct | a 384-well plate (wide): corners typed, menus, scroll | width of the editor, plate labels, a wide grid |
| 6 | `format-and-popup` | 15 Oct | click-and-type, formatting buttons (bold, italic, alignment) inline and in the popup, closing the popup four ways without saving | the look surviving the popup's Update and the stored table; closing the popup never deletes, empties or moves a table |
| 7 | `enter-last-row` | 15 Oct (updated 4 and 11 Nov) | Enter in the last row, typing then at once a row or column insert or delete, Enter followed by a popup | **data was lost here once**: values typed through the editor box exist only in the editor's own copy until a redraw. Enter never adds a row; a second Enter stays |
| 8 | `multi-delete` | 15 Oct | selects several rows or columns and deletes them at once, then a quick second delete before the table caught up | the grid, saved table and record agree after each delete; nothing comes back |
| 8b | `clear-then-add-rows` | 30 Nov | a cell is cleared with Ctrl+X, then with the Delete key, and rows are added with the Add rows bar (some added twice in a row), over and over, with new text typed in between | the cleared cell stays empty in the grid and the saved table (old text must not come back); every other cell keeps its text |
| 9 | `date-then-header` | 15 Oct | five situations on a clean page: (1) a date, then the next paragraph becomes Heading 2, (2) a date then the Insert title button and window, (3) text under a date made a heading, (4) a heading inserted straight after the date, (5) two dates with a header under each | reported by the owner: "an empty line is inserted" when a header is put under a date. The page's own text is put back at the end |
| 10 | `type-then-resize` | 24 Oct | header cells typed, the column width changed straight after (drag, or a double click for autofit), some rounds leave the editor of the last cell open | **reported data loss**: typed text replaced by older grid data |
| 11 | `enter-semantics` | 24 Oct (updated 4 Nov) | Enter commits and stays; a second Enter moves down; at the last row it stays | the Enter rules of the grid (since 27 October the first Enter already moves to the next cell) |
| 12 | `tab-then-type` | 24 Oct | after Tab or Shift+Enter, typing and Enter act on the cell the cursor is now on; typing on without touching the mouse | keyboard focus and the record of the selected cell after Enter, Tab and clicks on grey cells |
| 13 | `sink-text` | 24 Oct | text arriving in the grid's hidden input without key presses (input methods, dead keys, dictation): `µg/µL`, `Ratio:Primer`, `#oligos in panel`, `é à ü` | text that does not come from key events |
| 14 | `format-after-typing` | 24 Oct | a format button pressed while a cell is still being typed in; a different cell each round (Bold toggles) | the typed text kept when a format is applied |
| 15 | `filler-click` | 24 Oct | a click on a grey column beside the grid adds the columns up to it and typing there works | accepts a grid that already fills the width (no grey cell: not a fault); waits up to 4 s for the layout loop when the page is hidden |
| 16 | `autosave-in-grid` | 24 Oct | edits made inside a grid are saved without leaving it | autosave while typing |
| 17 | `popup-direct-typing` | 24 Oct | typing straight over cells in the popup: Enter stays (since 27 Oct moves down), a second Enter moves down, in the last row it stays; Update keeps everything | the popup's keyboard rules |
| 18 | `paste-external` | 24 Oct | a table pasted from another application: centred vertically whatever it came with, editable at once | a pasted table with the source's own tight style |
| 19 | `undo-redo` | 25 Oct | Ctrl+Z and Ctrl+Shift+Z on an inserted table and on a pasted one: 3 undos, 2 redos, a new edit after undoing (the rest of the redo list is gone), a redo with nothing to redo (changes nothing) | undo and redo of typed text |
| 20 | `undo-everything` | 11 Nov | every kind of change once in random order, then random ones: typing, bold, alignment, added rows, a dragged column width. A record is taken after each step; undo walks back through the records to the table as inserted, redo walks forward | undo and redo of every kind of change, not only text; a failure names its step sequence |
| 21 | `copy-table-format` | 25 Oct | the Copy table button and a selection copy through the copy event carry values and formatting | what the clipboard holds |
| 22 | `paste-range-format` | 12 Nov | a range copied in one grid and pasted in another brings its formatting (A1:B2 pasted at B2: the old bold cell C3 turns plain), one undo takes values and formatting back together, a copied formula moves its references with the paste (`=A3+1` from B3 becomes `=B4+1`) | the grid in the text pasted values only before; the clipboard is a plain object with getData and setData so it works in every browser |
| 23 | `default-border-apply` | 25 Oct | the table-wide default border (colour, style, width) and Apply appearance: every cell whose border is still the previous default follows, each time | it used to change only cells that had no border of their own |
| 24 | `colour-live` | 9 Nov | a colour picked in a swatch of the popup's format bar applies by itself after a short pause, no press of the button; only `input` is sent, as by a picker that is still open | the colour applying without the button |
| 25 | `drag-select` | 25 Oct | dragging over cells row by row: the selection follows, the fill handle lets go of the pointer meanwhile and comes back; the last cell is the far corner | selection by dragging |
| 26 | `formulas-and-structure` | 25 Oct | a 7x7 table with formulas (`=A1+1`, `=A1+B1`, `=SUM(A1:B1)`, `=A1*2`, `=A2*2`); 14 rounds of inserts, multi-deletes and typing | a formula cell never loses its formula; rewritten references accepted |
| 26c | `html-tool-insert-explicit` | 26 Nov | the driver tool offers a table three times: the text must not change while the offer waits in the bar, Dismiss writes nothing, Insert at cursor inserts a spreadsheet with the offered values | a tool writing into the text without a press of Insert at cursor; Dismiss or Insert doing the wrong thing |
| 26g | `transfection-prep-insert` | 26 Nov | the Transfection calculator's "Insert in eLabFTW" messages (two Prep Summary tables, header first, empty cells for spanned labels, caption with the 10% excess note) offered through the driver twice: each Insert at cursor makes one spreadsheet with the shown cells and a bold header; Undo removes them. Tool side + List view ＋/− plasmid buttons + input-box border contrast >= 3:1 in both themes: `node tests/manual/transfection-prep-insert-check.js` (static, no stack) | a table missing, cells lost or shifted, header not bold, text changed before Insert at cursor |
| 26c2 | `html-tool-protocol-tables` | 26 Nov | the driver tool offers a protocol (title, key/value table, step, table); after Insert at cursor the text holds real spreadsheets only (data stored), no plain table; Undo removes them | a tool inserting plain HTML tables, which the view page then draws differently from the grid |
| 26c3 | `html-tool-tables-have-gutter` | 26 Nov | the driver tool inserts a table and a protocol with a table; each tool table has the A/B/C and 1/2/3 gutter in the editor, in the view preview before the click, in the live grid after it, and in the print copy (gutter column kept); first row bold | a tool table in the notebook style (no gutter) |
| 26d | `html-tool-layout-restored` | 26 Nov | the driver tool is opened, maximised, restored and closed with the page at the top and scrolled; the editor's sticky toolbar and the page width are compared before and after | the toolbar left too low or at the old width after a tool is closed |
| 26e | `html-tool-bundled-disabled` | 26 Nov | a bundled tool is switched off, then on, then back: it is in the tools panel only while on, and its address is a download only while off | a tool that is off listed or run |
| 30a | `html-tool-update-bundled` | 30 Nov | in Administration, HTML tools, a tool named like a bundled one has the update button; pressing it keeps id, name and on/off and the served HTML becomes the shipped one (plasmid add button present); a tool with no bundled version is refused | an update that changes name or on/off, leaves the old HTML, or offers the button on other tools |
| 30b | `label-margins-both-modes` | 30 Nov | the Print a label preview draws all four margin lines inside the preview panel, also when a margin is negative (the line lies outside the label, down to -10 mm); it is drawn with the texts placed freely as well (not draggable there) | left and right margin lines missing or cut off at the label edge; the frame missing in free placement |
| 30d | `label-text-outside` | 30 Nov | in Print a label, text that lies outside the label (negative margin) is still drawn beyond the white part, not cut off | `labelFreeLayoutCheck()`: no clip-path in the preview |
| 30e | `label-text-extra` | 30 Nov | a label format has an Extra text width (mm) field: a long line wraps later with it, 0 is as before, a negative right margin of the same size wraps the same | `labelTextExtraCheck()` |
| 30f | `label-fisher-default` | 30 Nov | on a team with no label format, Print a label offers Fisher 33 x 15 mm with left margin 0.5, move right 3.0, extra text width 1.5 (web/label-config.json) | by hand (needs a team without formats) |
| 30g | `saved-badge-green` | 30 Nov | the Saved badge in an entry's toolbar is green when saved and grey while unsaved | `saveStateGreenCheck()` |
| 30h | `links-heading-closes` | 1 Dec | clicking Links hides the whole section (not only the i button), sub-groups keep their state, a second click restores it | `linksToggleCheck()` |
| 30c | `label-templates` | 30 Nov | in the Print a label window a template is saved as a look (format, text size, margins, formatting, free texts) or as columns (text lines only), chosen again after the window was changed, shared with the team, replaced by the same name, deleted | a template that does not bring back what was saved, a columns template changing the look, a colleague deleting or changing another's template |
| 26e2 | `html-tool-lab-calculator` | 26 Nov | the bundled Lab Calculator is switched off (its address is a download), then on (served inline with the tool CSP: connect-src none, sandbox); its HTML names no lab, loads no web font and still has the dilution calculator and the pick bridge | the calculator listed or run while off, served without the CSP, or carrying a lab name or an external font |
| 26f | `html-tool-switch` | 26 Nov | the sysadmin's switch of the HTML tools feature is turned off (the tools list and a tool's address answer 404) and on again (the tools and their enabled flags are as they were) | the switch doing nothing, or the feature half off |
| 26b | `html-tool-bridge-read` | 25 Nov | a 6x5 table with numbers, text and a formula in the editor; the HTML tools bridge (tool "Bridge check driver", installed by `html-tool-bridge-check.js`) is asked for `get-entry` after the fill and after each of three row/column inserts or deletes | the tool getting a different table than the editor holds, a formula given as `=...` instead of its result, the text not being the editor's, or the asking changing the editor; skipped when the driver tool is not installed |
| 27d | `static-sheet-look` | 26 Nov | a throw-away `#body_view` holds a saved table and a plate saved as a spreadsheet, as the editor stores them; the table is drawn like the grid that replaces it on the first click: 16 px text, line height 16 px, 8 px padding, 33 px letter row, 42 px gutter, saved column widths, light grey coordinate cells in normal weight; the plate is a table, not the compact-plate placeholder; a table wider than the page in the view page's frame keeps its saved width, the frame scrolls sideways and keeps 40 px for the grid's button bar | the view page's table before the first click looking different from the grid after it (also `static-vs-grid-check.js`, which measures the real swap) |
| 27 | `mixed` | 15 Oct (steps added 24 and 25 Oct) | three tables, then a random session (see below), 30 rounds | chaos: any order of steps |
| 27b | `convert-to-plate` | 25 Nov (rewritten 25 Nov: shape detection) | a 5x7 sheet has no Convert button; resized live to 3x4 and 4x6 it offers the 12- and 24-well plate; converting keeps values and a red fill, Undo conversion brings the sheet back, Update stores a well plate; then a 9x13 sheet with labels A-H and 1-12 is a 96-well plate (labels dropped), a wrong label hides the button again; every value (text, numbers, a formula) is compared before and after converting, after Undo conversion, in the saved wells and in the plate's own table (Table tab) | the button only on exact plate shapes and live; converting losing, moving or recolouring cells; labels kept as data; the stored table not being a plate. Also run alone by `convert-to-plate-check.js` (adds a reload and a print-to-PDF check) |
| 27c | `resize-through-popup` | 25 Nov | resizing through the popup's Rows and Columns boxes: inserts 20x30 and 50x20 sheets; on a sheet with data, a red fill and a 230 px column: typing + Apply (grow), spinner arrows + Apply, empty and fractional values, shrink, Undo, 500 is set to 400 silently (decided 26 Nov: no message), Update, save (reload checks the record); a well plate keeps its boxes locked. Also run alone by `spreadsheet-resize-check.js` | a sheet that cannot be enlarged or loses data, fills or widths when resized; a message about the 400 limit (it stays a silent clamp); plate boxes unlocked. Merged cells are not covered |
| 27d | `wheel-over-sheet` | 25 Nov | a 3x3 sheet in the editor: a synthetic wheel over it (down, up, sideways) is not cancelled, and neither the overlay nor an ancestor has overscroll-behavior contain/none. Also run with a real wheel by `sheet-wheel-edit-check.js` | the popup wheel lock treating the sheet in the text as a popup (the page stuck while the pointer is over a sheet) |
| 27d | `wheel-over-sheet` | 25 Nov | a 3x3 sheet in the editor: a synthetic wheel over it (down, up, sideways) is not cancelled, and neither the overlay nor an ancestor has overscroll-behavior contain/none. Also run with a real wheel by `sheet-wheel-edit-check.js` | the popup wheel lock treating the sheet in the text as a popup (the page stuck while the pointer is over a sheet) |
| 27e | `plate-popup-narrow` | 25 Nov | the plate popup at popup widths 1200, 800, 600 and 420 px for a 6-, 24-, 96- and 384-well plate: the whole plate is visible without sideways scrolling, wells are at least 10 px, the settings are under the plate at 700 px and below and beside it above, and dragging A1 to B3 selects exactly those 6 wells. Also run with real window widths by `plate-popup-narrow-check.js` | a plate that is cut off or scrolls sideways in a narrow window, wells too small to hit, settings squeezing the plate, a changed selection |
| 27f | `row-resize-selected` | 25 Nov | dragging a row border with rows 2-4 selected changes all three rows to the same height (as a column border changes every selected column), in the grid in the text and in the popup; a single selected row and the border of an unselected row change only that row; three Undos undo the three drags (the three-row drag in one step), three Redos bring them back; the stored table holds the three heights. Also run alone by `row-resize-selected-check.js` | a row border that changes one row of a selection; a multi-row drag needing several Undos; heights not saved; an unselected row changing with the selection. Real reload not covered (the stored table is read) |
| 27g | `fill-handle-values` | 25 Nov | dragging the fill square down from typed numbers (1, 2, 3), one typed number, typed text, numbers loaded with a pasted table, and one formula: the cells below get the values (the formula is calculated), one Undo takes the fill back. Also run alone by `fill-handle-check.js` | the inline fill square copying empty cells because typed text lives only in the editor box until the grid is told (the popup already did this) |
| 27h | `cell-editor-idle` | 25 Nov | a cell is typed into and left open: after 6 s of nothing the editor is still open and holds the text, then the window losing focus (blur on the box while it stays the active element, page reports no focus) must not close it, Enter saves it; a failure prints the focusout log (where the focus went, page focus). Also run alone with real mouse and key events (double click, one key every 400 ms, 15 s pause, with who-hid-it instrumentation) by `cell-editor-stays-open-check.js`; a report that the editor closes by itself a couple of seconds after a double click was NOT reproduced with real events; the soak run of other agents (several headless Chromes at once) lost it intermittently, and the cause found is the window losing focus (blur committed and closed the box), fixed 26 Nov | the cell editor closing during a pause (commit on a window blur, a visibility judgement, a focus steal, an overlay rebuild) |
| 27i | `goals-conclusion-view` | 25 Nov | an experiment with 4-paragraph Goals and Conclusion, pages loaded in iframes of the width to test: view mode at 1400 and 400 px (each text block fully shown, no max-height, no Show more), the edit page's boxes grow with their text, the list-card and preview layouts clamp with Show more / Show less; display_mode restored, experiment deleted. The real-window version is `goals-conclusion-view-check.js` | clipped or hidden Goals/Conclusion/Notes text; Show more not expanding or folding |
| 27j | `fx-text-intact` | 26 Nov | an experiment whose Goals / Notes / Conclusion lines start and end with r, i, g, h, t and contain a URL: the view page shows every line exactly as saved (the Twig `trim('right')` bug stripped those letters); the real-window version, including print, is `fx-text-intact-check.js` | letters missing at the start or end of a line, a URL starting `ps://` |
| 27k | `fx-clamp-whole-lines` | 26 Nov | a list card with a 6-paragraph Goals at 1400 and 500 px wide: no text row or blank gap is cut through by the bottom of the folded block, Show more still unfolds; real-window version `fx-clamp-whole-lines-check.js` | a half-clipped last line above Show more |
| 27l | `mindmap-long-title` | 26 Nov | the mind map's Add an experiment list with a 255-character title: the row stays inside the picker, no sideways scrolling of picker or page; real-window version `mindmap-long-title-check.js` | a 2000 px wide row, a horizontal scrollbar |
| 27n | `paste-source-look` | 26 Nov | a table pasted from Excel, Sheets or Word (rows of 20 px, padding 0, its own 11 pt font, one deliberate 20 pt cell, one bold cell): every cell has at least 8 px padding on all four sides, rows are not shorter than a new sheet's, the font is the sheet's own size (the 20 pt cell stays larger, bold stays). Also run alone by `paste-table-padding-check.js` (6 clipboard shapes: grid, saved table and view page) | source row heights and font sizes carried over to the pasted sheet, clipping the padding |
| 27o | `default-padding-floor` | 26 Nov | a stored account/team default cell padding of 0 (in `#spreadsheet-appearance-defaults`): a new sheet and a pasted sheet still get at least 8 px padding at top and left. Also run alone by `paste-table-padding-check.js` | text touching the cell edges in a pasted sheet when the saved default padding is tiny |

## 5. The mixed session

Each round picks a table and one kind of step by weight (higher weight = more often), then waits a random time (0 to 700 ms), measures and
verifies (settled every 6th round):

| Weight | Step | |
|---|---|---|
| 22 | `type` | a number or a formula (20% `=A1+1`) in a random cell |
| 12 | `type-direct-enter` | typing straight over a selected cell, finished with Enter |
| 6 | `type-direct-tab` | finished with Tab |
| 10 | `type-then-resize` | typing, then a column width change (editor sometimes left open) |
| 5 | `type-then-bold` | typing, then Bold while the editor is open |
| 5 | `enter-again` | a second Enter on a selected cell |
| 5 | `sink-text` | text without key presses |
| 3 | `filler` | a click on a grey column |
| 3 | `add-rows-bar` | add one or two rows |
| 4 | `scroll` | the scroll check |
| 4 | `popup-apply` | the popup, 1 or 2 edits, Update |
| 3 | `popup-cancel` | the popup, one edit, cancelled |
| 3 | `multi-delete` | several rows or columns at once |
| 5 | `rows-columns` | one row or column inserted or deleted through the menu |
| 3 | `menu` | the menu tour |
| 4 | `save` | the save |

Then a final settled verification and the three-copy consistency check.

## 6. Helpers of the script (what a step is made of)

`createTable` (an inserted table, or a 96 or 384 plate), `typeInto` and `editCell` (double click, type, Tab), `typeDirect` (the first key a real keydown,
the rest into the editor box, finished with Enter, Tab or left open), `selectCell`, `enterAgain`, `resizeColumn` (drag or double click),
`sinkTextInto`, `fillerAdd`, `pasteExternal`, `pasteCopy`, `undoKey`, `boldCell`, `structureOp`, `multiDelete`, `popupEdit`, `popupClosing`,
`openPopupFor`, `formatting`, `clickToType`, `rowHeightsUniform`, `addRowsBar`, `plateCheck`, `scrollCheck`, `menuTour`, `save`, `addText`,
`dumpSavedHeights` (a diagnostic: the row heights saved in each table, kept on `window` for a later read).

## 7. History: what was added and why

From the history of the script (newest first, grouped).

**November**
- 12 Nov: `paste-range-format`: pasting a range keeps its formatting, undoes in one step and shifts formulas.
- 11 Nov: `undo-everything` added; a failure names its step sequence and the editor is let settle; a cut-off editor is reported only when the
  frame's own document overflows; the scroll check watches the editor settle and names the table that changes; the after-reload check no longer
  reads a plate as a grid; plate and popup-Enter checks brought up to date; per-row heights reported in growth checks, with a saved-height dump;
  "Enter must never add a row, a second Enter in the last row stays".
- 26 Nov: `html-tool-protocol-tables` (a tool's protocol holds real spreadsheets only), `html-tool-insert-explicit`, `html-tool-layout-restored`, `html-tool-bundled-disabled`, `html-tool-lab-calculator` (HTML tools: explicit insert, layout after closing a tool, bundled tools off); checks `html-tool-protocol-check.js`, `html-tool-bundled-check.js`, `html-tool-layout-check.js`.
- 25 Nov: `html-tool-bridge-read` (the tables a tool gets from `get-entry` equal the editor's); `node tests/manual/html-tool-bridge-check.js [base-url]` runs the whole bridge check.
- 9 Nov: `colour-live`.
- 4 Nov: Enter while editing is expected to move to the next row, as since 27 October.
- 25 Nov: `convert-to-plate` (Convert to well plate in the spreadsheet popup); `node tests/manual/convert-to-plate-check.js [base-url]` runs it alone with a reload and a PDF check.
- 25 Nov: `resize-through-popup` (resizing through the popup's size boxes); `node tests/manual/spreadsheet-resize-check.js [base-url]` runs it alone.
- 25 Nov: `wheel-over-sheet` (the wheel over a sheet in the editor reaches the page); `node tests/manual/sheet-wheel-edit-check.js BASE EMAIL PASSWORD` runs it with real wheel events.
- 25 Nov: `wheel-over-sheet` (the wheel over a sheet in the editor reaches the page); `node tests/manual/sheet-wheel-edit-check.js BASE EMAIL PASSWORD` runs it with real wheel events.

**Late October**
- 25 Oct: `undo-redo`, `copy-table-format`, `drag-select`, `formulas-and-structure`, `default-border-apply` (border colour on neighbouring edges) and the chaotic
  `mixed` session.
- 24 Oct: `tab-then-type`, `sink-text`, `format-after-typing` (a different cell each round), `filler-click` (a real double click presses first, a full-width grid is
  accepted), `autosave-in-grid`, `popup-direct-typing`, `paste-external`, multi-delete reports what it saw.
- 17 Oct: the plate label and grid position checks are skipped while the page is hidden, and the run says when much of it was hidden.

**Mid October**
- 16 Oct: ask for a table's grid several times before giving up (a busy machine stopped whole scenarios with a null grid); the editor size check is skipped while hidden;
  short text before the popup so a wrapped row is not reported as a row-height problem; a formula in the record matches its shown result in multi-delete (it was reported as
  data loss); well plate headers and fixed size are checked and a grid that does not come up is reported, not fatal; the editor must fit the table right after rows are
  added or removed; the popup's Update must not save row heights it was not asked to.
- 15 Oct: the soak is added (data loss, editor size, menus, slowdown). Then in the same day: trim blank rows like the diagnostics; a real right-click sequence; a page width
  baseline; multi-row/column delete, three-copy consistency and scroll jiggle (the record updates only when an action really happened); formatting buttons inline and popup,
  popup closing four ways, click-and-type; settle before measuring, the record follows what rows and columns really did, 3 px tolerance for scroll drift; each scenario starts on a
  clean page; live findings exposed while running; the wait for the grid to redraw after menu actions and for the stored table size (up to 5 s); cancel a click-to-type with Escape;
  Enter in the last row and typing then an immediate row/column change (the lost-values case); menu items pressed like a mouse; the header-under-a-date scenario; what was on the
  page is left alone and only its own spreadsheets counted; formula results on screen ignored; Add rows bar and equal row heights; nothing may cover or cut off the last row; look for
  stray spaces, blank lines or text changing around the spreadsheets and spacers piling up; click-then-type waits for the editor and records how long it takes to open; a scenario of
  repeated multi-row/column deletes checking the saved table after each; work out what a multi-delete removed from the real grid cells (not a trimmed view); leave steps run while the page
  was hidden out of the timing comparison; bring the grid live before reading it after a multi-delete; row heights may differ by 3 px.

## 8. The scripts that go with it

| Script | What it does |
|---|---|
| `firefox-soak.js` | the soak in one paste for Firefox |
| `spreadsheet-sync-stress.js` | stress of the inline grid, popup and saved table synchronisation: `spreadsheetSyncStress({ seed, rounds })` |
| `spreadsheet-faults.js` | deliberate faults (checklist S7 to S11): each makes grid, popup and saved table disagree and checks that the editor notices, keeps a recovery copy of the replaced version, and ends in agreement |
| `spreadsheet-regression.js` | regression checks of earlier fixes (checklist section 7, R6 and on: main-text undo does not touch table edits, an autosave while typing does not...) |
| `spreadsheet-acceptance.js` | acceptance checks A1 to A9 (the inline grid and the popup agree, Enter and Update rules, the table is kept on Cancel, spacing around a table, formulas, undo and redo...) |
| `spreadsheet-perf.js`, `perf-compare.js` | speed with the sync checks on and off; speed with plain mouse and keyboard events so the same script runs on current and older code |
| `firefox-run.js`, `firefox-all.js` | faults, regression and acceptance in one paste for Firefox (A7 and A8 need real mouse clicks and are left out) |
| `jitter-film.js` | films every spreadsheet frame by frame when rows are added to the first one; "off0", "off1" are how far each grid sits from its real table |
| `trace-scroll-jumps.js` | finds what makes the page jump (`window.__scrollTrace.report()`) |
| `view-click-to-mount-check.js` | view pages (not a soak scenario: the soak runs in edit mode): scrolling through an entry with 10 sheets builds no grid, swaps nothing and keeps the page height; a real click on a cell builds only that sheet's grid with that cell selected, the text below does not move, the grid is hidden until fitted, copy gives the cell's text, the printed page still has all sheets' text |
| `extract-spreadsheets.js` | collects what is needed to look into a spreadsheet that misbehaves; `REDACT = true` replaces every letter and digit with "x" |
| `repeat-test.py`, `steps-test.py` | repeat a test; the steps (assigner/assignee) test |

Lists of what was tested and by whom: `TEST-LIST.md` (92 numbered tests with status), `CHECKLIST.md` (the living list), `SPREADSHEET-FULL-CHECK.md`
(the thorough run at the end, Firefox and Chrome), `FIREFOX.md` (how to run the scripts in Firefox), `TEST-ACCOUNTS.md` (the local test accounts).

## 9. What covers the Database features of this branch (not the soak)

The soak does not drive these. They are covered by the tests run with
`NODE_PATH=<work>/elabftw/node_modules node --test tests/*.test.cjs` (124 tests reported by the runner at the last run; the table counts the `test(...)` blocks, 120, the runner also counts a few nested ones) and by checks done by hand in the browser:

| File | Tests (written as `test(...)`) | Covers |
|---|---|---|
| `plasmid-search-files.test.cjs` | 42 | the find-by-parts search and plasmid checks, sequence files and the sequence editor, primers panel and its buttons, the Edit primer panel (menu entry, overhang field, locked primer unlock and update with its confirmation, matching bases in the cream box), locking, the order cards (one add button, refresh after adding, search term for names with "/"), the Details fields of the edit page (compact, the order of the sections, Description after Details) |
| `order-page-reader.test.cjs` | 15 | the reader of vendor pages: text of a product page, a screenshot or a PDF turned into columns (target, conjugated, catalog, clone, host...) |
| `primer-similar.test.cjs` | 3 | similar primers (same 3' end with another tail, or up to 3 bases that differ) |
| `spreadsheet-*.test.cjs` | 41 | cell clip, overlay removal debounce, paste hooks, performance, persistence, row layout, undo position, visibility |
| `folder-views.test.cjs`, `back-to-link.test.cjs`, `table-indentation-caret.test.cjs` | 19 | folder views, the back link, indenting a table with the caret in it |

Checks that run outside `node --test`:
- `genbank-primers-check.php` (primers written in a GenBank file) and `link-page-check.php` (the server-side page reader and its safety rules: only
  http and https, ports 80 and 443, no private, local or reserved address, 3 redirects, 6 s, 2 MB). On the host there is no PHP: run them with
  `docker run --rm -v "$PWD":/w:ro --entrypoint php84 elabftw/elabimg:inventory /w/tests/manual/<file>`.
- `ai-search-eval/` (the AI search of plasmids and features, with its README) and `backbone-eval/` (leave-one-out check of the backbone finder).
- Checked live in the browser on the local stack (port 8975), most recently: the order cards for order 12 and 15 (adding, the card refreshing, no duplicate button),
  the Edit primer panel with the unlock confirmation and the overhang field, similar primers in the panel and in the sheet dialog, matching bases and mismatches on the
  map, the compact Details fields at a narrow and a wide window, and the order of the sections on the edit page.
- The new-order form (by hand, orders page, local stack): every item line has a box. An item that is in the Database has a box ticked when it is linked to the order (unticking takes the link off, ticking puts it back, the words say "linked to this order" / "not linked to this order"); a new item has a box that is unticked until ticked (ticking adds the row and its editing under the item, "Add all" follows the boxes). Check with one known item in the title, and with three links (two known, one new).
- The Columns window of a new item (by hand, orders page): a text file, a pasted text, a png screenshot and a PDF dropped on it (or pasted, or chosen with "Choose a file…") fill the columns; a second drop adds to the first (what the file says wins over the link, a column typed by hand stays); a text dropped in a column stays text; Escape closes the window and ends the paste listener. Checked with a text file and a generated png (Isotype, Concentration read by the OCR).
- `zip-export-check.php` (the ZIP export of the Database streams its files: peak PHP memory has to stay under 64 MB however large the attachments are; run it in the web container, see its header).
- `backbone-cache-check.php` (the Backbone finder's cache survives a restart: the table `backbone_cache` of migration 152 gives the same answer when the temporary file is gone; run it in the web container, see its header).
- Database lineage (`lineage-roles-and-query`, soak scenario of `spreadsheet-soak.js`, API only, skipped where there is no Database; page-level version `lineage-check.js BASEURL EMAIL PASSWORD`, inventory stack): parents saved with a role and read back, a link without a role reads "derived", a loop and a self link refused, the descendants list with generations, the query (descendants, ancestors, role, text, module, leaves only, depth capped at 25), a deleted parent is a removed node; the page check also clicks the graph boxes, Add and Remove parent, the list, the Query strip, Copy as table and CSV. Without a stack: `lineage-graph-check.js` (node), `lineage-logic-check.php` and `lineage-query-check.php` (docker php:8.4-cli; the permission masking is checked there on stub data). Lineage of experiments and resources (`lineage-experiments-resources`, soak scenario, API only, skipped where `lineage.php` has no kinds; page check `lineage-entity-check.js BASEURL [ALICE-EMAIL ALICE-PASSWORD BOB-EMAIL BOB-PASSWORD]`, two users): parents added by hand show on both ends as plain "derived" links, a loop, a self link and a parent that is no entry of the kind are refused, a deleted parent is a removed node, 45 daughters keep the graph at 40 boxes; the page check adds a hidden private parent, locked and archived entries, 200 descendants (fast, list capped at 100), Add parent / Add daughter / Remove parent on the view and edit pages and the collapse remembered.
- Lineage for a selection (`lineage-bulk`, soak scenario, API only, skipped where there is no Database; page-level version `lineage-bulk-check.js BASEURL EMAIL PASSWORD`, inventory stack): a preview saves nothing, apply makes exactly the links the preview named, links not named stay, a loop made by two links of one batch is refused, undo puts the links back; the page part ticks rows of the Database list (filtered with q=BULKCHK), opens Lineage… in Actions on selected, previews, applies and undoes.
- Lineage from a sheet (`lineage-sheet`, soak scenario, API only, skipped where there is no Database; page-level version `lineage-sheet-check.js BASEURL EMAIL PASSWORD`, inventory stack): names become parent links between entries that exist; a preview saves nothing; titles match without regard to case and extra spaces, `#id` names an entry exactly, a name that matches nothing or two entries is said (not-found, ambiguous with the candidates) and never guessed, the other pairs of the sheet still go through; a loop and a link to itself are blocked; undo takes the links away; the page part pastes a table, assigns the columns, previews, applies and undoes.
- Database list, "All per page" (by hand, with a few thousand entries): switching to it must not freeze the page (about 0.25 s, it was 3+ s); 250 rows are drawn first and the next 250 are added whenever the list is scrolled near its end (a real mouse wheel; scroll events do not fire in a hidden browser pane); a filter, sort or page size change ends the older draw (back to 25 shows 25 rows).

Not covered by any scripted run yet: adding an order line to the Database from a link while the server has internet (checked with a stub only), the edit page re-locking
on leaving, PCR products with tails or a wrapped sequence, the wide-window primer alignment.

## 10. How to add to it

1. Write the scenario in `scenarios` in `spreadsheet-soak.js` (an `async 'name'()` method) and add the name to the default `scenarios` list near the top of `spreadsheetSoak`.
2. Use the helpers (section 6). Call `verify(label, settle)` after every step that changes data, `measure(label)` after every step that changes layout, `consistency(label, true)`
   after a popup or a save, and `save()` at the end. Count what happened with `note(name)`.
3. If the new behaviour has its own rule (a size, a menu), add the check to the helpers so every scenario gets it.
4. Add a line to the table in section 4, a line to the history in section 7, and run it: at least two sessions in Chrome and in Firefox, with the window in front.
5. A change to the spreadsheet code without a scenario or a check here is not finished.

---

## 11. Added on 18 November 2026: new scenarios, diagnostics, the last full runs, open items

Rule: every spreadsheet bug that is reported, and every fix, gets a scenario in the default list of the script and a line here.
B = both Firefox and Chromium; C = Chromium only (needs the real clipboard).

### 11.1 Scenarios added since section 4 was written

| Name | What it checks | Runs in |
|---|---|---|
| `paste-outside-widths` | a table from Excel, Sheets or Word keeps its column widths (`<col>` in pt, class of the style block, width attribute) | C |
| `paste-copy-widths`, `paste-copy-widths-rich` | a copy of one of our own sheets pasted through the paste handler keeps the column widths | C |
| `popup-wide-scroll` | a sheet wider than the popup: the scroller has overflow-x, scrollLeft can be set, the last column letter becomes visible, the toolbar stays | B |
| `popup-own-scrollbar` | the popup's own thin scroll bar (overlay mode): thumb smaller than the track, dragging scrolls, Home works | B |
| `find-in-grid` | Find and replace marks exactly one current match (uses a word nobody left in the page) | B |
| `cut-undo` | Ctrl+X removes from grid and saved table, one Ctrl+Z brings it back, redo cuts again | C |
| `padding-fit` | text keeps 8 px from the cell edges; a long value up to the 360 px cap is not clipped | B |
| `text-column-fits` | a sheet of 3 long texts made by typing, external HTML paste, plain tab-separated paste and the insert command: text is left-aligned, the column is fitted to the text (up to the 360 px cap; a column still at the default 100 px counts as unsized, typing into it widens it) | B (pastes by event) |
| `text-not-clipped` | text is never cut off at the edges of a cell: a 10-row sheet of long plasmid names (centred, bold rows, alternating fills, words wider than the column such as `HygR_T2A_EndoTagIGF_CD8TM`, one 76-character word without a break) with a saved column of 230 px, one of 140 px and one nobody sized; read in the live grid and in the preview at the full frame and at 700 and 430 px. Per cell `scrollWidth <= clientWidth` and `scrollHeight <= clientHeight` (also of the `.jss-cell-clip` wrapper); a saved width is kept; column A has the same width at every frame and in the preview as live | B |
| `paste-keeps-formatting` | a range copied inside a sheet (header with fill, bold, small grey text; fills, colours, right alignment; a bold italic total row with a top border) keeps its look when pasted into the same sheet and into a second sheet, with the clipboard HTML and with the text only (what the grid's Paste menu entry gives), and after a cut: font size, weight, style, colour, alignment, fill and borders of all 12 cells equal the source's (the target's own old fill/border/alignment are replaced); the stored table has the fill; one undo brings back the target's old look and values, redo applies the paste again | B (synthetic clipboard events; real Ctrl+C / Ctrl+V keys not pressed) |
| `cell-alignment-consistent` | the "Backbone" sheet (long plasmid names, 6 rows, a centred header) in a left column of 150, 200 (with set row heights) and 330 px and a centred and a right-aligned one of 165 px, read live, with the column selected, and in the preview: one alignment for all rows (as asked), one vertical alignment, left text starts at the same distance from the border in every row (one-line and wrapped alike), right text ends at the same distance, no text closer than the padding to the border, centred text vertically centred, preview alignment equals live, and selecting the column moves no text | B |
| `alignment-preserved` | a left, a centred and a right-aligned column with long unbreakable text (set row heights): after mounting, a click, typing in a centred and a right-aligned cell, undo, redo, a column resize, Add rows, a save, the popup (cancel and Update) and the preview, then menu inserts and deletes of rows and columns, the fill handle, Compact/Comfortable and a sheet with no alignment of its own (all left; sorting is off in these sheets), every cell still has its alignment (the rows made by Add rows are stored with their column's alignment: before 47790f857 they were saved left and showed left after the popup), live and in the stored table (before the wrap fix a centred or right-aligned cell with a word wider than its column came out left-aligned: `applyCellClipHeights` left-aligned just those cells to keep their start visible) | B |
| `toolbar-not-cut` | the toolbar above a 14-column sheet at the full frame and at 700, 430 and 300 px: every button inside the frame (wrapping onto a second row, never cut), no ancestor scrolled sideways, the toolbar does not move when the sheet is scrolled to its right end. (The "cut toolbar" and the cut hint of the user's screenshots 45 and 48 were crops of the screenshots: the frame's left edge was the crop's edge; nothing was cut in the app.) | B |
| `editor-toolbar-wraps` | the editor's own toolbar at the full frame, 800 and 500 px: no "..." (More) button, every button inside the frame (wrapping onto more rows), the "Day" split button with its icon and its whole label (no ellipsis). Page-level version with experiment, resource and template pages at 1500/1100/800/500 px: `toolbar-wrap-check.js` | B |
| `row-height-fits-text` | a saved row height is the user's ceiling and is never changed on load (a manual drag and the Auto-fit rows button store the same number, so they cannot be told apart); the Auto-fit rows button then fits wrapped text with long words broken inside the cell, and a column resize grows rows that would cut text | B |
| `editor-height-after-removal` | after a table made taller with Add rows is removed (the diagnostics' `removeTable`, and the table's own Delete button), the editor frame is no more than 120 px taller than its text within 4 s. Before 00bc367cd it stayed 412 px too tall (nothing resized the frame when a table went; plain paragraphs shrink it, tables did not), which was the "editor is N px taller than its content" line of `undo-everything` | B |
| `undo-typing-over-text` | typing over a cell with text, formatting it between the two typings, then undo, undo, undo and redo, redo, redo: each step restores exactly one change (the old text comes back, not an empty cell) | B |
| `filler-then-menu-race` | a grey filler press, then the menu's Insert a new row before after 0, 50, 150, 300, 450, 600, 800 and 1100 ms, 16 rounds (`raceRounds` sets more): the grid keeps the columns the press added and gains exactly one row, and the stored table catches up with the grid (same rows and columns) within 10 s. The intermittent "size changed by 1 rows and 2 columns, expected 1 and 0" / "saved table 11x12 instead of 11x14" lines of one soak run were the stored table (and the grey filler, redrawn every 400 ms) lagging behind the grid on a busy machine: the record read the stale size and took the late columns for the menu action's own change. No data was lost. Under 8 busy loops the old reading failed in 1 of 3 runs, the new one in 0 of 7; the stored table needed up to 1.7 s to catch up | B |
| `preview-equals-live` | the preview a reload would build (`elabftwSpreadsheetDiagnostics.buildPreview(uid)`, from the stored table) equals the live grid: column widths, row heights, alignment, data-area height; for sheets made by external HTML paste, plain-text paste, the insert command and typing | B |
| `no-stray-column-row` | pasted 3x1 and 3x2 sheets stay 3x1 / 3x2: no column of 1,2,3, no empty row nobody added | B |
| `toast-inside-viewport` | the app's own toasts and tooltips stay in the window with a margin and do not cover the column letters (the "Last sync was successful" box seen in a screenshot is the Polybox client of the computer, not this page) | B |
| `inline-scrollbar-thin` | the scroll bar of a wide inline sheet is thin, like the popup's | B |
| `viewport-equals-table-width` | frame width equals the table width when it fits; when it does not, a scroll bar reaches the real right edge of the last column; header row as high as data rows, rows alike, no clipped last-column text, no empty strip under the last row (narrow and 24-column tables). View-page frame: `syncFrameToRealColumns` in `buildReadOnlySpreadsheetHost` | B |
| `filler-then-popup` | after a filler press, an inserted column and typed text, the popup's Update or Cancel keep every real column | B |
| `filler-then-insert-column` | after a press on the grey filler, a column inserted (directly, and by the right-click menu with the record kept as the mixed session keeps it) or a menu item used is not taken off by the filler cleanup | B |

### 11.2 Diagnostics

| Name | What it gives |
|---|---|
| `window.__jssMenuDiag` | what the last right-click Insert / Delete did: the sheet it acted on, sizes before and after, whether it was skipped |
| `window.__popupScrollInfo` | the popup's scroller (overflow, scrollLeft, widths) for the popup scroll scenarios |
| `window.__noMinDimSync` | A/B switch of `syncMinDimensions()` (the fix of the insert/delete TypeError) |
| width-desync probe | the first time a live worksheet's first data row is wider or narrower than its header row / column list, with the operation and the ops before it |
| error-time dump | the live worksheets as they were when a page error was thrown |
| `window.__forceOverlayScrollbars` | shows the popup's own scroll bar in the popup scenarios |

### 11.3 How to run, more precisely

- The clipping check alone: `spreadsheetSoak({ seed: 1, sessions: 1, scenarios: ['text-not-clipped'] })` (about one minute, a scratch experiment in edit mode).

- One or a few scenarios: `spreadsheetSoak({ seed: 5, sessions: 1, scenarios: ['formulas-and-structure', 'popup-wide-scroll'] })`.
- A long run without `await`: read `window.spreadsheetSoakProgress` while it runs and `window.spreadsheetSoakReport` when it is done. In the Browser pane a hidden
  page runs timers slowly: poll in short loops (under about 40 s per call).
- Parallel runs: one scratch experiment per run, seeds 11, 22, 33 were used; headless Firefox through Marionette (`scratchpad/ffm.py`) or the Browser pane (Chromium).
- **Clipboard scenarios in Chromium only.**

### 11.4 Known test artefacts (not app bugs)

- Headless Firefox has no clipboard: the copy/paste scenarios report "paste made 0 spreadsheets" there.
- Fixed 24 Nov 2026 (no longer artefacts): "no menu appeared" (the scripted right-click now waits up to 2.5 s for the menu and does not click a target that sits under the sticky bar: counted as `menu-target-covered-skipped`); "cell X not found" and "typing T did not open the editor" in `mixed` (the record is longer than the grid after the app took empty grey filler off: the step is skipped, `skipped-cell-gone`, a missing cell inside the grid or with text in the record outside it still fails; the editor wait is 3 s and waits for a closing popup); "popup align center did not show on the cell" (the check clicked the default-alignment button of the collapsed Appearance panel); "rows are not all the same height after the popup Update" (a row whose text wraps is as high as its lines: wrapped rows are left out); `print-pdf-input-equals-live` (now sizes the columns first, then compares stored colWidths, colgroup, live grid and the print copy in fit mode); `spreadsheetSoakAfterReload` size-only lines (it compares cell text over the larger size and lists `sizeDiffersOnlyByEmptyCells` separately). folders-explorer-check S8/S10 follow the interface size.
- find-in-grid used to report 0 or 2 current matches because earlier runs left the same word in other tables; the word is unique now.
- "a spreadsheet sticks out of the editor sideways" in the editor-size check depends on the content of the scratch page.
- `paste-keeps-formatting` sends the copy, cut and paste events itself with a plain object as `clipboardData`, so it also runs in headless Firefox (unlike the scenarios that need the real clipboard). Run it alone: `spreadsheetSoak({ seed: 1, sessions: 1, scenarios: ['paste-keeps-formatting'] })`; in Chromium over the DevTools protocol with `scratchpad/cdp_soak.py <name> 1 <experiment> <port> paste-keeps-formatting`. It looks at the cells with another cell selected (the selected cell wears the selection border).
- `undo-everything`: the order of its steps comes from a seeded shuffle (Fisher-Yates) since 21 Nov: Array.sort with a random comparator takes a different number of comparisons in V8 and SpiderMonkey, so the same seed ran Chrome and Firefox through different steps (the 11 "did not restore" lines of one Chrome run could not be reproduced afterwards, with the same order forced, in Chrome or Firefox: seeds 1 and 2 in Chrome and the forced order in both browsers are clean). A failure line now names the cells each step touched (`cells: ...`), and `undoPlan: ["bold", "align right", ...]` forces an order. The "editor N px taller" line was a real, not browser-specific, bug (see `editor-height-after-removal`).
- `text-not-clipped` sets the frame by changing the width of the editor container (`editor.getContainer().style.width`) and firing `resize`; it is the soak's stand-in for a narrower window, a side panel or the view page, so it proves that the column widths do not depend on the frame, not the view page itself (that is `view_checks.py`). Before the fix (cells without `overflow-wrap`) it reported 18 findings on the three sheets, 6 per frame/preview combination; with it, none. It does not need the clipboard, so it runs in headless Firefox and in Chromium.

### 11.5 Results of the last full runs (headless Firefox, 3 parallel runs, seeds 11 / 22 / 33, about 17-18 minutes each; fresh scratch experiment each)

| | Build 31 (before the fix) | Build 36 | Build 46 | Build 55 | Build 57 (final, 19 Nov) |
|---|---|---|---|---|---|
| Page errors | 0 / 6 / 1 | 0 / 0 / 0 | 0 / 0 / 0 | 0 / 0 / 0 | **0 / 0 / 0** |
| Structure data loss (insert/delete, formulas) | seed 22 ~75 lines, seed 33 6 | 0 / 0 / 0 | 0 / 1 / 0 | 0 / 0 / 0 | **0 / 0 / 0** |
| mixed "size NxM instead of ..." | seed 11 | all 3 | 11, 33 (7 each) | 11: 4, 22: 0, 33: 6 | **0 / 0 / 0** |
| Editor size problems | - | - | 0 / 6 / 12 | 0 / 0 / 0 | **0 / 0 / 0** |
| Menu problems | 1 per run | 1 per run | 0 / 4 / 0 | 0 / 1 / 1 | **0 / 1 / 1** (scripted right-click) |
| Scroll jiggle events | 0 / 47 / 66 | 0 / 47 / 66 | 0 / 45 / 70 | 0 / 0 / 0 | **0 / 0 / 0** |
| Slowing down | none | none | none | none | **none** |
| Clipboard scenarios (headless Firefox only) | 8-9 per seed | 8-9 | 8-9 | 8-9 | 2 data-loss lines (copy-table-format) + 14-15 failures per seed, all "paste made 0 spreadsheets" or the clipboard copy |

Chromium (headless Google Chrome over the DevTools protocol, `scratchpad/cdp_soak.py`), in chunks on fresh scratch pages, final build: A (copy-paste, paste-external, paste-outside-widths, paste-copy-widths, paste-copy-widths-rich, copy-table-format, paste-range-format): CLEAN. C (text-column-fits, preview-equals-live, no-stray-column-row, toast-inside-viewport, inline-scrollbar-thin, popup-wide-scroll, popup-own-scrollbar, find-in-grid, drag-select, padding-fit): CLEAN. B (undo-redo, undo-everything, cut-undo, default-border-apply, colour-live), D (the first 13 scenarios), E (filler-*, autosave-in-grid, popup-direct-typing, formulas-and-structure, mixed seed 11): no data loss, no page errors, no menu problems except one scripted right-click; `type-in-cell` (1.3 to 2.7 s) and `save` (2.5 to 5.8 s) were flagged as slowing within one chunk (a chunk runs about 10 minutes on one page that gathers tables; not seen in the Firefox runs). mixed seed 22 alone in Chrome: CLEAN.

Two soak-record fixes made this table clean (no app change): the record now follows the app's rule for the grey filler columns (taken off by a press outside the table, see 11.6) and adopts a formula whose references moved with an inserted or deleted column (`=A1+1` shown as `=B1+1`); formulas-and-structure still checks references strictly.

### 11.6 Open items

1. **mixed: size shrink: closed.** Commit 208e1a4e8 fixed the real part (the filler cleanup deleting real columns after a right-click menu press or a column insert/delete). What remained on seeds 11 and 33 was the soak's own record: a press outside the table (Save, the page) takes the EMPTY grey filler columns off again by design (`dropEmptyColumnsFrom`: every column from the width before the press, when none of them holds text), while the record kept them. The new per-step column trail in each size finding showed it (`filler[m12 l12 s12] ... save[m12 l5 s5]`: model, live grid and stored table, 7 empty filler columns gone at the Save). The record now follows the same rule (`model.fillerBase`: set by the first filler press, cleared by a column insert or delete, applied when the saved table is back at that width with only empty columns beyond it). Scenarios: `filler-then-insert-column` (fails before 208e1a4e8) and `filler-then-popup` (a filler press, an inserted column and typed text, then the popup's Update or Cancel keep every real column; passes before and after, it guards the popup) cover the real part. The popup's own trimming of untyped grey columns (`buildResult`) only applies to grey columns pressed inside the popup and was not the cause.
2. **One-column drift** (seed 22, "col-before: ... -2 columns"): same cause as the first part of item 1 (cleanup at the moment of the insert); not seen on build 55.
3. **Filler then menu, intermittent (seed 11, closed 20 Nov):** root cause = the soak's record, not the app. The stored table lags the live grid by up to 1.7 s on a busy machine (a 500 ms debounce plus the busy page), and the grey filler is redrawn only every 400 ms, so a step that read a size at that moment saw the earlier change arrive inside the menu action. The record now waits for the stored table to equal the grid before it reads a size (`noStoredWait` turns that off to reproduce the old behaviour) and presses the grey filler once it shows the grid's width; scenario `filler-then-menu-race`.
3. **Cosmetic**: scroll jiggle was 0 on fresh pages in build 55 (45 and 70 events on older, crowded pages); the taller last row after "row-before" in Firefox was not seen.
4. Test hygiene: a scratch experiment accumulates tables; start every full run on a fresh one.

## 12. Added on 19 November 2026: view-page frame, print and PDF

Not part of the default soak list (they need the view page, the print path or the server); each has its own script.

| Check | Script | What it asserts |
|---|---|---|
| `viewport-equals-table-width` | `spreadsheet-soak.js` (default list) | see 11.1; also no strip above the header or under the last row (page table margin removed) |
| view-page frame | `scratchpad/view_checks.py <exp> <prefix>` (headless Chrome, widths 1400/700/420, print media) | per sheet: frame vs table width, wider/bar visible/last column reachable, header height = row height, one row height, bottom gap; screenshots and a print-to-PDF |
| `print-captions`, `print-table-header`, `print-entry-header` | `print-check.js` | the printed copy of an entry holds every table/picture caption, the header cells of plain tables and the title with its details line; `pdf-sheet-caption` (the sheet caption in the PDF) is in `pdf-check.php` |
| `print-matches-live`, `print-selected-sections` | `print-check.js` (`printCheck()` on a view page) | print rules in the stylesheet; the printed copy holds every sheet as a grid table (live columns/rows, coordinate cells, scaled to 680 px when wider), no editing parts; only ticked sections are printed and the copy says so |
| `pdf-matches-live`, `pdf-selected-sections` | `pdf-check.php` (`docker exec -i <web> php < tests/manual/pdf-check.php`) | `PdfBodyPrep`: grid lines, grey centred coordinate cells, fills/bold/alignment kept, trailing empty rows/columns dropped, width from the columns, no row split, two sheets, `sections=` keeps the chosen sections with the headings above them and nothing else |
| `print-pdf-input-equals-live` | `spreadsheet-soak.js`, run by name: `spreadsheetSoak({scenarios:['print-pdf-input-equals-live']})` (not in the default list; run live on both apps 24 Nov 2026, clean) | the stored table print and PDF are built from has the live grid's column widths, a `<thead>` (header repeats per page), one coordinate cell per row; `print-color-adjust: exact` is in the print rules |
| `print-whole-entry`, `pdf-whole-entry` | `print-check.js` (nothing ticked: whole text printed, panel Print/PDF present), `pdf-check.php` (no sections asked: every heading, text and sheet kept) | nothing selected = the whole entry |
| hidden columns, merged cells, fills, 4/12/30 columns, 200 rows | `pdf-check.php` | hidden column not printed; colspan and fill of a merged cell kept, no column cut; coloured cell keeps its colour, others white; smallest text at 30 columns 2.07 pt (base 9 pt), at 12 columns 5.07 pt |
| sheets modes (`landscape` / `fit` / `split`) | `pdf-check.php` (sample sheet: 7 long-text columns A-G, empty column H, empty rows 11-14 with a zebra tint), `pdf-render.php` (real mPDF pages: `SHEET=sample|c4|c30|long MODE=...`), `print-check.js` (rules, `data-sheets-mode`, beforeprint in each mode on the live sheets) | trailing empty rows/column not printed; mode 1 landscape page only when the portrait scale is below 70% (text 6.8 pt instead of 4.6 pt for the sample), back to portrait after; mode 2 = old behaviour (always portrait, scaled to the page width); mode 3 actual size, blocks `columns A-C`, `D-F`, `G` each with row numbers and header, none wider than the page, rows not split; 4 columns unchanged; 30 columns landscape then scaled to 1030 px |
| saved entries and browser print of wide sheets | `pdf-saved-path-check.py <base-url>` (entry saved through the API, exported with `sheets=`), `print-columns-check.py <base-url>` (14-column sheet below the fold, Chrome print-to-PDF in each mode, all column letters in the text), `tex2svg-skip-check.php` | widths come from the sheet's stored data (the purifier drops `<colgroup>`); landscape = exactly one landscape page (mPDF named page `sheetland`, because a plain `orientation="L"` is overridden by the template's `@page`); no node/MathJax run without math |
| wide-table prompt (`print-prompt-check.py <base-url> [screenshot-dir]`) | Chrome over DevTools on two scratch entries (14-column and 4-column sheet) | Print/PDF ask only when a table is wider than the page: title `Wide tables`, `This entry has 1 table wider than the page`, Fit preselected; Cancel prints nothing; OK prints once with that mode only; Remember skips the question; Change wide table setting brings it back; no wide table = no question; PDF opens with `sheets=<choice>`; API default (no `sheets=`) is fit, `sheets=landscape` still gives a landscape page |
| PDF end to end | `curl` with a login cookie: `/api/v2/experiments/<id>?format=pdf[&sections=3,4]`, `sips -s format png x.pdf` | a real PDF; page 1 compared by eye with the live grid (images in the report) |

Wide tables choice: `sheets=fit|landscape|split` on the PDF request, DEFAULT FIT. The user is asked before Print/PDF when the entry has a table wider than the page (`sheets-mode.ts`); `Remember my choice` is stored in localStorage (`elabftw-sheets-mode`, `elabftw-sheets-mode-remembered`); Ctrl+P uses the remembered choice or fit; the mode of one print is `document.body.dataset.sheetsMode` until it is done. Firefox has no named pages: landscape mode fits the portrait width there. Browser behaviour is covered by `print-columns-check.py`, `print-prompt-check.py` and `print-check.js` on a build.

Selection protocol: the Contents panel publishes `document.body.dataset.tocSections` (positions of the ticked headings, 1 based, document order); the PDF dialog and the PDF button of the selection bar send it as `sections=`; `PdfBodyPrep::selectSections` keeps those headings, their text and the headings that hold them. Plain HTML tables of the rich editor (not spreadsheets) print as normal tables and are not changed.

### 12.1 Other checks added on 19 November 2026 (not spreadsheet soak)

| Check | Script | Result (orders build 49) |
|---|---|---|
| `first-load-toast` | `first-load-toast-check.js` (`firstLoadToastCheck()` on a page just opened, nothing clicked) | no toast appears in the first 5 s: the folder-view lookup (a read sent as PATCH) lacked `notifOnSaved: 0`, so every page load showed "Saved" about 1.5 s after it opened |
| `reminder-chip-no-overlap` | `reminder-chip-check.js` (`reminderChipCheck()`, two steps: reload between) | 24 checks: chip is a 1.5rem amber pill in the top right under the navbar; opens, collapses on click outside / Esc / scroll / 8 s without the pointer inside (paused while inside); boxes vs navbar, admin tab bar, edit toolbar, notices, scroll buttons |
| `toc-select-bar-no-overlap` | `toc-select-bar-check.js` | 20 checks with 1 and 5 sections: Print, PDF, Copy and clear visible, not touching, no clipped text, nothing floating over the bar, Back pill clear of the Contents, Folders and Search panels |
| `sidebar-x-consistency` | `sidebar-x-consistency-check.js` | 29 checks: panel edge and width, scroll bar room, header x, Close and Refresh (right edge, size, height, row, icon, tooltip) identical in Folders, Search, To-do, Calendar and Contents (tolerance 1 px) |
| `print-whole-entry`, `pdf-whole-entry` | `print-check.js` | nothing ticked: Print and PDF in the panel header take the whole entry; Export menu has Print |
| `calendar-agenda-links` | `calendar-agenda-links-check.js` | Activity calendar side panel: task title is a link to `projectmanagement.php?task=ID` (plain click opens the popup here, ctrl-click left to the browser), step titles link to their entry at `#step_view_ID` |
| `calendar-lane-order` | `calendar-lane-order-check.js` (soak scenario: API + hidden calendar frame) | two to-dos starting together keep their left/right order (made first = left) when one is resized past the other's end, back, and after reloads; the other's width and lane unchanged when its own end moves |

Final Firefox soak on build 43 (seeds 11 / 22 / 33): page errors 0 / 0 / 0, editor size problems 0 / 0 / 0, structure data loss 0 / 0 / 0, menu problems 0 / 1 / 2 (scripted right-click), clipboard artefacts as before (2 data-loss lines of copy-table-format, 15-16 "paste made 0 spreadsheets" style failures). A first run on build 41 found a real regression of the new header height (preview 8 px taller than the grid: `preview-equals-live`, page height jumped while scrolling); fixed in build 43 (preview header follows the data rows) and its numbers are in this table. The full soak is to be repeated once on the merged branch.
- 26 Nov: `static-sheet-look` (the saved table of a view page drawn like the grid); `node tests/manual/static-vs-grid-check.js [base-url]` measures the swap with a real click.
- 26 Nov: `sheet-mounted-ahead` (a sheet half a screen to one screen below the viewport already has its overlay, and the teardown is two screens away); `node tests/manual/edit-scroll-tables-check.js [base-url]` scrolls an edit page with real wheel events and checks every sheet on screen is visible.
- 26 Nov: `search-scope` (Search side panel: Mine by default on every load, Everyone = the entries the user may read, optional person; the note and aria labels say which is on); `node tests/manual/search-scope-check.js [base-url]` (Alice and Bob, open and private entries) and the soak scenario of the same name.
- 28 Nov: label free placement ("Place the texts freely" in Print a label; not a soak scenario, nothing is printed). Without a stack: `label-layout-check.php` (ZPL ^FT / ^FO of each box at its mm position at 300 dpi, upright and turned by 180 degrees, offsets, mixed styles as ^GFA, empty fields left out; run in the web container: copy `web/label-markup.php`, `web/label-layout.php` and the check under /dev/shm keeping the folders, `php -d open_basedir= ...`, `LABEL_FONT_DIR=/elabftw/vendor/mpdf/mpdf/ttfonts`). In the page: `label-free-layout-check.js` (`labelFreeLayoutCheck()`, dry runs only): boxes from the lines, a drag moves x, preview outline = ZPL position, two texts on one line, Add / remove, off = the same ZPL as before.
- 29 Nov: scroll buttons beside an open HTML tool (the column on the right edge used to lie on top of the tool and hide its right-hand buttons). Page check: `html-tool-scroll-buttons-check.js` (`htmlToolScrollButtonsCheck()`: every button ends left of the tool's edge).
- 29 Nov: label text wrapping (a wrap width per text in "Place the texts freely": the words go onto several lines inside it; drag the orange handle on the right edge of a text in the preview). `label-layout-check.php` has the wrap checks (lines one line height apart, all words in order, outline width, turned by 180 degrees, styled spans keep their style on the next line); `label-free-layout-check.js` checks the handle, the width input and one vs several lines in the ZPL.
