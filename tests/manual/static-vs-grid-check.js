/**
 * Check that a sheet on a view page looks the same before and after the first click: the static saved <table> (drawn by the CSS in
 * main.scss, "drawn like the grid") and the jspreadsheet grid that replaces it (buildReadOnlySpreadsheetHost).
 *
 *   node tests/manual/static-vs-grid-check.js [base-url]      (default http://localhost:8973; inventory: http://inventory.localhost:8975)
 *
 * Needs the app running with the build you want to test, its dev proxy, headless Google Chrome and the test account of TEST-ACCOUNTS.md.
 * Makes a scratch entry with one sheet as the editor saves it (coordinate row and column, inline cell styles, saved column widths) and a
 * plate saved as a spreadsheet (plateView "sheet"). Measures, before the click and after the grid is shown: the size of the table, the
 * height of every row, and for the first cells of every row the width, height, font size and weight, padding, line height, background,
 * text colour, alignment and vertical alignment. Sizes must agree within 1 px, the rest exactly. Also checks that a plate saved as a
 * spreadsheet is a table with its values before the click (not the empty compact-plate placeholder) and that the printed page still holds the text.
 * Exit code 1 on any problem.
 */
const { startChrome, sleep } = require('./cdp-lib');

const base = (process.argv.slice(2).find(a => /^https?:/.test(a)) || 'http://localhost:8973').replace(/\/$/, '');
const results = [];
const check = (name, ok, detail) => { results.push({ name, ok: !!ok, detail: ok ? undefined : detail }); };

const cellStyle = (extra = '') => `border:1px solid rgb(206,212,218);padding:8px;vertical-align:middle;${extra}`;
const coord = (inner, extra = '') => `<th class="spreadsheet-coordinate" style="border:1px solid #ced4da;padding:8px;vertical-align:middle;${extra}">${inner}</th>`;

function sheetHtml() {
  const rows = 5; const cols = 4; const widths = [90, 120, 100, 110];
  const data = [['Name', 'Conc', 'Vol', 'Note'], ['alpha one', '10', '20', 'ok'], ['beta', '13.5', '21', 'ok'], ['gamma two words', '17', '22', 'ok'], ['delta', '20.5', '23', 'ok']];
  const sd = { data, rows, cols, kind: 'standard', colWidths: Object.fromEntries(widths.map((w, i) => [String(i), w])) };
  const encoded = Buffer.from(JSON.stringify(sd)).toString('base64');
  const letters = 'ABCD'.split('');
  const head = `<thead><tr>${coord(' ', 'width:42px;min-width:42px;height:30px;')}${letters.map((l, i) => coord(l, `height:30px;width:${widths[i]}px;`)).join('')}</tr></thead>`;
  const body = data.map((row, r) => `<tr>${coord(String(r + 1), 'width:42px;min-width:42px;')}${row.map(v => `<td style="${cellStyle(r === 0 ? 'background-color:rgb(255,205,0);text-align:left;font-weight:bold;' : '')}">${v}</td>`).join('')}</tr>`).join('');
  const total = 42 + widths.reduce((a, b) => a + b, 0);
  return `<table class="elabftw-spreadsheet" style="border-collapse:collapse;margin-left:0px;margin-right:auto;min-width:25%;width:${total}px;border:1px solid rgb(206,212,218);" data-spreadsheet="${encoded}" data-spreadsheet-style="standard">${head}<tbody>${body}</tbody></table>`;
}

function plateHtml() {
  const sd = { data: [['a1', 'b1', 'c1'], ['a2', 'b2', 'c2']], rows: 2, cols: 3, kind: 'well-plate', plateSize: 6, plateView: 'sheet' };
  const encoded = Buffer.from(JSON.stringify(sd)).toString('base64');
  const head = `<thead><tr>${coord(' ')}${['1', '2', '3'].map(l => coord(l)).join('')}</tr></thead>`;
  const body = sd.data.map((row, r) => `<tr>${coord('AB'[r])}${row.map(v => `<td>${v}</td>`).join('')}</tr>`).join('');
  return `<table class="elabftw-spreadsheet" data-spreadsheet="${encoded}" data-spreadsheet-style="well-plate" data-well-plate="6"><caption>6-well plate</caption>${head}<tbody>${body}</tbody></table>`;
}

