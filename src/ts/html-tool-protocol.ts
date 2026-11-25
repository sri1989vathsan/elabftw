/**
 * Puts a protocol (see protocol-text.ts) into the main text of the entry being edited as real structure: a title, headings, a numbered
 * step, spreadsheets for key/value lists and component lists, and the plate map as a well plate. One undo step.
 * @author eLabFTW contributors
 * @license AGPL-3.0
 */
import type { SpreadsheetData } from './inline-spreadsheet';
import type { Block } from './protocol-text';
import { escapeHTML } from './misc';

type Raw = Record<string, unknown>;

export interface ProtocolMakers {
  table: (message: Raw) => SpreadsheetData | null;
  plate: (message: Raw) => SpreadsheetData | null;
}

interface EditorLike {
  execCommand: (name: string, ui: boolean, value?: unknown) => void;
  focus: () => void;
  undoManager: { transact: (fn: () => void) => void };
  selection: { getNode: () => Element; setCursorLocation: (node: Node, offset: number) => void };
  dom: { select: (selector: string) => Element[] };
}

const paragraphs = (text: string): string => text.split(/\n{2,}/).map(part => `<p>${escapeHTML(part).replaceAll('\n', '<br>')}</p>`).join('');

/** The text blocks, as html, between two spreadsheets. */
function htmlOf(block: Block): string {
  switch (block.type) {
  case 'title':
    return `<h2>${escapeHTML(block.text)}</h2>${block.meta.map(line => `<p>${escapeHTML(line)}</p>`).join('')}`;
  case 'heading':
    return `<h${block.level}>${escapeHTML(block.text)}</h${block.level}>`;
  case 'text':
    return paragraphs(block.text);
  case 'step':
    return `<ol start="${block.number}"><li>${escapeHTML(block.text)}${block.lines.map(line => `<br>${escapeHTML(line)}`).join('')}</li></ol>`;
  default:
    return '';
  }
}

/** Inserts the blocks at the cursor; returns how many spreadsheets and plates were made. */
export function insertProtocol(editor: EditorLike, blocks: Block[], makers: ProtocolMakers): number {
  let sheets = 0;
  editor.focus();
  editor.undoManager.transact(() => {
    let html = '';
    const flush = (): void => {
      if (html === '') return;
      // the text ends in an empty paragraph that the cursor is put in: without it the cursor stays inside the last list item and the next
      // list or table is inserted into that item (a nested list: the steps came out as "b." and "iv.")
      editor.execCommand('mceInsertContent', false, `${html}<p data-protocol-caret="1"><br></p>`);
      html = '';
      const caret = editor.dom.select('[data-protocol-caret]')[0];
      if (caret) {
        caret.removeAttribute('data-protocol-caret');
        editor.selection.setCursorLocation(caret, 0);
      }
    };
    for (const block of blocks) {
      let sheet: SpreadsheetData | null = null;
      if (block.type === 'keyvalue' || block.type === 'table') {
        sheet = makers.table({ header: true, caption: block.caption, columns: block.columns.length > 0 ? block.columns : ['Name', 'Value'], rows: block.rows });
      } else if (block.type === 'plate') {
        sheet = makers.plate({ ...block });
      }
      if (sheet) {
        flush();
        editor.execCommand('elabftwInsertSpreadsheetData', false, sheet);
        sheets++;
      } else {
        html += htmlOf(block);
      }
    }
    flush();
  });
  return sheets;
}
