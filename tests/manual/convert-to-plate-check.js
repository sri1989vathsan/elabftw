/**
 * Check of "Convert to well plate" in the spreadsheet popup.
 *
 *   node tests/manual/convert-to-plate-check.js [base-url]      (default http://localhost:8973; inventory: http://inventory.localhost:8975)
 *
 * Needs the app running with the build you want to test, its dev proxy, headless Google Chrome, and the test account of TEST-ACCOUNTS.md.
 * Static part (no app needed, always run): the source has the hidden button, the shape detection, Undo conversion and a What's new entry. Browser part: logs in, creates a scratch experiment, opens it in edit mode, runs the soak scenario
 * `convert-to-plate` (no button on a 5 x 7 sheet; it appears live when resized to 3 x 4 / 4 x 6 and names the plate; converting, Undo conversion,
 * Update; a 9 x 13 sheet with labels A-H / 1-12 and text, numbers, a formula is a 96-well plate with the labels dropped, compared value by value in the plate popup, after Undo conversion, in the saved wells and in the plate's table; stored plates hold values and colour at the same
 * row and column, save and reload keep them) and then prints the experiment page
 * to PDF to see that the converted values are in it. The scratch experiment is deleted. Exit code 1 on any problem.
 * Add --static to skip the browser part.
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { startChrome, sleep } = require('./cdp-lib');

const root = path.join(__dirname, '..', '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const args = process.argv.slice(2);
const base = args.find(a => /^https?:/.test(a)) || 'http://localhost:8973';
const results = [];
const log = m => { if (process.env.DEBUG) console.error(`[${new Date().toISOString().slice(11, 19)}] ${m}`); };
const check = (name, ok, detail) => { results.push({ name, ok: !!ok, detail: ok ? undefined : detail }); };

const src = read('src/ts/inline-spreadsheet.ts');
check('S1 a Convert to well plate button exists and starts hidden', /inline-spreadsheet-convert-plate/.test(src) && /convertPlateBtn\.hidden = true/.test(src), 'missing');
check('S2 the plate is detected from the sheet\'s shape (used range, sheet size, label row and column)', /export function detectWellPlate/.test(src) && /hasPlateLabels/.test(src), 'missing');
check('S3 the button names the detected plate and is shown only on a match', /Convert to \$\{match\.wells\}-well plate…/.test(src) && /convertPlateBtn\.hidden = match === null/.test(src), 'missing');
check('S4 the match is looked at again while the popup is open, and Undo conversion restores the sheet', /window\.setInterval\(refreshConvertPlate/.test(src) && /Undo conversion/.test(src) && /beforePlateConversion/.test(src), 'missing');
check('S5 no size picker or cut-off box any more; the label row and column are dropped (offset)', !/Cut off the cells that do not fit/.test(src) && /source\.data\[row \+ offset\]\?\.\[col \+ offset\]/.test(src), 'old flow or mapping changed');
check('S5b the plate\'s table (Table tab) is filled with the sheet\'s values and formulas of a labelled sheet move with their cells', /plateTable: \{ columns: \['Sample'\], rows: tableRows \}/.test(src) && /shiftFormulaReferences\(value, -offset, -offset, true\)/.test(src), 'missing');
check('S6 the soak has a convert-to-plate scenario', /async 'convert-to-plate'\(\)/.test(read('tests/manual/spreadsheet-soak.js')), 'missing');
check('S7 What\'s new entry exists', /"convert-sheet-to-well-plate"/.test(read('src/whats-new.json')), 'missing');

async function browserPart() {
  const chrome = await startChrome(1500, 1000);
  let id = null;
  const api = (method, url, body) => chrome.js(`const r = await fetch('/api/v2/${url}', { method: '${method}', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' }, body: ${body ? JSON.stringify(JSON.stringify(body)) : 'undefined'} }); return { status: r.status, loc: r.headers.get('Location') };`);
  try {
    log('start'); await chrome.login(base, 'alice.tester@example.test', 'Zz-Test-Pass-4821!');
    for (let i = 0; i < 60 && /login\.php/.test(await chrome.js('return location.pathname')); i++) await sleep(1000);
    log('logged in'); await chrome.nav(`${base}/experiments.php`); log('on list');
    const made = await api('POST', 'experiments', { title: 'convert-to-plate check' });
    log('experiment created');
    id = Number((made.loc || '').split('/').pop());
    check('B1 a scratch experiment was created', id > 0, JSON.stringify(made));
    if (!(id > 0)) return;
    await chrome.nav(`${base}/experiments.php?mode=edit&id=${id}`);
    for (let i = 0; i < 40 && !(await chrome.js('return !!(window.tinymce && tinymce.activeEditor && window.elabftwSpreadsheetDiagnostics)')); i++) await sleep(500);
    log('editor ready: ' + (await chrome.js('return !!(window.tinymce && tinymce.activeEditor && window.elabftwSpreadsheetDiagnostics)')));
    await chrome.js(`window.eval(${JSON.stringify(read('tests/manual/spreadsheet-soak.js'))}); window.__r = null; spreadsheetSoak({ seed: 5, sessions: 1, quick: true, keepTables: true, scenarios: ['convert-to-plate'] }).then(r => { window.__r = r; }, e => { window.__r = { error: String(e) }; }); return 1`);
    let report = null;
    for (let i = 0; i < 240 && !report; i++) { await sleep(1000); report = await chrome.js('return window.__r ? JSON.stringify(window.__r) : null'); }
    report = report ? JSON.parse(report) : { error: 'the scenario did not finish in 4 minutes' };
    check('B2 the convert-to-plate scenario ran without data loss or failures', !report.error && report.dataLossCount === 0 && report.otherFailureCount === 0, JSON.stringify({ error: report.error, dataLoss: report.dataLoss, failures: report.otherFailures }).slice(0, 1200));
    // after a reload the plate must still be a plate with the values
    await sleep(1500);
    await chrome.nav(`${base}/experiments.php?mode=view&id=${id}`);
    await sleep(2500);
    const view = await chrome.js(`const text = document.body.innerText; return { a1: /a1/.test(text), y9: /y9/.test(text), mid: /mid/.test(text) }`);
    check('B3 after save and reload the view page shows the converted values', view.a1 && view.y9 && view.mid, JSON.stringify(view));
    const pdf = await chrome.send('Page.printToPDF', { printBackground: true, preferCSSPageSize: true });
    const file = path.join(require('os').tmpdir(), `convert-to-plate-${id}.pdf`);
    fs.writeFileSync(file, Buffer.from(pdf.data, 'base64'));
    let text = '';
    try { text = execFileSync('pdftotext', [file, '-'], { encoding: 'utf8' }); } catch { text = null; }
    if (text === null) results.push({ name: 'B4 printed page holds the converted values (pdftotext not installed: skipped)', ok: true });
    else check('B4 the printed page holds the converted values', /a1/.test(text) && /y9/.test(text) && /mid/.test(text), text.slice(0, 300));
    fs.rmSync(file, { force: true });
  } finally {
    if (id > 0) { try { await api('DELETE', `experiments/${id}`); } catch { /* scratch only */ } }
    await chrome.close();
  }
}

process.on('exit', c => log('exit ' + c));
// the browser vanishing (closed by someone else) leaves a promise pending forever and node would exit 0 silently
process.on('beforeExit', () => { console.log('FAIL the browser part did not finish (Chrome closed or hung)'); process.exit(1); });
(async () => {
  if (!args.includes('--static')) {
    try { await browserPart(); } catch (error) { check('B0 the browser part ran', false, String(error.message || error).slice(0, 400)); }
  }
  const failed = results.filter(r => !r.ok);
  results.forEach(r => console.log(`${r.ok ? 'PASS' : 'FAIL'} ${r.name}${r.detail ? ' :: ' + r.detail : ''}`));
  console.log(failed.length === 0 ? 'ALL OK' : `${failed.length} problem(s)`);
  process.exit(failed.length === 0 ? 0 : 1);
})();