// runs in the page: the numbers and styles of a table (static) or a grid worksheet, same shape for both
const MEASURE = `
const rows = Array.from(root.querySelectorAll(kind === 'static' ? 'tr' : '.jss_worksheet tr')).slice(0, 6);
// a zebra stripe is on the row in the table and on every cell in the grid: compare what is seen
const effectiveBg = el => { const layers = []; for (let e = el; e; e = e.parentElement) { const m = getComputedStyle(e).backgroundColor.match(/[\\d.]+/g).map(Number); const a = m.length > 3 ? m[3] : 1; if (a > 0) layers.push([m[0], m[1], m[2], a]); if (a === 1) break; }
  let out = [255, 255, 255]; layers.reverse().forEach(([r, g, bl, a]) => { out = [r, g, bl].map((v, i) => v * a + out[i] * (1 - a)); }); return 'rgb(' + out.map(Math.round).join(', ') + ')'; };
const pick = el => { const c = getComputedStyle(el), b = el.getBoundingClientRect();
  return { w: b.width, h: b.height, fs: c.fontSize, fw: c.fontWeight, pad: c.padding, lh: c.lineHeight, bg: effectiveBg(el), col: c.color, ta: c.textAlign, va: c.verticalAlign }; };
const whole = kind === 'static' ? root : root.querySelector('.jss_worksheet');
return { rows: rows.map(r => ({ h: r.getBoundingClientRect().height, cells: Array.from(r.children).slice(0, 5).map(pick) })), table: { w: whole.getBoundingClientRect().width, h: whole.getBoundingClientRect().height } };`;

