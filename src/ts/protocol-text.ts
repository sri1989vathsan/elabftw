/**
 * Protocols for the main text, as structure rather than monospace text. No imports: it runs in the page and, for the check, in node.
 *
 * A protocol is a list of blocks:
 *  - { type: 'title', text, meta?: string[] }                 the banner: a large title and lines such as "Date: ...   Lab: ..."
 *  - { type: 'heading', text, level?: 2 | 3 | 4 }             a section title
 *  - { type: 'text', text }                                   a paragraph (line breaks kept)
 *  - { type: 'keyvalue', caption?, columns?, rows: [key, value][] }   a two-column table, e.g. the reaction setup
 *  - { type: 'step', number, text, lines?: string[] }         a numbered step; lines are further lines of it
 *  - { type: 'table', caption?, columns, rows }               a data table (component lists, sub-blocks with totals)
 *  - { type: 'plate', plateSize, caption?, wells, groups?, table? }   a well plate, the same fields as the insert-plate message
 *
 * sanitizeBlocks() rebuilds blocks from what a tool sent (plain strings, caps), and protocolFromText() recognises the text that
 * tools such as the qPCR builder used to send (a banner, underlined section titles, "Step N -" lines, columns of text, a plate map)
 * and gives the same blocks, or null when it is not sure, in which case the text is left as it is.
 * @author eLabFTW contributors
 * @license AGPL-3.0
 */

export type Block =
  | { type: 'title'; text: string; meta: string[] }
  | { type: 'heading'; text: string; level: number }
  | { type: 'text'; text: string }
  | { type: 'keyvalue'; caption: string; columns: string[]; rows: string[][] }
  | { type: 'step'; number: number; text: string; lines: string[] }
  | { type: 'table'; caption: string; columns: string[]; rows: string[][] }
  | { type: 'plate'; plateSize: number; caption: string; wells: Record<string, { label: string; group: string; color: string }>; groups: { name: string; color: string }[]; table?: { columns: string[]; rows: Record<string, string[]> } };

export const MAX_BLOCKS = 200;
const MAX_TEXT = 20_000;
const MAX_LINE = 2_000;
const MAX_ROWS = 399;
const MAX_COLS = 100;
const COLOR = /^#[0-9a-f]{3,8}$/i;
const PLATES: Record<number, [number, number]> = { 6: [2, 3], 12: [3, 4], 24: [4, 6], 48: [6, 8], 96: [8, 12], 384: [16, 24] };
const PALETTE = ['#3b82f6', '#ef4444', '#10b981', '#f59e0b', '#8b5cf6', '#ec4899', '#14b8a6', '#f97316', '#6366f1', '#84cc16', '#06b6d4', '#a855f7'];
const NTC_COLOR = '#8b96b0';

type Raw = Record<string, unknown>;
const isRecord = (value: unknown): value is Raw => typeof value === 'object' && value !== null && !Array.isArray(value);
const str = (value: unknown, max = MAX_LINE): string => (typeof value === 'string' ? value : value === null || value === undefined ? '' : String(value)).slice(0, max);
const strings = (value: unknown, maxItems: number, max = MAX_LINE): string[] => (Array.isArray(value) ? value.slice(0, maxItems).map(item => str(item, max)) : []);

function tableRows(value: unknown): string[][] {
  return Array.isArray(value) ? value.slice(0, MAX_ROWS).map(row => strings(row, MAX_COLS)) : [];
}

