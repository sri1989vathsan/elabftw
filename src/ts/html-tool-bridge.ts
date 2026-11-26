/**
 * What an HTML tool can send to the main text of the experiment being edited.
 *
 * The tools run in a sandboxed iframe (HtmlToolsPanel, no allow-same-origin), so they cannot touch the page or the
 * session; the only way out is window.parent.postMessage. A message is taken only when it comes from that iframe's
 * window and has the shape below; whatever it carries is rebuilt here (plain strings, colours checked) and inserted
 * through the editor's own spreadsheet command, so a tool can offer content but not run anything on the page, and nothing is written into the text until the user presses Insert at cursor.
 *
 * Messages ({ elabftw: 1, type, ... }):
 *  - insert-plate   a well plate: { plateSize, caption?, wells: { A1: { label?, group? }, ... },
 *                   groups?: [{ name, color }], table?: { columns: string[], rows: { A1: string[] } } }
 *  - insert-table   a data table: { caption?, columns: string[], rows: string[][] }
 *  - insert-text    paragraphs of plain text: { text: string }. [[item:ID|label]] in the text becomes a link to that inventory
 *                   entry (database.php?mode=view&id=ID) and the entry is added to the experiment's linked resources.
 *  - insert-protocol  a protocol as structure: { sections: [{ type: 'title' | 'heading' | 'text' | 'keyvalue' | 'step' | 'table' | 'plate', ... }] },
 *                   see protocol-text.ts; inserted as a title, headings, numbered steps, tables and a well plate
 *  - search-items   asks for inventory entries: { requestId, query, category?, limit? }; the answer, posted back to the
 *                   tool, is { elabftw: 1, type: 'items', requestId, items: [{ id, title, category, url, fields }] }
 *                   or { type: 'items-error', requestId, message }. The page searches with the user's own session, so a
 *                   tool sees only what that user may read, and nothing is ever written by a search.
 *  - get-context, get-entry, list-attachments, read-attachment, save-result: the other way, from the entry to the tool and back;
 *                   see html-tool-entry-bridge.ts
 * @author eLabFTW contributors
 * @license AGPL-3.0
 */
import { Notification } from './Notifications.class';
import type { SpreadsheetData } from './inline-spreadsheet';
import { ApiC } from './api';
import { entity } from './getEntity';
import { ENTRY_REQUEST_TYPES, MAX_ENTRY_MESSAGE_CHARS, handleEntryRequest } from './html-tool-entry-bridge';
import { insertProtocol } from './html-tool-protocol';
import { protocolFromText, sanitizeBlocks } from './protocol-text';
import { escapeExtendedQuery, escapeHTML, reloadElements } from './misc';

const MAX_MESSAGE_CHARS = 1_000_000;
const MAX_TEXT_CHARS = 100_000;
const COLOR = /^#[0-9a-f]{3,8}$/i;
const ITEM_TOKEN = /\[\[item:(\d{1,9})\|([^\]]{1,200})\]\]/g;
const MAX_ITEM_LINKS = 50;

type Raw = Record<string, unknown>;

const isRecord = (value: unknown): value is Raw => typeof value === 'object' && value !== null && !Array.isArray(value);
const text = (value: unknown, max = 500): string => (typeof value === 'string' ? value : String(value ?? '')).slice(0, max);
const wellName = (row: number, col: number): string => `${String.fromCharCode(65 + row)}${col + 1}`;

/** A well plate from a message; null when the message is not usable. */
// The data builders live in the spreadsheet engine, which is loaded only where there is a sheet or an editor: the caller passes it in
type SpreadsheetEngine = typeof import('./inline-spreadsheet');

