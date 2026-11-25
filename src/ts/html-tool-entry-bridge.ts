/**
 * The two-way part of the HTML tool bridge: a tool reads the entry the page is showing and saves a result back to it.
 *
 * Every request is { elabftw: 1, type, requestId, ... } and is answered to the asking tool only with
 *   { elabftw: 1, type: 'result', request: <type>, requestId, ok: true, data }   or
 *   { elabftw: 1, type: 'result', request: <type>, requestId, ok: false, error: { code, message } }.
 * The page does everything with the signed-in user's own session (the same API the page itself uses), so a tool reads what
 * that user may read and writes only where that user may write; a locked entry is refused. Nothing a tool sends is run.
 *
 *  - get-context       { }                      the entry the tool belongs to: { entry: { type, id, mode, canWrite, locked } | null }
 *  - get-entry         { include? }             title, text, extra fields, metadata, tags and the tables of the entry
 *  - list-attachments  { }                      the files of the entry (newest version of each name)
 *  - read-attachment   { id | name, as? }       one file, as text (text, json, csv) or base64
 *  - save-result       { extra_fields?, attachment?, comment? }
 *                        extra_fields: { 'Field name': value } writes the value of an extra field that the entry already has
 *                        attachment:   { name, text | base64 } a .json, .csv, .tsv, .txt or .png file; when the entry already has a file of
 *                                      that name the new one is saved as its next version (the old one stays in the history)
 * @author eLabFTW contributors
 * @license AGPL-3.0
 */
import { ApiC } from './api';
import { entity } from './getEntity';
import { reloadElements } from './misc';

export const ENTRY_REQUEST_TYPES = ['get-context', 'get-entry', 'list-attachments', 'read-attachment', 'save-result'];

// the biggest message the page takes from a tool for these requests: a 5 MB PNG as base64 is about 7 million characters
export const MAX_ENTRY_MESSAGE_CHARS = 8_000_000;
export const MAX_BODY_CHARS = 200_000;
export const MAX_METADATA_CHARS = 200_000;
export const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;
const MAX_TABLES = 30;
const MAX_TABLE_ROWS = 400;
const MAX_TABLE_COLS = 100;
const MAX_CELL_CHARS = 2000;
const MAX_FIELDS = 100;
const MAX_FIELDS_WRITTEN = 50;
const MAX_FIELD_CHARS = 5000;
const MAX_ATTACHMENTS_LISTED = 200;
const MAX_NAME_CHARS = 120;
const MAX_IN_FLIGHT = 4;
const TEXT_EXTENSIONS = ['json', 'csv', 'tsv', 'txt', 'md', 'fasta', 'fa', 'gb', 'gbk', 'xml', 'html', 'log'];
const WRITE_EXTENSIONS = ['json', 'csv', 'tsv', 'txt', 'png'];
// a file name: letters, digits, space and . _ - ( ) only, one extension, no path
const FILE_NAME = /^[\p{L}\p{N}][\p{L}\p{N} ._()-]{0,118}\.[a-z0-9]{2,5}$/u;
const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

type Raw = Record<string, unknown>;

export class BridgeError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

const isRecord = (value: unknown): value is Raw => typeof value === 'object' && value !== null && !Array.isArray(value);
const str = (value: unknown, max: number): string => (typeof value === 'string' ? value : String(value ?? '')).slice(0, max);
const extensionOf = (name: string): string => (name.includes('.') ? (name.split('.').pop() ?? '').toLowerCase() : '');

let inFlight = 0;

/** The entry the page shows, or an error when this page is not an entry. */
function currentEntry(): { type: string; id: number } {
  if (!entity.id || entity.type === 'other' || !Number.isInteger(entity.id) || entity.id <= 0) {
    throw new BridgeError('no-entry', 'No entry is open: open the tool from the page of an experiment or a resource.');
  }
  return { type: String(entity.type), id: entity.id };
}

function pageMode(): string {
  return new URLSearchParams(window.location.search).get('mode') ?? 'view';
}

/** The page's hint whether the user can write here: the edit page, or a view page that offers Edit. The API has the last word. */
function canWriteHere(entry: Raw): boolean {
  if (Number(entry.locked) === 1) return false;
  return pageMode() === 'edit' || document.querySelector('a[href*="mode=edit"]') !== null;
}

