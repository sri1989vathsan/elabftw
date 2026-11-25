/**
 * Check that opening and closing an HTML tool leaves the editor page as it was: the editor's sticky toolbar (menu bar and icon row) docks at the same
 * place under the top bars, the page is as wide as before and nothing the panel set stays behind on the body.
 *
 *   node tests/manual/html-tool-layout-check.js [base-url] [--broken]     (--broken: leaves the toolbar stale after closing; the check must then fail)
 *
 * Needs the app (the tools feature on), headless Chrome and alice.tester as a sysadmin (a tool is installed through the registry). On a scratch experiment
 * with a long text, in edit mode and scrolled so that the toolbar is docked, it records where the toolbar is (top, left, width), the width of the page and the
 * classes and inline styles of the body; opens a tool, maximises it, restores it, closes it; and compares. Exit code 1 on any difference.
 */
const fs = require('fs');
const path = require('path');
const { startChrome, sleep, setHtmlToolsSwitch, cleanHtmlToolTestData } = require('./cdp-lib');

const root = path.join(__dirname, '..', '..');
const args = process.argv.slice(2);
const broken = args.includes('--broken');
const base = args.find(a => /^https?:/.test(a)) || 'http://localhost:8973';
const results = [];
const check = (name, ok, detail) => { results.push({ name, ok: !!ok, detail: ok ? undefined : detail }); };
check('S1 the panel asks the editor to lay itself out again when a tool opens, closes or is maximised', /refreshEditorLayout/.test(fs.readFileSync(path.join(root, 'src/ts/HtmlToolsPanel.class.ts'), 'utf8')), 'missing');

