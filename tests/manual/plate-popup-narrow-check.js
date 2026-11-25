/**
 * Check of the well plate popup in narrow windows.
 *
 *   node tests/manual/plate-popup-narrow-check.js [base-url]      (default http://localhost:8973; inventory: http://inventory.localhost:8975)
 *
 * Needs the app running with the build you want to test, its dev proxy, headless Google Chrome, and the test account of TEST-ACCOUNTS.md.
 * Static part (always run): the plate is fitted to its column (ResizeObserver, minimum well size) and the popup stacks through a container
 * query on the popup. Browser part: for window widths 1400, 800, 560 and 420 px it runs the soak scenario `plate-popup-narrow` twice: with
 * the popup forced to 1200, 800, 600 and 420 px, and at the popup's natural width in that window. For a 6-, 24-, 96- and 384-well plate:
 * the whole plate visible without sideways scrolling, wells at least 10 px, stacked at 700 px and below, drag-select A1 to B3 = 6 wells.
 * Exit code 1 on any problem. Add --static to skip the browser part.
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

const view = read('src/ts/well-plate-view.ts');
const scss = read('src/scss/main.scss');
check('S1 the popup fits the plate to its column and refits when the popup is resized', /function fitPlateSize/.test(view) && /new ResizeObserver/.test(view) && /observer\.observe\(left\)/.test(view), 'missing');
check('S2 wells never shrink below a minimum', /const MIN_FIT_WELL = 10/.test(view) && /Math\.max\(MIN_FIT_WELL/.test(view), 'missing');
check('S3 the layout stacks through a container query on the popup, at 700 px', /container: wp-popup \/ inline-size/.test(scss) && /@container wp-popup \(max-width: 700px\)/.test(scss), 'missing');
check('S4 the soak has a plate-popup-narrow scenario', /async 'plate-popup-narrow'\(\)/.test(read('tests/manual/spreadsheet-soak.js')), 'missing');

async function browserPart() {
  const chrome = await startChrome(1400, 900);
  let id = null;
  const api = (method, url, body) => chrome.js(`const r = await fetch('/api/v2/${url}', { method: '${method}', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' }, body: ${body ? JSON.stringify(JSON.stringify(body)) : 'undefined'} }); return { status: r.status, loc: r.headers.get('Location') };`);
  try {
    await chrome.login(base, 'alice.tester@example.test', 'Zz-Test-Pass-4821!');
    for (let i = 0; i < 60 && /login\.php/.test(await chrome.js('return location.pathname')); i++) await sleep(1000);
    await chrome.nav(`${base}/experiments.php`);
    const made = await api('POST', 'experiments', { title: 'plate-popup-narrow check' });
    id = Number((made.loc || '').split('/').pop());
    check('B1 a scratch experiment was created', id > 0, JSON.stringify(made));
    if (!(id > 0)) return;
    // The edit page can take minutes to come up on a busy machine: the page is loaded once and the window is resized under it.
    await chrome.nav(`${base}/experiments.php?mode=edit&id=${id}`);
    for (let i = 0; i < 900 && !(await chrome.js('return !!(window.tinymce && tinymce.activeEditor && window.elabftwSpreadsheetDiagnostics)').catch(() => false)); i++) await sleep(1000);
    for (const [win, widths] of [[1400, [1200, 800, 600, 420]], [1400, [0]], [800, [0]], [560, [0]], [420, [0]]]) {
      await chrome.send('Emulation.setDeviceMetricsOverride', { width: win, height: 900, deviceScaleFactor: 1, mobile: false });
      await sleep(1500);
      await chrome.js(`window.eval(${JSON.stringify(read('tests/manual/spreadsheet-soak.js'))}); window.__r = null; spreadsheetSoak({ seed: 5, sessions: 1, quick: true, keepTables: false, scenarios: ['plate-popup-narrow'], plateWidths: ${JSON.stringify(widths)} }).then(r => { window.__r = r; }, e => { window.__r = { error: String(e) }; }); return 1`);
      let report = null;
      for (let i = 0; i < 600 && !report; i++) { await sleep(1000); report = await chrome.js('return window.__r ? JSON.stringify(window.__r) : null'); }
      report = report ? JSON.parse(report) : { error: 'the scenario did not finish in 10 minutes' };
      check(`B window ${win} px, popup ${widths.map(w => w || 'natural').join('/')}: plate fits, stacks below 700 px, wells >= 10 px, drag-select`, !report.error && report.dataLossCount === 0 && report.otherFailureCount === 0, JSON.stringify({ error: report.error, dataLoss: report.dataLoss, failures: report.otherFailures }).slice(0, 1500));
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
