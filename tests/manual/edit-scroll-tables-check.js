/**
 * Check that the sheets stay visible while the page scrolls in an experiment's edit mode.
 *
 *   node tests/manual/edit-scroll-tables-check.js [base-url]   (default http://localhost:8973; inventory: http://inventory.localhost:8975)
 *
 * Creates a scratch experiment with 8 sheets between long paragraphs, opens it in edit mode, scrolls the page in steps with real mouse wheel
 * events (CDP) and, right after each step (one frame, then again after 100 ms), checks for every sheet that is on screen that its box exists
 * (not display:none / hidden / transparent), lies over the editor and is the element found at its centre. Exit code 1 on any problem. --static runs only the source check.
 */
const fs = require('fs');
const path = require('path');
const { startChrome, sleep } = require('./cdp-lib');

const args = process.argv.slice(2);
const base = args.find(a => /^https?:/.test(a)) || 'http://localhost:8973';
const results = [];
const check = (name, ok, detail) => { results.push({ name, ok: !!ok, detail: ok ? undefined : detail }); };

const ext = fs.readFileSync(path.join(__dirname, '..', '..', 'src/ts/custom-editor/SpreadsheetExtension.ts'), 'utf8');
check('S1 sheets are mounted at least one screen ahead (mountMargin >= innerHeight) and torn down only further out (keepMargin)', /mountMargin = \(\): number => Math\.max\(400, window\.innerHeight\)/.test(ext) && /keepMargin = \(\): number => 2 \* mountMargin\(\)/.test(ext) && /rootMargin: '100% 0px'/.test(ext), 'the look-ahead is the old 400 px');

function sheetHtml(n) {
  const rows = n % 3 === 0 ? 40 : 10; const cols = n % 2 === 0 ? 14 : 5;
  const data = Array.from({ length: rows }, (_, r) => Array.from({ length: cols }, (_, c) => (r === 0 ? `S${n}` : `${n}.${r}.${c}`)));
  const encoded = Buffer.from(JSON.stringify({ data, rows, cols, kind: 'standard' })).toString('base64');
  const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.slice(0, cols).split('');
  const head = `<thead><tr><th class="spreadsheet-coordinate"></th>${letters.map(l => `<th class="spreadsheet-coordinate">${l}</th>`).join('')}</tr></thead>`;
  const body = data.map((row, r) => `<tr><th class="spreadsheet-coordinate">${r + 1}</th>${row.map(v => `<td>${v}</td>`).join('')}</tr>`).join('');
  return `<table class="elabftw-spreadsheet" data-spreadsheet="${encoded}" data-spreadsheet-style="standard">${head}<tbody>${body}</tbody></table>`;
}

const probe = `
  const out = [];
  const ifr = document.querySelector('iframe.tox-edit-area__iframe') || document.querySelector('.tox-edit-area iframe');
  const ir = ifr.getBoundingClientRect();
  const top = Math.max(0, ir.top, document.querySelector('.tox-editor-header')?.getBoundingClientRect().bottom || 0);
  for (const o of document.querySelectorAll('.elabftw-spreadsheet-editor-overlay')) {
    const r = o.getBoundingClientRect(); const cs = getComputedStyle(o);
    const vt = Math.max(r.top, top), vb = Math.min(r.bottom, innerHeight, ir.bottom);
    if (vb - vt < 40) continue; // not (really) on screen
    const cx = Math.min(r.right, ir.right) - 20 > r.left ? r.left + Math.min(r.width, 200) / 2 : r.left + 5, cy = (vt + vb) / 2;
    const hit = document.elementFromPoint(cx, cy);
    out.push({ y: Math.round(r.top), h: Math.round(r.height), disp: cs.display, vis: cs.visibility, op: cs.opacity, clip: o.style.clipPath, onTop: !!hit && o.contains(hit), hit: hit ? hit.tagName + '.' + String(hit.className).slice(0, 30) : null, text: o.textContent.slice(0, 6) });
  }
  return { scrollY: Math.round(scrollY), n: document.querySelectorAll('.elabftw-spreadsheet-editor-overlay').length, visible: out };`;