/** Blocks from the "sections" of an insert-protocol message; null when nothing usable is in it. */
export function sanitizeBlocks(raw: unknown): Block[] | null {
  if (!Array.isArray(raw)) return null;
  const blocks: Block[] = [];
  for (const item of raw.slice(0, MAX_BLOCKS)) {
    if (!isRecord(item)) continue;
    switch (item.type) {
    case 'title':
      if (str(item.text) !== '') blocks.push({ type: 'title', text: str(item.text), meta: strings(item.meta, 10) });
      break;
    case 'heading':
      if (str(item.text) !== '') blocks.push({ type: 'heading', text: str(item.text), level: Math.min(Math.max(Number(item.level) || 3, 2), 4) });
      break;
    case 'text':
      if (str(item.text, MAX_TEXT).trim() !== '') blocks.push({ type: 'text', text: str(item.text, MAX_TEXT) });
      break;
    case 'keyvalue': {
      const rows = tableRows(item.rows).filter(row => row.length > 0);
      if (rows.length > 0) blocks.push({ type: 'keyvalue', caption: str(item.caption, 120), columns: strings(item.columns, 2, 120), rows });
      break;
    }
    case 'step':
      if (str(item.text) !== '') blocks.push({ type: 'step', number: Math.min(Math.max(Math.trunc(Number(item.number)) || 1, 1), 999), text: str(item.text), lines: strings(item.lines, 50) });
      break;
    case 'table': {
      const columns = strings(item.columns, MAX_COLS, 120);
      const rows = tableRows(item.rows);
      if (columns.length > 0 && rows.length > 0) blocks.push({ type: 'table', caption: str(item.caption, 120), columns, rows });
      break;
    }
    case 'plate':
      // the cells are rebuilt by plateFromMessage (html-tool-bridge.ts); here only the shape is checked
      if (PLATES[Number(item.plateSize)] && isRecord(item.wells)) {
        const wells: Record<string, { label: string; group: string; color: string }> = {};
        Object.entries(item.wells).slice(0, 384).forEach(([name, well]) => {
          if (isRecord(well)) wells[str(name, 6)] = { label: str(well.label, 500), group: str(well.group, 80), color: COLOR.test(str(well.color, 12)) ? str(well.color, 12) : '' };
        });
        const groups = (Array.isArray(item.groups) ? item.groups.slice(0, 100) : []).filter(isRecord)
          .filter(group => COLOR.test(str(group.color, 12))).map(group => ({ name: str(group.name, 80), color: str(group.color, 12) }));
        const table = isRecord(item.table) && Array.isArray(item.table.columns) && isRecord(item.table.rows)
          ? { columns: strings(item.table.columns, 20, 60), rows: Object.fromEntries(Object.entries(item.table.rows).slice(0, 384).map(([name, row]) => [str(name, 6), strings(row, 20)])) }
          : undefined;
        blocks.push({ type: 'plate', plateSize: Number(item.plateSize), caption: str(item.caption, 120), wells, groups, ...(table ? { table } : {}) });
      }
      break;
    default:
      break;
    }
  }
  return blocks.length > 0 ? blocks : null;
}

// ---- plain text to blocks -------------------------------------------------------------------------------------------------

const BANNER_RULE = /^\s*[═━=]{8,}\s*$/;
const UNDERLINE = /^\s*[─━-]{3,}\s*$/;
const STEP = /^\s*Step\s+(\d{1,3})\s*[—–:.-]\s*(\S.*)$/i;
const TABLE_RULE = /^\s*[─━-]{3,}(?:\s{2,}[─━-]{3,})+\s*$/;
const EMPTY_WELL = /^[·.•∙-]$/;

const cells = (line: string): string[] => line.trim().split(/\s{2,}/);

