/**
 * Check of resizing a spreadsheet through the popup's Rows and Columns boxes.
 *
 *   node tests/manual/spreadsheet-resize-check.js [base-url]      (default http://localhost:8973; inventory: http://inventory.localhost:8975)
 *
 * Needs the app running, headless Google Chrome, and the test account of TEST-ACCOUNTS.md. Static part: the source keeps the size limit, the
 * Apply button and the plate lock, and the soak has the scenario. Browser part: runs the soak scenario `resize-through-popup` on a scratch
 * experiment (big inserts, grow, spinner, shrink, Undo, above 400 (clamped to 400 with no message), Update, save, plate lock). Exit code 1 on any data loss or failure, so
 * a build where resizing is broken (the Apply button does nothing, sizes reset, values lost) fails. --static skips the browser part.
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
check('S1 the size limit and the Apply button exist', /const MAX_DIMENSION = 400/.test(src) && /Apply row and column count/.test(src) && /ui\.resizeBtn\.addEventListener\('click', applyDimensions\)/.test(src), 'missing');
check('S2 a well plate locks the size boxes', /ui\.rowsInput\.disabled = plateLocked/.test(src), 'missing');
check('S3 resizing keeps data and styles', /const resizeSpreadsheet = /.test(src) && /resizeData\(readRawData\(\), rows, cols\)/.test(src), 'missing');
check('S4 the soak has the resize-through-popup scenario', /async 'resize-through-popup'\(\)/.test(read('tests/manual/spreadsheet-soak.js')), 'missing');

async function browserPart() {
  const chrome = await startChrome(1500, 1000);
  let id = null;
  const api = (method, url, body) => chrome.js(`const r = await fetch('/api/v2/${url}', { method: '${method}', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' }, body: ${body ? JSON.stringify(JSON.stringify(body)) : 'undefined'} }); return { status: r.status, loc: r.headers.get('Location') };`);
  try {
    log('start'); await chrome.login(base, 'alice.tester@example.test', 'Zz-Test-Pass-4821!');
    for (let i = 0; i < 60 && /login\.php/.test(await chrome.js('return location.pathname')); i++) await sleep(1000);
    log('logged in'); await chrome.nav(`${base}/experiments.php`); log('on list');
    const made = await api('POST', 'experiments', { title: 'resize check' });
    log('experiment created');
    id = Number((made.loc || '').split('/').pop());
    check('B1 a scratch experiment was created', id > 0, JSON.stringify(made));
    if (!(id > 0)) return;
    await chrome.nav(`${base}/experiments.php?mode=edit&id=${id}`);
    for (let i = 0; i < 40 && !(await chrome.js('return !!(window.tinymce && tinymce.activeEditor && window.elabftwSpreadsheetDiagnostics)')); i++) await sleep(500);
    log('editor ready: ' + (await chrome.js('return !!(window.tinymce && tinymce.activeEditor && window.elabftwSpreadsheetDiagnostics)')));
    await chrome.js(`window.eval(${JSON.stringify(read('tests/manual/spreadsheet-soak.js'))}); window.__r = null; spreadsheetSoak({ seed: 5, sessions: 1, quick: true, keepTables: true, scenarios: ['resize-through-popup'] }).then(r => { window.__r = r; }, e => { window.__r = { error: String(e) }; }); return 1`);
    let report = null;
    for (let i = 0; i < 700 && !report; i++) { await sleep(1000); report = await chrome.js('return window.__r ? JSON.stringify(window.__r) : null'); }
    report = report ? JSON.parse(report) : { error: 'the scenario did not finish in 12 minutes' };
    check('B2 the resize-through-popup scenario ran without data loss or failures', !report.error && report.dataLossCount === 0 && report.otherFailureCount === 0, JSON.stringify({ error: report.error, dataLoss: report.dataLoss, failures: report.otherFailures }).slice(0, 1200));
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