function readEntry(): Promise<Raw> {
  const { type, id } = currentEntry();
  return ApiC.getJson<Raw>(`${type}/${id}`, { notifOnError: 0 }).then(json => {
    if (!isRecord(json)) throw new BridgeError('failed', 'The entry could not be read.');
    return json;
  }).catch(error => {
    if (error instanceof BridgeError) throw error;
    throw new BridgeError('failed', 'The entry could not be read.');
  });
}

/** Plain text of an html body: blocks end with a new line, nothing in it is ever run. */
export function htmlToText(html: string): string {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  doc.querySelectorAll('script,style,template').forEach(element => element.remove());
  doc.querySelectorAll('br').forEach(element => element.replaceWith('\n'));
  doc.querySelectorAll('p,div,li,h1,h2,h3,h4,h5,h6,tr,caption,pre,blockquote').forEach(element => element.append('\n'));
  doc.querySelectorAll('td,th').forEach(element => element.append('\t'));
  return (doc.body.textContent ?? '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

export interface EntryTable {
  index: number;
  kind: string;
  caption: string;
  rows: string[][];
}

/** The tables of the text (the spreadsheets, plates and plain tables) as rows of what is shown in the cells. */
export function tablesFromHtml(html: string): EntryTable[] {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const tables: EntryTable[] = [];
  doc.querySelectorAll('table').forEach(table => {
    if (tables.length >= MAX_TABLES || table.parentElement?.closest('table')) return;
    const rows: string[][] = [];
    table.querySelectorAll('tr').forEach(row => {
      if (rows.length >= MAX_TABLE_ROWS) return;
      // the row and column labels of a spreadsheet (A, B, 1, 2) are not data
      const cells = [...row.children].filter(cell => !cell.classList.contains('spreadsheet-coordinate'));
      if (cells.length === 0) return;
      rows.push(cells.slice(0, MAX_TABLE_COLS).map(cell => str((cell.textContent ?? '').replace(/\s+/g, ' ').trim(), MAX_CELL_CHARS)));
    });
    tables.push({
      index: tables.length,
      kind: table.classList.contains('elabftw-spreadsheet') ? (table.dataset.spreadsheetStyle || 'standard') : 'table',
      caption: str(table.querySelector('caption')?.textContent?.trim(), 200),
      rows,
    });
  });
  return tables;
}

function parseMetadata(value: unknown): Raw {
  try {
    const parsed: unknown = typeof value === 'string' && value !== '' ? JSON.parse(value) : value;
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/** The extra fields as { name: { type, value, unit?, options?, readonly? } }, values cut to a sensible size. */
export function extraFieldsOf(metadata: Raw): Record<string, Raw> {
  const out: Record<string, Raw> = {};
  const fields = isRecord(metadata.extra_fields) ? metadata.extra_fields : {};
  Object.entries(fields).slice(0, MAX_FIELDS).forEach(([name, field]) => {
    if (!isRecord(field)) return;
    const value = Array.isArray(field.value) ? field.value.map(item => str(item, MAX_FIELD_CHARS)) : str(field.value, MAX_FIELD_CHARS);
    const item: Raw = { type: str(field.type ?? 'text', 40), value };
    if (typeof field.unit === 'string' && field.unit !== '') item.unit = field.unit.slice(0, 40);
    if (Array.isArray(field.options)) item.options = field.options.slice(0, 200).map(option => str(option, 200));
    if (field.readonly === true) item.readonly = true;
    out[str(name, 200)] = item;
  });
  return out;
}

/** What the editor holds now when the entry is being edited (it may be newer than the saved text), else the saved text. */
function currentBody(entry: Raw): { html: string; markdown: boolean; fromEditor: boolean } {
  const markdown = Number(entry.content_type) === 2;
  const editor = (window as unknown as { tinymce?: { activeEditor?: { getContent?: () => string; initialized?: boolean } } }).tinymce?.activeEditor;
  if (!markdown && pageMode() === 'edit' && editor?.initialized && typeof editor.getContent === 'function') {
    return { html: editor.getContent(), markdown, fromEditor: true };
  }
  return { html: typeof entry.body === 'string' ? entry.body : '', markdown, fromEditor: false };
}

async function getContext(): Promise<Raw> {
  let current: { type: string; id: number };
  try {
    current = currentEntry();
  } catch {
    return { entry: null };
  }
  const entry = await readEntry();
  return { entry: { type: current.type, id: current.id, mode: pageMode(), locked: Number(entry.locked) === 1, canWrite: canWriteHere(entry) } };
}

async function getEntry(message: Raw): Promise<Raw> {
  const entry = await readEntry();
  const current = currentEntry();
  const include = Array.isArray(message.include) ? message.include.map(item => str(item, 20)) : null;
  const wants = (part: string): boolean => include === null || include.includes(part);
  const out: Raw = {
    id: current.id,
    type: current.type,
    title: str(entry.title, 1000),
    mode: pageMode(),
    locked: Number(entry.locked) === 1,
    canWrite: canWriteHere(entry),
  };
  if (wants('body') || wants('tables')) {
    const body = currentBody(entry);
    if (wants('body')) {
      const text = body.markdown ? body.html : htmlToText(body.html);
      out.body_text = text.slice(0, MAX_BODY_CHARS);
      out.body_truncated = text.length > MAX_BODY_CHARS;
      out.body_from_editor = body.fromEditor;
    }
    if (wants('tables')) out.tables = body.markdown ? [] : tablesFromHtml(body.html);
  }
  if (wants('extra_fields') || wants('metadata')) {
    const metadata = parseMetadata(entry.metadata);
    if (wants('extra_fields')) out.extra_fields = extraFieldsOf(metadata);
    if (wants('metadata')) {
      const raw = JSON.stringify(metadata);
      if (raw.length <= MAX_METADATA_CHARS) out.metadata = metadata;
      else out.metadata_truncated = true;
    }
  }
  if (wants('tags')) {
    out.tags = typeof entry.tags === 'string' && entry.tags !== '' ? entry.tags.split('|').slice(0, 100).map(tag => str(tag, 100)) : [];
  }
  return out;
}

interface UploadRow {
  id: number;
  name: string;
  size: number;
  comment: string;
  created_at: string;
}

/** The files of the entry, one per name (the newest), as the page itself lists them. */
async function listUploads(): Promise<UploadRow[]> {
  const { type, id } = currentEntry();
  const rows = await ApiC.getJson<Raw[]>(`${type}/${id}/uploads`, { notifOnError: 0 }).catch(() => {
    throw new BridgeError('failed', 'The files of the entry could not be listed.');
  });
  const newest = new Map<string, UploadRow>();
  (Array.isArray(rows) ? rows : []).forEach(row => {
    if (!isRecord(row)) return;
    const item: UploadRow = {
      id: Number(row.id),
      name: str(row.real_name, 300),
      size: Number(row.filesize) || 0,
      comment: str(row.comment, 300),
      created_at: str(row.created_at, 40),
    };
    if (!Number.isInteger(item.id) || item.id <= 0 || item.name === '') return;
    const known = newest.get(item.name);
    if (!known || item.id > known.id) newest.set(item.name, item);
  });
  return [...newest.values()].sort((first, second) => second.id - first.id).slice(0, MAX_ATTACHMENTS_LISTED);
}

async function listAttachments(): Promise<Raw> {
  currentEntry();
  return { attachments: (await listUploads()).map(upload => ({ ...upload, extension: extensionOf(upload.name) })) };
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode.apply(null, Array.from(bytes.subarray(index, index + 0x8000)));
  }
  return btoa(binary);
}

async function readAttachment(message: Raw): Promise<Raw> {
  const { type, id } = currentEntry();
  const uploads = await listUploads();
  const wantedId = Number(message.id);
  const wantedName = typeof message.name === 'string' ? message.name : '';
  const found = Number.isInteger(wantedId) && wantedId > 0
    ? uploads.find(upload => upload.id === wantedId)
    : uploads.find(upload => upload.name === wantedName);
  if (!found) throw new BridgeError('not-found', 'No such file in this entry.');
  if (found.size > MAX_ATTACHMENT_BYTES) throw new BridgeError('too-large', `The file is larger than ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB.`);
  const response = await ApiC.get(`${type}/${id}/uploads/${found.id}`, { format: 'binary', notifOnError: 0 }).catch(() => {
    throw new BridgeError('failed', 'The file could not be read.');
  });
  const buffer = await response.arrayBuffer();
  if (buffer.byteLength > MAX_ATTACHMENT_BYTES) throw new BridgeError('too-large', `The file is larger than ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB.`);
  const extension = extensionOf(found.name);
  const asText = message.as === 'text' || (message.as !== 'base64' && TEXT_EXTENSIONS.includes(extension));
  const out: Raw = { id: found.id, name: found.name, size: buffer.byteLength, created_at: found.created_at };
  if (asText) out.text = new TextDecoder('utf-8').decode(buffer);
  else out.base64 = bytesToBase64(new Uint8Array(buffer));
  return out;
}

/** The value an extra field of this type can take, as the page stores it; throws a BridgeError when it does not fit. */
export function fieldValue(name: string, field: Raw, value: unknown): string | string[] {
  const type = str(field.type ?? 'text', 40);
  const options = Array.isArray(field.options) ? field.options.map(option => String(option)) : [];
  if (field.readonly === true) throw new BridgeError('read-only', `The field "${name}" is read-only.`);
  if (Array.isArray(value)) {
    if (field.allow_multi_values !== true || value.length > 100) throw new BridgeError('bad-value', `The field "${name}" takes one value.`);
    const items = value.map(item => str(item, 500));
    if (options.length > 0 && items.some(item => !options.includes(item))) throw new BridgeError('bad-value', `A value of "${name}" is not one of its options.`);
    return items;
  }
  if (typeof value === 'boolean') {
    if (type !== 'checkbox') throw new BridgeError('bad-value', `The field "${name}" is not a checkbox.`);
    return value ? 'on' : 'off';
  }
  if (typeof value !== 'string' && typeof value !== 'number') throw new BridgeError('bad-value', `The value of "${name}" must be text or a number.`);
  const text = String(value);
  if (text.length > MAX_FIELD_CHARS) throw new BridgeError('bad-value', `The value of "${name}" is longer than ${MAX_FIELD_CHARS} characters.`);
  if (type === 'number' && text !== '' && !Number.isFinite(Number(text))) throw new BridgeError('bad-value', `The field "${name}" takes a number.`);
  if ((type === 'select' || type === 'radio') && text !== '' && options.length > 0 && !options.includes(text)) {
    throw new BridgeError('bad-value', `"${text}" is not one of the options of "${name}".`);
  }
  if (type === 'checkbox' && text !== 'on' && text !== 'off' && text !== '') throw new BridgeError('bad-value', `The field "${name}" takes true or false.`);
  return text;
}

/** An attachment of a save-result: validated file name and bytes. */
export function attachmentFromMessage(raw: unknown): { name: string; bytes: Uint8Array; mime: string } {
  if (!isRecord(raw)) throw new BridgeError('bad-request', 'attachment must be { name, text | base64 }.');
  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  if (name.length > MAX_NAME_CHARS || !FILE_NAME.test(name) || name.includes('..')) {
    throw new BridgeError('bad-name', 'The attachment name must be a plain file name such as result.json.');
  }
  const extension = extensionOf(name);
  if (!WRITE_EXTENSIONS.includes(extension)) throw new BridgeError('bad-name', `A tool can save ${WRITE_EXTENSIONS.map(item => `.${item}`).join(', ')} files.`);
  let bytes: Uint8Array;
  if (extension === 'png') {
    if (typeof raw.base64 !== 'string') throw new BridgeError('bad-request', 'A .png attachment is sent as base64.');
    const base64 = raw.base64.replace(/^data:image\/png;base64,/, '');
    if (base64.length > MAX_ATTACHMENT_BYTES * 1.4) throw new BridgeError('too-large', `The file is larger than ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB.`);
    try {
      bytes = Uint8Array.from(atob(base64), char => char.charCodeAt(0));
    } catch {
      throw new BridgeError('bad-request', 'The base64 data is not valid.');
    }
    if (!PNG_MAGIC.every((byte, index) => bytes[index] === byte)) throw new BridgeError('bad-request', 'The data is not a PNG image.');
  } else {
    if (typeof raw.text !== 'string') throw new BridgeError('bad-request', 'A text attachment is sent as text.');
    bytes = new TextEncoder().encode(raw.text);
    if (extension === 'json') {
      try {
        JSON.parse(raw.text);
      } catch {
        throw new BridgeError('bad-request', 'The text is not valid JSON.');
      }
    }
  }
  if (bytes.length === 0) throw new BridgeError('bad-request', 'The attachment is empty.');
  if (bytes.length > MAX_ATTACHMENT_BYTES) throw new BridgeError('too-large', `The file is larger than ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB.`);
  const mimes: Record<string, string> = { json: 'application/json', csv: 'text/csv', tsv: 'text/tab-separated-values', txt: 'text/plain', png: 'image/png' };
  const mime = mimes[extension] ?? 'application/octet-stream';
  return { name, bytes, mime };
}

async function saveAttachment(raw: unknown, comment: string): Promise<Raw> {
  const { type, id } = currentEntry();
  const { name, bytes, mime } = attachmentFromMessage(raw);
  const same = (await listUploads()).find(upload => upload.name === name);
  const form = new FormData();
  form.append('file', new File([bytes as BlobPart], name, { type: mime }));
  if (comment !== '') form.append('comment', comment);
  let query = `${type}/${id}/uploads`;
  if (same) {
    // the same call the sequence viewer makes: the previous version stays in the history of the entry as an archived file
    query += `/${same.id}`;
    form.append('action', 'replace');
  }
  const response = await ApiC.post(query, form).catch(error => {
    throw new BridgeError(error?.status === 403 ? 'forbidden' : 'failed', 'The file could not be saved.');
  });
  const newId = Number((response.headers.get('Location') ?? '').split('/').pop());
  void reloadElements(['uploadsDiv']).catch(() => undefined);
  return { name, size: bytes.length, id: newId > 0 ? newId : null, newVersion: same !== undefined };
}

async function saveExtraFields(raw: unknown, entry: Raw): Promise<string[]> {
  if (!isRecord(raw)) throw new BridgeError('bad-request', 'extra_fields must be { "Field name": value }.');
  const names = Object.keys(raw);
  if (names.length === 0) return [];
  if (names.length > MAX_FIELDS_WRITTEN) throw new BridgeError('bad-request', `At most ${MAX_FIELDS_WRITTEN} fields can be saved at once.`);
  const existing = isRecord(parseMetadata(entry.metadata).extra_fields) ? parseMetadata(entry.metadata).extra_fields as Raw : {};
  const params: Record<string, unknown> = { action: 'updatemetadatafield' };
  // checked in full before anything is written: either every field is saved or none
  names.forEach(name => {
    const field = existing[name];
    if (!isRecord(field)) throw new BridgeError('no-such-field', `The entry has no extra field "${name.slice(0, 80)}": add the field to the entry first.`);
    params[name] = fieldValue(name, field, raw[name]);
  });
  const { type, id } = currentEntry();
  await ApiC.patch(`${type}/${id}`, params).catch(error => {
    throw new BridgeError(error?.status === 403 ? 'forbidden' : 'failed', 'The values could not be saved.');
  });
  void reloadElements(['extraFieldsSection', 'extraFieldsDiv']).catch(() => undefined);
  return names;
}

async function saveResult(message: Raw): Promise<Raw> {
  currentEntry();
  if (message.extra_fields === undefined && message.attachment === undefined) {
    throw new BridgeError('bad-request', 'save-result needs extra_fields, an attachment, or both.');
  }
  const entry = await readEntry();
  if (Number(entry.locked) === 1) throw new BridgeError('locked', 'The entry is locked: unlock it to save a result.');
  const out: Raw = {};
  // everything is validated before the first write
  if (message.attachment !== undefined) attachmentFromMessage(message.attachment);
  if (message.extra_fields !== undefined) out.extra_fields = await saveExtraFields(message.extra_fields, entry);
  if (message.attachment !== undefined) out.attachment = await saveAttachment(message.attachment, str(message.comment, 300));
  return out;
}

/** Answers one request of a tool; resolves to the reply to post back (never throws). */
export async function handleEntryRequest(message: Raw): Promise<Raw> {
  const request = String(message.type);
  const requestId = str(message.requestId, 64);
  const reply = (extra: Raw): Raw => ({ elabftw: 1, type: 'result', request, requestId, ...extra });
  if (requestId === '') return reply({ ok: false, error: { code: 'bad-request', message: 'requestId is needed.' } });
  if (inFlight >= MAX_IN_FLIGHT) return reply({ ok: false, error: { code: 'busy', message: 'Too many requests at once; wait for an answer.' } });
  inFlight++;
  try {
    let data: Raw;
    switch (request) {
    case 'get-context': data = await getContext(); break;
    case 'get-entry': data = await getEntry(message); break;
    case 'list-attachments': data = await listAttachments(); break;
    case 'read-attachment': data = await readAttachment(message); break;
    case 'save-result': data = await saveResult(message); break;
    default: throw new BridgeError('unknown', 'Unknown request.');
    }
    return reply({ ok: true, data });
  } catch (error) {
    if (error instanceof BridgeError) return reply({ ok: false, error: { code: error.code, message: error.message } });
    console.error(error);
    return reply({ ok: false, error: { code: 'failed', message: 'The request could not be completed.' } });
  } finally {
    inFlight--;
  }
}