export function plateFromMessage(message: Raw, { createWellPlateSpreadsheetData, WELL_PLATE_PRESETS, colLabel }: SpreadsheetEngine): SpreadsheetData | null {
  const size = Number(message.plateSize);
  if (!WELL_PLATE_PRESETS.some(preset => preset.wells === size) || !isRecord(message.wells)) return null;
  const plate = createWellPlateSpreadsheetData(size);
  const wells = message.wells;
  const groupColors = new Map<string, string>();
  (Array.isArray(message.groups) ? message.groups : []).forEach(group => {
    if (isRecord(group) && typeof group.name === 'string' && COLOR.test(String(group.color))) {
      groupColors.set(group.name.slice(0, 80), String(group.color));
    }
  });
  const cellStyles: Record<string, string> = {};
  const usedGroups = new Map<string, string>();
  const tableRows: Record<string, string[]> = {};
  const columns = isRecord(message.table) && Array.isArray(message.table.columns)
    ? message.table.columns.map(column => text(column, 60)).slice(0, 20)
    : [];
  for (let row = 0; row < plate.rows; row++) {
    for (let col = 0; col < plate.cols; col++) {
      const name = wellName(row, col);
      const well = wells[name];
      if (!isRecord(well)) continue;
      plate.data[row][col] = text(well.label);
      const group = typeof well.group === 'string' ? well.group.slice(0, 80) : '';
      const color = COLOR.test(String(well.color)) ? String(well.color) : groupColors.get(group);
      if (color) {
        // a cell style is keyed by the sheet's own address, column letter then row number (so well B1, row B column 1, is cell A2)
        cellStyles[`${colLabel(col)}${row + 1}`] = `background-color:${color}`;
        if (group) usedGroups.set(group, color);
      }
      const tableRow = isRecord(message.table) && isRecord(message.table.rows) ? message.table.rows[name] : undefined;
      if (Array.isArray(tableRow)) tableRows[name] = tableRow.map(value => text(value)).slice(0, columns.length);
    }
  }
  const data: SpreadsheetData = {
    ...plate,
    displayData: undefined,
    caption: typeof message.caption === 'string' && message.caption !== '' ? message.caption.slice(0, 120) : plate.caption,
    cellStyles: Object.keys(cellStyles).length > 0 ? cellStyles : undefined,
    plateGroups: [...usedGroups].map(([name, color]) => ({ name, color })),
  };
  if (columns.length > 0) data.plateTable = { columns, rows: tableRows };
  return data;
}

/** A data table from a message; null when the message is not usable. */
export function tableFromMessage(message: Raw, { emptySpreadsheetData, colLabel }: SpreadsheetEngine): SpreadsheetData | null {
  if (!Array.isArray(message.columns) || !Array.isArray(message.rows)) return null;
  const columns = message.columns.map(column => text(column, 120)).slice(0, 100);
  const rows = message.rows.slice(0, 399).map(row => (Array.isArray(row) ? row.map(cell => text(cell, 2000)).slice(0, 100) : []));
  const width = Math.max(columns.length, ...rows.map(row => row.length), 1);
  // header: true (used by insert-protocol) formats the first row as a header (bold on a light band) and sizes the columns to what they hold;
  // the sheet is always the normal grid (letters across the top, numbers down the side), never the notebook style
  const header = message.header === true || columns.some(column => column !== '');
  const sheet = emptySpreadsheetData(width, rows.length + 1, 'standard', typeof message.caption === 'string' ? message.caption.slice(0, 120) : '');
  sheet.data[0] = Array.from({ length: width }, (_, col) => columns[col] ?? '');
  rows.forEach((row, index) => {
    sheet.data[index + 1] = Array.from({ length: width }, (_, col) => row[col] ?? '');
  });
  if (header) {
    // the header row is bold on a light band as plain cell formatting, in the editor and in the view
    sheet.cellStyles = Object.fromEntries(Array.from({ length: width }, (_, col) => [`${colLabel(col)}1`, 'font-weight:700;background-color:#e9ecef;color:#212529']));
    sheet.colWidths = Object.fromEntries(Array.from({ length: width }, (_, col) => {
      const longest = Math.max(...sheet.data.map(row => String(row[col] ?? '').length));
      return [String(col), Math.min(Math.max(Math.round(longest * 7.5 + 30), 70), 320)];
    }));
  }
  return sheet;
}

/** The inventory entries a tool put in the text also become linked resources of the entry being edited. */
async function linkItemsOfEntry(ids: number[]): Promise<void> {
  if (ids.length === 0 || !entity.id) return;
  await Promise.allSettled(ids.map(id => ApiC.post(`${entity.type}/${entity.id}/items_links/${id}`)));
  reloadElements(['linksDiv']);
}

interface FoundItem {
  id: number;
  title: string;
  category: string;
  url: string;
  fields: Record<string, string>;
}

/** Extra fields of an entry as plain name: value text (what a tool shows, e.g. a concentration). */
function extraFields(metadata: unknown): Record<string, string> {
  const fields: Record<string, string> = {};
  try {
    const parsed: unknown = typeof metadata === 'string' ? JSON.parse(metadata) : metadata;
    const extra = isRecord(parsed) && isRecord(parsed.extra_fields) ? parsed.extra_fields : {};
    Object.entries(extra).slice(0, 30).forEach(([name, field]) => {
      if (isRecord(field)) fields[text(name, 80)] = text(Array.isArray(field.value) ? field.value.join(', ') : field.value, 300);
    });
  } catch {
    // no usable metadata
  }
  return fields;
}