async function browserPart() {
  const chrome = await startChrome(1500, 1000);
  let expId = 0; let toolId = 0;
  const api = (method, url, body) => chrome.js(`const r = await fetch('/api/v2/${url}', { method: '${method}', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest', 'X-CSRF-Token': document.querySelector('meta[name=csrf-token]').content }, body: ${body ? JSON.stringify(JSON.stringify(body)) : 'undefined'} }); return { status: r.status, loc: r.headers.get('Location') };`);
  // where the sticky toolbar is, and where it must be: just under the navbar (when it is showing) and the entry's action bar, at the width of the editor
  const snapshot = () => chrome.js(`const header = document.querySelector('.tox-editor-header'); const r = header ? header.getBoundingClientRect() : null;
    const navbar = document.getElementById('main-navbar'); const entityBar = document.getElementById('entityToolbar'); const editor = document.querySelector('.tox-tinymce'); const e = editor ? editor.getBoundingClientRect() : null;
    const navHeight = navbar && !navbar.classList.contains('hidden') ? navbar.getBoundingClientRect().height : 0;
    const docked = !!header && /fixed|sticky/.test(getComputedStyle(header).position);
    return { scroll: Math.round(window.scrollY), docked, top: r ? Math.round(r.top) : null, expectedTop: Math.round(navHeight + (entityBar ? entityBar.getBoundingClientRect().height : 0)), left: r ? Math.round(r.left) : null, width: r ? Math.round(r.width) : null,
      editorLeft: e ? Math.round(e.left) : null, editorWidth: e ? Math.round(e.width) : null, navHidden: !!navbar && navbar.classList.contains('hidden'),
      bodyClass: document.body.className.split(/\\s+/).filter(c => /html-tool/.test(c)).join(' '), bodyStyle: document.body.getAttribute('style') || '' }`);
  // docked: under the bars, at the editor's width; not docked (the editor's own top is on screen): the toolbar is the editor's first row
  const placedRight = s => s.top !== null && Math.abs(s.left - s.editorLeft) <= 6 && Math.abs(s.width - s.editorWidth) <= 6 && (!s.docked || Math.abs(s.top - s.expectedTop) <= 2);
  try {
    await chrome.login(base, 'alice.tester@example.test', 'Zz-Test-Pass-4821!');
    await chrome.nav(`${base}/experiments.php`);
    await setHtmlToolsSwitch(chrome, true);   // the feature is off until a sysadmin turns it on
    await cleanHtmlToolTestData(chrome);   // tools left by an interrupted run
    await chrome.nav(`${base}/experiments.php`);
    const text = fs.readFileSync(path.join(root, 'tests/manual/html-tool-bridge-driver.html'), 'utf8');
    const up = await chrome.js(`const f = new FormData(); f.append('file', new File([${JSON.stringify(text)}], 'driver.html', { type: 'text/html' })); f.append('name', 'Layout check tool');
      const r = await fetch('/api/v2/html_tools', { method: 'POST', credentials: 'same-origin', headers: { 'X-CSRF-Token': document.querySelector('meta[name=csrf-token]').content, 'X-Requested-With': 'XMLHttpRequest' }, body: f }); return { status: r.status, loc: r.headers.get('Location') };`);
    toolId = Number((up.loc || '').split('/').pop());
    const made = await api('POST', 'experiments', { title: 'layout check' });
    expId = Number((made.loc || '').split('/').pop());
    check('B1 a tool and a scratch experiment were created (needs a sysadmin account)', toolId > 0 && expId > 0, JSON.stringify([up, made]));
    if (!(toolId > 0 && expId > 0)) return;
    const body = Array.from({ length: 60 }, (_, i) => `<p>Paragraph ${i + 1} of the layout check, long enough to need scrolling.</p>`).join('');
    await api('PATCH', `experiments/${expId}`, { body });
    await chrome.nav(`${base}/experiments.php?mode=edit&id=${expId}`);
    for (let i = 0; i < 120 && !(await chrome.js('return !!(window.tinymce && tinymce.activeEditor && tinymce.activeEditor.initialized && document.querySelector(".tox-editor-header"))')); i++) await sleep(500);
    for (const [label, y] of [['at the top of the page', 0], ['scrolled so that the toolbar is docked', 700]]) {
      await chrome.js(`window.scrollTo(0, ${y}); return 1`);
      await sleep(1500);
      const before = await snapshot();
      await chrome.js(`dispatchEvent(new CustomEvent('open-html-tool', { detail: { id: ${toolId} } })); return 1`);
      await chrome.js(`for (let i = 0; i < 240 && !document.body.classList.contains('html-tool-workspace-open'); i++) await new Promise(r => setTimeout(r, 250)); return 1`);
      await sleep(2000);
      const open = await snapshot();
      check(`L1 ${label}: the tool opens (the page makes room) and the toolbar is placed right beside it`, /html-tool-workspace-open/.test(open.bodyClass) && placedRight(open), JSON.stringify({ before, open }));
      await chrome.js(`document.getElementById('htmlToolMaximize').click(); return 1`);
      await sleep(800);
      await chrome.js(`document.getElementById('htmlToolMaximize').click(); return 1`);
      await sleep(800);
      await chrome.js(`document.getElementById('htmlToolClose').click(); return 1`);
      await sleep(2000);
      // --broken: leave the toolbar as a stale docking would (the narrow width of the open workspace, too low), to see that the check notices
      if (broken) await chrome.js(`const h = document.querySelector('.tox-editor-header'); h.style.cssText = 'position: fixed; left: 41px; top: 120px; width: 712px;'; return 1`);
      const after = await snapshot();
      check(`L2 ${label}: after closing the tool the toolbar is under the bars at the editor's width and nothing is left on the body`, placedRight(after) && after.bodyClass === '' && after.bodyStyle === before.bodyStyle, JSON.stringify({ before, after }));
    }
  } finally {
    if (toolId > 0) { try { await api('DELETE', `html_tools/${toolId}`); } catch { /* scratch only */ } }
    if (expId > 0) { try { await api('DELETE', `experiments/${expId}`); } catch { /* scratch only */ } }
    await chrome.close();
  }
}

(async () => {
  if (!args.includes('--static')) {
    try { await browserPart(); } catch (error) { check('B0 the browser part ran', false, String(error.message || error).slice(0, 400)); }
  }
  const failed = results.filter(r => !r.ok);
  results.forEach(r => console.log(`${r.ok ? 'PASS' : 'FAIL'} ${r.name}${r.detail ? ' :: ' + r.detail : ''}`));
  if (broken) {
    const caught = failed.filter(r => /^L2/.test(r.name));
    console.log(caught.length > 0 ? `self-test OK: the check caught the stale toolbar (${caught.length} problem(s))` : 'self-test FAILED: the check did not notice a stale toolbar');
    process.exit(caught.length > 0 ? 0 : 1);
  }
  console.log(failed.length === 0 ? 'ALL OK' : `${failed.length} problem(s)`);
  process.exit(failed.length === 0 ? 0 : 1);
})();
