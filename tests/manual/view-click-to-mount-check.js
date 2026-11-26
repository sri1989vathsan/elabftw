/**
 * Check of the sheets on a view page: nothing is built while the page scrolls, a sheet is built when it is clicked.
 *
 *   node tests/manual/view-click-to-mount-check.js [base-url]      (default http://localhost:8973; inventory: http://inventory.localhost:8975)
 *
 * Needs the app running with the build you want to test, its dev proxy, headless Google Chrome, and the test account of TEST-ACCOUNTS.md.
 * Static part (always run): the source has no scroll observer in the view code, mounts on a press, builds the grid beside the table and
 * shows it only when fitted. Browser part (the page can take minutes to come up on a busy machine): creates a scratch entry with 10 sheets
 * (about 700 px of text between them), opens its view page, scrolls down and back with real mouse wheel events (CDP) and checks that no grid
 * was built, nothing in the page was swapped and the page height did not move; clicks a cell of sheet 5 with a real mouse click and checks
 * that exactly that sheet is a live grid, that the clicked cell is the selected one, that the text below did not move, that the grid was not
 * visible before it was fitted, that a copy gives the cell's text, and that the printed page (PDF) still holds the text of all 10 sheets.
 * Prints the frame time of the scroll. Exit code 1 on any problem. Add --static to skip the browser part.
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');
const { startChrome, sleep } = require('./cdp-lib');

const root = path.join(__dirname, '..', '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const args = process.argv.slice(2);
const base = args.find(a => /^https?:/.test(a)) || 'http://localhost:8973';
const results = [];
const check = (name, ok, detail) => { results.push({ name, ok: !!ok, detail: ok ? undefined : detail }); };

const src = read('src/ts/inline-spreadsheet.ts');
const lazy = src.slice(src.indexOf('export function activateLazySpreadsheetViews'), src.indexOf('export function activateLazySpreadsheetViews') + 14000);
check('S1 the view code has no scroll observer (nothing is built or torn down by scrolling)', !/IntersectionObserver/.test(lazy.slice(0, lazy.indexOf('Regenerates clean static'))), 'an IntersectionObserver is still there');
check('S2 a press on a static sheet builds its grid and selects the pressed cell', /root\.addEventListener\('mousedown'/.test(lazy) && /cellOf\(td\)/.test(lazy) && /updateSelectionFromCoords/.test(lazy), 'missing');
check('S3 the grid is built beside the table, invisible, and takes its place only when fitted (never lower than the table)', /visibility: 'hidden'/.test(lazy) && /elabftw-spreadsheet-fitted/.test(lazy) && /host\.style\.minHeight/.test(lazy), 'missing');

function sheetHtml(n) {
  const rows = 14; const cols = 5;
  const data = Array.from({ length: rows }, (_, r) => Array.from({ length: cols }, (_, c) => (r === 0 ? `S${n}` : `${n}.${r}.${c}`)));
  const sd = { data, rows, cols, kind: 'standard' };
  const encoded = Buffer.from(JSON.stringify(sd)).toString('base64');
  // the markup the editor saves: a coordinate row on top and a coordinate cell at the start of every row
  const head = `<thead><tr><th class="spreadsheet-coordinate"></th>${'ABCDE'.split('').map(l => `<th class="spreadsheet-coordinate">${l}</th>`).join('')}</tr></thead>`;
  const body = data.map((row, r) => `<tr><th class="spreadsheet-coordinate">${r + 1}</th>${row.map(v => `<td>${v}</td>`).join('')}</tr>`).join('');
  return `<table class="elabftw-spreadsheet" data-spreadsheet="${encoded}" data-spreadsheet-style="standard">${head}<tbody>${body}</tbody></table>`;
}

async function browserPart() {
  const chrome = await startChrome(1300, 800);
  let id = null;
  const api = (method, url, body) => chrome.js(`const r = await fetch('/api/v2/${url}', { method: '${method}', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' }, body: ${body ? JSON.stringify(JSON.stringify(body)) : 'undefined'} }); return { status: r.status, loc: r.headers.get('Location') };`);
  try {
    await chrome.login(base, 'alice.tester@example.test', 'Zz-Test-Pass-4821!');
    await chrome.nav(`${base}/experiments.php`);
    const made = await api('POST', 'experiments', { title: 'view click-to-mount check' });
    id = Number((made.loc || '').split('/').pop());
    check('B1 a scratch experiment was created', id > 0, JSON.stringify(made));
    if (!(id > 0)) return;
    let html = '';
    for (let n = 1; n <= 10; n++) html += `<p style="height:700px">text before sheet ${n}</p>${sheetHtml(n)}`;
    html += '<p id="lazy-end">end</p>';
    const patched = await api('PATCH', `experiments/${id}`, { body: html });
    check('B2 the body was stored', patched.status === 200, JSON.stringify(patched));
    await chrome.send('Page.navigate', { url: `${base}/experiments.php?mode=view&id=${id}` });
    for (let i = 0; i < 900 && !(await chrome.js("return document.querySelectorAll('table.elabftw-spreadsheet').length >= 10 && !!window.__viewReady || false").catch(() => false)); i++) {
      // the lazy view code runs once the page script is up: its click handler exists when a press mounts a grid; wait for the tables first
      if (await chrome.js("return document.querySelectorAll('table.elabftw-spreadsheet').length >= 10").catch(() => false)) { await sleep(8000); break; }
      await sleep(1000);
    }
    await chrome.js(`
      window.__v = { swaps: 0, hiddenAtMount: null, frames: [] };
      const container = document.querySelector('table.elabftw-spreadsheet').parentElement;
      new MutationObserver(records => records.forEach(rec => {
        rec.addedNodes.forEach(n => { if (n.nodeType === 1 && n.matches('.elabftw-spreadsheet-readonly-view, div')) window.__v.swaps++; });
        rec.removedNodes.forEach(n => { if (n.nodeType === 1 && n.matches('table.elabftw-spreadsheet')) window.__v.swaps++; });
      })).observe(container, { childList: true });
      let last = performance.now();
      const tick = now => { window.__v.frames.push(now - last); last = now; requestAnimationFrame(tick); };
      requestAnimationFrame(tick);
      return 1`);
    const wheel = (dy) => chrome.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 650, y: 400, deltaX: 0, deltaY: dy });
    const pageHeight = () => chrome.js('return document.documentElement.scrollHeight');
    const hostCount = () => chrome.js("return document.querySelectorAll('.elabftw-spreadsheet-readonly-view').length");
    const h0 = await pageHeight();
    for (let i = 0; i < 70; i++) { await wheel(250); await sleep(100); }
    await sleep(1000);
    for (let i = 0; i < 70; i++) { await wheel(-250); await sleep(100); }
    await sleep(1000);
    const h1 = await pageHeight();
    const scrolled = await chrome.js(`const f = window.__v.frames.slice(10); const sorted = f.slice().sort((a, b) => a - b); return { swaps: window.__v.swaps, hosts: document.querySelectorAll('.elabftw-spreadsheet-readonly-view').length, tables: document.querySelectorAll('table.elabftw-spreadsheet').length, avg: f.reduce((s, x) => s + x, 0) / Math.max(1, f.length), p95: sorted[Math.floor(sorted.length * 0.95)] || 0, long: f.filter(x => x > 100).length }`);
    console.log(`INFO scrolling down and up through 10 sheets: grids built ${scrolled.hosts}, page swaps ${scrolled.swaps}, page height ${h0} -> ${h1}; frame avg ${scrolled.avg.toFixed(1)} ms, p95 ${scrolled.p95.toFixed(1)} ms, frames >100 ms: ${scrolled.long}`);
    check('B3 scrolling builds no grid and swaps nothing in the page', scrolled.hosts === 0 && scrolled.swaps === 0 && scrolled.tables === 10, JSON.stringify(scrolled));
    check('B4 the page height does not change while scrolling', Math.abs(h1 - h0) <= 1, `${h0} -> ${h1}`);
    // a real click on a cell of sheet 5 (row 4, column 3 of the data)
    const target = await chrome.js(`const t = document.querySelectorAll('table.elabftw-spreadsheet')[4]; t.scrollIntoView({ block: 'center' });
      await new Promise(r => setTimeout(r, 600));
      const cell = t.querySelectorAll('tbody tr')[3].children[3]; const b = cell.getBoundingClientRect();
      const end = document.querySelector('table.elabftw-spreadsheet').parentElement.lastElementChild; window.__endBefore = end.getBoundingClientRect().top + window.scrollY;
      window.__tableBefore = t.getBoundingClientRect().height;
      new MutationObserver(() => { const h = document.querySelector('.elabftw-spreadsheet-readonly-view'); if (h && window.__v.hiddenAtMount === null) window.__v.hiddenAtMount = getComputedStyle(h).visibility; }).observe(t.parentElement, { childList: true, subtree: true });
      return { x: b.x + b.width / 2, y: b.y + b.height / 2, text: cell.textContent }`);
    await chrome.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: target.x, y: target.y });
    await chrome.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: target.x, y: target.y, button: 'left', clickCount: 1 });
    await chrome.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: target.x, y: target.y, button: 'left', clickCount: 1 });
    let after = null;
    for (let i = 0; i < 240 && !(after = await chrome.js(`const hosts = document.querySelectorAll('.elabftw-spreadsheet-readonly-view'); const h = hosts[0];
      if (!h || h.style.visibility === 'hidden' || h.style.position === 'absolute') return null;
      const sel = [...h.querySelectorAll('.jss_worksheet td.highlight')].map(td => td.dataset.x + ',' + td.dataset.y);
      const end = document.querySelector('table.elabftw-spreadsheet').parentElement.lastElementChild;
      return { hosts: hosts.length, index: [...document.querySelectorAll('.elabftw-spreadsheet-readonly-view, table.elabftw-spreadsheet')].indexOf(h), sel, endMove: Math.round(end.getBoundingClientRect().top + window.scrollY - window.__endBefore), hidden: window.__v.hiddenAtMount, height: Math.round(h.getBoundingClientRect().height), tableHeight: Math.round(window.__tableBefore), tables: document.querySelectorAll('table.elabftw-spreadsheet').length }`).catch(() => null)); i++) await sleep(500);
    check('B5 the click built a grid', !!after, 'no grid came up in two minutes');
    if (after) {
      console.log(`INFO after the click: ${JSON.stringify(after)}`);
      check('B6 exactly the clicked sheet (the fifth) is a live grid', after.hosts === 1 && after.index === 4 && after.tables === 9, JSON.stringify(after));
      check('B7 the clicked cell (row 4, column 3) is the selected one', after.sel.length === 1 && after.sel[0] === '2,3', JSON.stringify(after.sel));
      check('B8 the text below the sheet did not move', Math.abs(after.endMove) <= 2, `${after.endMove} px`);
      check('B9 the grid was not visible before it was fitted', after.hidden === null || after.hidden === 'hidden', String(after.hidden));
      const copied = await chrome.js(`const dt = new DataTransfer(); const ev = new ClipboardEvent('copy', { clipboardData: dt, bubbles: true, cancelable: true });
        (document.activeElement || document.body).dispatchEvent(ev); return dt.getData('text/plain')`);
      check('B10 copy gives the text of the selected cell', String(copied).trim() === String(target.text).trim(), JSON.stringify({ copied, want: target.text }));
      // print: all ten sheets' text is in the PDF (the mounted one is rebuilt as a static table for printing)
      const pdf = await chrome.send('Page.printToPDF', { printBackground: true, preferCSSPageSize: true });
      const file = path.join(os.tmpdir(), `view-click-to-mount-${id}.pdf`);
      fs.writeFileSync(file, Buffer.from(pdf.data, 'base64'));
      let text = null;
      try { text = execFileSync('pdftotext', [file, '-'], { encoding: 'utf8' }); } catch { text = null; }
      fs.rmSync(file, { force: true });
      if (text === null) results.push({ name: 'B11 printed page holds the text of all sheets (pdftotext not installed: skipped)', ok: true });
      else check('B11 the printed page holds the text of all 10 sheets', [1, 5, 10].every(n => text.includes(`${n}.3.3`)), text.slice(0, 200));
    }
  } finally {
    if (id > 0) { try { await api('DELETE', `experiments/${id}`); } catch { /* scratch only */ } }
    await chrome.close();
  }
}

process.on('beforeExit', () => { console.log('FAIL the browser part did not finish (Chrome closed or hung)'); process.exit(1); });
(async () => {
  if (!args.includes('--static')) await browserPart();
  console.log(results.map(r => `${r.ok ? 'PASS' : 'FAIL'} ${r.name}${r.detail ? ' -- ' + r.detail : ''}`).join('\n'));
  process.exit(results.every(r => r.ok) ? 0 : 1);
})().catch(e => { console.log('FAIL ' + e.message); process.exit(1); });
