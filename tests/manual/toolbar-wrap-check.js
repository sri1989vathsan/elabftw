/**
 * The editor toolbar never collapses: no "..." (More) button, every button is shown (wrapping onto more rows when the window is narrow), and the
 * "Day" split button shows its icon and its whole label, never cut by an ellipsis. Checked at 1500, 1100, 800 and 500 px on the edit page of an
 * experiment, a resource and a template, and on the editor of a comment (same TinyMCE config family).
 *
 *   node tests/manual/toolbar-wrap-check.js http://localhost:8973 alice.tester@example.test 'PASSWORD' [shots-dir]
 *
 * Makes one experiment, one resource and one template ("TOOLBAR check") and deletes them again. env INJECT_CSS=<css> adds a stylesheet to every page
 * before the check (to try a change without a rebuild).
 */
const { startChrome } = require('./cdp-lib');
const fs = require('fs');

(async () => {
  const [base, email, password, shots] = process.argv.slice(2);
  if (shots) fs.mkdirSync(shots, { recursive: true });
  const c = await startChrome(1500, 900);
  let failed = 0;
  const check = (name, ok, detail) => { if (!ok) failed++; console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : ' ' + JSON.stringify(detail)}`); };
  try {
    await c.login(base, email, password);
    const api = (m, p, b) => c.js(`const r = await fetch('/api/v2/${p}', { method: '${m}', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' }, body: ${b ? JSON.stringify(JSON.stringify(b)) : 'undefined'} }); return { status: r.status, id: (r.headers.get('Location') || '').split('/').pop() };`);
    const made = [];
    const exp = await api('POST', 'experiments', { title: 'TOOLBAR check' }); made.push(['experiments', exp.id]);
    const tpl = await api('POST', 'experiments_templates', { title: 'TOOLBAR check' }); made.push(['experiments_templates', tpl.id]);
    const res = await api('POST', 'items', { title: 'TOOLBAR check', category: 0 }); made.push(['items', res.id]);
    const pages = [
      ['experiment', `${base}/experiments.php?mode=edit&id=${exp.id}`],
      ['template', `${base}/templates.php?mode=edit&id=${tpl.id}`],
      ['resource', `${base}/database.php?mode=edit&id=${res.id}`],
    ];
    const inject = process.env.INJECT_CSS ? `const s = document.createElement('style'); s.textContent = ${JSON.stringify(process.env.INJECT_CSS)}; document.head.appendChild(s);` : '';
    for (const [name, url] of pages) {
      await c.nav(url);
      for (let i = 0; i < 40 && !(await c.js('return !!document.querySelector(".tox-toolbar-overlord .tox-tbtn, .tox-toolbar .tox-tbtn")')); i++) await new Promise(r => setTimeout(r, 500));
      await c.js(inject + 'return 0');
      for (const w of [1500, 1100, 800, 500]) {
        await c.send('Emulation.setDeviceMetricsOverride', { width: w, height: 900, deviceScaleFactor: 1, mobile: false });
        await new Promise(r => setTimeout(r, 700));
        const m = await c.js(`
          const bar = document.querySelector('.tox-editor-header .tox-toolbar-overlord') || document.querySelector('.tox-editor-header');
          const vis = el => el.getClientRects().length > 0;
          const more = [...document.querySelectorAll('.tox-tbtn')].filter(b => /^(Reveal or hide additional toolbar items|More\\.\\.\\.)/i.test(b.getAttribute('aria-label') || b.title || '') && vis(b));
          const day = [...document.querySelectorAll('.tox-split-button')].find(b => /Day/.test(b.textContent));
          const label = day && day.querySelector('.tox-tbtn__select-label');
          const dr = day && day.getBoundingClientRect();
          const btns = [...bar.querySelectorAll('.tox-tbtn')].filter(vis);
          const barR = bar.getBoundingClientRect();
          const outside = btns.filter(b => { const r = b.getBoundingClientRect(); return r.right > innerWidth + 0.5 || r.left < -0.5 || r.right > barR.right + 1; }).map(b => b.getAttribute('aria-label'));
          const rows = new Set(btns.map(b => Math.round(b.getBoundingClientRect().top))).size;
          return { more: more.length, day: !!day, dayText: label ? label.textContent : null, cut: label ? label.scrollWidth > label.clientWidth + 0.5 : null, dayInView: day ? (dr.left >= 0 && dr.right <= innerWidth && dr.width > 0) : false, hasIcon: !!(day && day.querySelector('svg')), outside, rows, count: btns.length };`);
        check(`${name} ${w}px: no More button`, m.more === 0, m);
        check(`${name} ${w}px: Day shown with the whole label and its icon`, m.day && m.dayText === 'Day' && m.cut === false && m.dayInView && m.hasIcon, m);
        check(`${name} ${w}px: every button inside the toolbar frame`, m.outside.length === 0, m);
        if (shots) await c.shot(`${shots}/${name}-${w}.png`);
        if (name === 'experiment') console.log(`  (${m.count} buttons on ${m.rows} rows)`);
      }
    }
    // comment editor: any other TinyMCE instance sharing the config must not show the More button either
    await c.send('Emulation.setDeviceMetricsOverride', { width: 800, height: 900, deviceScaleFactor: 1, mobile: false });
    await c.nav(`${base}/experiments.php?mode=view&id=${exp.id}`);
    await new Promise(r => setTimeout(r, 2000));
    const cm = await c.js(`const ed = window.tinymce ? tinymce.editors.map(e => e.id) : []; const more = [...document.querySelectorAll('.tox-tbtn')].filter(b => /additional toolbar items|More\\.\\.\\./i.test(b.getAttribute('aria-label') || '') && b.getClientRects().length); return { ed, more: more.length };`);
    check('view page: no More button on any editor', cm.more === 0, cm);
    for (const [kind, id] of made) await api('DELETE', `${kind}/${id}`);
  } catch (e) { failed++; console.log('FAIL ' + e.message); }
  await c.close();
  console.log(failed ? `${failed} FAILED` : 'ALL PASS');
  process.exit(failed ? 1 : 0);
})();