(async () => {
  if (args.includes('--static')) return;
  const chrome = await startChrome(1300, 800);
  let id = null;
  const api = (method, url, body) => chrome.js(`const r = await fetch('/api/v2/${url}', { method: '${method}', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' }, body: ${body ? JSON.stringify(JSON.stringify(body)) : 'undefined'} }); return { status: r.status, loc: r.headers.get('Location') };`);
  try {
    await chrome.login(base, 'alice.tester@example.test', 'Zz-Test-Pass-4821!');
    await chrome.nav(`${base}/experiments.php`);
    const made = await api('POST', 'experiments', { title: 'edit scroll tables check' });
    id = Number((made.loc || '').split('/').pop());
    check('B1 a scratch experiment was created', id > 0, JSON.stringify(made));
    if (!(id > 0)) return;
    let html = '';
    for (let n = 1; n <= 8; n++) html += `<p style="height:600px">text before sheet ${n}</p>${sheetHtml(n)}`;
    html += '<p>end</p>';
    await api('PATCH', `experiments/${id}`, { body: html });
    await chrome.nav(`${base}/experiments.php?mode=edit&id=${id}`);
    for (let i = 0; i < 80 && !(await chrome.js(`return document.querySelectorAll('.elabftw-spreadsheet-editor-overlay').length`)); i++) await sleep(500);
    await sleep(2500);
    const first = await chrome.js(probe);
    check('B2 sheets are mounted in edit mode', first.n > 0, JSON.stringify(first));
    const total = await chrome.js('return document.documentElement.scrollHeight');
    const bad = [];
    const wheel = async dy => chrome.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 600, y: 400, deltaX: 0, deltaY: dy });
    let steps = 0;
    for (const dir of [1, -1]) {
      for (let y = 0; y < total; y += 120) {
        await wheel(dir * 120); steps++;
        await chrome.js(`await new Promise(r => requestAnimationFrame(() => r()))`);
        for (const wait of [0, 100]) {
          if (wait) await sleep(wait);
          const p = await chrome.js(probe);
          const expected = await chrome.js(`return [...(document.querySelector('.tox-edit-area iframe')?.contentDocument?.querySelectorAll('table.elabftw-spreadsheet') || [])].filter(t => { const r = t.getBoundingClientRect(); const f = document.querySelector('.tox-edit-area iframe').getBoundingClientRect().top; const ifr = document.querySelector('.tox-edit-area iframe').getBoundingClientRect(); const hdr = document.querySelector('.tox-editor-header')?.getBoundingClientRect().bottom || 0; const vt = Math.max(r.top + f, ifr.top, hdr, 0), vb = Math.min(r.top + f + Math.min(r.height, 1000), innerHeight, ifr.bottom); /* a tall sheet's overlay is a frame of about 1.4 screens with its own scroll, shorter than the hidden table: only its first 1000 px count */ return vb - vt >= 40 && r.height > 20; }).length`);
          const ok = p.visible.every(v => v.disp !== 'none' && v.vis === 'visible' && Number(v.op) > 0.9 && v.onTop);
          if (!ok || p.visible.length < expected) bad.push({ dir, wait, expected, ...p });
        }
      }
    }
    check(`B3 every sheet on screen stays visible at all ${steps} scroll steps (wheel, down and up, measured after 1 frame and after 100 ms)`, bad.length === 0, JSON.stringify(bad.slice(0, 4)) + ` (${bad.length} bad)`);
  } catch (e) {
    check('B0 the check ran to the end', false, String(e));
  } finally {
    try { if (id > 0) await api('DELETE', `experiments/${id}`); } catch { /* scratch entry */ }
    await chrome.close();
  }
})().then(() => {
  let failed = 0;
  for (const r of results) { console.log(`${r.ok ? 'PASS' : 'FAIL'} ${r.name}${r.detail ? ' -- ' + r.detail : ''}`); if (!r.ok) failed++; }
  process.exit(failed ? 1 : 0);
});
