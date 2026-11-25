/**
 * Check of dragging a row border with several rows selected (inline grid and popup).
 *
 *   node tests/manual/row-resize-selected-check.js [base-url]      (default http://localhost:8973; inventory: http://inventory.localhost:8975)
 *
 * Needs the app running with the build you want to test, its dev proxy, headless Google Chrome, and the test account of TEST-ACCOUNTS.md.
 * Static part (always run): the source has the fix. Browser part: logs in, creates a scratch experiment, opens it in edit mode (it can take
 * minutes to come up on a busy machine), runs the soak scenario `row-resize-selected` and deletes the experiment. Exit code 1 on any problem.
 * Add --static to skip the browser part.
 */
const fs = require('fs');
const path = require('path');
const { startChrome, sleep } = require('./cdp-lib');

const root = path.join(__dirname, '..', '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const args = process.argv.slice(2);
const base = args.find(a => /^https?:/.test(a)) || 'http://localhost:8973';
const results = [];
const check = (name, ok, detail) => { results.push({ name, ok: !!ok, detail: ok ? undefined : detail }); };

const src = read('src/ts/inline-spreadsheet.ts');
check('S1 a dragged row border is watched (press on the header bottom edge, release before the library)', /function watchRowBorderDrags/.test(src) && /rowBorderDragCommit = true/.test(src), 'missing');
check('S2 both onresizerow callbacks apply the drag to the selected rows', (src.match(/applyRowResizeToSelectedRows\(/g) || []).length >= 3, 'missing');
check('S9 the soak has a row-resize-selected scenario', /async 'row-resize-selected'\(\)/.test(read('tests/manual/spreadsheet-soak.js')), 'missing');

async function browserPart() {
  const chrome = await startChrome(1500, 1000);
  let id = null;
  const api = (method, url, body) => chrome.js(`const r = await fetch('/api/v2/${url}', { method: '${method}', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' }, body: ${body ? JSON.stringify(JSON.stringify(body)) : 'undefined'} }); return { status: r.status, loc: r.headers.get('Location') };`);
  try {
    await chrome.login(base, 'alice.tester@example.test', 'Zz-Test-Pass-4821!');
    for (let i = 0; i < 60 && /login\.php/.test(await chrome.js('return location.pathname')); i++) await sleep(1000);
    await chrome.nav(`${base}/experiments.php`);
    const made = await api('POST', 'experiments', { title: 'row-resize-selected check' });
    id = Number((made.loc || '').split('/').pop());
    check('B1 a scratch experiment was created', id > 0, JSON.stringify(made));
    if (!(id > 0)) return;
    await chrome.nav(`${base}/experiments.php?mode=edit&id=${id}`);
    for (let i = 0; i < 900 && !(await chrome.js('return !!(window.tinymce && tinymce.activeEditor && window.elabftwSpreadsheetDiagnostics)').catch(() => false)); i++) await sleep(1000);
    await chrome.js(`window.eval(${JSON.stringify(read('tests/manual/spreadsheet-soak.js'))}); window.__r = null; spreadsheetSoak({ seed: 5, sessions: 1, quick: true, keepTables: false, scenarios: ['row-resize-selected'] }).then(r => { window.__r = r; }, e => { window.__r = { error: String(e) }; }); return 1`);
    let report = null;
    for (let i = 0; i < 900 && !report; i++) { await sleep(1000); report = await chrome.js('return window.__r ? JSON.stringify(window.__r) : null'); }
    report = report ? JSON.parse(report) : { error: 'the scenario did not finish in 15 minutes' };
    check('B2 the row-resize-selected scenario ran without data loss or failures', !report.error && report.dataLossCount === 0 && report.otherFailureCount === 0, JSON.stringify({ error: report.error, dataLoss: report.dataLoss, failures: report.otherFailures }).slice(0, 1500));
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