async function searchItems(message: Raw): Promise<FoundItem[]> {
  const query = escapeExtendedQuery(text(message.query, 100).trim());
  const category = text(message.category, 100).trim().toLocaleLowerCase();
  const limit = Math.min(Math.max(Number(message.limit) || 20, 1), 50);
  const rows = await ApiC.getJson<Raw[]>(`items?limit=${category ? 100 : limit}&scope=3&fastq=${encodeURIComponent(query)}`);
  const found = rows
    .filter(row => category === '' || text(row.category_title, 100).toLocaleLowerCase() === category)
    .slice(0, limit);
  // the list leaves out the extra fields (concentration, volume, ...), so each match is read on its own
  return Promise.all(found.map(async row => {
    const id = Number(row.id);
    const fields = await ApiC.getJson<Raw>(`items/${id}`).then(one => extraFields(one.metadata)).catch(() => ({}));
    return { id, title: text(row.title, 200), category: text(row.category_title, 100), url: `database.php?mode=view&id=${id}`, fields };
  }));
}

type ProtocolEditor = Parameters<typeof insertProtocol>[0];

async function insertBlocks(editor: ProtocolEditor, blocks: NonNullable<ReturnType<typeof sanitizeBlocks>>): Promise<void> {
  const engine = await import(/* webpackChunkName: 'inline-spreadsheet' */ './inline-spreadsheet');
  insertProtocol(editor, blocks, { table: raw => tableFromMessage(raw, engine), plate: raw => plateFromMessage(raw, engine) });
}

/** Inserts the text as structure when it clearly is a protocol (see protocol-text.ts); false, and nothing done, when it is not sure. */
export async function tidyIntoEditor(editor: ProtocolEditor, body: string): Promise<boolean> {
  const blocks = protocolFromText(body);
  if (!blocks) return false;
  await insertBlocks(editor, blocks);
  return true;
}

async function insertIntoEditor(message: Raw): Promise<string | null> {
  const editor = (window as unknown as { tinymce?: { activeEditor?: { mode?: { isReadOnly?: () => boolean }; execCommand: (name: string, ui: boolean, value?: unknown) => void; focus: () => void; undoManager: { transact: (fn: () => void) => void } } } }).tinymce?.activeEditor;
  if (!editor || editor.mode?.isReadOnly?.()) return 'Open the entry in edit mode to insert from a tool.';
  switch (message.type) {
  case 'insert-plate': {
    const plate = plateFromMessage(message, await import(/* webpackChunkName: 'inline-spreadsheet' */ './inline-spreadsheet'));
    if (!plate) return 'The tool sent a plate that cannot be inserted.';
    editor.undoManager.transact(() => editor.execCommand('elabftwInsertSpreadsheetData', false, plate));
    return null;
  }
  case 'insert-table': {
    const sheet = tableFromMessage(message, await import(/* webpackChunkName: 'inline-spreadsheet' */ './inline-spreadsheet'));
    if (!sheet) return 'The tool sent a table that cannot be inserted.';
    editor.undoManager.transact(() => editor.execCommand('elabftwInsertSpreadsheetData', false, sheet));
    return null;
  }
  case 'insert-protocol': {
    const blocks = sanitizeBlocks(message.sections);
    if (!blocks) return 'The tool sent a protocol that cannot be inserted.';
    await insertBlocks(editor, blocks);
    return null;
  }
  case 'insert-text': {
    const body = text(message.text, MAX_TEXT_CHARS).trim();
    if (body === '') return 'The tool sent no text.';
    // text that is clearly a protocol (banner, titled sections, steps, columns, a plate map) becomes structure; anything less sure stays text
    if (await tidyIntoEditor(editor, body)) return null;
    // only the [[item:ID|label]] form becomes a link; everything else is escaped text
    const html = body.split(/\n{2,}/).map(paragraph => (
      `<p>${escapeHTML(paragraph).replace(ITEM_TOKEN, (_all, id: string, label: string) => `<a href="database.php?mode=view&id=${id}">${label}</a>`).replaceAll('\n', '<br>')}</p>`
    )).join('');
    editor.focus();
    editor.undoManager.transact(() => editor.execCommand('mceInsertContent', false, html));
    void linkItemsOfEntry([...new Set([...body.matchAll(ITEM_TOKEN)].map(match => Number(match[1])))].slice(0, MAX_ITEM_LINKS));
    return null;
  }
  default:
    return 'The tool sent something eLabFTW does not know.';
  }
}

const MAX_PENDING = 5;

/** A few words for what a tool wants to insert, as shown on the Insert button's bar. */
function describeInsertion(message: Raw): string {
  switch (message.type) {
  case 'insert-plate': return `a ${text(message.plateSize, 4)}-well plate${typeof message.caption === 'string' && message.caption !== '' ? ` “${message.caption.slice(0, 40)}”` : ''}`;
  case 'insert-table': return `a table${typeof message.caption === 'string' && message.caption !== '' ? ` “${message.caption.slice(0, 40)}”` : ''} (${Array.isArray(message.rows) ? message.rows.length : 0} rows)`;
  case 'insert-protocol': return `a protocol (${Array.isArray(message.sections) ? message.sections.length : 0} parts)`;
  case 'insert-text': return `text “${text(message.text, 40).replace(/\s+/g, ' ').trim()}${text(message.text, 41).length > 40 ? '…' : ''}”`;
  default: return 'something eLabFTW does not know';
  }
}

