/**
 * @author eLabFTW contributors
 * @license AGPL-3.0
 * @package elabftw
 *
 * Inline spreadsheet — embeds a jspreadsheet grid inside the TinyMCE body.
 * Raw values and formulas are stored as base64-encoded JSON on the table while
 * computed cell values remain ordinary HTML for viewing and exporting.
 */
import jspreadsheet from 'jspreadsheet-ce';
import 'jspreadsheet-ce/dist/jspreadsheet.css';
import 'jsuites/dist/jsuites.css';
import { ApiC } from './api';
import { captureFocus, restoreFocus } from './a11y';
import { entity } from './getEntity';
import { currentPrintMode, type SheetsMode } from './sheets-mode';
import { setSpreadsheetPrintRestorer } from './spreadsheet-print-hook';
import { createSpreadsheetRepaintQueue } from './custom-editor/SpreadsheetPerformance';
import { buildWellPlateHost, createPlateViewSwitch } from './well-plate-view';

type CellValue = string | number | boolean | null;
type AOA = CellValue[][];
type SpreadsheetKind = 'standard' | 'notebook' | 'well-plate';
type CellStyles = Record<string, string>;
type RowHeights = Record<string, number>;
type ColWidths = Record<string, number>;
type AppearanceScope = 'user' | 'notebook';
type CellRange = [number, number, number, number];
// Moving focus from the page editor's iframe into a grid needs the iframe to let go first: calling
// element.focus() alone sets document.activeElement but typed characters still reach the iframe's caret.
export const releaseEditorFrameFocus = (): void => {
  const active = document.activeElement;
  if (active instanceof HTMLIFrameElement) {
    try { active.contentWindow?.blur(); } catch { /* cross-origin frame: nothing to release */ }
  }
  window.focus();
};

// One user-facing action's worth of cell-value changes -- a plain typed
// edit is a single-entry array, a paste covering a range is one array with
// every affected cell, so undo/redo always steps by "what the user did
// once" rather than one step per cell. Deliberately narrower than
// jspreadsheet's own undo()/redo(): those only ever see whatever happened
// to reach worksheet.setValue(), which most cell edits no longer do at all
// (see commitRescueInput's own comment on why) -- reported directly as
// "only does one undo" once that architecture change landed. This stack
// tracks value changes directly instead, independent of whether jspreadsheet
// itself was ever told about them.
interface CellValueChange {
  col: number;
  row: number;
  oldValue: string;
  newValue: string;
  /** A formatting change instead of a value change: the cell's style before and after ('' = no style). */
  style?: true;
  oldStyle?: string;
  newStyle?: string;
  /** Rows or columns inserted or deleted: the whole grid before and after, so undo can put everything back. */
  structure?: StructureChange;
}
interface StructureChange {
  axis: 'row' | 'col';
  kind: 'insert' | 'delete';
  /** First row or column index the change touched (its final position for an insert) and how many there were. */
  at: number;
  count: number;
  before: string[][];
  after: string[][];
  beforeStyles?: Record<string, string>;
  afterStyles?: Record<string, string>;
  beforeWidths?: ColWidths;
  afterWidths?: ColWidths;
  beforeHeights?: RowHeights;
  afterHeights?: RowHeights;
}
type CellHistoryEntry = CellValueChange[];
export interface SpreadsheetCellHistory {
  undo: CellHistoryEntry[];
  redo: CellHistoryEntry[];
}
const MAX_CELL_HISTORY = 200;

/**
 * Row and column inserts and deletes are history entries of their own (the whole grid before and after), so Undo and
 * Redo step through them in order with the cell edits around them. Entries made before a change keep the positions
 * they had then, and are only undone after the change itself has been.
 */
function hookIndexes(arg: unknown, key: 'row' | 'column'): number[] {
  if (!Array.isArray(arg)) return [];
  return arg
    .map(entry => (typeof entry === 'number' ? entry : (entry as Record<string, unknown> | null)?.[key]))
    .filter(Number.isInteger) as number[];
}

function snapshotData(worksheet: JssInstance): string[][] {
  const data = worksheet?.getData?.();
  return Array.isArray(data) ? data.map(row => (Array.isArray(row) ? row : []).map(value => String(value ?? ''))) : [];
}

/** Called just before jspreadsheet inserts or deletes rows or columns (after the typed values were flushed into it). */
function beginStructure(
  worksheet: JssInstance,
  axis: 'row' | 'col',
  kind: 'insert' | 'delete',
  arg: unknown,
  readWidths?: () => ColWidths | undefined,
): StructureChange | null {
  const indexes = hookIndexes(arg, axis === 'row' ? 'row' : 'column');
  if (indexes.length === 0) return null;
  return {
    axis,
    kind,
    at: Math.min(...indexes),
    count: indexes.length,
    before: snapshotData(worksheet),
    after: [],
    beforeStyles: structuredClone(worksheet?.getStyle?.() ?? {}),
    beforeWidths: readWidths?.(),
  };
}

function finishStructure(worksheet: JssInstance, change: StructureChange, readWidths?: () => ColWidths | undefined): CellHistoryEntry {
  change.after = snapshotData(worksheet);
  change.afterStyles = structuredClone(worksheet?.getStyle?.() ?? {});
  change.afterWidths = readWidths?.();
  return [{ col: -1, row: -1, oldValue: '', newValue: '', structure: change }];
}

interface ClipboardTable {
  data: AOA;
  cellStyles?: CellStyles;
  rowHeights?: RowHeights;
  /** Column widths of a table copied from another eLabFTW spreadsheet (never read from Excel, Sheets or Word). */
  colWidths?: ColWidths;
}

export interface FlattenedClipboardSuggestion {
  cells: number;
  columns: number;
  rows: number;
}

interface ClipboardStyleRule {
  selectors: string[];
  declarations: string;
}

interface ClipboardTextStream {
  text: string;
  styles: Array<string | undefined>;
}

interface CellFontFormat {
  color?: string;
  fontFamily?: string;
  fontSize?: string;
  fontStyle?: string;
  fontWeight?: string;
  textAlign?: string;
  textDecoration?: string;
  verticalAlign?: string;
}

export interface SpreadsheetCellDefaults {
  backgroundColor: string | null;
  borderColor: string;
  borderStyle: 'solid' | 'dashed' | 'dotted' | 'double' | 'none';
  borderWidth: number;
  fontFamily: string;
  fontSize: number;
  bold: boolean;
  italic: boolean;
  underline: boolean;
  textColor: string | null;
  textAlign: '' | 'left' | 'center' | 'right' | 'justify';
  verticalAlign: '' | 'top' | 'middle' | 'bottom';
}

export interface SpreadsheetAppearance {
  borderWidth: number;
  borderColor: string;
  cellColor: string;
  cellPadding: number;
  alternateRows: boolean;
  alternateRowColor: string;
  alternateColumns: boolean;
  alternateColumnColor: string;
  tableWidth: number;
  tableAlignment: 'left' | 'center' | 'right';
  tableBorderWidth: number;
  tableBorderStyle: 'solid' | 'dashed' | 'dotted' | 'double' | 'none';
  tableBorderColor: string;
  tableBackgroundColor: string;
  tableNoBackground: boolean;
  tableCellSpacing: number;
  /** Width of the fixed row-number/row-letter gutter in the spreadsheet grid. */
  rowIndexWidth: number;
  /** Height of the fixed column-letter/column-number header in the spreadsheet grid. */
  columnIndexHeight: number;
  /** Optional account/notebook defaults taken from the cell-style toolbar. */
  cellStyle?: SpreadsheetCellDefaults;
}

// jspreadsheet-ce v5 types do not cover the runtime shape returned during setup.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type JssInstance = any;
type JssFactory = (element: HTMLDivElement, options: object) => JssInstance;

type JssMenuItem = { title?: string; onclick?: () => void };

/** Clipboard text (tab-separated cells, one row per line) with its rows and columns swapped. */
export function transposeClipboardText(text: string): string {
  const rows = text.replace(/\r\n?/g, '\n').replace(/\n$/, '').split('\n').map(line => line.split('\t'));
  const width = rows.reduce((widest, row) => Math.max(widest, row.length), 0);
  const transposed: string[] = [];
  for (let col = 0; col < width; col++) transposed.push(rows.map(row => row[col] ?? '').join('\t'));
  return transposed.join('\n');
}

/** A small box to paste into (Ctrl/Cmd+V) when the browser does not let the page read the clipboard by itself. */
function askForClipboardText(): Promise<string> {
  return new Promise(resolve => {
    const box = document.createElement('div');
    box.style.cssText = 'position:fixed;z-index:10060;left:50%;top:30%;transform:translateX(-50%);padding:0.75rem;'
      + 'background:var(--mainbackground,#fff);color:var(--strongest,#000);border:1px solid var(--secondary,#999);'
      + 'border-radius:6px;box-shadow:0 4px 18px rgba(0,0,0,0.3);font-size:0.85rem';
    const label = document.createElement('div');
    label.textContent = 'Press Ctrl/Cmd+V to paste transposed (Esc to cancel)';
    const field = document.createElement('textarea');
    field.rows = 2;
    field.style.cssText = 'display:block;margin-top:0.4rem;width:18rem';
    box.append(label, field);
    const finish = (text: string): void => {
      box.remove();
      resolve(text);
    };
    field.addEventListener('paste', event => {
      event.preventDefault();
      finish(event.clipboardData?.getData('text/plain') ?? '');
    });
    field.addEventListener('keydown', event => {
      event.stopPropagation();
      if (event.key === 'Escape') finish('');
    });
    field.addEventListener('mousedown', event => event.stopPropagation());
    document.body.appendChild(box);
    field.focus();
  });
}

/** The clipboard text: read directly when the browser allows it, otherwise asked for in a small box. */
async function readClipboardText(): Promise<string> {
  try {
    const direct = await Promise.race([
      navigator.clipboard?.readText?.() ?? Promise.resolve(''),
      new Promise<string>(resolve => { setTimeout(() => resolve(''), 1200); }),
    ]);
    if (direct) return direct;
  } catch {
    // not allowed here: ask for it instead
  }
  return askForClipboardText();
}

/** Pastes the clipboard text transposed with its top-left cell at (col, row); the grid grows as a normal paste does. */
function pasteTransposed(worksheet: JssInstance, col: number, row: number, text: string): void {
  pasteTextAt(worksheet, col, row, text === '' ? '' : transposeClipboardText(text));
}

/** Pastes tab-separated text with its top-left cell at (col, row). */
function pasteTextAt(worksheet: JssInstance, col: number, row: number, text: string): void {
  if (!worksheet || text === '' || !Number.isInteger(col) || !Number.isInteger(row)) return;
  // the grid's own paste needs a selected cell, and a menu click (or the box that asks for the text) clears it
  worksheet.updateSelectionFromCoords?.(col, row, col, row);
  try {
    if (typeof worksheet.paste === 'function') {
      worksheet.paste(col, row, text);
      return;
    }
  } catch {
    // fall back to setting the cells one by one
  }
  text.split('\n').forEach((line, rowOffset) => line.split('\t').forEach((value, colOffset) => {
    worksheet.setValueFromCoords?.(col + colOffset, row + rowOffset, value, true);
  }));
}

/**
 * Ctrl/Cmd+X on a grid: the grid's own copy handler puts the selection on the clipboard (it marks `done` here), and the
 * caller then clears the cells through the same path as Delete, so the cut is one undo step and the saved table agrees.
 */
// One shared 50 ms timer for the focus-reclaim poll of every editable sheet (see focusPollTick in the grid setup). It only
// exists while at least one sheet has `lastFocusWasInGrid` set (grid focus), so a page with five idle sheets has no
// such timer at all instead of five that wake 20 times a second each.
const focusReclaimTicks = new Set<() => void>();
let focusReclaimTimer: number | null = null;
function startFocusReclaim(tick: () => void): void {
  focusReclaimTicks.add(tick);
  if (focusReclaimTimer !== null) return;
  focusReclaimTimer = window.setInterval(() => {
    focusReclaimTicks.forEach(run => run());
  }, 50);
}
function stopFocusReclaim(tick: () => void): void {
  focusReclaimTicks.delete(tick);
  if (focusReclaimTicks.size === 0 && focusReclaimTimer !== null) {
    window.clearInterval(focusReclaimTimer);
    focusReclaimTimer = null;
  }
}

/**
 * The cell editor box fires `blur` both when focus moves to another element (the edit is over) and when the whole window or tab
 * loses focus (another window, a notification, the address bar, a second browser instance): then document.activeElement is still
 * the box and the document has no focus. The second case must not close the editor, or it vanishes by itself while the person
 * is typing or pausing; the browser hands the focus back to the box when the window returns.
 */
function rescueBlurIsWindowFocusLoss(box: HTMLElement): boolean {
  return document.activeElement === box && !document.hasFocus();
}

let cutCopy: { done: boolean } | null = null;
function copyForCut(container: HTMLElement): boolean {
  const sink = container.querySelector<HTMLElement>('.jss_textarea, #jss_textarea');
  try { sink?.focus({ preventScroll: true }); } catch { /* nothing to focus */ }
  cutCopy = { done: false };
  try { container.ownerDocument.execCommand('copy'); } catch { /* the flag says whether it worked */ }
  const done = cutCopy.done;
  cutCopy = null;
  return done;
}
function isCutKey(event: KeyboardEvent): boolean {
  return (event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey && !event.isComposing
    && event.key.toLowerCase() === 'x';
}

/**
 * macOS (and some Linux/Android setups) draw overlay scroll bars: they are invisible until you scroll, so a sheet wider than the
 * popup shows nothing to grab and its right columns cannot be reached with the mouse. When the browser uses them (a probe box with
 * overflow:scroll has no bar width; window.__forceOverlayScrollbars = true forces this for tests), the popup draws its own thin bars,
 * always visible, in the theme colours, pinned under and beside the grid, synced with the scrolling element (.jss_content): the
 * thumb is the size of the visible part, it can be dragged, a click on the track pages, the arrow keys / Home / End work on the
 * focused bar, and the wheel and trackpad still scroll natively. The room for the bars is reserved from the start (no layout shift).
 */
function usesOverlayScrollbars(): boolean {
  if ((window as unknown as { __forceOverlayScrollbars?: boolean }).__forceOverlayScrollbars === true) return true;
  const probe = document.createElement('div');
  probe.style.cssText = 'position:absolute;top:-9999px;left:-9999px;width:60px;height:60px;overflow:scroll;visibility:hidden';
  document.body.append(probe);
  const overlay = probe.offsetWidth - probe.clientWidth === 0;
  probe.remove();
  return overlay;
}

/**
 * A sheet in the text that is wider than its frame shows a horizontal bar under it that is always there, drawn by the page:
 * the bars of macOS (and phones) only appear while scrolling, so a cut-off table gave no hint that it scrolls. The bar sits in
 * the layout below the grid and only exists while the table is wider than the frame.
 */
function installViewScrollbar(sheetContainer: HTMLElement): () => void {
  if (!usesOverlayScrollbars()) return () => undefined;
  const track = document.createElement('div');
  track.className = 'elabftw-view-xbar';
  track.setAttribute('role', 'scrollbar');
  track.setAttribute('aria-orientation', 'horizontal');
  track.hidden = true;
  const thumb = document.createElement('div');
  thumb.className = 'elabftw-view-xbar-thumb';
  track.append(thumb);
  // beside the grid, never inside it: the tab library turns every child of its container into a page
  sheetContainer.after(track);
  let scroller: HTMLElement | null = null;
  const update = (): void => {
    if (!scroller) return;
    const view = scroller.clientWidth;
    const total = scroller.scrollWidth;
    const wider = total > view + 1;
    track.hidden = !wider;
    scroller.classList.toggle('has-view-xbar', wider);
    if (!wider) return;
    const length = Math.min(track.clientWidth, Math.max(28, track.clientWidth * view / total));
    const room = total - view;
    thumb.style.width = `${length}px`;
    thumb.style.transform = `translateX(${room > 0 ? scroller.scrollLeft / room * (track.clientWidth - length) : 0}px)`;
  };
  const scrollTo = (value: number): void => {
    if (scroller) scroller.scrollLeft = Math.max(0, Math.min(scroller.scrollWidth - scroller.clientWidth, value));
  };
  thumb.addEventListener('pointerdown', event => {
    if (!scroller) return;
    event.preventDefault();
    event.stopPropagation();
    try { thumb.setPointerCapture(event.pointerId); } catch { /* a synthetic pointer has nothing to capture */ }
    const startX = event.clientX;
    const startLeft = scroller.scrollLeft;
    const ratio = (scroller.scrollWidth - scroller.clientWidth) / Math.max(1, track.clientWidth - thumb.offsetWidth);
    const move = (ev: PointerEvent): void => scrollTo(startLeft + (ev.clientX - startX) * ratio);
    const up = (): void => {
      thumb.removeEventListener('pointermove', move);
      thumb.removeEventListener('pointerup', up);
      thumb.removeEventListener('pointercancel', up);
    };
    thumb.addEventListener('pointermove', move);
    thumb.addEventListener('pointerup', up);
    thumb.addEventListener('pointercancel', up);
  });
  track.addEventListener('pointerdown', event => {
    if (event.target !== track || !scroller) return;
    scrollTo(scroller.scrollLeft + (event.clientX < thumb.getBoundingClientRect().left ? -1 : 1) * scroller.clientWidth * 0.9);
  });
  const resize = typeof ResizeObserver === 'function' ? new ResizeObserver(update) : null;
  const bind = (): void => {
    const found = sheetContainer.querySelector<HTMLElement>('.jss_content');
    if (found === scroller) return;
    scroller?.removeEventListener('scroll', update);
    resize?.disconnect();
    scroller = found;
    if (scroller) {
      scroller.addEventListener('scroll', update, { passive: true });
      resize?.observe(scroller);
      resize?.observe(sheetContainer);
      const table = scroller.querySelector('.jss_worksheet');
      if (table) resize?.observe(table);
    }
    update();
  };
  const mutation = new MutationObserver(() => { bind(); update(); });
  mutation.observe(sheetContainer, { childList: true, subtree: true });
  bind();
  return () => {
    mutation.disconnect();
    resize?.disconnect();
    scroller?.removeEventListener('scroll', update);
    track.remove();
  };
}

function installOverlayScrollbars(host: HTMLElement): () => void {
  if (!usesOverlayScrollbars()) return () => undefined;
  host.classList.add('has-own-scrollbars');
  let scroller: HTMLElement | null = null;
  const bars: Array<{ el: HTMLElement; update: () => void }> = [];

  const makeBar = (axis: 'x' | 'y'): { el: HTMLElement; update: () => void } => {
    const horizontal = axis === 'x';
    const el = document.createElement('div');
    el.className = `elabftw-own-scrollbar elabftw-own-scrollbar-${axis}`;
    el.setAttribute('role', 'scrollbar');
    el.setAttribute('aria-orientation', horizontal ? 'horizontal' : 'vertical');
    el.tabIndex = 0;
    const thumb = document.createElement('div');
    thumb.className = 'elabftw-own-scrollbar-thumb';
    el.append(thumb);
    host.append(el);

    const metrics = (): { view: number; total: number; pos: number; track: number; thumbLen: number } | null => {
      if (!scroller) return null;
      const view = horizontal ? scroller.clientWidth : scroller.clientHeight;
      const total = horizontal ? scroller.scrollWidth : scroller.scrollHeight;
      const pos = horizontal ? scroller.scrollLeft : scroller.scrollTop;
      const track = horizontal ? el.clientWidth : el.clientHeight;
      const thumbLen = Math.min(track, Math.max(28, track * view / Math.max(total, 1)));
      return { view, total, pos, track, thumbLen };
    };
    const update = (): void => {
      const m = metrics();
      const overflow = m !== null && m.total > m.view + 1;
      el.style.visibility = overflow ? 'visible' : 'hidden';
      if (!m || !overflow) return;
      const room = m.total - m.view;
      const offset = room > 0 ? m.pos / room * (m.track - m.thumbLen) : 0;
      thumb.style[horizontal ? 'width' : 'height'] = `${m.thumbLen}px`;
      thumb.style.transform = horizontal ? `translateX(${offset}px)` : `translateY(${offset}px)`;
      el.setAttribute('aria-valuemin', '0');
      el.setAttribute('aria-valuemax', String(Math.round(room)));
      el.setAttribute('aria-valuenow', String(Math.round(m.pos)));
    };
    const scrollTo = (value: number): void => {
      if (!scroller) return;
      const room = (horizontal ? scroller.scrollWidth - scroller.clientWidth : scroller.scrollHeight - scroller.clientHeight);
      const next = Math.max(0, Math.min(room, value));
      if (horizontal) scroller.scrollLeft = next; else scroller.scrollTop = next;
    };
    thumb.addEventListener('pointerdown', event => {
      const m = metrics();
      if (!m) return;
      event.preventDefault();
      event.stopPropagation();
      try {
        thumb.setPointerCapture(event.pointerId);
      } catch {
        // a synthetic pointer (a test) has nothing to capture: the moves are sent to the thumb itself
      }
      const start = horizontal ? event.clientX : event.clientY;
      const startPos = m.pos;
      const ratio = (m.total - m.view) / Math.max(1, m.track - m.thumbLen);
      thumb.classList.add('is-dragging');
      const move = (ev: PointerEvent): void => scrollTo(startPos + ((horizontal ? ev.clientX : ev.clientY) - start) * ratio);
      const up = (): void => {
        thumb.classList.remove('is-dragging');
        thumb.removeEventListener('pointermove', move);
        thumb.removeEventListener('pointerup', up);
        thumb.removeEventListener('pointercancel', up);
      };
      thumb.addEventListener('pointermove', move);
      thumb.addEventListener('pointerup', up);
      thumb.addEventListener('pointercancel', up);
    });
    el.addEventListener('pointerdown', event => {
      if (event.target !== el) return;
      const m = metrics();
      if (!m) return;
      const rect = el.getBoundingClientRect();
      const at = horizontal ? event.clientX - rect.left : event.clientY - rect.top;
      const thumbStart = m.total > m.view ? m.pos / (m.total - m.view) * (m.track - m.thumbLen) : 0;
      scrollTo(m.pos + (at < thumbStart ? -1 : 1) * m.view * 0.9);
    });
    el.addEventListener('keydown', event => {
      const m = metrics();
      if (!m) return;
      const back = horizontal ? 'ArrowLeft' : 'ArrowUp';
      const forward = horizontal ? 'ArrowRight' : 'ArrowDown';
      if (event.key === back) scrollTo(m.pos - 40);
      else if (event.key === forward) scrollTo(m.pos + 40);
      else if (event.key === 'PageUp') scrollTo(m.pos - m.view * 0.9);
      else if (event.key === 'PageDown') scrollTo(m.pos + m.view * 0.9);
      else if (event.key === 'Home') scrollTo(0);
      else if (event.key === 'End') scrollTo(m.total);
      else return;
      event.preventDefault();
    });
    return { el, update };
  };

  bars.push(makeBar('x'), makeBar('y'));
  const updateAll = (): void => bars.forEach(bar => bar.update());
  const resize = typeof ResizeObserver === 'function' ? new ResizeObserver(updateAll) : null;
  const bind = (): void => {
    const found = host.querySelector<HTMLElement>('.jss_content');
    if (found === scroller) return;
    scroller?.removeEventListener('scroll', updateAll);
    resize?.disconnect();
    scroller = found;
    if (scroller) {
      scroller.addEventListener('scroll', updateAll, { passive: true });
      resize?.observe(scroller);
      const table = scroller.querySelector('.jss_worksheet');
      if (table) resize?.observe(table);
      bars.forEach(bar => bar.el.setAttribute('aria-controls', scroller?.id || ''));
    }
    updateAll();
  };
  // The grid changes size without the scroller or the table being replaced (a column is dragged wider, a row grows): coalesce
  // every change of the content into one update per frame, and watch whichever table is current.
  let observedTable: Element | null = null;
  let frame = 0;
  const later = (): void => {
    if (frame !== 0) return;
    frame = window.requestAnimationFrame(() => {
      frame = 0;
      const table = scroller?.querySelector('.jss_worksheet') ?? null;
      if (table !== observedTable) {
        if (observedTable) resize?.unobserve(observedTable);
        if (table) resize?.observe(table);
        observedTable = table;
      }
      updateAll();
    });
  };
  const mutation = new MutationObserver(records => {
    // our own bars change their style on every update: those records must not start another one
    if (records.every(record => bars.some(bar => bar.el.contains(record.target)))) return;
    bind();
    later();
  });
  mutation.observe(host, { childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'width'] });
  window.addEventListener('resize', updateAll);
  bind();
  return () => {
    mutation.disconnect();
    if (frame !== 0) window.cancelAnimationFrame(frame);
    resize?.disconnect();
    scroller?.removeEventListener('scroll', updateAll);
    window.removeEventListener('resize', updateAll);
    bars.forEach(bar => bar.el.remove());
    host.classList.remove('has-own-scrollbars');
  };
}

/**
 * Paste transposed from the keyboard: Ctrl/Cmd+Shift+V inside the grid. The browser then fires the usual paste event
 * (with the clipboard in it), which is taken over here instead of pasting as it is. Returns the function that removes it.
 */
function installTransposedPaste(
  container: HTMLElement,
  getTarget: () => { worksheet: JssInstance; col: number; row: number } | null,
): () => void {
  let pending = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const onKey = (event: KeyboardEvent): void => {
    if (!(event.ctrlKey || event.metaKey) || !event.shiftKey || event.altKey || event.key.toLowerCase() !== 'v') return;
    pending = true;
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => { pending = false; }, 1500);
  };
  const onPaste = (event: ClipboardEvent): void => {
    if (!pending) return;
    pending = false;
    const target = event.target;
    // text being typed in a cell keeps its normal paste
    if (target instanceof Element && target.closest('.jss_worksheet td.editor')) return;
    // The key press is for this grid when focus is inside it, or when focus is on the page itself (after a click on a
    // cell it often is) and this is the grid in use: the grid's own paste works the same way.
    const inside = target instanceof Node && container.contains(target);
    const onPage = target === document.body || target === document.documentElement || target === document;
    const inUse = container.classList.contains('is-active-table') || container.closest('.inline-spreadsheet-dialog') !== null;
    if (!inside && !(onPage && inUse)) return;
    const text = event.clipboardData?.getData('text/plain') ?? '';
    const start = getTarget();
    if (!start || text === '') return;
    event.preventDefault();
    event.stopImmediatePropagation();
    pasteTransposed(start.worksheet, start.col, start.row, text);
  };
  document.addEventListener('keydown', onKey, true);
  document.addEventListener('paste', onPaste, true);
  return () => {
    document.removeEventListener('keydown', onKey, true);
    document.removeEventListener('paste', onPaste, true);
    if (timer !== null) clearTimeout(timer);
  };
}

/**
 * jspreadsheet-ce builds every new row with getNumberOfColumns(), which is the largest of the column list, the first data
 * row and options.minDimensions[0] -- and never lowers minDimensions when columns are deleted (or rows are). After a
 * column delete the next Insert row therefore built more cells than there are headers and threw "Cannot read properties of
 * undefined (reading 'style')" in createCell (and 'records[t] is undefined' for rows), the visible grid doing nothing.
 * Keeping minDimensions equal to the real size after every structure change (and just before an insert) avoids it.
 */
function syncMinDimensions(worksheet: JssInstance | null | undefined): void {
  // window.__noMinDimSync: lets a soak run the same seeds with and without this sync
  if ((window as unknown as { __noMinDimSync?: boolean }).__noMinDimSync === true) return;
  const sheet = worksheet as unknown as { headers?: unknown[]; options?: { data?: unknown[]; minDimensions?: number[] } } | null | undefined;
  if (!sheet?.options || !Array.isArray(sheet.headers) || sheet.headers.length === 0) return;
  const rows = Array.isArray(sheet.options.data) ? sheet.options.data.length : 0;
  sheet.options.minDimensions = [sheet.headers.length, rows];
}

/**
 * The grid's own "Insert a new row/column before/after" run on whichever worksheet jspreadsheet believes is current. When
 * that was not the sheet on screen (a replaced instance, or one still being built) the insert threw "Cannot read
 * properties of undefined (reading 'style')" inside createCell and the visible grid did nothing. The insert now runs on
 * the worksheet that owns the container, and is skipped (with a note in window.__jssMenuDiag for the soak) when that sheet
 * has no headers, instead of throwing.
 */
function retargetInsertItems(
  menuWorksheet: JssInstance,
  x: unknown,
  y: unknown,
  items: JssMenuItem[],
  ownWorksheet?: () => JssInstance | null | undefined,
): void {
  const col = Number.parseInt(String(x), 10);
  const row = Number.parseInt(String(y), 10);
  const patterns: Array<[RegExp, (target: JssInstance) => void]> = [
    [/^Insert a new row before$/i, target => target.insertRow?.(1, row, true)],
    [/^Insert a new row after$/i, target => target.insertRow?.(1, row, false)],
    [/^Insert a new column before$/i, target => target.insertColumn?.(1, col, true)],
    [/^Insert a new column after$/i, target => target.insertColumn?.(1, col, false)],
  ];
  const note = (what: string, target: JssInstance | null | undefined): void => {
    const sheet = target as unknown as { headers?: unknown[]; options?: { data?: unknown[]; columns?: unknown[] } } | null | undefined;
    const diag = ((window as unknown as { __jssMenuDiag?: unknown[] }).__jssMenuDiag ??= []);
    if (diag.length < 20) {
      diag.push({
        what,
        sameAsMenuSheet: target === menuWorksheet,
        headers: sheet?.headers?.length ?? null,
        data0: sheet?.options?.data?.[0] ? Object.keys(sheet.options.data[0] as object).length : null,
        columns: sheet?.options?.columns?.length ?? null,
        minDimensions: (sheet?.options as { minDimensions?: number[] } | undefined)?.minDimensions ?? null,
      });
    }
  };
  for (const item of items) {
    const entry = patterns.find(([pattern]) => pattern.test(item.title ?? ''));
    if (!entry) continue;
    item.onclick = (): void => {
      const target = ownWorksheet?.() ?? menuWorksheet;
      const sheet = target as unknown as { headers?: unknown[] } | null | undefined;
      if (target !== menuWorksheet) note('menu sheet is not the sheet on screen', target);
      if (!sheet || !Array.isArray(sheet.headers) || sheet.headers.length === 0) {
        note('sheet has no headers, insert skipped', target);
        return;
      }
      syncMinDimensions(target);
      try {
        entry[1](target);
      } catch (error) {
        note(`insert threw: ${String(error)}`, target);
      }
    };
  }
}

/**
 * The grid's own "Delete selected rows/columns" only removes the whole selection when
 * entire rows/columns were picked through their headers; a range of cells (what dragging
 * over the row numbers gives) fell back to deleting just the clicked row or column.
 * Delete everything the selected range covers instead, as long as the click was inside it.
 */
const deleteWholeSelectionMenu = (
  worksheet: JssInstance,
  x: unknown,
  y: unknown,
  _event: unknown,
  items: JssMenuItem[],
  sizeLocked = false,
  ownWorksheet?: () => JssInstance | null | undefined,
): JssMenuItem[] => {
  // A well plate has a fixed size: nothing that adds or removes rows or columns.
  if (sizeLocked) return items.filter(item => !/^(Insert|Delete)\b.*\b(row|column)s?\b/i.test(item.title ?? ''));
  retargetInsertItems(worksheet, x, y, items, ownWorksheet);
  const range = worksheet?.selectedCell as number[] | null | undefined;
  if (!Array.isArray(range) || range.length < 4) return items;
  const clickedX = Number.parseInt(String(x), 10);
  const clickedY = Number.parseInt(String(y), 10);
  const [firstX, firstY, lastX, lastY] = range;
  const minX = Math.min(firstX, lastX);
  const maxX = Math.max(firstX, lastX);
  const minY = Math.min(firstY, lastY);
  const maxY = Math.max(firstY, lastY);
  // right under the normal Paste entry
  const pasteTransposedItem: JssMenuItem = {
    title: 'Paste transposed',
    onclick: (): void => {
      // from the right-click menu the clipboard has to be read: directly when the browser allows it, otherwise in a small
      // box to paste into (Ctrl/Cmd+Shift+V works without either)
      void readClipboardText().then(text => pasteTransposed(worksheet, clickedX, clickedY, text));
    },
  };
  const pasteIndex = items.findIndex(item => /^Paste\b/i.test(item.title ?? ''));
  if (pasteIndex >= 0) {
    // The grid's own Paste entry reads the clipboard directly and does nothing when the browser does not allow that;
    // it asks in the same small box instead.
    items[pasteIndex].onclick = (): void => {
      void readClipboardText().then(text => pasteTextAt(worksheet, clickedX, clickedY, text));
    };
    items.splice(pasteIndex + 1, 0, pasteTransposedItem);
  } else {
    items.push(pasteTransposedItem);
  }
  for (const item of items) {
    if (item.title === 'Delete selected rows' && maxY > minY && clickedY >= minY && clickedY <= maxY) {
      item.onclick = (): void => worksheet.deleteRow(minY, maxY - minY + 1);
    } else if (item.title === 'Delete selected columns' && maxX > minX && clickedX >= minX && clickedX <= maxX) {
      item.onclick = (): void => worksheet.deleteColumn(minX, maxX - minX + 1);
    }
  }
  return items;
};

export interface SpreadsheetData {
  /** Array-of-arrays with raw values/formulas as entered by the user. */
  data: AOA;
  /**
   * Values last rendered into the main editor. This lets us distinguish a
   * computed formula result from a cell that was edited directly in TinyMCE.
   */
  displayData?: AOA;
  cols: number;
  rows: number;
  kind?: SpreadsheetKind;
  caption?: string;
  plateSize?: number;
  /** Named colour groups of a well plate; a well belongs to the group whose colour is its cell background. */
  plateGroups?: Array<{ name: string; color: string }>;
  /** How a well plate is shown in the text and on view pages; the compact plate unless set to 'sheet'. */
  plateView?: 'plate' | 'sheet';
  /** The table that belongs to a plate: one row per well (keyed by well name such as A1), one column per condition. */
  plateTable?: { columns: string[]; rows: Record<string, string[]> };
  /** The table column the wells are coloured by (a dynamic group); unset when the groups are coloured by hand. */
  plateGroupBy?: string;
  /** The plate table as last edited in the spreadsheet popup (formulas included); plateTable holds its results. */
  plateTableSource?: string[][];
  /** The table column whose value is written into each well's cell (the text the spreadsheet view shows). */
  plateLabelBy?: string;
  /** Inline styles keyed by spreadsheet coordinates such as A1 or C4. */
  cellStyles?: CellStyles;
  /** Explicit data-row heights in pixels, keyed by zero-based row index. */
  rowHeights?: RowHeights;
  /** Explicit data-column widths in pixels, keyed by zero-based column index. */
  colWidths?: ColWidths;
  /** Preserved TinyMCE formatting on the generated table and caption. */
  tableStyle?: string;
  captionStyle?: string;
  tableBorder?: number;
  /** Appearance used by this table; explicit cellStyles always take precedence. */
  appearance?: SpreadsheetAppearance;
}

interface WellPlatePreset {
  wells: number;
  rows: number;
  cols: number;
}

export const WELL_PLATE_PRESETS: WellPlatePreset[] = [
  { wells: 6, rows: 2, cols: 3 },
  { wells: 12, rows: 3, cols: 4 },
  { wells: 24, rows: 4, cols: 6 },
  { wells: 48, rows: 6, cols: 8 },
  { wells: 96, rows: 8, cols: 12 },
  { wells: 384, rows: 16, cols: 24 },
];

const DEFAULT_COLS = 6;
const DEFAULT_ROWS = 5;
// The most rows or columns a spreadsheet can have. A well plate's table has a row for every well and a header (385 for
// a 384-well plate), so the old limit of 50 cut those tables short.
const MAX_DIMENSION = 400;

// The grid's hidden keyboard input (.jss_textarea) can sit far above or below the visible part of the page; a plain
// focus() scrolls the page to it, which threw the reader away from the table they were typing in. Focusing it must
// never scroll.
const nativeTextAreaFocus = HTMLTextAreaElement.prototype.focus;
HTMLTextAreaElement.prototype.focus = function focusWithoutScrollingGridInput(this: HTMLTextAreaElement, options?: FocusOptions): void {
  const keepsPage = this.classList.contains('jss_textarea') || this.classList.contains('elabftw-spreadsheet-rescue-input');
  nativeTextAreaFocus.call(this, keepsPage ? { ...options, preventScroll: true } : options);
};
// Typing into a focused textarea makes the browser scroll the page to its caret, and the grid's hidden input can be
// hundreds of pixels away from the visible cell: the first typed character threw the page to it. Text keys pressed
// in the grid keep the page where it was.
const GRID_FOCUS_SELECTOR = '.jss_textarea, .jss_container, .elabftw-spreadsheet-readonly-view, .elabftw-spreadsheet-rescue-input';
let gridTextKey: { x: number; y: number; at: number } | null = null;
// While keys keep coming the position from the first one is kept: a later key can arrive after the browser has
// already scrolled, and remembering that position would pin the page to the wrong place.
const rememberGridTextPosition = (): void => {
  const now = performance.now();
  if (gridTextKey && now - gridTextKey.at <= 600) {
    gridTextKey.at = now;
    return;
  }
  gridTextKey = { x: window.scrollX, y: window.scrollY, at: now };
};
document.addEventListener('keydown', event => {
  const target = event.target;
  const isText = event.key.length === 1 || event.key === 'Backspace' || event.key === 'Delete';
  if (target instanceof Element && target.closest(GRID_FOCUS_SELECTOR) && isText && !event.ctrlKey && !event.metaKey) {
    rememberGridTextPosition();
  }
}, true);
// text that arrives without a key press (input methods, dictation, pasted keystrokes) scrolls the same way
document.addEventListener('beforeinput', event => {
  const target = event.target;
  if (target instanceof Element && target.closest(GRID_FOCUS_SELECTOR)) {
    rememberGridTextPosition();
  }
}, true);
window.addEventListener('scroll', () => {
  if (!gridTextKey || performance.now() - gridTextKey.at > 600) return;
  const active = document.activeElement;
  if (active instanceof Element && active.closest(GRID_FOCUS_SELECTOR) && Math.abs(window.scrollY - gridTextKey.y) > 2) {
    window.scrollTo(gridTextKey.x, gridTextKey.y);
  }
}, true);
const MAX_TABLE_BORDER = 20;
const MIN_DATA_ROW_HEIGHT = 20;
const MAX_DATA_ROW_HEIGHT = 500;
const MIN_DATA_COL_WIDTH = 40;
const MAX_DATA_COL_WIDTH = 800;
const DEFAULT_DATA_COL_WIDTH = 100;
const MIN_ROW_INDEX_WIDTH = 28;
const MAX_ROW_INDEX_WIDTH = 120;
const MIN_COLUMN_INDEX_HEIGHT = 24;
const MAX_COLUMN_INDEX_HEIGHT = 80;
const PDF_PRIVATE_USE_ASCII_OFFSET = 0xFFFE3;
const DEFAULT_TABLE_STYLE = 'min-width:25%';
const DEFAULT_APPEARANCE: SpreadsheetAppearance = {
  borderWidth: 1,
  borderColor: '#ced4da',
  cellColor: '#ffffff',
  cellPadding: 8,
  alternateRows: true,
  alternateRowColor: '#f6f7f8',
  alternateColumns: false,
  alternateColumnColor: '#eef6f7',
  tableWidth: 0,
  tableAlignment: 'left',
  tableBorderWidth: 1,
  tableBorderStyle: 'solid',
  tableBorderColor: '#ced4da',
  tableBackgroundColor: '#ffffff',
  tableNoBackground: true,
  tableCellSpacing: 0,
  rowIndexWidth: 42,
  columnIndexHeight: 30,
};
const PRESERVED_STYLE_PROPERTIES = new Set([
  'background-color',
  'border',
  'border-bottom',
  'border-bottom-color',
  'border-bottom-style',
  'border-bottom-width',
  'border-color',
  'border-left',
  'border-left-color',
  'border-left-style',
  'border-left-width',
  'border-right',
  'border-right-color',
  'border-right-style',
  'border-right-width',
  'border-style',
  'border-top',
  'border-top-color',
  'border-top-style',
  'border-top-width',
  'border-width',
  'color',
  'font-family',
  'font-size',
  'font-style',
  'font-variant',
  'font-weight',
  'height',
  'line-height',
  'padding',
  'padding-bottom',
  'padding-left',
  'padding-right',
  'padding-top',
  'text-align',
  // text-decoration is a shorthand -- CSSStyleDeclaration.item() (used by
  // sanitizeStyle below) enumerates it back as its own longhand
  // sub-properties, not the shorthand name itself, once it's been set via
  // style.setProperty('text-decoration', ...) (as updateQuickStyleProperty
  // does for the underline toggle). Without these also allow-listed,
  // sanitizeStyle silently dropped every one of them, stripping the
  // underline back out right after applying it -- bold/italic have no such
  // shorthand-vs-longhand split and were never affected.
  'text-decoration',
  'text-decoration-line',
  'text-decoration-style',
  'text-decoration-color',
  'text-decoration-thickness',
  'vertical-align',
  'white-space',
  'width',
]);
// Same whitelist as PRESERVED_STYLE_PROPERTIES, minus sizing -- used only
// for an external (non-elabftw) clipboard paste. width/height are kept in
// the main whitelist for this app's own rich copy-paste, where a cell
// deliberately sized via this editor's own format controls should keep
// that size when copied elsewhere -- but Word/Excel/Sheets encode a
// column's source-app layout through those exact same properties, not
// anything the person pasting actually asked to preserve. See
// stripSizingProperties' own call site in parseClipboardHtmlTable.
// Padding and line-height are source-app layout too (Excel/Sheets/Word cells carry tight padding of their own),
// so keeping them made pasted rows shorter than those of a freshly inserted spreadsheet, which uses the
// appearance's cell padding.
// vertical-align too: pasted values are centred vertically like everywhere else, whatever the source app used
const EXTERNAL_PASTE_SIZING_PROPERTIES = new Set(['width', 'height', 'line-height', 'vertical-align']);
const EXTERNAL_PASTE_STYLE_PROPERTIES = new Set(
  Array.from(PRESERVED_STYLE_PROPERTIES).filter(property => (
    !EXTERNAL_PASTE_SIZING_PROPERTIES.has(property) && !property.startsWith('padding')
  )),
);
function stripSizingProperties(style: string | undefined): string | undefined {
  return sanitizeStyle(style, EXTERNAL_PASTE_STYLE_PROPERTIES);
}
const PRESERVED_TABLE_STYLE_PROPERTIES = new Set([
  ...PRESERVED_STYLE_PROPERTIES,
  'border-collapse',
  'border-spacing',
  'margin-left',
  'margin-right',
  'min-width',
]);
const PRESERVED_PDF_TEXT_STYLE_PROPERTIES = new Set([
  'background-color',
  'border',
  'border-bottom',
  'border-bottom-color',
  'border-bottom-style',
  'border-bottom-width',
  'border-color',
  'border-left',
  'border-left-color',
  'border-left-style',
  'border-left-width',
  'border-right',
  'border-right-color',
  'border-right-style',
  'border-right-width',
  'border-style',
  'border-top',
  'border-top-color',
  'border-top-style',
  'border-top-width',
  'border-width',
  'color',
  'font-family',
  'font-size',
  'font-style',
  'font-variant',
  'font-weight',
  'line-height',
  'text-align',
  'text-decoration',
  'text-decoration-line',
  'text-decoration-style',
  'text-decoration-color',
  'text-decoration-thickness',
  'vertical-align',
]);

function normalizeColor(value: unknown, fallback: string): string {
  return typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value)
    ? value.toLowerCase()
    : fallback;
}

function normalizeInteger(value: unknown, fallback: number, min: number, max: number): number {
  return typeof value === 'number' && Number.isInteger(value)
    ? Math.max(min, Math.min(max, value))
    : fallback;
}

function normalizeCellDefaults(
  candidate?: Partial<SpreadsheetCellDefaults>,
): SpreadsheetCellDefaults | undefined {
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return undefined;
  const borderStyles = new Set<SpreadsheetCellDefaults['borderStyle']>([
    'solid',
    'dashed',
    'dotted',
    'double',
    'none',
  ]);
  const fontFamilies = new Set([
    '',
    'Arial, sans-serif',
    'Verdana, sans-serif',
    'Georgia, serif',
    '\'Times New Roman\', serif',
    '\'Courier New\', monospace',
  ]);
  const textAlignments = new Set<SpreadsheetCellDefaults['textAlign']>([
    '',
    'left',
    'center',
    'right',
    'justify',
  ]);
  const verticalAlignments = new Set<SpreadsheetCellDefaults['verticalAlign']>([
    '',
    'top',
    'middle',
    'bottom',
  ]);
  return {
    backgroundColor: candidate.backgroundColor === null
      ? null
      : normalizeColor(candidate.backgroundColor, DEFAULT_APPEARANCE.cellColor),
    borderColor: normalizeColor(candidate.borderColor, DEFAULT_APPEARANCE.borderColor),
    borderStyle: candidate.borderStyle && borderStyles.has(candidate.borderStyle)
      ? candidate.borderStyle
      : 'solid',
    borderWidth: normalizeInteger(
      candidate.borderWidth,
      DEFAULT_APPEARANCE.borderWidth,
      0,
      MAX_TABLE_BORDER,
    ),
    fontFamily: typeof candidate.fontFamily === 'string'
      && fontFamilies.has(candidate.fontFamily)
      ? candidate.fontFamily
      : '',
    fontSize: normalizeInteger(candidate.fontSize, 12, 6, 72),
    bold: candidate.bold === true,
    italic: candidate.italic === true,
    underline: candidate.underline === true,
    textColor: candidate.textColor === null
      ? null
      : normalizeColor(candidate.textColor, '#212529'),
    textAlign: candidate.textAlign && textAlignments.has(candidate.textAlign)
      ? candidate.textAlign
      : '',
    verticalAlign: candidate.verticalAlign
      && verticalAlignments.has(candidate.verticalAlign)
      ? candidate.verticalAlign
      : '',
  };
}

function normalizeAppearance(
  candidate?: Partial<SpreadsheetAppearance>,
): SpreadsheetAppearance {
  const borderWidth = normalizeInteger(
    candidate?.borderWidth,
    DEFAULT_APPEARANCE.borderWidth,
    0,
    MAX_TABLE_BORDER,
  );
  const tableAlignments = new Set<SpreadsheetAppearance['tableAlignment']>([
    'left',
    'center',
    'right',
  ]);
  const tableBorderStyles = new Set<SpreadsheetAppearance['tableBorderStyle']>([
    'solid',
    'dashed',
    'dotted',
    'double',
    'none',
  ]);
  return {
    borderWidth,
    borderColor: normalizeColor(candidate?.borderColor, DEFAULT_APPEARANCE.borderColor),
    cellColor: normalizeColor(candidate?.cellColor, DEFAULT_APPEARANCE.cellColor),
    cellPadding: normalizeInteger(
      candidate?.cellPadding,
      DEFAULT_APPEARANCE.cellPadding,
      0,
      50,
    ),
    alternateRows: typeof candidate?.alternateRows === 'boolean'
      ? candidate.alternateRows
      : DEFAULT_APPEARANCE.alternateRows,
    alternateRowColor: normalizeColor(
      candidate?.alternateRowColor,
      DEFAULT_APPEARANCE.alternateRowColor,
    ),
    alternateColumns: typeof candidate?.alternateColumns === 'boolean'
      ? candidate.alternateColumns
      : DEFAULT_APPEARANCE.alternateColumns,
    alternateColumnColor: normalizeColor(
      candidate?.alternateColumnColor,
      DEFAULT_APPEARANCE.alternateColumnColor,
    ),
    tableWidth: normalizeInteger(
      candidate?.tableWidth,
      DEFAULT_APPEARANCE.tableWidth,
      0,
      100,
    ),
    tableAlignment: candidate?.tableAlignment
      && tableAlignments.has(candidate.tableAlignment)
      ? candidate.tableAlignment
      : DEFAULT_APPEARANCE.tableAlignment,
    tableBorderWidth: normalizeInteger(
      candidate?.tableBorderWidth,
      candidate?.borderWidth ?? DEFAULT_APPEARANCE.tableBorderWidth,
      0,
      MAX_TABLE_BORDER,
    ),
    tableBorderStyle: candidate?.tableBorderStyle
      && tableBorderStyles.has(candidate.tableBorderStyle)
      ? candidate.tableBorderStyle
      : DEFAULT_APPEARANCE.tableBorderStyle,
    tableBorderColor: normalizeColor(
      candidate?.tableBorderColor,
      candidate?.borderColor ?? DEFAULT_APPEARANCE.tableBorderColor,
    ),
    tableBackgroundColor: normalizeColor(
      candidate?.tableBackgroundColor,
      DEFAULT_APPEARANCE.tableBackgroundColor,
    ),
    tableNoBackground: typeof candidate?.tableNoBackground === 'boolean'
      ? candidate.tableNoBackground
      : DEFAULT_APPEARANCE.tableNoBackground,
    tableCellSpacing: normalizeInteger(
      candidate?.tableCellSpacing,
      DEFAULT_APPEARANCE.tableCellSpacing,
      0,
      50,
    ),
    rowIndexWidth: normalizeInteger(
      candidate?.rowIndexWidth,
      DEFAULT_APPEARANCE.rowIndexWidth,
      MIN_ROW_INDEX_WIDTH,
      MAX_ROW_INDEX_WIDTH,
    ),
    columnIndexHeight: normalizeInteger(
      candidate?.columnIndexHeight,
      DEFAULT_APPEARANCE.columnIndexHeight,
      MIN_COLUMN_INDEX_HEIGHT,
      MAX_COLUMN_INDEX_HEIGHT,
    ),
    cellStyle: normalizeCellDefaults(candidate?.cellStyle),
  };
}

function parseStoredAppearance(value?: string): SpreadsheetAppearance | null {
  if (!value) return null;
  try {
    const candidate = JSON.parse(value) as Partial<SpreadsheetAppearance>;
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return null;
    return normalizeAppearance(candidate);
  } catch {
    return null;
  }
}

// A stored default cell padding below this leaves the text touching the cell edges (a default saved by an older version,
// or with the padding box left at 0): never a padding anyone chose for every new sheet, so new and pasted sheets get the
// built-in padding instead. A sheet that already exists keeps its own padding, and the padding box still takes 0 per sheet.
const MIN_STORED_DEFAULT_CELL_PADDING = 4;

function getEffectiveAppearanceDefaults(): SpreadsheetAppearance {
  const defaultsElement = document.getElementById('spreadsheet-appearance-defaults');
  const chosen = parseStoredAppearance(defaultsElement?.dataset.notebook)
    ?? parseStoredAppearance(defaultsElement?.dataset.user)
    ?? { ...DEFAULT_APPEARANCE };
  if (chosen.cellPadding < MIN_STORED_DEFAULT_CELL_PADDING) chosen.cellPadding = DEFAULT_APPEARANCE.cellPadding;
  return chosen;
}

export function encodeSpreadsheetData(sd: SpreadsheetData): string {
  return btoa(unescape(encodeURIComponent(JSON.stringify(sd))));
}

export function decodeSpreadsheetData(encoded: string): SpreadsheetData {
  try {
    const parsed = JSON.parse(decodeURIComponent(escape(atob(encoded)))) as Partial<SpreadsheetData>;
    return normalizeSpreadsheetData(parsed);
  } catch {
    return emptySpreadsheetData();
  }
}

export function emptySpreadsheetData(
  cols = DEFAULT_COLS,
  rows = DEFAULT_ROWS,
  kind: SpreadsheetKind = 'standard',
  caption = '',
): SpreadsheetData {
  const safeCols = clampDimension(cols, DEFAULT_COLS);
  const safeRows = clampDimension(rows, DEFAULT_ROWS);
  return {
    data: createEmptyData(safeRows, safeCols),
    cols: safeCols,
    rows: safeRows,
    kind,
    caption,
  };
}

export function createNotebookSpreadsheetData(): SpreadsheetData {
  const data = createEmptyData(9, 5);
  data[0] = ['Sample', 'Condition', 'Replicate', 'Result', 'Notes'];
  return {
    data,
    cols: 5,
    rows: 9,
    kind: 'notebook',
    caption: 'Untitled data table',
  };
}

export function createWellPlateSpreadsheetData(wells: number): SpreadsheetData {
  const preset = WELL_PLATE_PRESETS.find(candidate => candidate.wells === wells)
    ?? WELL_PLATE_PRESETS.find(candidate => candidate.wells === 96);
  return {
    ...emptySpreadsheetData(preset.cols, preset.rows, 'well-plate', `${preset.wells}-well plate`),
    plateSize: preset.wells,
    // Every plate comes with its table (one row per well, listed in the Table tab) to fill in.
    plateTable: { columns: ['Sample', 'Condition'], rows: {} },
  };
}

const isBlank = (value: unknown): boolean => value === '' || value === null || value === undefined;

function usedExtent(data: AOA): { rows: number; cols: number; filled: number } {
  let rows = 0;
  let cols = 0;
  let filled = 0;
  data.forEach((row, rowIndex) => (row ?? []).forEach((value, colIndex) => {
    if (isBlank(value)) return;
    filled++;
    rows = Math.max(rows, rowIndex + 1);
    cols = Math.max(cols, colIndex + 1);
  }));
  return { rows, cols, filled };
}

/** A plate-shaped sheet: which plate it is and whether its first row and column are the labels (A, B, C... and 1, 2, 3...). */
export interface PlateMatch {
  wells: number;
  /** 1 when the first row and column hold plate labels; they are dropped when converting. */
  offset: 0 | 1;
}

const hasPlateLabels = (data: AOA, rows: number, cols: number): boolean => {
  for (let row = 1; row < rows; row++) {
    if (String(data[row]?.[0] ?? '').trim().toUpperCase() !== String.fromCharCode(64 + row)) return false;
  }
  for (let col = 1; col < cols; col++) {
    if (String(data[0]?.[col] ?? '').trim() !== String(col)) return false;
  }
  return true;
};

/**
 * The plate a plain sheet is the exact shape of, or null. Looked at: the sheet's own size (a sheet resized to a plate counts), then the
 * used range (so empty trailing rows and columns do not matter); each plain, and with a label row and column.
 */
export function detectWellPlate(source: SpreadsheetData): PlateMatch | null {
  const extent = usedExtent(source.data);
  const shapes = [[source.rows, source.cols], [extent.rows, extent.cols]];
  for (const [rows, cols] of shapes) {
    if (rows < 2 || cols < 2) continue;
    const labelled = WELL_PLATE_PRESETS.find(preset => preset.rows === rows - 1 && preset.cols === cols - 1);
    if (labelled && hasPlateLabels(source.data, rows, cols) && extent.rows <= rows && extent.cols <= cols) {
      return { wells: labelled.wells, offset: 1 };
    }
  }
  for (const [rows, cols] of shapes) {
    const plain = WELL_PLATE_PRESETS.find(preset => preset.rows === rows && preset.cols === cols);
    if (plain && extent.rows <= rows && extent.cols <= cols) return { wells: plain.wells, offset: 0 };
  }
  return null;
}

/**
 * A plain spreadsheet that has the shape of a plate (see detectWellPlate) as a well plate: the cell in row r, column c becomes
 * the well in plate row r (A, B, ...) and plate column c (1, 2, ...), so formulas keep working. With labels (offset 1) the
 * label row and column are dropped and everything moves up and left by one. Values and cell formatting stay; column widths
 * and row heights are reset to the plate's.
 */
export function convertSpreadsheetToWellPlate(source: SpreadsheetData, match: PlateMatch, computed?: AOA): SpreadsheetData {
  const plate = createWellPlateSpreadsheetData(match.wells);
  const { offset } = match;
  const data = Array.from({ length: plate.rows }, (_, row) => Array.from({ length: plate.cols }, (__, col) => {
    const value = source.data[row + offset]?.[col + offset];
    if (value === null || value === undefined) return '';
    // the cells move up and left by the dropped labels: the references of a formula move with them
    return offset > 0 && typeof value === 'string' && value.startsWith('=') ? shiftFormulaReferences(value, -offset, -offset, true) : value;
  }));
  // The plate's table (its Table tab, and the table under the plate on view pages) has a row per well: every filled cell is its well's
  // "Sample" (the result of a formula, not the formula), so the values show there as well as in the wells.
  const tableRows: Record<string, string[]> = {};
  data.forEach((cells, row) => cells.forEach((value, col) => {
    const shown = computed?.[row + offset]?.[col + offset];
    const text = String(isBlank(shown) ? value : shown).trim();
    if (text !== '') tableRows[`${String.fromCharCode(65 + row)}${col + 1}`] = [text];
  }));
  const cellStyles: CellStyles = {};
  Object.entries(source.cellStyles ?? {}).forEach(([name, style]) => {
    const at = coordinatesFromCellName(name);
    if (!at || at.row < offset || at.col < offset) return;
    const row = at.row - offset;
    const col = at.col - offset;
    if (row < plate.rows && col < plate.cols) cellStyles[`${colLabel(col)}${row + 1}`] = style;
  });
  return normalizeSpreadsheetData({
    ...plate,
    data,
    caption: source.caption && source.caption !== '' ? source.caption : plate.caption,
    plateTable: { columns: ['Sample'], rows: tableRows },
    cellStyles: Object.keys(cellStyles).length > 0 ? cellStyles : undefined,
    appearance: source.appearance,
    tableStyle: source.tableStyle,
    captionStyle: source.captionStyle,
    tableBorder: source.tableBorder,
    // the typed contents are what the user has: show them in the sheet view rather than as an empty-looking plate
    plateView: usedExtent(data).filled > 0 ? 'sheet' : undefined,
  });
}

export function normalizeSpreadsheetData(candidate: Partial<SpreadsheetData>): SpreadsheetData {
  const candidateData = Array.isArray(candidate.data) ? candidate.data : [[]];
  const dataRows = candidateData.length;
  const dataCols = candidateData.reduce(
    (maximum, row) => Math.max(maximum, Array.isArray(row) ? row.length : 0),
    0,
  );
  // Prefer the actual grid dimensions when they are larger than stale stored
  // metadata. This can happen after jspreadsheet inserts rows or columns.
  const rows = clampDimension(Math.max(candidate.rows ?? 0, dataRows), DEFAULT_ROWS);
  const cols = clampDimension(Math.max(candidate.cols ?? 0, dataCols), DEFAULT_COLS);
  const kind: SpreadsheetKind = candidate.kind === 'notebook' || candidate.kind === 'well-plate'
    ? candidate.kind
    : 'standard';
  return {
    data: resizeData(candidateData, rows, cols),
    displayData: Array.isArray(candidate.displayData)
      ? resizeData(candidate.displayData, rows, cols)
      : undefined,
    rows,
    cols,
    kind,
    caption: typeof candidate.caption === 'string' ? candidate.caption : '',
    plateSize: kind === 'well-plate' && Number.isInteger(candidate.plateSize)
      ? candidate.plateSize
      : undefined,
    plateGroups: kind === 'well-plate' && Array.isArray(candidate.plateGroups)
      ? candidate.plateGroups
        .filter(group => group && typeof group.name === 'string' && typeof group.color === 'string')
        .slice(0, 40)
        .map(group => ({ name: group.name.slice(0, 60), color: group.color.slice(0, 32) }))
      : undefined,
    plateView: kind === 'well-plate' && candidate.plateView === 'sheet' ? 'sheet' : undefined,
    plateTable: kind === 'well-plate' ? normalizePlateTable(candidate.plateTable) : undefined,
    plateGroupBy: kind === 'well-plate' && typeof candidate.plateGroupBy === 'string' && candidate.plateGroupBy !== ''
      ? candidate.plateGroupBy.slice(0, 60)
      : undefined,
    plateTableSource: kind === 'well-plate' && Array.isArray(candidate.plateTableSource)
      ? candidate.plateTableSource.slice(0, 2001).map(row => (Array.isArray(row) ? row.slice(0, 41).map(cell => String(cell ?? '').slice(0, 500)) : []))
      : undefined,
    plateLabelBy: kind === 'well-plate' && typeof candidate.plateLabelBy === 'string' && candidate.plateLabelBy !== ''
      ? candidate.plateLabelBy.slice(0, 60)
      : undefined,
    cellStyles: normalizeCellStyles(candidate.cellStyles, rows, cols),
    rowHeights: normalizeRowHeights(candidate.rowHeights, rows),
    colWidths: normalizeColWidths(candidate.colWidths, cols),
    tableStyle: sanitizeStyle(candidate.tableStyle, PRESERVED_TABLE_STYLE_PROPERTIES),
    captionStyle: sanitizeStyle(candidate.captionStyle, PRESERVED_STYLE_PROPERTIES),
    tableBorder: Number.isInteger(candidate.tableBorder)
      ? Math.max(0, Math.min(MAX_TABLE_BORDER, candidate.tableBorder))
      : undefined,
    appearance: candidate.appearance
      ? normalizeAppearance(candidate.appearance)
      : undefined,
  };
}

function normalizePlateTable(candidate: unknown): SpreadsheetData['plateTable'] {
  const table = candidate as { columns?: unknown; rows?: unknown } | null | undefined;
  if (!table || typeof table !== 'object' || !Array.isArray(table.columns)) return undefined;
  const columns = table.columns.filter((name): name is string => typeof name === 'string').slice(0, 40).map(name => name.slice(0, 60));
  if (columns.length === 0) return undefined;
  const rows: Record<string, string[]> = {};
  Object.entries((table.rows && typeof table.rows === 'object' ? table.rows : {}) as Record<string, unknown>).slice(0, 2000).forEach(([well, cells]) => {
    if (Array.isArray(cells)) rows[well.slice(0, 8)] = columns.map((_, index) => String(cells[index] ?? '').slice(0, 500));
  });
  return { columns, rows };
}

function normalizeRowHeights(
  candidate: RowHeights | undefined,
  rows: number,
): RowHeights | undefined {
  if (!candidate || typeof candidate !== 'object') return undefined;
  const normalized: RowHeights = {};
  Object.entries(candidate).forEach(([rowKey, value]) => {
    const row = Number.parseInt(rowKey, 10);
    const height = Number(value);
    if (!Number.isInteger(row) || row < 0 || row >= rows || !Number.isFinite(height)) return;
    normalized[String(row)] = Math.max(
      MIN_DATA_ROW_HEIGHT,
      Math.min(MAX_DATA_ROW_HEIGHT, Math.round(height)),
    );
  });
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

function normalizeColWidths(
  candidate: ColWidths | undefined,
  cols: number,
): ColWidths | undefined {
  if (!candidate || typeof candidate !== 'object') return undefined;
  const normalized: ColWidths = {};
  Object.entries(candidate).forEach(([colKey, value]) => {
    const col = Number.parseInt(colKey, 10);
    const width = Number(value);
    if (!Number.isInteger(col) || col < 0 || col >= cols || !Number.isFinite(width)) return;
    normalized[String(col)] = Math.max(
      MIN_DATA_COL_WIDTH,
      Math.min(MAX_DATA_COL_WIDTH, Math.round(width)),
    );
  });
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

function clampDimension(value: number | undefined, fallback: number): number {
  if (!Number.isInteger(value)) return fallback;
  return Math.max(1, Math.min(MAX_DIMENSION, value));
}

function createEmptyData(rows: number, cols: number): AOA {
  return Array.from({ length: rows }, () => new Array(cols).fill(''));
}

function resizeData(data: AOA, rows: number, cols: number): AOA {
  return Array.from({ length: rows }, (_, rowIndex) => (
    Array.from({ length: cols }, (_, colIndex) => data[rowIndex]?.[colIndex] ?? '')
  ));
}

function parseDelimitedClipboard(text: string, delimiter: string): AOA {
  const rows: AOA = [];
  let row: CellValue[] = [];
  let value = '';
  let quoted = false;

  const pushValue = (): void => {
    row.push(value);
    value = '';
  };
  const pushRow = (): void => {
    pushValue();
    rows.push(row);
    row = [];
  };

  for (let index = 0; index < text.length; index++) {
    const character = text[index];
    if (character === '"') {
      if (quoted && text[index + 1] === '"') {
        value += '"';
        index++;
      } else if (quoted) {
        quoted = false;
      } else if (value === '') {
        quoted = !quoted;
      } else {
        value += character;
      }
    } else if (character === delimiter && !quoted) {
      pushValue();
    } else if ((character === '\n' || character === '\r') && !quoted) {
      if (character === '\r' && text[index + 1] === '\n') index++;
      pushRow();
    } else {
      value += character;
    }
  }
  pushRow();

  while (rows.length > 1 && rows.at(-1)?.every(cell => cell === '')) rows.pop();
  return rows;
}

function removeMarkdownSeparatorRow(rows: AOA): AOA {
  if (rows.length < 2) return rows;
  const isSeparator = rows[1].every(value => /^:?-{3,}:?$/.test(String(value).trim()));
  return isSeparator ? [rows[0], ...rows.slice(2)] : rows;
}

function normalizePipeDelimitedRows(rows: AOA): AOA {
  return rows.map(row => {
    const normalized = [...row];
    if (normalized[0] === '') normalized.shift();
    if (normalized.at(-1) === '') normalized.pop();
    return normalized;
  });
}

function isStructuredTable(rows: AOA, minimumRows = 2): boolean {
  const populatedRows = rows.filter(row => row.some(value => String(value).trim() !== ''));
  if (populatedRows.length < minimumRows) return false;
  const columnCounts = populatedRows.map(row => row.length);
  const firstCount = columnCounts[0];
  return firstCount >= 2 && columnCounts.every(count => count === firstCount);
}

function isPdfNumericValue(value: string): boolean {
  return /^[-+]?[$€£¥]?(?:\d+(?:[.,]\d+)?|[.,]\d+)(?:[%a-zµμ]+)?$/i.test(value);
}

/**
 * PDF viewers sometimes collapse every visual gap to one space. In that case
 * a multiword first column makes rows look ragged, but numeric result columns
 * at the right still provide a reliable boundary. Preserve the label as one
 * cell and split only the consistent numeric suffix.
 */
function parsePdfNumericSuffixTable(lines: string[]): AOA | null {
  if (lines.length < 3) return null;
  const tokenRows = lines.map(line => line.split(/\s+/).filter(Boolean));
  const suffixCounts = tokenRows.slice(1).map(row => {
    let count = 0;
    for (let index = row.length - 1; index >= 0; index--) {
      if (!isPdfNumericValue(row[index])) break;
      count++;
    }
    return count;
  });
  const frequencies = new Map<number, number>();
  suffixCounts.forEach(count => {
    if (count > 0) frequencies.set(count, (frequencies.get(count) ?? 0) + 1);
  });
  const suffixWidth = Array.from(frequencies.entries())
    .sort(([leftWidth, leftCount], [rightWidth, rightCount]) => (
      rightCount - leftCount || rightWidth - leftWidth
    ))[0]?.[0] ?? 0;
  const matchingDataRows = suffixCounts.filter(count => count >= suffixWidth).length;
  if (suffixWidth === 0 || matchingDataRows < 2
    || matchingDataRows / suffixCounts.length < 0.75
  ) {
    return null;
  }

  const normalized = tokenRows.map(row => {
    if (row.length < suffixWidth) return null;
    const splitAt = row.length - suffixWidth;
    return [row.slice(0, splitAt).join(' '), ...row.slice(splitAt)];
  });
  if (normalized.some(row => row === null)) return null;
  return normalized as AOA;
}

/**
 * Some PDF generators omit a usable ToUnicode font map and put copied ASCII
 * characters in Unicode's supplementary private-use area instead. One common
 * encoding maps printable ASCII to U+100003..U+100061 using a fixed offset.
 *
 * Decode only when the clipboard is clearly dominated by that exact pattern;
 * this keeps legitimate private-use icons and all ordinary Unicode untouched.
 */
export function normalizePdfPrivateUseText(plainText: string): string {
  let encodedCharacters = 0;
  let visibleCharacters = 0;

  for (const character of plainText) {
    if (!/\s/u.test(character)) visibleCharacters++;
    const codePoint = character.codePointAt(0);
    if (codePoint === undefined) continue;
    const decodedCodePoint = codePoint - PDF_PRIVATE_USE_ASCII_OFFSET;
    if (decodedCodePoint >= 0x20 && decodedCodePoint <= 0x7E) encodedCharacters++;
  }

  if (encodedCharacters < 4
    || encodedCharacters / Math.max(1, visibleCharacters) < 0.6
  ) {
    return plainText;
  }

  return decodePdfPrivateUseCharacters(plainText);
}

function decodePdfPrivateUseCharacters(text: string): string {
  return Array.from(text, character => {
    const codePoint = character.codePointAt(0);
    if (codePoint === undefined) return character;
    const decodedCodePoint = codePoint - PDF_PRIVATE_USE_ASCII_OFFSET;
    return decodedCodePoint >= 0x20 && decodedCodePoint <= 0x7E
      ? String.fromCodePoint(decodedCodePoint)
      : character;
  }).join('');
}

function getFlattenedClipboardValues(plainText: string): string[] | null {
  const values = normalizePdfPrivateUseText(plainText)
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .map(value => value.replace(/\u00a0/g, ' ').trim())
    .filter(Boolean);
  if (values.length < 4 || values.some(value => value.length > 200)) return null;

  const cellLikeValues = values.filter(value => value.split(/\s+/).length <= 6);
  const numericValues = values.filter(value => isPdfNumericValue(value));
  const listItems = values.filter(value => /^(?:[-*•]|\d+[.)])\s+/.test(value));
  if (cellLikeValues.length / values.length < 0.8
    || listItems.length / values.length >= 0.5
    || (numericValues.length < 2 && values.length < 8)
  ) {
    return null;
  }
  return values;
}

function clipboardValueType(value: string): 'date' | 'number' | 'text' {
  if (isPdfNumericValue(value)) return 'number';
  if (/^(?:\d{4}[-/.]\d{1,2}[-/.]\d{1,2}|\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4})$/.test(value)) {
    return 'date';
  }
  return 'text';
}

function suggestFlattenedClipboardColumns(values: string[]): number {
  const maximum = Math.min(12, Math.floor(values.length / 2));
  const candidates: Array<{ columns: number; score: number }> = [];
  for (let columns = 2; columns <= maximum; columns++) {
    const rows: string[][] = [];
    for (let index = 0; index < values.length; index += columns) {
      rows.push(values.slice(index, index + columns));
    }
    if (rows.length < 2) continue;
    const complete = values.length % columns === 0;
    const dataRows = rows.length >= 3 ? rows.slice(1) : rows;
    const fullDataRows = dataRows.filter(row => row.length === columns);
    if (fullDataRows.length === 0) continue;

    let columnConsistency = 0;
    for (let column = 0; column < columns; column++) {
      const counts = new Map<string, number>();
      fullDataRows.forEach(row => {
        const type = clipboardValueType(row[column]);
        counts.set(type, (counts.get(type) ?? 0) + 1);
      });
      columnConsistency += Math.max(...counts.values()) / fullDataRows.length;
    }
    columnConsistency /= columns;

    const signatures = fullDataRows.map(row => row.map(clipboardValueType).join('|'));
    const signatureCounts = new Map<string, number>();
    signatures.forEach(signature => {
      signatureCounts.set(signature, (signatureCounts.get(signature) ?? 0) + 1);
    });
    const signatureConsistency = Math.max(...signatureCounts.values()) / signatures.length;
    const header = rows[0];
    const headerTextRatio = header.filter(value => clipboardValueType(value) === 'text').length
      / header.length;
    const dataValues = fullDataRows.flat();
    const dataNumericRatio = dataValues.filter(value => clipboardValueType(value) !== 'text').length
      / dataValues.length;
    const balance = Math.abs(Math.log(rows.length / columns));
    const score = (complete ? 2 : 0)
      + columnConsistency
      + (signatureConsistency * 1.5)
      + (headerTextRatio * dataNumericRatio * 1.5)
      - (balance * 0.1)
      - (columns > 8 ? (columns - 8) * 0.15 : 0);
    candidates.push({ columns, score });
  }
  candidates.sort((left, right) => right.score - left.score || left.columns - right.columns);
  return candidates[0]?.columns ?? 2;
}

/**
 * Detect PDF clipboard data where every cell was flattened onto its own line.
 * Because such clipboard text has no row delimiters, callers should let the
 * user confirm the suggested number of columns before inserting it.
 */
export function getFlattenedClipboardSuggestion(
  plainText: string,
): FlattenedClipboardSuggestion | null {
  const values = getFlattenedClipboardValues(plainText);
  if (!values) return null;
  const columns = suggestFlattenedClipboardColumns(values);
  return {
    cells: values.length,
    columns,
    rows: Math.ceil(values.length / columns),
  };
}

export function spreadsheetFromFlattenedClipboard(
  plainText: string,
  requestedColumns: number,
  html = '',
): SpreadsheetData | null {
  const values = getFlattenedClipboardValues(plainText);
  if (!values) return null;
  const columns = Math.min(MAX_DIMENSION, Math.max(2, Math.round(requestedColumns)));
  const rows = Math.min(MAX_DIMENSION, Math.ceil(values.length / columns));
  const data: AOA = Array.from({ length: rows }, (_, row) => (
    Array.from({ length: columns }, (_, column) => values[(row * columns) + column] ?? '')
  ));
  return {
    data,
    rows,
    cols: columns,
    kind: 'standard',
    caption: '',
    cellStyles: getClipboardRichTextStyles(html, data),
    appearance: getEffectiveAppearanceDefaults(),
  };
}

function parseStructuredPlainText(plainText: string): AOA | null {
  const text = plainText.replace(/^\uFEFF/, '');
  if (!text.trim()) return null;

  // Tabs are an explicit table signal used by Excel, LibreOffice and many PDF readers.
  if (text.includes('\t')) return parseDelimitedClipboard(text, '\t');

  const candidates = [',', ';', '|']
    .filter(delimiter => text.includes(delimiter))
    .map(delimiter => {
      let rows = parseDelimitedClipboard(text, delimiter);
      if (delimiter === '|') rows = removeMarkdownSeparatorRow(normalizePipeDelimitedRows(rows));
      return rows;
    })
    .filter(rows => isStructuredTable(rows));
  if (candidates.length > 0) {
    return candidates.reduce((best, candidate) => (
      candidate[0].length > best[0].length ? candidate : best
    ));
  }

  // PDF text extraction commonly represents column boundaries as repeated spaces.
  const lines = text
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean);
  const spacedRows = lines.map(line => line.split(/\s{2,}/));
  if (isStructuredTable(spacedRows)) return spacedRows;

  // Blank cells and wrapped labels can make PDF rows slightly ragged even
  // when most rows retain repeated-space column separators. The spreadsheet
  // normalizer pads the shorter rows after this explicit whitespace signal.
  const spacedDataRows = spacedRows.filter(row => row.length >= 2);
  if (spacedDataRows.length >= 2 && spacedDataRows.length / spacedRows.length >= 0.75) {
    return spacedRows;
  }

  // Some PDF viewers collapse visual column gaps to a single space. Treat
  // consistently shaped, data-heavy lines as a table while avoiding ordinary
  // prose, which rarely has the same number of tokens on three or more lines.
  const singleSpaceRows = lines.map(line => line.split(/\s+/));
  if (isStructuredTable(singleSpaceRows, 3)) {
    const values = singleSpaceRows.flat();
    const numericValues = values.filter(value => isPdfNumericValue(value));
    if (numericValues.length / values.length >= 0.25) return singleSpaceRows;
  }
  return parsePdfNumericSuffixTable(lines);
}

function getClipboardStyleRules(clipboardDocument: Document): ClipboardStyleRule[] {
  const rules: ClipboardStyleRule[] = [];
  clipboardDocument.querySelectorAll('style').forEach(styleElement => {
    const css = (styleElement.textContent ?? '').replace(/\/\*[\s\S]*?\*\//g, '');
    const rulePattern = /([^{}]+)\{([^{}]*)\}/g;
    let match: RegExpExecArray | null;
    while ((match = rulePattern.exec(css)) !== null) {
      const selectors = match[1]
        .split(',')
        .map(selector => selector.trim())
        .filter(selector => selector !== '' && !selector.startsWith('@'));
      if (selectors.length > 0) {
        rules.push({ selectors, declarations: match[2] });
      }
    }
  });
  return rules;
}

function getClipboardElementCandidateStyle(
  element: Element,
  rules: ClipboardStyleRule[],
): CSSStyleDeclaration {
  const candidate = document.createElement('span').style;
  rules.forEach(rule => {
    const matches = rule.selectors.some(selector => {
      try {
        return element.matches(selector);
      } catch {
        return false;
      }
    });
    if (matches) candidate.cssText += `;${rule.declarations}`;
  });
  candidate.cssText += `;${element.getAttribute('style') ?? ''}`;
  if (element.tagName === 'FONT') {
    const color = element.getAttribute('color');
    const family = element.getAttribute('face');
    const size = element.getAttribute('size');
    if (color) candidate.color = color;
    if (family) candidate.fontFamily = family;
    if (size && /^\d+(?:\.\d+)?(?:pt|px|em|rem|%)$/i.test(size)) candidate.fontSize = size;
  }
  if (element.matches('b, strong')) candidate.fontWeight = 'bold';
  if (element.matches('i, em')) candidate.fontStyle = 'italic';
  if (element.matches('u')) candidate.textDecoration = 'underline';
  const backgroundAttribute = element.getAttribute('bgcolor');
  if (backgroundAttribute) candidate.backgroundColor = backgroundAttribute;
  const alignAttribute = element.getAttribute('align');
  if (alignAttribute && /^(?:left|center|right|justify)$/i.test(alignAttribute)) {
    candidate.textAlign = alignAttribute;
  }
  return candidate;
}

function getClipboardCellStyle(
  cell: HTMLTableCellElement,
  rules: ClipboardStyleRule[],
): string | undefined {
  const style = document.createElement('span').style;
  const inheritedProperties = [
    'color',
    'font-family',
    'font-size',
    'font-style',
    'font-weight',
    'text-align',
    'text-decoration',
    'vertical-align',
    'white-space',
  ];
  const applyElementStyle = (element: Element | null, inheritedOnly = false): void => {
    if (!element) return;
    const candidate = getClipboardElementCandidateStyle(element, rules);

    if (inheritedOnly) {
      inheritedProperties.forEach(property => {
        const value = candidate.getPropertyValue(property);
        if (value) style.setProperty(property, value);
      });
      return;
    }
    style.cssText += `;${candidate.cssText}`;
  };

  // Excel commonly declares its base font on body or a wrapper and overrides
  // only selected cells. Walk the complete cascade so cells without a local
  // font do not fall back to the notebook font and look inconsistent.
  const table = cell.closest('table');
  const ancestors: Element[] = [];
  let ancestor: Element | null = cell;
  while (ancestor) {
    ancestors.unshift(ancestor);
    ancestor = ancestor.parentElement;
  }
  ancestors.forEach(element => {
    const belongsToTable = Boolean(table && (element === table || table.contains(element)));
    applyElementStyle(element, !belongsToTable);
  });

  // A cell can contain several nested wrappers. Follow the first visible text
  // run from the cell towards the leaf so its effective font wins in the same
  // order as the browser's CSS cascade.
  const walker = cell.ownerDocument.createTreeWalker(cell, 4);
  let textNode = walker.nextNode();
  while (textNode && !textNode.textContent?.trim()) textNode = walker.nextNode();
  const nestedElements: Element[] = [];
  let nested = textNode?.parentElement ?? null;
  while (nested && nested !== cell) {
    nestedElements.unshift(nested);
    nested = nested.parentElement;
  }
  nestedElements.forEach(element => applyElementStyle(element));
  const declarations: string[] = [];
  const add = (property: string, value: string): void => {
    if (value) declarations.push(`${property}:${value}`);
  };
  add('background-color', style.backgroundColor);
  add('color', style.color);
  add('font-family', style.fontFamily);
  add('font-size', style.fontSize);
  add('font-style', style.fontStyle);
  add('font-weight', style.fontWeight);
  add('text-decoration', style.textDecoration);
  add('text-align', style.textAlign);
  add('vertical-align', style.verticalAlign);
  add('white-space', style.whiteSpace);
  add('width', style.width);
  add('height', style.height);
  add('padding', style.padding);
  ['top', 'right', 'bottom', 'left'].forEach(side => {
    const borderStyle = style.getPropertyValue(`border-${side}-style`);
    const borderWidth = style.getPropertyValue(`border-${side}-width`);
    const borderColor = style.getPropertyValue(`border-${side}-color`);
    if (borderStyle && borderStyle !== 'none' && borderWidth) {
      add(`border-${side}`, `${borderWidth} ${borderStyle} ${borderColor}`.trim());
    }
  });
  return sanitizeStyle(declarations.join(';'), PRESERVED_STYLE_PROPERTIES);
}

function getClipboardTextElementStyle(
  element: Element,
  rules: ClipboardStyleRule[],
): string | undefined {
  const style = document.createElement('span').style;
  const ancestors: Element[] = [];
  let ancestor: Element | null = element;
  while (ancestor) {
    ancestors.unshift(ancestor);
    ancestor = ancestor.parentElement;
  }
  ancestors.forEach(current => {
    const candidate = getClipboardElementCandidateStyle(current, rules);
    style.cssText += `;${candidate.cssText}`;
  });
  return sanitizeStyle(style.cssText, PRESERVED_PDF_TEXT_STYLE_PROPERTIES);
}

function getClipboardRichTextStream(html: string): ClipboardTextStream | null {
  if (!html.trim()) return null;
  const clipboardDocument = new DOMParser().parseFromString(html, 'text/html');
  const body = clipboardDocument.body;
  if (!body.textContent?.trim()) return null;
  const rules = getClipboardStyleRules(clipboardDocument);
  const decodePrivateUse = normalizePdfPrivateUseText(body.textContent) !== body.textContent;
  const characters: string[] = [];
  const styles: Array<string | undefined> = [];
  const blockElements = new Set([
    'ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'DIV', 'DL', 'DT', 'DD',
    'FIGCAPTION', 'FIGURE', 'FOOTER', 'HEADER', 'H1', 'H2', 'H3', 'H4',
    'H5', 'H6', 'LI', 'MAIN', 'NAV', 'OL', 'P', 'PRE', 'SECTION', 'TABLE',
    'TBODY', 'TD', 'TFOOT', 'TH', 'THEAD', 'TR', 'UL',
  ]);
  const appendSeparator = (): void => {
    if (characters.length > 0 && characters[characters.length - 1] !== ' ') {
      characters.push(' ');
      styles.push(undefined);
    }
  };
  const appendText = (value: string, style: string | undefined): void => {
    const decoded = decodePrivateUse ? decodePdfPrivateUseCharacters(value) : value;
    for (const character of decoded.replace(/\u00a0/g, ' ')) {
      if (/\s/u.test(character)) {
        appendSeparator();
      } else {
        characters.push(character);
        styles.push(style);
      }
    }
  };
  const visit = (node: Node): void => {
    if (node.nodeType === 3) {
      const parent = node.parentElement;
      if (parent && !parent.matches('script, style, noscript')) {
        appendText(node.textContent ?? '', getClipboardTextElementStyle(parent, rules));
      }
      return;
    }
    if (!(node instanceof Element) || node.matches('script, style, noscript')) return;
    if (node.tagName === 'BR') {
      appendSeparator();
      return;
    }
    const isBlock = blockElements.has(node.tagName);
    if (isBlock) appendSeparator();
    node.childNodes.forEach(visit);
    if (isBlock) appendSeparator();
  };
  body.childNodes.forEach(visit);

  while (characters[characters.length - 1] === ' ') {
    characters.pop();
    styles.pop();
  }
  return characters.length > 0 ? { text: characters.join(''), styles } : null;
}

function getClipboardRichTextStyles(html: string, data: AOA): CellStyles | undefined {
  // Real HTML tables are handled by parseClipboardHtmlTable, which also
  // preserves blank-cell backgrounds, spans, borders and merged cells.
  if (!html.trim() || /<table[\s>]/i.test(html)) return undefined;
  const stream = getClipboardRichTextStream(html);
  if (!stream) return undefined;

  const cellStyles: CellStyles = {};
  let searchFrom = 0;
  const findCellText = (needle: string): number => {
    let candidate = stream.text.indexOf(needle, searchFrom);
    const needsLeadingBoundary = /^\w/u.test(needle);
    const needsTrailingBoundary = /\w$/u.test(needle);
    while (candidate >= 0) {
      const before = candidate > 0 ? stream.text[candidate - 1] : '';
      const after = stream.text[candidate + needle.length] ?? '';
      if ((!needsLeadingBoundary || !/\w/u.test(before))
        && (!needsTrailingBoundary || !/\w/u.test(after))
      ) {
        return candidate;
      }
      candidate = stream.text.indexOf(needle, candidate + 1);
    }
    return -1;
  };
  data.forEach((row, rowIndex) => row.forEach((value, colIndex) => {
    const needle = normalizePdfPrivateUseText(String(value ?? ''))
      .replace(/\u00a0/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!needle) return;
    const start = findCellText(needle);
    if (start < 0) return;
    const end = start + needle.length;
    const styleCounts = new Map<string, number>();
    for (let index = start; index < end; index++) {
      const style = stream.styles[index];
      if (!style || stream.text[index] === ' ') continue;
      styleCounts.set(style, (styleCounts.get(style) ?? 0) + 1);
    }
    const dominantStyle = Array.from(styleCounts.entries())
      .sort((left, right) => right[1] - left[1])[0]?.[0];
    if (dominantStyle) cellStyles[`${colLabel(colIndex)}${rowIndex + 1}`] = dominantStyle;
    searchFrom = end;
  }));
  return Object.keys(cellStyles).length > 0 ? cellStyles : undefined;
}

/**
 * The font size most cells of a pasted external table share is the source application's default (Excel 11 pt, Sheets 10 pt,
 * Word 10 pt), not a size the person chose: it is dropped so the sheet keeps its own default size. A cell whose size
 * differs from the common one was sized on purpose and keeps it. Bold, italic and colours are untouched.
 */
function dropDefaultFontSize(cellStyles: CellStyles, rows: AOA): void {
  const sizeOf = (style: string | undefined): string => {
    const parsed = document.createElement('span').style;
    parsed.cssText = style ?? '';
    return parsed.fontSize.trim().toLowerCase();
  };
  const counts = new Map<string, number>();
  rows.forEach((row, rowIndex) => row.forEach((_value, colIndex) => {
    const size = sizeOf(cellStyles[`${colLabel(colIndex)}${rowIndex + 1}`]);
    counts.set(size, (counts.get(size) ?? 0) + 1);
  }));
  const common = Array.from(counts.entries()).sort((left, right) => right[1] - left[1])[0]?.[0];
  if (common === undefined) return;
  Object.keys(cellStyles).forEach(cellName => {
    const parsed = document.createElement('span').style;
    parsed.cssText = cellStyles[cellName];
    const size = parsed.fontSize.trim().toLowerCase();
    // a cell at the common size takes the sheet's default size; any other size was set on purpose
    if (size === '' || size !== common) return;
    parsed.removeProperty('font-size');
    const remaining = sanitizeStyle(parsed.cssText, PRESERVED_STYLE_PROPERTIES);
    if (remaining) cellStyles[cellName] = remaining; else delete cellStyles[cellName];
  });
}

/** Marks the HTML table a copy inside one of our grids puts on the clipboard: its sizes and row heights are the sheet's own, not a source application's. */
const GRID_COPY_ATTRIBUTE = 'data-elabftw-grid-copy';
const GRID_COPY_TABLE_OPEN = `<table ${GRID_COPY_ATTRIBUTE}="1"><tbody>`;

function parseClipboardHtmlTable(html: string): ClipboardTable | null {
  if (!html.trim()) return null;
  const clipboardDocument = new DOMParser().parseFromString(html, 'text/html');
  const table = clipboardDocument.querySelector('table');
  if (!table) return null;

  const rows: AOA = [];
  const cellStyles: CellStyles = {};
  const rowHeights: RowHeights = {};
  const styleRules = getClipboardStyleRules(clipboardDocument);
  const isFormulaSpreadsheet = table.classList.contains('elabftw-spreadsheet');
  // a range copied inside one of our grids keeps its row heights and font sizes like a whole sheet copied from the editor
  const isOwnCopy = isFormulaSpreadsheet || table.hasAttribute(GRID_COPY_ATTRIBUTE);
  Array.from(table.rows).forEach(tableRow => {
    const sourceCells = Array.from(tableRow.cells).filter(cell => (
      !isFormulaSpreadsheet || !cell.classList.contains('spreadsheet-coordinate')
    ));
    if (sourceCells.length === 0) return;
    const rowIndex = rows.length;
    const rowHeight = Number.parseFloat(tableRow.style.height);
    // 34 px is the grid library's own default row height, not a height the person chose (see
    // JSS_DEFAULT_ROW_HEIGHT): reading it back as one made every row look resized.
    // Only a spreadsheet copied from this editor carries row heights worth keeping: Excel/Sheets/Word rows are as tall
    // as their tight source cells (about 20 px), which clipped the cell padding of the pasted sheet.
    if (isOwnCopy && Number.isFinite(rowHeight) && Math.round(rowHeight) !== JSS_DEFAULT_ROW_HEIGHT) {
      rowHeights[String(rowIndex)] = Math.max(
        MIN_DATA_ROW_HEIGHT,
        Math.min(MAX_DATA_ROW_HEIGHT, Math.round(rowHeight)),
      );
    }
    rows[rowIndex] ??= [];
    let colIndex = 0;
    sourceCells.forEach(cell => {
      while (rows[rowIndex][colIndex] !== undefined) colIndex++;
      const colSpan = Math.max(1, cell.colSpan || 1);
      const rowSpan = Math.max(1, cell.rowSpan || 1);
      const cellValue = (cell.textContent ?? '').replace(/\u00a0/g, ' ').trim();
      // width/height are in PRESERVED_STYLE_PROPERTIES for this app's own
      // rich copy-paste (a cell deliberately sized via this editor's own
      // format controls should keep that size when copied elsewhere), but
      // Word/Excel/Sheets encode a column's *source-app layout* the exact
      // same way -- the external-paste equivalent of a plain pasted table's
      // own now-stripped width attribute/style (see paste_preprocess in
      // tinymce.ts), just arriving through cellStyles on this, the "convert
      // a pasted table straight into a spreadsheet" path, instead. Left in,
      // every cell rendered at whatever narrow, fixed pixel/point size the
      // source application happened to use regardless of its own text, the
      // same "narrow columns" symptom, reconstructed through the one path
      // that previous fix never covered.
      const cellStyle = isFormulaSpreadsheet
        ? getClipboardCellStyle(cell, styleRules)
        : stripSizingProperties(getClipboardCellStyle(cell, styleRules));
      for (let rowOffset = 0; rowOffset < rowSpan; rowOffset++) {
        const targetRow = rowIndex + rowOffset;
        rows[targetRow] ??= [];
        for (let colOffset = 0; colOffset < colSpan; colOffset++) {
          const targetCol = colIndex + colOffset;
          rows[targetRow][targetCol] = rowOffset === 0 && colOffset === 0
            ? cellValue
            : '';
          if (cellStyle) cellStyles[`${colLabel(targetCol)}${targetRow + 1}`] = cellStyle;
        }
      }
      colIndex += colSpan;
    });
  });
  if (!isOwnCopy) dropDefaultFontSize(cellStyles, rows);
  const fontFamilies = new Map<string, { count: number; value: string }>();
  Object.values(cellStyles).forEach(cellStyle => {
    const parsedStyle = document.createElement('span').style;
    parsedStyle.cssText = cellStyle;
    const family = parsedStyle.fontFamily.trim();
    if (!family) return;
    const key = family.toLowerCase();
    const existing = fontFamilies.get(key);
    fontFamilies.set(key, { count: (existing?.count ?? 0) + 1, value: existing?.value ?? family });
  });
  const dominantFontFamily = Array.from(fontFamilies.values())
    .sort((left, right) => right.count - left.count)[0]?.value;
  if (dominantFontFamily) {
    rows.forEach((row, rowIndex) => row.forEach((_value, colIndex) => {
      const cellName = `${colLabel(colIndex)}${rowIndex + 1}`;
      const parsedStyle = document.createElement('span').style;
      parsedStyle.cssText = cellStyles[cellName] ?? '';
      parsedStyle.fontFamily = dominantFontFamily;
      const normalized = sanitizeStyle(parsedStyle.cssText, PRESERVED_STYLE_PROPERTIES);
      if (normalized) cellStyles[cellName] = normalized;
    }));
  }

  // A table copied from another eLabFTW spreadsheet carries its column widths as <col style="width:Xpx">. Those are the
  // sheet's own layout, so they come along. The leading <col> is the row-number gutter when the table has one. The widths are used only when
  // they line up with the copied columns: a partial copy keeps the default width.
  let colWidths: ColWidths | undefined;
  if (isFormulaSpreadsheet) {
    const hasGutter = table.querySelector('.spreadsheet-coordinate') !== null;
    const sourceCols = Array.from(table.querySelectorAll<HTMLTableColElement>('colgroup > col')).slice(hasGutter ? 1 : 0);
    const copiedCols = rows.reduce((maximum, row) => Math.max(maximum, row.length), 0);
    if (sourceCols.length === copiedCols) {
      const widths: ColWidths = {};
      sourceCols.forEach((col, colIndex) => {
        const width = Number.parseFloat(col.style.width);
        if (Number.isFinite(width)) widths[String(colIndex)] = Math.max(MIN_DATA_COL_WIDTH, Math.min(MAX_DATA_COL_WIDTH, Math.round(width)));
      });
      if (Object.keys(widths).length > 0) colWidths = widths;
    }
  } else {
    // Excel, Sheets, LibreOffice and Word describe a column's width on the <col> (or on the first row's cells), as
    // pixels or points, inline or through a class in the clipboard's <style> block. Those widths come along too, so a
    // pasted table looks like its source. A column the source gives no width keeps the default width.
    const lengthToPx = (value: string): number | null => {
      const match = /^\s*(\d+(?:\.\d+)?)\s*(px|pt|cm|mm|in)?\s*$/i.exec(value);
      if (!match) return null;
      const factor = { px: 1, pt: 96 / 72, cm: 96 / 2.54, mm: 96 / 25.4, in: 96 }[(match[2] ?? 'px').toLowerCase()] ?? 1;
      const px = Number.parseFloat(match[1]) * factor;
      return px > 0 ? Math.max(MIN_DATA_COL_WIDTH, Math.min(MAX_DATA_COL_WIDTH, Math.round(px))) : null;
    };
    const elementWidth = (element: Element): number | null => {
      const declared = getClipboardElementCandidateStyle(element, styleRules).getPropertyValue('width');
      return lengthToPx(declared || element.getAttribute('width') || '');
    };
    const widths: ColWidths = {};
    let colIndex = 0;
    table.querySelectorAll<HTMLTableColElement>('colgroup > col').forEach(col => {
      const span = Math.max(1, col.span || 1);
      const width = elementWidth(col);
      for (let offset = 0; offset < span; offset++) {
        if (width !== null) widths[String(colIndex + offset)] = width;
      }
      colIndex += span;
    });
    if (Object.keys(widths).length === 0) {
      const firstRow = Array.from(table.rows).find(row => row.cells.length > 0);
      let cellCol = 0;
      Array.from(firstRow?.cells ?? []).forEach(cell => {
        const span = Math.max(1, cell.colSpan || 1);
        const width = span === 1 ? elementWidth(cell) : null;
        if (width !== null) widths[String(cellCol)] = width;
        cellCol += span;
      });
    }
    if (Object.keys(widths).length > 0) colWidths = widths;
  }

  return {
    data: rows,
    cellStyles: Object.keys(cellStyles).length > 0 ? cellStyles : undefined,
    rowHeights: Object.keys(rowHeights).length > 0 ? rowHeights : undefined,
    colWidths,
  };
}

/**
 * Browsers may put a selected row or group of cells on the clipboard without
 * its surrounding table. Wrap those fragments so the regular HTML table
 * parser can retain their cell boundaries and formatting.
 */
function normalizeClipboardTableHtml(html: string): string {
  if (/<table[\s>]/i.test(html)) return html;
  if (/<tr[\s>]/i.test(html)) return `<table><tbody>${html}</tbody></table>`;
  if (/<(?:td|th)[\s>]/i.test(html)) return `<table><tbody><tr>${html}</tr></tbody></table>`;
  return html;
}

/**
 * Convert structured clipboard content to a formula-enabled data table.
 * Excel/LibreOffice HTML retains safe cell formatting; plain-text fallbacks
 * cover CSV, TSV, semicolon/pipe tables and PDF-style repeated-space columns.
 */
export function spreadsheetFromClipboard(html: string, plainText: string): SpreadsheetData | null {
  const normalizedHtml = normalizeClipboardTableHtml(html);
  const containsTable = /<table[\s>]/i.test(normalizedHtml);
  const clipboardTable = containsTable
    ? parseClipboardHtmlTable(normalizedHtml)
    : null;
  const parsed = clipboardTable?.data
    ?? parseStructuredPlainText(normalizePdfPrivateUseText(plainText));
  if (!parsed || parsed.length === 0) return null;
  const rows = Math.min(MAX_DIMENSION, parsed.length);
  const cols = Math.min(
    MAX_DIMENSION,
    parsed.reduce((maximum, row) => Math.max(maximum, row.length), 0),
  );
  if (cols === 0) return null;
  const richTextStyles = clipboardTable?.cellStyles
    ?? getClipboardRichTextStyles(normalizedHtml, parsed);
  const appearance = getEffectiveAppearanceDefaults();

  // Clipboard tables should keep the shape of their source instead of
  // inheriting a notebook/account default that can stretch every imported
  // table to 100% of the editor. Users can still set an explicit width later
  // from Table style or the spreadsheet appearance controls.
  appearance.tableWidth = 0;

  return {
    data: resizeData(parsed, rows, cols),
    rows,
    cols,
    kind: 'standard',
    caption: '',
    cellStyles: normalizeCellStyles(richTextStyles, rows, cols),
    rowHeights: normalizeRowHeights(clipboardTable?.rowHeights, rows),
    colWidths: normalizeColWidths(clipboardTable?.colWidths, cols),
    appearance,
  };
}

/**
 * A well plate copied with its own copy button (or selected in the editor): the plate as it was, read from the
 * table markup on the clipboard, so pasting it into the main text makes a new well plate.
 */
export function wellPlateFromClipboard(html: string): SpreadsheetData | null {
  const table = new DOMParser().parseFromString(html, 'text/html')
    .body.querySelector<HTMLTableElement>('table.elabftw-spreadsheet[data-spreadsheet-style="well-plate"][data-spreadsheet]');
  return table ? extractFromTable(table) : null;
}

/** Paste a rectangular source grid into an existing formula spreadsheet. */
export function pasteSpreadsheetRange(
  targetData: SpreadsheetData,
  sourceData: SpreadsheetData,
  startCol: number,
  startRow: number,
): SpreadsheetData {
  const target = normalizeSpreadsheetData(targetData);
  const source = normalizeSpreadsheetData(sourceData);
  const safeStartCol = Math.max(0, Math.min(MAX_DIMENSION - 1, startCol));
  const safeStartRow = Math.max(0, Math.min(MAX_DIMENSION - 1, startRow));
  const rows = Math.min(MAX_DIMENSION, Math.max(target.rows, safeStartRow + source.rows));
  const cols = Math.min(MAX_DIMENSION, Math.max(target.cols, safeStartCol + source.cols));
  const data = resizeData(target.data, rows, cols);
  for (let row = 0; row < source.rows && safeStartRow + row < rows; row++) {
    for (let col = 0; col < source.cols && safeStartCol + col < cols; col++) {
      data[safeStartRow + row][safeStartCol + col] = source.data[row]?.[col] ?? '';
    }
  }

  const cellStyles: CellStyles = { ...(target.cellStyles ?? {}) };
  Object.entries(source.cellStyles ?? {}).forEach(([cellName, style]) => {
    const coordinates = coordinatesFromCellName(cellName);
    if (!coordinates) return;
    const targetCol = safeStartCol + coordinates.col;
    const targetRow = safeStartRow + coordinates.row;
    if (targetCol >= cols || targetRow >= rows) return;
    cellStyles[`${colLabel(targetCol)}${targetRow + 1}`] = style;
  });
  const rowHeights: RowHeights = { ...(target.rowHeights ?? {}) };
  Object.entries(source.rowHeights ?? {}).forEach(([rowKey, height]) => {
    const sourceRow = Number.parseInt(rowKey, 10);
    const targetRow = safeStartRow + sourceRow;
    if (!Number.isInteger(sourceRow) || targetRow < 0 || targetRow >= rows) return;
    rowHeights[String(targetRow)] = height;
  });

  const changedPlateSize = target.kind === 'well-plate'
    && (rows !== target.rows || cols !== target.cols);
  return normalizeSpreadsheetData({
    ...target,
    data,
    displayData: undefined,
    rows,
    cols,
    kind: changedPlateSize ? 'standard' : target.kind,
    plateSize: changedPlateSize ? undefined : target.plateSize,
    cellStyles: Object.keys(cellStyles).length > 0 ? cellStyles : undefined,
    rowHeights: Object.keys(rowHeights).length > 0 ? rowHeights : undefined,
  });
}

function sanitizeStyle(
  candidate: string | undefined,
  allowedProperties: Set<string>,
): string | undefined {
  if (!candidate) return undefined;
  const element = document.createElement('span');
  element.setAttribute('style', candidate);
  const declarations: string[] = [];
  for (let index = 0; index < element.style.length; index++) {
    const property = element.style.item(index).toLowerCase();
    const value = element.style.getPropertyValue(property).trim();
    if (!allowedProperties.has(property) || !value || hasUnsafeCssValue(value)) continue;
    declarations.push(`${property}:${value}`);
  }
  return declarations.length > 0 ? declarations.join(';') : undefined;
}

function hasUnsafeCssValue(value: string): boolean {
  return /(?:expression\s*\(|javascript\s*:|url\s*\(|@import|behavior\s*:)/i.test(value);
}

/**
 * "Apply appearance" is meant to make the table's/appearance's own colors
 * (including alternating-row striping) the single source of truth -- a
 * manually-set per-cell background color would otherwise keep winning over
 * it, since getCellStyleAttribute() concatenates the appearance-generated
 * style first and each cell's explicit style after, and a later CSS
 * declaration for the same property always wins. Drop just
 * background-color from each cell's explicit style before folding the
 * freshly-applied appearance back in, so its own background (the
 * alternating stripe or the plain default) actually takes effect; every
 * other per-cell override (alignment, font, borders, etc.) is untouched.
 */
function stripCellBackgroundOverrides(styles: CellStyles | undefined): CellStyles | undefined {
  if (!styles) return undefined;
  const result: CellStyles = {};
  Object.entries(styles).forEach(([cellName, style]) => {
    const element = document.createElement('span');
    element.setAttribute('style', style);
    element.style.removeProperty('background-color');
    if (element.getAttribute('style')) result[cellName] = element.getAttribute('style') as string;
  });
  return result;
}

/**
 * Every cell is saved with its own border (written from the default at the time), so a new default border colour,
 * style or width never reached them: only cells without any border of their own changed, which looked like
 * "the new setting does not replace the previous one". A cell whose border still equals the OLD default gets its
 * border properties dropped here, so the new default applies; a deliberately different border is kept.
 */
function stripDefaultCellBorders(styles: CellStyles | undefined, previous: SpreadsheetAppearance): CellStyles | undefined {
  if (!styles) return undefined;
  const sides = ['top', 'right', 'bottom', 'left'];
  const signature = (style: string): string => {
    const element = document.createElement('span');
    element.setAttribute('style', style);
    return sides.map(side => `${element.style.getPropertyValue(`border-${side}-width`)}|${element.style.getPropertyValue(`border-${side}-style`)}|${element.style.getPropertyValue(`border-${side}-color`)}`).join(';');
  };
  const oldDefault = signature(getAppearanceCellStyle(previous, 0, 0, false));
  const result: CellStyles = {};
  Object.entries(styles).forEach(([cellName, style]) => {
    const element = document.createElement('span');
    element.setAttribute('style', style);
    if (signature(style) === oldDefault) {
      const names: string[] = [];
      for (let index = 0; index < element.style.length; index++) names.push(element.style.item(index));
      names.filter(name => name.startsWith('border')).forEach(name => element.style.removeProperty(name));
    }
    const kept = element.getAttribute('style');
    if (kept) result[cellName] = kept;
  });
  return result;
}

function normalizeCellStyles(
  candidate: CellStyles | undefined,
  rows: number,
  cols: number,
): CellStyles | undefined {
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return undefined;
  const result: CellStyles = {};
  Object.entries(candidate).forEach(([cellName, style]) => {
    const coordinates = coordinatesFromCellName(cellName);
    if (!coordinates || coordinates.col >= cols || coordinates.row >= rows) return;
    const sanitized = sanitizeStyle(
      typeof style === 'string' ? style : undefined,
      PRESERVED_STYLE_PROPERTIES,
    );
    if (sanitized) result[cellName.toUpperCase()] = sanitized;
  });
  return Object.keys(result).length > 0 ? result : undefined;
}

function getAppearanceBackground(
  appearance: SpreadsheetAppearance,
  col: number,
  row: number,
): string {
  let color = appearance.cellColor;
  if (appearance.alternateRows && row % 2 === 1) {
    color = appearance.alternateRowColor;
  }
  // Column striping intentionally wins at row/column intersections.
  if (appearance.alternateColumns && col % 2 === 1) {
    color = appearance.alternateColumnColor;
  }
  return color;
}

function hasAlternateBackground(
  appearance: SpreadsheetAppearance,
  col: number,
  row: number,
): boolean {
  return (appearance.alternateRows && row % 2 === 1)
    || (appearance.alternateColumns && col % 2 === 1);
}

function getAppearanceCellStyle(
  appearance: SpreadsheetAppearance,
  col: number,
  row: number,
  includeBackground = true,
): string {
  const cellStyle = appearance.cellStyle;
  const declarations = [
    cellStyle
      ? (cellStyle.borderStyle === 'none' || cellStyle.borderWidth === 0
        ? 'border:none'
        : `border:${cellStyle.borderWidth}px ${cellStyle.borderStyle} ${cellStyle.borderColor}`)
      : `border:${appearance.borderWidth}px solid ${appearance.borderColor}`,
    `padding:${appearance.cellPadding}px`,
    // Values sit in the vertical middle of their cell, in every table: created, pasted, and rows/columns added later
    'vertical-align:middle',
  ];
  if (includeBackground && hasAlternateBackground(appearance, col, row)) {
    declarations.push(`background-color:${getAppearanceBackground(appearance, col, row)}`);
  } else if (includeBackground && cellStyle?.backgroundColor) {
    declarations.push(`background-color:${cellStyle.backgroundColor}`);
  } else if (includeBackground && !cellStyle) {
    declarations.push(`background-color:${getAppearanceBackground(appearance, col, row)}`);
  }
  if (cellStyle) {
    if (cellStyle.fontFamily) declarations.push(`font-family:${cellStyle.fontFamily}`);
    declarations.push(
      `font-size:${cellStyle.fontSize}pt`,
      `font-weight:${cellStyle.bold ? 'bold' : 'normal'}`,
      `font-style:${cellStyle.italic ? 'italic' : 'normal'}`,
      `text-decoration:${cellStyle.underline ? 'underline' : 'none'}`,
    );
    if (cellStyle.textColor) declarations.push(`color:${cellStyle.textColor}`);
    if (cellStyle.textAlign) declarations.push(`text-align:${cellStyle.textAlign}`);
    if (cellStyle.verticalAlign) declarations.push(`vertical-align:${cellStyle.verticalAlign}`);
  }
  return declarations.join(';');
}

function getAppearanceTableStyle(appearance: SpreadsheetAppearance): string {
  const declarations = [
    // Without this, the browser's default auto layout recomputes every
    // column's width from its cells' current content on each edit -- so
    // typing or deleting text in one cell can visibly resize *other*,
    // untouched columns as the table reflows. Fixed layout makes column
    // widths depend only on the colgroup (see getColGroupHtml(), which
    // gives every column an explicit width) and the table's own width,
    // never on cell content.
    'table-layout:fixed',
    `--spreadsheet-row-index-width:${appearance.rowIndexWidth}px`,
    `--spreadsheet-column-index-height:${appearance.columnIndexHeight}px`,
    appearance.tableBorderStyle === 'none' || appearance.tableBorderWidth === 0
      ? 'border:none'
      : `border:${appearance.tableBorderWidth}px ${appearance.tableBorderStyle} ${appearance.tableBorderColor}`,
    appearance.tableCellSpacing === 0
      ? 'border-collapse:collapse'
      : `border-collapse:separate;border-spacing:${appearance.tableCellSpacing}px`,
  ];
  if (appearance.tableWidth > 0) declarations.push(`width:${appearance.tableWidth}%`);
  if (!appearance.tableNoBackground) {
    declarations.push(`background-color:${appearance.tableBackgroundColor}`);
  }
  if (appearance.tableAlignment === 'center') {
    declarations.push('margin-left:auto', 'margin-right:auto');
  } else if (appearance.tableAlignment === 'right') {
    declarations.push('margin-left:auto', 'margin-right:0');
  } else {
    declarations.push('margin-left:0', 'margin-right:auto');
  }
  return declarations.join(';');
}

function mergeCellStyles(
  explicitStyles: CellStyles | undefined,
  appearance: SpreadsheetAppearance,
  rows: number,
  cols: number,
): CellStyles {
  const result: CellStyles = {};
  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < cols; col++) {
      const cellName = `${colLabel(col)}${row + 1}`;
      const explicit = explicitStyles?.[cellName];
      result[cellName] = explicit
        ? `${getAppearanceCellStyle(appearance, col, row)};${explicit}`
        : getAppearanceCellStyle(appearance, col, row);
    }
  }
  return result;
}

/**
 * Remove declarations generated from appearance defaults while retaining
 * TinyMCE/jspreadsheet formatting that differs from those defaults.
 */
function stripAppearanceCellStyles(
  styles: CellStyles | undefined,
  appearance: SpreadsheetAppearance,
  rows: number,
  cols: number,
): CellStyles | undefined {
  if (!styles) return undefined;
  const result: CellStyles = {};
  Object.entries(styles).forEach(([cellName, style]) => {
    const coordinates = coordinatesFromCellName(cellName);
    if (!coordinates || coordinates.col >= cols || coordinates.row >= rows) return;
    const actual = document.createElement('span');
    actual.setAttribute('style', style);
    const generated = document.createElement('span');
    generated.setAttribute(
      'style',
      getAppearanceCellStyle(appearance, coordinates.col, coordinates.row),
    );
    const legacyBackground = document.createElement('span');
    if (hasAlternateBackground(appearance, coordinates.col, coordinates.row)
      && appearance.cellStyle?.backgroundColor
    ) {
      // Older spreadsheet renders applied the default cell fill to striped
      // rows. Treat that exact fill as generated rather than as an explicit
      // per-cell override when reopening those tables.
      legacyBackground.style.backgroundColor = appearance.cellStyle.backgroundColor;
    }
    for (let index = 0; index < generated.style.length; index++) {
      const property = generated.style.item(index);
      const actualValue = actual.style.getPropertyValue(property);
      const isLegacyStripedFill = property === 'background-color'
        && actualValue === legacyBackground.style.getPropertyValue(property);
      if (actualValue === generated.style.getPropertyValue(property) || isLegacyStripedFill) {
        actual.style.removeProperty(property);
      }
    }
    const remaining = sanitizeStyle(
      actual.getAttribute('style') ?? undefined,
      PRESERVED_STYLE_PROPERTIES,
    );
    if (remaining) result[cellName.toUpperCase()] = remaining;
  });
  return Object.keys(result).length > 0 ? result : undefined;
}

function stripAppearanceTableStyle(
  style: string | undefined,
  appearance: SpreadsheetAppearance,
): string | undefined {
  if (!style) return undefined;
  const actual = document.createElement('span');
  actual.setAttribute('style', style);
  const generated = document.createElement('span');
  generated.setAttribute(
    'style',
    getAppearanceTableStyle(appearance),
  );
  for (let index = 0; index < generated.style.length; index++) {
    const property = generated.style.item(index);
    if (actual.style.getPropertyValue(property) === generated.style.getPropertyValue(property)) {
      actual.style.removeProperty(property);
    }
  }
  // DEFAULT_TABLE_STYLE's own "min-width:25%" is only meant as a sensible
  // floor for a brand-new, unconfigured table -- it's never regenerated by
  // getAppearanceTableStyle() above, so the loop just above never touches
  // it. Once the user sets an explicit table width, that min-width lingers
  // in this same persisted style string forever, since nothing else ever
  // removes it -- and CSS min-width always wins over a smaller width, so
  // shrinking the table below 25% silently clamped back up to 25%. An
  // explicit width fully expresses the user's sizing intent; drop the floor
  // once they've set one.
  if (appearance.tableWidth > 0) actual.style.removeProperty('min-width');
  return sanitizeStyle(
    actual.getAttribute('style') ?? undefined,
    PRESERVED_TABLE_STYLE_PROPERTIES,
  );
}

/**
 * Spreadsheet row heights must determine the total table height. TinyMCE can
 * add an explicit outer height while object-resizing a table; browsers then
 * redistribute that fixed height across the remaining rows.
 */
function stripFixedTableHeight(style: string | undefined): string | undefined {
  if (!style) return undefined;
  const table = document.createElement('table');
  table.setAttribute('style', style);
  table.style.removeProperty('height');
  table.style.removeProperty('min-height');
  table.style.removeProperty('max-height');
  return sanitizeStyle(
    table.getAttribute('style') ?? undefined,
    PRESERVED_TABLE_STYLE_PROPERTIES,
  );
}

function coordinatesFromCellName(cellName: string): { col: number; row: number } | null {
  const match = /^([A-Z]+)([1-9]\d*)$/i.exec(cellName);
  if (!match) return null;
  let col = 0;
  for (const character of match[1].toUpperCase()) {
    col = (col * 26) + character.charCodeAt(0) - 64;
  }
  return { col: col - 1, row: parseInt(match[2], 10) - 1 };
}

// Shifts every A1-style reference in a formula by (deltaCol, deltaRow),
// honoring Excel-style $ anchors ($C$1 stays put; C$1/$C1 shift only the
// unanchored half). Used to correct jspreadsheet-ce's own fill-handle
// drag-copy, which shifts every reference uniformly regardless of $ --
// see fillDragSource's own comment in openSpreadsheetModal.
function shiftFormulaReferences(formula: string, deltaCol: number, deltaRow: number, shiftAnchored = false): string {
  return formula.replace(
    /(\$?)([A-Za-z]+)(\$?)([1-9]\d*)/g,
    (match: string, colAnchor: string, colLetters: string, rowAnchor: string, rowDigits: string) => {
      const coordinates = coordinatesFromCellName(`${colLetters.toUpperCase()}${rowDigits}`);
      if (!coordinates) return match;
      const nextCol = colAnchor && !shiftAnchored ? coordinates.col : coordinates.col + deltaCol;
      const nextRow = rowAnchor && !shiftAnchored ? coordinates.row : coordinates.row + deltaRow;
      if (nextCol < 0 || nextRow < 0) return match;
      return `${colAnchor}${colLabel(nextCol)}${rowAnchor}${nextRow + 1}`;
    },
  );
}

/**
 * What the last copy inside a grid put on the clipboard as text (`shown`) and the cell contents behind it (`raw`,
 * the formulas), with where the range came from. A paste of that same text brings the formulas along, moved by how far
 * they travelled, the way Excel does.
 */
let lastGridCopy: { col: number; row: number; shown: string[][]; raw: string[][]; styles?: string[][] } | null = null;

/** `styles` are the copied cells' style attributes: a paste that arrives as text only (the grid's own Paste menu entry) still gets the look. */
function rememberGridCopy(col: number, row: number, shown: string[][], raw: string[][], styles?: string[][]): void {
  lastGridCopy = { col, row, shown, raw, styles };
}

/**
 * Pasting a copied formula moves its references the way Excel does: =A1+B1 copied from C1 and pasted into C2 becomes
 * =A2+B2, and $ anchors stay put. The grid's own paste puts the clipboard text in as it is, so onbeforepaste swaps in
 * the formulas of the last copy when the pasted text is exactly what that copy put on the clipboard (text copied from
 * anywhere else is pasted as it is).
 * Spread the result into the grid's options.
 */
function createFormulaPasteShift(): {
  onbeforepaste: (worksheet: JssInstance, data: Array<Array<{ value?: unknown }>>, x: number, y: number) => unknown;
} {
  return {
    onbeforepaste: (_worksheet, data, x, y) => {
      const copied = lastGridCopy;
      const height = copied?.shown.length ?? 0;
      const width = copied?.shown[0]?.length ?? 0;
      if (!copied || height === 0 || width === 0 || !Array.isArray(data)) return undefined;
      // a range pasted into a larger selection repeats, so each cell is compared with its own source cell
      const sameText = data.every((line, row) => line.every((cell, col) => String(cell?.value ?? '') === copied.shown[row % height]?.[col % width]));
      if (!sameText) return undefined;
      let changed = false;
      // The grid is handed cells as {value} but writes back what this returns as plain values: returning the cell
      // objects pasted "[object Object]".
      const withFormulas = data.map((line, row) => line.map((cell, col) => {
        const sourceRow = row % height;
        const sourceCol = col % width;
        const raw = copied.raw[sourceRow]?.[sourceCol] ?? '';
        let value = raw;
        if (raw.trimStart().startsWith('=')) {
          value = shiftFormulaReferences(raw, x + col - (copied.col + sourceCol), y + row - (copied.row + sourceRow));
        }
        if (value !== String(cell?.value ?? '')) changed = true;
        return value;
      }));
      return changed ? withFormulas : undefined;
    },
  };
}

/**
 * A paste inside a grid as one undo step. onbeforepaste notes what the target cells hold, onpaste then compares it
 * with what they hold now (the grid has written the pasted values into its raw data by then) and hands over the cells
 * that changed. Works together with createFormulaPasteShift, whose formulas go in first.
 */
function createPasteUndoRecorder(
  makeReader: () => (col: number, row: number) => string,
  record: (changes: CellValueChange[]) => void,
): {
  before: (data: Array<Array<{ value?: unknown }>>, x: number, y: number) => void;
  after: () => void;
} {
  let pending: { col: number; row: number; oldValue: string }[] = [];
  return {
    before: (data, x, y) => {
      pending = [];
      if (!Array.isArray(data)) return;
      const readCell = makeReader();
      data.forEach((line, row) => line.forEach((_cell, col) => {
        pending.push({ col: x + col, row: y + row, oldValue: readCell(x + col, y + row) });
      }));
    },
    after: () => {
      const changes: CellValueChange[] = [];
      const readCell = makeReader();
      pending.forEach(({ col, row, oldValue }) => {
        const newValue = readCell(col, row);
        if (newValue !== oldValue) changes.push({ col, row, oldValue, newValue });
      });
      pending = [];
      if (changes.length > 0) record(changes);
    },
  };
}

function evaluateArithmeticExpression(
  expression: string,
  resolveCell: (cellName: string) => number | undefined,
): number | undefined {
  const tokens: string[] = [];
  const trimmed = expression.trim();
  const tokenPattern = /\s*([()+*/-]|(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?|\$?[a-z]+\$?[1-9]\d*)/iy;
  let position = 0;
  while (position < trimmed.length) {
    tokenPattern.lastIndex = position;
    const match = tokenPattern.exec(trimmed);
    if (!match) return undefined;
    tokens.push(match[1]);
    position = tokenPattern.lastIndex;
  }
  if (tokens.length === 0) return undefined;

  let index = 0;
  const parsePrimary = (): number | undefined => {
    const token = tokens[index];
    if (!token) return undefined;
    if (token === '(') {
      index++;
      const value = parseExpression();
      if (value === undefined || tokens[index] !== ')') return undefined;
      index++;
      return value;
    }
    if (/^\$?[a-z]+\$?[1-9]\d*$/i.test(token)) {
      index++;
      return resolveCell(token.replaceAll('$', ''));
    }
    const value = Number(token);
    if (!Number.isFinite(value)) return undefined;
    index++;
    return value;
  };
  const parseUnary = (): number | undefined => {
    const operator = tokens[index];
    if (operator !== '+' && operator !== '-') return parsePrimary();
    index++;
    const value = parseUnary();
    if (value === undefined) return undefined;
    return operator === '-' ? -value : value;
  };
  const parseTerm = (): number | undefined => {
    let value = parseUnary();
    if (value === undefined) return undefined;
    while (tokens[index] === '*' || tokens[index] === '/') {
      const operator = tokens[index++];
      const right = parseUnary();
      if (right === undefined || (operator === '/' && right === 0)) return undefined;
      value = operator === '*' ? value * right : value / right;
    }
    return Number.isFinite(value) ? value : undefined;
  };
  const parseExpression = (): number | undefined => {
    let value = parseTerm();
    if (value === undefined) return undefined;
    while (tokens[index] === '+' || tokens[index] === '-') {
      const operator = tokens[index++];
      const right = parseTerm();
      if (right === undefined) return undefined;
      value = operator === '+' ? value + right : value - right;
    }
    return Number.isFinite(value) ? value : undefined;
  };

  const result = parseExpression();
  return index === tokens.length ? result : undefined;
}

/**
 * Evaluate aggregate functions and ordinary arithmetic without using eval().
 * jspreadsheet formula parsing stays disabled because it can abort hydration
 * for a saved grid. This deterministic evaluator keeps both raw formulas and
 * their visible results stable through edit/save/reopen cycles.
 */
function evaluateFormula(
  formulaValue: string,
  data: AOA,
  formulaCol: number,
  formulaRow: number,
  resolving = new Set<string>(),
): number | undefined {
  if (!formulaValue.trimStart().startsWith('=')) return undefined;
  const formulaKey = `${formulaCol}:${formulaRow}`;
  if (resolving.has(formulaKey)) return undefined;
  resolving.add(formulaKey);
  const match = /^=\s*(SUM|AVERAGE|COUNT|MIN|MAX|MEDIAN|STDEV|ROUND)\s*\((.*)\)\s*$/i.exec(formulaValue);

  if (!match) {
    let arithmeticExpression = formulaValue.trim().slice(1);
    const aggregatePattern = /(SUM|AVERAGE|COUNT|MIN|MAX|MEDIAN|STDEV|ROUND)\s*\(([^()]*)\)/i;
    let aggregateMatch = aggregatePattern.exec(arithmeticExpression);
    while (aggregateMatch) {
      const nestedResolving = new Set(resolving);
      nestedResolving.delete(formulaKey);
      const aggregateValue = evaluateFormula(
        `=${aggregateMatch[0]}`,
        data,
        formulaCol,
        formulaRow,
        nestedResolving,
      );
      if (aggregateValue === undefined) {
        resolving.delete(formulaKey);
        return undefined;
      }
      arithmeticExpression = `${arithmeticExpression.slice(0, aggregateMatch.index)}${aggregateValue}${arithmeticExpression.slice(aggregateMatch.index + aggregateMatch[0].length)}`;
      aggregateMatch = aggregatePattern.exec(arithmeticExpression);
    }
    const result = evaluateArithmeticExpression(
      arithmeticExpression,
      cellName => {
        const coordinates = coordinatesFromCellName(cellName);
        if (!coordinates
          || coordinates.row >= data.length
          || coordinates.col >= (data[coordinates.row]?.length ?? 0)
        ) {
          return undefined;
        }
        const value = data[coordinates.row]?.[coordinates.col];
        if (typeof value === 'string' && value.trimStart().startsWith('=')) {
          return evaluateFormula(
            value,
            data,
            coordinates.col,
            coordinates.row,
            resolving,
          );
        }
        if (value === null || value === '' || value === false) return 0;
        if (value === true) return 1;
        const numericValue = Number(value);
        return Number.isFinite(numericValue) ? numericValue : undefined;
      },
    );
    resolving.delete(formulaKey);
    return result;
  }

  const numericValues: number[] = [];
  let invalidReference = false;
  const collectCell = (col: number, row: number): void => {
    if (col < 0 || row < 0 || row >= data.length || col >= (data[row]?.length ?? 0)) return;
    const value = data[row]?.[col];
    let resolvedValue: CellValue | undefined = value;
    if (typeof value === 'string' && value.trimStart().startsWith('=')) {
      resolvedValue = evaluateFormula(value, data, col, row, resolving);
      if (resolvedValue === undefined) {
        invalidReference = true;
        return;
      }
    }
    if (typeof resolvedValue === 'number' && Number.isFinite(resolvedValue)) {
      numericValues.push(resolvedValue);
      return;
    }
    if (typeof resolvedValue === 'string' && resolvedValue.trim() !== '') {
      const numericValue = Number(resolvedValue);
      if (Number.isFinite(numericValue)) numericValues.push(numericValue);
    }
  };

  const argumentsList = match[2].trim() === '' ? [] : match[2].split(/[;,]/);
  for (const argument of argumentsList) {
    const token = argument.trim().replaceAll('$', '');
    const [startToken, endToken] = token.split(':');
    const start = coordinatesFromCellName(startToken);
    const end = endToken ? coordinatesFromCellName(endToken) : null;
    if (start && end) {
      const startCol = Math.min(start.col, end.col);
      const endCol = Math.max(start.col, end.col);
      const startRow = Math.min(start.row, end.row);
      const endRow = Math.max(start.row, end.row);
      for (let row = startRow; row <= endRow; row++) {
        for (let col = startCol; col <= endCol; col++) collectCell(col, row);
      }
    } else if (start) {
      collectCell(start.col, start.row);
    } else if (token !== '') {
      const numericValue = Number(token);
      if (Number.isFinite(numericValue)) numericValues.push(numericValue);
    }
  }
  resolving.delete(formulaKey);
  if (invalidReference) return undefined;

  const functionName = match[1].toUpperCase();
  if (functionName === 'COUNT') return numericValues.length;
  if (functionName === 'SUM') {
    return numericValues.reduce((sum, value) => sum + value, 0);
  }
  if (functionName === 'ROUND') {
    if (numericValues.length !== 2) return undefined;
    const factor = 10 ** Math.max(0, Math.round(numericValues[1]));
    return Math.round(numericValues[0] * factor) / factor;
  }
  if (numericValues.length === 0) return 0;
  if (functionName === 'AVERAGE') {
    return numericValues.reduce((sum, value) => sum + value, 0) / numericValues.length;
  }
  if (functionName === 'MIN') return Math.min(...numericValues);
  if (functionName === 'MAX') return Math.max(...numericValues);
  if (functionName === 'MEDIAN') {
    const sorted = [...numericValues].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
  }
  if (functionName === 'STDEV') {
    if (numericValues.length < 2) return undefined;
    const mean = numericValues.reduce((sum, value) => sum + value, 0) / numericValues.length;
    const variance = numericValues.reduce((sum, value) => sum + (value - mean) ** 2, 0)
      / (numericValues.length - 1);
    return Math.sqrt(variance);
  }
  return undefined;
}

// Keep calculations at full JavaScript precision and round only what users
// see. Converting the fixed value back to a number removes unnecessary
// trailing zeroes (1.50 becomes 1.5) while capping noisy results at two
// decimal places.
const formatFormulaResult = (value: number): string => String(Number(value.toFixed(2)));

function renderFormulaResults(container: HTMLElement, data: AOA): void {
  data.forEach((row, rowIndex) => {
    row.forEach((value, colIndex) => {
      if (typeof value !== 'string' || !value.trimStart().startsWith('=')) return;
      const result = evaluateFormula(value, data, colIndex, rowIndex);
      if (result === undefined) return;
      const cell = container.querySelector<HTMLElement>(
        `td[data-x="${colIndex}"][data-y="${rowIndex}"]`,
      );
      // Never replace an active editor. Formula repaints are deliberately
      // retried on timers, so one scheduled by an earlier change can run
      // while this (or another) formula cell is being edited; assigning
      // textContent then removes jspreadsheet's input from the DOM, loses
      // the cursor and lets the next key fall through to app shortcuts.
      // The `editor` class is unreliable after Enter in v5, but the actual
      // input/textarea is an unambiguous indication that editing is active.
      if (cell && !cell.querySelector('input, textarea, [contenteditable="true"]')) {
        cell.textContent = formatFormulaResult(result);
      }
    });
  });
}

function previewSpreadsheetCell(
  container: HTMLElement,
  data: AOA,
  col: number,
  row: number,
  value: CellValue,
): void {
  const cell = container.querySelector<HTMLElement>(
    `td[data-x="${col}"][data-y="${row}"]`,
  );
  if (!cell || cell.querySelector('input, textarea, [contenteditable="true"]')) return;
  if (typeof value === 'string' && value.trimStart().startsWith('=')) {
    const result = evaluateFormula(value, data, col, row);
    cell.textContent = result === undefined ? value : formatFormulaResult(result);
    return;
  }
  cell.textContent = String(value ?? '');
}

function applyFormulaResults(rawData: AOA, computedData: AOA): AOA {
  const rows = Math.max(rawData.length, computedData.length);
  const cols = Math.max(
    rawData.reduce((max, row) => Math.max(max, row.length), 0),
    computedData.reduce((max, row) => Math.max(max, row.length), 0),
  );
  // Non-formula cells always keep their own raw value -- never computedData's.
  // computedData can be a DOM scrape (see openSpreadsheetModal's insertBtn
  // handler, getComputedDataFromDOM) rather than a true mirror of rawData;
  // any desync between the two used to silently blank or corrupt plain cells
  // on save, since this used to start from computedData and only patch in
  // formula results on top of it. Formulas still prefer computedData's own
  // rendered text as a fallback (below) for when evaluateFormula can't
  // resolve one itself (e.g. a function it doesn't implement).
  const displayData = resizeData(rawData, rows, cols);
  const fallback = resizeData(computedData, rows, cols);
  rawData.forEach((row, rowIndex) => {
    row.forEach((value, colIndex) => {
      if (typeof value !== 'string' || !value.trimStart().startsWith('=')) return;
      const result = evaluateFormula(value, rawData, colIndex, rowIndex);
      displayData[rowIndex][colIndex] = result !== undefined
        ? formatFormulaResult(result)
        : fallback[rowIndex][colIndex];
    });
  });
  return displayData;
}

function extractCellStyles(
  tableElement: HTMLTableElement,
  kind: SpreadsheetKind,
  rows: number,
  cols: number,
): CellStyles | undefined {
  const styles: CellStyles = {};
  const tableRows = Array.from(tableElement.querySelectorAll('tr'));
  const dataRows = kind === 'notebook' ? tableRows : tableRows.slice(1);
  dataRows.slice(0, rows).forEach((row, rowIndex) => {
    const rowCells = Array.from(row.querySelectorAll<HTMLElement>('th, td'));
    const dataCells = kind === 'notebook' ? rowCells : rowCells.slice(1);
    dataCells.slice(0, cols).forEach((cell, colIndex) => {
      const style = sanitizeStyle(cell.getAttribute('style') ?? undefined, PRESERVED_STYLE_PROPERTIES);
      if (style) styles[`${colLabel(colIndex)}${rowIndex + 1}`] = style;
    });
  });
  return Object.keys(styles).length > 0 ? styles : undefined;
}

function getWorksheet(instance: JssInstance): JssInstance {
  if (Array.isArray(instance)) return instance[0] ?? null;
  return instance ?? null;
}

/**
 * jspreadsheet-ce puts two listeners on the page when a grid is created, a "mousewheel" on the window and a
 * "touchmove" on the document, and never takes them off when the grid is destroyed. Every grid ever made in a
 * session therefore kept running on each scroll and touch, which made a long session slower and slower.
 * The library finishes its setup a moment after the creation call returns, so collecting goes on for a short
 * while after it. Call startTrackingGlobalListeners() just before creating a grid and the function it returns
 * right after: that gives the function which removes those two listeners again.
 */
type LibraryListener = [EventTarget, string, EventListenerOrEventListenerObject, boolean | AddEventListenerOptions | undefined];
const libraryListenerCollectors = new Set<LibraryListener[]>();
let libraryListenerPatchInstalled = false;
const LIBRARY_SETUP_MS = 400;

function installLibraryListenerPatch(): void {
  if (libraryListenerPatchInstalled) return;
  libraryListenerPatchInstalled = true;
  const proto = EventTarget.prototype;
  const original = proto.addEventListener;
  proto.addEventListener = function patchedAddEventListener(
    this: EventTarget,
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions,
  ): void {
    if (libraryListenerCollectors.size > 0 && listener
      && ((type === 'mousewheel' && this === window) || (type === 'touchmove' && this === document))) {
      libraryListenerCollectors.forEach(collected => collected.push([this, type, listener, options]));
    }
    original.call(this, type, listener, options);
  } as typeof proto.addEventListener;
}

function startTrackingGlobalListeners(): () => () => void {
  installLibraryListenerPatch();
  const collected: LibraryListener[] = [];
  libraryListenerCollectors.add(collected);
  const timer = window.setTimeout(() => libraryListenerCollectors.delete(collected), LIBRARY_SETUP_MS);
  return (): (() => void) => () => {
    window.clearTimeout(timer);
    libraryListenerCollectors.delete(collected);
    collected.splice(0).forEach(([target, type, listener, options]) => target.removeEventListener(type, listener, options));
  };
}

// jspreadsheet-ce keeps ONE global "current worksheet" (jspreadsheet.current) and builds its right-click menu and runs
// every menu action (insert/delete row or column, ...) on it. After a remount or with several tables on the page it can
// still point at an instance that was replaced or torn down; the menu action then ran on that dead sheet and threw
// "Cannot read properties of undefined (reading 'style')" (headers empty) while the visible grid did nothing. So the
// sheet under the pointer is pinned as current before a right-click is handled, and before any press when the current
// one is gone (detached or without headers).
const pinnedContainers = new WeakSet<HTMLElement>();

function pinCurrentWorksheet(container: HTMLElement): void {
  if (pinnedContainers.has(container)) return;
  pinnedContainers.add(container);
  const factory = jspreadsheet as unknown as { current?: { element?: Element; headers?: unknown[] } | null };
  const ownWorksheet = (): { element?: Element; headers?: unknown[] } | null => {
    const holder = container.matches('.jss_container') ? container : container.querySelector<HTMLElement>('.jss_container');
    const candidate = (holder as (HTMLElement & { jssWorksheet?: { headers?: unknown[] } }) | null)?.jssWorksheet;
    return candidate && Array.isArray(candidate.headers) && candidate.headers.length > 0 ? candidate : null;
  };
  const pin = (event: Event): void => {
    const own = ownWorksheet();
    if (!own) return;
    const current = factory.current;
    const stale = !current || !current.element?.isConnected || !Array.isArray(current.headers) || current.headers.length === 0;
    if (event.type === 'contextmenu' || stale) factory.current = own;
  };
  for (const type of ['pointerdown', 'mousedown', 'contextmenu']) container.addEventListener(type, pin, true);
}

function getMountedWorksheet(
  container: HTMLDivElement,
  instance?: JssInstance,
): JssInstance {
  const mountedContainer = container as HTMLDivElement & {
    jspreadsheet?: JssInstance;
    jssWorksheet?: JssInstance;
    spreadsheet?: { worksheets?: JssInstance[] };
  };
  return getWorksheet(instance)
    ?? getWorksheet(mountedContainer.spreadsheet?.worksheets)
    ?? mountedContainer.jspreadsheet
    ?? mountedContainer.jssWorksheet
    ?? null;
}

/**
 * jspreadsheet recreates its coordinate colgroup with a hard-coded 50 px
 * gutter whenever a worksheet is mounted. Apply the user's dimensions to the
 * layout elements themselves so row/column changes cannot reset them.
 */
function applyCoordinateHeaderDimensions(
  container: HTMLElement,
  appearance: SpreadsheetAppearance,
): void {
  const rowIndexWidth = `${appearance.rowIndexWidth}px`;
  const columnIndexHeight = `${appearance.columnIndexHeight}px`;

  container.querySelectorAll<HTMLTableColElement>(
    '.jss_worksheet > colgroup > col:first-child',
  ).forEach(col => {
    col.setAttribute('width', String(appearance.rowIndexWidth));
    col.style.width = rowIndexWidth;
    col.style.minWidth = rowIndexWidth;
    col.style.maxWidth = rowIndexWidth;
  });

  container.querySelectorAll<HTMLElement>('.jss_worksheet .jss_row, .jss_worksheet .jss_selectall')
    .forEach(cell => {
      cell.style.width = rowIndexWidth;
      cell.style.minWidth = rowIndexWidth;
      cell.style.maxWidth = rowIndexWidth;
    });

  container.querySelectorAll<HTMLElement>('.jss_worksheet .jss_selectall').forEach(selectAll => {
    const headerRow = selectAll.parentElement;
    if (!headerRow) return;
    headerRow.style.height = columnIndexHeight;
    headerRow.style.minHeight = columnIndexHeight;
    headerRow.style.maxHeight = columnIndexHeight;
    Array.from(headerRow.children).forEach(cell => {
      if (!(cell instanceof HTMLElement)) return;
      cell.style.height = columnIndexHeight;
      cell.style.minHeight = columnIndexHeight;
      cell.style.maxHeight = columnIndexHeight;
    });
  });
}

/**
 * jspreadsheet's own coordinate header (column letters, row numbers, the
 * corner cell) renders with its default skin -- none of the saved
 * appearance's header border/padding/font settings that
 * getCoordinateStyleAttribute() bakes into the static HTML's <th> cells.
 * Applies the same declarations here via setProperty() (not
 * setAttribute('style', ...), which would wipe out the width/height
 * declarations applyCoordinateHeaderDimensions() sets, regardless of call
 * order) so a read-only grid's header actually matches.
 */
function applyCoordinateHeaderStyle(container: HTMLElement, appearance: SpreadsheetAppearance): void {
  const declarations = getAppearanceCellStyle(appearance, 0, 0, false)
    .split(';')
    .map(declaration => declaration.split(':'))
    .filter((pair): pair is [string, string] => pair.length === 2 && pair[0].trim() !== '');
  container.querySelectorAll<HTMLElement>(
    '.jss_worksheet > thead > tr > *, .jss_worksheet .jss_row',
  ).forEach(cell => {
    declarations.forEach(([property, value]) => cell.style.setProperty(property.trim(), value.trim()));
  });
}

// the outer height of a data row with one line of text in the grid, which the column-letter row follows
const ONE_LINE_ROW_HEIGHT = 33;

/**
 * The header row (column letters) is as high as a data row, unless the person set another height in the appearance
 * options. Its cells carry the header's padding on top of the height, so left alone the row came out about 11 px
 * taller than the rows under it.
 */
function matchHeaderRowToDataRows(container: HTMLElement, appearance: SpreadsheetAppearance): void {
  const dataRows = Array.from(container.querySelectorAll<HTMLElement>('.jss_worksheet > tbody > tr'));
  const headerRow = container.querySelector<HTMLElement>('.jss_worksheet > thead > tr');
  if (dataRows.length === 0 || !headerRow) return;
  // the height of a one-line row: the lowest of the rows (a row with wrapped text is taller than the others)
  // ... but never taller than one line of text: when every row has wrapped text the lowest row is tall, and the letters must not follow it
  const headerFontSize = parseFloat(getComputedStyle(headerRow.firstElementChild ?? headerRow).fontSize) || 16;
  const oneLine = Math.max(ONE_LINE_ROW_HEIGHT, Math.round(headerFontSize * 2.06));
  const wanted = appearance.columnIndexHeight !== DEFAULT_APPEARANCE.columnIndexHeight
    ? appearance.columnIndexHeight
    : Math.min(oneLine, Math.round(Math.min(...dataRows.map(row => row.getBoundingClientRect().height).filter(height => height > 0), 9999)));
  if (!(wanted > 0) || wanted >= 9999) return;
  // the stylesheet fixes the header cells to this variable (with !important): follow the data rows through it
  container.closest<HTMLElement>('.elabftw-spreadsheet-readonly-view')?.style.setProperty('--spreadsheet-column-index-height', `${wanted}px`);
  [headerRow, ...Array.from(headerRow.children)].forEach(node => {
    if (!(node instanceof HTMLElement)) return;
    node.style.setProperty('box-sizing', 'border-box');
    node.style.setProperty('height', `${wanted}px`);
    node.style.setProperty('min-height', `${wanted}px`);
    node.style.setProperty('max-height', `${wanted}px`);
    if (node !== headerRow) {
      // the text line of the header cell plus its padding is taller than the data rows: a table cell never gets lower than its content
      node.style.setProperty('padding-top', '0');
      node.style.setProperty('padding-bottom', '0');
      node.style.setProperty('line-height', '1.2');
    }
  });
}

/**
 * Read each data row's *currently rendered* height straight from the DOM,
 * keyed by its current position -- the source-of-truth counterpart to
 * applySpreadsheetRowHeights() just below (that one pushes stored sizes
 * into the DOM; this one pulls the DOM's own sizes back out). Needed
 * anywhere a remount or an insert/delete is about to happen: stored
 * RowHeights/ColWidths are keyed by index, but inserting or deleting a row
 * shifts every later row's *position* without ever renumbering those
 * stored keys, and a resize the user just made via jspreadsheet's own
 * native drag handles may not have reached the stored data at all yet.
 * Reading directly from the DOM -- which jspreadsheet itself always keeps
 * correctly positioned -- sidesteps both problems at once instead of
 * needing each caller to reindex stored keys by hand.
 */
// The popup's grid (jspreadsheet-ce) gives every row an explicit height of 34 px, while the grid in the text
// leaves rows at their natural height (about 29 px). That library default is not something the person chose,
// so it is never saved: saving it made every row of the table taller after the popup's Update, and rows
// added afterwards came out shorter than the ones around them.
// The grid's fill handle (.jss_corner) sits at the selection's bottom-right and moves with it, so a drag-
// selection keeps running the pointer over it. A pointer over the handle sends its mouseover to the handle
// instead of a cell, and the selection stops following the pointer. While a drag that did not start on the
// handle is held, the handle is therefore made transparent to the pointer (see .jss-selecting in main.scss).
if (typeof document !== 'undefined' && !document.body?.dataset.jssSelectingGuard) {
  const installSelectingGuard = (): void => {
    if (document.body.dataset.jssSelectingGuard) return;
    document.body.dataset.jssSelectingGuard = '1';
    document.addEventListener('mousedown', event => {
      const target = event.target;
      if (event.button !== 0 || !(target instanceof Element)) return;
      if (target.closest('.jss_corner') || !target.closest('.jss_worksheet')) return;
      document.body.classList.add('jss-selecting');
    }, true);
    const release = (): void => document.body.classList.remove('jss-selecting');
    window.addEventListener('mouseup', release, true);
    window.addEventListener('blur', release);
    document.addEventListener('dragend', release, true);
  };
  if (document.body) installSelectingGuard();
  else document.addEventListener('DOMContentLoaded', installSelectingGuard, { once: true });
}
/**
 * Text that reaches the grid's hidden keyboard input (.jss_textarea) without the key presses the type-to-edit
 * handlers listen for -- dead keys (e, a accents), input methods, dictation, autocorrect, a mobile keyboard -- used
 * to stay in that hidden box and be dropped by the next click or Enter, so the cell kept its old value. This
 * hands such text to the cell editor of the selected cell instead.
 */
function rescueSinkText(
  inContainer: (target: Element) => boolean,
  options: {
    singleCell: () => [number, number] | null;
    editorOpen: () => boolean;
    open: (col: number, row: number, value: string) => void;
  },
): { handleInput: (event: Event) => void; handleCompositionEnd: (event: Event) => void } {
  const TEXT_INPUT_TYPES = new Set(['insertText', 'insertCompositionText', 'insertFromComposition', 'insertReplacementText']);
  const flush = (sink: HTMLTextAreaElement): void => {
    if (options.editorOpen()) return;
    const value = sink.value;
    if (value === '') return;
    const cell = options.singleCell();
    if (!cell) return;
    sink.value = '';
    options.open(cell[0], cell[1], value);
  };
  return {
    handleInput: (event: Event): void => {
      const target = event.target;
      if (!(target instanceof HTMLTextAreaElement) || !target.classList.contains('jss_textarea') || !inContainer(target)) return;
      const input = event as InputEvent;
      if (input.isComposing || !TEXT_INPUT_TYPES.has(input.inputType)) return;
      flush(target);
    },
    handleCompositionEnd: (event: Event): void => {
      const target = event.target;
      if (!(target instanceof HTMLTextAreaElement) || !target.classList.contains('jss_textarea') || !inContainer(target)) return;
      // the final text is written to the box just after this event
      window.setTimeout(() => flush(target), 0);
    },
  };
}

const FILLER_COLUMN_WIDTH = 100;

/**
 * The room to the right of a grid that is narrower than its box is drawn as empty, lettered columns (D, E, F...)
 * continuing the real ones, so an active table reads as part of a larger sheet. Purely visual: it takes no pointer
 * input and holds no data. Cheap to call often: the markup is only rebuilt when the geometry changed.
 */
const gridFillerActivators = new WeakMap<HTMLElement, (col: number, row: number) => void>();

/** What a click on an empty lettered column does for this grid: add the columns up to it and select that cell. */
export function setGridFillerActivator(gridEl: HTMLElement, activate: (col: number, row: number) => void): void {
  gridFillerActivators.set(gridEl, activate);
}

/**
 * Takes the columns a press on the grey filler added back off again when nothing was typed in them (the mirror holds
 * values that are not in the worksheet yet, so both are checked).
 */
function dropEmptyColumnsFrom(worksheet: JssInstance, baseCols: number, mirror: unknown[][]): void {
  const data = (worksheet.getData?.() ?? []) as unknown[][];
  const width = Math.max(0, ...data.map(row => row.length), ...mirror.map(row => row.length));
  if (width <= baseCols) return;
  const filled = [...data, ...mirror].some(row => row.slice(baseCols).some(value => String(value ?? '') !== ''));
  if (!filled) worksheet.deleteColumn?.(baseCols, width - baseCols);
}

export function syncGridFiller(
  gridEl: HTMLElement | null,
  visible: boolean,
  activate?: (col: number, row: number) => void,
): void {
  if (!gridEl) return;
  let filler = gridEl.querySelector<HTMLElement>(':scope > .elabftw-spreadsheet-filler');
  const worksheetEl = gridEl.querySelector<HTMLElement>('.jss_worksheet');
  if (!visible || !worksheetEl) {
    filler?.remove();
    return;
  }
  const gridRect = gridEl.getBoundingClientRect();
  const sheetRect = worksheetEl.getBoundingClientRect();
  const free = Math.floor(gridRect.right - sheetRect.right);
  if (free < 24) {
    filler?.remove();
    return;
  }
  const headerRow = worksheetEl.querySelector<HTMLElement>(':scope > thead > tr');
  const rowEls = Array.from(worksheetEl.querySelectorAll<HTMLElement>(':scope > tbody > tr'));
  const headerHeight = headerRow?.offsetHeight ?? 24;
  const rowHeights = rowEls.map(row => row.offsetHeight);
  const dataCols = worksheetEl.querySelectorAll(':scope > thead td[data-x]').length;
  const left = Math.round(sheetRect.right - gridRect.left + gridEl.scrollLeft);
  const top = Math.round(sheetRect.top - gridRect.top + gridEl.scrollTop);
  const key = [free, left, top, headerHeight, rowHeights.join(','), dataCols, Math.round(sheetRect.height)].join('|');
  if (filler) (filler as HTMLElement & { fillerActivate?: typeof activate }).fillerActivate = activate ?? gridFillerActivators.get(gridEl);
  if (filler?.dataset.key === key) return;
  if (!filler) {
    filler = document.createElement('div');
    filler.className = 'elabftw-spreadsheet-filler';
    filler.setAttribute('aria-hidden', 'true');
    gridEl.appendChild(filler);
    // pressing an empty cell starts a new column there: handed to whoever owns the grid
    const created = filler as HTMLElement & { fillerActivate?: typeof activate };
    created.fillerActivate = activate ?? gridFillerActivators.get(gridEl);
    filler.addEventListener('pointerdown', event => {
      const cell = (event.target as Element).closest<HTMLElement>('.fc[data-i][data-r]');
      if (!cell || !created.fillerActivate) return;
      event.preventDefault();
      event.stopPropagation();
      created.fillerActivate(Number(created.dataset.cols) + Number(cell.dataset.i), Number(cell.dataset.r));
    });
  }
  filler.dataset.cols = String(dataCols);
  filler.dataset.key = key;
  filler.style.cssText = `left:${left}px;top:${top}px;width:${free}px;height:${Math.round(sheetRect.height)}px;counter-reset:fcol ${dataCols}`;
  const count = Math.ceil(free / FILLER_COLUMN_WIDTH);
  const headerCells = '<span class="fc"></span>'.repeat(count);
  const rowCells = (row: number): string => Array.from({ length: count }, (_, i) => `<span class="fc" data-i="${i}" data-r="${row}"></span>`).join('');
  filler.innerHTML = `<div class="fc-row fc-head" style="height:${headerHeight}px">${headerCells}</div>`
    + rowHeights.map((height, row) => `<div class="fc-row" style="height:${height}px">${rowCells(row)}</div>`).join('');
}

const JSS_DEFAULT_ROW_HEIGHT = 34;

// True only while the library commits a drag of a row border (see watchRowBorderDrags): the row-resize callbacks use it to tell
// a dragged border from an autofit or a typed height, which never reach beyond their own row.
let rowBorderDragCommit = false;

/**
 * jspreadsheet-ce applies a dragged column border to every selected column, but a dragged row border only to its own row. The same
 * press on the bottom edge of a row header as the library's own (less than 6 px from the bottom) is noted here, and the release,
 * which comes before the library's own handler runs, raises rowBorderDragCommit for that handler's callbacks.
 */
function watchRowBorderDrags(): void {
  if (typeof document === 'undefined') return;
  let pressed = false;
  document.addEventListener('mousedown', event => {
    const header = event.target instanceof Element ? event.target.closest<HTMLElement>('.jss_row[data-y]') : null;
    pressed = !!header && header.getBoundingClientRect().bottom - event.clientY < 6;
  }, true);
  window.addEventListener('mouseup', () => {
    if (!pressed) return;
    pressed = false;
    rowBorderDragCommit = true;
    window.setTimeout(() => { rowBorderDragCommit = false; }, 0);
  }, true);
}
watchRowBorderDrags();

/**
 * A row border was just dragged on `row` (the library has set that one row). When `row` is one of several selected rows, the other
 * selected rows get the same height now and are returned with the heights they had; a border of a row outside the selection, a
 * single selected row, autofit and typed heights change only their own row (null).
 */
function applyRowResizeToSelectedRows(
  worksheet: JssInstance,
  row: number,
  height: number,
): { rows: number[]; oldHeights: Map<number, number> } | null {
  if (!rowBorderDragCommit || !Number.isFinite(height) || height <= 0) return null;
  const selected: number[] = Array.from(worksheet?.getSelectedRows?.() ?? [], Number).filter(Number.isInteger);
  if (selected.length < 2 || !selected.includes(row)) return null;
  const oldHeights = new Map<number, number>();
  const rows = [row];
  selected.forEach(other => {
    const element = worksheet.rows?.[other]?.element as HTMLElement | undefined;
    if (other === row || !element) return;
    oldHeights.set(other, Math.round(element.getBoundingClientRect().height));
    element.style.height = `${height}px`;
    element.setAttribute('height', String(height));
    if (!worksheet.options.rows) worksheet.options.rows = [];
    worksheet.options.rows[other] = { ...(worksheet.options.rows[other] ?? {}), height };
    rows.push(other);
  });
  return rows.length > 1 ? { rows, oldHeights } : null;
}

function readRenderedRowHeights(container: HTMLElement, ignoreLibraryDefault = true): RowHeights | undefined {
  const rowHeights: RowHeights = {};
  let sawRows = false;
  container.querySelectorAll<HTMLTableRowElement>('.jss_worksheet > tbody > tr')
    .forEach((row, rowIndex) => {
      const height = Number.parseFloat(row.style.height || row.getAttribute('height') || '');
      if (!Number.isFinite(height)) return;
      sawRows = true;
      // only the popup's grid has that default: in the grid in the text every height is one the person set
      if (ignoreLibraryDefault && Math.round(height) === JSS_DEFAULT_ROW_HEIGHT) return;
      rowHeights[String(rowIndex)] = Math.max(
        MIN_DATA_ROW_HEIGHT,
        Math.min(MAX_DATA_ROW_HEIGHT, Math.round(height)),
      );
    });
  // rows were measured but all at the default: no row has a height of its own
  return Object.keys(rowHeights).length > 0 ? rowHeights : (sawRows ? {} : undefined);
}

/**
 * The stored row heights brought up to date with what is on screen: a row measured at its own height
 * replaces the old entry, a row at the library default drops its entry (it is back to natural).
 */
function mergeRenderedRowHeights(existing: RowHeights | undefined, container: HTMLElement): RowHeights {
  const merged: RowHeights = { ...(existing ?? {}) };
  container.querySelectorAll<HTMLTableRowElement>('.jss_worksheet > tbody > tr')
    .forEach((row, rowIndex) => {
      const height = Number.parseFloat(row.style.height || row.getAttribute('height') || '');
      if (!Number.isFinite(height)) return;
      if (Math.round(height) === JSS_DEFAULT_ROW_HEIGHT) {
        delete merged[String(rowIndex)];
        return;
      }
      merged[String(rowIndex)] = Math.max(
        MIN_DATA_ROW_HEIGHT,
        Math.min(MAX_DATA_ROW_HEIGHT, Math.round(height)),
      );
    });
  return merged;
}

/** The row heights that are really the person's: the library's own default height is dropped. */
function withoutDefaultRowHeights(rowHeights: RowHeights | undefined): RowHeights | undefined {
  if (!rowHeights) return undefined;
  const kept = Object.fromEntries(Object.entries(rowHeights).filter(([, height]) => Math.round(Number(height)) !== JSS_DEFAULT_ROW_HEIGHT));
  return Object.keys(kept).length > 0 ? kept : undefined;
}

/** RowHeights (string-keyed, as saved/serialized) -> the Map applyCellClipHeights below takes. */
function toRowHeightsMap(rowHeights: RowHeights | undefined): Map<number, number> {
  return new Map(Object.entries(rowHeights ?? {}).map(([key, value]) => [Number(key), value]));
}

// A bare table cell's height is always a floor, never a ceiling, when it
// holds text directly -- confirmed directly (real DOM, live drag) while
// diagnosing rows that would grow to fit a drag-resize but never actually
// shrink below their own content's natural height, however small a height
// the row itself claimed (table-layout:fixed only governs column-width
// distribution, and overflow:hidden on the <td> itself doesn't override
// the browser's row auto-sizing -- neither actually caps a cell shorter
// than its content). A plain block element, unlike a table cell, DOES
// respect overflow:hidden against an explicit height, so wrapping each
// cell's own content in one and sizing that wrapper to whatever room the
// row has left (after the cell's own padding/border) is what actually
// lets a row render smaller than its content, clipping the overflow --
// the same trade-off Excel makes when you drag a row shorter than a line
// of text.
const CELL_CLIP_CLASS = 'jss-cell-clip';

// The rows/columns jspreadsheet reports for an insert (its onbefore/oninsert hooks
// pass [{ row, ... }] / [{ column, ... }]); falls back to the last index, which is
// where an Enter/Tab insert at the edge lands.
function insertedIndexes(inserted: unknown, key: 'row' | 'column', fallback: number): number[] {
  const found = Array.isArray(inserted)
    ? inserted.map(entry => (entry as Record<string, unknown> | null)?.[key]).filter(Number.isInteger) as number[]
    : [];
  return found.length > 0 ? found : [fallback];
}

/**
 * A new cell takes its text and vertical alignment from the cell next to it (above for a new
 * row, to the left for a new column), as in other spreadsheet programs. The default alignment is
 * stored on each existing cell, not in the table-wide style, so a new cell would otherwise come
 * out left-aligned next to centred neighbours.
 */
function inheritCellAlignment(container: HTMLElement | null | undefined, cell: HTMLElement, neighbourCol: number, neighbourRow: number): void {
  const neighbour = container?.querySelector<HTMLElement>(`td[data-x="${neighbourCol}"][data-y="${neighbourRow}"]`);
  if (!neighbour) return;
  if (neighbour.style.textAlign) cell.style.textAlign = neighbour.style.textAlign;
  if (neighbour.style.verticalAlign) cell.style.verticalAlign = neighbour.style.verticalAlign;
}


/**
 * A new row's number cell takes the look of its neighbour's. Without it the row-number cell has no padding
 * or border of its own, which made rows added with Add rows or Insert row shorter than the others.
 */
function inheritRowHeaderStyle(container: HTMLElement | null | undefined, newRow: number): void {
  const header = container?.querySelector<HTMLElement>(`.jss_worksheet > tbody > tr:nth-child(${newRow + 1}) > td.jss_row`);
  if (!header) return;
  const neighbourRow = newRow > 0 ? newRow - 1 : newRow + 1;
  const neighbour = container?.querySelector<HTMLElement>(`.jss_worksheet > tbody > tr:nth-child(${neighbourRow + 1}) > td.jss_row`);
  if (neighbour && neighbour.style.cssText) header.style.cssText = neighbour.style.cssText;
}

/**
 * The look a new row or column gets in the page (its appearance and the alignment it takes from the cell beside it) is
 * applied to the cells a moment after the insert, so the style snapshot the undo entry took at the insert does not have
 * it, and Redo brought the new cells back with the default look. Add it to that entry.
 */
function addInsertedCellStyles(change: StructureChange | null, container: HTMLElement | null | undefined, cells: Array<{ col: number; row: number }>): void {
  if (!change || !container) return;
  const styles = change.afterStyles ?? (change.afterStyles = {});
  cells.forEach(({ col, row }) => {
    const style = container.querySelector<HTMLElement>(`td[data-x="${col}"][data-y="${row}"]`)?.getAttribute('style');
    if (style) styles[`${colLabel(col)}${row + 1}`] = style;
  });
}

/** Show the native resize destination independently of table layout constraints. */
function installRowResizeGuide(container: HTMLElement): void {
  container.addEventListener('mousedown', event => {
    if (event.button !== 0) return;
    const header = event.target instanceof Element ? event.target.closest('.jss_row') : null;
    if (!header) return;
    const startY = event.clientY;
    let guide: HTMLDivElement | null = null;
    let row: HTMLElement | null = null;
    let startBottom = 0;
    let timer = 0;
    const stop = (): void => {
      window.clearTimeout(timer);
      guide?.remove();
      document.removeEventListener('mousemove', move);
      document.removeEventListener('mouseup', stop);
      window.removeEventListener('blur', stop);
    };
    const move = (moveEvent: MouseEvent): void => {
      if (!container.isConnected || moveEvent.buttons === 0) { stop(); return; }
      if (!guide || !row) return;
      const rect = container.getBoundingClientRect();
      const height = Math.max(MIN_DATA_ROW_HEIGHT, Math.min(MAX_DATA_ROW_HEIGHT,
        Math.round(startBottom + moveEvent.clientY - startY - row.getBoundingClientRect().top)));
      guide.style.left = `${Math.max(0, rect.left)}px`;
      guide.style.width = `${Math.max(0, Math.min(rect.right, window.innerWidth) - Math.max(0, rect.left))}px`;
      guide.style.top = `${row.getBoundingClientRect().top + height}px`;
      guide.textContent = `${height}px`;
    };
    // Let jspreadsheet identify the actual row being resized first; don't
    // start a guide for ordinary row selection or double-click autofit.
    timer = window.setTimeout(() => {
      row = container.querySelector<HTMLElement>('.jss_worksheet > tbody > tr.resizing');
      if (!row) { stop(); return; }
      startBottom = row.getBoundingClientRect().bottom;
      guide = document.createElement('div');
      guide.className = 'elabftw-row-resize-guide';
      guide.setAttribute('aria-hidden', 'true');
      document.body.appendChild(guide);
      move(event);
    }, 0);
    document.addEventListener('mousemove', move);
    document.addEventListener('mouseup', stop);
    window.addEventListener('blur', stop);
  });
}

function applyCellClipHeights(container: HTMLElement, manualRowHeights: ReadonlyMap<number, number>): void {
  // The common case for a table that's never had a row drag-resized: no
  // manual heights to apply, and (since this function is the only thing
  // that ever creates a .jss-cell-clip wrapper) no existing wrapper to tear
  // back down either -- genuinely nothing to do. Without this, every
  // repaint still walked every row and every cell just to confirm that,
  // which is pure waste scaling with table size for the majority of tables
  // that have no manually-resized rows at all.
  if (manualRowHeights.size === 0 && !container.querySelector(`.${CELL_CLIP_CLASS}`)) return;
  const rows = container.querySelectorAll<HTMLElement>('.jss_worksheet > tbody > tr');
  rows.forEach((row, rowIndex) => {
    const cells = row.querySelectorAll<HTMLElement>(':scope > td[data-x][data-y], :scope > td.jss_row');
    // Never manually resized (or autofit) -- jspreadsheet's own generic,
    // uncustomized row rendering, which sets *some* style.height on every
    // row regardless of whether a person ever touched it. Capping keyed
    // only on "does a height happen to be present" treated that generic
    // default as a hard ceiling too, silently clipping content on rows
    // nobody asked to shrink. Leave these completely natural/uncapped,
    // unwrapping if an earlier resize (since undone, or shifted by a row
    // insert/delete changing this index's occupant) left a wrapper behind.
    const rowHeight = manualRowHeights.get(rowIndex);
    if (rowHeight === undefined) {
      cells.forEach(cell => {
        const wrapper = cell.querySelector<HTMLElement>(`:scope > .${CELL_CLIP_CLASS}`);
        if (!wrapper) return;
        while (wrapper.firstChild) cell.insertBefore(wrapper.firstChild, wrapper);
        wrapper.remove();
      });
      return;
    }
    // Re-assert the intended height on every call, rather than trusting
    // whatever's currently in the DOM -- applySpreadsheetRowHeights (at
    // mount, and on every hydration retry) writes style.height directly,
    // deliberately bypassing jspreadsheet's own stateful setHeight() API
    // (see its own comment) so restoring a saved size doesn't spam undo
    // history or refire onresizerow. The cost is that jspreadsheet's own
    // internal row-height bookkeeping never learns about that write, and
    // can silently redraw the row back to its own (stale, larger)
    // recollection on some later, unrelated internal repaint -- reported
    // as a row's height (and its now-wrapped, clipped text) reverting to
    // its old size on some tables but not others, depending on whether
    // jspreadsheet happened to redraw since mount. Writing it here too,
    // every settle, keeps it pinned regardless.
    // A manual height is a ceiling for the content, but never below one
    // line of actual text -- otherwise a drag past a single line's worth
    // of height silently hides that line entirely instead of just
    // trimming wrapped overflow, which read as "the text disappeared"
    // rather than "the row got smaller". The floor is read from each
    // cell's own rendered line-height/padding (jspreadsheet's actual
    // font, not a guessed constant), so it tracks whatever font size or
    // wrapping that cell/row is using rather than a flat px minimum.
    let minRowHeight = MIN_DATA_ROW_HEIGHT;
    cells.forEach(cell => {
      if (cell.classList.contains('editor')) return;
      const computed = window.getComputedStyle(cell);
      const verticalChrome = Number.parseFloat(computed.paddingTop)
        + Number.parseFloat(computed.paddingBottom)
        + Number.parseFloat(computed.borderTopWidth)
        + Number.parseFloat(computed.borderBottomWidth);
      const lineHeight = Number.parseFloat(computed.lineHeight);
      const oneLine = Number.isFinite(lineHeight) ? lineHeight : Number.parseFloat(computed.fontSize) * 1.2;
      minRowHeight = Math.max(minRowHeight, Math.ceil(oneLine + verticalChrome));
    });
    const effectiveHeight = Math.max(rowHeight, minRowHeight);
    row.style.height = `${effectiveHeight}px`;
    cells.forEach(cell => {
      // Actively being edited (jspreadsheet's own "editor" class) -- its
      // current child is jspreadsheet's own edit widget, not this cell's
      // real value. Leave it alone entirely so typing and the caret are
      // completely unaffected; it gets wrapped again like any other cell
      // once editing ends and notifyFromMirror settles.
      if (cell.classList.contains('editor')) return;
      const computed = window.getComputedStyle(cell);
      const verticalChrome = Number.parseFloat(computed.paddingTop)
        + Number.parseFloat(computed.paddingBottom)
        + Number.parseFloat(computed.borderTopWidth)
        + Number.parseFloat(computed.borderBottomWidth);
      // Include the index cell too: otherwise its unbounded text keeps
      // the entire row taller.
      // Preserve fractional pixels: rounding down can clip the last pixel
      // of a line even when auto-fit measured enough room for it.
      const clipHeight = Math.max(0, effectiveHeight - verticalChrome);
      let wrapper = cell.querySelector<HTMLElement>(`:scope > .${CELL_CLIP_CLASS}`);
      if (!wrapper) {
        wrapper = document.createElement('div');
        wrapper.className = CELL_CLIP_CLASS;
        while (cell.firstChild) wrapper.appendChild(cell.firstChild);
        cell.appendChild(wrapper);
      }
      wrapper.style.height = `${clipHeight}px`;
      // The wrapper fills the row, so without this its text always sat at
      // the top, whatever vertical alignment the cell asked for (middle by
      // default): rows with a set height looked top-aligned.
      // "safe": text taller than the row then starts at the top and is cut off at the bottom. Plain centring cut
      // off the top and the bottom alike, leaving only the middle of the text readable.
      const alignment = computed.verticalAlign === 'top'
        ? 'flex-start'
        : computed.verticalAlign === 'bottom' ? 'flex-end' : 'center';
      wrapper.style.justifyContent = alignment === 'flex-start' ? alignment : `safe ${alignment}`;
      if (wrapper.style.justifyContent === '') wrapper.style.justifyContent = alignment;
      // Same trap sideways: centred or right-aligned text wider than the column is cut off on both sides (or the
      // start), leaving only its middle visible. Start-align just those cells so the text begins at the left edge.
      wrapper.style.textAlign = '';
      if (wrapper.scrollWidth > wrapper.clientWidth + 1) wrapper.style.textAlign = 'left';
    });
  });
}

/** Column-width counterpart of readRenderedRowHeights() just above. */
function readRenderedColWidths(container: HTMLElement): ColWidths | undefined {
  const dataCols = Array.from(
    container.querySelectorAll<HTMLTableColElement>('.jss_worksheet > colgroup > col'),
  ).slice(1);
  const colWidths: ColWidths = {};
  dataCols.forEach((col, colIndex) => {
    const width = Number.parseFloat(col.style.width || col.getAttribute('width') || '');
    if (!Number.isFinite(width)) return;
    colWidths[String(colIndex)] = Math.max(
      MIN_DATA_COL_WIDTH,
      Math.min(MAX_DATA_COL_WIDTH, Math.round(width)),
    );
  });
  return Object.keys(colWidths).length > 0 ? colWidths : undefined;
}

// Measures how wide a cell's own text actually is (canvas-based, so it
// doesn't depend on the cell's current layout at all) -- shared by
// openSpreadsheetModal's and buildReadOnlySpreadsheetHost's own double-
// click-a-column-border-to-autofit gesture, matching Excel/Sheets.
let measureCanvas: HTMLCanvasElement | null = null;
function measureNaturalCellWidth(cell: HTMLElement): number {
  const computedStyle = window.getComputedStyle(cell);
  measureCanvas ??= document.createElement('canvas');
  const context = measureCanvas.getContext('2d');
  if (!context) return cell.scrollWidth;
  context.font = [
    computedStyle.fontStyle,
    computedStyle.fontVariant,
    computedStyle.fontWeight,
    computedStyle.fontSize,
    computedStyle.fontFamily,
  ].join(' ');
  const textWidth = (cell.textContent ?? '')
    .split(/\r?\n/)
    .reduce((maximum, line) => Math.max(maximum, context.measureText(line).width), 0);
  const horizontalChrome = Number.parseFloat(computedStyle.paddingLeft)
    + Number.parseFloat(computedStyle.paddingRight)
    + Number.parseFloat(computedStyle.borderLeftWidth)
    + Number.parseFloat(computedStyle.borderRightWidth);
  // A little breathing room keeps the fitted value from touching the
  // resize handle and accommodates the header's own sort/menu affordance.
  return Math.ceil(textWidth + horizontalChrome + 12);
}

// Row-height equivalent of measureNaturalCellWidth() above: an offscreen
// probe laid out at the cell's own current width, since text height
// depends on where it wraps.
function measureNaturalCellHeight(cell: HTMLElement): number {
  const computedStyle = window.getComputedStyle(cell);
  const probe = document.createElement('div');
  probe.textContent = cell.textContent ?? '';
  Object.assign(probe.style, {
    position: 'fixed',
    visibility: 'hidden',
    pointerEvents: 'none',
    left: '-10000px',
    top: '0',
    boxSizing: 'border-box',
    width: `${cell.getBoundingClientRect().width}px`,
    height: 'auto',
    minHeight: '0',
    padding: computedStyle.padding,
    border: computedStyle.border,
    font: computedStyle.font,
    lineHeight: computedStyle.lineHeight,
    letterSpacing: computedStyle.letterSpacing,
    whiteSpace: computedStyle.whiteSpace,
    overflowWrap: computedStyle.overflowWrap,
    wordBreak: computedStyle.wordBreak,
  });
  document.body.append(probe);
  const height = probe.getBoundingClientRect().height;
  probe.remove();
  // Leave a small allowance for glyph ink and subpixel rounding between
  // the offscreen block and the table's clipped cell content (notably at
  // browser zoom levels). This is constant, not based on the current row
  // height, so repeated auto-fit cannot keep growing the row.
  return Math.ceil(height) + 2;
}

// When a column narrows, text already wrapped onto multiple lines in that
// column can need more vertical room than a row's own saved/manual height
// still allows -- applyCellClipHeights' own clip wrapper (see its comment)
// keeps the row capped at that stale height regardless, clipping the now-
// longer wrapped text instead of the row visibly growing to fit it. Only
// rows already present in rowHeights are touched here -- a row never
// manually resized (or autofit) stays fully natural/uncapped already, same
// as manuallyResizedRows' own comment at its declaration -- and only ever
// grown, never shrunk, so this can't fight a person's own deliberate
// narrower resize of a row that happens to share this column. Returns
// whether anything actually changed, so a caller can skip reapplying
// row heights/clip wrappers on the (overwhelmingly common) no-op case.
function growRowsForNarrowedColumn(
  container: HTMLElement,
  column: number,
  rowHeights: Map<number, number>,
): boolean {
  let grew = false;
  container.querySelectorAll<HTMLElement>(
    `.jss_worksheet > tbody td[data-x="${column}"][data-y]`,
  ).forEach(cell => {
    const row = Number.parseInt(cell.dataset.y ?? '', 10);
    const current = rowHeights.get(row);
    if (current === undefined) return;
    const natural = Math.min(MAX_DATA_ROW_HEIGHT, measureNaturalCellHeight(cell));
    if (natural > current) {
      rowHeights.set(row, natural);
      grew = true;
    }
  });
  return grew;
}

/** Reapply saved data-row heights after jspreadsheet rebuilds its worksheet DOM. */
function applySpreadsheetRowHeights(
  container: HTMLElement,
  worksheet: JssInstance,
  rowHeights: RowHeights | undefined,
): void {
  if (!rowHeights) return;
  const bodyRows = Array.from(
    container.querySelectorAll<HTMLElement>('.jss_worksheet > tbody > tr'),
  );
  Object.entries(rowHeights).forEach(([rowKey, height]) => {
    const row = Number.parseInt(rowKey, 10);
    if (!Number.isInteger(row) || !Number.isFinite(height)) return;
    // Deliberately DOM-only: worksheet.setHeight() also pushes an undo-
    // history entry and dispatches onresizerow every time it runs, and this
    // function gets called repeatedly (mount, every hydration retry) purely
    // to *restore* a size, not to record a fresh user action. Going through
    // the stateful API there was disrupting jspreadsheet's own resize-drag
    // handling later -- writing the height directly leaves its internal
    // state untouched.
    if (bodyRows[row]) bodyRows[row].style.height = `${height}px`;
  });
}

/**
 * Reapply saved data-column widths after jspreadsheet rebuilds its worksheet
 * DOM -- the column-width equivalent of applySpreadsheetRowHeights() just
 * above. jspreadsheet renders its own <colgroup><col> inside .jss_worksheet;
 * the first <col> there is the row-index gutter (sized separately by
 * applyCoordinateHeaderDimensions()), so data columns start at index 1.
 */
/** A column nobody sized grows to fit its longest value (never shrinks, never past this width: longer text wraps). */
const AUTO_FIT_MAX_COL_WIDTH = 360;
const AUTO_FIT_MAX_CELLS = 2500;
/** Text typed into a column nobody sized (still the default width) widens it to fit, up to the cap, as a fitted paste would have. */
function growUntouchedColumnToFit(cell: HTMLElement | null | undefined, col: number): void {
  const worksheetEl = cell?.closest<HTMLElement>('.jss_worksheet');
  if (!cell || !worksheetEl) return;
  const cols = Array.from(worksheetEl.querySelectorAll<HTMLTableColElement>(':scope > colgroup > col'));
  const colElement = cols[col + 1];
  if (!colElement) return;
  const current = Number.parseFloat(colElement.getAttribute('width') ?? '') || 0;
  // untouched = still the default width, or still the width this function gave it (a person's drag changes it, and ends the automatic fit)
  if (current !== DEFAULT_DATA_COL_WIDTH && String(current) !== colElement.dataset.autoFit) return;
  const target = Math.min(AUTO_FIT_MAX_COL_WIDTH, measureNaturalCellWidth(cell));
  if (target <= current) return;
  colElement.setAttribute('width', String(target));
  colElement.dataset.autoFit = String(target);
  window.dispatchEvent(new Event('elabftw-spreadsheet-layout'));
}

function isUserSizedWidth(width: number | undefined): boolean {
  return width !== undefined && width !== DEFAULT_DATA_COL_WIDTH;
}

function fitUnsizedColumns(
  container: HTMLElement,
  dataCols: HTMLTableColElement[],
  sized: ColWidths,
): void {
  const cells = container.querySelectorAll<HTMLElement>('.jss_worksheet > tbody td[data-x][data-y]');
  if (cells.length === 0 || cells.length > AUTO_FIT_MAX_CELLS) return;
  const widest = new Map<number, number>();
  cells.forEach(cell => {
    const col = Number.parseInt(cell.dataset.x ?? '', 10);
    // A saved width equal to the default (what a new or pasted sheet is stored with) counts as not sized: it is fitted too.
    if (!Number.isInteger(col) || isUserSizedWidth(sized[String(col)]) || (cell.textContent ?? '').trim() === '') return;
    widest.set(col, Math.max(widest.get(col) ?? 0, measureNaturalCellWidth(cell)));
  });
  widest.forEach((natural, col) => {
    const colElement = dataCols[col];
    if (!colElement) return;
    const current = Number.parseFloat(colElement.getAttribute('width') ?? '') || 0;
    const target = Math.min(AUTO_FIT_MAX_COL_WIDTH, Math.max(MIN_DATA_COL_WIDTH, natural));
    if (target > current) colElement.setAttribute('width', String(target));
  });
}

function applySpreadsheetColWidths(
  container: HTMLElement,
  worksheet: JssInstance,
  colWidths: ColWidths | undefined,
): void {
  const dataCols = Array.from(
    container.querySelectorAll<HTMLTableColElement>('.jss_worksheet > colgroup > col'),
  ).slice(1);
  if (colWidths) fitUnsizedColumns(container, dataCols, colWidths);
  if (!colWidths) return;
  Object.entries(colWidths).forEach(([colKey, width]) => {
    const col = Number.parseInt(colKey, 10);
    if (!Number.isInteger(col) || !Number.isFinite(width)) return;
    const colElement = dataCols[col];
    if (!colElement) return;
    // A default-width column that was fitted to its text above keeps the fitted width.
    if (width === DEFAULT_DATA_COL_WIDTH && (Number.parseFloat(colElement.getAttribute('width') ?? '') || 0) > width) return;
    // Attribute-ONLY, deliberately no style.width. jspreadsheet-ce's own
    // setWidth() (used by the real mouse-drag) only ever does
    // colElement.setAttribute("width", ...) -- it never touches style.width.
    // A CSS width always wins over the legacy HTML width attribute for
    // rendering, so setting style.width here (as earlier versions of this
    // function did) permanently froze the column at that pixel size: every
    // later attribute-only update from a genuine user drag kept landing on
    // the DOM, but the browser kept rendering the stale CSS value forever,
    // making the drag look like it silently did nothing. No worksheet.
    // setWidth() call either -- that API also pushes an undo-history entry
    // and dispatches onresizecolumn every time it runs, and this function
    // is invoked repeatedly (mount, every hydration retry) purely to
    // *restore* a previously-saved size, not to record a fresh user action.
    colElement.setAttribute('width', String(width));
  });
}

function getComputedDataFromDOM(container: HTMLElement): AOA {
  // Keyed by each cell's own data-x/data-y, not tr/td traversal order:
  // jspreadsheet's row-header td carries no data-x/data-y (hence the old
  // "skip index 0" rule here), but that rule silently misaligned every
  // other column too wherever a row's td count didn't match that
  // assumption exactly (a frozen column, a leftover selection helper
  // element, a jagged row). Reading each cell's own coordinates instead
  // makes this immune to td ordering/count entirely.
  const result: AOA = [];
  const cells = container.querySelectorAll<HTMLElement>('.jss_worksheet td[data-x][data-y]');
  cells.forEach(cell => {
    const col = Number.parseInt(cell.dataset.x ?? '', 10);
    const row = Number.parseInt(cell.dataset.y ?? '', 10);
    if (!Number.isInteger(col) || !Number.isInteger(row) || col < 0 || row < 0) return;
    if (!result[row]) result[row] = [];
    result[row][col] = cell.textContent?.trim() ?? '';
  });
  for (let row = 0; row < result.length; row++) {
    if (!result[row]) result[row] = [];
    for (let col = 0; col < result[row].length; col++) {
      if (result[row][col] === undefined) result[row][col] = '';
    }
  }
  return result;
}

function createInput(type: string, value: string, label: string): HTMLInputElement {
  const input = document.createElement('input');
  input.type = type;
  input.value = value;
  input.className = 'form-control form-control-sm';
  input.setAttribute('aria-label', label);
  input.title = label;
  return input;
}

function createLabeledControl(labelText: string, control: HTMLElement): HTMLLabelElement {
  const label = document.createElement('label');
  label.className = 'inline-spreadsheet-appearance-control';
  const text = document.createElement('span');
  text.textContent = labelText;
  label.append(text, control);
  return label;
}

// onIconClick is only passed for color swatches: clicking the swatch itself
// still opens the native color picker (the <label>'s default behavior for
// its wrapped <input>), but clicking the icon re-applies whatever color is
// already selected instead of also opening that picker -- preventDefault/
// stopPropagation here is what stops the label from forwarding the click
// to the input the way it normally would.
function createIconControl(
  icon: string,
  labelText: string,
  control: HTMLElement,
  onIconClick?: (event: MouseEvent) => void,
): HTMLLabelElement {
  const label = createLabeledControl('', control);
  label.classList.add('inline-spreadsheet-compact-control');
  label.title = labelText;
  if (onIconClick) {
    const iconButton = document.createElement('button');
    iconButton.type = 'button';
    iconButton.className = 'inline-spreadsheet-control-icon inline-spreadsheet-control-icon-button';
    iconButton.innerHTML = icon;
    iconButton.setAttribute('aria-label', labelText);
    iconButton.addEventListener('click', event => {
      event.preventDefault();
      event.stopPropagation();
      onIconClick(event);
    });
    label.prepend(iconButton);
  } else {
    const iconElement = document.createElement('span');
    iconElement.className = 'inline-spreadsheet-control-icon';
    iconElement.innerHTML = icon;
    iconElement.setAttribute('aria-hidden', 'true');
    label.prepend(iconElement);
  }
  return label;
}

function createStepperControl(
  input: HTMLInputElement,
  labelText: string,
): HTMLDivElement {
  const group = document.createElement('div');
  group.className = 'inline-spreadsheet-stepper';
  group.title = labelText;
  const decrease = document.createElement('button');
  decrease.type = 'button';
  decrease.className = 'inline-spreadsheet-icon-button';
  decrease.textContent = '−';
  decrease.setAttribute('aria-label', `Decrease ${labelText}`);
  const increase = document.createElement('button');
  increase.type = 'button';
  increase.className = 'inline-spreadsheet-icon-button';
  increase.textContent = '+';
  increase.setAttribute('aria-label', `Increase ${labelText}`);
  const step = (direction: number): void => {
    if (direction > 0) {
      input.stepUp();
    } else {
      input.stepDown();
    }
    input.dispatchEvent(new Event('change'));
  };
  decrease.addEventListener('click', () => step(-1));
  increase.addEventListener('click', () => step(1));
  group.append(decrease, input, increase);
  return group;
}

function createOverlay(initial: SpreadsheetData, isEditing: boolean, offerPlateButton = initial.kind === 'well-plate'): {
  overlay: HTMLDivElement;
  sheetHost: HTMLDivElement;
  insertBtn: HTMLButtonElement;
  cancelBtn: HTMLButtonElement;
  /** Well plates only: save and go back to the plate popup. */
  plateBtn: HTMLButtonElement | null;
  undoBtn: HTMLButtonElement;
  redoBtn: HTMLButtonElement;
  addRowBtn: HTMLButtonElement;
  addRowsInput: HTMLInputElement;
  addColBtn: HTMLButtonElement;
  resizeBtn: HTMLButtonElement;
  rowsInput: HTMLInputElement;
  colsInput: HTMLInputElement;
  captionInput: HTMLInputElement;
  presetSelect: HTMLSelectElement;
  /** Standard spreadsheets only: opens the panel that turns the sheet into a well plate. */
  convertPlateBtn: HTMLButtonElement;
  convertPlatePanel: HTMLDivElement;
  formulaButtons: NodeListOf<HTMLButtonElement>;
  formulaFunctionSelect: HTMLSelectElement;
  formulaCellLabel: HTMLSpanElement;
  formulaInput: HTMLInputElement;
  formulaStatus: HTMLSpanElement;
  formulaBar: HTMLDivElement;
  borderWidthInput: HTMLInputElement;
  borderColorInput: HTMLInputElement;
  cellColorInput: HTMLInputElement;
  alternateRowsInput: HTMLInputElement;
  alternateRowColorInput: HTMLInputElement;
  alternateColumnsInput: HTMLInputElement;
  alternateColumnColorInput: HTMLInputElement;
  tableWidthInput: HTMLInputElement;
  tableAlignmentSelect: HTMLSelectElement;
  tableBorderWidthInput: HTMLInputElement;
  tableBorderStyleSelect: HTMLSelectElement;
  tableBorderColorInput: HTMLInputElement;
  tableBackgroundColorInput: HTMLInputElement;
  tableNoBackgroundInput: HTMLInputElement;
  tableCellSpacingInput: HTMLInputElement;
  cellPaddingInput: HTMLInputElement;
  rowIndexWidthInput: HTMLInputElement;
  columnIndexHeightInput: HTMLInputElement;
  appearanceScopeSelect: HTMLSelectElement;
  applyAppearanceBtn: HTMLButtonElement;
  saveAppearanceDefaultBtn: HTMLButtonElement;
  appearanceStatus: HTMLSpanElement;
  defaultCellNoColorInput: HTMLInputElement;
  defaultCellBorderStyleSelect: HTMLSelectElement;
  defaultFontFamilySelect: HTMLSelectElement;
  defaultFontSizeInput: HTMLInputElement;
  defaultFontBoldInput: HTMLInputElement;
  defaultFontItalicInput: HTMLInputElement;
  defaultFontUnderlineInput: HTMLInputElement;
  defaultFontTextColorInput: HTMLInputElement;
  defaultFontNoTextColorInput: HTMLInputElement;
  defaultFontTextAlignSelect: HTMLSelectElement;
  defaultFontVerticalAlignSelect: HTMLSelectElement;
  cellFormatColorInput: HTMLInputElement;
  cellFormatBorderColorInput: HTMLInputElement;
  cellFormatBorderStyleSelect: HTMLSelectElement;
  cellFormatBorderWidthInput: HTMLInputElement;
  cellFormatFontFamilySelect: HTMLSelectElement;
  cellFormatFontSizeInput: HTMLInputElement;
  cellFormatBoldInput: HTMLInputElement;
  cellFormatItalicInput: HTMLInputElement;
  cellFormatUnderlineInput: HTMLInputElement;
  cellFormatTextColorInput: HTMLInputElement;
  cellFormatTextAlignSelect: HTMLSelectElement;
  cellFormatVerticalAlignSelect: HTMLSelectElement;
  rowHeightInput: HTMLInputElement;
  clearCellFormatBtn: HTMLButtonElement;
  autofitRowsBtn: HTMLButtonElement;
  autofitColumnsBtn: HTMLButtonElement;
  autofitAllBtn: HTMLButtonElement;
  cellFormatStatus: HTMLSpanElement;
  cellFormatNoColorInput: HTMLInputElement;
  cellFormatNoTextColorInput: HTMLInputElement;
} {
  const overlay = document.createElement('div');
  overlay.className = 'inline-spreadsheet-overlay';

  const dialog = document.createElement('div');
  dialog.className = 'inline-spreadsheet-dialog';

  const title = document.createElement('h5');
  title.textContent = isEditing ? 'Edit spreadsheet' : 'Insert spreadsheet';
  title.className = 'mb-2';
  // small "i" like the other windows: this window sits above the guide popup, so it opens the card on the What's new page in a new tab
  const guideLink = document.createElement('a');
  guideLink.className = 'btn btn-link guide-info-btn p-0 ml-1';
  const guideCard = 'guide-spreadsheets';
  guideLink.href = `whats-new.php#whats-new-${guideCard}`;
  guideLink.target = '_blank';
  guideLink.rel = 'noopener';
  guideLink.title = 'About spreadsheets in the guide';
  guideLink.setAttribute('aria-label', 'About spreadsheets in the guide');
  guideLink.innerHTML = '<i class="fas fa-circle-info" aria-hidden="true"></i>';
  title.appendChild(guideLink);
  dialog.appendChild(title);

  const settings = document.createElement('div');
  settings.className = 'inline-spreadsheet-settings';

  const presetSelect = document.createElement('select');
  presetSelect.className = 'form-control form-control-sm';
  presetSelect.setAttribute('aria-label', 'Spreadsheet layout');
  presetSelect.innerHTML = `
    <option value="custom">Custom spreadsheet</option>
    <option value="notebook">Benchling-style data table</option>
    ${WELL_PLATE_PRESETS.map(preset => `<option value="plate-${preset.wells}">${preset.wells}-well plate (${preset.rows} × ${preset.cols})</option>`).join('')}
  `;
  presetSelect.value = initial.kind === 'notebook'
    ? 'notebook'
    : (initial.kind === 'well-plate' ? `plate-${initial.plateSize ?? 96}` : 'custom');

  const rowsInput = createInput('number', String(initial.rows), 'Rows');
  rowsInput.min = '1';
  rowsInput.max = String(MAX_DIMENSION);
  const colsInput = createInput('number', String(initial.cols), 'Columns');
  colsInput.min = '1';
  colsInput.max = String(MAX_DIMENSION);
  const captionInput = createInput('text', initial.caption ?? '', 'Caption shown above the table');
  captionInput.placeholder = 'Caption (shown above the table)';
  captionInput.classList.add('inline-spreadsheet-caption-input');

  const resizeBtn = document.createElement('button');
  resizeBtn.type = 'button';
  resizeBtn.innerHTML = '<i class="fas fa-expand-arrows-alt" aria-hidden="true"></i>';
  resizeBtn.title = 'Apply row and column count';
  resizeBtn.setAttribute('aria-label', 'Apply row and column count');
  resizeBtn.className = 'btn btn-sm btn-outline-secondary';

  const rowsControl = createLabeledControl('Rows', rowsInput);
  rowsControl.classList.add('inline-spreadsheet-size-control');
  const colsControl = createLabeledControl('Columns', colsInput);
  colsControl.classList.add('inline-spreadsheet-size-control');

  const sizeButtons = document.createElement('div');
  sizeButtons.className = 'inline-spreadsheet-size-actions';
  const undoBtn = document.createElement('button');
  undoBtn.type = 'button';
  undoBtn.innerHTML = '<i class="fas fa-undo" aria-hidden="true"></i>';
  undoBtn.title = 'Undo (Ctrl/Cmd+Z)';
  undoBtn.setAttribute('aria-label', 'Undo');
  undoBtn.className = 'btn btn-sm btn-outline-secondary';
  const redoBtn = document.createElement('button');
  redoBtn.type = 'button';
  redoBtn.innerHTML = '<i class="fas fa-redo" aria-hidden="true"></i>';
  redoBtn.title = 'Redo (Ctrl/Cmd+Shift+Z)';
  redoBtn.setAttribute('aria-label', 'Redo');
  redoBtn.className = 'btn btn-sm btn-outline-secondary';
  const addRowBtn = document.createElement('button');
  addRowBtn.type = 'button';
  addRowBtn.textContent = 'Add rows';
  addRowBtn.title = 'Add this many rows at the bottom';
  addRowBtn.className = 'btn btn-sm btn-outline-secondary';
  const addRowsInput = document.createElement('input');
  addRowsInput.type = 'number';
  addRowsInput.min = '1';
  addRowsInput.max = String(MAX_DIMENSION);
  addRowsInput.value = '1';
  addRowsInput.className = 'form-control form-control-sm';
  addRowsInput.style.width = '4rem';
  addRowsInput.setAttribute('aria-label', 'Number of rows to add');
  const addColBtn = document.createElement('button');
  addColBtn.type = 'button';
  addColBtn.innerHTML = '<i class="fas fa-plus" aria-hidden="true"></i> <i class="fas fa-columns" aria-hidden="true"></i>';
  addColBtn.title = 'Add one column on the right';
  addColBtn.className = 'btn btn-sm btn-outline-secondary';
  sizeButtons.appendChild(resizeBtn);

  settings.append(presetSelect, rowsControl, colsControl, sizeButtons, captionInput);
  const convertPlateBtn = document.createElement('button');
  convertPlateBtn.type = 'button';
  convertPlateBtn.className = 'btn btn-sm btn-outline-secondary inline-spreadsheet-convert-plate';
  convertPlateBtn.textContent = 'Convert to well plate…';
  convertPlateBtn.hidden = true;
  convertPlateBtn.title = 'Turn this spreadsheet into a well plate: rows become A, B, C…, columns 1, 2, 3…';
  settings.append(convertPlateBtn);
  dialog.appendChild(settings);
  const convertPlatePanel = document.createElement('div');
  convertPlatePanel.className = 'inline-spreadsheet-convert-plate-panel';
  convertPlatePanel.hidden = true;
  convertPlatePanel.style.cssText = 'margin:.4rem 0;padding:.5rem .75rem;border:1px solid #adb5bd;border-radius:.25rem;font-size:.85rem';
  dialog.appendChild(convertPlatePanel);

  const appearance = normalizeAppearance(initial.appearance);
  const appearancePanel = document.createElement('details');
  appearancePanel.className = 'inline-spreadsheet-appearance';
  const appearanceSummary = document.createElement('summary');
  appearanceSummary.textContent = 'Table and cell appearance';
  appearancePanel.appendChild(appearanceSummary);
  const tableAppearanceLabel = document.createElement('strong');
  tableAppearanceLabel.textContent = 'Table defaults';
  const tableAppearanceGrid = document.createElement('div');
  tableAppearanceGrid.className = 'inline-spreadsheet-appearance-grid';

  const tableWidthInput = createInput(
    'number',
    String(appearance.tableWidth),
    'Default table width in percent; zero uses automatic width',
  );
  tableWidthInput.min = '0';
  tableWidthInput.max = '100';
  const tableAlignmentSelect = document.createElement('select');
  tableAlignmentSelect.className = 'form-control form-control-sm';
  tableAlignmentSelect.setAttribute('aria-label', 'Default table alignment');
  tableAlignmentSelect.innerHTML = `
    <option value="left">Left</option>
    <option value="center">Center</option>
    <option value="right">Right</option>
  `;
  tableAlignmentSelect.value = appearance.tableAlignment;
  const tableBorderWidthInput = createInput(
    'number',
    String(appearance.tableBorderWidth),
    'Default table border width',
  );
  tableBorderWidthInput.min = '0';
  tableBorderWidthInput.max = String(MAX_TABLE_BORDER);
  const tableBorderStyleSelect = document.createElement('select');
  tableBorderStyleSelect.className = 'form-control form-control-sm';
  tableBorderStyleSelect.setAttribute('aria-label', 'Default table border style');
  tableBorderStyleSelect.innerHTML = `
    <option value="solid">Solid</option>
    <option value="dashed">Dashed</option>
    <option value="dotted">Dotted</option>
    <option value="double">Double</option>
    <option value="none">No border</option>
  `;
  tableBorderStyleSelect.value = appearance.tableBorderStyle;
  const tableBorderColorInput = createInput(
    'color',
    appearance.tableBorderColor,
    'Default table border color',
  );
  const tableBackgroundColorInput = createInput(
    'color',
    appearance.tableBackgroundColor,
    'Default table background color',
  );
  const tableNoBackgroundInput = document.createElement('input');
  tableNoBackgroundInput.type = 'checkbox';
  tableNoBackgroundInput.checked = appearance.tableNoBackground;
  tableNoBackgroundInput.setAttribute('aria-label', 'No default table background color');
  tableBackgroundColorInput.disabled = tableNoBackgroundInput.checked;
  const tableCellSpacingInput = createInput(
    'number',
    String(appearance.tableCellSpacing),
    'Default table cell spacing',
  );
  tableCellSpacingInput.min = '0';
  tableCellSpacingInput.max = '50';
  const cellPaddingInput = createInput(
    'number',
    String(appearance.cellPadding),
    'Default cell padding',
  );
  cellPaddingInput.min = '0';
  cellPaddingInput.max = '50';
  const rowIndexWidthInput = createInput(
    'number',
    String(appearance.rowIndexWidth),
    'Width of the row-number or row-letter index column',
  );
  rowIndexWidthInput.min = String(MIN_ROW_INDEX_WIDTH);
  rowIndexWidthInput.max = String(MAX_ROW_INDEX_WIDTH);
  const columnIndexHeightInput = createInput(
    'number',
    String(appearance.columnIndexHeight),
    'Height of the column-letter or column-number index row',
  );
  columnIndexHeightInput.min = String(MIN_COLUMN_INDEX_HEIGHT);
  columnIndexHeightInput.max = String(MAX_COLUMN_INDEX_HEIGHT);
  tableAppearanceGrid.append(
    createIconControl('<i class="fas fa-arrows-alt-h"></i>', 'Table width (0 is automatic)', tableWidthInput),
    createIconControl('<i class="fas fa-align-center"></i>', 'Table alignment', tableAlignmentSelect),
    createIconControl('<i class="fas fa-border-all"></i>', 'Table border width', tableBorderWidthInput),
    createIconControl('<i class="fas fa-border-style"></i>', 'Table border style', tableBorderStyleSelect),
    createIconControl('<i class="fas fa-square"></i>', 'Table border color', tableBorderColorInput),
    createIconControl('<i class="fas fa-fill-drip"></i>', 'Table background', tableBackgroundColorInput),
    createIconControl('<i class="fas fa-ban"></i>', 'No table background', tableNoBackgroundInput),
    createIconControl('<i class="fas fa-th"></i>', 'Cell spacing', tableCellSpacingInput),
    createIconControl('<i class="fas fa-expand"></i>', 'Cell padding', cellPaddingInput),
    createIconControl('<i class="fas fa-arrows-alt-h"></i>', 'Row index width', rowIndexWidthInput),
    createIconControl('<i class="fas fa-arrows-alt-v"></i>', 'Column index height', columnIndexHeightInput),
  );
  appearancePanel.append(tableAppearanceLabel, tableAppearanceGrid);

  const savedCellDefaults = appearance.cellStyle;
  const cellAppearanceLabel = document.createElement('strong');
  cellAppearanceLabel.textContent = 'Cell defaults';
  const appearanceGrid = document.createElement('div');
  appearanceGrid.className = 'inline-spreadsheet-appearance-grid';

  const borderWidthInput = createInput(
    'number',
    String(appearance.borderWidth),
    'Default cell border width',
  );
  borderWidthInput.min = '0';
  borderWidthInput.max = String(MAX_TABLE_BORDER);
  const borderColorInput = createInput('color', appearance.borderColor, 'Default border color');
  const cellColorInput = createInput('color', appearance.cellColor, 'Default cell color');
  const defaultCellNoColorInput = document.createElement('input');
  defaultCellNoColorInput.type = 'checkbox';
  defaultCellNoColorInput.checked = savedCellDefaults?.backgroundColor === null;
  defaultCellNoColorInput.setAttribute('aria-label', 'No default cell background color');
  cellColorInput.disabled = defaultCellNoColorInput.checked;
  const defaultCellBorderStyleSelect = document.createElement('select');
  defaultCellBorderStyleSelect.className = 'form-control form-control-sm';
  defaultCellBorderStyleSelect.setAttribute('aria-label', 'Default cell border style');
  defaultCellBorderStyleSelect.innerHTML = `
    <option value="solid">Solid</option>
    <option value="dashed">Dashed</option>
    <option value="dotted">Dotted</option>
    <option value="double">Double</option>
    <option value="none">No border</option>
  `;
  defaultCellBorderStyleSelect.value = savedCellDefaults?.borderStyle ?? 'solid';
  const alternateRowColorInput = createInput(
    'color',
    appearance.alternateRowColor,
    'Alternating row color',
  );
  const alternateColumnColorInput = createInput(
    'color',
    appearance.alternateColumnColor,
    'Alternating column color',
  );
  const alternateRowsInput = document.createElement('input');
  alternateRowsInput.type = 'checkbox';
  alternateRowsInput.checked = appearance.alternateRows;
  alternateRowsInput.setAttribute('aria-label', 'Use alternating row color');
  const alternateColumnsInput = document.createElement('input');
  alternateColumnsInput.type = 'checkbox';
  alternateColumnsInput.checked = appearance.alternateColumns;
  alternateColumnsInput.setAttribute('aria-label', 'Use alternating column color');

  appearanceGrid.append(
    createIconControl('<i class="fas fa-border-all"></i>', 'Default cell border width', borderWidthInput),
    createIconControl('<i class="fas fa-square"></i>', 'Default cell border color', borderColorInput),
    createIconControl('<i class="fas fa-border-style"></i>', 'Default cell border style', defaultCellBorderStyleSelect),
    createIconControl(
      '<i class="fas fa-fill-drip"></i>',
      'Default cell color',
      cellColorInput,
      () => cellColorInput.dispatchEvent(new Event('change')),
    ),
    createIconControl('<i class="fas fa-ban"></i>', 'No default cell color', defaultCellNoColorInput),
    createIconControl('<i class="fas fa-grip-lines"></i>', 'Use alternating row color', alternateRowsInput),
    createIconControl('<i class="fas fa-fill-drip"></i>', 'Alternating row color', alternateRowColorInput),
    createIconControl('<i class="fas fa-columns"></i>', 'Use alternating column color', alternateColumnsInput),
    createIconControl('<i class="fas fa-fill-drip"></i>', 'Alternating column color', alternateColumnColorInput),
  );
  appearancePanel.append(cellAppearanceLabel, appearanceGrid);

  const fontAppearanceLabel = document.createElement('strong');
  fontAppearanceLabel.textContent = 'Font defaults';
  const fontAppearanceGrid = document.createElement('div');
  fontAppearanceGrid.className = 'inline-spreadsheet-appearance-grid';
  const defaultFontFamilySelect = document.createElement('select');
  defaultFontFamilySelect.className = 'form-control form-control-sm';
  defaultFontFamilySelect.setAttribute('aria-label', 'Default cell font family');
  defaultFontFamilySelect.innerHTML = `
    <option value="">Default font</option>
    <option value="Arial, sans-serif">Arial</option>
    <option value="Verdana, sans-serif">Verdana</option>
    <option value="Georgia, serif">Georgia</option>
    <option value="'Times New Roman', serif">Times New Roman</option>
    <option value="'Courier New', monospace">Courier New</option>
  `;
  defaultFontFamilySelect.value = savedCellDefaults?.fontFamily ?? '';
  const defaultFontSizeInput = createInput(
    'number',
    String(savedCellDefaults?.fontSize ?? 12),
    'Default cell font size in points',
  );
  defaultFontSizeInput.min = '6';
  defaultFontSizeInput.max = '72';
  const defaultFontBoldInput = document.createElement('input');
  defaultFontBoldInput.type = 'checkbox';
  defaultFontBoldInput.checked = savedCellDefaults?.bold ?? false;
  defaultFontBoldInput.setAttribute('aria-label', 'Bold cells by default');
  defaultFontBoldInput.className = 'inline-spreadsheet-icon-toggle';
  defaultFontBoldInput.dataset.icon = 'B';
  const defaultFontItalicInput = document.createElement('input');
  defaultFontItalicInput.type = 'checkbox';
  defaultFontItalicInput.checked = savedCellDefaults?.italic ?? false;
  defaultFontItalicInput.setAttribute('aria-label', 'Italicize cells by default');
  defaultFontItalicInput.className = 'inline-spreadsheet-icon-toggle inline-spreadsheet-icon-italic';
  defaultFontItalicInput.dataset.icon = 'I';
  const defaultFontUnderlineInput = document.createElement('input');
  defaultFontUnderlineInput.type = 'checkbox';
  defaultFontUnderlineInput.checked = savedCellDefaults?.underline ?? false;
  defaultFontUnderlineInput.setAttribute('aria-label', 'Underline cells by default');
  defaultFontUnderlineInput.className = 'inline-spreadsheet-icon-toggle inline-spreadsheet-icon-underline';
  defaultFontUnderlineInput.dataset.icon = 'U';
  const defaultFontTextColorInput = createInput(
    'color',
    savedCellDefaults?.textColor ?? '#212529',
    'Default cell text color',
  );
  const defaultFontNoTextColorInput = document.createElement('input');
  defaultFontNoTextColorInput.type = 'checkbox';
  defaultFontNoTextColorInput.checked = savedCellDefaults?.textColor === null;
  defaultFontNoTextColorInput.setAttribute('aria-label', 'No default cell text color');
  defaultFontNoTextColorInput.className = 'inline-spreadsheet-icon-toggle';
  defaultFontNoTextColorInput.dataset.icon = '∅';
  defaultFontTextColorInput.disabled = defaultFontNoTextColorInput.checked;
  const defaultFontTextAlignSelect = document.createElement('select');
  defaultFontTextAlignSelect.className = 'form-control form-control-sm';
  defaultFontTextAlignSelect.setAttribute('aria-label', 'Default cell horizontal alignment');
  defaultFontTextAlignSelect.innerHTML = `
    <option value="">Default</option>
    <option value="left">Left</option>
    <option value="center">Center</option>
    <option value="right">Right</option>
    <option value="justify">Justify</option>
  `;
  defaultFontTextAlignSelect.value = savedCellDefaults?.textAlign ?? '';
  const defaultFontVerticalAlignSelect = document.createElement('select');
  defaultFontVerticalAlignSelect.className = 'form-control form-control-sm';
  defaultFontVerticalAlignSelect.setAttribute('aria-label', 'Default cell vertical alignment');
  defaultFontVerticalAlignSelect.innerHTML = `
    <option value="">Default</option>
    <option value="top">Top</option>
    <option value="middle">Middle</option>
    <option value="bottom">Bottom</option>
  `;
  defaultFontVerticalAlignSelect.value = savedCellDefaults?.verticalAlign ?? '';
  const createAlignmentButtons = (
    select: HTMLSelectElement,
    options: Array<{ value: string; label: string; icon: string }>,
  ): HTMLDivElement => {
    const group = document.createElement('div');
    group.className = 'inline-spreadsheet-alignment-buttons';
    select.classList.add('d-none');
    group.appendChild(select);
    const buttons = options.map(option => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'inline-spreadsheet-icon-button';
      button.title = option.label;
      button.setAttribute('aria-label', option.label);
      button.setAttribute('aria-pressed', String(select.value === option.value));
      button.innerHTML = option.icon;
      button.addEventListener('click', () => {
        select.value = option.value;
        buttons.forEach(candidate => candidate.setAttribute(
          'aria-pressed',
          String(candidate === button),
        ));
        select.dispatchEvent(new Event('change'));
      });
      return button;
    });
    group.append(...buttons);
    return group;
  };
  const defaultHorizontalAlignmentButtons = createAlignmentButtons(defaultFontTextAlignSelect, [
    { value: 'left', label: 'Align left', icon: '<i class="fas fa-align-left" aria-hidden="true"></i>' },
    { value: 'center', label: 'Align center', icon: '<i class="fas fa-align-center" aria-hidden="true"></i>' },
    { value: 'right', label: 'Align right', icon: '<i class="fas fa-align-right" aria-hidden="true"></i>' },
    { value: 'justify', label: 'Justify', icon: '<i class="fas fa-align-justify" aria-hidden="true"></i>' },
  ]);
  const defaultVerticalAlignmentButtons = createAlignmentButtons(defaultFontVerticalAlignSelect, [
    { value: 'top', label: 'Align top', icon: '<i class="fas fa-align-left fa-rotate-90" aria-hidden="true"></i>' },
    { value: 'middle', label: 'Align middle', icon: '<i class="fas fa-align-center fa-rotate-90" aria-hidden="true"></i>' },
    { value: 'bottom', label: 'Align bottom', icon: '<i class="fas fa-align-right fa-rotate-90" aria-hidden="true"></i>' },
  ]);
  fontAppearanceGrid.append(
    createIconControl('<i class="fas fa-font"></i>', 'Default font family', defaultFontFamilySelect),
    createStepperControl(defaultFontSizeInput, 'default font size'),
    // No icon glyph here: the checkbox itself (.inline-spreadsheet-icon-toggle,
    // data-icon="B"/"I"/"U") already renders its own B/I/U via CSS. Passing
    // the same letter as the icon-span's content duplicated it visually --
    // the empty string still gets its own icon-span (createIconControl()
    // always prepends one) purely to keep this row's grid-column alignment
    // consistent with every other row here, matching how the cell-level
    // format toolbar's equivalent controls already do this correctly.
    (() => {
      const boldControl = createIconControl('', 'Bold by default', defaultFontBoldInput);
      boldControl.classList.add('inline-spreadsheet-bold-italic-underline-control', 'ml-2');
      return boldControl;
    })(),
    (() => {
      const italicControl = createIconControl('', 'Italic by default', defaultFontItalicInput);
      italicControl.classList.add('inline-spreadsheet-bold-italic-underline-control');
      return italicControl;
    })(),
    (() => {
      const underlineControl = createIconControl('', 'Underline by default', defaultFontUnderlineInput);
      underlineControl.classList.add('inline-spreadsheet-bold-italic-underline-control');
      return underlineControl;
    })(),
    createIconControl(
      '<span class="inline-spreadsheet-text-color-icon">A</span>',
      'Default text color',
      defaultFontTextColorInput,
      () => defaultFontTextColorInput.dispatchEvent(new Event('change')),
    ),
    createIconControl(
      '<span class="inline-spreadsheet-text-color-icon">A</span>',
      'No default text color',
      defaultFontNoTextColorInput,
    ),
    defaultHorizontalAlignmentButtons,
    defaultVerticalAlignmentButtons,
  );
  appearancePanel.append(fontAppearanceLabel, fontAppearanceGrid);

  const appearanceDefaults = document.createElement('div');
  appearanceDefaults.className = 'inline-spreadsheet-appearance-defaults';
  const appearanceScopeSelect = document.createElement('select');
  appearanceScopeSelect.className = 'form-control form-control-sm';
  appearanceScopeSelect.setAttribute('aria-label', 'Save appearance default for');
  appearanceScopeSelect.innerHTML = `
    <option value="notebook">This notebook</option>
    <option value="user">My account</option>
  `;
  const applyAppearanceBtn = document.createElement('button');
  applyAppearanceBtn.type = 'button';
  applyAppearanceBtn.className = 'btn btn-sm btn-primary';
  applyAppearanceBtn.textContent = 'Apply appearance';
  applyAppearanceBtn.title = 'Apply all table, cell and font controls to this spreadsheet';
  const saveAppearanceDefaultBtn = document.createElement('button');
  saveAppearanceDefaultBtn.type = 'button';
  saveAppearanceDefaultBtn.className = 'btn btn-sm btn-outline-primary';
  saveAppearanceDefaultBtn.textContent = 'Save everything as default';
  const appearanceStatus = document.createElement('span');
  appearanceStatus.className = 'inline-spreadsheet-appearance-status';
  appearanceStatus.textContent = 'Apply changes to this spreadsheet. Saving makes them the notebook or account default.';
  appearanceDefaults.append(
    applyAppearanceBtn,
    appearanceScopeSelect,
    saveAppearanceDefaultBtn,
    appearanceStatus,
  );
  appearancePanel.appendChild(appearanceDefaults);
  dialog.appendChild(appearancePanel);

  const cellFormatBar = document.createElement('div');
  cellFormatBar.className = 'inline-spreadsheet-cell-format';
  // Same as the inline grid's format bar: a press on a control must not reach jspreadsheet's document-level
  // handler, which clears the visible selection.
  cellFormatBar.addEventListener('mousedown', event => event.stopPropagation());
  const cellStyleRow = document.createElement('div');
  cellStyleRow.className = 'inline-spreadsheet-cell-format-row';
  const cellFormatColorInput = createInput(
    'color',
    savedCellDefaults?.backgroundColor ?? appearance.cellColor,
    'Selected cell background color',
  );
  const cellFormatNoColorInput = document.createElement('input');
  cellFormatNoColorInput.type = 'checkbox';
  cellFormatNoColorInput.setAttribute('aria-label', 'Remove selected cell background color');
  cellFormatNoColorInput.checked = savedCellDefaults?.backgroundColor === null;
  cellFormatNoColorInput.className = 'inline-spreadsheet-icon-toggle';
  cellFormatNoColorInput.dataset.icon = '∅';
  cellFormatColorInput.disabled = cellFormatNoColorInput.checked;
  const cellFormatBorderColorInput = createInput(
    'color',
    savedCellDefaults?.borderColor ?? appearance.borderColor,
    'Selected cell border color',
  );
  const cellFormatBorderStyleSelect = document.createElement('select');
  cellFormatBorderStyleSelect.className = 'form-control form-control-sm';
  cellFormatBorderStyleSelect.setAttribute('aria-label', 'Selected cell border style');
  cellFormatBorderStyleSelect.innerHTML = `
    <option value="solid">Solid border</option>
    <option value="dashed">Dashed border</option>
    <option value="dotted">Dotted border</option>
    <option value="double">Double border</option>
    <option value="none">No border</option>
  `;
  cellFormatBorderStyleSelect.value = savedCellDefaults?.borderStyle ?? 'solid';
  const cellFormatBorderWidthInput = createInput(
    'number',
    String(savedCellDefaults?.borderWidth ?? appearance.borderWidth),
    'Selected cell border width',
  );
  cellFormatBorderWidthInput.min = '0';
  cellFormatBorderWidthInput.max = String(MAX_TABLE_BORDER);
  cellStyleRow.append(
    createIconControl(
      '<i class="fas fa-fill-drip"></i>',
      'Cell background color',
      cellFormatColorInput,
      () => cellFormatColorInput.dispatchEvent(new Event('change')),
    ),
    createIconControl('<i class="fas fa-fill-drip"></i>', 'Remove cell background color', cellFormatNoColorInput),
  );

  const fontStyleRow = cellStyleRow;
  const cellFormatFontFamilySelect = document.createElement('select');
  cellFormatFontFamilySelect.className = 'form-control form-control-sm';
  cellFormatFontFamilySelect.setAttribute('aria-label', 'Selected cell font family');
  cellFormatFontFamilySelect.innerHTML = `
    <option value="">Default font</option>
    <option value="Arial, sans-serif">Arial</option>
    <option value="Verdana, sans-serif">Verdana</option>
    <option value="Georgia, serif">Georgia</option>
    <option value="'Times New Roman', serif">Times New Roman</option>
    <option value="'Courier New', monospace">Courier New</option>
  `;
  cellFormatFontFamilySelect.value = savedCellDefaults?.fontFamily ?? '';
  const cellFormatFontSizeInput = createInput(
    'number',
    String(savedCellDefaults?.fontSize ?? 12),
    'Selected cell font size in points',
  );
  cellFormatFontSizeInput.min = '6';
  cellFormatFontSizeInput.max = '72';
  const cellFormatBoldInput = document.createElement('input');
  cellFormatBoldInput.type = 'checkbox';
  cellFormatBoldInput.setAttribute('aria-label', 'Bold selected cells');
  cellFormatBoldInput.checked = savedCellDefaults?.bold ?? false;
  cellFormatBoldInput.className = 'inline-spreadsheet-icon-toggle';
  cellFormatBoldInput.dataset.icon = 'B';
  const cellFormatItalicInput = document.createElement('input');
  cellFormatItalicInput.type = 'checkbox';
  cellFormatItalicInput.setAttribute('aria-label', 'Italicize selected cells');
  cellFormatItalicInput.checked = savedCellDefaults?.italic ?? false;
  cellFormatItalicInput.className = 'inline-spreadsheet-icon-toggle inline-spreadsheet-icon-italic';
  cellFormatItalicInput.dataset.icon = 'I';
  const cellFormatUnderlineInput = document.createElement('input');
  cellFormatUnderlineInput.type = 'checkbox';
  cellFormatUnderlineInput.setAttribute('aria-label', 'Underline selected cells');
  cellFormatUnderlineInput.checked = savedCellDefaults?.underline ?? false;
  cellFormatUnderlineInput.className = 'inline-spreadsheet-icon-toggle inline-spreadsheet-icon-underline';
  cellFormatUnderlineInput.dataset.icon = 'U';
  const cellFormatTextColorInput = createInput(
    'color',
    savedCellDefaults?.textColor ?? '#212529',
    'Selected cell text color',
  );
  const cellFormatNoTextColorInput = document.createElement('input');
  cellFormatNoTextColorInput.type = 'checkbox';
  cellFormatNoTextColorInput.setAttribute('aria-label', 'Remove selected cell text color');
  cellFormatNoTextColorInput.checked = savedCellDefaults?.textColor === null;
  cellFormatNoTextColorInput.className = 'inline-spreadsheet-icon-toggle';
  cellFormatNoTextColorInput.dataset.icon = '∅';
  cellFormatTextColorInput.disabled = cellFormatNoTextColorInput.checked;
  const cellFormatTextAlignSelect = document.createElement('select');
  cellFormatTextAlignSelect.className = 'form-control form-control-sm';
  cellFormatTextAlignSelect.setAttribute('aria-label', 'Selected cell horizontal alignment');
  cellFormatTextAlignSelect.innerHTML = `
    <option value="">Default</option>
    <option value="left">Left</option>
    <option value="center">Center</option>
    <option value="right">Right</option>
    <option value="justify">Justify</option>
  `;
  cellFormatTextAlignSelect.value = savedCellDefaults?.textAlign ?? '';
  const cellFormatVerticalAlignSelect = document.createElement('select');
  cellFormatVerticalAlignSelect.className = 'form-control form-control-sm';
  cellFormatVerticalAlignSelect.setAttribute('aria-label', 'Selected cell vertical alignment');
  cellFormatVerticalAlignSelect.innerHTML = `
    <option value="">Default</option>
    <option value="top">Top</option>
    <option value="middle">Middle</option>
    <option value="bottom">Bottom</option>
  `;
  cellFormatVerticalAlignSelect.value = savedCellDefaults?.verticalAlign ?? '';
  const horizontalAlignmentButtons = createAlignmentButtons(cellFormatTextAlignSelect, [
    { value: 'left', label: 'Align left', icon: '<i class="fas fa-align-left" aria-hidden="true"></i>' },
    { value: 'center', label: 'Align center', icon: '<i class="fas fa-align-center" aria-hidden="true"></i>' },
    { value: 'right', label: 'Align right', icon: '<i class="fas fa-align-right" aria-hidden="true"></i>' },
    { value: 'justify', label: 'Justify', icon: '<i class="fas fa-align-justify" aria-hidden="true"></i>' },
  ]);
  // Top / middle / bottom for the selected cells (the buttons further up are only the default for new cells).
  const verticalAlignmentButtons = createAlignmentButtons(cellFormatVerticalAlignSelect, [
    { value: 'top', label: 'Align selected cells to the top', icon: '<i class="fas fa-arrows-up-to-line" aria-hidden="true"></i>' },
    { value: 'middle', label: 'Align selected cells to the middle', icon: '<i class="fas fa-grip-lines" aria-hidden="true"></i>' },
    { value: 'bottom', label: 'Align selected cells to the bottom', icon: '<i class="fas fa-arrows-down-to-line" aria-hidden="true"></i>' },
  ]);
  const rowHeightInput = createInput(
    'number',
    String(MIN_DATA_ROW_HEIGHT),
    'Height of selected rows in pixels',
  );
  rowHeightInput.min = String(MIN_DATA_ROW_HEIGHT);
  rowHeightInput.max = String(MAX_DATA_ROW_HEIGHT);
  fontStyleRow.append(
    createIconControl('<i class="fas fa-font"></i>', 'Font family', cellFormatFontFamilySelect),
    createStepperControl(cellFormatFontSizeInput, 'font size'),
    createLabeledControl('', cellFormatBoldInput),
    createLabeledControl('', cellFormatItalicInput),
    createLabeledControl('', cellFormatUnderlineInput),
    createIconControl(
      '<span class="inline-spreadsheet-text-color-icon">A</span>',
      'Text color',
      cellFormatTextColorInput,
      () => cellFormatTextColorInput.dispatchEvent(new Event('change')),
    ),
    createIconControl(
      '<span class="inline-spreadsheet-text-color-icon">A</span>',
      'Remove text color',
      cellFormatNoTextColorInput,
    ),
    horizontalAlignmentButtons,
    verticalAlignmentButtons,
  );

  const clearCellFormatBtn = document.createElement('button');
  clearCellFormatBtn.type = 'button';
  clearCellFormatBtn.className = 'btn btn-sm btn-outline-secondary';
  clearCellFormatBtn.innerHTML = '<i class="fas fa-eraser" aria-hidden="true"></i>';
  clearCellFormatBtn.title = 'Clear all formatting from selected cells';
  clearCellFormatBtn.setAttribute('aria-label', 'Clear all formatting from selected cells');
  const autofitRowsBtn = document.createElement('button');
  autofitRowsBtn.type = 'button';
  autofitRowsBtn.className = 'btn btn-sm btn-outline-secondary';
  autofitRowsBtn.innerHTML = '<i class="fas fa-arrows-alt-v" aria-hidden="true"></i>';
  autofitRowsBtn.title = 'Auto-fit every row to its content';
  autofitRowsBtn.setAttribute('aria-label', 'Auto-fit every row to its content');
  const autofitColumnsBtn = document.createElement('button');
  autofitColumnsBtn.type = 'button';
  autofitColumnsBtn.className = 'btn btn-sm btn-outline-secondary';
  autofitColumnsBtn.innerHTML = '<i class="fas fa-arrows-alt-h" aria-hidden="true"></i>';
  autofitColumnsBtn.title = 'Auto-fit every column to its content';
  autofitColumnsBtn.setAttribute('aria-label', 'Auto-fit every column to its content');
  const autofitAllBtn = document.createElement('button');
  autofitAllBtn.type = 'button';
  autofitAllBtn.className = 'btn btn-sm btn-outline-secondary';
  autofitAllBtn.innerHTML = '<i class="fas fa-expand" aria-hidden="true"></i>';
  autofitAllBtn.title = 'Auto-fit every row and column to its content';
  autofitAllBtn.setAttribute('aria-label', 'Auto-fit every row and column to its content');
  const cellFormatStatus = document.createElement('span');
  cellFormatStatus.className = 'inline-spreadsheet-cell-format-status';
  cellFormatBar.append(
    cellStyleRow,
    clearCellFormatBtn,
    autofitRowsBtn,
    autofitColumnsBtn,
    autofitAllBtn,
    cellFormatStatus,
  );
  dialog.appendChild(cellFormatBar);

  const formulaBar = document.createElement('div');
  formulaBar.className = 'inline-spreadsheet-formula-bar';
  const formulaLabel = document.createElement('strong');
  formulaLabel.textContent = 'ƒx';
  formulaLabel.title = 'Formula builder';
  formulaBar.appendChild(formulaLabel);
  const formulaCellLabel = document.createElement('span');
  formulaCellLabel.className = 'inline-spreadsheet-formula-cell';
  formulaCellLabel.textContent = '—';
  formulaCellLabel.title = 'Selected cell';
  const formulaInput = createInput('text', '', 'Selected cell value or formula');
  formulaInput.classList.add('inline-spreadsheet-formula-input');
  formulaInput.disabled = true;
  formulaInput.placeholder = 'Select a cell to edit';
  formulaInput.spellcheck = false;
  formulaBar.append(formulaCellLabel, formulaInput);
  // Statistical functions grow over time (SUM/AVERAGE/... started at 5, now
  // 7) and read poorly as an ever-longer row of buttons and symbols. A single
  // dropdown scales without adding visual width; the four arithmetic
  // operators stay as buttons since they're compact single glyphs.
  const formulaFunctions = [
    { value: 'SUM', label: '∑ SUM', title: 'Sum the selected cells' },
    { value: 'AVERAGE', label: 'x̄ AVERAGE', title: 'Average the selected cells' },
    { value: 'COUNT', label: '# COUNT', title: 'Count the selected numeric cells' },
    { value: 'MIN', label: 'MIN', title: 'Find the minimum selected value' },
    { value: 'MAX', label: 'MAX', title: 'Find the maximum selected value' },
    { value: 'MEDIAN', label: 'x̃ MEDIAN', title: 'Find the median of the selected cells' },
    { value: 'STDEV', label: 'σ STDEV', title: 'Sample standard deviation of the selected cells' },
  ];
  const formulaFunctionSelect = document.createElement('select');
  formulaFunctionSelect.className = 'form-control form-control-sm inline-spreadsheet-formula-function-select';
  formulaFunctionSelect.setAttribute('aria-label', 'Insert a function applied to the selected cells');
  formulaFunctionSelect.title = 'Insert a function applied to the selected cells';
  const formulaFunctionPlaceholder = document.createElement('option');
  formulaFunctionPlaceholder.value = '';
  formulaFunctionPlaceholder.textContent = 'ƒ Insert function…';
  formulaFunctionSelect.appendChild(formulaFunctionPlaceholder);
  formulaFunctions.forEach(fn => {
    const option = document.createElement('option');
    option.value = fn.value;
    option.textContent = fn.label;
    option.title = fn.title;
    formulaFunctionSelect.appendChild(option);
  });
  formulaBar.appendChild(formulaFunctionSelect);

  const formulaActions = [
    { value: '+', label: '+', title: 'Add the selected cells in reading order' },
    { value: '-', label: '−', title: 'Subtract each selected cell from the first' },
    { value: '*', label: '×', title: 'Multiply the selected cells' },
    { value: '/', label: '÷', title: 'Divide the first selected cell by each remaining cell' },
  ];
  formulaActions.forEach(action => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'btn btn-sm btn-outline-secondary';
    button.dataset.formula = action.value;
    button.textContent = action.label;
    button.title = action.title;
    button.setAttribute('aria-label', action.title);
    formulaBar.appendChild(button);
  });
  const formulaStatus = document.createElement('span');
  formulaStatus.className = 'inline-spreadsheet-formula-status';
  formulaBar.appendChild(formulaStatus);
  dialog.appendChild(formulaBar);

  const sheetHost = document.createElement('div');
  sheetHost.className = 'inline-spreadsheet-container';
  // .inline-spreadsheet-container already has resize:both, so the editing
  // area is natively drag-resizable without a dedicated control bar.
  // Capped so the popup stays a reasonable size on a large window; drag the corner to enlarge it.
  const defaultViewportHeight = Math.max(220, Math.min(640, Math.round(window.innerHeight * 0.6)));
  sheetHost.style.height = `${defaultViewportHeight}px`;
  dialog.append(sheetHost);

  const buttonRow = document.createElement('div');
  buttonRow.className = 'inline-spreadsheet-actions';
  const gridButtons = document.createElement('div');
  gridButtons.className = 'inline-spreadsheet-grid-actions';
  gridButtons.append(undoBtn, redoBtn, addRowsInput, addRowBtn, addColBtn);
  const rightButtons = document.createElement('div');
  rightButtons.className = 'd-flex ml-auto';
  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.textContent = 'Cancel';
  cancelBtn.className = 'btn btn-sm btn-secondary mr-1';
  const insertBtn = document.createElement('button');
  insertBtn.type = 'button';
  insertBtn.textContent = isEditing ? 'Update' : 'Insert';
  insertBtn.className = 'btn btn-sm btn-primary';
  let plateBtn: HTMLButtonElement | null = null;
  if (offerPlateButton) {
    plateBtn = document.createElement('button');
    plateBtn.type = 'button';
    plateBtn.textContent = 'Back to plate view';
    plateBtn.title = 'Keep these changes and return to the plate popup (groups, colours, group sheets)';
    plateBtn.className = 'btn btn-sm btn-secondary mr-3';
    rightButtons.append(plateBtn);
  }
  rightButtons.append(cancelBtn, insertBtn);
  buttonRow.append(gridButtons, rightButtons);
  dialog.appendChild(buttonRow);

  overlay.appendChild(dialog);
  dialog.addEventListener('click', event => event.stopPropagation());
  // When the popup is opened from the inline table, keyboard focus is still in
  // the editor iframe behind it. Clicking a cell selects it, but the keys keep
  // going to the editor (and end up in the page text) until a second click. Pull
  // focus into the popup on the first press. Inputs and buttons take focus
  // themselves; this only covers a press landing while focus is outside.
  dialog.tabIndex = -1;
  dialog.style.outline = 'none';
  dialog.addEventListener('pointerdown', () => {
    const active = document.activeElement;
    // The cell editor box lives outside the dialog; pulling focus off it would close it before a click
    // can insert a cell reference into the formula being typed.
    if (active instanceof HTMLElement && active.classList.contains('elabftw-spreadsheet-rescue-input')) return;
    if (!dialog.contains(active)) { releaseEditorFrameFocus(); dialog.focus({ preventScroll: true }); }
  }, true);

  return {
    overlay,
    sheetHost,
    insertBtn,
    cancelBtn,
    plateBtn,
    convertPlateBtn,
    convertPlatePanel,
    undoBtn,
    redoBtn,
    addRowBtn,
    addRowsInput,
    addColBtn,
    resizeBtn,
    rowsInput,
    colsInput,
    captionInput,
    presetSelect,
    formulaButtons: formulaBar.querySelectorAll<HTMLButtonElement>('[data-formula]'),
    formulaFunctionSelect,
    formulaCellLabel,
    formulaInput,
    formulaStatus,
    formulaBar,
    borderWidthInput,
    borderColorInput,
    cellColorInput,
    alternateRowsInput,
    alternateRowColorInput,
    alternateColumnsInput,
    alternateColumnColorInput,
    tableWidthInput,
    tableAlignmentSelect,
    tableBorderWidthInput,
    tableBorderStyleSelect,
    tableBorderColorInput,
    tableBackgroundColorInput,
    tableNoBackgroundInput,
    tableCellSpacingInput,
    cellPaddingInput,
    rowIndexWidthInput,
    columnIndexHeightInput,
    appearanceScopeSelect,
    applyAppearanceBtn,
    saveAppearanceDefaultBtn,
    appearanceStatus,
    defaultCellNoColorInput,
    defaultCellBorderStyleSelect,
    defaultFontFamilySelect,
    defaultFontSizeInput,
    defaultFontBoldInput,
    defaultFontItalicInput,
    defaultFontUnderlineInput,
    defaultFontTextColorInput,
    defaultFontNoTextColorInput,
    defaultFontTextAlignSelect,
    defaultFontVerticalAlignSelect,
    cellFormatColorInput,
    cellFormatBorderColorInput,
    cellFormatBorderStyleSelect,
    cellFormatBorderWidthInput,
    cellFormatFontFamilySelect,
    cellFormatFontSizeInput,
    cellFormatBoldInput,
    cellFormatItalicInput,
    cellFormatUnderlineInput,
    cellFormatTextColorInput,
    cellFormatTextAlignSelect,
    cellFormatVerticalAlignSelect,
    rowHeightInput,
    clearCellFormatBtn,
    autofitRowsBtn,
    autofitColumnsBtn,
    autofitAllBtn,
    cellFormatStatus,
    cellFormatNoColorInput,
    cellFormatNoTextColorInput,
  };
}

function spreadsheetPresetFromValue(value: string): SpreadsheetData | null {
  if (value === 'notebook') return createNotebookSpreadsheetData();
  if (value.startsWith('plate-')) {
    return createWellPlateSpreadsheetData(parseInt(value.slice('plate-'.length), 10));
  }
  return null;
}

function appearanceFromControls(
  ui: ReturnType<typeof createOverlay>,
  cellStyle?: SpreadsheetCellDefaults,
): SpreadsheetAppearance {
  return normalizeAppearance({
    borderWidth: parseInt(ui.borderWidthInput.value, 10),
    borderColor: ui.borderColorInput.value,
    cellColor: ui.cellColorInput.value,
    cellPadding: parseInt(ui.cellPaddingInput.value, 10),
    alternateRows: ui.alternateRowsInput.checked,
    alternateRowColor: ui.alternateRowColorInput.value,
    alternateColumns: ui.alternateColumnsInput.checked,
    alternateColumnColor: ui.alternateColumnColorInput.value,
    tableWidth: parseInt(ui.tableWidthInput.value, 10),
    tableAlignment: ui.tableAlignmentSelect.value as SpreadsheetAppearance['tableAlignment'],
    tableBorderWidth: parseInt(ui.tableBorderWidthInput.value, 10),
    tableBorderStyle: ui.tableBorderStyleSelect.value as SpreadsheetAppearance['tableBorderStyle'],
    tableBorderColor: ui.tableBorderColorInput.value,
    tableBackgroundColor: ui.tableBackgroundColorInput.value,
    tableNoBackground: ui.tableNoBackgroundInput.checked,
    tableCellSpacing: parseInt(ui.tableCellSpacingInput.value, 10),
    rowIndexWidth: parseInt(ui.rowIndexWidthInput.value, 10),
    columnIndexHeight: parseInt(ui.columnIndexHeightInput.value, 10),
    cellStyle,
  });
}

function defaultCellStyleFromControls(
  ui: ReturnType<typeof createOverlay>,
): SpreadsheetCellDefaults {
  return normalizeCellDefaults({
    backgroundColor: ui.defaultCellNoColorInput.checked
      ? null
      : ui.cellColorInput.value,
    borderColor: ui.borderColorInput.value,
    borderStyle: ui.defaultCellBorderStyleSelect.value as SpreadsheetCellDefaults['borderStyle'],
    borderWidth: parseInt(ui.borderWidthInput.value, 10),
    fontFamily: ui.defaultFontFamilySelect.value,
    fontSize: parseInt(ui.defaultFontSizeInput.value, 10),
    bold: ui.defaultFontBoldInput.checked,
    italic: ui.defaultFontItalicInput.checked,
    underline: ui.defaultFontUnderlineInput.checked,
    textColor: ui.defaultFontNoTextColorInput.checked
      ? null
      : ui.defaultFontTextColorInput.value,
    textAlign: ui.defaultFontTextAlignSelect.value as SpreadsheetCellDefaults['textAlign'],
    verticalAlign: ui.defaultFontVerticalAlignSelect.value as SpreadsheetCellDefaults['verticalAlign'],
  })!;
}

async function saveAppearanceDefault(
  scope: AppearanceScope,
  appearance: SpreadsheetAppearance,
): Promise<void> {
  const json = JSON.stringify(appearance);
  const defaultsElement = document.getElementById('spreadsheet-appearance-defaults');
  if (scope === 'user') {
    await ApiC.patch('users/me', { spreadsheet_defaults: json });
    if (defaultsElement) defaultsElement.dataset.user = json;
    return;
  }
  if (entity.id === null) {
    throw new Error('A notebook must be saved before it can have spreadsheet defaults.');
  }
  await ApiC.patch(`${entity.type}/${entity.id}`, { spreadsheet_defaults: json });
  if (defaultsElement) defaultsElement.dataset.notebook = json;
}

function updateQuickCellStyle(
  existingStyle: string | undefined,
  backgroundColor: string | null,
  borderColor: string,
  borderStyle: string,
  borderWidth: number,
  clear: boolean,
): string | undefined {
  const element = document.createElement('span');
  if (existingStyle) element.setAttribute('style', existingStyle);

  const borderProperties = Array.from(
    { length: element.style.length },
    (_, index) => element.style.item(index),
  ).filter(property => property.startsWith('border'));
  borderProperties.forEach(property => element.style.removeProperty(property));
  element.style.removeProperty('background-color');

  if (!clear) {
    if (backgroundColor !== null) {
      element.style.setProperty('background-color', backgroundColor);
    }
    element.style.setProperty(
      'border',
      borderStyle === 'none'
        ? 'none'
        : `${borderWidth}px ${borderStyle} ${borderColor}`,
    );
  }

  return sanitizeStyle(
    element.getAttribute('style') ?? undefined,
    PRESERVED_STYLE_PROPERTIES,
  );
}

function updateQuickStyleProperty(
  existingStyle: string | undefined,
  property: string,
  value: string,
): string | undefined {
  const element = document.createElement('span');
  if (existingStyle) element.setAttribute('style', existingStyle);

  if (value) {
    element.style.setProperty(property, value);
  } else {
    element.style.removeProperty(property);
  }

  return sanitizeStyle(
    element.getAttribute('style') ?? undefined,
    PRESERVED_STYLE_PROPERTIES,
  );
}

/**
 * A cell's style after a paste brings the formatting of its source cell: the text formatting (bold, italic, underline,
 * colour, font) is the source's -- also when the source has none, so a plain cell pasted over a bold one is plain, like
 * in Excel -- and everything else the source carries (fill, borders, alignment, padding) is laid over what the cell has.
 */
function mergePastedCellStyle(existingStyle: string | undefined, pastedStyle: string | undefined): string | undefined {
  const target = document.createElement('span');
  if (existingStyle) target.setAttribute('style', existingStyle);
  [
    'font-weight', 'font-style', 'font-family', 'font-size', 'color',
    'text-decoration', 'text-decoration-line', 'text-decoration-style', 'text-decoration-color',
    'background-color', 'text-align',
  ].forEach(property => target.style.removeProperty(property));
  // the pasted cell brings its own borders (a copied cell's style names all four sides), so the target's do not stay under them
  if (pastedStyle) {
    Array.from({ length: target.style.length }, (_, index) => target.style.item(index))
      .filter(property => property.startsWith('border'))
      .forEach(property => target.style.removeProperty(property));
  }
  if (pastedStyle) {
    const source = document.createElement('span');
    source.setAttribute('style', pastedStyle);
    for (let index = 0; index < source.style.length; index++) {
      const property = source.style.item(index);
      target.style.setProperty(property, source.style.getPropertyValue(property), source.style.getPropertyPriority(property));
    }
  }
  return sanitizeStyle(target.getAttribute('style') ?? undefined, PRESERVED_STYLE_PROPERTIES);
}

function updateQuickFontStyle(
  existingStyle: string | undefined,
  format: CellFontFormat,
  clear: boolean,
): string | undefined {
  const element = document.createElement('span');
  if (existingStyle) element.setAttribute('style', existingStyle);

  const properties = [
    'color',
    'font-family',
    'font-size',
    'font-style',
    'font-weight',
    'text-align',
    'text-decoration',
    'vertical-align',
  ];
  if (clear) {
    properties.forEach(property => element.style.removeProperty(property));
  } else {
    Object.entries(format).forEach(([property, value]) => {
      const cssProperty = property.replace(/[A-Z]/g, character => `-${character.toLowerCase()}`);
      if (value) {
        element.style.setProperty(cssProperty, value);
      } else {
        element.style.removeProperty(cssProperty);
      }
    });
  }

  return sanitizeStyle(
    element.getAttribute('style') ?? undefined,
    PRESERVED_STYLE_PROPERTIES,
  );
}

/**
 * Open the spreadsheet overlay and return the raw formula data plus computed
 * values when the user inserts or updates the table.
 */
export function openSpreadsheetModal(
  initialData: SpreadsheetData,
  isEditing = false,
  initialHistory?: SpreadsheetCellHistory,
  /**
   * backToPlate: show a "Back to plate view" button (the popup was reached from a plate).
   * onAutosave: called a moment after the content changed, while the popup stays open, so the table behind it
   * is kept up to date (the popup used to hold edits only until Update).
   */
  options: {
    backToPlate?: boolean;
    onAutosave?: (result: { raw: SpreadsheetData; computed: AOA; history: SpreadsheetCellHistory }) => void;
  } = {},
): Promise<{ raw: SpreadsheetData; computed: AOA; history: SpreadsheetCellHistory; backToPlate?: boolean }> {
  return new Promise((resolve, reject) => {
    let working = normalizeSpreadsheetData({
      ...initialData,
      appearance: initialData.appearance ?? getEffectiveAppearanceDefaults(),
    });
    const ui = createOverlay(working, isEditing, options.backToPlate ?? working.kind === 'well-plate');
    let sheetContainer: HTMLDivElement | null = null;
    let worksheet: JssInstance = null;
    let hasChanges = false;
    let acceptsGridChanges = false;
    // jspreadsheet's formula engine can replace a raw formula with its
    // calculated value (or #ERROR) in getData(). Keep a separate source of
    // truth so rendering never destroys what the user entered.
    let rawDataMirror = resizeData(working.data, working.rows, working.cols);
    let releaseJssPageListeners: (() => void) | null = null;
    // Page-level listeners of this popup, taken off again when it closes (they used to stay behind each time
    // a popup was opened, slowing every mouse event on the page down in a long session).
    const popupPageListenerRemovers: Array<() => void> = [];
    // The empty lettered columns beside a narrow grid (see syncGridFiller): pressing a grey cell adds columns up to it.
    // They stay while the popup is open; the ones still empty at the end are left out of what Update applies.
    let pendingFiller: { baseCols: number } | null = null;
    // the filler's own insertColumn() fires oninsertcolumn too; a column the person adds or deletes themselves makes the columns before it real
    // (the cleanup of the empty filler columns used to delete real, empty columns added after the press: a table shrank by columns)
    let fillerInserting = false;
    const activateFillerCell = (targetCol: number, row: number): void => {
      if (!worksheet || working.kind === 'well-plate') return;
      commitRescueInput();
      const currentCols = Math.max(working.cols, rawDataMirror.reduce((max, mirrorRow) => Math.max(max, mirrorRow.length), 0));
      const missing = Math.min(targetCol + 1, MAX_DIMENSION) - currentCols;
      if (missing > 0) {
        flushMirrorIntoWorksheet(worksheet);
        fillerInserting = true;
        try { worksheet.insertColumn?.(missing, currentCols - 1, false); } finally { fillerInserting = false; }
        pendingFiller ??= { baseCols: currentCols };
      }
      const col = Math.min(targetCol, MAX_DIMENSION - 1);
      selectedRange = [col, row, col, row];
      // focus goes into the grid too (the press on the filler does not move it)
      const sink = sheetContainer?.querySelector<HTMLElement>('.jss_textarea');
      window.setTimeout(() => {
        worksheet?.updateSelectionFromCoords?.(col, row, col, row);
        selectedRange = [col, row, col, row];
        sink?.focus({ preventScroll: true });
      }, 0);
    };
    const fillerTimer = window.setInterval(() => syncGridFiller(sheetContainer, true, activateFillerCell), 400);
    popupPageListenerRemovers.push(() => window.clearInterval(fillerTimer));
    const listenWhilePopupOpen = (
      target: Document | Window,
      type: string,
      handler: (event: Event) => void,
      options?: boolean | AddEventListenerOptions,
    ): void => {
      target.addEventListener(type, handler, options);
      popupPageListenerRemovers.push(() => target.removeEventListener(type, handler, options));
    };
    // Cells typed through the editor box exist only in rawDataMirror until the grid is redrawn (the box
    // deliberately avoids setValue). Row/column inserts and deletes rebuild the mirror from the worksheet,
    // so copy any such values into the worksheet first, or they are lost.
    const flushMirrorIntoWorksheet = (target?: JssInstance | null): void => {
      const liveWorksheet = target ?? worksheet;
      const liveData = liveWorksheet?.getData?.();
      if (!liveWorksheet || !Array.isArray(liveData)) return;
      rawDataMirror.forEach((mirrorRow, rowIndex) => mirrorRow.forEach((value, colIndex) => {
        // a cell past the grid's last column would widen the data without a header, and the next row insert then throws
        if (Array.isArray(liveWorksheet.headers) && colIndex >= liveWorksheet.headers.length) return;
        if (String(liveData[rowIndex]?.[colIndex] ?? '') !== String(value ?? '')) {
          liveWorksheet.setValueFromCoords?.(colIndex, rowIndex, value, true);
        }
      }));
    };
    // Row and column inserts and deletes join the undo history as entries of their own (see beginStructure).
    let pendingStructure: StructureChange | null = null;
    let lastPopupStructure: StructureChange | null = null;
    // Dragging a row or column border and the auto-fit buttons are history entries too: the sizes before and after.
    const popupSizes = (): { rowHeights: RowHeights; colWidths: ColWidths } => ({
      rowHeights: structuredClone(working.rowHeights ?? {}),
      colWidths: structuredClone(working.colWidths ?? {}),
    });
    const recordPopupSizeChange = (before: { rowHeights: RowHeights; colWidths: ColWidths }): void => {
      const after = popupSizes();
      if (!acceptsGridChanges || JSON.stringify(before) === JSON.stringify(after)) return;
      const data = readRawData().map(row => row.map(value => String(value ?? '')));
      const styles = structuredClone(readCellStyles(working.rows, working.cols) ?? {});
      pushCellHistoryEntry([{
        col: -1,
        row: -1,
        oldValue: '',
        newValue: '',
        structure: {
          axis: 'row',
          kind: 'insert',
          at: 0,
          count: 0,
          before: data,
          after: data,
          beforeStyles: styles,
          afterStyles: styles,
          beforeHeights: before.rowHeights,
          afterHeights: after.rowHeights,
          beforeWidths: before.colWidths,
          afterWidths: after.colWidths,
        },
      }]);
    };
    const readPopupColWidths = (): ColWidths | undefined => (sheetContainer ? readRenderedColWidths(sheetContainer) : undefined);
    const beginPopupStructure = (target: JssInstance, axis: 'row' | 'col', kind: 'insert' | 'delete', arg: unknown): void => {
      flushMirrorIntoWorksheet(target);
      pendingStructure = acceptsGridChanges ? beginStructure(target, axis, kind, arg, readPopupColWidths) : null;
    };
    const finishPopupStructure = (target: JssInstance): void => {
    syncMinDimensions(target);
      if (!pendingStructure) return;
      const entry = finishStructure(target, pendingStructure, readPopupColWidths);
      lastPopupStructure = pendingStructure;
      pendingStructure = null;
      pushCellHistoryEntry(entry);
    };
    let selectedRange: CellRange | null = null;
    // The single formula cell a fill-handle (.jss_corner) drag started
    // from, armed on its mousedown -- see the onbeforechange override below
    // for why this needs correcting at all.
    let fillDragSource: { col: number; row: number } | null = null;
    let formulaInputTarget: { col: number; row: number } | null = null;
    let lastCommittedFormulaValue: string | null = null;
    let formulaSelectionDrag: {
      input: HTMLInputElement | HTMLTextAreaElement;
      startRange: CellRange;
      insertionStart: number;
      insertionEnd: number;
      formulaCol: number;
      formulaRow: number;
      allowRange: boolean;
    } | null = null;
    let rowResizePointerActive = false;
    const openerFocus = captureFocus();
    document.body.appendChild(ui.overlay);
    // Make everything behind the popup inert while it is open: the page editor
    // and any inline spreadsheet layers can then neither hold keyboard focus nor
    // receive keys, so typing can only reach the popup. Undone in cleanup().
    const inertedBehindPopup: HTMLElement[] = [];
    document.querySelectorAll<HTMLElement>('.tox-tinymce, .elabftw-spreadsheet-editor-overlay').forEach(element => {
      if (element.inert || ui.overlay.contains(element)) return;
      element.inert = true;
      inertedBehindPopup.push(element);
    });
    // Take keyboard focus away from whatever opened this (often the editor
    // iframe, with the table selected): keys typed before the first click inside
    // the popup would otherwise go to the page text and replace the table.
    ui.overlay.querySelector<HTMLElement>('.inline-spreadsheet-dialog')?.focus({ preventScroll: true });
    ui.overlay.querySelector('.inline-spreadsheet-dialog')?.addEventListener('input', () => {
      hasChanges = true;
    });
    ui.overlay.querySelector('.inline-spreadsheet-dialog')?.addEventListener('change', () => {
      hasChanges = true;
    });

    const readRawData = (): AOA => {
      // Every worksheet callback keeps rawDataMirror current, and the
      // stable popup editor writes there directly. Treat it as the source
      // of truth instead of merging plain values back from getData(): the
      // latter can still contain the value from before a rescue edit and
      // would otherwise silently overwrite the user's latest input.
      const rows = Math.max(working.rows, rawDataMirror.length);
      const cols = Math.max(
        working.cols,
        rawDataMirror.reduce((max, row) => Math.max(max, row.length), 0),
      );
      rawDataMirror = resizeData(rawDataMirror, rows, cols);
      return resizeData(rawDataMirror, rows, cols);
    };

    const updateRawDataMirrorCell = (
      col: number,
      row: number,
      value: CellValue,
      preserveRenderedFormula = true,
    ): void => {
      if (!Number.isInteger(col) || !Number.isInteger(row) || col < 0 || row < 0) return;
      const rows = Math.max(working.rows, rawDataMirror.length, row + 1);
      const cols = Math.max(
        working.cols,
        rawDataMirror.reduce((max, currentRow) => Math.max(max, currentRow.length), 0),
        col + 1,
      );
      rawDataMirror = resizeData(rawDataMirror, rows, cols);
      const currentValue = rawDataMirror[row][col];
      if (preserveRenderedFormula
        && typeof currentValue === 'string'
        && currentValue.trimStart().startsWith('=')
        && !(typeof value === 'string' && value.trimStart().startsWith('='))
      ) {
        const result = evaluateFormula(currentValue, rawDataMirror, col, row);
        if (value === '#ERROR' || (result !== undefined && String(value) === String(result))) return;
      }
      rawDataMirror[row][col] = value;
    };

    const scheduleFormulaResultRender = (): void => {
      const render = (): void => {
        if (sheetContainer) {
          renderFormulaResults(sheetContainer, readRawData());
          applyCellClipHeights(sheetContainer, toRowHeightsMap(working.rowHeights));
        }
      };
      // jspreadsheet paints the non-editing cell after closeEditor/onchange.
      // Repaint after each of its immediate and delayed formula updates.
      window.requestAnimationFrame(() => {
        render();
        window.setTimeout(render, 0);
        window.setTimeout(render, 120);
        window.setTimeout(render, 400);
      });
      // A hidden or background tab never runs animation frames, so the popup would keep showing
      // raw formula text. Timers still run there: draw from them as well.
      window.setTimeout(render, 60);
      window.setTimeout(render, 450);
    };

    const captureRenderedRowHeights = (): void => {
      if (!sheetContainer) return;
      working = normalizeSpreadsheetData({
        ...working,
        data: readRawData(),
        rowHeights: mergeRenderedRowHeights(working.rowHeights, sheetContainer),
      });
    };

    const onRowResizePointerDown = (event: MouseEvent): void => {
      const target = event.target instanceof Element
        ? event.target.closest<HTMLElement>('.jss_row[data-y]')
        : null;
      if (!target || !ui.sheetHost.contains(target)) return;
      const bounds = target.getBoundingClientRect();
      const distanceFromBottom = bounds.bottom - event.clientY;
      rowResizePointerActive = distanceFromBottom >= 0 && distanceFromBottom <= 8;
      if (rowResizePointerActive) {
        // jspreadsheet's own live drag feedback only ever sets the `height`
        // HTML attribute on this row (never style.height) until mouseup,
        // when it finally calls its real setHeight() and sets style.height
        // for good. An inline style always wins the cascade over a plain
        // presentational attribute, so a row that was ever resized before
        // (or hydrated with a saved height -- effectively every real
        // table, since a height is persisted after every edit) shows no
        // visible feedback for the whole drag, only snapping to the right
        // size at mouseup -- reported as row resizing "not working".
        // Clearing it here lets the live attribute render normally during
        // the drag; mouseup's real setHeight() puts a fresh style.height
        // back regardless of whether this was cleared.
        target.style.removeProperty('height');
      }
    };

    const onRowResizePointerUp = (): void => {
      if (!rowResizePointerActive) return;
      rowResizePointerActive = false;
      // jspreadsheet finalizes its row DOM on this same mouseup. Read the
      // committed height just after its handler, even if onresizerow was lost.
      window.setTimeout(captureRenderedRowHeights, 0);
    };

    const readCellStyles = (rows = working.rows, cols = working.cols): CellStyles | undefined => {
      const styles = worksheet?.getStyle?.();
      const normalized = normalizeCellStyles(
        styles && typeof styles === 'object' ? styles as CellStyles : working.cellStyles,
        rows,
        cols,
      );
      return stripAppearanceCellStyles(
        normalized,
        normalizeAppearance(working.appearance),
        rows,
        cols,
      );
    };

    const getSelectedRange = (): CellRange | null => {
      const current = worksheet?.getSelection?.();
      if (Array.isArray(current)
        && current.length >= 4
        && current.slice(0, 4).every(value => Number.isInteger(value))
      ) {
        selectedRange = current.slice(0, 4) as CellRange;
      }
      return selectedRange;
    };

    const updateSelectionStatus = (range: CellRange, forceSyncFormulaBar = false): void => {
      const startCol = Math.min(range[0], range[2]);
      const startRow = Math.min(range[1], range[3]);
      const endCol = Math.max(range[0], range[2]);
      const endRow = Math.max(range[1], range[3]);
      const cellCount = (endCol - startCol + 1) * (endRow - startRow + 1);
      const rangeLabel = `${colLabel(startCol)}${startRow + 1}:${colLabel(endCol)}${endRow + 1}`;
      ui.cellFormatStatus.textContent = `${rangeLabel} selected (${cellCount} cell${cellCount === 1 ? '' : 's'}).`;
      // Also skip the overwrite below while the formula bar itself has an
      // uncommitted edit, not just during an active formula-reference drag:
      // clicking a different cell while typing an ordinary value there
      // still changes the grid's selected cell (via jspreadsheet's own
      // click handling, never intercepted for that case -- see
      // onFormulaSelectionStart's expectsCellReference check just below,
      // which only claims the click when a cell reference is actually
      // expected), which used to blow away whatever the user was mid-typing
      // by replacing it with the newly-clicked cell's own value. Focus by
      // itself is not enough to suppress the update: mouse selection fires
      // before blur, and treating that brief retained focus as an edit made
      // the first click leave formulaInputTarget on the previous cell.
      // Formula
      // building (expectsCellReference true) is unaffected: that path
      // already sets formulaSelectionDrag before this ever runs.
      // forceSyncFormulaBar overrides this for the one case that genuinely
      // wants the sync to happen despite focus never leaving the formula
      // bar: pressing Enter there to commit and advance to the next row
      // (see that handler) -- by that point the previous cell's value is
      // already committed, so there is nothing left to protect, and the bar
      // should reflect the newly-selected cell same as any other move.
      const formulaBarHasPendingEdit = document.activeElement === ui.formulaInput
        && ui.formulaInput.value !== lastCommittedFormulaValue;
      const selectingForFormulaBar = !forceSyncFormulaBar
        && (formulaSelectionDrag?.input === ui.formulaInput
          || formulaBarHasPendingEdit);
      if (!selectingForFormulaBar) {
        ui.formulaCellLabel.textContent = cellCount === 1
          ? `${colLabel(startCol)}${startRow + 1}`
          : rangeLabel;
        if (cellCount === 1) {
          formulaInputTarget = { col: startCol, row: startRow };
          ui.formulaInput.value = String(readRawData()[startRow]?.[startCol] ?? '');
          lastCommittedFormulaValue = ui.formulaInput.value;
          ui.formulaInput.disabled = false;
        } else {
          formulaInputTarget = null;
          ui.formulaInput.value = '';
          lastCommittedFormulaValue = null;
          ui.formulaInput.disabled = true;
          ui.formulaInput.placeholder = 'Select one cell to edit its value or formula';
        }
      }
      const selectedRowHeights = new Set<number>();
      for (let row = startRow; row <= endRow; row++) {
        selectedRowHeights.add(working.rowHeights?.[String(row)] ?? MIN_DATA_ROW_HEIGHT);
      }
      if (selectedRowHeights.size === 1) {
        ui.rowHeightInput.value = String([...selectedRowHeights][0]);
      }
      // Context-sensitive formula toolbar: arithmetic needs two source cells
      // (applyFormulaAction already refused with a status message otherwise --
      // disabling the buttons up front is the same rule, just visible before
      // the click instead of after), and a statistical function is only
      // meaningful once the selection actually contains a number.
      const selectionData = readRawData();
      let hasNumericCell = false;
      for (let row = startRow; row <= endRow && !hasNumericCell; row++) {
        for (let col = startCol; col <= endCol; col++) {
          const value = selectionData[row]?.[col];
          const isNumeric = typeof value === 'number'
            || (typeof value === 'string' && value.trim() !== '' && !Number.isNaN(Number(value)));
          if (isNumeric) {
            hasNumericCell = true;
            break;
          }
        }
      }
      ui.formulaButtons.forEach(button => {
        button.disabled = cellCount < 2;
      });
      ui.formulaFunctionSelect.disabled = !hasNumericCell;
      // Bold / italic / underline show the formatting of the selected cell (its first cell), not
      // whatever was clicked last. Otherwise bolding a second cell takes two clicks: the first
      // one un-checks the box and clears the formatting. Setting .checked fires no 'change'.
      const firstCell = sheetContainer?.querySelector<HTMLElement>(`td[data-x="${startCol}"][data-y="${startRow}"]`);
      if (firstCell) {
        const computed = window.getComputedStyle(firstCell);
        ui.cellFormatBoldInput.checked = computed.fontWeight === 'bold' || Number.parseInt(computed.fontWeight, 10) >= 600;
        ui.cellFormatItalicInput.checked = computed.fontStyle === 'italic';
        ui.cellFormatUnderlineInput.checked = computed.textDecorationLine.includes('underline');
      }
    };

    const formulaParenthesisBalance = (value: string): number => {
      let balance = 0;
      for (const character of value) {
        if (character === '(') balance++;
        if (character === ')') balance = Math.max(0, balance - 1);
      }
      return balance;
    };

    const getGridRangeFromTarget = (target: EventTarget | null): CellRange | null => {
      if (!(target instanceof Element) || !sheetContainer?.contains(target)) return null;
      const coordinateElement = target.closest<HTMLElement>('td[data-x], td[data-y]');
      if (!coordinateElement || !sheetContainer.contains(coordinateElement)) return null;
      const col = Number.parseInt(coordinateElement.dataset.x ?? '', 10);
      const row = Number.parseInt(coordinateElement.dataset.y ?? '', 10);
      const hasCol = Number.isInteger(col) && col >= 0 && col < working.cols;
      const hasRow = Number.isInteger(row) && row >= 0 && row < working.rows;
      if (hasCol && hasRow) return [col, row, col, row];
      if (hasCol) return [col, 0, col, working.rows - 1];
      if (hasRow) return [0, row, working.cols - 1, row];
      return null;
    };

    const rangeLabel = (range: CellRange): string => {
      const startCol = Math.min(range[0], range[2]);
      const startRow = Math.min(range[1], range[3]);
      const endCol = Math.max(range[0], range[2]);
      const endRow = Math.max(range[1], range[3]);
      const start = `${colLabel(startCol)}${startRow + 1}`;
      const end = `${colLabel(endCol)}${endRow + 1}`;
      return start === end ? start : `${start}:${end}`;
    };

    const withoutFormulaCell = (
      range: CellRange,
      formulaCol: number,
      formulaRow: number,
    ): CellRange | null => {
      const startCol = Math.min(range[0], range[2]);
      const startRow = Math.min(range[1], range[3]);
      const endCol = Math.max(range[0], range[2]);
      const endRow = Math.max(range[1], range[3]);
      const containsFormulaCell = formulaCol >= startCol
        && formulaCol <= endCol
        && formulaRow >= startRow
        && formulaRow <= endRow;
      if (!containsFormulaCell) return range;

      // Selecting a whole column while writing its result immediately below
      // the source values is a common Excel workflow. Use the cells above the
      // formula instead of producing a circular reference and #ERROR.
      if (startRow === 0 && endRow === working.rows - 1) {
        if (formulaRow > 0) return [startCol, 0, endCol, formulaRow - 1];
        if (formulaRow < working.rows - 1) {
          return [startCol, formulaRow + 1, endCol, working.rows - 1];
        }
      }
      if (startCol === 0 && endCol === working.cols - 1) {
        if (formulaCol > 0) return [0, startRow, formulaCol - 1, endRow];
        if (formulaCol < working.cols - 1) {
          return [formulaCol + 1, startRow, working.cols - 1, endRow];
        }
      }
      return null;
    };

    const updateFormulaSelection = (range: CellRange): void => {
      if (!formulaSelectionDrag) return;
      const safeRange = withoutFormulaCell(
        range,
        formulaSelectionDrag.formulaCol,
        formulaSelectionDrag.formulaRow,
      );
      if (!safeRange) {
        ui.formulaStatus.textContent = 'The source range cannot include the formula result cell.';
        return;
      }
      const label = rangeLabel(safeRange);
      formulaSelectionDrag.input.setRangeText(
        label,
        formulaSelectionDrag.insertionStart,
        formulaSelectionDrag.insertionEnd,
        'end',
      );
      if (formulaSelectionDrag.input === rescueInputEl) {
        updateRawDataMirrorCell(
          formulaSelectionDrag.formulaCol,
          formulaSelectionDrag.formulaRow,
          formulaSelectionDrag.input.value,
          false,
        );
      }
      formulaSelectionDrag.insertionEnd = formulaSelectionDrag.insertionStart + label.length;
      worksheet?.updateSelectionFromCoords?.(...safeRange);
      ui.formulaStatus.textContent = `${label} added to the formula. Press Enter to apply it.`;
    };

    const finishFormulaSelection = (): void => {
      if (!formulaSelectionDrag) return;
      const { input, insertionEnd } = formulaSelectionDrag;
      formulaSelectionDrag = null;
      document.removeEventListener('mousemove', onFormulaSelectionMove, true);
      document.removeEventListener('mouseup', onFormulaSelectionEnd, true);
      window.setTimeout(() => {
        input.focus();
        input.setSelectionRange(insertionEnd, insertionEnd);
      }, 0);
    };

    const onFormulaSelectionMove = (event: MouseEvent): void => {
      if (!formulaSelectionDrag) return;
      const endRange = getGridRangeFromTarget(event.target);
      if (!endRange) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      updateFormulaSelection(formulaSelectionDrag.allowRange
        ? [
          formulaSelectionDrag.startRange[0],
          formulaSelectionDrag.startRange[1],
          endRange[2],
          endRange[3],
        ]
        : endRange);
    };

    const onFormulaSelectionEnd = (event: MouseEvent): void => {
      if (!formulaSelectionDrag) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      finishFormulaSelection();
    };

    const onFormulaSelectionStart = (event: MouseEvent): void => {
      if (event.button !== 0) return;
      let input = sheetContainer?.querySelector<HTMLInputElement | HTMLTextAreaElement>(
        'td.editor[data-x][data-y] > input, td.editor[data-x][data-y] > textarea',
      );
      if (event.target === input) return;
      let formulaCol: number;
      let formulaRow: number;
      if (input) {
        const formulaCell = input.closest<HTMLElement>('td.editor[data-x][data-y]');
        formulaCol = Number.parseInt(formulaCell?.dataset.x ?? '', 10);
        formulaRow = Number.parseInt(formulaCell?.dataset.y ?? '', 10);
      } else if (rescueInputEl && !rescueInputEl.hidden
        && rescueInputCol !== null && rescueInputRow !== null) {
        input = rescueInputEl;
        formulaCol = rescueInputCol;
        formulaRow = rescueInputRow;
      } else if (document.activeElement === ui.formulaInput && formulaInputTarget) {
        input = ui.formulaInput;
        formulaCol = formulaInputTarget.col;
        formulaRow = formulaInputTarget.row;
      } else {
        return;
      }
      if (!Number.isInteger(formulaCol) || !Number.isInteger(formulaRow)) return;
      const startRange = getGridRangeFromTarget(event.target);
      if (!startRange) return;
      const selectionStart = input.selectionStart ?? input.value.length;
      const selectionEnd = input.selectionEnd ?? selectionStart;
      const formulaBeforeCaret = input.value.slice(0, selectionStart).trimStart();
      const expectsCellReference = /^=\s*$/.test(formulaBeforeCaret)
        || /[+\-*/(,;]\s*$/.test(formulaBeforeCaret);
      if (!expectsCellReference) return;
      const allowRange = /(SUM|AVERAGE|COUNT|MIN|MAX)\s*\([^)]*$/i.test(
        formulaBeforeCaret,
      );

      event.preventDefault();
      event.stopImmediatePropagation();
      formulaSelectionDrag = {
        input,
        startRange,
        insertionStart: selectionStart,
        insertionEnd: selectionEnd,
        formulaCol,
        formulaRow,
        allowRange,
      };
      updateFormulaSelection(startRange);
      document.addEventListener('mousemove', onFormulaSelectionMove, true);
      document.addEventListener('mouseup', onFormulaSelectionEnd, true);
    };

    const onCellEditorKeydown = (event: KeyboardEvent): void => {
      if (event.key !== 'Enter'
        || event.isComposing
        || !(event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement)
      ) {
        return;
      }
      const editor = event.target;
      const editedCell = editor.closest<HTMLElement>('td.editor[data-x][data-y]');
      if (!editedCell || typeof worksheet?.closeEditor !== 'function') return;
      const editedCol = Number.parseInt(editedCell.dataset.x ?? '', 10);
      const editedRow = Number.parseInt(editedCell.dataset.y ?? '', 10);
      if (!Number.isInteger(editedCol) || !Number.isInteger(editedRow)) return;
      if (!event.shiftKey && (event.altKey || event.ctrlKey || event.metaKey)) return;

      event.preventDefault();
      event.stopImmediatePropagation();

      if (event.shiftKey) {
        const selectionStart = editor.selectionStart ?? editor.value.length;
        const selectionEnd = editor.selectionEnd ?? selectionStart;
        const multilineValue = `${editor.value.slice(0, selectionStart)}\n${editor.value.slice(selectionEnd)}`;
        if (editor instanceof HTMLTextAreaElement) {
          editor.value = multilineValue;
          const nextCaret = selectionStart + 1;
          editor.setSelectionRange(nextCaret, nextCaret);
          editor.dispatchEvent(new Event('input', { bubbles: true }));
          return;
        }

        // Some jspreadsheet text editors use a single-line input. Commit the
        // line break directly and leave the same cell selected; HTML inputs
        // cannot retain newline characters while they remain open.
        updateRawDataMirrorCell(editedCol, editedRow, multilineValue, false);
        worksheet.closeEditor(editedCell, false);
        worksheet.setValueFromCoords?.(editedCol, editedRow, multilineValue, true);
        updateRawDataMirrorCell(editedCol, editedRow, multilineValue, false);
        selectedRange = [editedCol, editedRow, editedCol, editedRow];
        worksheet.updateSelectionFromCoords?.(...selectedRange);
        scheduleFormulaResultRender();
        return;
      }

      const isFormula = editor.value.trimStart().startsWith('=');
      if (isFormula) {
        const missingParentheses = formulaParenthesisBalance(editor.value);
        if (missingParentheses > 0) editor.value += ')'.repeat(missingParentheses);
      }
      const editedValue = editor.value;
      updateRawDataMirrorCell(editedCol, editedRow, editedValue, false);
      worksheet.closeEditor(editedCell, true);
      // Enter commits and stays in the cell; a further Enter moves down (and adds a row at the end)
      const targetRow = editedRow;
      selectedRange = [editedCol, targetRow, editedCol, targetRow];
      worksheet.updateSelectionFromCoords?.(...selectedRange);
      scheduleFormulaResultRender();

      if (isFormula) {
        const result = evaluateFormula(editedValue, readRawData(), editedCol, editedRow);
        ui.formulaStatus.textContent = result === undefined
          ? `Formula applied in ${colLabel(editedCol)}${editedRow + 1}.`
          : `Formula applied in ${colLabel(editedCol)}${editedRow + 1}: ${result}.`;
      }
    };

    const onColumnBoundaryDoubleClick = (event: MouseEvent): void => {
      if (event.button !== 0 || !sheetContainer) return;
      const header = event.target instanceof Element
        ? event.target.closest<HTMLElement>('.jss_worksheet > thead [data-x]')
        : null;
      if (!header || !sheetContainer.contains(header)) return;
      const headerRect = header.getBoundingClientRect();
      const edgeTolerance = 7;
      const distanceFromLeft = event.clientX - headerRect.left;
      const distanceFromRight = headerRect.right - event.clientX;
      let col = Number.parseInt(header.dataset.x ?? '', 10);
      if (!Number.isInteger(col)) return;
      if (distanceFromLeft <= edgeTolerance) {
        col -= 1;
      } else if (distanceFromRight > edgeTolerance) {
        return;
      }
      if (col < 0 || col >= working.cols) return;

      event.preventDefault();
      event.stopImmediatePropagation();
      const cells = Array.from(sheetContainer.querySelectorAll<HTMLElement>(
        `.jss_worksheet > thead [data-x="${col}"], .jss_worksheet > tbody td[data-x="${col}"][data-y]`,
      ));
      const naturalWidth = cells.reduce(
        (maximum, cell) => Math.max(maximum, measureNaturalCellWidth(cell)),
        MIN_DATA_COL_WIDTH,
      );
      const fittedWidth = Math.max(
        MIN_DATA_COL_WIDTH,
        Math.min(MAX_DATA_COL_WIDTH, naturalWidth),
      );
      const colWidths: ColWidths = {
        ...(working.colWidths ?? {}),
        [String(col)]: fittedWidth,
      };
      working = normalizeSpreadsheetData({
        ...working,
        data: readRawData(),
        colWidths,
      });
      worksheet?.setWidth?.(col, fittedWidth);
      applySpreadsheetColWidths(sheetContainer, worksheet, colWidths);
      hasChanges = true;
    };

    const onRowBoundaryDoubleClick = (event: MouseEvent): void => {
      if (event.button !== 0 || !sheetContainer) return;
      const rowHeader = event.target instanceof Element
        ? event.target.closest<HTMLElement>('.jss_worksheet > tbody .jss_row[data-y]')
        : null;
      if (!rowHeader || !sheetContainer.contains(rowHeader)) return;
      const headerRect = rowHeader.getBoundingClientRect();
      const edgeTolerance = 7;
      const distanceFromTop = event.clientY - headerRect.top;
      const distanceFromBottom = headerRect.bottom - event.clientY;
      let row = Number.parseInt(rowHeader.dataset.y ?? '', 10);
      if (!Number.isInteger(row)) return;
      if (distanceFromTop <= edgeTolerance) {
        row -= 1;
      } else if (distanceFromBottom > edgeTolerance) {
        return;
      }
      if (row < 0 || row >= working.rows) return;

      event.preventDefault();
      event.stopImmediatePropagation();
      const cells = Array.from(sheetContainer.querySelectorAll<HTMLElement>(
        `.jss_worksheet > tbody td[data-y="${row}"]`,
      ));
      const naturalHeight = cells.reduce(
        (maximum, cell) => Math.max(maximum, measureNaturalCellHeight(cell)),
        MIN_DATA_ROW_HEIGHT,
      );
      const fittedHeight = Math.max(
        MIN_DATA_ROW_HEIGHT,
        Math.min(MAX_DATA_ROW_HEIGHT, Math.ceil(naturalHeight)),
      );
      const rowHeights: RowHeights = {
        ...(working.rowHeights ?? {}),
        [String(row)]: fittedHeight,
      };
      working = normalizeSpreadsheetData({
        ...working,
        data: readRawData(),
        rowHeights,
      });
      worksheet?.setHeight?.(row, fittedHeight);
      applySpreadsheetRowHeights(sheetContainer, worksheet, rowHeights, working.rows);
      hasChanges = true;
    };

    // The inline TinyMCE overlay's own cell editing bypasses jspreadsheet's
    // native inline editor entirely for the same reason this does now: six
    // separate live traces (see that file's own git log) confirmed
    // jspreadsheet-ce's editor can permanently break -- typing simply stops
    // -- once its own destroy/recreate cycle fires while text nears a
    // column's width, and nothing short of not using it at all reliably
    // recovers from that. Reported as reproducing here too, in this
    // standalone popup, despite it sharing none of the overlay's TinyMCE-
    // specific code -- confirming it's a plain jspreadsheet-ce issue, not
    // anything specific to how the overlay embeds it. A dedicated rescue
    // <textarea>, positioned over the cell and never owned or recreated by
    // jspreadsheet, replaces it here the same way.
    let rescueInputEl: HTMLTextAreaElement | null = null;
    let releaseRescueKeys: (() => void) | null = null;
    let rescueInputCol: number | null = null;
    let rescueInputRow: number | null = null;
    // The cell's value from just before this specific edit started (read at
    // the top of openCellEditor, before anything -- including a type-to-
    // edit's own first keystroke -- has touched it), so commitRescueInput
    // below can record what actually changed regardless of how the edit
    // was opened.
    let rescueInputOriginalValue: string | null = null;
    // Modal edits are a transaction: Cancel must leave both the inline
    // values and their undo/redo stacks untouched.
    let cellUndoStack: CellHistoryEntry[] = structuredClone(initialHistory?.undo ?? []);
    let cellRedoStack: CellHistoryEntry[] = structuredClone(initialHistory?.redo ?? []);
    const pushCellHistoryEntry = (changes: CellHistoryEntry): void => {
      if (changes.length === 0) return;
      cellUndoStack.push(changes);
      if (cellUndoStack.length > MAX_CELL_HISTORY) cellUndoStack.shift();
      cellRedoStack = [];
    };
    // Shared by performCellUndo/performCellRedo below: writes a whole
    // entry's worth of cell values back through the same mirror-first path
    // every other edit in this file already uses (see commitRescueInput's
    // own comment on why this never calls worksheet.setValue() directly).
    // Undo and Redo of a row or column insert or delete: the grid is built again from the data (and styles and
    // widths) it had before or after the change.
    const applyStructureEntry = (change: StructureChange, undo: boolean): void => {
      const snapshot = undo ? change.before : change.after;
      const styles = undo ? change.beforeStyles : change.afterStyles;
      const widths = undo ? change.beforeWidths : change.afterWidths;
      const heights = undo ? change.beforeHeights : change.afterHeights;
      const cols = clampDimension(snapshot.reduce((max, row) => Math.max(max, row.length), 0), working.cols);
      const rows = clampDimension(snapshot.length, working.rows);
      mountSpreadsheet({
        ...working,
        data: resizeData(snapshot, rows, cols),
        rows,
        cols,
        cellStyles: styles && Object.keys(styles).length > 0 ? styles : undefined,
        colWidths: widths ?? working.colWidths,
        rowHeights: heights ?? working.rowHeights,
      }, widths !== undefined && heights !== undefined);
      hasChanges = true;
    };
    const applyCellHistoryEntry = (changes: CellHistoryEntry, useOldValue: boolean): void => {
      if (changes[0]?.structure) {
        applyStructureEntry(changes[0].structure, useOldValue);
        return;
      }
      if (changes[0]?.style) {
        // formatting: put the cells' styles back and draw the grid again, like applying a format does
        const rawData = readRawData();
        const rows = clampDimension(rawData.length, working.rows);
        const cols = clampDimension(rawData.reduce((max, row) => Math.max(max, row.length), 0), working.cols);
        const cellStyles = readCellStyles(rows, cols) ?? {};
        changes.forEach(({ col, row, oldStyle, newStyle }) => {
          const name = `${colLabel(col)}${row + 1}`;
          const style = useOldValue ? oldStyle : newStyle;
          if (style) cellStyles[name] = style;
          else delete cellStyles[name];
        });
        mountSpreadsheet({
          ...working,
          data: resizeData(rawData, rows, cols),
          rows,
          cols,
          cellStyles: Object.keys(cellStyles).length > 0 ? cellStyles : undefined,
        });
        hasChanges = true;
        return;
      }
      changes.forEach(({ col, row, oldValue, newValue }) => {
        const value = useOldValue ? oldValue : newValue;
        updateRawDataMirrorCell(col, row, value, false);
        if (sheetContainer) previewSpreadsheetCell(sheetContainer, rawDataMirror, col, row, value);
      });
      hasChanges = true;
      scheduleFormulaResultRender();
    };
    const performCellUndo = (): void => {
      commitRescueInput();
      commitFormulaInput();
      const entry = cellUndoStack.pop();
      if (!entry) return;
      applyCellHistoryEntry(entry, true);
      cellRedoStack.push(entry);
    };
    const performCellRedo = (): void => {
      commitRescueInput();
      commitFormulaInput();
      const entry = cellRedoStack.pop();
      if (!entry) return;
      applyCellHistoryEntry(entry, false);
      cellUndoStack.push(entry);
    };
    const commitRescueInput = (): void => {
      if (!rescueInputEl || rescueInputCol === null || rescueInputRow === null) return;
      const col = rescueInputCol;
      const row = rescueInputRow;
      const value = rescueInputEl.value;
      const originalValue = rescueInputOriginalValue ?? value;
      rescueInputEl.hidden = true;
      rescueInputCol = null;
      rescueInputRow = null;
      rescueInputOriginalValue = null;
      if (originalValue !== value) pushCellHistoryEntry([{ col, row, oldValue: originalValue, newValue: value }]);
      // Never call worksheet.setValue() from this stable editor. Doing so
      // redraws jspreadsheet during the pointer event that is selecting the
      // next cell, invalidating that event's target and reintroducing the
      // column-boundary/editor failure. The mirror is authoritative and the
      // visible cell can be updated without rebuilding the grid.
      updateRawDataMirrorCell(col, row, value, false);
      if (sheetContainer) previewSpreadsheetCell(sheetContainer, rawDataMirror, col, row, value);
      hasChanges = true;
      scheduleFormulaResultRender();
    };
    // Delete clears every selected cell at once, as a spreadsheet application does; the cell editor
    // is not opened. One history entry, so a single undo brings all of them back.
    const clearSelectedCells = (range: CellRange): void => {
      const changes: CellHistoryEntry = [];
      for (let row = Math.min(range[1], range[3]); row <= Math.max(range[1], range[3]); row++) {
        for (let col = Math.min(range[0], range[2]); col <= Math.max(range[0], range[2]); col++) {
          const oldValue = String(rawDataMirror[row]?.[col] ?? '');
          if (oldValue === '') continue;
          changes.push({ col, row, oldValue, newValue: '' });
          updateRawDataMirrorCell(col, row, '', false);
          if (sheetContainer) previewSpreadsheetCell(sheetContainer, rawDataMirror, col, row, '');
        }
      }
      if (changes.length === 0) return;
      pushCellHistoryEntry(changes);
      hasChanges = true;
      scheduleFormulaResultRender();
    };
    // Escape: drop the edit. The typed text is mirrored into rawDataMirror on
    // every keystroke, so hiding the box alone would keep it -- put the value
    // from before the edit back.
    const cancelRescueInput = (): void => {
      if (!rescueInputEl) return;
      if (rescueInputCol !== null && rescueInputRow !== null) {
        const col = rescueInputCol;
        const row = rescueInputRow;
        const original = rescueInputOriginalValue ?? '';
        updateRawDataMirrorCell(col, row, original, false);
        if (sheetContainer) previewSpreadsheetCell(sheetContainer, rawDataMirror, col, row, original);
        scheduleFormulaResultRender();
      }
      // Mark the edit closed BEFORE hiding the box: hiding a focused element
      // fires blur, whose handler commits whatever is still marked as being edited.
      rescueInputCol = null;
      rescueInputRow = null;
      rescueInputOriginalValue = null;
      rescueInputEl.hidden = true;
    };
    const ensureRescueInput = (): HTMLTextAreaElement => {
      if (rescueInputEl) return rescueInputEl;
      const el = document.createElement('textarea');
      el.className = 'elabftw-spreadsheet-rescue-input';
      el.spellcheck = false;
      el.style.position = 'fixed';
      el.style.zIndex = '2147483647';
      el.style.boxSizing = 'border-box';
      el.style.resize = 'none';
      el.style.font = 'inherit';
      el.style.padding = '2px 4px';
      el.style.border = '2px solid #4285f4';
      el.style.background = '#fff';
      el.style.overflow = 'hidden';
      el.hidden = true;
      el.addEventListener('input', () => {
        if (rescueInputCol === null || rescueInputRow === null) return;
        // Track locally only while typing -- see commitRescueInput()'s own
        // comment on why this deliberately never writes out on every
        // keystroke (a live trace on the inline overlay's identical rescue
        // input showed that turn into a visible focus-stealing loop).
        updateRawDataMirrorCell(rescueInputCol, rescueInputRow, el.value, false);
        const viewportRoom = Math.max(60, window.innerWidth - el.getBoundingClientRect().left - 8);
        // Floored at the box's own current width, not just what the typed
        // text needs -- openCellEditor's own initial width already floors
        // at the real cell's width (so it starts out matching the column),
        // but this recalculation on every keystroke didn't carry that floor
        // forward at all, only the measured text width -- shrinking the box
        // down to fit "s" the instant a single character replaced whatever
        // longer value (or the column's own width) it opened with.
        const currentWidth = Number.parseFloat(el.style.width) || 0;
        el.style.width = `${Math.min(viewportRoom, Math.max(60, currentWidth, measureRescueInputWidth(el)))}px`;
      });
      // Commits the current edit, then moves the grid's own selection by
      // (deltaCol, deltaRow) -- standard spreadsheet Enter/Tab convention,
      // which this rescue-input editor never implemented at all: nothing
      // here ever called updateSelectionFromCoords() for either key, so
      // the selection just silently stayed on the cell being edited
      // (Enter), or whatever the browser's own default Tab/focus
      // traversal happened to do once the isolated keydown reached it
      // unhandled (Tab) -- reported as both not moving to the next
      // cell the way they should.
      const commitRescueInputAndMove = (deltaCol: number, deltaRow: number): void => {
        if (rescueInputCol === null || rescueInputRow === null) return;
        const nextCol = Math.min(Math.max(rescueInputCol + deltaCol, 0), working.cols - 1);
        // Enter in the last row stays there, and so does a further Enter: Enter never adds a row.
        const nextRow = Math.min(Math.max(rescueInputRow + deltaRow, 0), working.rows - 1);
        commitRescueInput();
        selectedRange = [nextCol, nextRow, nextCol, nextRow];
        worksheet?.updateSelectionFromCoords?.(nextCol, nextRow, nextCol, nextRow);
        // keyboard focus goes back to the grid, so the next key (a second Enter, typing over the cell) reaches it
        const sink = sheetContainer?.querySelector<HTMLElement>('.jss_textarea');
        sink?.focus({ preventScroll: true });
        window.setTimeout(() => sink?.focus({ preventScroll: true }), 0);
      };
      releaseRescueKeys = isolateSpreadsheetEditorKeys(el, event => {
        if (event.key === 'Enter') {
          event.preventDefault();
          // Enter commits and moves to the next row; in the last row it stays (and a further Enter does not add a row)
          commitRescueInputAndMove(0, event.shiftKey ? -1 : 1);
        } else if (event.key === 'Tab') {
          event.preventDefault();
          commitRescueInputAndMove(event.shiftKey ? -1 : 1, 0);
        } else if (event.key === 'Escape') {
          // Cancel, not commit -- standard spreadsheet convention.
          event.preventDefault();
          cancelRescueInput();
        }
      });
      el.addEventListener('blur', () => { if (!rescueBlurIsWindowFocusLoss(el)) commitRescueInput(); });
      // Distinguish at a glance what the next keystroke will do: replace a
      // selection outright, Excel-style -- reachable not just through our
      // own selectAll (openCellEditor's double-click case never uses it,
      // but a *triple*-click lands on this textarea once it's already
      // open, and the browser's own native "select the whole line" for a
      // third click applies here exactly like any other text field -- no
      // code of ours triggers that one at all) but also an ordinary click-
      // drag or Shift+Arrow selection -- vs. inserting at a plain caret.
      // selectionchange is a document-level event with no useful target of
      // its own, so re-check activeElement here rather than relying on
      // anything selection-change-specific about how it fired.
      listenWhilePopupOpen(document, 'selectionchange', () => {
        if (document.activeElement !== el || el.hidden) return;
        const isReplacing = el.selectionStart !== el.selectionEnd;
        el.style.border = isReplacing ? '2px solid #f9a825' : '2px solid #4285f4';
        el.style.background = isReplacing ? '#fff8e1' : '#fff';
      });
      // document.body, not ui.sheetHost/sheetContainer: jspreadsheet-ce
      // repaints the whole worksheet DOM on plenty of routine actions
      // (resize, style change, undo -- every mountSpreadsheet() call
      // destroys and recreates sheetContainer's entire contents), which
      // would otherwise destroy this input along with everything else the
      // instant any of that happens while it's open.
      document.body.appendChild(el);
      rescueInputEl = el;
      return el;
    };
    const openCellEditor = (col: number, row: number, initialValue: string, selectAll: boolean): void => {
      if (!sheetContainer) return;
      const cell = sheetContainer.querySelector<HTMLElement>(`td[data-x="${col}"][data-y="${row}"]`);
      if (!cell) return;
      // Before anything -- including onKey's own type-to-edit, whose
      // initialValue argument is already the *new* value with this
      // keystroke applied -- so commitRescueInput can record the real
      // before/after regardless of how this edit was opened.
      rescueInputOriginalValue = String(rawDataMirror[row]?.[col] ?? '');
      const rescue = ensureRescueInput();
      const cellRect = cell.getBoundingClientRect();
      rescue.style.left = `${cellRect.left}px`;
      rescue.style.top = `${cellRect.top}px`;
      rescue.style.height = `${Math.max(cellRect.height, 20)}px`;
      rescue.hidden = false;
      rescueInputCol = col;
      rescueInputRow = row;
      rescue.value = initialValue;
      // Reset before measuring: otherwise a previous long edit leaves the
      // shared textarea unnecessarily wide for the next cell.
      rescue.style.width = `${Math.max(cellRect.width, 60)}px`;
      rescue.style.width = `${Math.min(
        Math.max(60, window.innerWidth - cellRect.left - 8),
        Math.max(cellRect.width, measureRescueInputWidth(rescue), 60),
      )}px`;
      rescue.focus();
      if (selectAll) {
        rescue.select();
      } else {
        const placeCaretAtEnd = (): void => {
          if (rescue.hidden || rescueInputCol !== col || rescueInputRow !== row) return;
          rescue.focus({ preventScroll: true });
          rescue.setSelectionRange(rescue.value.length, rescue.value.length);
        };
        placeCaretAtEnd();
        // The browser can finish the originating double-click's native text
        // selection after this handler returns, selecting the newly-created
        // textarea's whole value -- reassert the insertion caret once the
        // next paint, and once more as a fresh macrotask (not reliably
        // caught by requestAnimationFrame alone), so typing edits/appends
        // instead of replacing existing text.
        window.requestAnimationFrame(placeCaretAtEnd);
        window.setTimeout(placeCaretAtEnd, 0);
      }
    };
    // A double-click's second mousedown reaches jspreadsheet before the
    // browser dispatches dblclick. Its native handler can therefore take
    // focus back just before onCellDoubleClick opens the stable editor,
    // making a third click appear necessary. Intercept only that second
    // mousedown, scoped to this popup's grid; ordinary single-click cell
    // selection is deliberately unaffected.
    const onCellSecondMousedown = (event: MouseEvent): void => {
      if (event.button !== 0 || event.detail < 2 || !sheetContainer) return;
      const cell = event.target instanceof Element
        ? event.target.closest<HTMLElement>('.jss_worksheet > tbody td[data-x][data-y]')
        : null;
      if (!cell || !sheetContainer.contains(cell)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
    };
    // Same idea as onCellSecondMousedown just above, but for a double-click
    // on a column/row border: jspreadsheet's own native resize-drag arms
    // itself (and, on an immediate same-position mouseup with zero
    // movement, resolves) from a plain mousedown within 6px of a border,
    // with no awareness of this being part of a double-click. Left alone,
    // BOTH of a double-click's own mousedowns independently trigger that
    // native no-op resize/mouseup cycle -- each calling jspreadsheet's own
    // setWidth()/setHeight() and pushing an undo-history entry -- before
    // onColumnBoundaryDoubleClick/onRowBoundaryDoubleClick's own (real)
    // resize ever runs. Confirmed directly: one double-click-to-autofit
    // fired onresizecolumn three times (two harmless same-width no-ops,
    // then the actual autofit), meaning a single Ctrl+Z after autofitting a
    // column only undid the last of those three. Same edge-tolerance as
    // those handlers, so this only swallows a mousedown that would
    // otherwise have armed a border resize.
    const onBorderSecondMousedown = (event: MouseEvent): void => {
      if (event.button !== 0 || event.detail < 2 || !sheetContainer) return;
      const header = event.target instanceof Element
        ? event.target.closest<HTMLElement>('.jss_worksheet > thead [data-x], .jss_worksheet > tbody .jss_row[data-y]')
        : null;
      if (!header || !sheetContainer.contains(header)) return;
      const rect = header.getBoundingClientRect();
      const edgeTolerance = 7;
      const nearBorder = header.classList.contains('jss_row')
        ? Math.min(Math.abs(event.clientY - rect.top), Math.abs(rect.bottom - event.clientY)) <= edgeTolerance
        : Math.min(Math.abs(event.clientX - rect.left), Math.abs(rect.right - event.clientX)) <= edgeTolerance;
      if (!nearBorder) return;
      event.preventDefault();
      event.stopImmediatePropagation();
    };
    const onCellDoubleClick = (event: MouseEvent): void => {
      if (event.button !== 0 || !sheetContainer) return;
      const cell = event.target instanceof Element
        ? event.target.closest<HTMLElement>('.jss_worksheet > tbody td[data-x][data-y]')
        : null;
      if (!cell || !sheetContainer.contains(cell)) return;
      const col = Number.parseInt(cell.dataset.x ?? '', 10);
      const row = Number.parseInt(cell.dataset.y ?? '', 10);
      if (!Number.isInteger(col) || !Number.isInteger(row)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      const currentValue = rawDataMirror[row]?.[col];
      openCellEditor(col, row, currentValue === undefined || currentValue === null ? '' : String(currentValue), false);
    };
    // Commit before jspreadsheet handles a click on a different cell, same
    // as the inline overlay's own equivalent listener.
    const onCellPointerDownAwayFromRescueInput = (event: PointerEvent): void => {
      if (!rescueInputEl || rescueInputEl.hidden
        || rescueInputCol === null || rescueInputRow === null
        || !(event.target instanceof Element)) return;
      const targetCell = event.target.closest<HTMLElement>('td[data-x][data-y]');
      if (!targetCell) {
        // a column header or resize handle: it never moves focus off the editor box by itself, and the resize
        // that follows used to run while the typed text was still uncommitted
        commitRescueInput();
        return;
      }
      const targetCol = Number.parseInt(targetCell.dataset.x ?? '', 10);
      const targetRow = Number.parseInt(targetCell.dataset.y ?? '', 10);
      if (targetCol === rescueInputCol && targetRow === rescueInputRow) return;
      const selectionStart = rescueInputEl.selectionStart ?? rescueInputEl.value.length;
      const formulaBeforeCaret = rescueInputEl.value.slice(0, selectionStart).trimStart();
      const expectsCellReference = /^=\s*$/.test(formulaBeforeCaret)
        || /[+\-*/(,;]\s*$/.test(formulaBeforeCaret);
      if (expectsCellReference) return;
      commitRescueInput();
    };

    // Same fit-to-content measurement as the per-column/per-row double-click
    // shortcuts above, just applied to every column and row at once. DOM-
    // only (no worksheet.setWidth()/setHeight() calls in the loop) -- with
    // dozens of columns and rows that would mean dozens of separate
    // undo-history entries and resize events for what's really one action;
    // the DOM write alone is enough since jspreadsheet's own resize-drag
    // already reads the width attribute as its source of truth (see
    // applySpreadsheetColWidths()'s comment) and the saved data-spreadsheet
    // blob is read back from the live DOM on close regardless.
    const autofitAllColumns = (): void => {
      if (!sheetContainer) return;
      const sizesBefore = popupSizes();
      const colWidths: ColWidths = { ...(working.colWidths ?? {}) };
      for (let col = 0; col < working.cols; col++) {
        const cells = Array.from(sheetContainer.querySelectorAll<HTMLElement>(
          `.jss_worksheet > thead [data-x="${col}"], .jss_worksheet > tbody td[data-x="${col}"][data-y]`,
        ));
        const naturalWidth = cells.reduce(
          (maximum, cell) => Math.max(maximum, measureNaturalCellWidth(cell)),
          MIN_DATA_COL_WIDTH,
        );
        colWidths[String(col)] = Math.max(MIN_DATA_COL_WIDTH, Math.min(MAX_DATA_COL_WIDTH, naturalWidth));
      }
      working = normalizeSpreadsheetData({
        ...working,
        data: readRawData(),
        colWidths,
      });
      applySpreadsheetColWidths(sheetContainer, worksheet, colWidths);
      hasChanges = true;
      recordPopupSizeChange(sizesBefore);
    };
    // Measured after any column-width change already above it in the call
    // order (autofitAllColumnsAndRows below runs this second) so a row
    // whose text now wraps onto more lines because its column just got
    // narrower is measured at that new, narrower width, not the old one.
    const autofitAllRows = (): void => {
      if (!sheetContainer) return;
      const sizesBefore = popupSizes();
      const rowHeights: RowHeights = { ...(working.rowHeights ?? {}) };
      for (let row = 0; row < working.rows; row++) {
        const cells = Array.from(sheetContainer.querySelectorAll<HTMLElement>(
          `.jss_worksheet > tbody td[data-y="${row}"]`,
        ));
        const naturalHeight = cells.reduce(
          (maximum, cell) => Math.max(maximum, measureNaturalCellHeight(cell)),
          MIN_DATA_ROW_HEIGHT,
        );
        rowHeights[String(row)] = Math.max(MIN_DATA_ROW_HEIGHT, Math.min(MAX_DATA_ROW_HEIGHT, Math.ceil(naturalHeight)));
      }
      working = normalizeSpreadsheetData({
        ...working,
        data: readRawData(),
        rowHeights,
      });
      applySpreadsheetRowHeights(sheetContainer, worksheet, rowHeights);
      // applySpreadsheetRowHeights only grows the <tr> itself -- the actual
      // visible content sits in applyCellClipHeights' own inner
      // .jss-cell-clip wrapper div, sized independently so a *smaller*
      // manual height can clip it (see that function's own comment). A row
      // that was previously shrunk still has that wrapper capped to its old,
      // smaller height; without re-running this, the row grows but the text
      // inside stays clipped exactly as it was before the autofit.
      applyCellClipHeights(sheetContainer, toRowHeightsMap(rowHeights));
      hasChanges = true;
      recordPopupSizeChange(sizesBefore);
    };
    const autofitAllColumnsAndRows = (): void => {
      autofitAllColumns();
      autofitAllRows();
    };
    ui.autofitRowsBtn.addEventListener('click', autofitAllRows);
    ui.autofitColumnsBtn.addEventListener('click', autofitAllColumns);
    ui.autofitAllBtn.addEventListener('click', autofitAllColumnsAndRows);

    ui.sheetHost.addEventListener('mousedown', onFormulaSelectionStart, true);
    ui.sheetHost.addEventListener('keydown', onCellEditorKeydown, true);
    ui.sheetHost.addEventListener('dblclick', onColumnBoundaryDoubleClick, true);
    ui.sheetHost.addEventListener('dblclick', onRowBoundaryDoubleClick, true);
    window.addEventListener('mousedown', onCellSecondMousedown, true);
    window.addEventListener('mousedown', onBorderSecondMousedown, true);
    window.addEventListener('dblclick', onCellDoubleClick, true);
    ui.sheetHost.addEventListener('pointerdown', onCellPointerDownAwayFromRescueInput, true);
    // jspreadsheet-ce's own fill-handle drag-copy (the .jss_corner square)
    // shifts every A1-style reference in a copied formula by the drag's
    // column/row delta uniformly -- its reference regex matches straight
    // through a leading $, so an intended-absolute reference like $C$1
    // gets shifted right along with the relative ones instead of staying
    // put. Only armed for a single formula cell (the common, well-defined
    // case): with a multi-cell source block, which cell in that block each
    // filled target was tiled from is ambiguous enough not to guess at.
    ui.sheetHost.addEventListener('mousedown', event => {
      fillDragSource = null;
      if (!(event.target instanceof Element) || !event.target.closest('.jss_corner')) return;
      // The library fills from its own copy of the cells, which does not hold text typed in the cell editor box
      // (see commitRescueInput): commit what is being typed and bring the grid up to date first, or the drag
      // copies the old (empty) value.
      commitRescueInput();
      flushMirrorIntoWorksheet(worksheet);
      const selection = getSelectedRange();
      if (!selection || selection[0] !== selection[2] || selection[1] !== selection[3]) return;
      const value = rawDataMirror[selection[1]]?.[selection[0]];
      if (typeof value === 'string' && value.trimStart().startsWith('=')) {
        fillDragSource = { col: selection[0], row: selection[1] };
      }
    }, true);
    // Bubble phase, plus a macrotask delay: jspreadsheet-ce performs the
    // actual fill from its OWN mouseup handler, synchronously calling
    // onbeforechange (below) per filled cell -- clearing fillDragSource
    // here needs to run strictly after all of that, not race it.
    listenWhilePopupOpen(window, 'mouseup', () => {
      window.setTimeout(() => { fillDragSource = null; }, 0);
    });

    const updateSizeControls = (rows: number, cols: number): void => {
      ui.rowsInput.value = String(rows);
      ui.colsInput.value = String(cols);
      const customOption = ui.presetSelect.querySelector<HTMLOptionElement>(
        'option[value="custom"]',
      );
      if (customOption) customOption.textContent = `Custom spreadsheet (${rows} × ${cols})`;
    };

    // Convert to well plate: offered only while the sheet has the exact shape of a plate (checked live); the sheet as it was is
    // kept for Undo.
    let beforePlateConversion: SpreadsheetData | null = null;
    let plateMatch: PlateMatch | null = null;
    const refreshConvertPlate = (): void => {
      let match: PlateMatch | null = null;
      if (working.kind !== 'well-plate' && !beforePlateConversion && sheetContainer && worksheet) {
        try {
          match = detectWellPlate({ ...working, data: readRawData() });
        } catch { match = null; }
      }
      plateMatch = match;
      ui.convertPlateBtn.hidden = match === null;
      if (match) {
        ui.convertPlateBtn.textContent = `Convert to ${match.wells}-well plate…`;
        ui.convertPlateBtn.title = match.offset === 1
          ? 'The first row and column hold plate labels: they are dropped and the rest becomes the wells'
          : 'Turn this spreadsheet into a well plate: rows become A, B, C…, columns 1, 2, 3…';
      }
    };
    const convertToPlate = (): void => {
      const match = plateMatch;
      if (!match) return;
      const source: SpreadsheetData = { ...working, data: readRawData(), cellStyles: readCellStyles() };
      beforePlateConversion = source;
      const converted = convertSpreadsheetToWellPlate(source, match, sheetContainer ? resizeData(getComputedDataFromDOM(sheetContainer), working.rows, working.cols) : undefined);
      ui.captionInput.value = converted.caption ?? '';
      mountSpreadsheet(converted);
      ui.presetSelect.value = `plate-${converted.plateSize}`;
      const panel = ui.convertPlatePanel;
      panel.hidden = false;
      panel.replaceChildren();
      const done = document.createElement('span');
      done.textContent = `Converted to a ${converted.plateSize}-well plate${match.offset === 1 ? ' (the label row and column were dropped)' : ''}. Use Insert / Update to save it. `;
      const undoConversion = document.createElement('button');
      undoConversion.type = 'button';
      undoConversion.className = 'btn btn-sm btn-outline-secondary';
      undoConversion.textContent = 'Undo conversion';
      undoConversion.addEventListener('click', () => {
        const original = beforePlateConversion;
        beforePlateConversion = null;
        panel.hidden = true;
        if (!original) return;
        ui.captionInput.value = original.caption ?? '';
        mountSpreadsheet(original);
        ui.presetSelect.value = original.kind === 'notebook' ? 'notebook' : 'custom';
        window.setTimeout(refreshConvertPlate, 300);
      });
      panel.append(done, undoConversion);
    };
    // the sheet's shape changes with typing and with rows and columns: look again every so often while the popup is open
    const convertPlateTimer = window.setInterval(refreshConvertPlate, 500);
    popupPageListenerRemovers.push(() => window.clearInterval(convertPlateTimer));

    const mountSpreadsheet = (spreadsheet: SpreadsheetData, keepGivenSizes = false): void => {
      // Every caller here destroys and recreates sheetContainer's entire
      // contents -- an edit still sitting in the rescue input would
      // otherwise be silently orphaned (tracking a cell element that's
      // about to stop existing) rather than reaching worksheet.setValue().
      // Not deferred: this must land on the *current* worksheet before it
      // gets destroyed below, and nothing else is concurrently reading it.
      commitRescueInput();
      if (sheetContainer) {
        // Every caller here (applying a font/fill/alignment change, table
        // appearance, dimensions, undo, ...) destroys and recreates the
        // whole jspreadsheet instance, passing only the fields it actually
        // means to change spread over the previous `working` -- but a
        // manual row/column resize the user just made via jspreadsheet's
        // own native drag handles doesn't necessarily reach `working` (see
        // onresizerow/onresizecolumn) before some *other* action triggers a
        // remount first, and the caller's own spread would otherwise
        // silently revert it back to whatever `working` had before that
        // drag. Reading current sizes straight from the about-to-be-
        // destroyed DOM -- the one place they're always still correct --
        // and folding them in here, once, covers every remount trigger
        // instead of each one needing its own resync.
        const liveRowHeights = readRenderedRowHeights(sheetContainer);
        const liveColWidths = readRenderedColWidths(sheetContainer);
        // Undo and Redo hand in the exact sizes to restore; the sizes on screen now must not override them.
        if (!keepGivenSizes && (liveRowHeights || liveColWidths)) {
          spreadsheet = {
            ...spreadsheet,
            rowHeights: sheetContainer ? mergeRenderedRowHeights(spreadsheet.rowHeights, sheetContainer) : spreadsheet.rowHeights,
            colWidths: { ...(spreadsheet.colWidths ?? {}), ...(liveColWidths ?? {}) },
          };
        }
        releaseJssPageListeners?.();
        releaseJssPageListeners = null;
        const destroy = (jspreadsheet as unknown as { destroy?: (element: HTMLElement) => void }).destroy;
        destroy?.(sheetContainer);
      }
      ui.sheetHost.replaceChildren();
      sheetContainer = document.createElement('div');
      installRowResizeGuide(sheetContainer);
      ui.sheetHost.appendChild(sheetContainer);
      working = normalizeSpreadsheetData(spreadsheet);
      window.setTimeout(refreshConvertPlate, 300);
      const mountedAppearance = normalizeAppearance(working.appearance);
      ui.sheetHost.style.setProperty(
        '--spreadsheet-row-index-width',
        `${mountedAppearance.rowIndexWidth}px`,
      );
      ui.sheetHost.style.setProperty(
        '--spreadsheet-column-index-height',
        `${mountedAppearance.columnIndexHeight}px`,
      );
      ui.sheetHost.setAttribute(
        'style',
        `${ui.sheetHost.getAttribute('style') ?? ''};${getAppearanceTableStyle(mountedAppearance)};max-width:100%`,
      );
      const mountedContainer = sheetContainer;
      const mountedRows = working.rows;
      const mountedCols = working.cols;
      // Popup grid area: as tall as its rows need, up to what the window leaves under the dialog's own
      // header, toolbars and buttons, and never shorter than a few rows.
      {
        const rowsNeed = mountedRows * 34 + 64;
        const windowRoom = Math.max(220, Math.round(window.innerHeight * 0.96 - 340));
        ui.sheetHost.style.height = `${Math.max(220, Math.min(rowsNeed, windowRoom))}px`;
      }
      const initialRowHeights = normalizeRowHeights(working.rowHeights, mountedRows);
      const initialColWidths = normalizeColWidths(working.colWidths, mountedCols);
      const mountedData = resizeData(working.data, mountedRows, mountedCols);
      rawDataMirror = resizeData(mountedData, mountedRows, mountedCols);
      const mountedStyles = mergeCellStyles(
        working.cellStyles,
        normalizeAppearance(working.appearance),
        mountedRows,
        mountedCols,
      );
      const enforceCoordinateDimensions = (): void => {
        if (sheetContainer !== mountedContainer) return;
        applyCoordinateHeaderDimensions(mountedContainer, mountedAppearance);
        applySpreadsheetRowHeights(
          mountedContainer,
          worksheet,
          normalizeRowHeights(working.rowHeights, mountedRows),
        );
        applyCellClipHeights(mountedContainer, toRowHeightsMap(working.rowHeights));
        applySpreadsheetColWidths(
          mountedContainer,
          worksheet,
          normalizeColWidths(working.colWidths, mountedCols),
        );
      };
      const scheduleCoordinateDimensionEnforcement = (): void => {
        enforceCoordinateDimensions();
        window.requestAnimationFrame(enforceCoordinateDimensions);
        window.setTimeout(enforceCoordinateDimensions, 50);
      };
      let hydrationComplete = false;
      const savedCells = mountedData
        .flatMap((row, rowIndex) => row.map((value, colIndex) => ({ value, colIndex, rowIndex })))
        .filter(cell => cell.value !== '' && cell.value !== null && cell.value !== undefined);
      const firstSavedCell = savedCells.find(cell => (
        typeof cell.value !== 'string' || !cell.value.trimStart().startsWith('=')
      )) ?? savedCells[0];
      const worksheetContainsSavedData = (candidate: JssInstance): boolean => {
        const bodyRows = mountedContainer.querySelectorAll('.jss_worksheet tbody tr').length;
        if (bodyRows < mountedRows) return false;
        if (!firstSavedCell) return true;
        const candidateData = candidate?.getData?.();
        if (!Array.isArray(candidateData)) return false;
        return String(candidateData[firstSavedCell.rowIndex]?.[firstSavedCell.colIndex] ?? '')
          === String(firstSavedCell.value);
      };
      const bindAndHydrateWorksheet = (candidate?: JssInstance): boolean => {
        if (sheetContainer !== mountedContainer) return true;
        const mountedWorksheet = getMountedWorksheet(mountedContainer, candidate);
        if (!mountedWorksheet) return false;
        worksheet = mountedWorksheet;
        scheduleCoordinateDimensionEnforcement();

        // An open native cell editor is definitive proof that the popup
        // worksheet finished mounting. Keep this sticky: once the user has
        // started editing, the representative saved-cell comparison below
        // can legitimately differ from mountedData. Treating that edit as
        // failed hydration made the retry loop call setData(oldData), which
        // removed the input as its text approached the column width and
        // restored the previous value. This is the popup counterpart of the
        // same guard used by buildReadOnlySpreadsheetHost().
        if (mountedContainer.querySelector(
          'td.editor input, td.editor textarea, td.editor [contenteditable="true"]',
        )) {
          hydrationComplete = true;
        }

        // jspreadsheet v5 creates worksheets asynchronously. A worksheet can
        // therefore exist with its headers/minDimensions but without the data
        // supplied in the original configuration. Reapply the saved raw data
        // until both its rows and a representative value are observable.
        if (!hydrationComplete && !worksheetContainsSavedData(mountedWorksheet)) {
          try {
            mountedWorksheet.setData?.(resizeData(mountedData, mountedRows, mountedCols));
            mountedWorksheet.setStyle?.(mountedStyles);
          } catch {
            return false;
          }
        }
        hydrationComplete = worksheetContainsSavedData(mountedWorksheet);
        scheduleFormulaResultRender();
        if (selectedRange) {
          worksheet?.updateSelectionFromCoords?.(...selectedRange);
          updateSelectionStatus(selectedRange);
        }
        return hydrationComplete;
      };
      const hydrateWorksheetUntilReady = (attempt = 0): void => {
        if (sheetContainer !== mountedContainer) return;
        if (bindAndHydrateWorksheet(instance) || attempt >= 30) return;
        window.setTimeout(
          () => hydrateWorksheetUntilReady(attempt + 1),
          Math.min(250, 15 + (attempt * 10)),
        );
      };
      // jspreadsheet's own row/column insert (Enter past the last row, Tab
      // or Right-arrow past the last column, or its context menu) creates
      // bare <tr>/<td> elements with none of this sheet's own appearance
      // styling applied -- every other cell gets that from
      // spreadsheetToHTML()/the initial mount (see resizeSpreadsheet,
      // which addRowBtn/addColBtn above go through instead of this path),
      // neither of which a live jspreadsheet-internal insert touches.
      // Reported directly: a row or column added this way looked
      // completely different from the rest of the table. Deferred, like
      // syncMountedDimensions below, so the new cells actually exist in
      // the DOM by the time this runs -- and independently re-reads
      // dimensions from the live worksheet rather than trusting
      // working.rows/cols, which syncMountedDimensions only updates in
      // its own separate deferred callback (scheduled first, so it
      // normally wins the race, but nothing here should depend on that).
      const styleNewlyInsertedRow = (changedWorksheet?: JssInstance, inserted?: unknown): void => {
        window.setTimeout(() => {
          if (sheetContainer !== mountedContainer) return;
          const currentWorksheet = getMountedWorksheet(mountedContainer, changedWorksheet);
          const currentData = currentWorksheet?.getData?.();
          if (!Array.isArray(currentData) || currentData.length === 0) return;
          const cols = currentData.reduce((max: number, row: unknown[]) => Math.max(max, row?.length ?? 0), 0);
          const styledCells: Array<{ col: number; row: number }> = [];
          insertedIndexes(inserted, 'row', currentData.length - 1).forEach(newRow => {
            for (let col = 0; col < cols; col++) {
              const cell = sheetContainer?.querySelector<HTMLElement>(`td[data-x="${col}"][data-y="${newRow}"]`);
              if (!cell) continue;
              cell.style.cssText = getAppearanceCellStyle(working.appearance, col, newRow);
              inheritCellAlignment(sheetContainer, cell, col, newRow > 0 ? newRow - 1 : newRow + 1);
              styledCells.push({ col, row: newRow });
            }
            inheritRowHeaderStyle(sheetContainer, newRow);
          });
          addInsertedCellStyles(lastPopupStructure, sheetContainer, styledCells);
        }, 0);
      };
      const styleNewlyInsertedColumn = (changedWorksheet?: JssInstance, inserted?: unknown): void => {
        window.setTimeout(() => {
          if (sheetContainer !== mountedContainer) return;
          const currentWorksheet = getMountedWorksheet(mountedContainer, changedWorksheet);
          const currentData = currentWorksheet?.getData?.();
          if (!Array.isArray(currentData) || currentData.length === 0) return;
          const rows = currentData.length;
          const lastCol = currentData.reduce((max: number, row: unknown[]) => Math.max(max, row?.length ?? 0), 0) - 1;
          const styledCells: Array<{ col: number; row: number }> = [];
          insertedIndexes(inserted, 'column', lastCol).forEach(newCol => {
            for (let row = 0; row < rows; row++) {
              const cell = sheetContainer?.querySelector<HTMLElement>(`td[data-x="${newCol}"][data-y="${row}"]`);
              if (!cell) continue;
              cell.style.cssText = getAppearanceCellStyle(working.appearance, newCol, row);
              inheritCellAlignment(sheetContainer, cell, newCol > 0 ? newCol - 1 : newCol + 1, row);
              styledCells.push({ col: newCol, row });
            }
          });
          addInsertedCellStyles(lastPopupStructure, sheetContainer, styledCells);
        }, 0);
      };
      const syncMountedDimensions = (changedWorksheet?: JssInstance): void => {
        window.setTimeout(() => {
          if (sheetContainer !== mountedContainer) return;
          const currentWorksheet = getMountedWorksheet(mountedContainer, changedWorksheet);
          const currentData = currentWorksheet?.getData?.();
          if (!Array.isArray(currentData) || currentData.length === 0) return;
          const rows = clampDimension(currentData.length, mountedRows);
          const cols = clampDimension(
            currentData.reduce((maximum, row) => Math.max(maximum, row?.length ?? 0), 0),
            mountedCols,
          );
          worksheet = currentWorksheet;
          rawDataMirror = resizeData(currentData, rows, cols);
          const changedPlateSize = working.kind === 'well-plate'
            && (rows !== mountedRows || cols !== mountedCols);
          // Re-read sizes from the live DOM rather than trusting
          // working.rowHeights/colWidths's still-old-index-keyed values:
          // jspreadsheet has already correctly shifted every row/column
          // past the insertion/deletion point in its own DOM by the time
          // this callback runs, but the *stored* keys were never
          // renumbered to match. Reusing the stale, now-misaligned values
          // here would make scheduleCoordinateDimensionEnforcement() below
          // reapply what used to be row/column N's size onto whatever
          // row/column now sits at that same index -- visibly resizing
          // pre-existing rows/columns that were never touched.
          const liveRowHeights = readRenderedRowHeights(mountedContainer);
          const liveColWidths = readRenderedColWidths(mountedContainer);
          working = normalizeSpreadsheetData({
            ...working,
            data: rawDataMirror,
            rows,
            cols,
            kind: changedPlateSize ? 'standard' : working.kind,
            plateSize: changedPlateSize ? undefined : working.plateSize,
            cellStyles: readCellStyles(rows, cols),
            rowHeights: liveRowHeights ?? working.rowHeights,
            colWidths: liveColWidths ?? working.colWidths,
          });
          if (changedPlateSize) ui.presetSelect.value = 'custom';
          updateSizeControls(rows, cols);
          scheduleCoordinateDimensionEnforcement();
          scheduleFormulaResultRender();
        }, 0);
      };
      installWellPlateHeaders(sheetContainer, () => working.kind);
      // A well plate keeps its size: no way to add or remove rows or columns (tab, enter, menu, buttons).
      const plateLocked = working.kind === 'well-plate';
      ui.rowsInput.disabled = plateLocked;
      ui.colsInput.disabled = plateLocked;
      ui.addRowBtn.disabled = plateLocked;
      ui.addRowsInput.disabled = plateLocked;
      ui.addColBtn.disabled = plateLocked;
      ui.resizeBtn.disabled = plateLocked;
      ui.addRowBtn.title = plateLocked
        ? 'A well plate has a fixed size. Choose Custom in the size list to change it.'
        : 'Add this many rows at the bottom';
      const formulaPasteShift = createFormulaPasteShift();
      const popupPasteUndo = createPasteUndoRecorder(
        () => {
          const rawNow = readRawData();
          return (col, row) => String(rawNow[row]?.[col] ?? '');
        },
        changes => pushCellHistoryEntry(changes),
      );
      const stopTrackingJssListeners = startTrackingGlobalListeners();
      pinCurrentWorksheet(sheetContainer);
      const instance = (jspreadsheet as unknown as JssFactory)(sheetContainer, {
        worksheets: [{
          data: mountedData,
          minDimensions: [mountedCols, mountedRows],
          rows: initialRowHeights
            ? Array.from({ length: mountedRows }, (_, row) => (
              initialRowHeights[String(row)]
                ? { height: initialRowHeights[String(row)] }
                : {}
            ))
            : undefined,
          // Text starts at the left edge (jspreadsheet centres a column unless told otherwise, which cut long text off on both
          // sides); a cell that was given an alignment keeps it through its own style.
          columns: Array.from({ length: mountedCols }, (_, col) => (
            initialColWidths?.[String(col)]
              ? { align: 'left', width: initialColWidths[String(col)] }
              : { align: 'left' }
          )),
          style: mountedStyles,
          tableOverflow: true,
          tableWidth: '100%',
          tableHeight: '100%',
          allowInsertRow: !plateLocked,
          allowInsertColumn: !plateLocked,
          allowDeleteRow: !plateLocked,
          allowDeleteColumn: !plateLocked,
          rowResize: true,
          columnSorting: false,
          selectionCopy: true,
          allowUndo: true,
        }],
        // Aggregate formulas are evaluated and painted by this module. Let
        // jspreadsheet retain the raw `=SUM(...)` text without executing its
        // formula engine: in v5 that parser can abort worksheet hydration when
        // a saved grid containing a formula is reopened.
        parseFormulas: false,
        onload: (spreadsheet: JssInstance): void => {
          bindAndHydrateWorksheet(spreadsheet?.worksheets ?? spreadsheet);
          window.requestAnimationFrame(() => { acceptsGridChanges = true; });
        },
        onbeforechange: (
          _changedWorksheet: JssInstance,
          cell: HTMLElement,
          changedCol: number,
          changedRow: number,
          value: CellValue,
        ): CellValue => {
          // Recompute this cell's own fill-copied formula ourselves,
          // honoring $ anchors, instead of trusting jspreadsheet-ce's
          // uniformly-shifted one -- see fillDragSource's own comment.
          // updateCell (the fill-handle's own write path) calls
          // onbeforechange per filled cell and uses its return value, same
          // as any other edit, so overriding it here is enough.
          if (fillDragSource && (changedCol !== fillDragSource.col || changedRow !== fillDragSource.row)) {
            const sourceValue = rawDataMirror[fillDragSource.row]?.[fillDragSource.col];
            if (typeof sourceValue === 'string' && sourceValue.trimStart().startsWith('=')) {
              value = shiftFormulaReferences(
                sourceValue,
                changedCol - fillDragSource.col,
                changedRow - fillDragSource.row,
              );
            }
          }
          updateRawDataMirrorCell(
            changedCol,
            changedRow,
            value,
            !cell?.classList?.contains('editor'),
          );
          return value;
        },
        onchange: (
          changedWorksheet: JssInstance,
          _cell: HTMLElement,
          changedCol: number,
          changedRow: number,
          newValue: CellValue,
        ): void => {
          worksheet = changedWorksheet;
          updateRawDataMirrorCell(changedCol, changedRow, newValue);
          if (acceptsGridChanges) hasChanges = true;
          scheduleFormulaResultRender();
        },
        oneditionend: (
          changedWorksheet: JssInstance,
          _cell: HTMLElement,
          changedCol: number,
          changedRow: number,
          value: CellValue,
        ): void => {
          worksheet = changedWorksheet;
          updateRawDataMirrorCell(changedCol, changedRow, value);
          scheduleFormulaResultRender();
        },
        onbeforeinsertrow: (changedWorksheet: JssInstance, rows?: unknown): void => beginPopupStructure(changedWorksheet, 'row', 'insert', rows),
        onbeforeinsertcolumn: (changedWorksheet: JssInstance, columns?: unknown): void => beginPopupStructure(changedWorksheet, 'col', 'insert', columns),
        onbeforedeleterow: (changedWorksheet: JssInstance, rows?: unknown): void => beginPopupStructure(changedWorksheet, 'row', 'delete', rows),
        onbeforedeletecolumn: (changedWorksheet: JssInstance, columns?: unknown): void => beginPopupStructure(changedWorksheet, 'col', 'delete', columns),
        oninsertrow: (changedWorksheet: JssInstance, inserted?: unknown): void => {
          if (acceptsGridChanges) hasChanges = true;
          finishPopupStructure(changedWorksheet);
          syncMountedDimensions(changedWorksheet);
          styleNewlyInsertedRow(changedWorksheet, inserted);
        },
        oninsertcolumn: (changedWorksheet: JssInstance, inserted?: unknown): void => {
          if (!fillerInserting) pendingFiller = null;
          if (acceptsGridChanges) hasChanges = true;
          finishPopupStructure(changedWorksheet);
          syncMountedDimensions(changedWorksheet);
          styleNewlyInsertedColumn(changedWorksheet, inserted);
        },
        contextMenu: (...menuArgs: Parameters<typeof deleteWholeSelectionMenu>) =>
          deleteWholeSelectionMenu(menuArgs[0], menuArgs[1], menuArgs[2], menuArgs[3], menuArgs[4], plateLocked, () => getMountedWorksheet(sheetContainer)),
        ondeleterow: (changedWorksheet: JssInstance): void => {
          if (acceptsGridChanges) hasChanges = true;
          finishPopupStructure(changedWorksheet);
          syncMountedDimensions(changedWorksheet);
        },
        ondeletecolumn: (changedWorksheet: JssInstance): void => {
          pendingFiller = null;
          if (acceptsGridChanges) hasChanges = true;
          finishPopupStructure(changedWorksheet);
          syncMountedDimensions(changedWorksheet);
        },
        onbeforepaste: (changedWorksheet: JssInstance, data: Array<Array<{ value?: unknown }>>, x: number, y: number): unknown => {
          // the grid hands the position over as text ("1"): `x + col` would join it instead of adding
          const pasteX = Number(x);
          const pasteY = Number(y);
          popupPasteUndo.before(data, pasteX, pasteY);
          return formulaPasteShift.onbeforepaste(changedWorksheet, data, pasteX, pasteY);
        },
        onpaste: (changedWorksheet: JssInstance): void => {
          syncMountedDimensions(changedWorksheet);
          popupPasteUndo.after();
        },
        onresizerow: (
          changedWorksheet: JssInstance,
          row: number | number[],
          height: number | number[],
        ): void => {
          const sizesBefore = popupSizes();
          // a dragged row border reaches every selected row, as a dragged column border does
          const alsoSelected = Array.isArray(row) ? null : applyRowResizeToSelectedRows(changedWorksheet, row, Number(height));
          const changedRows = alsoSelected ? alsoSelected.rows : (Array.isArray(row) ? row : [row]);
          const changedHeights = alsoSelected ? alsoSelected.rows.map(() => height as number) : (Array.isArray(height) ? height : [height]);
          const rowHeights: RowHeights = { ...(working.rowHeights ?? {}) };
          changedRows.forEach((changedRow, index) => {
            const safeRow = Number(changedRow);
            const rawHeight = changedHeights[index] ?? changedHeights[0];
            const safeHeight = Math.max(
              MIN_DATA_ROW_HEIGHT,
              Math.min(MAX_DATA_ROW_HEIGHT, Math.round(Number(rawHeight))),
            );
            if (!Number.isInteger(safeRow)
              || safeRow < 0
              || safeRow >= working.rows
              || !Number.isFinite(safeHeight)
            ) {
              return;
            }
            // the library's own default is not a height the person chose: back to natural
            if (safeHeight === JSS_DEFAULT_ROW_HEIGHT) delete rowHeights[String(safeRow)];
            else rowHeights[String(safeRow)] = safeHeight;
          });
          worksheet = changedWorksheet;
          working = normalizeSpreadsheetData({
            ...working,
            data: readRawData(),
            rowHeights,
          });
          recordPopupSizeChange(sizesBefore);
          scheduleCoordinateDimensionEnforcement();
        },
        // Column-width counterpart of onresizerow just above -- captures a
        // user's drag-resize of a data column (jspreadsheet's own native
        // resize handles already do this visually; nothing previously
        // persisted the result) into working.colWidths, the same shape
        // saveSpreadsheet() later encodes into the exported table's
        // colgroup (see getColGroupHtml()).
        onresizecolumn: (
          changedWorksheet: JssInstance,
          column: number | number[],
          width: number | number[],
        ): void => {
          const sizesBefore = popupSizes();
          const changedCols = Array.isArray(column) ? column : [column];
          const changedWidths = Array.isArray(width) ? width : [width];
          const colWidths: ColWidths = { ...(working.colWidths ?? {}) };
          changedCols.forEach((changedCol, index) => {
            const safeCol = Number(changedCol);
            const rawWidth = changedWidths[index] ?? changedWidths[0];
            const safeWidth = Math.max(
              MIN_DATA_COL_WIDTH,
              Math.min(MAX_DATA_COL_WIDTH, Math.round(Number(rawWidth))),
            );
            if (!Number.isInteger(safeCol)
              || safeCol < 0
              || safeCol >= working.cols
              || !Number.isFinite(safeWidth)
            ) {
              return;
            }
            colWidths[String(safeCol)] = safeWidth;
          });
          worksheet = changedWorksheet;
          // Grow-only: a narrower column can need more vertical room than a
          // row's own saved/manual height still allows for text already
          // wrapped in it (see growRowsForNarrowedColumn's own comment).
          // Converted to/from the same Map shape applyCellClipHeights and
          // the inline overlay's own equivalent handler both use, since
          // RowHeights itself is a plain string-keyed object.
          let rowHeights = working.rowHeights;
          const container = sheetContainer;
          if (container) {
            const rowHeightsMap = toRowHeightsMap(working.rowHeights);
            const grew = changedCols
              .map(changedCol => Number(changedCol))
              .filter(Number.isInteger)
              .reduce((any, safeCol) => growRowsForNarrowedColumn(container, safeCol, rowHeightsMap) || any, false);
            if (grew) {
              rowHeights = Object.fromEntries(rowHeightsMap);
              applySpreadsheetRowHeights(container, worksheet, rowHeights);
              applyCellClipHeights(container, rowHeightsMap);
            }
          }
          working = normalizeSpreadsheetData({
            ...working,
            data: readRawData(),
            colWidths,
            rowHeights,
          });
          recordPopupSizeChange(sizesBefore);
        },
        onselection: (
          selectedWorksheet: JssInstance,
          startCol: number,
          startRow: number,
          endCol: number,
          endRow: number,
        ): void => {
          const range: CellRange = [startCol, startRow, endCol, endRow];
          if (range.every(value => Number.isInteger(value))) {
            worksheet = selectedWorksheet;
            selectedRange = range;
            updateSelectionStatus(range);
          }
        },
      });
      releaseJssPageListeners = stopTrackingJssListeners();
      // jspreadsheet-ce v5 returns an initially empty array and populates it
      // asynchronously. Do not retain that array as the worksheet instance.
      worksheet = Array.isArray(instance) && instance.length === 0
        ? null
        : getWorksheet(instance);
      // The factory returns before its promise-backed initialization is
      // guaranteed to finish. Keep checking for a bounded interval even when
      // onload was delayed or skipped by an earlier render error.
      window.setTimeout(() => hydrateWorksheetUntilReady(), 0);
      scheduleCoordinateDimensionEnforcement();
      updateSizeControls(working.rows, working.cols);
      if (selectedRange) {
        const maxCol = working.cols - 1;
        const maxRow = working.rows - 1;
        selectedRange = [
          Math.max(0, Math.min(maxCol, selectedRange[0])),
          Math.max(0, Math.min(maxRow, selectedRange[1])),
          Math.max(0, Math.min(maxCol, selectedRange[2])),
          Math.max(0, Math.min(maxRow, selectedRange[3])),
        ];
        worksheet?.updateSelectionFromCoords?.(...selectedRange);
        updateSelectionStatus(selectedRange);
      }
    };

    const onSpreadsheetCopy = (event: ClipboardEvent, fromEditorBox = false): void => {
      // Exclude our own UI's real inputs (formula bar, caption field, etc)
      // so copying out of those still behaves like a normal text field --
      // but NOT jspreadsheet's own hidden "jss_textarea": jspreadsheet
      // implements Cmd+C itself by writing each selected cell's raw
      // element.innerHTML into that textarea, selecting it, and calling
      // document.execCommand("copy"), which dispatches this very event
      // with that textarea as event.target. A blanket
      // HTMLTextAreaElement/HTMLInputElement check caught that too,
      // silently skipping our override and letting jspreadsheet's own
      // innerHTML-based copy through -- which, for a row applyCellClipHeights
      // has capped, is the escaped <div class="jss-cell-clip"> wrapper
      // markup, not the cell's plain text (see the inline overlay's own
      // copy listener for the same bug, already fixed there the same way).
      const target = event.target;
      const isOwnFormField = (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement)
        && target.id !== 'jss_textarea' && !fromEditorBox;
      if (!event.clipboardData || isOwnFormField) {
        return;
      }
      const selection = getSelectedRange();
      if (!selection) return;
      const startCol = Math.min(selection[0], selection[2]);
      const startRow = Math.min(selection[1], selection[3]);
      const endCol = Math.max(selection[0], selection[2]);
      const endRow = Math.max(selection[1], selection[3]);
      const rawData = readRawData();
      const appearance = normalizeAppearance(working.appearance);
      const copiedStyles = mergeCellStyles(
        readCellStyles(working.rows, working.cols),
        appearance,
        working.rows,
        working.cols,
      );
      const textRows: string[] = [];
      const htmlRows: string[] = [];
      const escapeTsv = (value: CellValue): string => {
        const text = String(value ?? '');
        return /[\t\r\n"]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
      };
      for (let row = startRow; row <= endRow; row++) {
        const textCells: string[] = [];
        const htmlCells: string[] = [];
        for (let col = startCol; col <= endCol; col++) {
          const value = rawData[row]?.[col] ?? '';
          const style = copiedStyles[`${colLabel(col)}${row + 1}`];
          textCells.push(escapeTsv(value));
          htmlCells.push(
            `<td${style ? ` style="${escapeHTMLAttribute(style)}"` : ''}>${escapeHTML(String(value ?? ''))}</td>`,
          );
        }
        textRows.push(textCells.join('\t'));
        const copiedHeight = working.rowHeights?.[String(row)];
        htmlRows.push(
          `<tr${Number.isFinite(copiedHeight) ? ` style="height:${copiedHeight}px"` : ''}>${htmlCells.join('')}</tr>`,
        );
      }
      rememberGridCopy(
        startCol,
        startRow,
        Array.from({ length: endRow - startRow + 1 }, (_, row) => Array.from({ length: endCol - startCol + 1 }, (_, col) => String(rawData[startRow + row]?.[startCol + col] ?? ''))),
        Array.from({ length: endRow - startRow + 1 }, (_, row) => Array.from({ length: endCol - startCol + 1 }, (_, col) => String(rawData[startRow + row]?.[startCol + col] ?? ''))),
      );
      event.preventDefault();
      event.stopImmediatePropagation();
      event.clipboardData.setData('text/plain', textRows.join('\n'));
      event.clipboardData.setData('text/html', `${GRID_COPY_TABLE_OPEN}${htmlRows.join('')}</tbody></table>`);
      if (cutCopy) cutCopy.done = true;
    };

    const onSpreadsheetPaste = (event: ClipboardEvent): void => {
      const clipboard = event.clipboardData;
      // A cell actively being edited (jspreadsheet's own "editor" class on
      // the <td>, with its input/textarea/div appended inside) always
      // wants a plain, in-place paste at the cursor -- never a structured
      // multi-cell replace, even when the clipboard text happens to
      // contain tabs or newlines (multi-line text, or anything copied from
      // another spreadsheet). Checking this unconditionally, before ever
      // trying to parse the clipboard as a table, matches how
      // Excel/Sheets behave and was reported as "paste does nothing"
      // while typing into a cell -- structured parsing was winning and
      // replacing the whole grid instead of letting the browser's normal
      // paste-into-input happen.
      const pasteTarget = event.target;
      const isEditingCell = pasteTarget instanceof Element
        && pasteTarget.closest('.jss_worksheet td.editor') !== null;
      if (!clipboard || isEditingCell) return;
      const plainText = clipboard.getData('text/plain');
      const normalizedPlainText = normalizePdfPrivateUseText(plainText);
      const richClipboardHtml = clipboard.getData('text/html');
      let pasted = spreadsheetFromClipboard(
        richClipboardHtml,
        normalizedPlainText,
      );
      if (!pasted) {
        const flattened = getFlattenedClipboardSuggestion(normalizedPlainText);
        if (!flattened) return;
        const selected = getSelectedRange();
        const selectedWidth = selected
          ? Math.abs(selected[2] - selected[0]) + 1
          : flattened.columns;
        const response = window.prompt(
          `The PDF clipboard contains ${flattened.cells} cells without column boundaries. How many columns should the table have?`,
          String(selectedWidth > 1 ? selectedWidth : flattened.columns),
        );
        if (response === null) return;
        const columns = parseInt(response, 10);
        if (!Number.isInteger(columns) || columns < 2 || columns > MAX_DIMENSION) {
          ui.cellFormatStatus.textContent = `Enter a column count between 2 and ${MAX_DIMENSION}.`;
          event.preventDefault();
          return;
        }
        pasted = spreadsheetFromFlattenedClipboard(
          normalizedPlainText,
          columns,
          richClipboardHtml,
        );
      }
      if (!pasted) return;

      const selection = getSelectedRange();
      const startCol = selection ? Math.min(selection[0], selection[2]) : 0;
      const startRow = selection ? Math.min(selection[1], selection[3]) : 0;
      const rows = Math.min(MAX_DIMENSION, Math.max(working.rows, startRow + pasted.rows));
      const cols = Math.min(MAX_DIMENSION, Math.max(working.cols, startCol + pasted.cols));
      const nextData = resizeData(readRawData(), rows, cols);
      for (let row = 0; row < pasted.rows && startRow + row < rows; row++) {
        for (let col = 0; col < pasted.cols && startCol + col < cols; col++) {
          nextData[startRow + row][startCol + col] = pasted.data[row]?.[col] ?? '';
        }
      }

      const nextStyles = readCellStyles(rows, cols) ?? {};
      Object.entries(pasted.cellStyles ?? {}).forEach(([cellName, style]) => {
        const coordinates = coordinatesFromCellName(cellName);
        if (!coordinates) return;
        const targetCol = startCol + coordinates.col;
        const targetRow = startRow + coordinates.row;
        if (targetCol >= cols || targetRow >= rows) return;
        nextStyles[`${colLabel(targetCol)}${targetRow + 1}`] = style;
      });
      const nextRowHeights: RowHeights = {
        ...(normalizeRowHeights(working.rowHeights, rows) ?? {}),
      };
      Object.entries(pasted.rowHeights ?? {}).forEach(([rowKey, height]) => {
        const sourceRow = Number.parseInt(rowKey, 10);
        const targetRow = startRow + sourceRow;
        if (!Number.isInteger(sourceRow) || targetRow < 0 || targetRow >= rows) return;
        nextRowHeights[String(targetRow)] = height;
      });

      event.preventDefault();
      event.stopImmediatePropagation();
      const changedPlateSize = working.kind === 'well-plate'
        && (rows !== working.rows || cols !== working.cols);
      if (changedPlateSize) ui.presetSelect.value = 'custom';
      selectedRange = [
        startCol,
        startRow,
        Math.min(cols - 1, startCol + pasted.cols - 1),
        Math.min(rows - 1, startRow + pasted.rows - 1),
      ];
      mountSpreadsheet({
        ...working,
        data: nextData,
        rows,
        cols,
        kind: changedPlateSize ? 'standard' : working.kind,
        plateSize: changedPlateSize ? undefined : working.plateSize,
        cellStyles: Object.keys(nextStyles).length > 0 ? nextStyles : undefined,
        rowHeights: Object.keys(nextRowHeights).length > 0 ? nextRowHeights : undefined,
      });
      ui.cellFormatStatus.textContent = pasted.cellStyles
        ? 'Pasted values and cell formatting.'
        : 'Pasted table values.';
    };

    const applyAppearance = (): void => {
      const appearance = appearanceFromControls(ui, working.appearance?.cellStyle);
      const updated: SpreadsheetData = {
        ...working,
        data: resizeData(readRawData(), working.rows, working.cols),
        cellStyles: readCellStyles(),
        appearance,
      };
      mountSpreadsheet(updated);
    };

    const resizeSpreadsheet = (rows: number, cols: number): void => {
      const changedPlateSize = working.kind === 'well-plate'
        && (rows !== working.rows || cols !== working.cols);
      const resized: SpreadsheetData = {
        ...working,
        data: resizeData(readRawData(), rows, cols),
        cellStyles: readCellStyles(rows, cols),
        rows,
        cols,
        kind: ui.presetSelect.value === 'custom' || changedPlateSize
          ? 'standard'
          : working.kind,
        plateSize: ui.presetSelect.value === 'custom' || changedPlateSize
          ? undefined
          : working.plateSize,
      };
      if (changedPlateSize) ui.presetSelect.value = 'custom';
      // Add row, Add column and the size boxes rebuild the grid without jspreadsheet's insert and delete events, so
      // the change is recorded here, for Undo and Redo.
      const sizeChanged = rows !== working.rows || cols !== working.cols;
      const before = readRawData().map(row => row.map(value => String(value ?? '')));
      const beforeStyles = structuredClone(readCellStyles(working.rows, working.cols) ?? {});
      const beforeWidths = sheetContainer ? readRenderedColWidths(sheetContainer) : undefined;
      const rowsChanged = rows !== working.rows;
      const grew = rows > working.rows || cols > working.cols;
      const count = rowsChanged ? Math.abs(rows - working.rows) : Math.abs(cols - working.cols);
      mountSpreadsheet(resized);
      if (sizeChanged) {
        pushCellHistoryEntry([{
          col: -1,
          row: -1,
          oldValue: '',
          newValue: '',
          structure: {
            axis: rowsChanged ? 'row' : 'col',
            kind: grew ? 'insert' : 'delete',
            at: 0,
            count,
            before,
            after: resized.data.map(row => row.map(value => String(value ?? ''))),
            beforeStyles,
            afterStyles: structuredClone(resized.cellStyles ?? {}),
            beforeWidths,
            afterWidths: beforeWidths,
          },
        }]);
      }
    };

    const applyDimensions = (): void => {
      if (working.kind === 'well-plate') return;
      const rows = clampDimension(parseInt(ui.rowsInput.value, 10), working.rows);
      const cols = clampDimension(parseInt(ui.colsInput.value, 10), working.cols);
      resizeSpreadsheet(rows, cols);
    };

    mountSpreadsheet(working);
    ui.sheetHost.addEventListener('mousedown', onRowResizePointerDown, true);
    document.addEventListener('mouseup', onRowResizePointerUp, true);
    ui.sheetHost.addEventListener('copy', onSpreadsheetCopy, true);
    ui.sheetHost.addEventListener('cut', event => {
      const target = event.target;
      if ((target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement)
        && !target.classList.contains('jss_textarea')) return;
      if (rescueInputEl && !rescueInputEl.hidden) return;
      if (selectedRange === null) getSelectedRange();
      if (selectedRange === null) return;
      const cutRange = [...selectedRange] as CellRange;
      cutCopy = { done: false };
      onSpreadsheetCopy(event);
      const done = cutCopy.done;
      cutCopy = null;
      if (done) clearSelectedCells(cutRange);
    }, true);
    // Ctrl/Cmd+C right after typing in a cell: the text box has nothing selected, so the browser would copy nothing.
    // Finish the edit and copy the cell, as a spreadsheet does. With some text selected in the box, that text is copied.
    listenWhilePopupOpen(document, 'copy', event => {
      const box = rescueInputEl;
      if (!box || box.hidden || event.target !== box || box.selectionStart !== box.selectionEnd) return;
      commitRescueInput();
      onSpreadsheetCopy(event as ClipboardEvent, true);
    }, true);
    ui.sheetHost.addEventListener('paste', onSpreadsheetPaste, true);
    // always-visible scroll bars when the browser only draws overlay ones that hide until you scroll
    popupPageListenerRemovers.push(installOverlayScrollbars(ui.sheetHost));
    // Ctrl/Cmd+Shift+V pastes the clipboard transposed, with its top-left cell at the selected cell
    popupPageListenerRemovers.push(installTransposedPaste(ui.sheetHost, () => {
      const selection = getSelectedRange();
      return worksheet && selection
        ? { worksheet, col: Math.min(selection[0], selection[2]), row: Math.min(selection[1], selection[3]) }
        : null;
    }));

    ui.presetSelect.addEventListener('change', () => {
      beforePlateConversion = null;
      ui.convertPlatePanel.hidden = true;
      const preset = spreadsheetPresetFromValue(ui.presetSelect.value);
      if (!preset) {
        // Custom: the plate size is no longer fixed, so redraw the grid with insert/delete available again.
        mountSpreadsheet({
          ...working,
          data: readRawData(),
          cellStyles: readCellStyles(),
          kind: 'standard',
          plateSize: undefined,
        });
        return;
      }
      ui.captionInput.value = preset.caption ?? '';
      mountSpreadsheet({
        ...preset,
        appearance: appearanceFromControls(ui, working.appearance?.cellStyle),
      });
    });

    ui.convertPlateBtn.addEventListener('click', convertToPlate);
    ui.resizeBtn.addEventListener('click', applyDimensions);
    [
      ui.borderWidthInput,
      ui.borderColorInput,
      ui.cellColorInput,
      ui.alternateRowsInput,
      ui.alternateRowColorInput,
      ui.alternateColumnsInput,
      ui.alternateColumnColorInput,
      ui.tableWidthInput,
      ui.tableAlignmentSelect,
      ui.tableBorderWidthInput,
      ui.tableBorderStyleSelect,
      ui.tableBorderColorInput,
      ui.tableBackgroundColorInput,
      ui.tableNoBackgroundInput,
      ui.tableCellSpacingInput,
      ui.cellPaddingInput,
      ui.rowIndexWidthInput,
      ui.columnIndexHeightInput,
    ].forEach(input => input.addEventListener('change', applyAppearance));
    ui.tableBackgroundColorInput.addEventListener('change', () => {
      ui.tableNoBackgroundInput.checked = false;
      ui.tableBackgroundColorInput.disabled = false;
      applyAppearance();
    });
    ui.tableNoBackgroundInput.addEventListener('change', () => {
      ui.tableBackgroundColorInput.disabled = ui.tableNoBackgroundInput.checked;
    });
    ui.defaultCellNoColorInput.addEventListener('change', () => {
      ui.cellColorInput.disabled = ui.defaultCellNoColorInput.checked;
    });
    ui.cellColorInput.addEventListener('change', () => {
      ui.defaultCellNoColorInput.checked = false;
      ui.cellColorInput.disabled = false;
    });
    ui.defaultFontNoTextColorInput.addEventListener('change', () => {
      ui.defaultFontTextColorInput.disabled = ui.defaultFontNoTextColorInput.checked;
    });
    ui.defaultFontTextColorInput.addEventListener('change', () => {
      ui.defaultFontNoTextColorInput.checked = false;
      ui.defaultFontTextColorInput.disabled = false;
    });
    ui.applyAppearanceBtn.addEventListener('click', () => {
      const appearance = appearanceFromControls(ui, defaultCellStyleFromControls(ui));
      const updated: SpreadsheetData = {
        ...working,
        data: resizeData(readRawData(), working.rows, working.cols),
        cellStyles: stripDefaultCellBorders(stripCellBackgroundOverrides(readCellStyles()), normalizeAppearance(working.appearance)),
        appearance,
      };
      mountSpreadsheet(updated);
      ui.appearanceStatus.textContent = 'Appearance applied to this spreadsheet. Use Insert / Update to save it.';
    });
    ui.saveAppearanceDefaultBtn.addEventListener('click', async () => {
      const appearance = appearanceFromControls(ui, defaultCellStyleFromControls(ui));
      const updated: SpreadsheetData = {
        ...working,
        data: resizeData(readRawData(), working.rows, working.cols),
        cellStyles: stripDefaultCellBorders(stripCellBackgroundOverrides(readCellStyles()), normalizeAppearance(working.appearance)),
        appearance,
      };
      mountSpreadsheet(updated);
      const scope = ui.appearanceScopeSelect.value as AppearanceScope;
      ui.saveAppearanceDefaultBtn.disabled = true;
      ui.appearanceStatus.textContent = 'Saving…';
      try {
        await saveAppearanceDefault(scope, appearance);
        const notebookOverridesAccount = scope === 'user'
          && Boolean(document.getElementById('spreadsheet-appearance-defaults')?.dataset.notebook);
        ui.appearanceStatus.textContent = notebookOverridesAccount
          ? 'Account default saved. This notebook still uses its notebook override.'
          : (scope === 'user'
            ? 'Table, cell and font defaults saved for your account.'
            : 'Table, cell and font defaults saved for this notebook.');
      } catch (error) {
        ui.appearanceStatus.textContent = error instanceof Error
          ? error.message
          : 'Could not save the table, cell and font defaults.';
      } finally {
        ui.saveAppearanceDefaultBtn.disabled = false;
      }
    });
    const updateSelectedCells = (
      updateStyle: (style: string | undefined) => string | undefined,
      successMessage: string,
      updateNeighborEdge?: (style: string | undefined, side: 'right' | 'bottom') => string | undefined,
    ): void => {
      const selection = getSelectedRange();
      if (!selection) {
        ui.cellFormatStatus.textContent = 'Select one or more cells first.';
        return;
      }
      const startCol = Math.min(selection[0], selection[2]);
      const startRow = Math.min(selection[1], selection[3]);
      const endCol = Math.max(selection[0], selection[2]);
      const endRow = Math.max(selection[1], selection[3]);
      const rawData = readRawData();
      const rows = clampDimension(rawData.length, working.rows);
      const cols = clampDimension(
        rawData.reduce((max, row) => Math.max(max, row.length), 0),
        working.cols,
      );
      const cellStyles = readCellStyles(rows, cols) ?? {};
      const stylesBefore = { ...cellStyles };

      for (let row = startRow; row <= endRow; row++) {
        for (let col = startCol; col <= endCol; col++) {
          const cellName = `${colLabel(col)}${row + 1}`;
          const style = updateStyle(cellStyles[cellName]);
          if (style) {
            cellStyles[cellName] = style;
          } else {
            delete cellStyles[cellName];
          }
        }
      }
      // Table borders collapse: where two cells share an edge with the same width and style, the cell further
      // left/up wins. A new colour/style/width on the selection's left and top edges was therefore hidden
      // behind the neighbour's old one. Give those neighbours' touching side the same value.
      if (updateNeighborEdge) {
        const touch = (col: number, row: number, side: 'right' | 'bottom'): void => {
          if (col < 0 || row < 0) return;
          const cellName = `${colLabel(col)}${row + 1}`;
          const style = updateNeighborEdge(cellStyles[cellName], side);
          if (style) cellStyles[cellName] = style;
          else delete cellStyles[cellName];
        };
        for (let row = startRow; row <= endRow; row++) touch(startCol - 1, row, 'right');
        for (let col = startCol; col <= endCol; col++) touch(col, startRow - 1, 'bottom');
      }

      // one undo step for the whole format change
      const styleChanges: CellHistoryEntry = [];
      new Set([...Object.keys(stylesBefore), ...Object.keys(cellStyles)]).forEach(name => {
        if ((stylesBefore[name] ?? '') === (cellStyles[name] ?? '')) return;
        const match = /^([A-Z]+)(\d+)$/.exec(name);
        if (!match) return;
        const col = match[1].split('').reduce((total, letter) => total * 26 + letter.charCodeAt(0) - 64, 0) - 1;
        styleChanges.push({
          col, row: Number(match[2]) - 1, oldValue: '', newValue: '', style: true,
          oldStyle: stylesBefore[name] ?? '', newStyle: cellStyles[name] ?? '',
        });
      });
      pushCellHistoryEntry(styleChanges);
      mountSpreadsheet({
        ...working,
        data: resizeData(rawData, rows, cols),
        rows,
        cols,
        cellStyles: Object.keys(cellStyles).length > 0 ? cellStyles : undefined,
      });
      const cellCount = (endCol - startCol + 1) * (endRow - startRow + 1);
      ui.cellFormatStatus.textContent = `${successMessage} ${cellCount} cell${cellCount === 1 ? '' : 's'}.`;
    };
    const applySelectedStyleProperty = (
      property: string,
      value: string,
      successMessage: string,
    ): void => {
      const borderAspect = /^border-(color|style|width)$/.exec(property)?.[1];
      updateSelectedCells(
        style => updateQuickStyleProperty(style, property, value),
        successMessage,
        borderAspect
          ? (style, side) => updateQuickStyleProperty(style, `border-${side}-${borderAspect}`, value)
          : undefined,
      );
    };
    // The browser's colour picker only fires "change" once it is closed, so a colour picked in it did nothing until the
    // button next to it was pressed. "input" fires while a colour is being picked: apply it after a short pause (the
    // sheet is rebuilt on every apply), and let the trusted "change" that follows when the picker closes skip a colour
    // that is already applied. The button's own change event is not trusted, so it still applies whatever is selected.
    // Registered before the change listeners below, so that it can stop them.
    const applyColourWhilePicking = (input: HTMLInputElement): void => {
      let timer: number | undefined;
      let appliedValue: string | null = null;
      input.addEventListener('input', () => {
        window.clearTimeout(timer);
        timer = window.setTimeout(() => {
          input.dispatchEvent(new Event('change'));
          appliedValue = input.value;
        }, 400);
      });
      input.addEventListener('change', event => {
        if (!event.isTrusted) {
          appliedValue = null;
          return;
        }
        window.clearTimeout(timer);
        if (appliedValue === input.value) event.stopImmediatePropagation();
        appliedValue = null;
      });
    };
    applyColourWhilePicking(ui.cellFormatColorInput);
    applyColourWhilePicking(ui.cellFormatTextColorInput);
    applyColourWhilePicking(ui.cellFormatBorderColorInput);
    ui.cellFormatColorInput.addEventListener('change', () => {
      ui.cellFormatNoColorInput.checked = false;
      ui.cellFormatColorInput.disabled = false;
      applySelectedStyleProperty(
        'background-color',
        ui.cellFormatColorInput.value,
        'Applied fill to',
      );
    });
    ui.cellFormatNoColorInput.addEventListener('change', () => {
      ui.cellFormatColorInput.disabled = ui.cellFormatNoColorInput.checked;
      applySelectedStyleProperty(
        'background-color',
        ui.cellFormatNoColorInput.checked ? '' : ui.cellFormatColorInput.value,
        ui.cellFormatNoColorInput.checked ? 'Removed fill from' : 'Applied fill to',
      );
    });
    ui.cellFormatBorderColorInput.addEventListener('change', () => {
      applySelectedStyleProperty(
        'border-color',
        ui.cellFormatBorderColorInput.value,
        'Applied border color to',
      );
    });
    ui.cellFormatBorderStyleSelect.addEventListener('change', () => {
      applySelectedStyleProperty(
        'border-style',
        ui.cellFormatBorderStyleSelect.value,
        'Applied border style to',
      );
    });
    ui.cellFormatBorderWidthInput.addEventListener('change', () => {
      const borderWidth = Math.max(
        0,
        Math.min(MAX_TABLE_BORDER, parseInt(ui.cellFormatBorderWidthInput.value, 10) || 0),
      );
      ui.cellFormatBorderWidthInput.value = String(borderWidth);
      applySelectedStyleProperty('border-width', `${borderWidth}px`, 'Applied border width to');
    });
    ui.cellFormatFontFamilySelect.addEventListener('change', () => {
      applySelectedStyleProperty(
        'font-family',
        ui.cellFormatFontFamilySelect.value,
        'Applied font family to',
      );
    });
    ui.cellFormatFontSizeInput.addEventListener('change', () => {
      const fontSize = Math.max(
        6,
        Math.min(72, parseInt(ui.cellFormatFontSizeInput.value, 10) || 12),
      );
      ui.cellFormatFontSizeInput.value = String(fontSize);
      applySelectedStyleProperty('font-size', `${fontSize}pt`, 'Applied font size to');
    });
    ui.cellFormatBoldInput.addEventListener('change', () => {
      applySelectedStyleProperty(
        'font-weight',
        ui.cellFormatBoldInput.checked ? 'bold' : 'normal',
        'Applied bold setting to',
      );
    });
    ui.cellFormatItalicInput.addEventListener('change', () => {
      applySelectedStyleProperty(
        'font-style',
        ui.cellFormatItalicInput.checked ? 'italic' : 'normal',
        'Applied italic setting to',
      );
    });
    ui.cellFormatUnderlineInput.addEventListener('change', () => {
      applySelectedStyleProperty(
        'text-decoration',
        ui.cellFormatUnderlineInput.checked ? 'underline' : 'none',
        'Applied underline setting to',
      );
    });
    ui.cellFormatTextColorInput.addEventListener('change', () => {
      ui.cellFormatNoTextColorInput.checked = false;
      ui.cellFormatTextColorInput.disabled = false;
      applySelectedStyleProperty('color', ui.cellFormatTextColorInput.value, 'Applied text color to');
    });
    ui.cellFormatNoTextColorInput.addEventListener('change', () => {
      ui.cellFormatTextColorInput.disabled = ui.cellFormatNoTextColorInput.checked;
      applySelectedStyleProperty(
        'color',
        ui.cellFormatNoTextColorInput.checked ? '' : ui.cellFormatTextColorInput.value,
        ui.cellFormatNoTextColorInput.checked
          ? 'Removed text color from'
          : 'Applied text color to',
      );
    });
    ui.cellFormatTextAlignSelect.addEventListener('change', () => {
      applySelectedStyleProperty(
        'text-align',
        ui.cellFormatTextAlignSelect.value,
        'Applied horizontal alignment to',
      );
    });
    ui.cellFormatVerticalAlignSelect.addEventListener('change', () => {
      applySelectedStyleProperty(
        'vertical-align',
        ui.cellFormatVerticalAlignSelect.value,
        'Applied vertical alignment to',
      );
    });
    ui.rowHeightInput.addEventListener('change', () => {
      const selection = getSelectedRange();
      if (!selection) {
        ui.cellFormatStatus.textContent = 'Select one or more rows or cells first.';
        return;
      }
      const height = Math.max(
        MIN_DATA_ROW_HEIGHT,
        Math.min(MAX_DATA_ROW_HEIGHT, Math.round(Number(ui.rowHeightInput.value))),
      );
      if (!Number.isFinite(height)) return;
      ui.rowHeightInput.value = String(height);
      const startRow = Math.min(selection[1], selection[3]);
      const endRow = Math.max(selection[1], selection[3]);
      const rowHeights: RowHeights = { ...(working.rowHeights ?? {}) };
      for (let row = startRow; row <= endRow; row++) {
        rowHeights[String(row)] = height;
        worksheet?.setHeight?.(row, height);
      }
      working = normalizeSpreadsheetData({
        ...working,
        data: readRawData(),
        rowHeights,
      });
      applySpreadsheetRowHeights(sheetContainer, worksheet, rowHeights, working.rows);
      ui.cellFormatStatus.textContent = `Set rows ${startRow + 1}–${endRow + 1} to ${height}px.`;
      applyCellClipHeights(sheetContainer, toRowHeightsMap(rowHeights));
    });
    ui.clearCellFormatBtn.addEventListener('click', () => {
      updateSelectedCells(
        style => updateQuickFontStyle(
          updateQuickCellStyle(
            style,
            null,
            ui.cellFormatBorderColorInput.value,
            ui.cellFormatBorderStyleSelect.value,
            0,
            true,
          ),
          {},
          true,
        ),
        'Cleared formatting from',
      );
    });
    ui.undoBtn.addEventListener('click', () => performCellUndo());
    ui.redoBtn.addEventListener('click', () => performCellRedo());
    ui.addRowBtn.addEventListener('click', () => {
      const count = Math.max(1, Math.round(Number(ui.addRowsInput.value) || 1));
      resizeSpreadsheet(Math.min(MAX_DIMENSION, working.rows + count), working.cols);
    });
    ui.addRowsInput.addEventListener('keydown', keyEvent => {
      if (keyEvent.key === 'Enter') {
        keyEvent.preventDefault();
        ui.addRowBtn.click();
      }
    });
    ui.addColBtn.addEventListener('click', () => {
      if (working.kind === 'well-plate') return;
      resizeSpreadsheet(working.rows, Math.min(MAX_DIMENSION, working.cols + 1));
    });

    const applyFormulaAction = (formulaName: string): void => {
      const selection = getSelectedRange();
      if (!selection) {
        ui.formulaStatus.textContent = 'Select one or more source cells first.';
        return;
      }
      const startCol = Math.min(selection[0], selection[2]);
      const startRow = Math.min(selection[1], selection[3]);
      const endCol = Math.max(selection[0], selection[2]);
      const endRow = Math.max(selection[1], selection[3]);
      const range = `${colLabel(startCol)}${startRow + 1}:${colLabel(endCol)}${endRow + 1}`;
      const selectedCells: string[] = [];
      for (let row = startRow; row <= endRow; row++) {
        for (let col = startCol; col <= endCol; col++) {
          selectedCells.push(`${colLabel(col)}${row + 1}`);
        }
      }
      const isArithmetic = ['+', '-', '*', '/'].includes(formulaName);
      if (isArithmetic && selectedCells.length < 2) {
        ui.formulaStatus.textContent = 'Select at least two source cells for arithmetic.';
        return;
      }
      const targetCol = startCol;
      const targetRow = endRow + 1;
      const rowCount = readRawData().length;
      if (targetRow >= rowCount && working.kind !== 'well-plate') {
        worksheet?.insertRow?.(1, endRow, 0);
        ui.rowsInput.value = String(Math.min(MAX_DIMENSION, rowCount + 1));
      }
      const formulaValue = isArithmetic
        ? `=${selectedCells.join(formulaName)}`
        : `=${formulaName}(${range})`;
      const formulaDescription = formulaValue.slice(1);
      updateRawDataMirrorCell(targetCol, targetRow, formulaValue, false);
      worksheet?.setValueFromCoords?.(targetCol, targetRow, formulaValue);
      const rawData = readRawData();
      const result = evaluateFormula(formulaValue, rawData, targetCol, targetRow);
      scheduleFormulaResultRender();
      worksheet?.updateSelectionFromCoords?.(targetCol, targetRow, targetCol, targetRow);
      formulaInputTarget = { col: targetCol, row: targetRow };
      ui.formulaCellLabel.textContent = `${colLabel(targetCol)}${targetRow + 1}`;
      ui.formulaInput.disabled = false;
      ui.formulaInput.value = formulaValue;
      ui.formulaStatus.textContent = result === undefined
        ? `${formulaDescription} → ${colLabel(targetCol)}${targetRow + 1}`
        : `${formulaDescription} → ${colLabel(targetCol)}${targetRow + 1} = ${formatFormulaResult(result)}`;
    };
    ui.formulaButtons.forEach(button => button.addEventListener('click', () => {
      const formulaName = button.dataset.formula;
      if (!formulaName) return;
      applyFormulaAction(formulaName);
    }));
    ui.formulaFunctionSelect.addEventListener('change', () => {
      const formulaName = ui.formulaFunctionSelect.value;
      if (!formulaName) return;
      applyFormulaAction(formulaName);
      // Reset to the placeholder so the select reads as a one-shot action,
      // consistent with the buttons it replaced, not a persistent choice.
      ui.formulaFunctionSelect.value = '';
    });
    const commitFormulaInput = (event?: Event): void => {
      // A mousedown that starts a column/row resize drag reaches this
      // capture-phase listener before jspreadsheet's own delegated resize
      // hit-test runs on the same event. Committing here calls
      // worksheet.setValueFromCoords(), which can re-render (replace) the
      // very <th>/<td> the user just pressed down on; jspreadsheet's resize
      // hit-test then measures a now-detached node's getBoundingClientRect()
      // (all zeroes), so the drag silently never starts. Resize handles
      // live in the header/gutter, never inside an editable data cell, so
      // skipping the commit there is safe -- the blur listener below still
      // catches the eventual focus loss.
      if (event?.target instanceof Element && event.target.closest('thead, .jss_worksheet > tbody > tr > td:first-child')) {
        return;
      }
      if (!formulaInputTarget) return;
      const { col, row } = formulaInputTarget;
      let value = ui.formulaInput.value;
      if (value === lastCommittedFormulaValue) return;
      // lastCommittedFormulaValue is seeded from the cell's own value the
      // moment the selection landed on it (see onselection above), and only
      // ever reassigned right below -- still the pre-edit value here.
      const formulaOldValue = lastCommittedFormulaValue ?? '';
      if (value.trimStart().startsWith('=')) {
        const missingParentheses = formulaParenthesisBalance(value);
        if (missingParentheses > 0) value += ')'.repeat(missingParentheses);
      }
      ui.formulaInput.value = value;
      lastCommittedFormulaValue = value;
      pushCellHistoryEntry([{ col, row, oldValue: formulaOldValue, newValue: value }]);
      updateRawDataMirrorCell(col, row, value, false);
      worksheet?.setValueFromCoords?.(col, row, value);
      selectedRange = [col, row, col, row];
      worksheet?.updateSelectionFromCoords?.(col, row, col, row);
      scheduleFormulaResultRender();
      const result = evaluateFormula(value, readRawData(), col, row);
      ui.formulaStatus.textContent = value.trimStart().startsWith('=') && result !== undefined
        ? `${ui.formulaCellLabel.textContent} = ${formatFormulaResult(result)}`
        : `${ui.formulaCellLabel.textContent} updated.`;
    };
    ui.formulaInput.addEventListener('input', () => {
      if (!formulaInputTarget || !sheetContainer) return;
      const { col, row } = formulaInputTarget;
      const value = ui.formulaInput.value;
      updateRawDataMirrorCell(col, row, value, false);
      previewSpreadsheetCell(sheetContainer, readRawData(), col, row, value);
    });
    ui.formulaInput.addEventListener('keydown', event => {
      if (event.key !== 'Enter') return;
      if (!formulaInputTarget) {
        ui.formulaStatus.textContent = 'Select one cell before editing its value or formula.';
        return;
      }
      event.preventDefault();
      const { col, row } = formulaInputTarget;
      commitFormulaInput();
      // Same row/column-advance convention as Excel/Sheets' own formula
      // bar: commit, then move down one row in the same column so entering
      // a column of values top-to-bottom doesn't need a click between each
      // one. commitFormulaInput() above already re-selects (col, row) --
      // this only overrides that when there's actually a next row to move
      // to (last row: no-op, matching those tools' own behavior of just
      // staying put rather than growing the sheet).
      const nextRow = Math.min(row + 1, working.rows - 1);
      if (nextRow !== row) {
        const nextRange: CellRange = [col, nextRow, col, nextRow];
        selectedRange = nextRange;
        worksheet?.updateSelectionFromCoords?.(col, nextRow, col, nextRow);
        updateSelectionStatus(nextRange, true);
        ui.formulaInput.focus();
      }
    });
    // Clicking a different cell (or any other control) blurs the formula
    // input without ever firing Enter. That alone isn't enough though: a
    // mousedown on a grid cell always runs jspreadsheet's own selection
    // handling — which repopulates this same input for the newly clicked
    // cell — before the browser gets around to firing blur on the old one.
    // By the time blur fires, formulaInputTarget and the input's value have
    // already moved on to the new cell, so committing there is too late and
    // silently drops the edit. A capture-phase listener on document runs
    // before any handler further down the tree (jspreadsheet's included),
    // so it can commit the pending edit while it's still addressed to the
    // right cell. Keep the blur listener too, for non-mousedown ways of
    // losing focus (Tab, clicking outside the document, etc).
    ui.formulaInput.addEventListener('blur', commitFormulaInput);
    document.addEventListener('mousedown', commitFormulaInput, true);

    const cleanup = (): void => {
      // First, so focus can go back to the opener once the popup is gone.
      inertedBehindPopup.forEach(element => { element.inert = false; });
      finishFormulaSelection();
      document.removeEventListener('mousedown', commitFormulaInput, true);
      ui.sheetHost.removeEventListener('mousedown', onFormulaSelectionStart, true);
      ui.sheetHost.removeEventListener('keydown', onCellEditorKeydown, true);
      ui.sheetHost.removeEventListener('mousedown', onRowResizePointerDown, true);
      document.removeEventListener('mouseup', onRowResizePointerUp, true);
      ui.sheetHost.removeEventListener('copy', onSpreadsheetCopy, true);
      ui.sheetHost.removeEventListener('paste', onSpreadsheetPaste, true);
      ui.sheetHost.removeEventListener('dblclick', onColumnBoundaryDoubleClick, true);
      ui.sheetHost.removeEventListener('dblclick', onRowBoundaryDoubleClick, true);
      window.removeEventListener('mousedown', onCellSecondMousedown, true);
      window.removeEventListener('mousedown', onBorderSecondMousedown, true);
      window.removeEventListener('dblclick', onCellDoubleClick, true);
      releaseRescueKeys?.();
      ui.sheetHost.removeEventListener('pointerdown', onCellPointerDownAwayFromRescueInput, true);
      rescueInputEl?.remove();
      document.removeEventListener('keydown', onKey, true);
      popupPageListenerRemovers.splice(0).forEach(remove => remove());
      releaseJssPageListeners?.();
      releaseJssPageListeners = null;
      ui.overlay.remove();
      restoreFocus(openerFocus);
    };
    const cancel = (force = false): void => {
      // Otherwise an edit still sitting in the rescue input, never having
      // reached worksheet.setValue() yet, wouldn't count toward hasChanges
      // at all -- Escape/Cancel could silently discard it without even
      // asking. Not deferred: hasChanges is read synchronously right below.
      commitRescueInput();
      if (!force && hasChanges && !window.confirm('Discard unsaved spreadsheet changes?')) return;
      cleanup();
      reject(new Error('cancelled'));
    };
    const onKey = (event: KeyboardEvent): void => {
      // Route ordinary type-to-edit through the same stable textarea used
      // by double-click editing. Without this interception, a single click
      // followed by typing still opens jspreadsheet's native editor, whose
      // destroy/recreate behaviour at the column boundary is the original
      // cause of typing stopping or focus moving to keyboard shortcuts.
      const eventTarget = event.target;
      const targetIsTextControl = eventTarget instanceof HTMLInputElement
        || eventTarget instanceof HTMLTextAreaElement
        || (eventTarget instanceof HTMLElement && eventTarget.isContentEditable);
      if (isCutKey(event) && sheetContainer && (!rescueInputEl || rescueInputEl.hidden)
        && (!targetIsTextControl || (eventTarget instanceof Element && eventTarget.classList.contains('jss_textarea')))) {
        if (selectedRange === null) getSelectedRange();
        if (selectedRange !== null) {
          event.preventDefault();
          event.stopImmediatePropagation();
          const cutRange = [...selectedRange] as CellRange;
          if (copyForCut(ui.sheetHost)) clearSelectedCells(cutRange);
          return;
        }
      }
      // The recorded range can still be empty right after the first click in the
      // popup (the click may not report a selection change); ask the grid itself.
      if (selectedRange === null) getSelectedRange();
      const isPrintableKey = event.key.length === 1
        && !event.ctrlKey && !event.metaKey && !event.altKey;
      let hasSingleCellSelection = selectedRange !== null
        && selectedRange[0] === selectedRange[2]
        && selectedRange[1] === selectedRange[3];
      if (!hasSingleCellSelection && isPrintableKey && sheetContainer) {
        // The grid can report a click as a range (the clicked cell plus a neighbour)
        // or nothing at all. Typing edits the active cell, as in a spreadsheet
        // application, so use the one active (highlight-selected) cell.
        const active = sheetContainer.querySelectorAll<HTMLElement>('td[data-x][data-y].highlight-selected');
        if (active.length === 1) {
          const col = Number.parseInt(active[0].dataset.x ?? '', 10);
          const row = Number.parseInt(active[0].dataset.y ?? '', 10);
          if (Number.isInteger(col) && Number.isInteger(row)) {
            selectedRange = [col, row, col, row];
            hasSingleCellSelection = true;
          }
        }
      }
      // The grid's own hidden input (jss_textarea) is its keyboard sink, not a cell editor.
      const targetIsGridSink = eventTarget instanceof Element && eventTarget.classList.contains('jss_textarea');
      if ((!targetIsTextControl || targetIsGridSink)
        && (!rescueInputEl || rescueInputEl.hidden)
        && !event.ctrlKey && !event.metaKey && !event.altKey && !event.isComposing) {
        if (event.key === 'Delete' && selectedRange !== null) {
          event.preventDefault();
          event.stopImmediatePropagation();
          clearSelectedCells(selectedRange);
          return;
        }
        if (event.key === 'F2' && hasSingleCellSelection) {
          // Same as a double-click: edit the cell with its current content.
          event.preventDefault();
          event.stopImmediatePropagation();
          const f2Col = selectedRange![0];
          const f2Row = selectedRange![1];
          openCellEditor(f2Col, f2Row, String(rawDataMirror[f2Row]?.[f2Col] ?? ''), false);
          return;
        }
        if (event.key === 'Enter' && !event.shiftKey && hasSingleCellSelection && worksheet) {
          // A second Enter, with the cell only selected: move down. In the last row it stays there: Enter never adds a row
          // (the Add rows button, or the right-click menu, does)
          event.preventDefault();
          event.stopImmediatePropagation();
          const enterCol = selectedRange![0];
          const enterRow = selectedRange![1];
          const nextRow = Math.min(enterRow + 1, working.rows - 1);
          selectedRange = [enterCol, nextRow, enterCol, nextRow];
          worksheet.updateSelectionFromCoords?.(enterCol, nextRow, enterCol, nextRow);
          return;
        }
      }
      // The grid's own hidden input counts as "no editor yet": typing straight over a selected cell must open the
      // same stable editor as a double-click does (with the same Enter behaviour), not jspreadsheet's native one.
      if ((!targetIsTextControl || targetIsGridSink)
        && (!rescueInputEl || rescueInputEl.hidden)
        && hasSingleCellSelection
        && (isPrintableKey || event.key === 'Backspace')) {
        event.preventDefault();
        event.stopImmediatePropagation();
        const col = selectedRange![0];
        const row = selectedRange![1];
        // This handler also catches the first key after jspreadsheet drops
        // its native editor at a column boundary -- that break leaves its
        // own 'editor' class behind on the cell (see openCellEditor's own
        // lookup above) rather than cleaning it up, so its presence here
        // means the user was already mid-edit and this keystroke is a
        // resume: seed the replacement from the authoritative mirror
        // before applying that key, same as before (starting with
        // event.key alone would discard everything typed before the
        // takeover). A plain click never adds that class at all -- its
        // absence means nothing was being edited yet, so a printable key
        // starts a brand new entry instead, Excel-style, replacing
        // whatever the cell held rather than appending to it.
        const cell = sheetContainer?.querySelector<HTMLElement>(`td[data-x="${col}"][data-y="${row}"]`) ?? null;
        const wasNativelyEditing = cell?.classList.contains('editor') ?? false;
        const currentValue = String(rawDataMirror[row]?.[col] ?? '');
        const nextValue = isPrintableKey
          ? (wasNativelyEditing ? `${currentValue}${event.key}` : event.key)
          : event.key === 'Backspace'
            ? currentValue.slice(0, -1)
            : '';
        // "Replacing" here only ever meant discarding the cell's OLD
        // value instead of appending to it -- nextValue above already
        // does that (it's just event.key alone, not currentValue+key).
        // Passing that same flag on as openCellEditor's selectAll
        // parameter too conflated it with a different thing: whether to
        // select whatever's now IN the edit box. For a brand new entry
        // that's a single freshly-typed character, so selecting it meant
        // the very next keystroke overwrote it instead of appending --
        // reported as "the first character typed is selected, so typing
        // the second character replaces it" (only in the popup; the
        // inline overlay's own equivalent call sites already pass false
        // here unconditionally).
        openCellEditor(col, row, nextValue, false);
        return;
      }
      if (event.key === 'Escape') {
        // This runs in the capture phase on document, ahead of the rescue
        // input's own keydown listener (a descendant, necessarily later in
        // capture order) -- without this check, Escape while editing a
        // single cell would close the *entire* modal before that listener's
        // own "cancel just this cell" handling ever got a chance to run.
        if (rescueInputEl && !rescueInputEl.hidden) {
          event.preventDefault();
          event.stopImmediatePropagation();
          cancelRescueInput();
          return;
        }
        // Escape is easy to hit out of habit. Unlike the explicit Cancel
        // button, guard it the same way backdrop clicks already are: don't
        // silently discard a fully-formatted spreadsheet.
        cancel();
        return;
      }
      // jspreadsheet's own Ctrl/Cmd+Z handling keys off a *global* "current
      // instance" reference that it resets to null on any mousedown outside
      // its own worksheet DOM. Our formula bar, toolbar and appearance
      // panel all live outside that DOM (they're siblings in this dialog,
      // not descendants of .jss_worksheet), so clicking any of them --
      // completely normal while formatting a sheet -- silently broke undo/
      // redo from then on. worksheet.undo()/redo() are plain instance
      // methods with no dependency on that global tracker; call them
      // directly using the worksheet reference this module already keeps
      // in sync, bypassing the broken global lookup entirely.
      const key = event.key.toLowerCase();
      if (!(event.ctrlKey || event.metaKey) || key !== 'z') return;
      // Our own formula/caption inputs are plain text fields, not
      // jspreadsheet's own cell editor -- let the browser's native text-undo
      // handle those rather than hijacking it into a grid-level undo.
      if (event.target === ui.formulaInput || event.target === ui.captionInput) return;
      event.preventDefault();
      // Registered on the capture phase specifically so this runs BEFORE
      // jspreadsheet's own bubble-phase document keydown listener gets a
      // chance to fire. Without stopping it here, both handlers process the
      // same keystroke whenever the library's global "current" happens to
      // still be valid (e.g. right after a plain cell click, with no
      // intervening click on our own chrome) -- undoing two steps for one
      // Ctrl+Z press instead of one.
      event.stopImmediatePropagation();
      // Cell value edits (typing, formula bar) go through cellUndoStack --
      // see its own comment for why jspreadsheet's undo()/redo() no longer
      // see most of those at all. Deliberately no fallback to
      // worksheet.undo()/redo() once this stack is exhausted: reported
      // directly as jumping the whole sheet to a confusing, unrelated
      // structural state once it kicked in -- that history reflects
      // whatever few operations happened to reach jspreadsheet's own
      // model (a row/column op, maybe), not a coherent continuation of
      // the cell edits the user actually just made and undid. Doing
      // nothing once there's nothing left to undo is the correct,
      // unsurprising behavior here, not a worse one.
      if (event.shiftKey) {
        performCellRedo();
      } else {
        performCellUndo();
      }
    };

    // What the popup holds right now, as it would be applied by Update (nothing is closed or committed here)
    const buildResult = (): { result: SpreadsheetData; computed: () => AOA } => {
      const rawData = readRawData();
      const rows = clampDimension(rawData.length, working.rows);
      let width = rawData.reduce((max, row) => Math.max(max, row.length), 0);
      // grey columns that were pressed but never typed in are not part of the table
      if (pendingFiller) {
        const baseCols = pendingFiller.baseCols;
        let lastFilled = baseCols;
        rawData.forEach(row => row.forEach((value, col) => { if (col >= baseCols && String(value ?? '') !== '') lastFilled = Math.max(lastFilled, col + 1); }));
        width = Math.min(width, lastFilled);
      }
      const cols = clampDimension(width, working.cols);
      const result: SpreadsheetData = {
        data: resizeData(rawData, rows, cols),
        rows,
        cols,
        kind: working.kind,
        caption: ui.captionInput.value.trim(),
        plateSize: working.kind === 'well-plate' ? working.plateSize : undefined,
        plateGroups: working.plateGroups,
        plateTable: working.plateTable,
        plateGroupBy: working.plateGroupBy,
        plateLabelBy: working.plateLabelBy,
        plateTableSource: working.plateTableSource,
        plateView: working.plateView,
        cellStyles: readCellStyles(rows, cols),
        rowHeights: withoutDefaultRowHeights(normalizeRowHeights(working.rowHeights, rows)),
        colWidths: normalizeColWidths(working.colWidths, cols),
        tableStyle: working.tableStyle,
        captionStyle: working.captionStyle,
        tableBorder: working.tableBorder,
        appearance: normalizeAppearance(working.appearance),
      };
      // read from the page, so only when it is needed
      const computed = (): AOA => (sheetContainer
        ? resizeData(getComputedDataFromDOM(sheetContainer), rows, cols)
        : result.data);
      return { result, computed };
    };
    const finish = (backToPlate: boolean): void => {
      // readRawData() only prefers rawDataMirror's own value over
      // worksheet.getData()'s for a formula still being composed -- a plain
      // value sitting in an open rescue input, never having reached
      // worksheet.setValue() yet, would otherwise be silently dropped. Not
      // deferred: readRawData() is read synchronously right below.
      commitRescueInput();
      commitFormulaInput();
      const { result, computed } = buildResult();
      const computedData = computed();
      cleanup();
      resolve({ raw: result, computed: computedData, history: { undo: cellUndoStack, redo: cellRedoStack }, backToPlate });
    };
    // Autosave: when the content differs from the last time it was handed over, hand it over again. What is typed in
    // an open cell box is already in the mirror, so nothing is committed or closed here.
    if (options.onAutosave) {
      const onAutosave = options.onAutosave;
      let lastSaved: string | null = null;
      const autosaveTimer = window.setInterval(() => {
        if (!acceptsGridChanges) return;
        const { result, computed } = buildResult();
        const signature = JSON.stringify(result);
        if (lastSaved === null) {
          lastSaved = signature;
          return;
        }
        if (signature === lastSaved) return;
        lastSaved = signature;
        onAutosave({ raw: result, computed: computed(), history: { undo: cellUndoStack, redo: cellRedoStack } });
      }, 2000);
      popupPageListenerRemovers.push(() => window.clearInterval(autosaveTimer));
    }
    ui.insertBtn.addEventListener('click', () => finish(false));
    ui.plateBtn?.addEventListener('click', () => finish(true));

    ui.cancelBtn.addEventListener('click', () => cancel());
    ui.overlay.addEventListener('click', event => {
      if (event.target !== ui.overlay) return;
      // A backdrop click is easy to trigger while selecting or formatting a
      // large sheet. Keep the dialog open so it cannot silently discard work.
      ui.formulaStatus.textContent = 'Spreadsheet is still open. Use Insert / Update to save your changes, or Cancel to discard them.';
    });
    // selectedRange otherwise stays set to whatever cell was last selected
    // forever (nothing else ever clears it -- see its declaration), so
    // onKey's type-to-edit shortcut kept routing keystrokes into that stale
    // cell from anywhere the click landed outside the grid itself -- the
    // caption input, the appearance panel, empty dialog padding, even the
    // backdrop -- not just literally outside the dialog. pointerdown, not
    // click, and on document rather than scoped to any one container: the
    // same reasoning as onCellSecondMousedown's own comment on window vs
    // sheetContainer -- this needs to see it regardless of which element
    // the pointer actually went down on.
    // Text that reaches the grid's hidden input without key presses (dead keys, input methods, dictation) must
    // not be dropped: hand it to the editor of the selected cell (see rescueSinkText).
    const popupSinkRescue = rescueSinkText(target => sheetContainer !== null && sheetContainer.contains(target), {
      singleCell: () => {
        if (selectedRange === null) getSelectedRange();
        if (selectedRange !== null && selectedRange[0] === selectedRange[2] && selectedRange[1] === selectedRange[3]) {
          return [selectedRange[0], selectedRange[1]];
        }
        const active = sheetContainer?.querySelectorAll<HTMLElement>('td[data-x][data-y].highlight-selected');
        if (active && active.length === 1) {
          const col = Number.parseInt(active[0].dataset.x ?? '', 10);
          const row = Number.parseInt(active[0].dataset.y ?? '', 10);
          if (Number.isInteger(col) && Number.isInteger(row)) return [col, row];
        }
        return null;
      },
      editorOpen: () => !!rescueInputEl && !rescueInputEl.hidden,
      open: (col, row, value) => openCellEditor(col, row, value, false),
    });
    listenWhilePopupOpen(document, 'input', popupSinkRescue.handleInput, true);
    listenWhilePopupOpen(document, 'compositionend', popupSinkRescue.handleCompositionEnd, true);
    listenWhilePopupOpen(document, 'pointerdown', event => {
      const target = event.target;
      // The cell-format toolbar (bold/italic/font/background/alignment --
      // see cellFormatBar) lives in this same dialog but outside
      // sheetContainer, same as the caption input/appearance panel/backdrop
      // this guard was written for. Clearing selectedRange before its own
      // click handler can read it (updateSelectedCells -> getSelectedRange)
      // left every one of those controls permanently no-op'ing with "Select
      // one or more cells first.", even right after clicking a cell: this
      // capture-phase pointerdown always runs before that click.
      const withinEditingSurface = target instanceof Node
        && ((sheetContainer !== null && sheetContainer.contains(target))
          || (rescueInputEl !== null && rescueInputEl.contains(target))
          || (target instanceof Element && target.closest('.inline-spreadsheet-cell-format') !== null));
      if (!withinEditingSurface) selectedRange = null;
    }, true);
    // The page editor behind the popup can take focus back (its own focus restoring, with no focus event reaching
    // the page) after the first click: the keys typed next then went to the page text instead of the cell. While
    // the popup is open the editor frame never keeps the focus; it goes back into the popup's grid.
    const popupFocusGuard = window.setInterval(() => {
      const active = document.activeElement;
      if (!(active instanceof HTMLIFrameElement) || ui.overlay.contains(active)) return;
      releaseEditorFrameFocus();
      const sink = sheetContainer?.querySelector<HTMLElement>('.jss_textarea') ?? ui.overlay.querySelector<HTMLElement>('.inline-spreadsheet-dialog');
      sink?.focus({ preventScroll: true });
    }, 100);
    popupPageListenerRemovers.push(() => window.clearInterval(popupFocusGuard));
    document.addEventListener('keydown', onKey, true);
  });
}

/**
 * Convert SpreadsheetData to an HTML table containing computed values.
 */
export function spreadsheetToHTML(rawData: SpreadsheetData, computed: AOA): string {
  const raw = normalizeSpreadsheetData(rawData);
  const appearance = normalizeAppearance(raw.appearance);
  raw.appearance = appearance;
  const kind = raw.kind ?? 'standard';
  const computedData = resizeData(computed.length > 0 ? computed : raw.data, raw.rows, raw.cols);
  const displayData = resizeData(
    applyFormulaResults(raw.data, computedData),
    raw.rows,
    raw.cols,
  );
  // Keep a snapshot of what the user sees in TinyMCE. If a visible cell is
  // changed outside the spreadsheet dialog, extractFromTable can merge that
  // edit without replacing unchanged formulas with their computed results.
  raw.displayData = displayData;
  const encoded = encodeSpreadsheetData(raw);
  const styleAttribute = ` data-spreadsheet-style="${kind}"`;
  const plateAttribute = kind === 'well-plate' && raw.plateSize
    ? ` data-well-plate="${raw.plateSize}"`
    : '';
  let tableStyle = stripFixedTableHeight(
    `${getAppearanceTableStyle(appearance)};${raw.tableStyle ?? DEFAULT_TABLE_STYLE}`,
  ) ?? DEFAULT_TABLE_STYLE;
  // CSS fixed table layout only becomes deterministic when the table has an
  // explicit width. A newly-created spreadsheet has no saved colWidths yet
  // and tableWidth=0, so it previously rendered with width:auto: typing or
  // backspacing in TinyMCE could still make the browser expand a column even
  // though table-layout:fixed was present. Give that untouched initial state
  // a natural pixel width matching the explicit default <col> widths emitted
  // below. User-resized/imported tables keep their own persisted width.
  if (appearance.tableWidth === 0
    && !/(?:^|;)\s*width\s*:/i.test(raw.tableStyle ?? '')
  ) {
    const coordinateWidth = kind === 'notebook' ? 0 : appearance.rowIndexWidth;
    const dataWidth = Array.from({ length: raw.cols }, (_, col) => (
      raw.colWidths?.[String(col)] ?? DEFAULT_DATA_COL_WIDTH
    )).reduce((sum, width) => sum + width, 0);
    tableStyle = `${tableStyle};width:${coordinateWidth + dataWidth}px`;
  }
  if (raw.tableBorder !== undefined
    && !/(?:^|;)border(?!-(?:collapse|spacing)\b)(?:-[a-z-]+)?\s*:/i.test(raw.tableStyle ?? '')
  ) {
    tableStyle = `${tableStyle};border:${raw.tableBorder}px solid ${appearance.tableBorderColor}`;
  }
  let html = `<table class="elabftw-spreadsheet" data-spreadsheet="${encoded}"${styleAttribute}${plateAttribute} style="${escapeHTMLAttribute(tableStyle)}">`;
  if (raw.caption) {
    const captionStyle = raw.captionStyle
      ? ` style="${escapeHTMLAttribute(raw.captionStyle)}"`
      : '';
    html += `<caption${captionStyle}>${escapeHTML(raw.caption)}</caption>`;
  }
  html += getColGroupHtml(raw.colWidths, kind, raw.cols, appearance.rowIndexWidth);

  if (kind === 'notebook') {
    html += `<thead><tr${getRowHeightAttribute(raw.rowHeights, 0)}>`;
    for (let col = 0; col < raw.cols; col++) {
      html += `<th${getCellStyleAttribute(raw.cellStyles, appearance, col, 0)}>${escapeHTML(String(displayData[0]?.[col] ?? ''))}</th>`;
    }
    html += '</tr></thead><tbody>';
    for (let row = 1; row < raw.rows; row++) {
      html += `<tr${getRowHeightAttribute(raw.rowHeights, row)}>`;
      for (let col = 0; col < raw.cols; col++) {
        html += `<td${getCellStyleAttribute(raw.cellStyles, appearance, col, row)}>${escapeHTML(String(displayData[row]?.[col] ?? ''))}</td>`;
      }
      html += '</tr>';
    }
    html += '</tbody>';
  } else {
    html += `<thead><tr><th class="spreadsheet-coordinate"${getCoordinateStyleAttribute(appearance, 'corner')}></th>`;
    for (let col = 0; col < raw.cols; col++) {
      const label = kind === 'well-plate' ? String(col + 1) : colLabel(col);
      html += `<th class="spreadsheet-coordinate"${getCoordinateStyleAttribute(appearance, 'column')}>${label}</th>`;
    }
    html += '</tr></thead><tbody>';
    for (let row = 0; row < raw.rows; row++) {
      const rowLabel = kind === 'well-plate' ? colLabel(row) : String(row + 1);
      html += `<tr${getRowHeightAttribute(raw.rowHeights, row)}><th class="spreadsheet-coordinate"${getCoordinateStyleAttribute(appearance, 'row')}>${rowLabel}</th>`;
      for (let col = 0; col < raw.cols; col++) {
        html += `<td${getCellStyleAttribute(raw.cellStyles, appearance, col, row)}>${escapeHTML(String(displayData[row]?.[col] ?? ''))}</td>`;
      }
      html += '</tr>';
    }
    html += '</tbody>';
  }
  html += '</table>';
  return html;
}

export function extractFromTable(tableElement: HTMLTableElement): SpreadsheetData {
  const encoded = tableElement.dataset.spreadsheet;
  const spreadsheetStyle = tableElement.dataset.spreadsheetStyle;
  const kind: SpreadsheetKind = spreadsheetStyle === 'notebook' || spreadsheetStyle === 'well-plate'
    ? spreadsheetStyle
    : 'standard';
  const visibleData = extractVisibleTableData(tableElement, kind);
  if (encoded) {
    const decoded = decodeSpreadsheetData(encoded);
    const rows = clampDimension(visibleData.length || decoded.rows, decoded.rows);
    const cols = clampDimension(
      visibleData.reduce((max, row) => Math.max(max, row.length), 0) || decoded.cols,
      decoded.cols,
    );
    const savedData = resizeData(decoded.data, rows, cols);
    const previousDisplay = decoded.displayData
      ? resizeData(decoded.displayData, rows, cols)
      : undefined;
    const currentDisplay = resizeData(visibleData, rows, cols);
    const mergedData = currentDisplay.map((row, rowIndex) => row.map((visibleValue, colIndex) => {
      const savedValue = savedData[rowIndex][colIndex];
      if (previousDisplay) {
        return String(visibleValue) === String(previousDisplay[rowIndex][colIndex])
          ? savedValue
          : visibleValue;
      }
      // Older spreadsheets do not have a display snapshot. Their ordinary
      // cells can still be synchronized safely. Preserve formulas because the
      // visible HTML contains their result rather than the formula itself.
      return typeof savedValue === 'string' && savedValue.trimStart().startsWith('=')
        ? savedValue
        : visibleValue;
    }));
    const appearance = decoded.appearance
      ? normalizeAppearance(decoded.appearance)
      : undefined;
    const extractedCellStyles = extractCellStyles(
      tableElement,
      decoded.kind ?? kind,
      rows,
      cols,
    );
    const extractedRowHeights = extractRowHeights(tableElement, kind, rows);
    const extractedColWidths = extractColWidths(tableElement, kind, cols);
    const extractedTableStyle = stripFixedTableHeight(
      tableElement.getAttribute('style') ?? undefined,
    );
    return normalizeSpreadsheetData({
      ...decoded,
      data: mergedData,
      displayData: currentDisplay,
      rows,
      cols,
      caption: tableElement.querySelector('caption')?.textContent?.trim() ?? decoded.caption,
      appearance,
      cellStyles: appearance
        ? stripAppearanceCellStyles(
          extractedCellStyles,
          appearance,
          rows,
          cols,
        )
        : extractedCellStyles,
      // The popup's own last-saved sizes (embedded in this data-spreadsheet
      // blob) are authoritative and take priority over the *rendered*
      // colgroup/rows, which reflect whatever the main TinyMCE table
      // currently looks like -- including a resize done natively in TinyMCE,
      // independent of the popup. Falling back to the rendered DOM only
      // when the blob has no sizes of its own (older spreadsheets saved
      // before colWidths/rowHeights existed) keeps the popup and the main
      // table's own resizing functionally separate, each conserving only
      // the changes made in that view.
      // 34 px is the grid library's own default (see JSS_DEFAULT_ROW_HEIGHT), never a height the person chose:
      // tables saved with it (the hidden table's rows carry it, and older data stored it) came back with rows
      // 5 px taller than a freshly inserted spreadsheet and than the rows added to them afterwards.
      rowHeights: normalizeRowHeights(
        withoutDefaultRowHeights(
          decoded.rowHeights && Object.keys(decoded.rowHeights).length > 0
            ? decoded.rowHeights
            : (extractedRowHeights ?? {}),
        ) ?? {},
        rows,
      ),
      colWidths: normalizeColWidths(
        decoded.colWidths && Object.keys(decoded.colWidths).length > 0
          ? decoded.colWidths
          : (extractedColWidths ?? {}),
        cols,
      ),
      tableStyle: appearance
        ? stripAppearanceTableStyle(extractedTableStyle, appearance)
        : extractedTableStyle,
      captionStyle: sanitizeStyle(
        tableElement.querySelector('caption')?.getAttribute('style') ?? undefined,
        PRESERVED_STYLE_PROPERTIES,
      ),
      tableBorder: parseTableBorder(tableElement),
    });
  }

  const data = visibleData;
  const rows = Math.max(data.length, 1);
  const cols = Math.max(data.reduce((max, row) => Math.max(max, row.length), 0), 1);
  return normalizeSpreadsheetData({
    data: resizeData(data, rows, cols),
    rows,
    cols,
    kind,
    caption: tableElement.querySelector('caption')?.textContent?.trim() ?? '',
    plateSize: kind === 'well-plate'
      ? parseInt(tableElement.dataset.wellPlate ?? '', 10) || undefined
      : undefined,
    cellStyles: extractCellStyles(tableElement, kind, rows, cols),
    rowHeights: withoutDefaultRowHeights(extractRowHeights(tableElement, kind, rows)),
    colWidths: extractColWidths(tableElement, kind, cols),
    tableStyle: stripFixedTableHeight(
      tableElement.getAttribute('style') ?? undefined,
    ),
    captionStyle: sanitizeStyle(
      tableElement.querySelector('caption')?.getAttribute('style') ?? undefined,
      PRESERVED_STYLE_PROPERTIES,
    ),
    tableBorder: parseTableBorder(tableElement),
  });
}

/**
 * Build a standalone, read-only jspreadsheet-ce grid (a plain <div>, not yet
 * attached anywhere) from a saved spreadsheet's data -- so a view page
 * matches the editing popup's own rendering pixel-for-pixel (identical
 * column/row sizing, cell styling, fixed coordinate gutter) instead of a
 * second, hand-rolled CSS approximation that can drift out of sync with it.
 * The shared core behind activateLazySpreadsheetViews() (view pages: swaps
 * the table in and out of the document as it scrolls in and out of view
 * place) and the TinyMCE editor's own overlay (SpreadsheetExtension.ts:
 * mounts this in the main document on top of the -- otherwise untouched --
 * table inside the editor's iframe, so the live editor content never has to
 * be mutated).
 */
export interface SpreadsheetHostOptions {
  /** Start with the formula and formatting bars open (they were open when this table's grid was last taken down). */
  optionsOpen?: boolean;
  /** Called whenever the formula and formatting bars are shown or hidden. */
  onOptionsToggle?: (open: boolean) => void;
  /** Owned by the table, not its disposable visual overlay. */
  cellHistory?: SpreadsheetCellHistory;
  /** Rebuilds the table from this data (used by Undo and Redo of row and column changes). */
  onReplaceData?: (data: SpreadsheetData) => void;
  /** Data cell (0-based, excluding coordinate headers) to select once the grid has mounted. */
  initialSelection?: { col: number; row: number };
  /** When true, the grid accepts edits (typing, insert/delete row/column, row/column resize) instead of being read-only. */
  editable?: boolean;
  /**
   * Called (debounced) after any edit, with the grid's current state --
   * used by the TinyMCE editor overlay to keep the real (hidden) table's
   * saved markup in sync with what's being typed here, without ever
   * rebuilding this grid itself (which would drop the user's focus/cursor
   * mid-edit). Ignored when `editable` is not set.
   */
  onChange?: (data: SpreadsheetData) => void;
  /**
   * When provided, adds a small button to the toggle bar that opens the
   * full popup editor (formulas, row/col insert, appearance panel) --
   * separate from `editable`'s own inline cell editing, since jspreadsheet
   * itself already uses double-click to start editing a cell in place.
   */
  onOpenFullEditor?: () => void;
  /** Well plates only: the Plate / Spreadsheet switch in the title bar. */
  onShowSheet?: () => void;
  onShowPlate?: () => void;
  /**
   * When provided, adds a small delete button to the toggle bar -- the
   * real table sits hidden behind this overlay entirely (visibility:
   * hidden, see SpreadsheetExtension.ts), so there's otherwise no click
   * target for the normal "select the table as a block and press
   * Delete" gesture editors usually rely on.
   */
  onDelete?: () => void;
}

export interface SpreadsheetHostHandle {
  host: HTMLDivElement;
  /** Properly tears down the jspreadsheet-ce instance; call before discarding the host. */
  destroy: (discardChanges?: boolean) => void;
  /** Keep an active cell editor attached to its cell, or commit it once the cell is genuinely out of view. */
  syncActiveEditor: () => void;
  /** The grid's current raw cell values (what it would write to the table on its next commit). */
  getData: () => AOA;
  /** True while a cell edit or the formula bar still holds text that has not been committed. */
  isEditing: () => boolean;
  /**
   * Immediately commits any edit still waiting out the debounce below,
   * without tearing anything down. Call before reading the real table
   * this host stands in for from anywhere else (e.g. extractFromTable()
   * for the "open full editor" popup) -- otherwise a change made less
   * than 500ms ago can still be missing from it.
   */
  flush: (commitEditors?: boolean) => void;
}

// The SpreadsheetData a mounted host was built from -- lets
// restoreStaticSpreadsheetsForPrint() (used before printing/copying a
// section, see TocPanel.class.ts) regenerate clean static markup for a
// *cloned* mounted grid, without depending on virtualization's own
// internal bookkeeping (activateLazySpreadsheetViews' own saved-HTML map
// is private to that function, and a clone's jspreadsheet DOM isn't a
// live instance getData() can be called on).
const spreadsheetHostData = new WeakMap<HTMLElement, SpreadsheetData>();

/** Lets another grid implementation (the well-plate view) take part in the print/copy regeneration above. */
export function registerSpreadsheetHostData(host: HTMLElement, data: SpreadsheetData): void {
  spreadsheetHostData.set(host, data);
}

export function buildReadOnlySpreadsheetHost(
  extracted: SpreadsheetData,
  options: SpreadsheetHostOptions = {},
): SpreadsheetHostHandle {
  const editable = options.editable ?? false;
  // A well plate keeps its size: no inserting or deleting rows or columns, by key, menu or button.
  const plateLocked = extracted.kind === 'well-plate';
  const rows = Math.max(1, extracted.rows);
  const cols = Math.max(1, extracted.cols);
  const appearance = normalizeAppearance(extracted.appearance);
  // The values currently rendered in the HTML (formula results included) --
  // not the raw formulas themselves, which parseFormulas:false below would
  // otherwise show verbatim as "=SUM(...)" text instead of its result.
  const displayValues = resizeData(
    extracted.displayData && extracted.displayData.length > 0 ? extracted.displayData : extracted.data,
    rows,
    cols,
  );
  const styles = mergeCellStyles(extracted.cellStyles, appearance, rows, cols);
  const rowHeights = normalizeRowHeights(extracted.rowHeights, rows) ?? {};
  const colWidths = normalizeColWidths(extracted.colWidths, cols) ?? {};
  // jspreadsheet-ce can quietly replace a formula cell's own raw text with
  // its computed result inside its *internal* data model after the edit
  // that typed it commits (parseFormulas:false stops it from evaluating
  // the formula, not from this) -- getData() then returns that computed
  // value back, with the formula itself gone for good. openSpreadsheetModal
  // works around the very same thing with its own rawDataMirror; mirrored
  // here so a formula survives being edited live instead of only through
  // the popup.
  let rawDataMirror = resizeData(extracted.data, rows, cols);
  // Cells typed through the editor box exist only in rawDataMirror until the grid is redrawn (the box
  // deliberately avoids setValue). Row/column inserts and deletes rebuild the mirror from the worksheet,
  // so copy any such values into the worksheet first, or they are lost.
  const flushMirrorIntoWorksheet = (target?: JssInstance | null): void => {
    const liveWorksheet = target ?? getMountedWorksheet(sheetContainer);
    const liveData = liveWorksheet?.getData?.();
    if (!liveWorksheet || !Array.isArray(liveData)) return;
    rawDataMirror.forEach((mirrorRow, rowIndex) => mirrorRow.forEach((value, colIndex) => {
      // a cell past the grid's last column would widen the data without a header, and the next row insert then throws
      if (Array.isArray(liveWorksheet.headers) && colIndex >= liveWorksheet.headers.length) return;
      if (String(liveData[rowIndex]?.[colIndex] ?? '') !== String(value ?? '')) {
        liveWorksheet.setValueFromCoords?.(colIndex, rowIndex, value, true);
      }
    }));
  };
  // Row and column inserts and deletes join the undo history as entries of their own (see beginStructure).
  let pendingStructure: StructureChange | null = null;
  let lastInlineStructure: StructureChange | null = null;
  // Dragging a row or column border and the two auto-fit buttons are history entries too: the sizes before and after.
  const sizesNow = (): { rowHeights: RowHeights; colWidths: ColWidths } => ({
    rowHeights: Object.fromEntries(manuallyResizedRows) as RowHeights,
    colWidths: readRenderedColWidths(sheetContainer) ?? {},
  });
  const pushInlineSizeHistory = (
    before: { rowHeights: RowHeights; colWidths: ColWidths },
    after: { rowHeights: RowHeights; colWidths: ColWidths },
  ): void => {
    if (!hydrationConfirmed || JSON.stringify(before) === JSON.stringify(after)) return;
    const data = rawDataMirror.map(row => row.map(value => String(value ?? '')));
    const styles = structuredClone(getMountedWorksheet(sheetContainer)?.getStyle?.() ?? {});
    pushCellHistoryEntry([{
      col: -1,
      row: -1,
      oldValue: '',
      newValue: '',
      structure: {
        axis: 'row',
        kind: 'insert',
        at: 0,
        count: 0,
        before: data,
        after: data,
        beforeStyles: styles,
        afterStyles: styles,
        beforeHeights: before.rowHeights,
        afterHeights: after.rowHeights,
        beforeWidths: before.colWidths,
        afterWidths: after.colWidths,
      },
    }]);
  };
  const beginInlineStructure = (target: JssInstance, axis: 'row' | 'col', kind: 'insert' | 'delete', arg: unknown): void => {
    flushMirrorIntoWorksheet(target);
    pendingStructure = hydrationConfirmed
      ? beginStructure(target, axis, kind, arg, () => readRenderedColWidths(sheetContainer))
      : null;
  };
  const finishInlineStructure = (target: JssInstance): void => {
    syncMinDimensions(target);
    if (!pendingStructure) return;
    const entry = finishStructure(target, pendingStructure, () => readRenderedColWidths(sheetContainer));
    lastInlineStructure = pendingStructure;
    pendingStructure = null;
    pushCellHistoryEntry(entry);
  };
  // Whether this table's data contains any formula cell at all -- checked
  // once here, then kept (cheaply) up to date below instead of rescanned.
  // renderFormulaResults' own full grid walk is skipped entirely while this
  // stays false, which is the common case for a plain data table: on every
  // single-cell edit that function otherwise visits every cell just to
  // confirm none of them are formulas. Updated whenever a cell is actually
  // written (see updateRawDataMirrorCell) and recomputed after a structural
  // change (see notifyStructuralChange, which replaces rawDataMirror
  // wholesale and so can't be updated incrementally the same way).
  let hasAnyFormulaCell = rawDataMirror.some(
    row => row.some(value => typeof value === 'string' && value.trimStart().startsWith('=')),
  );
  // Which rows applyCellClipHeights (below) is allowed to actually cap a
  // cell's own content at, and to exactly what height -- only ones
  // genuinely drag-resized (or autofit, which is just as deliberate) by a
  // person, tracked as they happen via notifyStructuralChange's own
  // resizedRow/newHeight params. Seeded from rowHeights (the saved data
  // this host mounted with) so a row resized in an *earlier* session
  // survives a remount still capped; a row jspreadsheet renders at its
  // own generic, never-resized default never enters this map and stays
  // fully natural/uncapped, exactly like a plain table cell always has --
  // capping every row indiscriminately (keyed only by "does it currently
  // have some style.height", which jspreadsheet sets even for rows nobody
  // ever touched) is what silently clipped text nobody asked to shrink.
  // applyCellClipHeights also *writes* row.style.height from this map on
  // every call rather than trusting the DOM -- see its own comment for
  // why (jspreadsheet's internal bookkeeping can silently revert a
  // DOM-only height write from outside its own setHeight() API).
  const manuallyResizedRows = toRowHeightsMap(rowHeights);
  // How wide this table renders in view mode / the static HTML fallback
  // (spreadsheetToHTML's own colgroup width sum) -- exposed via a data
  // attribute so the TinyMCE editor overlay can cap its own width at this
  // (in addition to the editor's content column width), rather than
  // whatever width jspreadsheet-ce's live grid happens to render at,
  // which can differ from the saved column widths.
  const computeNaturalTableWidth = (
    forCols: number,
    forColWidths: Record<string, number>,
    rowIndexWidth: number,
  ): number => (extracted.kind === 'notebook' ? 0 : rowIndexWidth)
    + Array.from({ length: forCols }, (_, col) => forColWidths[String(col)] ?? DEFAULT_DATA_COL_WIDTH)
      .reduce((sum, width) => sum + width, 0);

  const naturalTableWidth = computeNaturalTableWidth(cols, colWidths, appearance.rowIndexWidth);
  // The saved widths are only a first guess: the live grid fits columns that were never sized by hand to
  // their text, so its real table is often wider than the frame drawn from the saved numbers (the right
  // part was cut off with no way to reach it). Once the grid is built the frame is set from the widths
  // of its real columns: exactly the table when it fits, the full available width (with a scrollbar)
  // when it does not (max-width:100% in the frame's style does the capping).
  const syncFrameToRealColumns = (): void => {
    if (editable) return;
    const realCols = sheetContainer.querySelectorAll<HTMLElement>('.jss_worksheet > colgroup > col');
    if (realCols.length === 0) return;
    let total = 0;
    realCols.forEach(col => {
      total += Number.parseFloat(col.getAttribute('width') ?? '') || col.getBoundingClientRect().width;
    });
    if (!(total > 0)) return;
    host.dataset.viewModeWidth = String(Math.round(total));
    host.style.setProperty('width', `${Math.round(total)}px`);
    // the frame has a little chrome of its own (padding kept for the scroll bar, the edge): grow it by what the
    // content still overflows by, so a table that fits is not scrolled by a few pixels. Wider than this is a
    // table that does not fit: the frame stays at its cap (max-width:100%) and scrolls.
    const scroller = sheetContainer.querySelector<HTMLElement>('.jss_content');
    if (!scroller) return;
    const spill = scroller.scrollWidth - scroller.clientWidth;
    if (spill > 0 && spill <= 12) {
      host.style.setProperty('width', `${Math.round(total) + spill}px`);
      host.dataset.viewModeWidth = String(Math.round(total) + spill);
    }
  };
  // Listeners put on the page or window by this grid. They are all taken off again when it is destroyed:
  // anonymous ones used to stay behind every time a grid was created and removed, so a long session got
  // slower and slower (every mouse event then ran through hundreds of dead handlers).
  const pageListenerRemovers: Array<() => void> = [];
  const listenOnWindow = <K extends keyof WindowEventMap>(
    type: K,
    handler: (event: WindowEventMap[K]) => void,
    options?: boolean | AddEventListenerOptions,
  ): void => {
    window.addEventListener(type, handler, options);
    pageListenerRemovers.push(() => window.removeEventListener(type, handler, options));
  };
  const listenOnDocument = <K extends keyof DocumentEventMap>(
    type: K,
    handler: (event: DocumentEventMap[K]) => void,
    options?: boolean | AddEventListenerOptions,
  ): void => {
    document.addEventListener(type, handler, options);
    pageListenerRemovers.push(() => document.removeEventListener(type, handler, options));
  };
  const host = document.createElement('div');
  host.className = 'elabftw-spreadsheet-readonly-view';
  host.dataset.viewModeWidth = String(naturalTableWidth);
  spreadsheetHostData.set(host, extracted);
  // Only width/alignment carry over from the saved table style -- border,
  // background and table-layout are meaningless (or actively wrong: an
  // extra outer box on top of jspreadsheet's own cell borders) on this
  // wrapping <div>, unlike on the real <table> spreadsheetToHTML() builds.
  const alignmentStyle = appearance.tableAlignment === 'center'
    ? 'margin-left:auto;margin-right:auto'
    : appearance.tableAlignment === 'right'
      ? 'margin-left:auto;margin-right:0'
      : 'margin-left:0;margin-right:auto';
  // In view mode, appearance.tableWidth is frequently a leftover "fill the
  // editor" percentage (often 100%) rather than the table's own size --
  // trusting it here left the toggle bar and border box spanning the full
  // width of the surrounding text even when the actual grid content is
  // much narrower, i.e. the border box didn't match the table's own size.
  // The editable overlay ignores this entirely (its width/position are
  // driven every animation frame from the real table's own measured rect
  // in SpreadsheetExtension.ts), so this only needs to matter here.
  const widthStyle = editable
    ? (appearance.tableWidth > 0 ? `width:${appearance.tableWidth}%;` : '')
    : `width:${naturalTableWidth}px;`;
  // setProperty() below must come after this: setAttribute('style', ...)
  // replaces the whole attribute, which would otherwise wipe out the two
  // custom properties again.
  host.setAttribute('style', `${widthStyle}${alignmentStyle};max-width:100%`);
  host.style.setProperty('--spreadsheet-row-index-width', `${appearance.rowIndexWidth}px`);
  host.style.setProperty('--spreadsheet-column-index-height', `${appearance.columnIndexHeight}px`);

  // A small collapsible header bar -- lets a large spreadsheet be tucked
  // away without deleting it, matching the "collapse table" affordance the
  // static HTML table doesn't have a good equivalent for.
  // A <div>, not a <button>: it needs to contain the "open full editor"
  // button below, and a <button> cannot contain another interactive
  // <button> (invalid HTML -- browsers silently hoist it back out, breaking
  // the layout and the click target).
  const toggleBar = document.createElement('div');
  toggleBar.className = 'elabftw-spreadsheet-readonly-toggle';
  const toggleIcon = document.createElement('i');
  toggleIcon.setAttribute('aria-hidden', 'true');
  if (!editable) {
    // Collapsing only in view mode: attempts to also shrink the real
    // table's reserved space to match, for the TinyMCE editor overlay
    // case, haven't held up -- disabled there rather than risk the
    // "collapsing looks like the table vanished" bug resurfacing.
    toggleBar.setAttribute('role', 'button');
    toggleBar.setAttribute('tabindex', '0');
    toggleIcon.className = 'fas fa-chevron-down';
    toggleBar.appendChild(toggleIcon);
  }
  // The table's title (its caption). Also what the table of contents lists it
  // under (see toc-tables.ts), so it is a tracked element the title editor
  // below can change in place.
  let captionLabel: HTMLSpanElement | null = null;
  if (extracted.caption) {
    captionLabel = document.createElement('span');
    captionLabel.className = 'elabftw-spreadsheet-title';
    captionLabel.textContent = extracted.caption;
    captionLabel.title = extracted.caption;
    toggleBar.appendChild(captionLabel);
  }
  host.appendChild(toggleBar);

  let undoButton: HTMLButtonElement | null = null;
  let redoButton: HTMLButtonElement | null = null;
  if (editable) {
    undoButton = document.createElement('button');
    undoButton.type = 'button';
    undoButton.className = 'elabftw-spreadsheet-readonly-undo';
    undoButton.title = 'Undo (Ctrl/Cmd+Z)';
    undoButton.setAttribute('aria-label', 'Undo');
    undoButton.innerHTML = '<i class="fas fa-undo" aria-hidden="true"></i>';
    toggleBar.appendChild(undoButton);
    redoButton = document.createElement('button');
    redoButton.type = 'button';
    redoButton.className = 'elabftw-spreadsheet-readonly-redo';
    redoButton.title = 'Redo (Ctrl/Cmd+Shift+Z)';
    redoButton.setAttribute('aria-label', 'Redo');
    redoButton.innerHTML = '<i class="fas fa-redo" aria-hidden="true"></i>';
    toggleBar.appendChild(redoButton);
    // Bodies reference performCellUndo/cellUndoStack etc., declared further
    // down in this same function -- safe, since a click can't actually
    // reach these before the rest of the function (and everything it
    // declares) has finished running.
    undoButton.addEventListener('click', event => {
      event.stopPropagation();
      performCellUndo();
    });
    redoButton.addEventListener('click', event => {
      event.stopPropagation();
      performCellRedo();
    });
  }
  // Auto-fit rows/columns and copy-table: useful in plain view mode too
  // (rowResize/columnResize drag handles are disabled there, via
  // rowResize: editable below -- these buttons are the only way a viewer
  // can widen a cramped column or grow a clipped row without opening the
  // full editor), so built for both editable and read-only hosts. Nothing
  // these buttons do here persists anywhere for a read-only host: there's
  // no options.onChange for the view-page call site, so notifyStructuralChange's
  // own notifyFromMirror() repaints the DOM and returns without ever
  // reaching the save path -- the same reason the collapse toggle above is
  // safe to be view-mode-only state.
  const autofitRowsButton = document.createElement('button');
  autofitRowsButton.type = 'button';
  autofitRowsButton.className = 'elabftw-spreadsheet-readonly-autofit-rows';
  autofitRowsButton.title = 'Auto-fit every row to its content';
  autofitRowsButton.setAttribute('aria-label', 'Auto-fit every row to its content');
  autofitRowsButton.innerHTML = '<i class="fas fa-arrows-alt-v" aria-hidden="true"></i>';
  toggleBar.appendChild(autofitRowsButton);
  const autofitColumnsButton = document.createElement('button');
  autofitColumnsButton.type = 'button';
  autofitColumnsButton.className = 'elabftw-spreadsheet-readonly-autofit-columns';
  autofitColumnsButton.title = 'Auto-fit every column to its content';
  autofitColumnsButton.setAttribute('aria-label', 'Auto-fit every column to its content');
  autofitColumnsButton.innerHTML = '<i class="fas fa-arrows-alt-h" aria-hidden="true"></i>';
  toggleBar.appendChild(autofitColumnsButton);
  // Bodies reference sheetContainer/manuallyResizedRows/notifyStructuralChange,
  // declared further down this same function -- safe for the same reason
  // as undoButton/redoButton just above (a click can't land before the
  // rest of the function has finished running).
  autofitRowsButton.addEventListener('click', event => {
    event.stopPropagation();
    const sizesBefore = sizesNow();
    const targetWorksheet = getMountedWorksheet(sheetContainer);
    const rowEls = Array.from(sheetContainer.querySelectorAll<HTMLElement>('.jss_worksheet > tbody > tr'));
    rowEls.forEach((rowEl, row) => {
      const cells = Array.from(rowEl.querySelectorAll<HTMLElement>(
        ':scope > td[data-x][data-y], :scope > td.jss_row',
      ));
      const naturalHeight = cells.reduce(
        (maximum, cell) => Math.max(maximum, measureNaturalCellHeight(cell)),
        MIN_DATA_ROW_HEIGHT,
      );
      const fittedHeight = Math.max(MIN_DATA_ROW_HEIGHT, Math.min(MAX_DATA_ROW_HEIGHT, Math.ceil(naturalHeight)));
      // DOM-only, like applySpreadsheetRowHeights -- a bulk fit-all is one
      // action, not one undo-history entry and one onresizerow dispatch
      // per row.
      rowEl.style.height = `${fittedHeight}px`;
      manuallyResizedRows.set(row, fittedHeight);
    });
    applyCellClipHeights(sheetContainer, manuallyResizedRows);
    notifyStructuralChange(targetWorksheet);
    pushInlineSizeHistory(sizesBefore, sizesNow());
  });
  autofitColumnsButton.addEventListener('click', event => {
    event.stopPropagation();
    const sizesBefore = sizesNow();
    const targetWorksheet = getMountedWorksheet(sheetContainer);
    const headerCells = Array.from(sheetContainer.querySelectorAll<HTMLElement>('.jss_worksheet > thead [data-x]'));
    const colCount = headerCells.reduce(
      (max, cell) => Math.max(max, Number.parseInt(cell.dataset.x ?? '-1', 10) + 1),
      0,
    );
    const colWidthsUpdate: ColWidths = {};
    for (let col = 0; col < colCount; col++) {
      const cells = Array.from(sheetContainer.querySelectorAll<HTMLElement>(
        `.jss_worksheet > thead [data-x="${col}"], .jss_worksheet > tbody td[data-x="${col}"][data-y]`,
      ));
      const naturalWidth = cells.reduce(
        (maximum, cell) => Math.max(maximum, measureNaturalCellWidth(cell)),
        MIN_DATA_COL_WIDTH,
      );
      colWidthsUpdate[String(col)] = Math.max(MIN_DATA_COL_WIDTH, Math.min(MAX_DATA_COL_WIDTH, naturalWidth));
    }
    applySpreadsheetColWidths(sheetContainer, targetWorksheet, colWidthsUpdate);
    notifyStructuralChange(targetWorksheet);
    pushInlineSizeHistory(sizesBefore, sizesNow());
  });
  const copyTableButton = document.createElement('button');
  copyTableButton.type = 'button';
  copyTableButton.className = 'elabftw-spreadsheet-readonly-copy-table';
  copyTableButton.title = 'Copy the whole table';
  copyTableButton.setAttribute('aria-label', 'Copy the whole table');
  copyTableButton.innerHTML = '<i class="fas fa-copy" aria-hidden="true"></i>';
  toggleBar.appendChild(copyTableButton);
  // A dedicated button rather than relying on select-all (Cmd/Ctrl+A)
  // plus Cmd/Ctrl+C -- reported as not actually copying the table's
  // content. Builds the same plain tab/newline-delimited text the
  // capture-phase 'copy' listener above writes for a selection, but for
  // every row/column unconditionally, and writes it directly via the
  // Clipboard API (a button click is its own user gesture, so this
  // doesn't need a synthetic 'copy' event at all).
  copyTableButton.addEventListener('click', event => {
    event.stopPropagation();
    const rowEls = Array.from(sheetContainer.querySelectorAll<HTMLElement>('.jss_worksheet > tbody > tr'));
    const htmlRows: string[] = [];
    const textRows = rowEls.map(rowEl => {
      const cells = Array.from(rowEl.querySelectorAll<HTMLElement>(':scope > td[data-x][data-y]'));
      // The cells' own inline styles carry the formatting (bold, colours, alignment, borders): copy them along
      // as HTML, like a selection copied from the full editor, so pasting elsewhere keeps the look.
      const htmlCells = cells.map(cell => {
        const style = sanitizeStyle(cell.getAttribute('style') ?? undefined, PRESERVED_STYLE_PROPERTIES);
        return `<td${style ? ` style="${escapeHTMLAttribute(style)}"` : ''}>${escapeHTML((cell.textContent ?? '').trim())}</td>`;
      });
      const rowHeight = Number.parseFloat(rowEl.style.height);
      htmlRows.push(`<tr${Number.isFinite(rowHeight) ? ` style="height:${rowHeight}px"` : ''}>${htmlCells.join('')}</tr>`);
      return cells.map(cell => {
        const text = (cell.textContent ?? '').trim();
        return /[\t\r\n"]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
      }).join('\t');
    });
    const plain = textRows.join('\n');
    const html = `${GRID_COPY_TABLE_OPEN}${htmlRows.join('')}</tbody></table>`;
    const writePlain = (): void => { navigator.clipboard?.writeText(plain)?.catch(() => {}); };
    if (typeof ClipboardItem === 'undefined' || !navigator.clipboard?.write) {
      writePlain();
      return;
    }
    navigator.clipboard.write([new ClipboardItem({
      'text/html': new Blob([html], { type: 'text/html' }),
      'text/plain': new Blob([plain], { type: 'text/plain' }),
    })]).catch(writePlain);
  });

  if (editable) {
    const editTitleButton = document.createElement('button');
    editTitleButton.type = 'button';
    editTitleButton.className = 'elabftw-spreadsheet-readonly-edit-title';
    editTitleButton.title = 'Edit table title';
    editTitleButton.setAttribute('aria-label', 'Edit table title');
    editTitleButton.innerHTML = '<i class="fas fa-heading" aria-hidden="true"></i>';
    toggleBar.appendChild(editTitleButton);
    editTitleButton.addEventListener('click', event => {
      event.stopPropagation();
      if (toggleBar.querySelector('.elabftw-spreadsheet-title-input')) return;
      const input = document.createElement('input');
      input.type = 'text';
      input.className = 'elabftw-spreadsheet-title-input';
      input.value = extracted.caption ?? '';
      input.placeholder = 'Table title';
      input.maxLength = 120;
      input.setAttribute('aria-label', 'Table title');
      if (captionLabel) {
        captionLabel.hidden = true;
        captionLabel.after(input);
      } else {
        toggleBar.insertBefore(input, toggleBar.firstChild);
      }
      let finished = false;
      const finish = (commit: boolean): void => {
        if (finished) return;
        finished = true;
        const title = input.value.replace(/\s+/g, ' ').trim();
        input.remove();
        if (commit && title !== (extracted.caption ?? '')) {
          extracted.caption = title;
          if (title) {
            if (!captionLabel) {
              captionLabel = document.createElement('span');
              captionLabel.className = 'elabftw-spreadsheet-title';
              toggleBar.insertBefore(captionLabel, toggleBar.firstChild);
            }
            captionLabel.textContent = title;
            captionLabel.title = title;
            captionLabel.hidden = false;
          } else if (captionLabel) {
            captionLabel.remove();
            captionLabel = null;
          }
          // Saved like any other edit: extracted is what notifyFromMirror
          // builds the committed data from, so the title rides along.
          notifyFromMirror();
        } else if (captionLabel) {
          captionLabel.hidden = false;
        }
      };
      // Keep typing in the title box away from the grid's and the page's
      // own key handling.
      ['keydown', 'keyup', 'keypress'].forEach(type => input.addEventListener(type, keyEvent => {
        keyEvent.stopPropagation();
        if (type === 'keydown') {
          const key = (keyEvent as KeyboardEvent).key;
          if (key === 'Enter') {
            keyEvent.preventDefault();
            finish(true);
          } else if (key === 'Escape') {
            keyEvent.preventDefault();
            finish(false);
          }
        }
      }));
      input.addEventListener('blur', () => finish(true));
      input.addEventListener('mousedown', mouseEvent => mouseEvent.stopPropagation());
      input.focus();
      input.select();
    });
  }

  if (options.onShowPlate) {
    toggleBar.appendChild(createPlateViewSwitch('sheet', options.onShowPlate, () => undefined));
  }
  if (options.onOpenFullEditor) {
    const openFullEditorButton = document.createElement('button');
    openFullEditorButton.type = 'button';
    openFullEditorButton.className = 'elabftw-spreadsheet-readonly-open-editor';
    openFullEditorButton.title = 'Open full editor (formulas, rows/columns, appearance)';
    openFullEditorButton.setAttribute('aria-label', 'Open full editor');
    const openFullEditorIcon = document.createElement('i');
    openFullEditorIcon.className = 'fas fa-up-right-and-down-left-from-center';
    openFullEditorIcon.setAttribute('aria-hidden', 'true');
    openFullEditorButton.appendChild(openFullEditorIcon);
    openFullEditorButton.addEventListener('click', event => {
      event.stopPropagation();
      options.onOpenFullEditor?.();
    });
    toggleBar.appendChild(openFullEditorButton);
  }

  if (options.onDelete) {
    const deleteButton = document.createElement('button');
    deleteButton.type = 'button';
    deleteButton.className = 'elabftw-spreadsheet-readonly-delete';
    deleteButton.title = 'Delete this spreadsheet';
    deleteButton.setAttribute('aria-label', 'Delete this spreadsheet');
    const deleteIcon = document.createElement('i');
    deleteIcon.className = 'fas fa-trash';
    deleteIcon.setAttribute('aria-hidden', 'true');
    deleteButton.appendChild(deleteIcon);
    deleteButton.addEventListener('click', event => {
      event.stopPropagation();
      if (window.confirm('Delete this spreadsheet? This cannot be undone.')) {
        options.onDelete?.();
      }
    });
    toggleBar.appendChild(deleteButton);
  }

  // A small formula bar, mirroring the popup's own (a separate input, not
  // jspreadsheet-ce's in-cell editor -- there's no documented way to
  // safely intercept clicks against that instead) -- select a cell to see
  // its value/formula here, then click other cells while this input has
  // focus to insert their reference at the cursor, same as the popup.
  let formulaInputEl: HTMLInputElement | null = null;
  let formulaEditingCell: { col: number; row: number } | null = null;
  let formulaInputDirty = false;
  let formulaInputOriginalValue: string | null = null;
  let composingFormula = false;
  // jspreadsheet-ce's own document-level mousedown handler calls
  // resetSelection() on the worksheet whenever a click lands outside it
  // (see mouseDownControls in its source) -- clicking any formatting
  // toolbar button is exactly such a click, so by the time that button's
  // own handler ran, getSelection() already came back empty. Tracked
  // independently here via onselection below (already wired, for the
  // formula bar) instead of queried on demand.
  let lastKnownSelection: CellRange | null = null;
  // Tracks where in the input the most recently click/drag-inserted
  // reference sits, so a further click can replace it in place instead of
  // piling another reference on top -- both because a single drag fires
  // onselection once per cell it passes over (A1, then A1:A2, then
  // A1:A3, ...), and because clicking a *different* cell right after,
  // with nothing typed in between, means "no, I meant this cell" (as in
  // Excel/Sheets) rather than "also this cell too".
  let activeReferenceRange: { start: number; end: number } | null = null;
  // Sticky until the user actually types a character: a click/drag right
  // after a click/drag keeps replacing the same span above. Only genuine
  // typing (the 'input' listener below) breaks that chain, so the next
  // click after typing "," or "+" starts a fresh reference instead of
  // overwriting what was just typed.
  let awaitingReferenceReplacement = false;
  if (editable) {
    const formulaBarEl = document.createElement('div');
    formulaBarEl.className = 'elabftw-spreadsheet-formula-bar';
    const formulaLabel = document.createElement('span');
    formulaLabel.className = 'elabftw-spreadsheet-formula-bar-label';
    formulaLabel.textContent = 'fx';
    formulaLabel.setAttribute('aria-hidden', 'true');
    formulaInputEl = document.createElement('input');
    formulaInputEl.type = 'text';
    formulaInputEl.className = 'elabftw-spreadsheet-formula-bar-input';
    formulaInputEl.disabled = true;
    formulaInputEl.spellcheck = false;
    formulaInputEl.placeholder = 'Select a cell to edit';
    formulaInputEl.setAttribute('aria-label', 'Selected cell value or formula');
    formulaBarEl.append(formulaLabel, formulaInputEl);
    host.appendChild(formulaBarEl);

    // Cell formatting toolbar, mirroring the popup's own cellFormatBar
    // (fill/text color, font family/size, bold/italic/underline, align,
    // clear formatting) -- reusing its exact style-mutation helpers
    // (updateQuickStyleProperty/updateQuickFontStyle, module-level) and
    // UI-control builders (createIconControl/createStepperControl,
    // likewise module-level), but applied live via jspreadsheet-ce's own
    // getSelection()/getStyle()/setStyle() instead of the popup's
    // mountSpreadsheet() full remount -- this host has no equivalent to
    // remount into, and doesn't need one: setStyle() alone already
    // repaints the affected cells.
    const applySelectedCellStyle = (
      updateStyle: (style: string | undefined) => string | undefined,
      updateNeighborEdge?: (style: string | undefined, side: 'right' | 'bottom') => string | undefined,
    ): void => {
      // text still being typed must reach the cell before the format is applied
      commitRescueInput();
      commitFormulaInput();
      if (!lastKnownSelection) return;
      const [c1, r1, c2, r2] = lastKnownSelection;
      const startCol = Math.min(c1, c2);
      const startRow = Math.min(r1, r2);
      const endCol = Math.max(c1, c2);
      const endRow = Math.max(r1, r2);
      // Deliberately NOT worksheet.setStyle(): its object form re-applies
      // every property in the combined style string one at a time
      // internally, and its per-property setter toggles a property OFF
      // instead of setting it when the new value equals what's already on
      // the cell -- a second, unrelated property change (e.g. italic)
      // that happens to re-send an unchanged one from the first click
      // (e.g. bold, still "font-weight:bold") silently cleared that
      // first one right back off. Only the most recently *changed*
      // property ever stuck. Written straight to each cell's own style
      // attribute instead, bypassing that toggle entirely -- the same
      // "DOM-only" workaround applySpreadsheetColWidths() already uses
      // for an analogous jspreadsheet-ce quirk with setWidth().
      // the styles before, to record one undo step for the whole format change (cells and border neighbours)
      const stylesBefore = new Map<string, string>();
      const remember = (col: number, row: number): void => {
        const key = `${col},${row}`;
        if (stylesBefore.has(key)) return;
        const cell = sheetContainer.querySelector<HTMLElement>(`td[data-x="${col}"][data-y="${row}"]`);
        if (cell) stylesBefore.set(key, cell.getAttribute('style') ?? '');
      };
      for (let row = startRow; row <= endRow; row++) {
        for (let col = startCol; col <= endCol; col++) remember(col, row);
      }
      for (let row = startRow; row <= endRow; row++) remember(startCol - 1, row);
      for (let col = startCol; col <= endCol; col++) remember(col, startRow - 1);
      for (let row = startRow; row <= endRow; row++) {
        for (let col = startCol; col <= endCol; col++) {
          const cell = sheetContainer.querySelector<HTMLElement>(
            `td[data-x="${col}"][data-y="${row}"]`,
          );
          if (!cell) continue;
          const style = updateStyle(cell.getAttribute('style') ?? undefined);
          if (style) {
            cell.setAttribute('style', style);
          } else {
            cell.removeAttribute('style');
          }
        }
      }
      // Collapsed borders: the neighbour left of / above the selection wins a tie on the shared edge, so it
      // gets the same border value on its touching side (see the popup's updateSelectedCells).
      if (updateNeighborEdge) {
        const touch = (col: number, row: number, side: 'right' | 'bottom'): void => {
          if (col < 0 || row < 0) return;
          const cell = sheetContainer.querySelector<HTMLElement>(`td[data-x="${col}"][data-y="${row}"]`);
          if (!cell) return;
          const style = updateNeighborEdge(cell.getAttribute('style') ?? undefined, side);
          if (style) cell.setAttribute('style', style);
          else cell.removeAttribute('style');
        };
        for (let row = startRow; row <= endRow; row++) touch(startCol - 1, row, 'right');
        for (let col = startCol; col <= endCol; col++) touch(col, startRow - 1, 'bottom');
      }
      const styleChanges: CellHistoryEntry = [];
      stylesBefore.forEach((before, key) => {
        const [col, row] = key.split(',').map(Number);
        const cell = sheetContainer.querySelector<HTMLElement>(`td[data-x="${col}"][data-y="${row}"]`);
        const after = cell?.getAttribute('style') ?? '';
        if (after !== before) styleChanges.push({ col, row, oldValue: '', newValue: '', style: true, oldStyle: before, newStyle: after });
      });
      pushCellHistoryEntry(styleChanges);
      notifyFromMirror();
    };
    const applySelectedStyleProperty = (property: string, value: string): void => {
      const borderAspect = /^border-(color|style|width)$/.exec(property)?.[1];
      applySelectedCellStyle(
        style => updateQuickStyleProperty(style, property, value),
        borderAspect
          ? (style, side) => updateQuickStyleProperty(style, `border-${side}-${borderAspect}`, value)
          : undefined,
      );
    };

    const formatBarEl = document.createElement('div');
    formatBarEl.className = 'elabftw-spreadsheet-format-bar';
    // jspreadsheet clears its selection on any mousedown that reaches the document outside the grid, which
    // blanked the highlighted cells as soon as a formatting control was pressed. The bar is not "outside" in
    // any sense that matters, so the press stops here (it still gets its normal focus and click behaviour).
    formatBarEl.addEventListener('mousedown', event => event.stopPropagation());

    const fillColorInput = createInput('color', '#ffffff', 'Selected cell background color');
    const noFillButton = document.createElement('button');
    noFillButton.type = 'button';
    noFillButton.className = 'elabftw-spreadsheet-format-bar-icon-btn';
    noFillButton.innerHTML = '<i class="fas fa-fill-drip"></i><span class="elabftw-spreadsheet-format-bar-none">∅</span>';
    noFillButton.title = 'Remove fill color';
    noFillButton.setAttribute('aria-label', 'Remove fill color');
    fillColorInput.addEventListener('input', () => applySelectedStyleProperty('background-color', fillColorInput.value));
    noFillButton.addEventListener('click', () => applySelectedStyleProperty('background-color', ''));

    const fontFamilySelect = document.createElement('select');
    fontFamilySelect.className = 'form-control form-control-sm elabftw-spreadsheet-format-bar-select';
    fontFamilySelect.setAttribute('aria-label', 'Selected cell font family');
    fontFamilySelect.innerHTML = `
      <option value="">Default font</option>
      <option value="Arial, sans-serif">Arial</option>
      <option value="Verdana, sans-serif">Verdana</option>
      <option value="Georgia, serif">Georgia</option>
      <option value="'Times New Roman', serif">Times New Roman</option>
      <option value="'Courier New', monospace">Courier New</option>
    `;
    fontFamilySelect.addEventListener('change', () => applySelectedStyleProperty('font-family', fontFamilySelect.value));

    const fontSizeInput = createInput('number', '12', 'Selected cell font size in points');
    fontSizeInput.min = '6';
    fontSizeInput.max = '72';
    const applyFontSize = (): void => {
      const size = Number.parseInt(fontSizeInput.value, 10);
      if (Number.isFinite(size) && size > 0) applySelectedStyleProperty('font-size', `${size}pt`);
    };
    fontSizeInput.addEventListener('change', applyFontSize);

    // Bold/italic/underline toggle off whatever the FIRST selected cell's
    // own current style already has, matching how a word processor's own
    // toolbar toggles read/write the active selection instead of tracking
    // a separate on/off state of their own.
    const currentStyleOfFirstSelectedCell = (): string | undefined => {
      if (!lastKnownSelection) return undefined;
      const [c1, r1, c2, r2] = lastKnownSelection;
      const cellName = `${colLabel(Math.min(c1, c2))}${Math.min(r1, r2) + 1}`;
      return (getMountedWorksheet(sheetContainer)?.getStyle?.() as CellStyles | undefined)?.[cellName];
    };
    const makeFontToggleButton = (
      icon: string,
      label: string,
      property: 'font-weight' | 'font-style' | 'text-decoration',
      activeValue: string,
    ): HTMLButtonElement => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'elabftw-spreadsheet-format-bar-icon-btn';
      button.innerHTML = icon;
      button.title = label;
      button.setAttribute('aria-label', label);
      button.addEventListener('click', () => {
        const current = currentStyleOfFirstSelectedCell();
        const probe = document.createElement('span');
        if (current) probe.setAttribute('style', current);
        const isActive = probe.style.getPropertyValue(property) === activeValue;
        applySelectedStyleProperty(property, isActive ? '' : activeValue);
      });
      return button;
    };
    const boldButton = makeFontToggleButton('<b>B</b>', 'Bold', 'font-weight', 'bold');
    const italicButton = makeFontToggleButton('<i>I</i>', 'Italic', 'font-style', 'italic');
    const underlineButton = makeFontToggleButton('<u>U</u>', 'Underline', 'text-decoration', 'underline');

    const textColorInput = createInput('color', '#212529', 'Selected cell text color');
    const noTextColorButton = document.createElement('button');
    noTextColorButton.type = 'button';
    noTextColorButton.className = 'elabftw-spreadsheet-format-bar-icon-btn';
    noTextColorButton.innerHTML = '<span class="elabftw-spreadsheet-format-bar-text-a">A</span><span class="elabftw-spreadsheet-format-bar-none">∅</span>';
    noTextColorButton.title = 'Remove text color';
    noTextColorButton.setAttribute('aria-label', 'Remove text color');
    textColorInput.addEventListener('input', () => applySelectedStyleProperty('color', textColorInput.value));
    noTextColorButton.addEventListener('click', () => applySelectedStyleProperty('color', ''));

    const makeAlignButton = (icon: string, label: string, value: string, property = 'text-align'): HTMLButtonElement => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'elabftw-spreadsheet-format-bar-icon-btn';
      button.innerHTML = icon;
      button.title = label;
      button.setAttribute('aria-label', label);
      button.addEventListener('click', () => applySelectedStyleProperty(property, value));
      return button;
    };

    const clearFormatButton = document.createElement('button');
    clearFormatButton.type = 'button';
    clearFormatButton.className = 'elabftw-spreadsheet-format-bar-icon-btn';
    clearFormatButton.innerHTML = '<i class="fas fa-eraser" aria-hidden="true"></i>';
    clearFormatButton.title = 'Clear all formatting from selected cells';
    clearFormatButton.setAttribute('aria-label', 'Clear all formatting from selected cells');
    clearFormatButton.addEventListener('click', () => applySelectedCellStyle(() => undefined));

    const openFullEditorFromFormatBar = document.createElement('button');
    openFullEditorFromFormatBar.type = 'button';
    openFullEditorFromFormatBar.className = 'elabftw-spreadsheet-format-bar-icon-btn';
    openFullEditorFromFormatBar.innerHTML = '<i class="fas fa-up-right-and-down-left-from-center" aria-hidden="true"></i>';
    openFullEditorFromFormatBar.title = 'Open full editor';
    openFullEditorFromFormatBar.setAttribute('aria-label', 'Open full editor');
    openFullEditorFromFormatBar.addEventListener('click', () => options.onOpenFullEditor?.());

    formatBarEl.append(
      createIconControl('<i class="fas fa-fill-drip"></i>', 'Fill color', fillColorInput),
      noFillButton,
      fontFamilySelect,
      createStepperControl(fontSizeInput, 'font size'),
      boldButton,
      italicButton,
      underlineButton,
      createIconControl('<span class="elabftw-spreadsheet-format-bar-text-a">A</span>', 'Text color', textColorInput),
      noTextColorButton,
      makeAlignButton('<i class="fas fa-align-left" aria-hidden="true"></i>', 'Align left', 'left'),
      makeAlignButton('<i class="fas fa-align-center" aria-hidden="true"></i>', 'Align center', 'center'),
      makeAlignButton('<i class="fas fa-align-right" aria-hidden="true"></i>', 'Align right', 'right'),
      makeAlignButton('<i class="fas fa-align-justify" aria-hidden="true"></i>', 'Justify', 'justify'),
      makeAlignButton('<i class="fas fa-arrows-up-to-line" aria-hidden="true"></i>', 'Align top', 'top', 'vertical-align'),
      makeAlignButton('<i class="fas fa-grip-lines" aria-hidden="true"></i>', 'Align middle', 'middle', 'vertical-align'),
      makeAlignButton('<i class="fas fa-arrows-down-to-line" aria-hidden="true"></i>', 'Align bottom', 'bottom', 'vertical-align'),
      clearFormatButton,
      openFullEditorFromFormatBar,
    );
    // Above the formula bar, not below it: formatBarEl was originally
    // built after formulaBarEl and just appended after it too, but the
    // formatting toolbar reads better as the first "actions" row, with
    // the formula bar (the one text input in this whole header) right
    // above the grid it edits into.
    host.insertBefore(formatBarEl, formulaBarEl);

    // One arrow collapses both chrome rows (formatting toolbar + formula
    // bar) at once, leaving the grid itself untouched -- distinct from the
    // view-mode toggleBar chevron above, which collapses the whole table
    // (grid included) and is deliberately disabled in editable mode (see
    // its own comment). Starts collapsed: most edits are a quick cell
    // tweak that never touches either bar, so showing them by default
    // spent header space most spreadsheets never needed.
    const optionsToggle = document.createElement('button');
    optionsToggle.type = 'button';
    optionsToggle.className = 'elabftw-spreadsheet-options-toggle';
    const optionsToggleIcon = document.createElement('i');
    optionsToggleIcon.setAttribute('aria-hidden', 'true');
    optionsToggle.appendChild(optionsToggleIcon);
    let optionsCollapsed = !options.optionsOpen;
    const applyOptionsCollapsed = (): void => {
      formatBarEl.hidden = optionsCollapsed;
      formulaBarEl.hidden = optionsCollapsed;
      optionsToggleIcon.className = optionsCollapsed ? 'fas fa-chevron-right fa-fw' : 'fas fa-chevron-down fa-fw';
      const label = optionsCollapsed ? 'Show formula and formatting bars' : 'Hide formula and formatting bars';
      optionsToggle.title = label;
      optionsToggle.setAttribute('aria-label', label);
    };
    applyOptionsCollapsed();
    optionsToggle.addEventListener('click', event => {
      event.stopPropagation();
      optionsCollapsed = !optionsCollapsed;
      applyOptionsCollapsed();
      options.onOptionsToggle?.(!optionsCollapsed);
    });
    toggleBar.insertBefore(optionsToggle, toggleBar.firstChild);

    // Does NOT reset activeReferenceRange/awaitingReferenceReplacement --
    // reclaimFocusHandler below re-focuses this input every time
    // jspreadsheet steals it back (which it does on every single cell
    // click), and that refocus fires this same genuine 'focus' event.
    // Resetting the replacement-tracking state here undid it right after
    // every click, so only ever the "insert fresh" path ran and every
    // click appended a reference next to the last one instead of
    // replacing it. The correct place to reset is where a cell is newly
    // selected to browse/edit from scratch (see the "plain new selection"
    // branch below), not merely whenever this input receives focus.
    formulaInputEl.addEventListener('focus', () => {
      composingFormula = true;
    });
    formulaInputEl.addEventListener('blur', () => {
      composingFormula = false;
      commitFormulaInput();
    });
    // A genuine keystroke -- as opposed to the programmatic value changes
    // onselection makes below -- means the user has moved on from the
    // reference a click/drag just inserted (e.g. typed "," or "+" to add
    // another one), so the next click should insert fresh rather than
    // keep overwriting it. Setting .value in JS does not fire 'input'.
    formulaInputEl.addEventListener('input', () => {
      awaitingReferenceReplacement = false;
      formulaInputDirty = true;
      // Keep the selected cell in step with the formula bar while typing,
      // rather than waiting for Enter/blur. This also updates the raw-data
      // mirror immediately, so an overlay teardown cannot lose the latest
      // character even if jspreadsheet has not emitted onchange yet.
      if (!formulaEditingCell || !formulaInputEl) return;
      const { col, row } = formulaEditingCell;
      const value = formulaInputEl.value;
      updateRawDataMirrorCell(col, row, value, false);
      previewSpreadsheetCell(sheetContainer, rawDataMirror, col, row, value);
      // Persist the mirror continuously, but do not run the staggered
      // formula repaints on every partial keystroke. The final setValue on
      // blur/Enter triggers the normal repaint once editing is complete.
      notifyFromMirror(false);
    });
    formulaInputEl.addEventListener('keydown', event => {
      // jspreadsheet-ce listens for keydown on `document` itself (not the
      // grid container) to drive its own keyboard shortcuts and type-to-
      // edit-the-selected-cell behavior -- it still sees every keystroke
      // typed in this input as it bubbles up, selected-cell state and all,
      // and jumps in ahead of (i.e. instead of) this input's own default
      // typing behavior: a closing ")" while composing a formula was
      // landing in the grid's selected cell rather than in this input.
      // Stopping it from ever reaching document leaves the browser's
      // normal text-input behavior as the only thing handling the key.
      event.stopPropagation();
      if (event.key !== 'Enter') return;
      event.preventDefault();
      formulaInputEl?.blur();
    });
  }

  // Commits the formula bar's current value into whichever cell was
  // selected when it was last enabled -- called on Enter/blur.
  function commitFormulaInput(): void {
    if (!formulaEditingCell || !formulaInputEl || !formulaInputDirty) return;
    const targetWorksheet = getMountedWorksheet(sheetContainer);
    const cellName = `${colLabel(formulaEditingCell.col)}${formulaEditingCell.row + 1}`;
    const { col, row } = formulaEditingCell;
    const newValue = formulaInputEl.value;
    const oldValue = formulaInputOriginalValue ?? newValue;
    if (oldValue !== newValue) pushCellHistoryEntry([{ col, row, oldValue, newValue }]);
    formulaInputOriginalValue = newValue;
    targetWorksheet?.setValue?.(cellName, formulaInputEl.value);
    formulaInputDirty = false;
  }

  const sheetContainer = document.createElement('div');
  sheetContainer.className = 'elabftw-spreadsheet-readonly-grid';
  if (editable) installRowResizeGuide(sheetContainer);
  host.appendChild(sheetContainer);
  if (!editable) pageListenerRemovers.push(installViewScrollbar(sheetContainer));
  if (editable && !plateLocked) {
    // Under the grid: how many rows, and a button to add them at the bottom.
    const addRowsBar = document.createElement('div');
    addRowsBar.className = 'elabftw-spreadsheet-add-rows';
    const addRowsCount = document.createElement('input');
    addRowsCount.type = 'number';
    addRowsCount.min = '1';
    addRowsCount.max = String(MAX_DIMENSION);
    addRowsCount.value = '1';
    addRowsCount.className = 'form-control form-control-sm';
    addRowsCount.setAttribute('aria-label', 'Number of rows to add');
    const addRowsButton = document.createElement('button');
    addRowsButton.type = 'button';
    addRowsButton.className = 'btn btn-sm btn-outline-secondary';
    addRowsButton.textContent = 'Add rows';
    addRowsButton.title = 'Add this many rows at the bottom';
    addRowsButton.addEventListener('click', () => {
      const mounted = getMountedWorksheet(sheetContainer);
      const current = rawDataMirror.length;
      const room = MAX_DIMENSION - current;
      if (!mounted || room <= 0) {
        addRowsButton.title = `A spreadsheet can have at most ${MAX_DIMENSION} rows`;
        return;
      }
      const wanted = Math.round(Number(addRowsCount.value) || 1);
      const count = Math.min(room, Math.max(1, wanted));
      addRowsCount.value = String(count);
      flushMirrorIntoWorksheet(mounted);
      mounted.insertRow?.(count, current - 1, 0);
    });
    // typing in the box must not reach the grid or the page behind
    ['keydown', 'keyup', 'keypress'].forEach(type => addRowsCount.addEventListener(type, keyEvent => {
      keyEvent.stopPropagation();
      if (type === 'keydown' && (keyEvent as KeyboardEvent).key === 'Enter') {
        keyEvent.preventDefault();
        addRowsButton.click();
      }
    }));
    addRowsCount.addEventListener('mousedown', mouseEvent => mouseEvent.stopPropagation());
    addRowsBar.append(addRowsCount, addRowsButton);
    host.appendChild(addRowsBar);
  }
  // jspreadsheet's own copy-to-clipboard reads each selected cell's
  // innerHTML -- which, for a row applyCellClipHeights has capped, is no
  // longer the cell's plain text but a <div class="jss-cell-clip"> tag
  // wrapping it (see applyCellClipHeights' own comment for why that
  // wrapper exists at all). Copying then pasted that wrapper's raw,
  // HTML-escaped markup as literal text instead of the cell's actual
  // content. Cell selection here is jspreadsheet's own internal
  // start/end-coordinate state (getSelection()), not a real browser
  // Selection/Range -- window.getSelection().toString() is empty for it,
  // so the range has to be read cell-by-cell here instead. Capture
  // phase, ahead of jspreadsheet's own copy handling.
  //
  // Unconditional, not just for the editable inline overlay: a read-only
  // view-page grid (editable: false) still allows selecting and copying
  // cells, and without its own listener here it fell through to the exact
  // same jspreadsheet default this was originally fixed for -- pasting the
  // jss-cell-clip wrapper markup as literal text instead of the cells'
  // actual values.
  const onInlineCopy = (event: ClipboardEvent): void => {
    if (!event.clipboardData) return;
    const range = getMountedWorksheet(sheetContainer)?.getSelection?.();
    if (!Array.isArray(range) || range.length < 4 || !range.slice(0, 4).every(value => Number.isInteger(value))) {
      return;
    }
    const [selStartCol, selStartRow, selEndCol, selEndRow] = range as CellRange;
    const startCol = Math.min(selStartCol, selEndCol);
    const endCol = Math.max(selStartCol, selEndCol);
    const startRow = Math.min(selStartRow, selEndRow);
    const endRow = Math.max(selStartRow, selEndRow);
    const textRows: string[] = [];
    const htmlRows: string[] = [];
    const shownCells: string[][] = [];
    const rawCells: string[][] = [];
    const styleCells: string[][] = [];
    for (let row = startRow; row <= endRow; row++) {
      const textCells: string[] = [];
      const htmlCells: string[] = [];
      shownCells.push([]);
      rawCells.push([]);
      styleCells.push([]);
      for (let col = startCol; col <= endCol; col++) {
        const cell = sheetContainer.querySelector<HTMLElement>(
          `.jss_worksheet > tbody td[data-x="${col}"][data-y="${row}"]`,
        );
        const text = (cell?.textContent ?? '').trim();
        shownCells[shownCells.length - 1].push(text);
        rawCells[rawCells.length - 1].push(String(rawDataMirror[row]?.[col] ?? text));
        textCells.push(/[\t\r\n"]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text);
        const style = sanitizeStyle(cell?.getAttribute('style') ?? undefined, PRESERVED_STYLE_PROPERTIES);
        styleCells[styleCells.length - 1].push(style ?? '');
        htmlCells.push(`<td${style ? ` style="${escapeHTMLAttribute(style)}"` : ''}>${escapeHTML(text)}</td>`);
      }
      textRows.push(textCells.join('\t'));
      htmlRows.push(`<tr>${htmlCells.join('')}</tr>`);
    }
    rememberGridCopy(startCol, startRow, shownCells, rawCells, styleCells);
    event.preventDefault();
    event.stopImmediatePropagation();
    event.clipboardData.setData('text/plain', textRows.join('\n'));
    // With the cells' formatting, like a selection copied from the full editor.
    event.clipboardData.setData('text/html', `${GRID_COPY_TABLE_OPEN}${htmlRows.join('')}</tbody></table>`);
    if (cutCopy) cutCopy.done = true;
  };
  sheetContainer.addEventListener('copy', onInlineCopy, true);
  // A cut that arrives as its own event (the browser's Edit menu, or a cut with the grid focused): same as Ctrl/Cmd+X
  if (editable) {
    sheetContainer.addEventListener('cut', event => {
      const live = getMountedWorksheet(sheetContainer)?.getSelection?.();
      const range = Array.isArray(live) && live.length >= 4 && live.slice(0, 4).every(Number.isInteger)
        ? live.slice(0, 4) as CellRange
        : lastKnownSelection;
      if (!range || (rescueInputEl && !rescueInputEl.hidden)) return;
      const target = event.target;
      if ((target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement)
        && !target.classList.contains('jss_textarea')) return;
      cutCopy = { done: false };
      onInlineCopy(event);
      const done = cutCopy.done;
      cutCopy = null;
      if (done) clearSelectedCells(range);
    }, true);
  }
  // Mirrors openSpreadsheetModal's own fillDragSource -- see its comment.
  let fillDragSource: { col: number; row: number } | null = null;
  let fillUndoBefore: string[][] | null = null;
  let onCellDoubleClick: ((event: MouseEvent) => void) | null = null;
  if (editable) {
    sheetContainer.addEventListener('mousedown', event => {
      fillDragSource = null;
      if (!(event.target instanceof Element) || !event.target.closest('.jss_corner')) return;
      // The library fills from its own copy of the cells, which does not hold what was typed in the cell editor box
      // (see rawDataMirror): commit what is being typed and bring the grid up to date first, or the drag copies the old
      // (empty) value. The popup's handler does the same.
      commitRescueInput();
      flushMirrorIntoWorksheet(getMountedWorksheet(sheetContainer));
      // what the cells hold before the drag, so the fill can be undone in one step (see the mouseup below)
      fillUndoBefore = rawDataMirror.map(line => line.map(value => String(value ?? '')));
      const selection = getMountedWorksheet(sheetContainer)?.getSelection?.();
      if (!Array.isArray(selection) || selection.length < 4
        || !selection.slice(0, 4).every(value => Number.isInteger(value))
        || selection[0] !== selection[2] || selection[1] !== selection[3]) return;
      const value = rawDataMirror[selection[1]]?.[selection[0]];
      if (typeof value === 'string' && value.trimStart().startsWith('=')) {
        fillDragSource = { col: selection[0], row: selection[1] };
      }
    }, true);
    listenOnWindow('mouseup', () => {
      window.setTimeout(() => {
        fillDragSource = null;
        // The library's fill square writes its copies into the grid without telling the undo history: the cells that changed
        // since the press on the square are one undo step.
        const before = fillUndoBefore;
        fillUndoBefore = null;
        if (!before) return;
        const changes: CellValueChange[] = [];
        rawDataMirror.forEach((line, row) => line.forEach((value, col) => {
          const newValue = String(value ?? '');
          const oldValue = before[row]?.[col] ?? '';
          if (newValue !== oldValue) changes.push({ col, row, oldValue, newValue });
        }));
        if (changes.length > 0) pushCellHistoryEntry(changes);
      }, 0);
    });
    // Clicking a cell to insert its reference into the formula bar must
    // not steal focus away from it -- preventDefault() on mousedown blocks
    // the browser's default focus-shift while still letting jspreadsheet's
    // own click-driven selection (and the onselection callback below) run
    // normally, since this never calls stopPropagation().
    sheetContainer.addEventListener('mousedown', event => {
      if (composingFormula) event.preventDefault();
    });
    // jspreadsheet's own live row-resize drag only ever sets the `height`
    // HTML attribute on the row while dragging (never style.height) --
    // style.height is only set for real, once, at mouseup. An inline style
    // always wins the cascade over that plain attribute, so a row that was
    // ever resized before (or hydrated with a saved height -- effectively
    // every real table, since a height is persisted after every edit) shows
    // no visible feedback for the whole drag, only snapping to the right
    // size once released -- reported as row resizing "not working". Same
    // edge-tolerance hit-test as the dblclick-autofit handler just below,
    // clearing whichever row's border is actually being grabbed (it can be
    // grabbed from either the bottom of the row above or the top of this
    // one) so the live attribute renders normally during the drag; the
    // real setHeight() at mouseup puts a fresh style.height back regardless.
    sheetContainer.addEventListener('mousedown', event => {
      if (event.button !== 0) return;
      const rowHeader = event.target instanceof Element
        ? event.target.closest<HTMLElement>('.jss_worksheet > tbody .jss_row[data-y]')
        : null;
      if (!rowHeader) return;
      const headerRect = rowHeader.getBoundingClientRect();
      const edgeTolerance = 8;
      const distanceFromTop = event.clientY - headerRect.top;
      const distanceFromBottom = headerRect.bottom - event.clientY;
      let resizingRow: HTMLElement | null = null;
      if (distanceFromBottom >= 0 && distanceFromBottom <= edgeTolerance) {
        resizingRow = rowHeader;
      } else if (distanceFromTop >= 0 && distanceFromTop <= edgeTolerance) {
        const row = Number.parseInt(rowHeader.dataset.y ?? '', 10) - 1;
        resizingRow = row >= 0
          ? sheetContainer.querySelector<HTMLElement>(`.jss_worksheet > tbody .jss_row[data-y="${row}"]`)
          : null;
      }
      resizingRow?.style.removeProperty('height');
    }, true);
    // Double-click a column/row border to fit it to its content, same
    // gesture (and same edge-tolerance/measurement code) as
    // openSpreadsheetModal's onColumnBoundaryDoubleClick/
    // onRowBoundaryDoubleClick -- capture phase, ahead of jspreadsheet's
    // own dblclick handling (which would otherwise start editing whatever
    // cell happens to be under the same pixels).
    sheetContainer.addEventListener('dblclick', event => {
      if (event.button !== 0) return;
      const header = event.target instanceof Element
        ? event.target.closest<HTMLElement>('.jss_worksheet > thead [data-x]')
        : null;
      if (!header) return;
      const headerRect = header.getBoundingClientRect();
      const edgeTolerance = 7;
      const distanceFromLeft = event.clientX - headerRect.left;
      const distanceFromRight = headerRect.right - event.clientX;
      let col = Number.parseInt(header.dataset.x ?? '', 10);
      if (!Number.isInteger(col)) return;
      if (distanceFromLeft <= edgeTolerance) {
        col -= 1;
      } else if (distanceFromRight > edgeTolerance) {
        return;
      }
      if (col < 0) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      const cells = Array.from(sheetContainer.querySelectorAll<HTMLElement>(
        `.jss_worksheet > thead [data-x="${col}"], .jss_worksheet > tbody td[data-x="${col}"][data-y]`,
      ));
      const naturalWidth = cells.reduce(
        (maximum, cell) => Math.max(maximum, measureNaturalCellWidth(cell)),
        MIN_DATA_COL_WIDTH,
      );
      const fittedWidth = Math.max(MIN_DATA_COL_WIDTH, Math.min(MAX_DATA_COL_WIDTH, naturalWidth));
      const targetWorksheet = getMountedWorksheet(sheetContainer);
      targetWorksheet?.setWidth?.(col, fittedWidth);
      notifyStructuralChange(targetWorksheet);
    }, true);
    sheetContainer.addEventListener('dblclick', event => {
      if (event.button !== 0) return;
      const rowHeader = event.target instanceof Element
        ? event.target.closest<HTMLElement>('.jss_worksheet > tbody .jss_row[data-y]')
        : null;
      if (!rowHeader) return;
      const headerRect = rowHeader.getBoundingClientRect();
      const edgeTolerance = 7;
      const distanceFromTop = event.clientY - headerRect.top;
      const distanceFromBottom = headerRect.bottom - event.clientY;
      let row = Number.parseInt(rowHeader.dataset.y ?? '', 10);
      if (!Number.isInteger(row)) return;
      if (distanceFromTop <= edgeTolerance) {
        row -= 1;
      } else if (distanceFromBottom > edgeTolerance) {
        return;
      }
      if (row < 0) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      const cells = Array.from(sheetContainer.querySelectorAll<HTMLElement>(
        `.jss_worksheet > tbody td[data-y="${row}"]`,
      ));
      const naturalHeight = cells.reduce(
        (maximum, cell) => Math.max(maximum, measureNaturalCellHeight(cell)),
        MIN_DATA_ROW_HEIGHT,
      );
      const fittedHeight = Math.max(MIN_DATA_ROW_HEIGHT, Math.min(MAX_DATA_ROW_HEIGHT, Math.ceil(naturalHeight)));
      const targetWorksheet = getMountedWorksheet(sheetContainer);
      targetWorksheet?.setHeight?.(row, fittedHeight);
      notifyStructuralChange(targetWorksheet, row);
    }, true);

    // A double-click is mousedown->mouseup->click->mousedown->mouseup->
    // click->dblclick -- 'dblclick' only fires last, well after
    // jspreadsheet's own mousedown/click handling has already fully run for
    // the *second* click of the pair. Stopping just 'dblclick' (below)
    // therefore doesn't stop jspreadsheet's own selection/focus handling
    // for that second click from running first -- reported as needing a
    // further click after the double-click before typing actually landed
    // in the rescue input (jspreadsheet's own handling, however briefly,
    // still won that focus race). event.detail is the browser's own click-
    // count for the current mouse button sequence, 2 on that second
    // mousedown -- stop it from ever reaching jspreadsheet at all, before
    // it has a chance to do anything. This doesn't cancel the dblclick
    // event that still follows (a later, independently-dispatched event
    // driven by the raw click gesture, unaffected by another event type
    // having its propagation stopped).
    // On window, not sheetContainer: jspreadsheet-ce's own mousedown
    // handling for a click can itself be attached to document (confirmed
    // for its keydown handling elsewhere in this file, via keyDownControls'
    // own stack trace) -- a listener on sheetContainer, a *descendant* of
    // document, would never run early enough to stop that, the same gap
    // that made the keydown-based type-to-edit interception ineffective
    // before it was removed entirely. window sits above document in the
    // capture chain, so a listener here always runs first regardless of
    // where jspreadsheet's own happens to be. sheetContainer.contains(cell)
    // keeps this scoped to this table's own instance specifically, the
    // same reasoning as pickReclaimTarget()'s own cross-table-collision
    // fix -- a window-level listener otherwise sees every table's clicks.
    listenOnWindow('mousedown', event => {
      if (event.button !== 0 || event.detail < 2) return;
      const cell = event.target instanceof Element
        ? event.target.closest<HTMLElement>('.jss_worksheet > tbody td[data-x][data-y]')
        : null;
      if (!cell || !sheetContainer.contains(cell)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
    }, true);

    // Same second-mousedown interception as just above, but for a double-
    // click on a column/row border -- jspreadsheet's own native resize-drag
    // arms itself (and, on an immediate same-position mouseup with zero
    // movement, resolves) from a plain mousedown within 6px of a border,
    // with no awareness of this being part of a double-click at all. Left
    // alone, BOTH of a double-click's own mousedowns independently trigger
    // that native no-op resize/mouseup cycle -- each one calling
    // jspreadsheet's own setWidth()/setHeight() and pushing an undo-history
    // entry -- before this file's own dblclick-autofit handler below ever
    // runs its own (real) resize. Confirmed directly: one double-click-to-
    // autofit fired onresizecolumn three times (two harmless same-width
    // no-ops, then the actual autofit), meaning a single Ctrl+Z press after
    // autofitting a column only undid the last of those three, leaving the
    // column visibly still at its new, fitted width. Same edge-tolerance as
    // the dblclick handlers below, so this only swallows a mousedown that
    // would otherwise have armed a border resize, not an ordinary click
    // elsewhere in the header/row.
    listenOnWindow('mousedown', event => {
      if (event.button !== 0 || event.detail < 2) return;
      const header = event.target instanceof Element
        ? event.target.closest<HTMLElement>('.jss_worksheet > thead [data-x], .jss_worksheet > tbody .jss_row[data-y]')
        : null;
      if (!header || !sheetContainer.contains(header)) return;
      const rect = header.getBoundingClientRect();
      const edgeTolerance = 7;
      const nearBorder = header.classList.contains('jss_row')
        ? Math.min(Math.abs(event.clientY - rect.top), Math.abs(rect.bottom - event.clientY)) <= edgeTolerance
        : Math.min(Math.abs(event.clientX - rect.left), Math.abs(rect.right - event.clientX)) <= edgeTolerance;
      if (!nearBorder) return;
      event.preventDefault();
      event.stopImmediatePropagation();
    }, true);

    // Double-click a data cell to edit it -- intercepted ahead of
    // jspreadsheet's own dblclick-to-edit (capture phase, like the two
    // boundary-specific listeners just above, which stopImmediatePropagation
    // only when they actually handle the click, letting this one still run
    // otherwise) so jspreadsheet's own broken column-boundary editor never
    // opens in the first place. See openCellEditor()'s own comment.
    onCellDoubleClick = (event: MouseEvent): void => {
      if (event.button !== 0) return;
      const cell = event.target instanceof Element
        ? event.target.closest<HTMLElement>('.jss_worksheet > tbody td[data-x][data-y]')
        : null;
      if (!cell || !sheetContainer.contains(cell)) return;
      const col = Number.parseInt(cell.dataset.x ?? '', 10);
      const row = Number.parseInt(cell.dataset.y ?? '', 10);
      if (!Number.isInteger(col) || !Number.isInteger(row)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      const currentValue = rawDataMirror[row]?.[col];
      openCellEditor(col, row, currentValue === undefined || currentValue === null ? '' : String(currentValue), false);
    };
    window.addEventListener('dblclick', onCellDoubleClick, true);

    // Click-a-cell-to-insert-its-reference, ported from openSpreadsheetModal's
    // own onFormulaSelectionStart/Move/End -- the formula bar's own click-to-
    // insert (in the onselection handler below) only ever covers that one
    // input; typing "=SUM(" directly into a cell via jspreadsheet's own
    // native double-click editor is a completely separate, undocumented
    // internal element this module never had a hook into for the same
    // click-interception. This intercepts in the capture phase, ahead of
    // jspreadsheet's own click handling, so a click that would otherwise
    // just navigate away from the cell being edited inserts a reference
    // into it instead, whenever the cursor sits somewhere a formula
    // actually expects one (same expectsCellReference rule as the formula
    // bar).
    let formulaSelectionDrag: {
      input: HTMLInputElement | HTMLTextAreaElement;
      startRange: CellRange;
      insertionStart: number;
      insertionEnd: number;
      formulaCol: number;
      formulaRow: number;
      allowRange: boolean;
    } | null = null;

    const getGridRangeFromTarget = (target: EventTarget | null): CellRange | null => {
      if (!(target instanceof Element) || !sheetContainer.contains(target)) return null;
      const coordinateElement = target.closest<HTMLElement>('td[data-x][data-y]');
      if (!coordinateElement) return null;
      const col = Number.parseInt(coordinateElement.dataset.x ?? '', 10);
      const row = Number.parseInt(coordinateElement.dataset.y ?? '', 10);
      if (!Number.isInteger(col) || !Number.isInteger(row) || col < 0 || row < 0) return null;
      return [col, row, col, row];
    };

    const rangeLabel = (range: CellRange): string => {
      const startCol = Math.min(range[0], range[2]);
      const startRow = Math.min(range[1], range[3]);
      const endCol = Math.max(range[0], range[2]);
      const endRow = Math.max(range[1], range[3]);
      const start = `${colLabel(startCol)}${startRow + 1}`;
      const end = `${colLabel(endCol)}${endRow + 1}`;
      return start === end ? start : `${start}:${end}`;
    };

    const updateFormulaDragSelection = (range: CellRange): void => {
      if (!formulaSelectionDrag) return;
      const label = rangeLabel(range);
      formulaSelectionDrag.input.setRangeText(
        label,
        formulaSelectionDrag.insertionStart,
        formulaSelectionDrag.insertionEnd,
        'end',
      );
      if (formulaSelectionDrag.input === formulaInputEl) {
        formulaInputDirty = true;
      } else if (formulaSelectionDrag.input === rescueInputEl
        && rescueInputCol !== null && rescueInputRow !== null
      ) {
        // setRangeText() does not emit an input event. Keep the cell's raw
        // value in sync explicitly so the selected reference survives a
        // later click/Enter commit just like ordinary typed characters.
        updateRawDataMirrorCell(
          rescueInputCol,
          rescueInputRow,
          formulaSelectionDrag.input.value,
          false,
        );
      }
      formulaSelectionDrag.insertionEnd = formulaSelectionDrag.insertionStart + label.length;
      const targetWorksheetForDrag = getMountedWorksheet(sheetContainer);
      targetWorksheetForDrag?.updateSelectionFromCoords?.(...range);
    };

    const finishFormulaDragSelection = (): void => {
      if (!formulaSelectionDrag) return;
      const { input, insertionEnd } = formulaSelectionDrag;
      formulaSelectionDrag = null;
      document.removeEventListener('mousemove', onFormulaDragMove, true);
      document.removeEventListener('mouseup', onFormulaDragEnd, true);
      window.setTimeout(() => {
        input.focus();
        input.setSelectionRange(insertionEnd, insertionEnd);
      }, 0);
    };

    function onFormulaDragMove(event: MouseEvent): void {
      if (!formulaSelectionDrag) return;
      const endRange = getGridRangeFromTarget(event.target);
      if (!endRange) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      updateFormulaDragSelection(formulaSelectionDrag.allowRange
        ? [formulaSelectionDrag.startRange[0], formulaSelectionDrag.startRange[1], endRange[2], endRange[3]]
        : endRange);
    }

    function onFormulaDragEnd(event: MouseEvent): void {
      if (!formulaSelectionDrag) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      finishFormulaDragSelection();
    }

    const onFormulaSelectionStart = (event: MouseEvent): void => {
      if (event.button !== 0) return;
      // jspreadsheet's own native cell editor (td.editor > input/textarea)
      // is one possible source of a formula being composed directly in a
      // cell -- but cell editing normally goes through the rescue input
      // now (see openCellEditor()'s own comment on why), which lives
      // outside any <td> entirely, so it wouldn't otherwise match here at
      // all and "click a cell to insert its reference" while typing a
      // formula into a cell would silently do nothing.
      const nativeInput = sheetContainer.querySelector<HTMLInputElement | HTMLTextAreaElement>(
        'td.editor[data-x][data-y] > input, td.editor[data-x][data-y] > textarea',
      );
      const input = nativeInput
        ?? (rescueInputEl && rescueInputCol !== null && rescueInputRow !== null && !rescueInputEl.hidden
          ? rescueInputEl
          : null);
      if (!input || event.target === input) return;
      const formulaCell = nativeInput?.closest<HTMLElement>('td.editor[data-x][data-y]');
      const formulaCol = nativeInput ? Number.parseInt(formulaCell?.dataset.x ?? '', 10) : rescueInputCol;
      const formulaRow = nativeInput ? Number.parseInt(formulaCell?.dataset.y ?? '', 10) : rescueInputRow;
      if (!Number.isInteger(formulaCol) || !Number.isInteger(formulaRow)) return;
      const startRange = getGridRangeFromTarget(event.target);
      if (!startRange) return;
      const selectionStart = input.selectionStart ?? input.value.length;
      const selectionEnd = input.selectionEnd ?? selectionStart;
      const formulaBeforeCaret = input.value.slice(0, selectionStart).trimStart();
      const expectsCellReference = /^=\s*$/.test(formulaBeforeCaret)
        || /[+\-*/(,;]\s*$/.test(formulaBeforeCaret);
      if (!expectsCellReference) return;
      const allowRange = /(SUM|AVERAGE|COUNT|MIN|MAX)\s*\([^)]*$/i.test(formulaBeforeCaret);

      event.preventDefault();
      event.stopImmediatePropagation();
      formulaSelectionDrag = {
        input, startRange, insertionStart: selectionStart, insertionEnd: selectionEnd, formulaCol, formulaRow, allowRange,
      };
      updateFormulaDragSelection(startRange);
      document.addEventListener('mousemove', onFormulaDragMove, true);
      document.addEventListener('mouseup', onFormulaDragEnd, true);
    };
    sheetContainer.addEventListener('mousedown', onFormulaSelectionStart, true);
  }
  // jspreadsheet-ce grabs focus onto its own internal, hidden editing
  // element as part of handling a cell click/selection -- preventDefault()
  // on mousedown above stops the browser's *own* default focus-shift, but
  // not that programmatic grab, which still lands after onselection's own
  // formulaInputEl.focus() call above. Left alone, the next keystroke (e.g.
  // the ")" closing a SUM(...)) types into that cell instead of the
  // formula bar. Reassert focus on the input whenever it loses it while
  // still composing, regardless of what stole it or when.
  let reclaimFocusHandler: ((event: FocusEvent) => void) | null = null;
  // reclaimFocusHandler and the shared focus poll (focusPollTick) below both steal focus
  // back into this grid whenever it lands on <body> and lastFocusWasInGrid
  // is still true -- correct when jspreadsheet's own redraw transiently
  // defocuses everything mid-edit, but <body> is *also* where focus lands
  // from a plain click on any ordinary, non-focusable page element (the
  // document title, a paragraph, ...), which looks identical from here.
  // Reported directly: clicking the title while lastFocusWasInGrid was
  // still stale-true from earlier editing yanked focus straight back into
  // the grid, as if edit mode had turned itself on. Track the most recent
  // pointerdown's own target instead of waiting to react after the fact --
  // anything outside this overlay (host) and the rescue input (appended to
  // body, not host -- see ensureRescueInput's own comment) means the user
  // just deliberately clicked away, so neither reclaim path should fire
  // even if lastFocusWasInGrid hasn't caught up yet.
  let suppressReclaimHandler: ((event: PointerEvent) => void) | null = null;
  let onUndoRedoKey: ((event: KeyboardEvent) => void) | null = null;
  // jspreadsheet-ce recreates its own internal cell-edit <input> as part of
  // re-rendering a cell while it's being typed into -- most visibly, right
  // as the typed content approaches filling the column's own width, which
  // seems to trigger a remeasure/rebuild of that input. The browser's only
  // fallback when the currently-focused element is removed from the DOM is
  // <body>, not anywhere useful: left alone, every keystroke after that
  // point reaches no input at all ("stops typing"), and since a keydown
  // targeting <body> is not excluded by keymaster's own spreadsheet-aware
  // filter (that filter only excludes based on where the event *target*
  // sits in the DOM, and <body> is never a descendant of the overlay it
  // checks for), a later keystroke can still fall through to a global
  // shortcut too. Tracked separately from composingFormula/the formula-bar
  // case above (that one only ever reclaims for the formula bar
  // specifically); this covers plain in-grid cell editing, the more
  // common case and the one actually reported.
  let lastFocusWasInGrid = false;
  // Every change of the flag goes through here: while it is true (and the sheet is editable) the shared 50 ms poll
  // watches for focus falling back to <body> (see the long comment further down); while it is false there is nothing
  // to reclaim and no timer runs for this sheet. focusPollTick is one stable function per sheet.
  const focusPollTick = (): void => {
    if (!lastFocusWasInGrid || document.activeElement !== document.body) return;
    document.body.classList.add('elabftw-spreadsheet-editing');
    pickReclaimTarget()?.focus({ preventScroll: true });
  };
  const setLastFocusWasInGrid = (value: boolean): void => {
    lastFocusWasInGrid = value;
    if (value && editable) startFocusReclaim(focusPollTick);
    else stopFocusReclaim(focusPollTick);
  };
  // The most recent cell oncreateeditor started editing -- kept as a
  // fallback reclaim target for the case a live trace showed pickReclaim
  // Target()'s other selectors can't handle: jspreadsheet sometimes closes
  // a cell's editor at the column boundary (mouseDownControls -> closeEditor)
  // without recreating a replacement input at all, leaving no '.editor'
  // cell and no editor input anywhere in the document to find. Reselecting
  // this same cell by its own data-x/data-y coordinates still works in
  // that case -- jspreadsheet starts a fresh edit on the next keystroke a
  // selected cell receives -- and doesn't depend on any editor DOM still
  // existing.
  let lastEditingCol: number | null = null;
  let lastEditingRow: number | null = null;
  // Six separate live traces on this same bug (see git log for each one's
  // own findings) ruled out every way of coaxing jspreadsheet's own broken
  // recreate-at-the-column-boundary cycle back into a working state:
  // reclaiming focus onto whatever editor DOM exists (none, some traces),
  // forcing DOM focus + tabindex onto the reselected cell (focus genuinely
  // landed, typing still didn't resume), syncing jspreadsheet's own
  // internal selection state via updateSelectionFromCoords() (confirmed
  // correct, typing still didn't resume), and focusing jspreadsheet's own
  // shared '.jss_textarea' (also confirmed focused, still didn't work) --
  // and the same failure reproduces in the standalone popup editor too,
  // which shares none of the inline overlay's TinyMCE-specific code,
  // ruling that out as well. Rather than keep guessing at jspreadsheet-ce's
  // opaque internal state, take over entirely for this one case: a
  // dedicated, always-alive rescue <textarea> (never owned or recreated by
  // jspreadsheet, the same principle the formula bar above already relies
  // on to avoid this exact class of bug) positioned over the cell, wired
  // into the same rawDataMirror/notifyFromMirror pipeline that already
  // reliably persists every other kind of edit in this file.
  let rescueInputEl: HTMLTextAreaElement | null = null;
  let releaseRescueKeys: (() => void) | null = null;
  let rescueInputCol: number | null = null;
  let rescueInputRow: number | null = null;
  // See CellHistoryEntry's own comment (module scope, top of file) for why
  // this tracks cell value changes directly instead of relying on
  // jspreadsheet's own undo()/redo().
  let rescueInputOriginalValue: string | null = null;
  const cellUndoStack = options.cellHistory?.undo ?? [];
  const cellRedoStack = options.cellHistory?.redo ?? [];
  let nativeCellEdit: { col: number; row: number; oldValue: string } | null = null;
  const pushCellHistoryEntry = (changes: CellHistoryEntry): void => {
    if (changes.length === 0) return;
    cellUndoStack.push(changes);
    if (cellUndoStack.length > MAX_CELL_HISTORY) cellUndoStack.shift();
    cellRedoStack.length = 0;
  };
  // Undo and Redo of a row or column insert or delete: the table is built again from the data (and styles and
  // widths) it had before or after the change, the way the plate/spreadsheet switch does it.
  const applyStructureEntry = (change: StructureChange, undo: boolean): void => {
    if (!options.onReplaceData) return;
    const snapshot = undo ? change.before : change.after;
    const styles = undo ? change.beforeStyles : change.afterStyles;
    const widths = undo ? change.beforeWidths : change.afterWidths;
    const heights = undo ? change.beforeHeights : change.afterHeights;
    const cols = snapshot.reduce((max, row) => Math.max(max, row.length), 0);
    options.onReplaceData(normalizeSpreadsheetData({
      ...extracted,
      data: snapshot,
      displayData: applyFormulaResults(snapshot, snapshot),
      rows: snapshot.length,
      cols,
      colWidths: widths ?? extracted.colWidths,
      rowHeights: heights ?? extracted.rowHeights,
      cellStyles: styles ?? extracted.cellStyles,
    }));
  };
  const applyCellHistoryEntry = (changes: CellHistoryEntry, useOldValue: boolean): void => {
    if (changes[0]?.structure) {
      applyStructureEntry(changes[0].structure, useOldValue);
      return;
    }
    changes.forEach(({ col, row, oldValue, newValue, style: isStyle, oldStyle, newStyle }) => {
      if (isStyle) {
        // formatting: the style lives on the cell itself
        const cell = sheetContainer.querySelector<HTMLElement>(`td[data-x="${col}"][data-y="${row}"]`);
        const styleText = useOldValue ? oldStyle : newStyle;
        if (cell) {
          if (styleText) cell.setAttribute('style', styleText);
          else cell.removeAttribute('style');
        }
        return;
      }
      const value = useOldValue ? oldValue : newValue;
      updateRawDataMirrorCell(col, row, value, false);
      previewSpreadsheetCell(sheetContainer, rawDataMirror, col, row, value);
    });
    notifyFromMirror();
  };
  const performCellUndo = (): void => {
    commitRescueInput();
    commitFormulaInput();
    const entry = cellUndoStack.pop();
    if (!entry) return;
    applyCellHistoryEntry(entry, true);
    cellRedoStack.push(entry);
  };
  const performCellRedo = (): void => {
    commitRescueInput();
    commitFormulaInput();
    const entry = cellRedoStack.pop();
    if (!entry) return;
    applyCellHistoryEntry(entry, false);
    cellUndoStack.push(entry);
  };
  const commitRescueInput = (): void => {
    if (!rescueInputEl || rescueInputCol === null || rescueInputRow === null) return;
    const col = rescueInputCol;
    const row = rescueInputRow;
    const value = rescueInputEl.value;
    const originalValue = rescueInputOriginalValue ?? value;
    lastEditingCol = null;
    lastEditingRow = null;
    setLastFocusWasInGrid(false);
    rescueInputEl.hidden = true;
    rescueInputCol = null;
    rescueInputRow = null;
    rescueInputOriginalValue = null;
    if (originalValue !== value) pushCellHistoryEntry([{ col, row, oldValue: originalValue, newValue: value }]);
    // Do not call worksheet.setValue() while a pointer click is moving to
    // another cell. jspreadsheet redraws the old cell synchronously from
    // setValue(), which invalidates the click target before its own
    // selection handler runs. The raw mirror is the authoritative value for
    // these stable editors; update the visible cell directly and use the
    // normal debounced persistence path instead.
    updateRawDataMirrorCell(col, row, value, false);
    previewSpreadsheetCell(sheetContainer, rawDataMirror, col, row, value);
    growUntouchedColumnToFit(sheetContainer.querySelector<HTMLElement>(`.jss_worksheet td[data-x="${col}"][data-y="${row}"]`), col);
    notifyFromMirror();
    delete document.body.dataset.spreadsheetCellEditing;
    document.body.classList.remove('elabftw-spreadsheet-editing');
  };
  // Delete clears every selected cell at once, as a spreadsheet application does; the cell editor
  // is not opened. One history entry, so a single undo brings all of them back.
  const clearSelectedCells = (range: CellRange): void => {
    const changes: CellHistoryEntry = [];
    for (let row = Math.min(range[1], range[3]); row <= Math.max(range[1], range[3]); row++) {
      for (let col = Math.min(range[0], range[2]); col <= Math.max(range[0], range[2]); col++) {
        const oldValue = String(rawDataMirror[row]?.[col] ?? '');
        if (oldValue === '') continue;
        changes.push({ col, row, oldValue, newValue: '' });
        updateRawDataMirrorCell(col, row, '', false);
        previewSpreadsheetCell(sheetContainer, rawDataMirror, col, row, '');
      }
    }
    if (changes.length === 0) return;
    pushCellHistoryEntry(changes);
    notifyFromMirror();
  };
  // Escape: drop the edit. The typed text is mirrored into rawDataMirror on every
  // keystroke, so hiding the box alone would keep it (and a later change would
  // save it) -- put the value from before the edit back.
  const cancelRescueInput = (): void => {
    if (!rescueInputEl) return;
    if (rescueInputCol !== null && rescueInputRow !== null) {
      const col = rescueInputCol;
      const row = rescueInputRow;
      const original = rescueInputOriginalValue ?? '';
      updateRawDataMirrorCell(col, row, original, false);
      previewSpreadsheetCell(sheetContainer, rawDataMirror, col, row, original);
    }
    // Mark the edit closed BEFORE hiding the box: hiding a focused element fires
    // blur, whose handler commits whatever is still marked as being edited.
    rescueInputCol = null;
    rescueInputRow = null;
    rescueInputOriginalValue = null;
    rescueInputEl.hidden = true;
    lastEditingCol = null;
    lastEditingRow = null;
    delete document.body.dataset.spreadsheetCellEditing;
    document.body.classList.remove('elabftw-spreadsheet-editing');
  };
  const ensureRescueInput = (): HTMLTextAreaElement => {
    if (rescueInputEl) return rescueInputEl;
    const el = document.createElement('textarea');
    el.className = 'elabftw-spreadsheet-rescue-input';
    el.spellcheck = false;
    el.style.position = 'fixed';
    // Match the spreadsheet overlay's stacking layer. The textarea is
    // appended after the overlay, so it still paints above its cells, while
    // TinyMCE's sticky header (z-index: 2) remains above both when the table
    // scrolls underneath the toolbar.
    el.style.zIndex = '1';
    el.style.boxSizing = 'border-box';
    el.style.resize = 'none';
    el.style.font = 'inherit';
    el.style.padding = '2px 4px';
    el.style.border = '2px solid #4285f4';
    el.style.background = '#fff';
    el.style.overflow = 'hidden';
    el.hidden = true;
    el.addEventListener('input', () => {
      if (rescueInputCol === null || rescueInputRow === null) return;
      // Deliberately NOT notifyFromMirror() here, unlike every other write
      // path in this file -- that's what the formula bar above already
      // gets right and this didn't at first: notifyFromMirror() eventually
      // triggers a real write back into the table plus editor.setDirty()/
      // undoManager.add(), on every keystroke. With jspreadsheet's own
      // editor already in a broken state (why this rescue path exists at
      // all), that repeated write-and-react cycle turned into a visible
      // loop -- focus kept getting yanked back to <body> and the same
      // interrupted-edit crash kept re-firing every cycle. Track locally
      // only while typing, the same as formulaInputDirty above; a single
      // commitRescueInput() on blur/Enter is the only point this writes
      // out, mirroring commitFormulaInput()'s own commit-once pattern.
      updateRawDataMirrorCell(rescueInputCol, rescueInputRow, el.value, false);
      // Grow only the temporary editor, not the underlying column. This
      // keeps long text editable without making neighbouring saved cells
      // paint over one another.
      const viewportRoom = Math.max(60, window.innerWidth - el.getBoundingClientRect().left - 8);
      // Floored at the box's own current width, not just what the typed
      // text needs -- openCellEditor's own initial width already floors at
      // the real cell's width (so it starts out matching the column), but
      // this recalculation on every keystroke didn't carry that floor
      // forward at all, only the measured text width -- shrinking the box
      // down to fit a single typed character instead of staying at the
      // column's own width.
      const currentWidth = Number.parseFloat(el.style.width) || 0;
      el.style.width = `${Math.min(viewportRoom, Math.max(60, currentWidth, measureRescueInputWidth(el)))}px`;
    });
    // Enter commits and hands focus back to jspreadsheet's own grid --
    // mirroring how a normal cell edit closes -- rather than inserting a
    // newline (a plain <textarea>'s own default for Enter). Enter/Tab also
    // advance the grid's own selection to the next row/column, matching
    // the popup editor's identical rescue-input fix (see openCellEditor's
    // own comment there) and standard spreadsheet convention -- this
    // editor never moved the selection at all before, leaving it on
    // whatever cell was just committed.
    const commitRescueInputAndMove = (deltaCol: number, deltaRow: number): void => {
      if (rescueInputCol === null || rescueInputRow === null) return;
      const maxCol = (rawDataMirror[0]?.length ?? cols) - 1;
      const maxRow = rawDataMirror.length - 1;
      const nextCol = Math.min(Math.max(rescueInputCol + deltaCol, 0), maxCol);
      // Enter in the last row stays there, and so does a further Enter: Enter never adds a row.
      const nextRow = Math.min(Math.max(rescueInputRow + deltaRow, 0), maxRow);
      commitRescueInput();
      const mounted = getMountedWorksheet(sheetContainer);
      mounted?.updateSelectionFromCoords?.(nextCol, nextRow, nextCol, nextRow);
      // a programmatic selection does not reliably fire onselection: without this the next Enter, or typing over the
      // cell, would act on the cell that was selected before a Tab or Shift+Enter moved on
      lastKnownSelection = [nextCol, nextRow, nextCol, nextRow];
      // The editor box closing leaves keyboard focus on <body>; hand it back to the grid so the next key (a second
      // Enter, an arrow, typing over the cell) reaches it.
      // Straight away as well as after the tick: in the gap focus sits on <body> and a quick typist's next characters
      // were dropped.
      const sink = sheetContainer.querySelector<HTMLElement>('.jss_textarea');
      const focusSink = (): void => {
        sink?.focus({ preventScroll: true });
        setLastFocusWasInGrid(true);
      };
      focusSink();
      window.setTimeout(focusSink, 0);
    };
    releaseRescueKeys = isolateSpreadsheetEditorKeys(el, event => {
      if (event.key === 'Enter') {
        event.preventDefault();
        // Enter commits and moves to the next row; in the last row it stays (and a further Enter does not add a row)
        commitRescueInputAndMove(0, event.shiftKey ? -1 : 1);
      } else if (event.key === 'Tab') {
        event.preventDefault();
        commitRescueInputAndMove(event.shiftKey ? -1 : 1, 0);
      } else if (event.key === 'Escape') {
        // Cancel, not commit -- standard spreadsheet convention, and now
        // that this is the primary editor (not just an emergency
        // fallback), the distinction actually matters.
        event.preventDefault();
        cancelRescueInput();
      }
    });
    el.addEventListener('blur', () => { if (!rescueBlurIsWindowFocusLoss(el)) commitRescueInput(); });
    // Distinguish at a glance what the next keystroke will do: replace a
    // selection outright, Excel-style -- a triple-click lands on this
    // textarea once it's already open, and the browser's own native
    // "select the whole line" for a third click applies here exactly like
    // any other text field, no code of ours involved -- vs. inserting at a
    // plain caret. selectionchange is a document-level event with no
    // useful target of its own, so re-check activeElement here rather than
    // relying on anything selection-change-specific about how it fired.
    listenOnDocument('selectionchange', () => {
      if (document.activeElement !== el || el.hidden) return;
      const isReplacing = el.selectionStart !== el.selectionEnd;
      el.style.border = isReplacing ? '2px solid #f9a825' : '2px solid #4285f4';
      el.style.background = isReplacing ? '#fff8e1' : '#fff';
    });
    // document.body, deliberately not host: host is moved via a CSS
    // transform (see syncOverlayPositions's own comment, to avoid a
    // Firefox scroll-positioning quirk), and any element with `transform`
    // becomes the *containing block* for its own position:fixed
    // descendants -- so a position:fixed child of host is positioned
    // relative to host's own transformed box, not the viewport, no matter
    // what left/top it's given. cellRect below comes from
    // getBoundingClientRect(), which is always viewport-relative
    // regardless of any transform -- appending to body keeps this input in
    // that same coordinate space instead of a mismatched one.
    document.body.appendChild(el);
    rescueInputEl = el;
    return el;
  };
  // Per the user's own suggestion: rather than keep patching jspreadsheet's
  // own broken destroy/recreate-at-the-column-boundary cell editor (see
  // this whole section's history in git log), make ALL in-grid cell
  // editing go through the same stable, always-alive input the formula
  // bar already uses successfully -- the column-boundary bug never
  // reproduces there because jspreadsheet never owns or recreates it.
  // openCellEditor() is the single entry point both triggers below (double-
  // click, and typing directly over a selected cell) call into.
  const openCellEditor = (col: number, row: number, initialValue: string, selectAll: boolean): void => {
    // data-x/data-y are coordinates *within* one table, not page-unique --
    // with more than one spreadsheet on the page, a document-wide query can
    // match a different table's cell that happens to share the same
    // column/row index. Always scope editing to this grid instance.
    const cell = sheetContainer.querySelector<HTMLElement>(`td[data-x="${col}"][data-y="${row}"]`);
    if (!cell) return;
    // Before anything touches it, so commitRescueInput can record the real
    // before/after regardless of how this edit was opened.
    rescueInputOriginalValue = String(rawDataMirror[row]?.[col] ?? '');
    const rescue = ensureRescueInput();
    const cellRect = cell.getBoundingClientRect();
    rescue.style.left = `${cellRect.left}px`;
    rescue.style.top = `${cellRect.top}px`;
    rescue.style.width = `${Math.max(cellRect.width, 60)}px`;
    rescue.style.height = `${Math.max(cellRect.height, 20)}px`;
    rescue.hidden = false;
    rescueInputCol = col;
    rescueInputRow = row;
    rescue.value = initialValue;
    // Reset before measuring: otherwise a previous long edit leaves the
    // shared textarea unnecessarily wide for the next cell.
    rescue.style.width = `${Math.max(cellRect.width, 60)}px`;
    rescue.style.width = `${Math.min(
      Math.max(60, window.innerWidth - cellRect.left - 8),
      Math.max(cellRect.width, measureRescueInputWidth(rescue), 60),
    )}px`;
    document.body.dataset.spreadsheetCellEditing = 'true';
    rescue.focus();
    if (selectAll) {
      rescue.select();
    } else {
      const placeCaretAtEnd = (): void => {
        if (rescue.hidden || rescueInputCol !== col || rescueInputRow !== row) return;
        rescue.focus({ preventScroll: true });
        rescue.setSelectionRange(rescue.value.length, rescue.value.length);
      };
      placeCaretAtEnd();
      // The browser can finish the originating double-click's native text
      // selection after this handler returns, selecting the newly-created
      // textarea's whole value -- reported as needing an extra click after
      // the double-click before typing actually inserted/appended instead
      // of replacing the whole value. A single requestAnimationFrame wasn't
      // reliably late enough to catch when the browser actually applied
      // that native selection; layer a setTimeout(0) behind it too, which
      // runs as a fresh macrotask after all pending browser-internal
      // selection handling from the originating event, not just the next
      // paint.
      window.requestAnimationFrame(placeCaretAtEnd);
      window.setTimeout(placeCaretAtEnd, 0);
    }
  };
  // A live trace caught this reclaiming focus onto jspreadsheet's own
  // hidden grid-level '.jss_textarea' (used for the grid's own keyboard/
  // clipboard handling across every cell, not for entering text into any
  // one cell) -- a plain '[tabindex]' query has no way to prefer a genuine
  // per-cell edit input over it. A second trace then showed that scoping
  // the search to sheetContainer (or even its own parent, host) doesn't
  // work either: recreating its editor at the column boundary rebuilds
  // jspreadsheet's *entire* internal tab/container structure
  // ('.jtabs-content' > '.jss_container' > ... > the cell's own <input>)
  // as a fresh tree that lands completely outside both -- confirmed by
  // that trace's full ancestor chain. Coordinates repeat across tables, so
  // recovery deliberately remains scoped to this grid instance instead of
  // risking an editor belonging to another spreadsheet.
  const pickReclaimTarget = (): HTMLElement | null => {
    // Scoped to sheetContainer first, same reasoning as openCellEditor()'s
    // own comment: data-x/data-y aren't page-unique with more than one
    // spreadsheet present.
    const editingCell = lastEditingCol !== null && lastEditingRow !== null
      ? sheetContainer.querySelector<HTMLElement>(`td[data-x="${lastEditingCol}"][data-y="${lastEditingRow}"]`)
      : null;
    // A live trace showed this cell comes back with no classes and no
    // tabindex at all once jspreadsheet has fully closed its editor
    // (deselected, not just stopped editing) -- .focus() on a <td> with no
    // tabindex is a silent no-op, which is why activeElement stayed <body>
    // every time this fallback was actually reached. Force it focusable
    // first, the same way jspreadsheet marks a selected cell itself.
    let target = sheetContainer.querySelector<HTMLElement>(
      'td.editor input, td.editor textarea, td.editor [contenteditable="true"], input:not(.jss_textarea), textarea:not(.jss_textarea), [contenteditable="true"]',
    );
    // Nothing left to reclaim into that jspreadsheet itself still owns --
    // take over with the dedicated rescue textarea instead (see its own
    // comment for the four separate approaches already ruled out here).
    if (!target && editingCell && lastEditingCol !== null && lastEditingRow !== null) {
      const rescue = ensureRescueInput();
      const cellRect = editingCell.getBoundingClientRect();
      rescue.style.left = `${cellRect.left}px`;
      rescue.style.top = `${cellRect.top}px`;
      rescue.style.width = `${Math.max(cellRect.width, 60)}px`;
      rescue.style.height = `${Math.max(cellRect.height, 20)}px`;
      rescue.hidden = false;
      rescueInputCol = lastEditingCol;
      rescueInputRow = lastEditingRow;
      // Seed with whatever was already typed (rawDataMirror already holds
      // it -- onbeforechange writes every keystroke there continuously,
      // not just on a clean commit) rather than jspreadsheet's own
      // possibly-stale visual value for this cell.
      rescue.value = String(rawDataMirror[lastEditingRow]?.[lastEditingCol] ?? '');
      target = rescue;
    }
    return target;
  };
  if (editable) {
    reclaimFocusHandler = (event: FocusEvent): void => {
      if (composingFormula && formulaInputEl && event.target !== formulaInputEl) {
        formulaInputEl.focus();
        return;
      }
      const target = event.target;
      if (target === document.body) {
        // Also covers the keystroke that lands on <body> in the single
        // frame before this handler gets a chance to reclaim it -- a plain
        // ancestry check (is event.target inside the overlay?) can never
        // catch that, since <body> is never a descendant of it. keymaster's
        // own filter checks this same flag as a fallback for exactly that
        // gap (see its own comment).
        document.body.classList.add('elabftw-spreadsheet-editing');
        if (lastFocusWasInGrid) pickReclaimTarget()?.focus({ preventScroll: true });
        return;
      }
      // lastFocusWasInGrid is deliberately scoped to *this* overlay's own
      // sheetContainer (used just above to decide which grid to reclaim
      // focus into), but the shared body class below must not be: with
      // several spreadsheet tables on the same page, each one registers
      // its own copy of this same handler, and every one of them receives
      // every focusin event on the page regardless of which table it
      // actually landed in. Toggling the class off whenever *this*
      // instance's own containment check came back false -- even while
      // focus is genuinely still inside some *other* table's grid --
      // meant whichever instance's handler happened to run last on a
      // given event won the race, intermittently clearing a class another
      // instance had just correctly set. Checking ancestry against any
      // .elabftw-spreadsheet-readonly-grid (every table's own sheetContainer
      // carries that class) instead of just this one's own container gives
      // every instance's handler the same answer, so the class reflects
      // "some spreadsheet grid has focus" rather than "this one does".
      // Checking sheetContainer ancestry alone misses jspreadsheet
      // relocating its own tab/container structure outside sheetContainer
      // during its (now mostly bypassed -- see openCellEditor) broken
      // recreate cycle -- a generic '.jss_container' ancestry check was
      // added to catch that, but '.jss_container' is jspreadsheet's own
      // class name, identical across every table on the page, not scoped
      // to this specific instance's own worksheet. With more than one
      // spreadsheet on the page, that let every *other* table's handler
      // also see focus as "in my own grid" whenever *any* table's
      // structure got relocated and focused -- reported directly: editing
      // one table near its column boundary jumped into a stale, unrelated
      // cell from a completely different table, whichever one's poll
      // interval happened to fire the reclaim. Back to strict sheetContainer
      // ancestry: real editing now goes through openCellEditor's own
      // rescue input (which never relies on this flag at all), so the
      // narrower relocation case this was covering is a much smaller loss
      // than cross-table interference.
      const inSpreadsheetStructure = target instanceof Element && sheetContainer.contains(target);
      setLastFocusWasInGrid(inSpreadsheetStructure);
      const inAnySpreadsheetGrid = target instanceof Element
        && (target.closest('.elabftw-spreadsheet-readonly-grid') !== null || inSpreadsheetStructure);
      document.body.classList.toggle('elabftw-spreadsheet-editing', inAnySpreadsheetGrid);
    };
    document.addEventListener('focusin', reclaimFocusHandler);
    suppressReclaimHandler = (event: PointerEvent): void => {
      const target = event.target;
      const withinEditingSurface = target instanceof Node
        && (host.contains(target) || (rescueInputEl !== null && rescueInputEl.contains(target)));
      if (!withinEditingSurface) setLastFocusWasInGrid(false);
    };
    document.addEventListener('pointerdown', suppressReclaimHandler, true);
    // No prior Ctrl/Cmd+Z handling existed for this overlay at all --
    // jspreadsheet's own document-level keydown listener was the only
    // thing ever reachable, dropping the same class of edits from its
    // history that cellUndoStack exists to work around (see
    // CellHistoryEntry's own comment, module scope, top of file).
    // Deliberately no fallback to jspreadsheet's own undo()/redo() once
    // this stack is exhausted -- see performCellUndo's own callers in
    // openSpreadsheetModal for why: that history reflects whatever few
    // operations happened to reach jspreadsheet's own model, not a
    // coherent continuation of the edits just undone, and jumped the
    // whole sheet to a confusing, unrelated structural state once
    // reached. Stopping once there's nothing left to undo is correct.
    // Scoped to this table's own host/rescue input via event.target --
    // with more than one spreadsheet on the page, every instance's own
    // copy of this listener sees every keydown, and only the one the
    // keystroke actually happened in should act on it.
    onUndoRedoKey = (event: KeyboardEvent): void => {
      const key = event.key.toLowerCase();
      if (!(event.ctrlKey || event.metaKey) || key !== 'z') return;
      const target = event.target;
      const withinThisOverlay = target instanceof Node
        && (host.contains(target) || (rescueInputEl !== null && rescueInputEl.contains(target)));
      if (!withinThisOverlay) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (event.shiftKey) {
        performCellRedo();
      } else {
        performCellUndo();
      }
    };
    document.addEventListener('keydown', onUndoRedoKey, true);
  }
  // Match the popup's type-to-edit path. Only the grid that owns the key
  // may start an edit: other inline tables can retain stale selections.
  // The library's hidden textarea is its keyboard sink, not a cell editor.
  const onDirectCellKey = (event: KeyboardEvent): void => {
    const target = event.target;
    if (!(target instanceof Element) || !sheetContainer.contains(target)
      || event.isComposing || event.ctrlKey || event.metaKey || event.altKey
      || (rescueInputEl && !rescueInputEl.hidden)) return;
    if ((target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement
      || (target instanceof HTMLElement && target.isContentEditable))
      && !target.classList.contains('jss_textarea')) return;
    // the grid's own current selection wins over the record, which a programmatic selection may have left stale
    const liveSelection = getMountedWorksheet(sheetContainer)?.getSelection?.();
    if (Array.isArray(liveSelection) && liveSelection.length >= 4 && liveSelection.slice(0, 4).every(value => Number.isInteger(value))) {
      lastKnownSelection = liveSelection.slice(0, 4) as CellRange;
    }
    if (!lastKnownSelection) return;
    if (event.key === 'Delete') {
      event.preventDefault();
      event.stopImmediatePropagation();
      clearSelectedCells(lastKnownSelection);
      return;
    }
    const [col, row, endCol, endRow] = lastKnownSelection;
    if (col !== endCol || row !== endRow) return;
    if (event.key === 'F2') {
      // Same as a double-click: edit the cell with its current content.
      event.preventDefault();
      event.stopImmediatePropagation();
      openCellEditor(col, row, String(rawDataMirror[row]?.[col] ?? ''), false);
      return;
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      // A second Enter, with the cell only selected: move down. In the last row it stays there: Enter never adds a row
      // (Add rows under the table, or the right-click menu, does)
      event.preventDefault();
      event.stopImmediatePropagation();
      const maxRow = rawDataMirror.length - 1;
      const mounted = getMountedWorksheet(sheetContainer);
      const nextRow = Math.min(row + 1, maxRow);
      mounted?.updateSelectionFromCoords?.(col, nextRow, col, nextRow);
      lastKnownSelection = [col, nextRow, col, nextRow];
      return;
    }
    const printable = event.key.length === 1;
    if (!printable && event.key !== 'Backspace') return;
    event.preventDefault();
    event.stopImmediatePropagation();
    const cell = sheetContainer.querySelector<HTMLElement>(`td[data-x="${col}"][data-y="${row}"]`);
    const wasEditing = cell?.classList.contains('editor') ?? false;
    const currentValue = String(rawDataMirror[row]?.[col] ?? '');
    const value = printable
      ? (wasEditing ? `${currentValue}${event.key}` : event.key)
      : event.key === 'Backspace' ? currentValue.slice(0, -1) : '';
    // The first key has already been inserted; leave a caret after it so
    // the next key appends, rather than selecting/replacing that first key.
    openCellEditor(col, row, value, false);
  };
  // Ctrl/Cmd+X: copy the selection, then clear it as Delete does (undoable, and the saved table loses it too)
  const onCutKey = (event: KeyboardEvent): void => {
    const target = event.target;
    if (!isCutKey(event) || !(target instanceof Element) || !sheetContainer.contains(target)
      || (rescueInputEl && !rescueInputEl.hidden)) return;
    if ((target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement
      || (target instanceof HTMLElement && target.isContentEditable))
      && !target.classList.contains('jss_textarea')) return;
    const liveSelection = getMountedWorksheet(sheetContainer)?.getSelection?.();
    const range = Array.isArray(liveSelection) && liveSelection.length >= 4 && liveSelection.slice(0, 4).every(Number.isInteger)
      ? liveSelection.slice(0, 4) as CellRange
      : lastKnownSelection;
    if (!range) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (copyForCut(sheetContainer)) clearSelectedCells(range);
  };
  if (editable) window.addEventListener('keydown', onCutKey, true);
  if (editable) window.addEventListener('keydown', onDirectCellKey, true);
  // Ctrl/Cmd+Shift+V pastes the clipboard transposed, with its top-left cell at the selected cell
  if (editable) {
    pageListenerRemovers.push(installTransposedPaste(host, () => {
      const mounted = getMountedWorksheet(sheetContainer);
      // the grid's own selection when it has one (a programmatic selection does not always reach lastKnownSelection)
      const live = mounted?.getSelection?.();
      const selection: CellRange | null = Array.isArray(live) && live.length >= 4 && live.slice(0, 4).every(Number.isInteger)
        ? live.slice(0, 4) as CellRange
        : lastKnownSelection;
      return mounted && selection
        ? { worksheet: mounted, col: Math.min(selection[0], selection[2]), row: Math.min(selection[1], selection[3]) }
        : null;
    }));
  }
  // The empty lettered columns beside the grid: pressing a grey cell adds the columns up to it. They stay while the table
  // is being worked in; the ones still empty are taken off once, when the next press lands outside the table.
  let pendingFiller: { baseCols: number } | null = null;
  // see the popup's fillerInserting: a column the person inserts or deletes makes the added columns real
  let fillerInserting = false;
  const settlePendingFiller = (): void => {
    const pending = pendingFiller;
    if (!pending) return;
    pendingFiller = null;
    commitRescueInput();
    commitFormulaInput();
    const mounted = getMountedWorksheet(sheetContainer);
    if (mounted) dropEmptyColumnsFrom(mounted, pending.baseCols, rawDataMirror);
  };
  listenOnDocument('pointerdown', event => {
    if (!pendingFiller) return;
    const scope = sheetContainer.closest<HTMLElement>('.elabftw-spreadsheet-editor-overlay, .elabftw-spreadsheet-readonly-view') ?? sheetContainer;
    if (event.target instanceof Node && scope.contains(event.target)) return;
    // the right-click menu is drawn outside the table but belongs to it: pressing one of its items (Delete row, Insert column...) is work in the
    // table, not a press elsewhere. It used to take the empty columns off, so a table lost columns when a menu item was used after a grey press.
    if (event.target instanceof Element && event.target.closest('.jcontextmenu, .jss_contextmenu')) return;
    settlePendingFiller();
  }, true);
  if (editable && !plateLocked) {
    // The empty lettered columns beside the grid: pressing one adds the columns up to it and selects that cell,
    // so typing there simply continues the sheet.
    setGridFillerActivator(sheetContainer, (targetCol, row) => {
      const mounted = getMountedWorksheet(sheetContainer);
      if (!mounted) return;
      commitRescueInput();
      commitFormulaInput();
      const currentCols = rawDataMirror.reduce((max, mirrorRow) => Math.max(max, mirrorRow.length), 0);
      const missing = Math.min(targetCol + 1, MAX_DIMENSION) - currentCols;
      if (missing > 0) {
        // typed values live only in the mirror until the grid is redrawn; the insert re-reads the worksheet
        flushMirrorIntoWorksheet(mounted);
        fillerInserting = true;
        try { mounted.insertColumn?.(missing, currentCols - 1, false); } finally { fillerInserting = false; }
        pendingFiller ??= { baseCols: currentCols };
      }
      const col = Math.min(targetCol, MAX_DIMENSION - 1);
      const sink = sheetContainer.querySelector<HTMLElement>('.jss_textarea');
      lastKnownSelection = [col, row, col, row];
      window.setTimeout(() => {
        mounted.updateSelectionFromCoords?.(col, row, col, row);
        lastKnownSelection = [col, row, col, row];
        sink?.focus({ preventScroll: true });
      }, 0);
    });
  }
  if (editable) {
    const sinkRescue = rescueSinkText(target => sheetContainer.contains(target), {
      singleCell: () => (lastKnownSelection && lastKnownSelection[0] === lastKnownSelection[2] && lastKnownSelection[1] === lastKnownSelection[3]
        ? [lastKnownSelection[0], lastKnownSelection[1]]
        : null),
      editorOpen: () => !!rescueInputEl && !rescueInputEl.hidden,
      open: (col, row, value) => openCellEditor(col, row, value, false),
    });
    listenOnDocument('input', sinkRescue.handleInput, true);
    listenOnDocument('compositionend', sinkRescue.handleCompositionEnd, true);
  }
  if (editable) {
    // Clicking a cell selects it, but in Chromium keyboard focus can stay in the
    // page editor from before (its old caret), so typing lands in the page text
    // instead of the selected cell. Pull focus into this grid on the press, the
    // same as the popup does. jspreadsheet's own handling still runs after it.
    sheetContainer.addEventListener('pointerdown', () => {
      if (sheetContainer.contains(document.activeElement)) return;
      // A cell is being edited in the rescue box (outside the grid): moving focus now would close it
      // before the click can insert a cell reference into a formula.
      if (rescueInputEl && !rescueInputEl.hidden && document.activeElement === rescueInputEl) return;
      const sink = sheetContainer.querySelector<HTMLElement>('.jss_textarea')
        ?? sheetContainer.querySelector<HTMLElement>('.jss_spreadsheet');
      releaseEditorFrameFocus();
      sink?.focus({ preventScroll: true });
    }, true);
  }
  if (editable) {
    // Commit the stable editor before jspreadsheet handles a click on a
    // different cell. Because commitRescueInput() no longer redraws the
    // worksheet, the original pointer event remains valid and jspreadsheet
    // can update its selection normally on the very first click.
    sheetContainer.addEventListener('pointerdown', event => {
      if (!rescueInputEl || rescueInputEl.hidden
        || rescueInputCol === null || rescueInputRow === null
        || !(event.target instanceof Element)) return;
      const targetCell = event.target.closest<HTMLElement>('td[data-x][data-y]');
      if (!targetCell) {
        // a column header or resize handle: it never moves focus off the editor box by itself, and the resize
        // that follows used to run while the typed text was still uncommitted
        commitRescueInput();
        return;
      }
      const targetCol = Number.parseInt(targetCell.dataset.x ?? '', 10);
      const targetRow = Number.parseInt(targetCell.dataset.y ?? '', 10);
      if (targetCol === rescueInputCol && targetRow === rescueInputRow) return;
      // A cell click while the caret follows `=`, an operator or an open
      // function is a formula-reference selection, not navigation away
      // from the editing cell. Leave the rescue editor open so the
      // mousedown formula-selection handler can insert/drag that range.
      const selectionStart = rescueInputEl.selectionStart ?? rescueInputEl.value.length;
      const formulaBeforeCaret = rescueInputEl.value.slice(0, selectionStart).trimStart();
      const expectsCellReference = /^=\s*$/.test(formulaBeforeCaret)
        || /[+\-*/(,;]\s*$/.test(formulaBeforeCaret);
      if (expectsCellReference) return;
      commitRescueInput();
    }, true);
  }
  // Belt-and-braces for the same gap: a live trace showed Firefox not
  // always dispatching a 'focusin' event at all for the implicit "focused
  // element was removed from the DOM, so focus falls back to <body>" case
  // -- when that happens, reclaimFocusHandler above (which only ever runs
  // *in response to* a focusin event) never fires, and focus is left on
  // <body> until the user happens to click something themselves. Polling
  // document.activeElement directly doesn't depend on that event firing at
  // all. A short interval, not a MutationObserver on the cell editor
  // specifically: jspreadsheet recreates that element under a new,
  // unpredictable reference each time, so there is no single stable node
  // to observe.
  if (!editable) {
    const toggleCollapsed = (): void => {
      const collapsed = sheetContainer.hidden = !sheetContainer.hidden;
      toggleIcon.className = collapsed ? 'fas fa-chevron-right' : 'fas fa-chevron-down';
    };
    toggleBar.addEventListener('click', toggleCollapsed);
    toggleBar.addEventListener('keydown', event => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        toggleCollapsed();
      }
    });
  } else {
    toggleBar.style.cursor = 'default';
  }

  // jspreadsheet-ce v5 creates worksheets asynchronously: onload can fire
  // before the `data` supplied above has actually been rendered into the
  // DOM (see the identical caveat/retry loop in openSpreadsheetModal's own
  // mount code). Without retrying, this grid can render fully empty --
  // visually indistinguishable from the table having just vanished.
  const firstValue = String(displayValues[0]?.[0] ?? '');
  let hydrationConfirmed = false;
  const looksHydrated = (): boolean => {
    if (!sheetContainer.isConnected) return true; // replaced/removed meanwhile -- stop retrying
    const bodyRows = sheetContainer.querySelectorAll('.jss_worksheet tbody tr').length;
    if (bodyRows < rows) return false;
    if (firstValue === '') return true;
    const firstCell = sheetContainer.querySelector('.jss_worksheet tbody tr td[data-x][data-y]');
    return (firstCell?.textContent ?? '') === firstValue;
  };
  // jspreadsheet-ce's own tableOverflow wrapper (.jss_content, used here
  // since view mode passes tableHeight/tableWidth: '100%') sets its own
  // max-height inline to that exact percentage -- with no allowance for a
  // horizontal scrollbar it ends up needing, which then renders over the
  // last row's own bottom edge rather than the box growing to fit it.
  // Converts that percentage into the equivalent pixel figure (via
  // getBoundingClientRect(), the actual rendered size) and grows it by
  // the scrollbar's own measured thickness -- a CSS-only fix (e.g. extra
  // padding) can't help here since max-height caps the *total*, silently
  // absorbing anything added alongside it.
  const reserveRoomForHorizontalScrollbar = (): void => {
    if (editable) return;
    const jssContent = sheetContainer.querySelector('.jss_content') as HTMLElement | null;
    if (!jssContent) return;
    const scrollbarHeight = jssContent.offsetHeight - jssContent.clientHeight;
    if (scrollbarHeight <= 0) return;
    const currentHeight = jssContent.getBoundingClientRect().height;
    jssContent.style.maxHeight = `${currentHeight + scrollbarHeight}px`;
  };

  const hydrateUntilReady = (worksheet: JssInstance, attempt = 0): void => {
    if (!sheetContainer.isConnected) return;
    // Reaching an interactive cell editor proves that jspreadsheet finished
    // mounting, even if the first-cell text comparison below differs (for
    // example because a formula is showing its computed result). Never let
    // a delayed initialization retry call setData() over a live edit: that
    // redraw removes the native input and makes typing appear to stop at an
    // arbitrary character/column boundary. Keep this confirmation sticky so
    // closing the editor cannot allow a later retry to restore stale initial
    // data over the value the user just entered.
    if (sheetContainer.querySelector('td.editor input, td.editor textarea, td.editor [contenteditable="true"]')) {
      hydrationConfirmed = true;
    }
    if (hydrationConfirmed || looksHydrated() || attempt >= 30) {
      const firstFit = !hydrationConfirmed;
      hydrationConfirmed = true;
      applyCoordinateHeaderDimensions(sheetContainer, appearance);
      applyCoordinateHeaderStyle(sheetContainer, appearance);
      applySpreadsheetRowHeights(sheetContainer, worksheet, rowHeights);
      applySpreadsheetColWidths(sheetContainer, worksheet, colWidths);
      matchHeaderRowToDataRows(sheetContainer, appearance);
      syncFrameToRealColumns();
      applyCellClipHeights(sheetContainer, manuallyResizedRows);
      window.requestAnimationFrame(reserveRoomForHorizontalScrollbar);
      // the grid is sized and styled: a view page that kept the host hidden until now can show it (see activateLazySpreadsheetViews)
      if (firstFit) host.dispatchEvent(new CustomEvent('elabftw-spreadsheet-fitted'));
      if (options.initialSelection) {
        const { col, row } = options.initialSelection;
        try {
          worksheet?.updateSelectionFromCoords?.(col, row, col, row);
        } catch {
          // selection is a convenience only
        }
        // A programmatic selection does not reliably fire onselection, and
        // onDirectCellKey needs this to route the first keystrokes into the
        // stable editor. Without it, typing right after a spreadsheet is
        // inserted lands in jspreadsheet's own editor and stops at the column width.
        lastKnownSelection = [col, row, col, row];
        options.initialSelection = undefined;
        // Selecting a cell adds the fill handle and can make the grid's
        // horizontal scrollbar appear. Nothing else is happening on the
        // page after a click, so ask the overlay to re-measure itself now
        // (and again once it has settled) instead of keeping its old height.
        const resync = (): void => {
          window.dispatchEvent(new CustomEvent('elabftw-spreadsheet-resync'));
        };
        resync();
        window.requestAnimationFrame(() => {
          resync();
          window.setTimeout(resync, 300);
        });
      }
      return;
    }
    try {
      worksheet?.setData?.(displayValues);
      worksheet?.setStyle?.(styles);
    } catch {
      // fall through to retry below
    }
    window.setTimeout(() => hydrateUntilReady(worksheet, attempt + 1), Math.min(250, 15 + (attempt * 10)));
  };

  // Debounced: onChange can fire on every keystroke (onchange) or drag
  // frame (onresizerow/onresizecolumn) -- only the settled result after a
  // short pause is worth reacting to (e.g. rewriting the real table). The
  // formula repaint below is NOT debounced -- jspreadsheet itself never
  // evaluates "=SUM(...)" (parseFormulas:false; this module computes
  // formulas itself elsewhere too, see spreadsheetToHTML), so without an
  // immediate repaint here a formula cell would just show its own raw
  // text while editing, only resolving to a value once the debounced
  // onChange eventually lands.
  let changeTimer: ReturnType<typeof setTimeout> | null = null;
  // The most recently computed (not yet committed) state, so destroy()
  // below can flush it synchronously instead of just cancelling the
  // pending timeout -- otherwise scrolling away (tearing this grid down
  // for virtualization, see SpreadsheetExtension.ts) within the 500ms
  // debounce window would silently drop the last edit.
  let pendingChange: SpreadsheetData | null = null;
  // Mirrors openSpreadsheetModal's own updateRawDataMirrorCell(): jspreadsheet
  // reports a cell's change twice (onbeforechange with the value about to
  // be applied, then onchange after it's applied), and can quietly repaint
  // a formula cell to its own computed result shortly after -- which would
  // otherwise arrive here indistinguishable from a genuine edit replacing
  // the formula with that same plain value. preserveRenderedFormula skips
  // exactly that: a write that looks like nothing more than the current
  // formula's own computed result reappearing, while still a cell's
  // *first* value (typed while still in the "editor" class, before
  // anything could have been computed yet) or any value that doesn't match
  // go through untouched.
  const updateRawDataMirrorCell = (
    col: number,
    row: number,
    value: CellValue,
    preserveRenderedFormula = true,
  ): void => {
    if (!Number.isInteger(col) || !Number.isInteger(row) || col < 0 || row < 0) return;
    const mirrorRows = Math.max(rawDataMirror.length, row + 1);
    const mirrorCols = Math.max(
      rawDataMirror.reduce((max, r) => Math.max(max, r.length), 0),
      col + 1,
    );
    rawDataMirror = resizeData(rawDataMirror, mirrorRows, mirrorCols);
    const currentValue = rawDataMirror[row][col];
    if (preserveRenderedFormula
      && typeof currentValue === 'string'
      && currentValue.trimStart().startsWith('=')
      && !(typeof value === 'string' && value.trimStart().startsWith('='))
    ) {
      const result = evaluateFormula(currentValue, rawDataMirror, col, row);
      if (value === '#ERROR' || (result !== undefined && String(value) === String(result))) return;
    }
    if (typeof value === 'string' && value.trimStart().startsWith('=')) hasAnyFormulaCell = true;
    rawDataMirror[row][col] = value;
  };

  let disposed = false;
  const repaintQueue = createSpreadsheetRepaintQueue(() => {
    if (disposed) return;
    // Skipping this entirely for a table with no formulas at all removes a
    // full grid walk (every cell, every repaint) that would otherwise just
    // confirm there's nothing to do -- hasAnyFormulaCell never understates
    // (see its own comment), so a real formula is never left unevaluated.
    if (hasAnyFormulaCell) renderFormulaResults(sheetContainer, rawDataMirror);
    applyCellClipHeights(sheetContainer, manuallyResizedRows);
  }, {
    requestFrame: callback => window.requestAnimationFrame(callback),
    cancelFrame: id => window.cancelAnimationFrame(id),
    setTimer: (callback, delay) => window.setTimeout(callback, delay),
    clearTimer: id => window.clearTimeout(id),
  });
  const notifyFromMirror = (repaintFormulas = true): void => {
    if (disposed) return;
    const data = rawDataMirror;
    // jspreadsheet repaints the cell itself asynchronously after onchange
    // (e.g. when its own edit box closes) -- a single immediate repaint
    // here can get overwritten right back to the raw "=..." text by that
    // later repaint. Match openSpreadsheetModal's own staggered retries.
    if (repaintFormulas) {
      // applyCellClipHeights alongside renderFormulaResults, on the same
      // staggered retries -- jspreadsheet can re-render a cell's own
      // content asynchronously after this point (e.g. replacing a formula
      // with its computed result), which wipes out that cell's clip
      // wrapper the same way editing it does; re-wrapping on each retry
      // keeps it from silently reverting to full (unclipped) height until
      // whatever the next settle happens to be.
      repaintQueue.schedule();
    } else {
      applyCellClipHeights(sheetContainer, manuallyResizedRows);
    }
    if (!options.onChange) return;
    const nextRows = data.length;
    const nextCols = data.reduce((max: number, row: unknown[]) => Math.max(max, row?.length ?? 0), 0);
    const liveRowHeights = readRenderedRowHeights(sheetContainer, false);
    const liveColWidths = readRenderedColWidths(sheetContainer);
    // getStyle() is jspreadsheet-ce's own live cellName->style map, kept
    // up to date by the cell-format toolbar's setStyle() calls below --
    // without reading it back here, any of those changes would be
    // silently dropped from what actually gets committed/saved, since
    // this object would otherwise still only ever carry the *original*
    // cellStyles this host was first built with.
    const liveCellStyles = getMountedWorksheet(sheetContainer)?.getStyle?.() as CellStyles | undefined;
    const next = normalizeSpreadsheetData({
      ...extracted,
      data,
      displayData: applyFormulaResults(data, data),
      rows: nextRows,
      cols: nextCols,
      rowHeights: { ...(extracted.rowHeights ?? {}), ...(liveRowHeights ?? {}) },
      colWidths: { ...(extracted.colWidths ?? {}), ...(liveColWidths ?? {}) },
      cellStyles: liveCellStyles ?? extracted.cellStyles,
    });
    // The overlay's own width is capped at this on every animation frame
    // (see syncOverlayPositions in SpreadsheetExtension.ts) -- computed
    // once at mount from the *original* column count/widths, it never
    // grew to admit a column inserted afterward, capping the overlay back
    // down to its old width instead of "instantly" widening for it. Keep
    // it in step with whatever the grid's columns currently are.
    if (editable) {
      host.dataset.viewModeWidth = String(
        computeNaturalTableWidth(next.cols ?? nextCols, next.colWidths ?? {}, appearance.rowIndexWidth),
      );
    }
    pendingChange = next;
    if (changeTimer) window.clearTimeout(changeTimer);
    changeTimer = window.setTimeout(() => {
      changeTimer = null;
      pendingChange = null;
      options.onChange?.(next);
    }, 500);
  };

  // A cell commit: onbeforechange below has already run first (with the
  // *proposed* value, and the guard off while still actively editing) --
  // updateRawDataMirrorCell here (guard on, its default) is what actually
  // catches jspreadsheet reporting a formula's own computed result as if
  // it were a fresh edit replacing the formula.
  const notifyChange = (
    _changedWorksheet: JssInstance,
    _cell: HTMLElement,
    changedCol: number,
    changedRow: number,
    newValue: CellValue,
  ): void => {
    // hydrateUntilReady's own setData()/setStyle() retries (mount only,
    // see its own comment on why it retries at all) can each trigger
    // jspreadsheet's onchange callback per cell as it (re-)populates the
    // grid with data this host was *already* built from -- genuine as far
    // as jspreadsheet is concerned, but not an actual edit, since
    // rawDataMirror already reflects the exact same values from its own
    // initialization above. Committing each one anyway pushed a separate
    // undo level per retry, on top of the paste's own -- reported as
    // needing 3+ Ctrl+Z presses to remove a table that was just pasted in
    // a single action.
    if (!hydrationConfirmed) return;
    updateRawDataMirrorCell(changedCol, changedRow, newValue);
    growUntouchedColumnToFit(_cell, changedCol);
    notifyFromMirror();
  };
  // Row/column insert, delete and resize: no single cell/value to reconcile
  // against the mirror -- jspreadsheet's own model is trusted wholesale for
  // the new shape, same as openSpreadsheetModal's syncMountedDimensions.
  // Rows or columns were added or removed: the overlay's height has to be measured again at once (the editor's
  // layout loop only re-measures after certain events, so the grid used to stay a little short for a moment, with
  // the Add rows bar covering the last row), and once more shortly after, when the new rows have been drawn.
  const requestOverlayRelayout = (): void => {
    const relayout = (): void => { window.dispatchEvent(new Event('elabftw-spreadsheet-layout')); };
    window.setTimeout(relayout, 0);
    window.setTimeout(relayout, 250);
    window.setTimeout(relayout, 800);
  };
  const notifyStructuralChange = (changedWorksheet: JssInstance, resizedRow?: number): void => {
    // applyCellClipHeights (in notifyFromMirror's own repaint below) only
    // ever caps a row explicitly recorded here -- a row jspreadsheet
    // renders at its own generic, unresized default has no entry, and
    // stays completely uncapped/natural, same as any plain cell always
    // has (see manuallyResizedRows' own comment at its declaration).
    // Read right now, straight off the DOM -- jspreadsheet's own mouseup
    // handler (or setHeight(), for autofit) has *just* set the row's real
    // style.height, immediately before dispatching onresizerow, so this
    // is the one moment that value is guaranteed fresh and correct.
    if (typeof resizedRow === 'number') {
      const resizedRowEl = sheetContainer.querySelectorAll<HTMLElement>('.jss_worksheet > tbody > tr')[resizedRow];
      const newHeight = resizedRowEl
        ? Number.parseFloat(resizedRowEl.style.height || resizedRowEl.getAttribute('height') || '')
        : NaN;
      if (Number.isFinite(newHeight)) manuallyResizedRows.set(resizedRow, newHeight);
    }
    // Anything typed through the editor box exists only in rawDataMirror until the grid is redrawn (see
    // commitRescueInput), so replacing the mirror with the worksheet's own data wipes it. A resize or an autofit
    // moves no cell: when the grid has the same shape as the mirror, the mirror stays as it is. Inserts and deletes
    // flush the mirror into the worksheet first (onbefore* handlers), so rebuilding from the worksheet is safe there.
    const liveData = changedWorksheet?.getData?.();
    const liveCols = Array.isArray(liveData) ? liveData.reduce((max: number, row: unknown[]) => Math.max(max, row?.length ?? 0), 0) : 0;
    const mirrorCols = rawDataMirror.reduce((max, row) => Math.max(max, row.length), 0);
    const nothingMoved = Array.isArray(liveData) && liveData.length === rawDataMirror.length && liveCols === mirrorCols;
    if (Array.isArray(liveData) && !nothingMoved) {
      const rows = liveData.length;
      const cols = liveCols;
      rawDataMirror = resizeData(liveData, rows, cols);
      // A row/column insert or delete replaces rawDataMirror wholesale
      // (rather than a single tracked cell), so hasAnyFormulaCell can't be
      // updated incrementally here the way updateRawDataMirrorCell does --
      // rescan the (usually small, now-current) grid instead.
      hasAnyFormulaCell = rawDataMirror.some(
        row => row.some(value => typeof value === 'string' && value.trimStart().startsWith('=')),
      );
    }
    notifyFromMirror();
  };

  // jspreadsheet's own row/column insert (Enter past the last row, Tab or
  // Right-arrow past the last column, or its context menu) creates bare
  // <tr>/<td> elements with none of this sheet's own appearance styling
  // applied -- every other cell gets that from spreadsheetToHTML()/the
  // initial mount, neither of which a live jspreadsheet-internal insert
  // touches. Reported directly: a row or column added this way looked
  // completely different from the rest of the table. Deferred so the new
  // cells actually exist in the DOM by the time this runs, and reads
  // dimensions from the live worksheet directly rather than through
  // rawDataMirror (notifyStructuralChange above updates that synchronously,
  // so it would work too, but re-reading independently here doesn't
  // depend on call order between the two).
  const styleNewlyInsertedRow = (changedWorksheet: JssInstance, inserted?: unknown): void => {
    window.setTimeout(() => {
      const currentData = changedWorksheet?.getData?.();
      if (!Array.isArray(currentData) || currentData.length === 0) return;
      const cols = currentData.reduce((max: number, row: unknown[]) => Math.max(max, row?.length ?? 0), 0);
      const styledCells: Array<{ col: number; row: number }> = [];
      insertedIndexes(inserted, 'row', currentData.length - 1).forEach(newRow => {
        for (let col = 0; col < cols; col++) {
          const cell = sheetContainer.querySelector<HTMLElement>(`td[data-x="${col}"][data-y="${newRow}"]`);
          if (!cell) continue;
          cell.style.cssText = getAppearanceCellStyle(appearance, col, newRow);
          inheritCellAlignment(sheetContainer, cell, col, newRow > 0 ? newRow - 1 : newRow + 1);
          styledCells.push({ col, row: newRow });
        }
        inheritRowHeaderStyle(sheetContainer, newRow);
      });
      addInsertedCellStyles(lastInlineStructure, sheetContainer, styledCells);
      // the change was reported before these cells took their look: report it again, or the saved table keeps the library's left alignment
      notifyFromMirror(false);
    }, 0);
  };
  const styleNewlyInsertedColumn = (changedWorksheet: JssInstance, inserted?: unknown): void => {
    window.setTimeout(() => {
      const currentData = changedWorksheet?.getData?.();
      if (!Array.isArray(currentData) || currentData.length === 0) return;
      const rows = currentData.length;
      const lastCol = currentData.reduce((max: number, row: unknown[]) => Math.max(max, row?.length ?? 0), 0) - 1;
      const styledCells: Array<{ col: number; row: number }> = [];
      insertedIndexes(inserted, 'column', lastCol).forEach(newCol => {
        for (let row = 0; row < rows; row++) {
          const cell = sheetContainer.querySelector<HTMLElement>(`td[data-x="${newCol}"][data-y="${row}"]`);
          if (!cell) continue;
          cell.style.cssText = getAppearanceCellStyle(appearance, newCol, row);
          inheritCellAlignment(sheetContainer, cell, newCol > 0 ? newCol - 1 : newCol + 1, row);
          styledCells.push({ col: newCol, row });
        }
      });
      addInsertedCellStyles(lastInlineStructure, sheetContainer, styledCells);
      notifyFromMirror(false);
    }, 0);
  };

  const activeEditorCellStyles = new WeakMap<HTMLElement, {
    overflow: string;
    position: string;
    zIndex: string;
  }>();

  installWellPlateHeaders(sheetContainer, () => extracted.kind);
  const formulaPasteShift = createFormulaPasteShift();
  // The grid's own paste takes the clipboard's text only. The cell formatting that travels in the clipboard's HTML table
  // (a bold cell copied from this grid, from the popup or from another page) is applied right after it, in the same
  // undo step as the values.
  let pasteStyleChanges: CellHistoryEntry = [];
  let pasteHtmlTable: ClipboardTable | null = null;
  let pasteOrigin: { x: number; y: number; values: string[][] } | null = null;
  if (editable) {
    sheetContainer.addEventListener('paste', event => {
      pasteHtmlTable = null;
      const target = event.target;
      // text pasted into a cell that is being typed in is just text
      if (target instanceof Element && target.closest('.jss_worksheet td.editor')) return;
      const html = event.clipboardData?.getData('text/html') ?? '';
      pasteHtmlTable = html ? parseClipboardHtmlTable(html) : null;
    }, true);
  }
  const applyPastedStyles = (): void => {
    const table = pasteHtmlTable;
    const origin = pasteOrigin;
    pasteHtmlTable = null;
    pasteOrigin = null;
    if (!origin) return;
    if (!table || !table.cellStyles) {
      // No HTML came with the paste (the grid's Paste menu entry reads the clipboard as text): when the text is what the last
      // copy in a grid put on the clipboard, the look of that copy is pasted with it.
      const copied = lastGridCopy;
      const height = copied?.shown.length ?? 0;
      const width = copied?.shown[0]?.length ?? 0;
      if (!copied?.styles || height === 0 || width === 0) return;
      const sameText = origin.values.every((line, row) => line.every((value, col) => (
        value.trim() === (copied.shown[row % height]?.[col % width] ?? '').trim()
      )));
      if (!sameText) return;
      origin.values.forEach((line, row) => line.forEach((_value, col) => {
        const cell = sheetContainer.querySelector<HTMLElement>(`td[data-x="${origin.x + col}"][data-y="${origin.y + row}"]`);
        if (!cell) return;
        const before = cell.getAttribute('style') ?? '';
        const after = mergePastedCellStyle(before || undefined, copied.styles?.[row % height]?.[col % width] || undefined) ?? '';
        if (after === before) return;
        if (after) cell.setAttribute('style', after);
        else cell.removeAttribute('style');
        pasteStyleChanges.push({ col: origin.x + col, row: origin.y + row, oldValue: '', newValue: '', style: true, oldStyle: before, newStyle: after });
      }));
      return;
    }
    const sourceHeight = table.data.length;
    const sourceWidth = table.data.reduce((widest, line) => Math.max(widest, line.length), 0);
    if (sourceHeight === 0 || sourceWidth === 0) return;
    // only when the HTML is the same copy as the text that was pasted
    const sameCopy = origin.values.every((line, row) => line.every((value, col) => (
      value.trim() === String(table.data[row % sourceHeight]?.[col % sourceWidth] ?? '').trim()
    )));
    if (!sameCopy) return;
    origin.values.forEach((line, row) => line.forEach((_value, col) => {
      const cell = sheetContainer.querySelector<HTMLElement>(`td[data-x="${origin.x + col}"][data-y="${origin.y + row}"]`);
      if (!cell) return;
      const before = cell.getAttribute('style') ?? '';
      const pasted = table.cellStyles?.[`${colLabel(col % sourceWidth)}${(row % sourceHeight) + 1}`];
      const after = mergePastedCellStyle(before || undefined, pasted) ?? '';
      if (after === before) return;
      if (after) cell.setAttribute('style', after);
      else cell.removeAttribute('style');
      pasteStyleChanges.push({ col: origin.x + col, row: origin.y + row, oldValue: '', newValue: '', style: true, oldStyle: before, newStyle: after });
    }));
  };
  const pasteUndo = createPasteUndoRecorder(
    () => (col, row) => String(rawDataMirror[row]?.[col] ?? ''),
    changes => {
      pushCellHistoryEntry([...changes, ...pasteStyleChanges]);
      pasteStyleChanges = [];
    },
  );
  const stopTrackingJssListeners = startTrackingGlobalListeners();
  pinCurrentWorksheet(sheetContainer);
  (jspreadsheet as unknown as JssFactory)(sheetContainer, {
    worksheets: [{
      data: displayValues,
      minDimensions: [cols, rows],
      rows: Array.from({ length: rows }, (_, row) => (
        rowHeights[String(row)] ? { height: rowHeights[String(row)] } : {}
      )),
      columns: Array.from({ length: cols }, (_, col) => (
        colWidths[String(col)] ? { align: 'left', width: colWidths[String(col)] } : { align: 'left' }
      )),
      style: styles,
      // A read-only view (view page) fills whatever CSS space it's given --
      // '100%' of its container is correct there. An editable overlay
      // (TinyMCE editor) is sized *from* its own natural content instead
      // (see syncOverlayPositions in SpreadsheetExtension.ts, which reads
      // scrollWidth/scrollHeight every frame), so forcing a percentage
      // here would just have it fill whatever transient size the
      // container happened to have at mount, defeating that measurement.
      tableOverflow: !editable,
      ...(editable ? {} : { tableWidth: '100%', tableHeight: '100%' }),
      editable,
      allowInsertRow: editable && !plateLocked,
      allowInsertColumn: editable && !plateLocked,
      allowDeleteRow: editable && !plateLocked,
      allowDeleteColumn: editable && !plateLocked,
      rowResize: editable,
      columnSorting: false,
      selectionCopy: true,
      allowUndo: editable,
    }],
    parseFormulas: false,
    onload: (instance: JssInstance): void => {
      hydrateUntilReady(getMountedWorksheet(sheetContainer, instance));
    },
    ...(editable ? {
      onbeforepaste: (changedWorksheet: JssInstance, data: Array<Array<{ value?: unknown }>>, x: number, y: number): unknown => {
        // the grid hands the position over as text ("1"): `x + col` would join it instead of adding
        const pasteX = Number(x);
        const pasteY = Number(y);
        pasteUndo.before(data, pasteX, pasteY);
        pasteOrigin = Array.isArray(data)
          ? { x: pasteX, y: pasteY, values: data.map(line => line.map(cell => String(cell?.value ?? ''))) }
          : null;
        return formulaPasteShift.onbeforepaste(changedWorksheet, data, pasteX, pasteY);
      },
      onpaste: (): void => {
        applyPastedStyles();
        pasteUndo.after();
        // formatting alone (the same values pasted over themselves) is a step of its own
        if (pasteStyleChanges.length > 0) {
          pushCellHistoryEntry(pasteStyleChanges);
          pasteStyleChanges = [];
        }
        notifyFromMirror();
      },
      onbeforechange: (
        changedWorksheet: JssInstance,
        cell: HTMLElement,
        changedCol: number,
        changedRow: number,
        value: CellValue,
      ): CellValue => {
        if (fillDragSource && (changedCol !== fillDragSource.col || changedRow !== fillDragSource.row)) {
          const sourceValue = rawDataMirror[fillDragSource.row]?.[fillDragSource.col];
          if (typeof sourceValue === 'string' && sourceValue.trimStart().startsWith('=')) {
            value = shiftFormulaReferences(
              sourceValue,
              changedCol - fillDragSource.col,
              changedRow - fillDragSource.row,
            );
          }
        }
        updateRawDataMirrorCell(changedCol, changedRow, value, !cell?.classList?.contains('editor'));
        // notifyFromMirror() (debounced internally, see its own comment)
        // was previously only called from onchange/oneditionend -- both
        // fire on a *clean* commit (Enter, Tab, clicking another cell).
        // jspreadsheet can instead abruptly destroy and recreate its own
        // cell-edit input while the user is still typing (most visibly as
        // content nears the column's own width -- see
        // reclaimFocusHandler's own comment), which never fires either:
        // the edit is simply abandoned rather than committed, and
        // whatever had only ever reached the in-memory mirror here (not
        // yet pushed out to the actually-saved content) was silently
        // lost. Calling it here too means every keystroke's value is
        // already on its way to being saved continuously, not just the
        // one a clean commit happens to catch.
        notifyFromMirror();
        // Confirmed via a live MutationObserver trace: the real table DOES
        // end up with the correct value (the write-back above works), but
        // jspreadsheet's own *visual* grid can still show the cell as
        // empty/stale -- returning `value` here is normally enough for
        // jspreadsheet to apply it to its own model itself, but that never
        // happens when the abrupt destroy-and-recreate above interrupts
        // its own commit sequence before it gets there. Explicitly setting
        // it on the worksheet too (deferred one tick, so this doesn't
        // recurse back into this same onbeforechange while it's still
        // running) keeps what's on screen in step with what's already
        // been correctly saved, the same fix already applied to the
        // formula bar's own live-update case above.
        // Never call setValue while jspreadsheet's native input is still in
        // this cell. setValue redraws the cell and removes that input from
        // the DOM, which made typing stop as soon as a mid-edit change took
        // this path (most visibly around the original column boundary).
        // onbeforechange has already copied the value into rawDataMirror and
        // queued persistence above; jspreadsheet applies the visual value on
        // its own clean close. Only repair a stale visual cell after its
        // editor has genuinely gone away.
        // Do not schedule a second setValue() repair here. The callback can
        // run after jspreadsheet has replaced its row records, causing the
        // stale `records[row]` crash and stealing focus/selection from the
        // next cell. onbeforechange already updated the authoritative raw
        // mirror and queued persistence; the grid owns its own visual
        // commit, while the stable rescue editor updates its cell directly.
        return value;
      },
      onchange: notifyChange,
      oneditionstart: (): void => {
        document.body.dataset.spreadsheetCellEditing = 'true';
      },
      oncreateeditor: (
        _editingWorksheet: JssInstance,
        cell: HTMLElement,
        editingCol: number,
        editingRow: number,
      ): void => {
        // Jspreadsheet can temporarily move/replace its editor while text
        // reaches a cell boundary. Mark the whole editing lifetime rather
        // than relying on the input's current DOM ancestry, so application
        // shortcuts remain disabled throughout.
        document.body.dataset.spreadsheetCellEditing = 'true';
        lastEditingCol = editingCol;
        lastEditingRow = editingRow;
        nativeCellEdit = {
          col: editingCol, row: editingRow,
          oldValue: String(rawDataMirror[editingRow]?.[editingCol] ?? ''),
        };
        // jspreadsheet-ce 5 passes null as the documented `input` callback
        // argument even for its default text editor. It has already appended
        // the real control to the cell before dispatching oncreateeditor, so
        // resolve it from there instead.
        const editorControl = cell.querySelector<HTMLElement>('input, textarea, [contenteditable="true"]');
        if (editorControl) {
          activeEditorCellStyles.set(cell, {
            overflow: cell.style.overflow,
            position: cell.style.position,
            zIndex: cell.style.zIndex,
          });
          const initialWidth = Math.max(1, cell.getBoundingClientRect().width - 2);
          cell.style.overflow = 'visible';
          cell.style.position = 'relative';
          cell.style.zIndex = '3';
          editorControl.style.boxSizing = 'border-box';
          editorControl.style.left = '0';
          editorControl.style.maxWidth = 'none';
          editorControl.style.position = 'absolute';
          editorControl.style.top = '0';
          editorControl.style.zIndex = '4';
          if (editorControl instanceof HTMLTextAreaElement) editorControl.wrap = 'off';

          // Let the temporary editor overlay adjacent cells as text grows,
          // like Excel, without changing the underlying column width. The
          // scrollWidth is the full text width even when the visible input
          // has reached the original cell boundary.
          const fitEditorToContent = (): void => {
            editorControl.style.width = `${Math.max(initialWidth, editorControl.scrollWidth + 4)}px`;
          };
          fitEditorToContent();
          editorControl.addEventListener('input', fitEditorToContent);
        }
        editorControl?.addEventListener('input', () => {
          const value = editorControl instanceof HTMLInputElement || editorControl instanceof HTMLTextAreaElement
            ? editorControl.value
            : editorControl.textContent ?? '';
          updateRawDataMirrorCell(editingCol, editingRow, value, false);
          if (formulaEditingCell?.col === editingCol && formulaEditingCell.row === editingRow && formulaInputEl) {
            formulaInputEl.value = value;
            // This reflects a grid edit in the bar, not a bar edit waiting
            // to be committed back over the grid.
            formulaInputDirty = false;
          }
        });
      },
      // openSpreadsheetModal wires this too, alongside onchange, not as a
      // pure duplicate: it's what fires when the native double-click-to-
      // edit-a-cell editor actually closes, an extra, later repaint pass
      // this needed just as much for a formula typed directly into a
      // cell (rather than through the formula bar's own setValue() call)
      // to reliably still show its computed result instead of the raw
      // "=..." text.
      oneditionend: (
        changedWorksheet: JssInstance,
        cell: HTMLElement,
        changedCol: number,
        changedRow: number,
        editorValue: CellValue,
      ): void => {
        delete document.body.dataset.spreadsheetCellEditing;
        // A normal Enter commit is not an interrupted edit. Do not let
        // the focus recovery poll reopen the editor after it closes.
        lastEditingCol = null;
        lastEditingRow = null;
        setLastFocusWasInGrid(false);
        const originalCellStyle = activeEditorCellStyles.get(cell);
        if (originalCellStyle) {
          cell.style.overflow = originalCellStyle.overflow;
          cell.style.position = originalCellStyle.position;
          cell.style.zIndex = originalCellStyle.zIndex;
          activeEditorCellStyles.delete(cell);
        }
        notifyChange(changedWorksheet, cell, changedCol, changedRow, editorValue);
        // Native inputs update the mirror on every keystroke, so comparing
        // the mirror at blur cannot recover the pre-edit value. Retain it
        // from editor creation and record one action when the edit closes.
        if (nativeCellEdit?.col === changedCol && nativeCellEdit.row === changedRow) {
          const newValue = String(rawDataMirror[changedRow]?.[changedCol] ?? '');
          if (nativeCellEdit.oldValue !== newValue) {
            pushCellHistoryEntry([{ ...nativeCellEdit, newValue }]);
          }
          nativeCellEdit = null;
        }
      },
      onbeforeinsertrow: (changedWorksheet: JssInstance, rows?: unknown): void => beginInlineStructure(changedWorksheet, 'row', 'insert', rows),
      onbeforeinsertcolumn: (changedWorksheet: JssInstance, columns?: unknown): void => beginInlineStructure(changedWorksheet, 'col', 'insert', columns),
      onbeforedeleterow: (changedWorksheet: JssInstance, rows?: unknown): void => beginInlineStructure(changedWorksheet, 'row', 'delete', rows),
      onbeforedeletecolumn: (changedWorksheet: JssInstance, columns?: unknown): void => beginInlineStructure(changedWorksheet, 'col', 'delete', columns),
      oninsertrow: (changedWorksheet: JssInstance, inserted?: unknown): void => {
        finishInlineStructure(changedWorksheet);
        notifyStructuralChange(changedWorksheet);
        styleNewlyInsertedRow(changedWorksheet, inserted);
        requestOverlayRelayout();
      },
      oninsertcolumn: (changedWorksheet: JssInstance, inserted?: unknown): void => {
        if (!fillerInserting) pendingFiller = null;
        finishInlineStructure(changedWorksheet);
        notifyStructuralChange(changedWorksheet);
        requestOverlayRelayout();
        styleNewlyInsertedColumn(changedWorksheet, inserted);
      },
      contextMenu: (...menuArgs: Parameters<typeof deleteWholeSelectionMenu>) =>
        deleteWholeSelectionMenu(menuArgs[0], menuArgs[1], menuArgs[2], menuArgs[3], menuArgs[4], plateLocked, () => getMountedWorksheet(sheetContainer)),
      ondeleterow: (changedWorksheet: JssInstance) => {
        finishInlineStructure(changedWorksheet);
        notifyStructuralChange(changedWorksheet);
        requestOverlayRelayout();
      },
      ondeletecolumn: (changedWorksheet: JssInstance) => {
        pendingFiller = null;
        finishInlineStructure(changedWorksheet);
        notifyStructuralChange(changedWorksheet);
        requestOverlayRelayout();
      },
      // jspreadsheet calls onresizerow(instance, row, newHeight, oldHeight) --
      // resizedRow here is genuinely a row index, unlike onresizecolumn's own
      // second argument (a column index), so only this one may pass it through.
      onresizerow: (worksheet: JssInstance, row: number, newHeight?: unknown, oldHeight?: unknown): void => {
        // a dragged row border reaches every selected row, as a dragged column border does (one undo step for all of them)
        const alsoSelected = applyRowResizeToSelectedRows(worksheet, row, Math.round(Number(newHeight)));
        alsoSelected?.rows.forEach(other => {
          if (other !== row) manuallyResizedRows.set(other, Math.round(Number(newHeight)));
        });
        notifyStructuralChange(worksheet, row);
        const after = sizesNow();
        const before = { rowHeights: { ...after.rowHeights }, colWidths: after.colWidths };
        const setBefore = (changedRow: number, previousHeight: unknown): void => {
          const previous = Math.round(Number(previousHeight));
          if (Number.isFinite(previous) && previous !== JSS_DEFAULT_ROW_HEIGHT) before.rowHeights[String(changedRow)] = previous;
          else delete before.rowHeights[String(changedRow)];
        };
        setBefore(row, oldHeight);
        alsoSelected?.oldHeights.forEach((previous, other) => setBefore(other, previous));
        pushInlineSizeHistory(before, after);
      },
      onresizecolumn: (worksheet: JssInstance, column: number, _newWidth?: unknown, oldWidth?: unknown): void => {
        growRowsForNarrowedColumn(sheetContainer, column, manuallyResizedRows);
        notifyStructuralChange(worksheet);
        const after = sizesNow();
        const before = { rowHeights: after.rowHeights, colWidths: { ...after.colWidths } };
        const previous = Math.round(Number(oldWidth));
        if (Number.isFinite(previous)) before.colWidths[String(column)] = previous;
        pushInlineSizeHistory(before, after);
      },
      onselection: (
        selectedWorksheet: JssInstance,
        startCol: number,
        startRow: number,
        endCol: number,
        endRow: number,
      ): void => {
        if ([startCol, startRow, endCol, endRow].every(Number.isInteger)) {
          lastKnownSelection = [startCol, startRow, endCol, endRow];
        }
        if (!formulaInputEl || ![startCol, startRow, endCol, endRow].every(Number.isInteger)) return;
        // Same rule openSpreadsheetModal's own onFormulaSelectionStart uses
        // to decide whether a click is even about inserting a cell
        // reference at all: only right after "=" itself, or right after
        // one of +-*/(,; -- i.e. only where a formula genuinely expects an
        // operand next. A click right after "=SUM(A1:A3)" (a *complete*
        // expression -- last character ")") no more expects a reference
        // there than a click made before any formula was started, and
        // falls through to the plain-selection branch below the same way.
        // awaitingReferenceReplacement is this module's own addition, not
        // the popup's: it lets a still-continuing drag (onselection firing
        // again for the same drag, cursor now sitting right after a digit
        // from the reference just inserted) keep replacing that reference
        // even though the character before the cursor no longer looks
        // like it's expecting one.
        const cursorPos = formulaInputEl.selectionStart ?? formulaInputEl.value.length;
        const formulaBeforeCaret = formulaInputEl.value.slice(0, cursorPos).trimStart();
        const expectsCellReference = /^=\s*$/.test(formulaBeforeCaret)
          || /[+\-*/(,;]\s*$/.test(formulaBeforeCaret);
        if (composingFormula && (awaitingReferenceReplacement || expectsCellReference)) {
          // Mid-composing: insert this selection's reference at the
          // cursor, then keep typing there -- the mousedown handler above
          // already stopped focus from actually leaving it. If the
          // previous action was itself a click/drag insertion with
          // nothing typed since, replace that same reference instead of
          // appending next to it (as in Excel/Sheets: clicking a
          // different cell means "this one instead", not "this one too",
          // until you type an operator).
          const reference = (startCol === endCol && startRow === endRow)
            ? `${colLabel(startCol)}${startRow + 1}`
            : `${colLabel(startCol)}${startRow + 1}:${colLabel(endCol)}${endRow + 1}`;
          const start = awaitingReferenceReplacement && activeReferenceRange
            ? activeReferenceRange.start
            : formulaInputEl.selectionStart ?? formulaInputEl.value.length;
          const end = awaitingReferenceReplacement && activeReferenceRange
            ? activeReferenceRange.end
            : formulaInputEl.selectionEnd ?? formulaInputEl.value.length;
          formulaInputEl.value = formulaInputEl.value.slice(0, start) + reference + formulaInputEl.value.slice(end);
          formulaInputDirty = true;
          const cursor = start + reference.length;
          formulaInputEl.setSelectionRange(cursor, cursor);
          formulaInputEl.focus();
          activeReferenceRange = { start, end: cursor };
          awaitingReferenceReplacement = true;
          return;
        }
        // Commit whatever's currently in the bar for the *previous* cell
        // before overwriting it below -- jspreadsheet fires this selection
        // callback synchronously on mousedown, well before the browser's
        // own blur event for this input (the one that normally calls
        // commitFormulaInput()) has any chance to run. Without this, typing
        // a change and then clicking straight to another cell (rather than
        // blurring some other way first) silently discarded that edit: the
        // value below overwrites formulaInputEl.value first, and by the
        // time blur finally does fire, there's nothing of the old edit
        // left to commit.
        commitFormulaInput();
        // A plain new selection: show that cell's current raw value/formula,
        // ready to edit here -- only for a single cell, matching the popup.
        // This is the actual "starting fresh" point -- any reference a
        // previous click/drag inserted is done being composed once the
        // bar shows a different cell's own value instead.
        activeReferenceRange = null;
        awaitingReferenceReplacement = false;
        if (startCol !== endCol || startRow !== endRow) {
          formulaEditingCell = null;
          formulaInputDirty = false;
          formulaInputEl.disabled = true;
          formulaInputEl.value = '';
          return;
        }
        formulaEditingCell = { col: startCol, row: startRow };
        // rawDataMirror, not selectedWorksheet.getData() directly -- by
        // the time a formula cell is re-selected, jspreadsheet's own
        // model may already hold its computed result instead of the
        // formula itself (see rawDataMirror's own comment above), which
        // would otherwise show up here in place of the formula it
        // actually is.
        const rawValue = rawDataMirror[startRow]?.[startCol];
        formulaInputEl.disabled = false;
        formulaInputEl.value = String(rawValue ?? '');
        // Captured here, before any edit, for commitFormulaInput's own
        // cell-history entry below.
        formulaInputOriginalValue = formulaInputEl.value;
        formulaInputDirty = false;
      },
    } : {}),
  });
  const releaseJssPageListeners = stopTrackingJssListeners();

  // commitEditors=false only writes out a change already waiting in the 500ms
  // debounce, leaving a cell that is still being typed in untouched (used right
  // before the editor reads its content, e.g. an autosave mid-typing).
  const flush = (commitEditors = true): void => {
    if (disposed) return;
    if (commitEditors) {
      commitRescueInput();
      commitFormulaInput();
    }
    if (!changeTimer) return;
    window.clearTimeout(changeTimer);
    changeTimer = null;
    if (pendingChange) options.onChange?.(pendingChange);
    pendingChange = null;
  };

  const syncActiveEditor = (): void => {
    if (!rescueInputEl || rescueInputEl.hidden
      || rescueInputCol === null || rescueInputRow === null) return;
    const cell = sheetContainer.querySelector<HTMLElement>(
      `td[data-x="${rescueInputCol}"][data-y="${rescueInputRow}"]`,
    );
    const gridRect = sheetContainer.getBoundingClientRect();
    const cellRect = cell?.getBoundingClientRect();
    const visible = !!cellRect
      && cellRect.width > 0
      && cellRect.height > 0
      && cellRect.right > Math.max(0, gridRect.left)
      && cellRect.left < Math.min(window.innerWidth, gridRect.right)
      && cellRect.bottom > Math.max(0, gridRect.top)
      && cellRect.top < Math.min(window.innerHeight, gridRect.bottom);
    if (!visible || !cell) {
      commitRescueInput();
      return;
    }
    // The rescue textarea lives under document.body so it is not moved by
    // the overlay's transform. Re-anchor it from the exact, table-scoped
    // cell every frame while visible. Preserve its content-driven width,
    // merely cap it at the viewport edge.
    rescueInputEl.style.left = `${cellRect.left}px`;
    rescueInputEl.style.top = `${cellRect.top}px`;
    rescueInputEl.style.height = `${Math.max(cellRect.height, 20)}px`;
    const desiredWidth = Math.max(cellRect.width, measureRescueInputWidth(rescueInputEl), 60);
    rescueInputEl.style.width = `${Math.min(
      Math.max(60, window.innerWidth - cellRect.left - 8),
      desiredWidth,
    )}px`;
  };

  return {
    host,
    flush,
    syncActiveEditor,
    getData: () => rawDataMirror.map(row => [...row]),
    isEditing: () => (rescueInputEl !== null && !rescueInputEl.hidden) || formulaInputDirty,
    // Properly tears down the jspreadsheet-ce instance (not just removing
    // the DOM) -- needed by callers that mount/unmount this repeatedly as
    // a table scrolls in and out of view, rather than once per page load.
    destroy: (discardChanges = false): void => {
      if (disposed) return;
      // Flush, don't just cancel: a pending edit not yet committed (still
      // inside the 500ms debounce above) would otherwise be silently lost
      // when this grid is torn down for virtualization -- e.g. scrolling
      // away immediately after typing into a cell.
      // The rescue editor updates the raw mirror continuously but only
      // schedules the persisted table update when committed. Commit before
      // flushing so virtualization cannot discard the last active value.
      if (discardChanges) {
        if (changeTimer) window.clearTimeout(changeTimer);
        changeTimer = null;
        pendingChange = null;
      } else {
        commitRescueInput();
        commitFormulaInput();
        flush();
      }
      disposed = true;
      repaintQueue.dispose();
      delete document.body.dataset.spreadsheetCellEditing;
      if (reclaimFocusHandler) document.removeEventListener('focusin', reclaimFocusHandler);
      if (suppressReclaimHandler) document.removeEventListener('pointerdown', suppressReclaimHandler, true);
      if (onUndoRedoKey) document.removeEventListener('keydown', onUndoRedoKey, true);
      stopFocusReclaim(focusPollTick);
      rescueInputEl?.remove();
      releaseRescueKeys?.();
      if (onCellDoubleClick) window.removeEventListener('dblclick', onCellDoubleClick, true);
      window.removeEventListener('keydown', onDirectCellKey, true);
      window.removeEventListener('keydown', onCutKey, true);
      pageListenerRemovers.splice(0).forEach(remove => remove());
      releaseJssPageListeners();
      (jspreadsheet as unknown as { destroy?: (element: HTMLElement) => void }).destroy?.(sheetContainer);
    },
  };
}


/**
 * A static stand-in for the live editor overlay, built straight from the
 * saved <table> (no extraction, no jspreadsheet instance). It reuses the
 * live grid's own markup and class names -- host, toggle bar, .jss_worksheet
 * with coordinate headers -- so every existing stylesheet rule for the real
 * grid applies unchanged and swapping in the live grid does not shift
 * anything. Returns null for kinds it does not mirror (notebook).
 */
/**
 * The coordinate labels of a saved table (1, 2, 3 across and A, B, C down for a well plate; the other way round
 * for a spreadsheet) are fixed by the layout, never by what is stored. A saved table whose label cells were
 * found empty (an older plate, seen in Firefox) showed a preview without headers until it was clicked, so the
 * labels are written back whenever they are missing or wrong.
 */
export function restoreCoordinateLabels(table: HTMLTableElement): void {
  if (table.dataset.spreadsheetStyle === 'notebook') return;
  const plate = table.dataset.spreadsheetStyle === 'well-plate';
  const headRow = table.querySelector('thead > tr');
  if (!headRow) return;
  Array.from(headRow.children).forEach((cell, index) => {
    if (index === 0) return;
    const label = plate ? String(index) : colLabel(index - 1);
    if (cell.textContent !== label) cell.textContent = label;
  });
  Array.from(table.querySelectorAll<HTMLTableRowElement>('tbody > tr')).forEach((row, rowIndex) => {
    const cell = row.children[0];
    if (!cell || cell.tagName !== 'TH') return;
    const label = plate ? colLabel(rowIndex) : String(rowIndex + 1);
    if (cell.textContent !== label) cell.textContent = label;
  });
}

/**
 * @param reservedBarsHeight the height of the formula and formatting bars when this table's live grid had them open: the
 * preview that replaces that grid keeps the space, so the text below the table does not move when the grid is taken down.
 */
export function buildSpreadsheetPreviewHost(table: HTMLTableElement, reservedBarsHeight = 0): HTMLDivElement | null {
  if (table.dataset.spreadsheetStyle === 'notebook') return null;
  restoreCoordinateLabels(table);
  const headRow = table.querySelector('thead > tr');
  const bodyRows = Array.from(table.querySelectorAll<HTMLTableRowElement>('tbody > tr'));
  if (!headRow) return null;
  const host = document.createElement('div');
  host.className = 'elabftw-spreadsheet-readonly-view';
  ['--spreadsheet-row-index-width', '--spreadsheet-column-index-height'].forEach(name => {
    const value = table.style.getPropertyValue(name);
    if (value) host.style.setProperty(name, value);
  });
  host.style.maxWidth = '100%';

  const toggleBar = document.createElement('div');
  toggleBar.className = 'elabftw-spreadsheet-readonly-toggle';
  // The live grid's bar starts with the options chevron; without it here a narrow table's bar fitted on one row
  // in the preview and wrapped onto two in the grid, so the table changed height when it was clicked or scrolled
  // into view.
  const previewChevron = document.createElement('button');
  previewChevron.type = 'button';
  previewChevron.tabIndex = -1;
  previewChevron.className = 'elabftw-spreadsheet-options-toggle';
  previewChevron.setAttribute('aria-hidden', 'true');
  previewChevron.innerHTML = '<i class="fas fa-chevron-right fa-fw" aria-hidden="true"></i>';
  toggleBar.appendChild(previewChevron);
  const caption = table.querySelector('caption')?.textContent?.trim();
  if (caption) {
    const label = document.createElement('span');
    label.className = 'elabftw-spreadsheet-title';
    label.textContent = caption;
    label.title = caption;
    toggleBar.appendChild(label);
  }
  [
    ['undo', 'fa-undo'], ['redo', 'fa-redo'], ['autofit-rows', 'fa-arrows-alt-v'],
    ['autofit-columns', 'fa-arrows-alt-h'], ['copy-table', 'fa-copy'], ['edit-title', 'fa-heading'],
    ['open-editor', 'fa-up-right-and-down-left-from-center'], ['delete', 'fa-trash'],
  ].forEach(([name, icon]) => {
    // Same place as in the live grid's bar; a press on it is handled by whoever mounts the preview.
    if (name === 'open-editor' && table.dataset.spreadsheetStyle === 'well-plate') {
      toggleBar.appendChild(createPlateViewSwitch('sheet', () => undefined, () => undefined));
    }
    const button = document.createElement('button');
    button.type = 'button';
    button.tabIndex = -1;
    button.className = `elabftw-spreadsheet-readonly-${name}`;
    button.setAttribute('aria-hidden', 'true');
    button.innerHTML = `<i class="fas ${icon}" aria-hidden="true"></i>`;
    toggleBar.appendChild(button);
  });
  host.appendChild(toggleBar);
  if (reservedBarsHeight > 0) {
    const reserve = document.createElement('div');
    reserve.className = 'elabftw-spreadsheet-bars-reserve';
    reserve.setAttribute('aria-hidden', 'true');
    reserve.style.height = `${Math.round(reservedBarsHeight)}px`;
    host.appendChild(reserve);
  }

  const grid = document.createElement('div');
  grid.className = 'elabftw-spreadsheet-readonly-grid';
  const container = document.createElement('div');
  container.className = 'jss_container';
  const content = document.createElement('div');
  content.className = 'jss_content';
  const worksheet = document.createElement('table');
  worksheet.className = 'jss_worksheet jss_overflow';

  // Sizes come from the saved spreadsheet data, which is what the live grid
  // uses -- the table's own <colgroup>/row styles can differ from it (e.g.
  // after a native TinyMCE resize), which showed up as equal-width columns.
  let saved: SpreadsheetData | null = null;
  const encoded = table.dataset.spreadsheet;
  if (encoded) {
    try {
      saved = decodeSpreadsheetData(encoded);
    } catch {
      saved = null;
    }
  }
  const dataCols = Math.max(0, headRow.children.length - 1);
  const rowIndexWidth = normalizeAppearance(saved?.appearance).rowIndexWidth;
  const colgroup = document.createElement('colgroup');
  const columnWidths: number[] = [rowIndexWidth];
  for (let col = 0; col < dataCols; col++) {
    columnWidths.push(saved?.colWidths?.[String(col)] ?? DEFAULT_DATA_COL_WIDTH);
  }
  columnWidths.forEach(width => {
    const col = document.createElement('col');
    col.setAttribute('width', String(width));
    col.style.width = `${width}px`;
    colgroup.appendChild(col);
  });
  worksheet.appendChild(colgroup);
  // jspreadsheet's stylesheet gives .jss_worksheet `width: 0` and the live
  // grid then sets an explicit pixel width; without one the fixed-layout
  // columns collapse to nothing.
  worksheet.style.width = `${columnWidths.reduce((sum, width) => sum + width, 0)}px`;

  const thead = document.createElement('thead');
  const headerRow = document.createElement('tr');
  Array.from(headRow.children).forEach((source, index) => {
    const cell = document.createElement('td');
    if (index === 0) cell.className = 'jss_selectall';
    else cell.dataset.x = String(index - 1);
    const style = source.getAttribute('style');
    if (style) cell.setAttribute('style', style);
    cell.style.textAlign = 'center';
    cell.textContent = source.textContent;
    headerRow.appendChild(cell);
  });
  thead.appendChild(headerRow);
  worksheet.appendChild(thead);

  const tbody = document.createElement('tbody');
  bodyRows.forEach((sourceRow, rowIndex) => {
    const row = document.createElement('tr');
    row.dataset.y = String(rowIndex);
    const savedHeight = saved?.rowHeights?.[String(rowIndex)];
    if (savedHeight) row.style.height = `${savedHeight}px`;
    else if (sourceRow.getAttribute('style')) {
      // The saved table's rows carry the library's 34 px default, which the live grid does not use (its rows
      // are as tall as their content): copying it made every row jump when the preview became the grid.
      const copied = (sourceRow.getAttribute('style') ?? '').replace(/(^|;)\s*height\s*:\s*34px\s*;?/i, '$1');
      if (copied.trim()) row.setAttribute('style', copied);
    }
    Array.from(sourceRow.children).forEach((source, index) => {
      const cell = document.createElement('td');
      if (index === 0) {
        cell.className = 'jss_row';
      } else {
        cell.dataset.x = String(index - 1);
        cell.dataset.y = String(rowIndex);
      }
      const style = source.getAttribute('style');
      if (style) cell.setAttribute('style', style);
      cell.textContent = source.textContent;
      row.appendChild(cell);
    });
    tbody.appendChild(row);
  });
  worksheet.appendChild(tbody);

  content.appendChild(worksheet);
  container.appendChild(content);
  grid.appendChild(container);
  host.appendChild(grid);
  // The live grid has the Add rows bar under it (not a well plate, whose size is fixed). An invisible copy here
  // keeps the preview as tall as the grid that replaces it: otherwise the room reserved for the table shrank by
  // the bar's height whenever a table was scrolled out of reach and came back as a preview, and the text below
  // jumped up and down.
  if (table.dataset.spreadsheetStyle !== 'well-plate') {
    const placeholder = document.createElement('div');
    placeholder.className = 'elabftw-spreadsheet-add-rows';
    placeholder.setAttribute('aria-hidden', 'true');
    placeholder.style.visibility = 'hidden';
    placeholder.style.pointerEvents = 'none';
    placeholder.innerHTML = '<input type="number" class="form-control form-control-sm" tabindex="-1" disabled value="1">'
      + '<button type="button" class="btn btn-sm btn-outline-secondary" tabindex="-1" disabled>Add rows</button>';
    host.appendChild(placeholder);
  }
  // the column-letter row is as high as a one-line data row, as it is in the live grid (see matchHeaderRowToDataRows)
  const previewAppearance = normalizeAppearance(saved?.appearance);
  host.style.setProperty(
    '--spreadsheet-column-index-height',
    `${previewAppearance.columnIndexHeight !== DEFAULT_APPEARANCE.columnIndexHeight ? previewAppearance.columnIndexHeight : ONE_LINE_ROW_HEIGHT}px`,
  );
  fitPreviewColumns(host, worksheet, saved?.colWidths, dataCols);
  return host;
}

/**
 * The live grid widens a column nobody sized to fit its text when it mounts (fitUnsizedColumns). The preview does the same, measured
 * the same way in a hidden copy of itself, so that clicking a table changes no width, wrapping or height. Columns with a saved width keep it.
 */
function fitPreviewColumns(
  host: HTMLElement,
  worksheet: HTMLTableElement,
  sized: ColWidths | undefined,
  dataCols: number,
): void {
  const known: ColWidths = {};
  Object.entries(sized ?? {}).forEach(([key, width]) => { if (isUserSizedWidth(width)) known[key] = width; });
  let unsized = false;
  for (let col = 0; col < dataCols; col++) if (known[String(col)] === undefined) unsized = true;
  if (!unsized) return;
  const saved = { position: host.style.position, left: host.style.left, top: host.style.top, visibility: host.style.visibility, width: host.style.width };
  Object.assign(host.style, { position: 'fixed', left: '-10000px', top: '0', visibility: 'hidden', width: '2000px' });
  document.body.appendChild(host);
  try {
    const cols = Array.from(worksheet.querySelectorAll<HTMLTableColElement>(':scope > colgroup > col'));
    fitUnsizedColumns(host, cols.slice(1), known);
    let total = 0;
    cols.forEach(col => {
      const width = Number.parseFloat(col.getAttribute('width') ?? '') || 0;
      col.style.width = `${width}px`;
      total += width;
    });
    worksheet.style.width = `${total}px`;
  } finally {
    host.remove();
    Object.assign(host.style, saved);
  }
}

/**
 * Lazily upgrade every saved spreadsheet table under `root` (a view page's
 * rendered entity body, typically) to a real jspreadsheet-ce grid once it
 * scrolls into view, instead of mounting every one on page load -- a page
 * with many/large spreadsheets stays cheap until the reader actually
 * scrolls to one.
 */
export function activateLazySpreadsheetViews(root: ParentNode): void {
  const tables = root.querySelectorAll<HTMLTableElement>('table.elabftw-spreadsheet');
  if (tables.length === 0) return;
  // Keyed by whichever element is currently observed for a given
  // spreadsheet (the static <table> while unmounted, its live host while
  // mounted) -- lets a scroll back out of view tear the jspreadsheet-ce
  // instance down and restore the cheap static markup, instead of every
  // spreadsheet ever visited staying mounted (and costing memory/CPU) for
  // the rest of the page's life. A long document with many spreadsheets is
  // the case this matters for; scrolling back in re-mounts from the exact
  // same saved markup.
  const savedHtml = new WeakMap<HTMLElement, string>();
  const destroyers = new WeakMap<HTMLElement, () => void>();
  // TocPanel's own section filter (filterMainText()) hides non-selected
  // content by toggling a CSS class on each top-level element it walks --
  // including, while a spreadsheet is still its plain unmounted <table>,
  // that table itself. Neither direction of the swap below used to carry
  // that class over: scrolling a hidden table into view replaced it with a
  // freshly-built host that had never heard of the filter, silently
  // un-hiding it; scrolling a still-hidden *mounted* grid back out (after
  // toggling the filter while it happened to be live) lost the same class
  // the other way, leaving the table it reverts to always visible too.
  // Reported as a section filter/print selection hiding regular text
  // correctly but still showing spreadsheet tables from other sections.
  const FILTER_HIDDEN_CLASS = 'toc-section-filter-hidden';
  const STATIC_FRAME_CLASS = 'elabftw-static-sheet-frame';
  // A well plate on a view page can be shown as the compact plate or as a spreadsheet; the switch rebuilds the host
  // in the other form. Nothing is saved, and printing follows what is shown (the registered data says which).
  const buildViewHost = (extracted: SpreadsheetData, mode: 'plate' | 'sheet', initialSelection?: { col: number; row: number }): { host: HTMLElement; destroy: () => void } => {
    const isPlate = extracted.kind === 'well-plate';
    const shownData: SpreadsheetData = isPlate ? { ...extracted, plateView: mode } : extracted;
    let current: HTMLElement | null = null;
    const switchTo = (nextMode: 'plate' | 'sheet'): void => {
      const old = current;
      if (!old) return;
      const next = buildViewHost(extracted, nextMode);
      next.host.classList.toggle(FILTER_HIDDEN_CLASS, old.classList.contains(FILTER_HIDDEN_CLASS));
      if (old.id) next.host.id = old.id;
      const html = savedHtml.get(old);
      destroyers.get(old)?.();
      savedHtml.delete(old);
      destroyers.delete(old);
      old.replaceWith(next.host);
      if (html !== undefined) savedHtml.set(next.host, html);
      destroyers.set(next.host, next.destroy);
    };
    const handle = mode === 'plate'
      ? buildWellPlateHost(shownData, { onShowSheet: () => switchTo('sheet') })
      : buildReadOnlySpreadsheetHost(shownData, { ...(isPlate ? { onShowPlate: () => switchTo('plate') } : {}), ...(initialSelection ? { initialSelection } : {}) });
    current = handle.host;
    return { host: handle.host, destroy: handle.destroy };
  };
  // Which cell of a static table was pressed: its column among the data cells and its row, or null for a row number, a column
  // letter or anything outside the body.
  const cellOf = (td: HTMLElement): { col: number; row: number } | null => {
    const tr = td.closest('tr');
    const body = tr?.parentElement;
    if (!tr || !body || body.tagName !== 'TBODY' || td.classList.contains('spreadsheet-coordinate')) return null;
    // a notebook has its first row in the head, not in the body
    const headRows = body.parentElement?.querySelector('thead .spreadsheet-coordinate') ? 0 : (body.parentElement?.querySelectorAll('thead tr').length ?? 0);
    const row = Array.from(body.children).indexOf(tr) + headRows;
    const col = Array.from(tr.children).filter(child => !child.classList.contains('spreadsheet-coordinate')).indexOf(td);
    return row >= 0 && col >= 0 ? { col, row } : null;
  };
  const mounting = new WeakSet<HTMLElement>();
  const mountTable = (el: HTMLElement, pressed?: { col: number; row: number } | null): void => {
    // already mounted, or removed from the page in the meantime
    if (!(el instanceof HTMLTableElement) || !el.isConnected || mounting.has(el)) return;
    const html = el.outerHTML;
    // a sheet is shown in a frame (see the end of this function) that scrolls sideways and keeps the room of the grid's bar: it is the frame that the grid replaces
    const standIn: HTMLElement = el.parentElement?.classList.contains(STATIC_FRAME_CLASS) ? el.parentElement : el;
    const heightBefore = standIn.getBoundingClientRect().height;
    const extractedForView = extractFromTable(el);
    const compactPlate = extractedForView.kind === 'well-plate' && extractedForView.plateView !== 'sheet';
    const { host, destroy } = buildViewHost(extractedForView, compactPlate ? 'plate' : 'sheet');
    host.classList.toggle(FILTER_HIDDEN_CLASS, standIn.classList.contains(FILTER_HIDDEN_CLASS));
    savedHtml.set(host, html);
    destroyers.set(host, destroy);
    if (compactPlate) {
      // The compact plate is not a grid and is cheap: it replaces its table at once, with the table's id for the table of contents.
      if (el.id) host.id = el.id;
      el.replaceWith(host);
      return;
    }
    // A sheet becomes a live grid only after a click on it. The grid is built next to the table, invisible and out of the flow, so
    // the table stays on screen, unchanged and in place, until the grid is sized and styled; then the grid takes its place (never
    // lower than the table was, so what is below the sheet does not move).
    mounting.add(el);
    const wrapper = document.createElement('div');
    wrapper.style.position = 'relative';
    // the section filter of the table of contents hides top-level elements: it is the wrapper that stands in the text now
    wrapper.classList.toggle(FILTER_HIDDEN_CLASS, standIn.classList.contains(FILTER_HIDDEN_CLASS));
    host.classList.remove(FILTER_HIDDEN_CLASS);
    // the wrapper stands in for the table in the layout (same margins), and keeps standing for the grid afterwards, so the grid
    // is not moved in the page once it is built
    const tableStyle = getComputedStyle(standIn);
    wrapper.style.margin = `${tableStyle.marginTop} ${tableStyle.marginRight} ${tableStyle.marginBottom} ${tableStyle.marginLeft}`;
    standIn.replaceWith(wrapper);
    standIn.style.margin = '0';
    wrapper.append(standIn, host);
    Object.assign(host.style, { position: 'absolute', left: '0', right: '0', top: '0', visibility: 'hidden', margin: '0' });
    if (heightBefore > 0) host.style.minHeight = `${Math.round(heightBefore)}px`;
    let revealed = false;
    const reveal = (): void => {
      if (revealed) return;
      revealed = true;
      ['position', 'left', 'right', 'top', 'visibility'].forEach(name => host.style.removeProperty(name));
      // The table of contents links to a spreadsheet by id; keep it across the swap.
      const tableId = el.id;
      standIn.remove();
      if (tableId) wrapper.id = tableId;
      mounting.delete(el);
      // Select the pressed cell now, not while the grid is built: the library's own press handler runs after this one's and
      // resets the selection of a sheet that was built during the press (the press landed outside it).
      const grid = host.querySelector<HTMLDivElement>('.elabftw-spreadsheet-readonly-grid');
      const mounted = grid ? getMountedWorksheet(grid) : null;
      if (pressed && mounted) {
        try {
          mounted.updateSelectionFromCoords?.(pressed.col, pressed.row, pressed.col, pressed.row);
          (jspreadsheet as unknown as { current?: unknown }).current = mounted;
          // the grid's own keyboard target, so Ctrl+C and the arrow keys work right after the click
          host.querySelector<HTMLElement>('.jss_textarea')?.focus({ preventScroll: true });
        } catch {
          // selecting is a convenience only
        }
      }
    };
    host.addEventListener('elabftw-spreadsheet-fitted', () => window.requestAnimationFrame(reveal), { once: true });
    window.setTimeout(reveal, 3000);
  };
  // View mode shows the plain table of every sheet and never swaps while the page scrolls: a live grid is built only for a sheet
  // that is pressed, selecting the pressed cell, and then stays (no teardown: the cost is bounded by what the reader clicks).
  root.addEventListener('mousedown', event => {
    const mouse = event as MouseEvent;
    const target = mouse.target;
    if (mouse.button !== 0 || !(target instanceof Element) || target.closest('a[href]')) return;
    const table = target.closest<HTMLTableElement>('table.elabftw-spreadsheet');
    if (!table || !root.contains(table)) return;
    const td = target.closest<HTMLElement>('td');
    mountTable(table, td ? cellOf(td) : null);
  }, true);
  // Compact well plates are built at once.
  tables.forEach(table => {
    if (table.dataset.spreadsheetStyle === 'well-plate' && extractFromTable(table).plateView !== 'sheet') mountTable(table);
  });
  // Every other sheet is put in a frame that looks like the grid's: it scrolls sideways when the saved column widths are wider than the
  // page, and it keeps the room of the grid's bar above the table, so that the first click changes neither the look nor the layout.
  tables.forEach(table => {
    if (!table.isConnected || table.dataset.spreadsheetStyle === 'notebook' || table.dataset.spreadsheetStyle === 'well-plate' && extractFromTable(table).plateView !== 'sheet') return;
    if (table.parentElement?.classList.contains(STATIC_FRAME_CLASS)) return;
    const frame = document.createElement('div');
    frame.className = STATIC_FRAME_CLASS;
    frame.classList.toggle(FILTER_HIDDEN_CLASS, table.classList.contains(FILTER_HIDDEN_CLASS));
    table.replaceWith(frame);
    frame.append(table);
    // a frame that scrolls sideways keeps the room of the always-visible bar that the grid draws under itself (installViewScrollbar: 12 px + 2 px), so the text below does not move on the first click
    const keepBarRoom = (): void => { frame.classList.toggle('has-static-xbar', frame.scrollWidth > frame.clientWidth + 1 && usesOverlayScrollbars()); };
    if (typeof ResizeObserver !== 'undefined') { const observer = new ResizeObserver(keepBarRoom); observer.observe(frame); observer.observe(table); } else keepBarRoom();
    // columns nobody sized (width absent or the default) grow to fit their text in the grid: mark their cells, so the static table does too
    const headCells = Array.from(table.querySelectorAll<HTMLElement>(':scope > thead > tr:first-child > th'));
    const bodyRows = Array.from(table.querySelectorAll<HTMLTableRowElement>(':scope > tbody > tr'));
    if (headCells.length * bodyRows.length > AUTO_FIT_MAX_CELLS) return;
    headCells.forEach((head, col) => {
      const width = Number.parseFloat(head.style.width);
      if (col === 0 || (Number.isFinite(width) && Math.round(width) !== DEFAULT_DATA_COL_WIDTH)) return;
      bodyRows.forEach(row => row.children[col]?.classList.add('elabftw-fit-col'));
    });
  });
}

/**
 * Regenerates clean static <table> markup for any mounted spreadsheet grid
 * found in `clonedRoot`, using data stashed (spreadsheetHostData) when each
 * corresponding host in `originalRoot` was built -- needed before printing
 * or copying a cloned section (see TocPanel.class.ts): a mounted grid's own
 * scroll container only ever contains whatever rows/columns are currently
 * scrolled into view, so cloning it verbatim silently drops the rest.
 * `originalRoot` and `clonedRoot` must have identical structure (i.e.
 * `clonedRoot` came from `originalRoot.cloneNode(true)`), since hosts are
 * matched up by their position among all matches, not by identity --
 * cloneNode() produces new node objects the WeakMap was never keyed on.
 */
// printable width of an A4 portrait page with the default margins (about 717 px), in CSS pixels; a wider sheet is scaled down to this
const PRINT_CONTENT_WIDTH = 700;
// the same for a landscape page (named page "wide", see main.scss)
const PRINT_LANDSCAPE_WIDTH = 1030;
// a sheet that would have to shrink below this on a portrait page goes on a landscape page
const PRINT_MIN_PORTRAIT_SCALE = 0.7;

/** True for a cell with no text and no fill of its own (a near-white tint such as a zebra stripe is not a fill). */
function isEmptyPrintCell(cell: HTMLElement): boolean {
  if ((cell.textContent ?? '').trim() !== '') return false;
  const fill = /background(?:-color)?\s*:\s*([^;]+)/i.exec(cell.getAttribute('style') ?? '')?.[1]?.trim().toLowerCase() ?? '';
  if (fill === '' || fill === 'transparent' || fill === 'none' || fill === 'white') return true;
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/.exec(fill);
  if (hex) {
    const full = hex[1].length === 3 ? hex[1].split('').map(ch => ch + ch).join('') : hex[1];
    return [0, 2, 4].every(i => Number.parseInt(full.slice(i, i + 2), 16) >= 240);
  }
  const rgb = /^rgba?\(\s*(\d+)[ ,]+(\d+)[ ,]+(\d+)/.exec(fill);
  return rgb ? [rgb[1], rgb[2], rgb[3]].every(v => Number(v) >= 240) : false;
}

/** Removes the empty filler columns on the right and the empty rows at the bottom of a static table (a gap inside the data stays). */
function trimEmptyStaticTable(table: HTMLTableElement): void {
  if (table.querySelector('td[colspan], td[rowspan]')) return;
  const rows = Array.from(table.querySelectorAll<HTMLTableRowElement>('tbody > tr'));
  const dataCells = (row: HTMLElement): HTMLElement[] => Array.from(row.children).filter((c): c is HTMLElement => c instanceof HTMLElement && !c.classList.contains('spreadsheet-coordinate'));
  const cells = rows.map(dataCells);
  let lastRow = -1;
  let lastCol = -1;
  cells.forEach((row, y) => row.forEach((cell, x) => {
    if (!isEmptyPrintCell(cell)) { lastRow = Math.max(lastRow, y); lastCol = Math.max(lastCol, x); }
  }));
  if (lastRow < 0) return;
  rows.slice(lastRow + 1).forEach(row => row.remove());
  const gutter = table.querySelector('tbody tr > .spreadsheet-coordinate') ? 1 : 0;
  const drop = (el: Element | undefined): void => el?.remove();
  cells.slice(0, lastRow + 1).forEach(row => row.slice(lastCol + 1).forEach(drop));
  const head = table.querySelector('thead tr');
  if (head) Array.from(head.children).slice(lastCol + 1 + gutter).forEach(drop);
  Array.from(table.querySelectorAll(':scope > colgroup > col')).slice(lastCol + 1 + gutter).forEach(drop);
}

/** The width of a static table: its <col> widths (the row-number column included), else its own width. */
function staticTableWidth(table: HTMLTableElement): number {
  const sum = Array.from(table.querySelectorAll<HTMLTableColElement>(':scope > colgroup > col'))
    .reduce((total, col) => total + (Number.parseFloat(col.style.width) || Number.parseFloat(col.getAttribute('width') ?? '') || 0), 0);
  return sum > 0 ? sum : Number.parseFloat(table.style.width) || table.offsetWidth;
}

/** The grid of a sheet as a plain static table made from its data: a mounted grid, or a table that has not been mounted yet. */
function staticTableForPrint(el: HTMLElement): HTMLTableElement | null {
  let data: SpreadsheetData | undefined;
  if (el instanceof HTMLTableElement) {
    if (!el.dataset.spreadsheet || el.dataset.spreadsheetStyle === 'well-plate') return null;
    data = extractFromTable(el);
  } else {
    data = spreadsheetHostData.get(el);
    // a well plate shown as the compact plate prints as it is
    if (!data || (data.kind === 'well-plate' && data.plateView !== 'sheet')) return null;
    const sheetContainer = el.querySelector<HTMLDivElement>('.elabftw-spreadsheet-readonly-grid');
    const liveData = sheetContainer ? getMountedWorksheet(sheetContainer)?.getData?.() : undefined;
    if (Array.isArray(liveData)) data = { ...data, data: liveData, displayData: liveData };
  }
  return staticTableFromData(data);
}

/** A static table made from the data of a sheet, trimmed and drawn like the PDF. */
function staticTableFromData(data: SpreadsheetData): HTMLTableElement | null {
  const holder = document.createElement('div');
  holder.innerHTML = spreadsheetToHTML(data, data.displayData ?? data.data);
  const table = holder.querySelector<HTMLTableElement>('table.elabftw-spreadsheet');
  if (!table) return null;
  table.removeAttribute('data-spreadsheet');
  trimEmptyStaticTable(table);
  // the same look as the PDF: grid lines, grey coordinate cells, rows as high as their text
  table.style.maxWidth = 'none';
  table.style.tableLayout = 'fixed';
  table.style.borderCollapse = 'collapse';
  table.style.margin = '0';
  table.style.width = `${staticTableWidth(table)}px`;
  table.querySelectorAll<HTMLElement>('tr').forEach(row => { row.style.height = ''; row.style.breakInside = 'avoid'; });
  table.querySelectorAll<HTMLElement>('th, td').forEach(cell => {
    cell.style.border = '1px solid #c8c8c8';
    cell.style.padding = '2px 4px';
    cell.style.height = '';
    cell.style.overflow = 'hidden';
    if (cell.classList.contains('spreadsheet-coordinate')) {
      cell.style.textAlign = 'center';
      if (!/background/i.test(cell.getAttribute('style') ?? '')) cell.style.backgroundColor = '#f3f3f3';
    }
  });
  return table;
}

/** Actual-size mode: the table as blocks of columns that each fit the page, each with the row numbers and the header row. */
function splitTableForPrint(table: HTMLTableElement, pageWidth: number): HTMLElement | null {
  const cols = Array.from(table.querySelectorAll<HTMLTableColElement>(':scope > colgroup > col'));
  const widths = cols.map(col => Number.parseFloat(col.style.width) || Number.parseFloat(col.getAttribute('width') ?? '') || 0);
  const gutterWidth = widths[0] ?? 0;
  const room = Math.max(40, pageWidth - gutterWidth);
  const blocks: number[][] = [];
  let current: number[] = [];
  let used = 0;
  for (let index = 1; index < widths.length; index++) {
    const w = Math.min(widths[index], room);
    if (current.length > 0 && used + w > room) { blocks.push(current); current = []; used = 0; }
    current.push(index);
    used += w;
  }
  if (current.length > 0) blocks.push(current);
  if (blocks.length < 2) return null;
  const letters = Array.from(table.querySelectorAll('thead tr > *')).map(cell => (cell.textContent ?? '').trim());
  const wrapper = document.createElement('div');
  wrapper.className = 'print-split-sheet';
  blocks.forEach((block, number) => {
    const copy = table.cloneNode(true) as HTMLTableElement;
    const keep = new Set([0, ...block]);
    copy.querySelectorAll('tr').forEach(row => Array.from(row.children).forEach((cell, index) => { if (!keep.has(index)) cell.remove(); }));
    let blockWidth = 0;
    copy.querySelectorAll<HTMLTableColElement>(':scope > colgroup > col').forEach((col, index) => {
      if (!keep.has(index)) { col.remove(); return; }
      const w = index === 0 ? gutterWidth : Math.min(widths[index], room);
      col.style.width = `${w}px`;
      blockWidth += w;
    });
    copy.style.width = `${blockWidth}px`;
    copy.style.maxWidth = 'none';
    copy.style.tableLayout = 'fixed';
    copy.style.borderCollapse = 'collapse';
    copy.querySelectorAll<HTMLElement>('th, td').forEach(cell => {
      cell.style.border = '1px solid #c8c8c8';
      cell.style.padding = '2px 4px';
      cell.style.overflow = 'hidden';
    });
    copy.querySelectorAll<HTMLElement>('tr').forEach(row => { row.style.breakInside = 'avoid'; row.style.height = ''; });
    const from = letters[block[0]] ?? '';
    const to = letters[block[block.length - 1]] ?? '';
    const note = document.createElement('p');
    note.style.cssText = 'color:#555;font-size:8pt;margin:4pt 0 0 0;';
    note.textContent = from === to ? `column ${from}` : `columns ${from}-${to}`;
    const piece = document.createElement('div');
    if (number > 0) piece.style.breakBefore = 'page';
    piece.append(note, copy);
    wrapper.append(piece);
  });
  return wrapper;
}

/**
 * Printing the page itself (Ctrl+P, no copy): the grids on the page follow the choice "Sheets in print and PDF" (sheets-mode.ts).
 * Empty trailing rows and columns are not printed. A sheet narrower than the page prints as it is. A wider one:
 * landscape (default): a landscape page ("wide", Chromium only) when a portrait page would shrink it below 70%, scaled to that page's width;
 * fit: a uniform zoom (text, borders, row heights together) so that it is exactly as wide as the portrait page;
 * split: actual size, the columns that do not fit continue in blocks on the next pages.
 * Undone after printing. Browsers without named pages (Firefox) fit the sheet to the portrait width.
 */
/**
 * Puts a static table on paper the way the chosen mode says, inside a plain wrapper (no scroll container): fit = a zoom to the portrait
 * page width, landscape = the named page "wide" (Chromium; elsewhere fit) when a portrait page would shrink it below 70%,
 * split = actual size in column blocks. A table that fits the page is left at 100%.
 */
function placeForPrint(table: HTMLTableElement, mode: SheetsMode): HTMLElement {
  const natural = staticTableWidth(table);
  let width = PRINT_CONTENT_WIDTH;
  const copy = document.createElement('div');
  copy.className = 'print-sheet-copy';
  const namedPages = /Chrome\//.test(navigator.userAgent) && !/Firefox\//.test(navigator.userAgent);
  if (mode === 'split' && natural > PRINT_CONTENT_WIDTH) {
    const blocks = splitTableForPrint(table, PRINT_CONTENT_WIDTH);
    copy.append(blocks ?? table);
    return copy;
  }
  if (mode === 'landscape' && namedPages && natural > PRINT_CONTENT_WIDTH && PRINT_CONTENT_WIDTH / natural < PRINT_MIN_PORTRAIT_SCALE) {
    width = PRINT_LANDSCAPE_WIDTH;
    copy.classList.add('print-wide-sheet');
  }
  // zoom scales text, borders and row heights together and shrinks the layout width with it
  if (natural > width) copy.style.setProperty('zoom', String(Math.floor(width / natural * 1000) / 1000));
  copy.append(table);
  return copy;
}

if (typeof window !== 'undefined') {
  const undo: Array<() => void> = [];
  window.addEventListener('beforeprint', () => {
    // the copy made for Print / Print selection is already built (restoreStaticSpreadsheetsForPrint) and everything else is hidden
    if (document.body.classList.contains('toc-print-selection-active')) return;
    // Ctrl+P cannot be intercepted to ask: the remembered choice, else fit (the Print buttons set the mode of their print)
    const mode = currentPrintMode();
    const scope = document.getElementById('body_view') ?? document.body;
    // every sheet of the text, mounted or not (the ones below the fold are still raw tables), but not the copies made for Print selection
    const sheets = Array.from(scope.querySelectorAll<HTMLElement>('.elabftw-spreadsheet-readonly-view, table.elabftw-spreadsheet[data-spreadsheet]'))
      .filter(el => !el.closest('#tocPrintSelectionDocument') && !el.parentElement?.closest('.elabftw-spreadsheet-readonly-view'));
    sheets.forEach(el => {
      const table = staticTableForPrint(el);
      if (!table) return;
      const copy = placeForPrint(table, mode);
      // the original stays in the page, hidden, and comes back after printing
      const hiddenBefore = el.style.getPropertyValue('display');
      el.style.setProperty('display', 'none', 'important');
      el.after(copy);
      undo.push(() => { copy.remove(); if (hiddenBefore) el.style.setProperty('display', hiddenBefore); else el.style.removeProperty('display'); });
    });
  });
  window.addEventListener('afterprint', () => {
    undo.splice(0).forEach(fn => fn());
  });
}

export function restoreStaticSpreadsheetsForPrint(originalRoot: ParentNode, clonedRoot: ParentNode): void {
  const mode = currentPrintMode();
  // The editor keeps a spacer after each table to reserve room for its overlay, with a negative margin when the
  // overlay is shorter than the table. On paper the real table is printed, so a leftover spacer would pull the
  // following tables and text up over it.
  clonedRoot.querySelectorAll('[data-elabftw-spreadsheet-spacer]').forEach(spacer => spacer.remove());
  const originals = Array.from(originalRoot.querySelectorAll<HTMLElement>('.elabftw-spreadsheet-readonly-view'));
  const clones = Array.from(clonedRoot.querySelectorAll<HTMLElement>('.elabftw-spreadsheet-readonly-view'));
  originals.forEach((originalHost, index) => {
    const clone = clones[index];
    const extracted = spreadsheetHostData.get(originalHost);
    if (!clone || !extracted) return;
    // A well plate shown as the compact plate prints as the compact plate (without its buttons); one shown as a
    // spreadsheet is regenerated as a table below.
    if (extracted.kind === 'well-plate' && extracted.plateView !== 'sheet') {
      clone.querySelectorAll('.elabftw-spreadsheet-readonly-toggle button, .wp-view-switch, .wp-choice').forEach(node => node.remove());
      clone.querySelectorAll('.wp-legend-item').forEach(node => node.removeAttribute('title'));
      return;
    }
    // View-mode grids are read-only, so this never actually differs from
    // the stashed snapshot -- reading it live anyway keeps this correct
    // rather than relying on that always being true.
    const sheetContainer = originalHost.querySelector('.elabftw-spreadsheet-readonly-grid') as HTMLElement | null;
    const worksheet = sheetContainer ? getMountedWorksheet(sheetContainer) : null;
    const liveData = worksheet?.getData?.();
    const current = Array.isArray(liveData) ? { ...extracted, data: liveData, displayData: liveData } : extracted;
    // the same look and the same handling of wide tables as the page print (trimmed, fit / landscape / split by the chosen mode)
    const finished = staticTableFromData(current);
    if (finished) clone.replaceWith(placeForPrint(finished, mode));
  });
  // sheets that are still raw tables (not mounted yet) in the copy
  clonedRoot.querySelectorAll<HTMLTableElement>('table.elabftw-spreadsheet[data-spreadsheet]').forEach(raw => {
    if (raw.dataset.spreadsheetStyle === 'well-plate') return;
    const finished = staticTableFromData(extractFromTable(raw));
    if (finished) raw.replaceWith(placeForPrint(finished, mode));
  });
}

// the print and copy code of every page reaches this through spreadsheet-print-hook.ts (this file is only loaded where there is a sheet)
setSpreadsheetPrintRestorer(restoreStaticSpreadsheetsForPrint);

function extractRowHeights(
  tableElement: HTMLTableElement,
  kind: SpreadsheetKind,
  rows: number,
): RowHeights | undefined {
  const tableRows = Array.from(tableElement.querySelectorAll<HTMLTableRowElement>('tr'));
  const dataRows = kind === 'notebook' ? tableRows : tableRows.slice(1);
  const rowHeights: RowHeights = {};
  dataRows.slice(0, rows).forEach((row, rowIndex) => {
    const height = Number.parseFloat(row.style.height);
    if (!Number.isFinite(height)) return;
    rowHeights[String(rowIndex)] = Math.max(
      MIN_DATA_ROW_HEIGHT,
      Math.min(MAX_DATA_ROW_HEIGHT, Math.round(height)),
    );
  });
  return Object.keys(rowHeights).length > 0 ? rowHeights : undefined;
}

// Column widths are stored as <col style="width:Xpx"> entries in a
// <colgroup> written by spreadsheetToHTML() -- unlike row heights (set
// directly on each <tr>), a plain HTML table has no per-row equivalent
// element to hang a per-column width off other than <col>. The kind's
// leading coordinate-gutter <col> (present for 'standard'/'well-plate',
// absent for 'notebook' -- see spreadsheetToHTML()) is skipped so indices
// line up with data columns, not the table's own raw column count.
function extractColWidths(
  tableElement: HTMLTableElement,
  kind: SpreadsheetKind,
  cols: number,
): ColWidths | undefined {
  const allCols = Array.from(tableElement.querySelectorAll<HTMLTableColElement>('colgroup > col'));
  const dataCols = kind === 'notebook' ? allCols : allCols.slice(1);
  const colWidths: ColWidths = {};
  dataCols.slice(0, cols).forEach((col, colIndex) => {
    const width = Number.parseFloat(col.style.width);
    if (!Number.isFinite(width)) return;
    colWidths[String(colIndex)] = Math.max(
      MIN_DATA_COL_WIDTH,
      Math.min(MAX_DATA_COL_WIDTH, Math.round(width)),
    );
  });
  return Object.keys(colWidths).length > 0 ? colWidths : undefined;
}

function extractVisibleTableData(
  tableElement: HTMLTableElement,
  kind: SpreadsheetKind,
): AOA {
  const data: AOA = [];
  tableElement.querySelectorAll('tr').forEach((row, rowIndex) => {
    if (kind !== 'notebook' && rowIndex === 0) return;
    const rowData: CellValue[] = [];
    row.querySelectorAll(':scope > th, :scope > td').forEach((cell, cellIndex) => {
      if (kind !== 'notebook' && cellIndex === 0) return;
      rowData.push(cell.textContent?.trim() ?? '');
    });
    if (rowData.length > 0) data.push(rowData);
  });
  return data;
}

function parseTableBorder(tableElement: HTMLTableElement): number | undefined {
  const border = parseInt(tableElement.getAttribute('border') ?? '', 10);
  return Number.isInteger(border) ? Math.max(0, Math.min(MAX_TABLE_BORDER, border)) : undefined;
}

function getCellStyleAttribute(
  styles: CellStyles | undefined,
  appearance: SpreadsheetAppearance,
  col: number,
  row: number,
): string {
  const explicitStyle = styles?.[`${colLabel(col)}${row + 1}`];
  const style = explicitStyle
    ? `${getAppearanceCellStyle(appearance, col, row)};${explicitStyle}`
    : getAppearanceCellStyle(appearance, col, row);
  return ` style="${escapeHTMLAttribute(style)}"`;
}

function getRowHeightAttribute(rowHeights: RowHeights | undefined, row: number): string {
  const height = rowHeights?.[String(row)];
  return Number.isFinite(height) ? ` style="height:${height}px"` : '';
}

// A plain HTML table has no per-column element equivalent to a <tr> to hang
// a width off (unlike rows, sized directly via getRowHeightAttribute()) --
// <colgroup><col> is the standard mechanism instead. Emit it even before a
// user resizes anything: fixed table layout needs concrete initial column
// widths to remain stable while text is edited in TinyMCE. It must cover
// every column the *table* actually has, including the leading coordinate
// gutter for 'standard'/'well-plate' (absent for 'notebook') -- see
// spreadsheetToHTML() -- or the browser would misalign data-column widths
// onto the wrong physical columns.
function getColGroupHtml(
  colWidths: ColWidths | undefined,
  kind: SpreadsheetKind,
  cols: number,
  rowIndexWidth: number,
): string {
  let html = '<colgroup>';
  if (kind !== 'notebook') html += `<col style="width:${rowIndexWidth}px">`;
  for (let col = 0; col < cols; col++) {
    const width = colWidths?.[String(col)] ?? DEFAULT_DATA_COL_WIDTH;
    html += `<col style="width:${width}px">`;
  }
  html += '</colgroup>';
  return html;
}

function getCoordinateStyleAttribute(
  appearance: SpreadsheetAppearance,
  axis: 'column' | 'corner' | 'row',
): string {
  const dimensions: string[] = [];
  if (axis === 'row' || axis === 'corner') {
    dimensions.push(
      `width:${appearance.rowIndexWidth}px`,
      `min-width:${appearance.rowIndexWidth}px`,
      `max-width:${appearance.rowIndexWidth}px`,
    );
  }
  if (axis === 'column' || axis === 'corner') {
    dimensions.push(
      `height:${appearance.columnIndexHeight}px`,
      `min-height:${appearance.columnIndexHeight}px`,
      `max-height:${appearance.columnIndexHeight}px`,
    );
  }
  const style = `${getAppearanceCellStyle(appearance, 0, 0, false)};${dimensions.join(';')}`;
  return ` style="${escapeHTMLAttribute(style)}"`;
}

/** Convert column index to letter label (0=A, 25=Z, 26=AA). */
/**
 * Well plates are named the way plates are read: letters down the side (rows
 * A, B, C...) and numbers across the top (columns 1, 2, 3...), the opposite of
 * a normal sheet. The saved table already writes them like that; this does the
 * same for the live grid, whose headers jspreadsheet draws itself. They are
 * rewritten whenever the grid redraws (rows or columns added or removed...).
 * Formulas keep spreadsheet cell names: column letter first, then row number.
 */
function installWellPlateHeaders(container: HTMLElement, getKind: () => string | undefined): void {
  let wasPlate = false;
  let scheduled = false;
  const setText = (element: Element, text: string): void => {
    const first = element.firstChild;
    if (first && first.nodeType === Node.TEXT_NODE) {
      if (first.nodeValue !== text) first.nodeValue = text;
    } else if (element.textContent !== text) {
      element.textContent = text;
    }
  };
  const apply = (): void => {
    scheduled = false;
    const plate = getKind() === 'well-plate';
    if (!plate && !wasPlate) return;
    container.querySelectorAll('.jss_worksheet > thead > tr > [data-x]').forEach(header => {
      const x = Number.parseInt((header as HTMLElement).dataset.x ?? '', 10);
      if (Number.isInteger(x)) setText(header, plate ? String(x + 1) : colLabel(x));
    });
    container.querySelectorAll('.jss_worksheet > tbody td.jss_row[data-y]').forEach(header => {
      const y = Number.parseInt((header as HTMLElement).dataset.y ?? '', 10);
      if (!Number.isInteger(y)) return;
      // a row whose number is wrapped for a manually set height keeps its wrapper
      const target = header.querySelector('.jss-cell-clip') ?? header;
      setText(target, plate ? colLabel(y) : String(y + 1));
    });
    wasPlate = plate;
  };
  const schedule = (): void => {
    if (scheduled) return;
    scheduled = true;
    window.requestAnimationFrame(apply);
  };
  new MutationObserver(schedule).observe(container, { childList: true, subtree: true, characterData: true });
  schedule();
}

export function colLabel(index: number): string {
  let label = '';
  let current = index;
  do {
    label = String.fromCharCode(65 + (current % 26)) + label;
    current = Math.floor(current / 26) - 1;
  } while (current >= 0);
  return label;
}

function isolateSpreadsheetEditorKeys(
  input: HTMLTextAreaElement,
  onKeydown: (event: KeyboardEvent) => void,
): () => void {
  // Jspreadsheet's document handlers must never process keys belonging to
  // our separate textarea. In particular Enter can otherwise commit here
  // and immediately reopen a native editor; character keys can replace
  // the selected cell instead of editing the textarea's existing value.
  const handle = (event: KeyboardEvent): void => {
    if (event.target !== input) return;
    // Preserve the existing cell-history undo/redo handlers.
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'z') return;
    event.stopImmediatePropagation();
    if (event.type === 'keydown') onKeydown(event);
  };
  const types = ['keydown', 'keypress', 'keyup'] as const;
  types.forEach(type => window.addEventListener(type, handle, true));
  return () => types.forEach(type => window.removeEventListener(type, handle, true));
}

// Measure the value and font, never scrollWidth: feeding the editor's own
// previous width into the next measurement makes it grow while idle.
function measureRescueInputWidth(input: HTMLTextAreaElement): number {
  const style = window.getComputedStyle(input);
  const canvas = document.createElement('canvas');
  const context = canvas.getContext('2d');
  if (!context) return 60;
  context.font = [
    style.fontStyle,
    style.fontVariant,
    style.fontWeight,
    style.fontSize,
    style.fontFamily,
  ].join(' ');
  const textWidth = input.value.split(/\r?\n/).reduce(
    (maximum, line) => Math.max(maximum, context.measureText(line || ' ').width),
    0,
  );
  const chrome = Number.parseFloat(style.paddingLeft)
    + Number.parseFloat(style.paddingRight)
    + Number.parseFloat(style.borderLeftWidth)
    + Number.parseFloat(style.borderRightWidth);
  // Fixed breathing room for the caret.
  return Math.ceil(textWidth + chrome + 8);
}

function escapeHTML(value: string): string {
  const element = document.createElement('div');
  element.textContent = value;
  return element.innerHTML;
}

function escapeHTMLAttribute(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}
