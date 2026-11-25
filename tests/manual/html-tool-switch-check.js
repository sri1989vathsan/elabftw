/**
 * Check of the sysadmin's switch for the whole HTML tools feature (Administration, HTML tools: config custom_html_tools_enabled, OFF on a fresh install).
 *
 *   node tests/manual/html-tool-switch-check.js [base-url] [--static] [--broken]
 *     --broken  self-test: turns the switch back on right after turning it off, as a switch that did nothing would; the check must then fail
 *
 * Needs alice.tester as a sysadmin and bob.tester as a plain user (like the other HTML tool checks) and at least one tool that is enabled in the
 * registry. Off: the list API, the tool's address, the icon, the panel and the editor button are gone for everybody, the sysadmin included, and the admin
 * page shows only the switch; the per-tool enabled flags are unchanged. On: all of it is back, under the rules of before. The check leaves the switch ON.
 */
const fs = require('fs');
const path = require('path');
const { startChrome, sleep, setHtmlToolsSwitch } = require('./cdp-lib');

const root = path.join(__dirname, '..', '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const args = process.argv.slice(2);
const base = args.find(a => /^https?:/.test(a)) || 'http://localhost:8973';
const broken = args.includes('--broken');
const results = [];
const check = (name, ok, detail) => { results.push({ name, ok: !!ok, detail: ok ? undefined : detail }); };

check('S1 the switch is a stored setting, off by default, registered as a migration', /custom_html_tools_enabled', '0'/.test(read('src/sql/custom/161_html_tools_setting.sql')) && /'161_html_tools_setting\.sql'/.test(read('src/Elabftw/CustomMigrationRunner.php')), 'missing');
check('S2 the model refuses everything while it is off (built in AND switched on)', /FeatureFlags::HTML_TOOLS && .*custom_html_tools_enabled/.test(read('src/Models/HtmlTools.php')) && /if \(!self::isOn\(\)\)/.test(read('src/Models/HtmlTools.php')), 'missing');
check('S3 the icon, panel and button templates test the switch', /custom_html_tools_enabled/.test(read('src/templates/head.html')) && /custom_html_tools_enabled/.test(read('src/templates/base.html')), 'missing');
check('S4 the admin page has the switch', /slug': 'custom_html_tools_enabled'/.test(read('src/templates/sysconfig.html')), 'missing');

async function browserPart() {
  const admin = await startChrome(1300, 900);
  const user = await startChrome(1300, 900);
  const api = (c, method, url, body) => c.js(`const r = await fetch('/api/v2/${url}', { method: '${method}', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest', 'X-CSRF-Token': document.querySelector('meta[name=csrf-token]').content }, body: ${body ? JSON.stringify(JSON.stringify(body)) : 'undefined'} }); const t = await r.text(); let j = null; try { j = JSON.parse(t); } catch (e) { /* no body */ } return { status: r.status, json: j };`);
  const status = (c, url) => c.js(`return (await fetch(${JSON.stringify(url)}, { credentials: 'same-origin' })).status`);
  const surface = c => c.js(`for (let i = 0; i < 40 && !(window.tinymce && tinymce.activeEditor && tinymce.activeEditor.initialized); i++) await new Promise(r => setTimeout(r, 500));
    await new Promise(r => setTimeout(r, 1500)); return { icon: !!document.getElementById('htmlToolsPanelOpener'), panel: !!document.getElementById('htmlToolsPanel'), button: !!document.querySelector('.tox-tbtn[aria-label^="HTML tools"]') }`);
  let expId = 0;
  try {
    await admin.login(base, 'alice.tester@example.test', 'Zz-Test-Pass-4821!');
    await user.login(base, 'bob.tester@example.test', 'Zz-Test-Pass-4821!');
    await admin.nav(`${base}/experiments.php`);
    await user.nav(`${base}/experiments.php`);
    await setHtmlToolsSwitch(admin, true);
    const before = ((await api(admin, 'GET', 'html_tools')).json || []);
    const tool = before.find(t => t.enabled === 1);
    check('B1 there is an enabled tool to test with (the switch is on)', !!tool, JSON.stringify(before.map(t => [t.name, t.enabled])));
    if (!tool) return;
    const loc = await admin.js(`const r = await fetch('/api/v2/experiments', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest', 'X-CSRF-Token': document.querySelector('meta[name=csrf-token]').content }, body: JSON.stringify({ title: 'switch check' }) }); return r.headers.get('Location')`);
    expId = Number((loc || '').split('/').pop());
    await admin.nav(`${base}/experiments.php?mode=edit&id=${expId}`);
    const onSurface = await surface(admin);
    check('N1 on: the icon, the panel and the editor button are there on the edit page', onSurface.icon && onSurface.panel && onSurface.button, JSON.stringify(onSurface));
    check('N2 on: the list, a user list and the tool\'s address answer', (await api(admin, 'GET', 'html_tools')).status === 200 && (await api(user, 'GET', 'html_tools')).status === 200 && (await status(user, tool.launch_url)) === 200, 'refused');
    // off
    await setHtmlToolsSwitch(admin, false);
    if (broken) await setHtmlToolsSwitch(admin, true);
    const offList = await api(admin, 'GET', 'html_tools');
    check('F1 off: the list answers 404 for the sysadmin and for a user', offList.status === 404 && (await api(user, 'GET', 'html_tools')).status === 404, `${offList.status}`);
    check('F2 off: the tool address answers 404 for both', (await status(admin, tool.launch_url)) === 404 && (await status(user, tool.launch_url)) === 404, 'served');
    check('F3 off: a user can neither star, hide nor read a tool', (await api(user, 'PATCH', `html_tools/${tool.id}`, { bookmarked: 1 })).status === 404 && (await api(user, 'GET', `html_tools/${tool.id}`)).status === 404, 'reachable');
    await admin.nav(`${base}/experiments.php?mode=edit&id=${expId}`);
    const offSurface = await surface(admin);
    check('F4 off: no icon, no panel and no editor button, not even for the sysadmin', !offSurface.icon && !offSurface.panel && !offSurface.button, JSON.stringify(offSurface));
    await admin.nav(`${base}/sysconfig.php`);
    const adminPage = await admin.js(`await new Promise(r => setTimeout(r, 1500)); const sw = document.getElementById('custom_html_tools_enabled'); return { switch: !!sw, checked: sw ? sw.checked : null, form: !!document.getElementById('htmlToolUploadForm'), list: !!document.getElementById('htmlToolsAdminList') }`);
    check('F5 off: the admin page shows the switch, unchecked, and no upload form or tools list', adminPage.switch && adminPage.checked === false && !adminPage.form && !adminPage.list, JSON.stringify(adminPage));
    // on again: everything back, the tools' own flags as they were
    await setHtmlToolsSwitch(admin, true);
    const after = ((await api(admin, 'GET', 'html_tools')).json || []);
    check('R1 on again: the list is back and every enabled flag is what it was', after.length === before.length && after.every(t => (before.find(b => b.id === t.id) || {}).enabled === t.enabled), JSON.stringify(after.map(t => [t.name, t.enabled])));
    check('R2 on again: a user sees the enabled tools and the address serves', (await status(user, tool.launch_url)) === 200 && ((await api(user, 'GET', 'html_tools')).json || []).some(t => t.id === tool.id), 'not back');
    await admin.nav(`${base}/experiments.php?mode=edit&id=${expId}`);
    const backSurface = await surface(admin);
    check('R3 on again: the icon, panel and editor button are back', backSurface.icon && backSurface.panel && backSurface.button, JSON.stringify(backSurface));
    await admin.nav(`${base}/sysconfig.php`);
    const backAdmin = await admin.js(`await new Promise(r => setTimeout(r, 1500)); const sw = document.getElementById('custom_html_tools_enabled'); return { checked: sw ? sw.checked : null, form: !!document.getElementById('htmlToolUploadForm') }`);
    check('R4 on again: the admin page shows the switch checked with the upload form', backAdmin.checked === true && backAdmin.form, JSON.stringify(backAdmin));
  } finally {
    try { await setHtmlToolsSwitch(admin, true); } catch { /* best effort */ }
    if (expId > 0) { try { await admin.js(`window.onbeforeunload = null; await fetch('/api/v2/experiments/${expId}', { method: 'DELETE', credentials: 'same-origin', headers: { 'X-Requested-With': 'XMLHttpRequest', 'X-CSRF-Token': document.querySelector('meta[name=csrf-token]').content } }); return 1`); } catch { /* scratch only */ } }
    await user.close();
    await admin.close();
  }
}

(async () => {
  if (!args.includes('--static')) {
    try { await browserPart(); } catch (error) { check('B0 the browser part ran', false, String(error.message || error).slice(0, 400)); }
  }
  const failed = results.filter(r => !r.ok);
  results.forEach(r => console.log(`${r.ok ? 'PASS' : 'FAIL'} ${r.name}${r.detail ? ' :: ' + r.detail : ''}`));
  if (broken) {
    const caught = failed.filter(r => /^F/.test(r.name));
    console.log(caught.length > 0 ? `self-test OK: the check caught a switch that does nothing (${caught.length} problem(s))` : 'self-test FAILED: the check did not notice a switch that does nothing');
    process.exit(caught.length > 0 ? 0 : 1);
  }
  console.log(failed.length === 0 ? 'ALL OK' : `${failed.length} problem(s)`);
  process.exit(failed.length === 0 ? 0 : 1);
})();