async function browserPart() {
  const chrome = await startChrome(1300, 900);
  let id = null;
  const api = (method, url, body) => chrome.js(`const r = await fetch('/api/v2/${url}', { method: '${method}', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' }, body: ${body ? JSON.stringify(JSON.stringify(body)) : 'undefined'} }); return { status: r.status, loc: r.headers.get('Location') };`);
  try {
    await chrome.login(base, 'alice.tester@example.test', 'Zz-Test-Pass-4821!');
    await chrome.nav(`${base}/experiments.php`);
    const made = await api('POST', 'experiments', { title: 'static vs grid check' });
    id = Number((made.loc || '').split('/').pop());
    check('B1 a scratch experiment was created', id > 0, JSON.stringify(made));
    if (!(id > 0)) return;
    await api('PATCH', `experiments/${id}`, { body: `<p>before</p>${sheetHtml()}<p>between</p>${plateHtml()}<p>after</p>` });
    await chrome.send('Page.navigate', { url: `${base}/experiments.php?mode=view&id=${id}` });
    for (let i = 0; i < 300 && !(await chrome.js("return document.querySelectorAll('table.elabftw-spreadsheet').length >= 2").catch(() => false)); i++) await sleep(1000);
    await sleep(8000);
    const before = await chrome.js(`const root = document.querySelector('table.elabftw-spreadsheet[data-spreadsheet-style="standard"]'); const kind = 'static'; ${MEASURE}`);
    const plate = await chrome.js(`const t = document.querySelector('table.elabftw-spreadsheet[data-spreadsheet-style="well-plate"]'); if (!t) return null; const c = getComputedStyle(t); return { display: c.display, visibility: c.visibility, text: t.innerText, w: t.getBoundingClientRect().width, h: t.getBoundingClientRect().height }`);
    check('B2 a plate saved as a spreadsheet is a visible table with its values before the click, not the empty placeholder', plate && plate.display === 'table' && plate.visibility === 'visible' && /a1/.test(plate.text) && /c2/.test(plate.text), JSON.stringify(plate));
    const pos = await chrome.js(`const t = document.querySelector('table.elabftw-spreadsheet[data-spreadsheet-style="standard"]'); t.scrollIntoView({ block: 'center' }); await new Promise(r => setTimeout(r, 500)); const b = t.querySelectorAll('tbody tr')[1].children[2].getBoundingClientRect(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 }`);
    await chrome.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pos.x, y: pos.y });
    await chrome.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: pos.x, y: pos.y, button: 'left', clickCount: 1 });
    await chrome.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pos.x, y: pos.y, button: 'left', clickCount: 1 });
    let ready = false;
    for (let i = 0; i < 120 && !ready; i++) { await sleep(1000); ready = await chrome.js(`const h = document.querySelector('.elabftw-spreadsheet-readonly-view'); return !!h && h.style.visibility !== 'hidden' && h.style.position !== 'absolute'`).catch(() => false); }
    check('B3 the click built a grid', ready, 'no grid in two minutes');
    if (!ready) return;
    await sleep(1500);
    const after = await chrome.js(`const root = document.querySelector('.elabftw-spreadsheet-readonly-view'); const kind = 'grid'; ${MEASURE}`);
    const near = (a, b) => Math.abs(a - b) <= 1;
    const diffs = [];
    if (!near(before.table.w, after.table.w)) diffs.push(`table width ${before.table.w} vs ${after.table.w}`);
    if (!near(before.table.h, after.table.h)) diffs.push(`table height ${before.table.h} vs ${after.table.h}`);
    before.rows.forEach((row, r) => {
      const g = after.rows[r];
      if (!g) { diffs.push(`row ${r} missing in the grid`); return; }
      if (!near(row.h, g.h)) diffs.push(`row ${r} height ${row.h} vs ${g.h}`);
      row.cells.forEach((cell, c) => {
        const gc = g.cells[c];
        if (!gc) { diffs.push(`cell ${r},${c} missing`); return; }
        ['w', 'h'].forEach(k => { if (!near(cell[k], gc[k])) diffs.push(`cell ${r},${c} ${k} ${cell[k]} vs ${gc[k]}`); });
        ['fs', 'fw', 'pad', 'lh', 'bg', 'col', 'ta', 'va'].forEach(k => { if (cell[k] !== gc[k]) diffs.push(`cell ${r},${c} ${k} ${cell[k]} vs ${gc[k]}`); });
      });
    });
    // the grid marks the selected row and column of the clicked cell in its coordinate cells: that is a selection, not a look
    const real = diffs.filter(d => !/ bg rgb\(2[0-9]{2}, 2[0-9]{2}, 2[0-9]{2}\) vs rgb\(220, 220, 220\)/.test(d) && !/ bg rgb\(220, 220, 220\) vs /.test(d));
    check('B4 table, rows and cells measure the same before and after the click (within 1 px; styles equal)', real.length === 0, real.slice(0, 12).join('; '));
    const pdf = await chrome.send('Page.printToPDF', { printBackground: true, preferCSSPageSize: true });
    check('B5 the page still prints', !!(pdf && pdf.data && pdf.data.length > 1000), 'no pdf');
  } finally {
    if (id > 0) { try { await api('DELETE', `experiments/${id}`); } catch { /* scratch only */ } }
    await chrome.close();
  }
}

process.on('beforeExit', () => { console.log('FAIL the browser part did not finish (Chrome closed or hung)'); process.exit(1); });
(async () => {
  await browserPart();
  console.log(results.map(r => `${r.ok ? 'PASS' : 'FAIL'} ${r.name}${r.detail ? ' -- ' + r.detail : ''}`).join('\n'));
  process.exit(results.every(r => r.ok) ? 0 : 1);
})().catch(e => { console.log('FAIL ' + e.message); process.exit(1); });