/** A plate map: the line of column numbers, then rows that start with a row letter; null when it does not read as a plate. */
function plateFrom(lines: string[], title: string, key: string): Block | null {
  const rows = lines.map(line => line.trim()).filter(line => line !== '');
  const header = rows[0]?.split(/\s+/) ?? [];
  if (header.length < 2 || !header.every((value, index) => value === String(index + 1))) return null;
  const grid: string[][] = [];
  for (const row of rows.slice(1)) {
    const parts = row.split(/\s+/);
    if (!/^[A-P]$/.test(parts[0]) || parts[0] !== String.fromCharCode(65 + grid.length)) return null;
    if (parts.length - 1 !== header.length || !parts.slice(1).every(part => part.length === 1)) return null;
    grid.push(parts.slice(1));
  }
  const size = grid.length * header.length;
  if (!PLATES[size] || PLATES[size][0] !== grid.length || PLATES[size][1] !== header.length) return null;
  const names = new Map<string, string>();
  for (const pair of key.replace(/^\s*Key\s*:/i, '').split(',')) {
    const match = pair.trim().match(/^(\S)\s*=\s*(.+)$/);
    if (match) names.set(match[1], match[2].trim());
  }
  const colors = new Map<string, string>();
  const wells: Record<string, { label: string; group: string; color: string }> = {};
  const tableRowsByWell: Record<string, string[]> = {};
  grid.forEach((row, r) => row.forEach((value, c) => {
    if (EMPTY_WELL.test(value)) return;
    const name = `${String.fromCharCode(65 + r)}${c + 1}`;
    const ntc = value === 'N' && (names.get('N') ?? 'NTC').toUpperCase().startsWith('NTC');
    const group = ntc ? 'NTC' : (names.get(value) ?? value);
    // genes take the palette in the order they appear; the NTC is always grey and does not use up a colour
    if (!colors.has(group)) colors.set(group, ntc ? NTC_COLOR : PALETTE[[...colors.values()].filter(color => color !== NTC_COLOR).length % PALETTE.length]);
    wells[name] = { label: value, group, color: colors.get(group) ?? NTC_COLOR };
    tableRowsByWell[name] = [group];
  }));
  if (Object.keys(wells).length === 0) return null;
  return {
    type: 'plate',
    plateSize: size,
    caption: title,
    wells,
    groups: [...colors].map(([name, color]) => ({ name, color })),
    table: { columns: ['Gene'], rows: tableRowsByWell },
  };
}

/** Lines of one section turned into blocks. */
function sectionBlocks(title: string, lines: string[], out: Block[]): void {
  const upper = title.toUpperCase();
  if (upper.startsWith('PLATE MAP')) {
    const keyIndex = lines.findIndex(line => /^\s*Key\s*:/i.test(line));
    const body = keyIndex >= 0 ? lines.slice(0, keyIndex) : lines;
    const plate = plateFrom(body, 'Plate map', keyIndex >= 0 ? lines[keyIndex] : '');
    if (plate) {
      out.push({ type: 'heading', text: 'Plate map', level: 3 });
      out.push(plate);
      // the Key line is not kept: the plate's legend (one colour group per gene, from the key) says the same
      return;
    }
  }
  const plain = title.replace(/\s+/g, ' ').trim();
  // "REACTION SETUP" reads better as "Reaction setup"
  out.push({ type: 'heading', text: plain === plain.toUpperCase() ? plain.charAt(0) + plain.slice(1).toLowerCase() : plain, level: 3 });
  const keyValueRows: string[][] = [];
  const flushKeyValue = (): void => {
    if (keyValueRows.length > 0) out.push({ type: 'keyvalue', caption: '', columns: ['Setting', 'Value'], rows: keyValueRows.splice(0) });
  };
  let step: Extract<Block, { type: 'step' }> | null = null;
  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    const trimmed = line.trim();
    if (trimmed === '') {
      flushKeyValue();
      index++;
      continue;
    }
    const stepMatch = line.match(STEP);
    if (stepMatch) {
      flushKeyValue();
      step = { type: 'step', number: Number(stepMatch[1]), text: stepMatch[2].trim(), lines: [] };
      out.push(step);
      index++;
      continue;
    }
    // a table of columns: a header line, then the rule of dashes with a gap between the columns
    if (index + 1 < lines.length && TABLE_RULE.test(lines[index + 1]) && cells(line).length >= 2) {
      flushKeyValue();
      const columns = cells(line);
      const rows: string[][] = [];
      index += 2;
      while (index < lines.length && lines[index].trim() !== '' && !STEP.test(lines[index])) {
        const row = cells(lines[index]);
        // more cells than columns: the rest stays in the last cell, nothing is dropped
        const fixed = row.slice(0, columns.length - 1);
        rows.push(Array.from({ length: columns.length }, (_, column) => (column < columns.length - 1 ? fixed[column] : row.slice(columns.length - 1).join('  ')) ?? ''));
        index++;
      }
      out.push({ type: 'table', caption: '', columns, rows });
      continue;
    }
    // a sub-block: "Name: title" and the indented lines under it, each "item  amount  (note)"
    const sub = trimmed.match(/^([A-Za-z][\w .-]{1,40}?)\s*:\s*(\S.*)$/);
    const next = lines[index + 1] ?? '';
    if (sub && /^\s{3,}\S/.test(next) && /\s{2,}\S/.test(next.trim()) && /^\s{2,}\S/.test(line) && !/^\s{4,}/.test(line)) {
      flushKeyValue();
      const items: string[][] = [];
      index++;
      while (index < lines.length && /^\s{3,}\S/.test(lines[index]) && /\s{2,}/.test(lines[index].trim())) {
        items.push(cells(lines[index]));
        index++;
      }
      const width = Math.max(...items.map(item => item.length));
      const columns = width >= 3 ? ['Item', 'Amount', 'Note'] : ['Item', 'Amount'];
      out.push({ type: 'table', caption: `${sub[1]}: ${sub[2]}`, columns, rows: items.map(item => Array.from({ length: columns.length }, (_, column) => item[column] ?? '')) });
      continue;
    }
    // "  Key   value" lines of the setup
    if (/^\s{2,}\S/.test(line) && cells(line).length >= 2 && step === null) {
      const [key, ...rest] = cells(line);
      keyValueRows.push([key, rest.join(' ')]);
      index++;
      continue;
    }
    flushKeyValue();
    if (step !== null && /^\s{2,}\S/.test(line)) step.lines.push(trimmed);
    else out.push({ type: 'text', text: trimmed });
    index++;
  }
  flushKeyValue();
}

