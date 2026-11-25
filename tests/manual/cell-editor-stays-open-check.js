/**
 * Check that the cell editor of an inline spreadsheet stays open while the person types slowly and then pauses.
 *
 *   node tests/manual/cell-editor-stays-open-check.js [base-url]      (default http://localhost:8973; inventory: http://inventory.localhost:8975)
 *
 * Needs the app running with the build you want to test, its dev proxy, headless Google Chrome, and the test account of TEST-ACCOUNTS.md.
 * Creates a scratch entry with one sheet, opens its edit page (it can take minutes to come up on a busy machine), double-clicks a cell with a
 * real mouse, types slowly (one character every 400 ms, real key events), then waits 15 s without touching anything, with the editor
 * instrumented: who hides it, and which element takes the focus. The editor must still be open, still hold everything typed, and
 * the same text must be in the cell after Enter. Also run in the soak as the scenario `cell-editor-idle` (scripted events).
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

check('S1 the soak has a cell-editor-idle scenario', /async 'cell-editor-idle'\(\)/.test(read('tests/manual/spreadsheet-soak.js')), 'missing');

async function browserPart() {
  const chrome = await startChrome(1300, 900);
  let id = null;
  const apiCall = (method, url, body) => chrome.js(`const r = await fetch('${url}', { method: '${method}', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' }, body: ${body ? JSON.stringify(JSON.stringify(body)) : 'undefined'} }); return { status: r.status, loc: r.headers.get('Location') };`);
  try {
    await chrome.login(base, 'alice.tester@example.test', 'Zz-Test-Pass-4821!');
    await chrome.nav(`${base}/experiments.php`);
    const made = await apiCall('POST', '/api/v2/experiments', { title: 'cell editor idle check' });
    id = Number((made.loc || '').split('/').pop());
    check('B1 a scratch entry was created', id > 0, JSON.stringify(made));
    if (!(id > 0)) return;
    const data = Array.from({ length: 6 }, (_, r) => Array.from({ length: 4 }, (_, c) => (r === 0 ? `H${c}` : '')));
    const encoded = Buffer.from(JSON.stringify({ data, rows: 6, cols: 4, kind: 'standard' })).toString('base64');
    const html = `<p>before</p><table class="elabftw-spreadsheet" data-spreadsheet="${encoded}" data-spreadsheet-style="standard"><tbody>${data.map(r => `<tr>${r.map(v => `<td>${v}</td>`).join('')}</tr>`).join('')}</tbody></table><p>after</p>`;
    await apiCall('PATCH', `/api/v2/experiments/${id}`, { body: html });
    await chrome.send('Page.navigate', { url: `${base}/experiments.php?mode=edit&id=${id}` });
    for (let i = 0; i < 900 && !(await chrome.js('return !!(window.tinymce && tinymce.activeEditor && window.elabftwSpreadsheetDiagnostics)').catch(() => false)); i++) await sleep(1000);
    for (let i = 0; i < 300 && !(await chrome.js('return window.elabftwSpreadsheetDiagnostics.snapshot(false).length > 0').catch(() => false)); i++) await sleep(1000);
    await chrome.js(`const api = window.elabftwSpreadsheetDiagnostics; const uid = api.snapshot(false)[0].uid;
      const table = tinymce.activeEditor.getBody().querySelector('table.elabftw-spreadsheet'); table.scrollIntoView({ block: ${JSON.stringify(args.includes('--edge') ? 'end' : 'center')} });
      await new Promise(r => setTimeout(r, 500)); api.mountLive(uid); return 1`);
    let cell = null;
    for (let i = 0; i < 300 && !(cell = await chrome.js(`const root = window.elabftwSpreadsheetDiagnostics.overlayElement(window.elabftwSpreadsheetDiagnostics.snapshot(false)[0].uid);
      const td = root && root.querySelector('td[data-x="1"][data-y="2"]'); if (!td) return null; const b = td.getBoundingClientRect(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 }`).catch(() => null)); i++) await sleep(1000);
    check('B2 the grid came up', !!cell, 'no grid');
    if (!cell) return;
    await chrome.js(`window.__ed = { hides: [], focus: [], commits: 0 };
      new MutationObserver(() => {}).observe(document.body, { childList: true });
      const wrap = el => {
        if (el.__wrapped) return; el.__wrapped = true;
        const desc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'hidden');
        Object.defineProperty(el, 'hidden', { get() { return desc.get.call(this); }, set(v) { if (v) window.__ed.hides.push(new Error('hidden set').stack.split('\\n').slice(1, 7).join(' | ')); desc.set.call(this, v); } });
      };
      const find = () => { const el = document.querySelector('.elabftw-spreadsheet-rescue-input'); if (el) wrap(el); };
      setInterval(find, 50);
      document.addEventListener('focusout', e => window.__ed.focus.push('focusout ' + (e.target.className || e.target.tagName) + ' -> ' + (e.relatedTarget ? (e.relatedTarget.className || e.relatedTarget.tagName) : 'null') + ' @' + Math.round(performance.now())), true);
      return 1`);
    const mouse = (type, count) => chrome.send('Input.dispatchMouseEvent', { type, x: cell.x, y: cell.y, button: 'left', clickCount: count });
    await mouse('mouseMoved', 0);
    await mouse('mousePressed', 1); await mouse('mouseReleased', 1);
    await sleep(120);
    await mouse('mousePressed', 2); await mouse('mouseReleased', 2);
    await sleep(800);
    const text = 'slow typing 123';
    for (const ch of (args.includes('--no-type') ? '' : text)) {
      await chrome.send('Input.dispatchKeyEvent', { type: 'keyDown', text: ch, key: ch, unmodifiedText: ch });
      await chrome.send('Input.dispatchKeyEvent', { type: 'keyUp', key: ch });
      await sleep(400);
    }
    const during = await chrome.js(`const el = [...document.querySelectorAll('.elabftw-spreadsheet-rescue-input')].find(e => !e.hidden); return el ? el.value : null`);
    check('B3 the editor is open after typing and holds the text', args.includes('--no-type') ? during !== null : during === text, JSON.stringify(during));
    await sleep(15000);
    const idle = await chrome.js(`const el = [...document.querySelectorAll('.elabftw-spreadsheet-rescue-input')].find(e => !e.hidden); return { open: !!el, value: el ? el.value : null, active: document.activeElement && (document.activeElement.className || document.activeElement.tagName), ed: window.__ed }`);
    check('B4 the editor is still open after 15 s of pause', idle.open && (args.includes('--no-type') || idle.value === text), JSON.stringify(idle).slice(0, 1500));
    if (!idle.open) console.log(`INFO who hid it: ${JSON.stringify(idle.ed)}`);
    await chrome.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
    await chrome.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    await sleep(1500);
    const stored = await chrome.js(`const t = tinymce.activeEditor.getBody().querySelector('table.elabftw-spreadsheet'); return t.textContent`);
    check('B5 the typed text is in the saved table', args.includes('--no-type') || String(stored).includes(text), String(stored).slice(0, 200));
  } finally {
    if (id > 0) { try { await apiCall('DELETE', `/api/v2/experiments/${id}`); } catch { /* scratch only */ } }
    await chrome.close();
  }
}

process.on('beforeExit', () => { console.log('FAIL the browser part did not finish (Chrome closed or hung)'); process.exit(1); });
(async () => {
  if (!args.includes('--static')) await browserPart();
  console.log(results.map(r => `${r.ok ? 'PASS' : 'FAIL'} ${r.name}${r.detail ? ' -- ' + r.detail : ''}`).join('\n'));
  process.exit(results.every(r => r.ok) ? 0 : 1);
})().catch(e => { console.log('FAIL ' + e.message); process.exit(1); });
