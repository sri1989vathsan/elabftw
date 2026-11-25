/**
 * Runs the HTML tool soak scenarios (html-tool-bridge-read, html-tool-insert-explicit, html-tool-layout-restored, html-tool-bundled-disabled,
 * html-tool-switch) of tests/manual/spreadsheet-soak.js on a scratch experiment, after installing the driver tool and turning the switch on.
 *
 *   node tests/manual/html-tool-soak-check.js [base-url]
 *
 * Needs alice.tester as a sysadmin. Exit code 1 on any data loss or other failure the soak reports. The scratch experiment and the driver tool are removed.
 */
const fs = require('fs');
const path = require('path');
const { startChrome, sleep, setHtmlToolsSwitch, cleanHtmlToolTestData } = require('./cdp-lib');

const root = path.join(__dirname, '..', '..');
const args = process.argv.slice(2);
const base = args.find(a => /^https?:/.test(a)) || 'http://localhost:8973';
const scenarios = ['html-tool-bridge-read', 'html-tool-insert-explicit', 'html-tool-layout-restored', 'html-tool-bundled-disabled', 'html-tool-switch'];

(async () => {
  const chrome = await startChrome(1500, 1000);
  let expId = 0; let toolId = 0; let failed = false;
  const api = (method, url) => chrome.js(`const r = await fetch('/api/v2/${url}', { method: '${method}', credentials: 'same-origin', headers: { 'X-Requested-With': 'XMLHttpRequest', 'X-CSRF-Token': document.querySelector('meta[name=csrf-token]').content } }); return r.status`);
  try {
    await chrome.login(base, 'alice.tester@example.test', 'Zz-Test-Pass-4821!');
    await chrome.nav(`${base}/experiments.php`);
    await setHtmlToolsSwitch(chrome, true);
    await cleanHtmlToolTestData(chrome);   // tools left by an interrupted run
    const up = await chrome.js(`const f = new FormData(); f.append('file', new File([${JSON.stringify(fs.readFileSync(path.join(__dirname, 'html-tool-bridge-driver.html'), 'utf8'))}], 'driver.html', { type: 'text/html' })); f.append('name', 'Bridge check driver');
      const r = await fetch('/api/v2/html_tools', { method: 'POST', credentials: 'same-origin', headers: { 'X-CSRF-Token': document.querySelector('meta[name=csrf-token]').content, 'X-Requested-With': 'XMLHttpRequest' }, body: f }); return r.headers.get('Location')`);
    toolId = Number((up || '').split('/').pop());
    const loc = await chrome.js(`const r = await fetch('/api/v2/experiments', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest', 'X-CSRF-Token': document.querySelector('meta[name=csrf-token]').content }, body: JSON.stringify({ title: 'html tool soak' }) }); return r.headers.get('Location')`);
    expId = Number((loc || '').split('/').pop());
    console.log(`driver tool ${toolId}, scratch experiment ${expId}`);
    await chrome.nav(`${base}/experiments.php?mode=edit&id=${expId}`);
    for (let i = 0; i < 120 && !(await chrome.js('return !!(window.tinymce && tinymce.activeEditor && tinymce.activeEditor.initialized && window.elabftwSpreadsheetDiagnostics)')); i++) await sleep(500);
    await chrome.js(`window.eval(${JSON.stringify(fs.readFileSync(path.join(__dirname, 'spreadsheet-soak.js'), 'utf8'))}); window.__r = null; spreadsheetSoak({ seed: 5, sessions: 1, quick: true, keepTables: true, scenarios: ${JSON.stringify(scenarios)} }).then(r => { window.__r = r; }, e => { window.__r = { error: String(e) }; }); return 1`);
    let report = null;
    for (let i = 0; i < 1200 && !report; i++) { await sleep(1000); report = await chrome.js('return window.__r ? JSON.stringify(window.__r) : null').catch(() => null); }
    report = report ? JSON.parse(report) : { error: 'the scenarios did not finish in 20 minutes' };
    const ok = !report.error && report.dataLossCount === 0 && report.otherFailureCount === 0;
    console.log(ok ? 'PASS the HTML tool soak scenarios ran without data loss or failures' : `FAIL ${JSON.stringify({ error: report.error, dataLoss: report.dataLoss, failures: report.otherFailures }).slice(0, 1500)}`);
    console.log('steps noted:', JSON.stringify(report.counts || report.notes || {}).slice(0, 400));
    failed = !ok;
  } catch (error) {
    console.log('FAIL the soak run: ' + String(error.message || error).slice(0, 400));
    failed = true;
  } finally {
    try { await chrome.js('window.onbeforeunload = null; return 1'); } catch { /* ignore */ }
    try { if (toolId > 0) await api('DELETE', `html_tools/${toolId}`); if (expId > 0) await api('DELETE', `experiments/${expId}`); } catch { /* scratch only */ }
    await chrome.close();
  }
  process.exit(failed ? 1 : 0);
})();
