#!/usr/bin/env node
/**
 * Wheel over a spreadsheet in the text of an entry in EDIT mode must scroll the page (when the sheet itself cannot scroll that way), and the
 * sheet must scroll itself first when it has room. The sheet there is a .elabftw-spreadsheet-editor-overlay in the main document; it is not a
 * popup, so src/ts/popup-wheel-lock.ts and the overscroll CSS must leave it alone (the popups still lock the page: popup-wheel-check.js).
 * Headless Chrome, real wheel events (Input.dispatchMouseEvent mouseWheel), tests/manual/cdp-lib.js:
 *
 *   node tests/manual/sheet-wheel-edit-check.js http://localhost:8973 EMAIL PASSWORD
 *
 * Makes one throw-away entry (a few lines, a small spreadsheet copied from an existing entry, long text; the sheet is near the top because the editor only builds the overlays of sheets that are near the viewport) and deletes it at the end. The edit
 * page is slow to settle in headless Chrome (a minute or more on a busy machine): the script waits up to 8 minutes for the sheet.
 * Asserts: (a) wheel down/up over the small sheet changes window.scrollY, (b) no wheel event over it is cancelled (defaultPrevented),
 * (c) the sheet overlay has no overscroll-behavior: contain, (d) when the grid has room, the first wheel scrolls the grid, not the page.
 * EMAIL/PASSWORD: see tests/manual/TEST-ACCOUNTS.md.
 */
const { startChrome, sleep } = require('./cdp-lib');

const [base0, email, password] = process.argv.slice(2);
if (!base0 || !email || !password) { console.error('usage: sheet-wheel-edit-check.js BASEURL EMAIL PASSWORD'); process.exit(2); }
const base = base0.replace(/\/$/, '');
let failed = 0;
const check = (name, ok, detail) => { if (!ok) failed++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : '  -> ' + detail}`); };

(async () => {
  const c = await startChrome(1400, 800);
  let id = null;
  try {
    await c.login(base, email, password);
    id = await c.js(`
      const h = { 'Content-Type': 'application/json', Accept: 'application/json' };
      const list = await (await fetch('/api/v2/experiments?limit=100&order=lastchange&sort=desc', { headers: h })).json();
      let sheet = null;
      for (const e of list) {
        const b = (await (await fetch('/api/v2/experiments/' + e.id, { headers: h })).json()).body || '';
        const m = b.match(/<table class="elabftw-spreadsheet"[\\s\\S]*?<\\/table>/);
        if (m && m[0].length < 30000) { sheet = m[0]; break; }
      }
      if (!sheet) return null;
      const r = await fetch('/api/v2/experiments', { method: 'POST', headers: h, body: JSON.stringify({ title: 'sheet-wheel-edit-check' }) });
      const newId = Number((r.headers.get('Location') || '').split('/').pop());
      const filler = Array.from({ length: 40 }, (_, i) => '<p>Filler line ' + i + '</p>').join('');
      await fetch('/api/v2/experiments/' + newId, { method: 'PATCH', headers: h, body: JSON.stringify({ body: '<p>Intro</p><p>Intro</p><p>Intro</p>' + sheet + '<p></p>' + filler }) });
      return newId;`);
    if (!id) { check('a test entry with a spreadsheet could be made (needs one existing entry with a sheet)', false, 'none found'); return; }
    await c.send('Page.addScriptToEvaluateOnNewDocument', { source: "window.__wheelCancelled = 0; document.addEventListener('wheel', e => { setTimeout(() => { if (e.defaultPrevented) window.__wheelCancelled++; }, 0); }, { passive: true });" });
    await c.send('Page.navigate', { url: `${base}/experiments.php?mode=edit&id=${id}` });
    let ready = false;
    for (let i = 0; i < 160 && !ready; i++) {
      await sleep(3000);
      ready = await Promise.race([c.js(`return document.readyState === 'complete' && !!document.querySelector('.elabftw-spreadsheet-editor-overlay .jss_container')`), sleep(8000).then(() => false)]).catch(() => false);
    }
    check('the sheet overlay appears in edit mode', ready, 'no .elabftw-spreadsheet-editor-overlay within 8 min');
    if (!ready) return;
    await sleep(1500);
    const place = () => c.js(`
      const o = document.querySelector('.elabftw-spreadsheet-editor-overlay');
      const sc = document.scrollingElement;
      sc.scrollTop = 100; await new Promise(r => setTimeout(r, 400));
      const r = o.getBoundingClientRect(); const g = o.querySelector('.jss_content') || o;
      return { x: r.left + Math.min(150, r.width / 2), y: Math.max(r.top, 10) + Math.min(40, r.height / 2), y0: sc.scrollTop, gTop: g.scrollTop, room: g.scrollHeight - g.clientHeight > 2 };`);
    const ob = await c.js(`const o = document.querySelector('.elabftw-spreadsheet-editor-overlay'); let bad = []; for (let e = o; e && e !== document.documentElement; e = e.parentElement) if (/contain|none/.test(getComputedStyle(e).overscrollBehaviorY)) bad.push(e.className); return bad.join(' | ')`);
    check('no overscroll-behavior contain on the sheet overlay or its ancestors', ob === '', ob);
    let pt = await place();
    const wheel = async dy => { await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pt.x, y: pt.y }); await c.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: pt.x, y: pt.y, deltaX: 0, deltaY: dy }); await sleep(700); };
    if (pt.room) {
      await wheel(120);
      const a = await c.js(`const g = document.querySelector('.elabftw-spreadsheet-editor-overlay .jss_content'); return { y: document.scrollingElement.scrollTop, g: g.scrollTop }`);
      check('(d) the grid has room: the first wheel scrolls the grid, not the page', a.g > pt.gTop && a.y === pt.y0, JSON.stringify({ pt, a }));
      pt = await place();
    }
    // the grid at its end (or without room): the page must move
    await c.js(`const g = document.querySelector('.elabftw-spreadsheet-editor-overlay .jss_content'); if (g) g.scrollTop = g.scrollHeight; return 1`);
    for (const dy of [200, -200, 200]) {
      pt = await place();
      await c.js('window.__wheelCancelled = 0; return 1');
      await wheel(dy);
      const a = await c.js(`return { y: document.scrollingElement.scrollTop, cancelled: window.__wheelCancelled }`);
      check(`(a)(b) wheel ${dy} over the sheet scrolls the page and is not cancelled`, a.y !== pt.y0 && a.cancelled === 0, JSON.stringify({ before: pt.y0, after: a.y, cancelled: a.cancelled }));
    }
  } catch (e) {
    check('script ran to the end', false, e.message);
  } finally {
    if (id) await c.js(`await fetch('/api/v2/experiments/${id}', { method: 'DELETE' }); return 1`).catch(() => {});
    await c.close();
    console.log(failed ? `${failed} FAILED` : 'ALL PASSED');
    process.exit(failed ? 1 : 0);
  }
})();