/** The blocks of a pasted or sent protocol text, or null when it does not clearly read as one (then nothing is converted). */
export function protocolFromText(input: string): Block[] | null {
  if (typeof input !== 'string' || input.length < 80 || input.length > 200_000) return null;
  const lines = input.replace(/\r\n?/g, '\n').split('\n').map(line => line.replace(/\s+$/, ''));
  const out: Block[] = [];
  let index = 0;
  while (index < lines.length && lines[index].trim() === '') index++;
  let banner = false;
  if (index < lines.length && BANNER_RULE.test(lines[index])) {
    const end = lines.findIndex((line, at) => at > index && BANNER_RULE.test(line));
    if (end > index + 1) {
      const inside = lines.slice(index + 1, end).map(line => line.trim()).filter(line => line !== '');
      const title = inside[0].split(/\s+[·•|]\s+/).map(part => part.trim()).filter(Boolean);
      out.push({ type: 'title', text: title.join(' · '), meta: inside.slice(1).map(line => line.replace(/\s{2,}/g, '   ')) });
      banner = true;
      index = end + 1;
    }
  }
  let sections = 0;
  let structured = 0;
  const loose: string[] = [];
  while (index < lines.length) {
    const line = lines[index];
    if (line.trim() !== '' && index + 1 < lines.length && UNDERLINE.test(lines[index + 1]) && !UNDERLINE.test(line) && !BANNER_RULE.test(line) && !/^\s/.test(line)) {
      const title = line.trim();
      const body: string[] = [];
      index += 2;
      while (index < lines.length && !(lines[index].trim() !== '' && index + 1 < lines.length && UNDERLINE.test(lines[index + 1]) && !/^\s/.test(lines[index])) && !BANNER_RULE.test(lines[index])) {
        body.push(lines[index]);
        index++;
      }
      sections++;
      const before = out.length;
      sectionBlocks(title, body, out);
      structured += out.slice(before).filter(block => block.type === 'step' || block.type === 'table' || block.type === 'keyvalue' || block.type === 'plate').length;
      continue;
    }
    if (BANNER_RULE.test(line)) {
      index++;
      continue;
    }
    if (line.trim() !== '') loose.push(line.trim());
    index++;
  }
  // unsure: no banner and fewer than two titled sections, or nothing beyond headings was recognised
  if ((!banner && sections < 2) || structured === 0 || (!banner && out.length < 3)) return null;
  // a line outside every section is kept, not dropped
  if (loose.length > 0) out.push({ type: 'text', text: loose.join('\n') });
  return out;
}