/** The bar above the tool that holds what the tool wants to insert; the user's press of Insert at cursor is what writes. */
function insertBar(): HTMLElement | null {
  let bar = document.getElementById('htmlToolInsertBar');
  if (bar) return bar;
  const header = document.querySelector('#htmlToolWorkspace .html-tool-workspace-header');
  if (!header) return null;
  bar = document.createElement('div');
  bar.id = 'htmlToolInsertBar';
  bar.className = 'html-tool-insert-bar';
  bar.setAttribute('role', 'status');
  bar.hidden = true;
  header.after(bar);
  return bar;
}

function queueInsertion(message: Raw, frameWindow: Window, getFrameWindow: () => Window | null | undefined): void {
  const bar = insertBar();
  if (!bar) return;
  while (bar.children.length >= MAX_PENDING) bar.firstElementChild?.remove();
  const item = document.createElement('div');
  item.className = 'html-tool-insert-item';
  item.dataset.insertType = String(message.type);
  const label = document.createElement('span');
  label.className = 'html-tool-insert-label';
  label.textContent = `The tool has ${describeInsertion(message)} ready`;
  const insert = document.createElement('button');
  insert.type = 'button';
  insert.className = 'btn btn-sm html-tool-insert-button';
  insert.dataset.action = 'insert';
  insert.innerHTML = '<i class="fas fa-arrow-right-to-bracket fa-fw mr-1" aria-hidden="true"></i>Insert at cursor';
  const dismiss = document.createElement('button');
  dismiss.type = 'button';
  dismiss.className = 'btn btn-sm html-tool-insert-dismiss';
  dismiss.dataset.action = 'dismiss';
  dismiss.textContent = 'Dismiss';
  const finish = (): void => {
    item.remove();
    bar.hidden = bar.children.length === 0;
  };
  dismiss.addEventListener('click', finish);
  insert.addEventListener('click', () => {
    // only what the tool that is open now sent can be inserted (a tool that was closed or reloaded since is not asked again)
    if (getFrameWindow() !== frameWindow) {
      finish();
      return;
    }
    const notify = new Notification();
    insert.disabled = true;
    void (async (): Promise<void> => {
      let problem: string | null;
      try {
        problem = await insertIntoEditor(message);
      } catch (error) {
        console.error(error);
        problem = 'Could not insert what the tool sent.';
      }
      if (problem) {
        notify.error(problem);
      } else {
        notify.success('Inserted into the main text');
      }
      finish();
    })();
  });
  item.append(label, insert, dismiss);
  bar.append(item);
  bar.hidden = false;
}

/** Listens for messages from the tool iframe; call once. */
export function listenForHtmlToolMessages(getFrameWindow: () => Window | null | undefined): void {
  window.addEventListener('message', event => {
    const frameWindow = getFrameWindow();
    // the sandboxed frame has an opaque origin ('null'), so the sender is identified by its window
    if (!frameWindow || event.source !== frameWindow) return;
    const message: unknown = event.data;
    if (!isRecord(message) || message.elabftw !== 1 || typeof message.type !== 'string') return;
    const entryRequest = ENTRY_REQUEST_TYPES.includes(message.type);
    // a result file can be a few MB; a request that is too big is answered with an error instead of being dropped without a word
    if (JSON.stringify(message).length > (entryRequest ? MAX_ENTRY_MESSAGE_CHARS : MAX_MESSAGE_CHARS)) {
      if (entryRequest) frameWindow.postMessage({ elabftw: 1, type: 'result', request: message.type, requestId: text(message.requestId, 64), ok: false, error: { code: 'too-large', message: 'The message is too large.' } }, '*');
      return;
    }
    if (message.type === 'search-items') {
      const requestId = text(message.requestId, 64);
      const reply = (answer: Raw): void => frameWindow.postMessage({ elabftw: 1, requestId, ...answer }, '*');
      searchItems(message)
        .then(items => reply({ type: 'items', items }))
        .catch(() => reply({ type: 'items-error', message: 'The inventory could not be searched.' }));
      return;
    }
    // reading the entry and saving a result back (html-tool-entry-bridge.ts); answered to the asking tool only
    if (entryRequest) {
      void handleEntryRequest(message).then(answer => frameWindow.postMessage(answer, '*'));
      return;
    }
    // a tool never writes into the text by itself: what it sends waits in a bar above the tool until the user presses Insert at cursor
    queueInsertion(message, frameWindow, getFrameWindow);
  });
}
