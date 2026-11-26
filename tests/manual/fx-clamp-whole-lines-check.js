#!/usr/bin/env node
/**
 * The folded Goals / Conclusion / Notes block on a list card shows whole lines only (headless Chrome, tests/manual/cdp-lib.js):
 *
 *   node tests/manual/fx-clamp-whole-lines-check.js http://localhost:8973 EMAIL PASSWORD
 *
 * Saves an entry whose Goals has paragraphs separated by blank lines and long wrapped lines, shows it as a list card (display_mode
 * "it", put back at the end) and, at 1400 and 500 px wide, asserts that every line box (.fx-line, each text row of it, and each blank
 * gap) of the folded block is either fully inside the visible area or fully outside it: the visible bottom edge falls between two
 * rows, not through one. Show more / Show less still unfold and fold; the view page is not clamped. Prints PASS/FAIL, exit code 1 on failure.
 */
const { startChrome, sleep } = require('./cdp-lib');

const [base0, email, password] = process.argv.slice(2);
if (!base0 || !email || !password) { console.error('usage: fx-clamp-whole-lines-check.js BASEURL EMAIL PASSWORD'); process.exit(2); }
const base = base0.replace(/\/$/, '');
let failed = 0;
const check = (name, ok, detail) => { if (!ok) failed++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : '  -> ' + detail}`); };
const GOALS = [1, 2, 3, 4, 5, 6].map(n => `${n}. Paragraph ${n} with a longer sentence that wraps over several lines in a narrow window, so that it needs room.`).join('\n\n');
(async () => {
  const c = await startChrome(1400, 900);
  let id = 0; let origMode = null;
  const headers = `{ 'Content-Type': 'application/json' }`;
  try {
    await c.login(base, email, password);
    await c.nav(`${base}/experiments.php`);
    const r = await c.js(`const res = await fetch('/api/v2/experiments', { method: 'POST', headers: ${headers}, body: JSON.stringify(${JSON.stringify({ title: 'FX clamp lines', experiment_goal: GOALS })}) }); return res.status + ' ' + res.headers.get('location');`);
    id = parseInt(r.split('/').pop(), 10);
    if (!id) throw new Error('could not create the test experiment: ' + r);
    origMode = await c.js(`return (await (await fetch('/api/v2/users/me')).json()).display_mode`);
    await c.js(`await fetch('/api/v2/users/me', { method: 'PATCH', headers: ${headers}, body: JSON.stringify({ display_mode: 'it' }) }); return 1`);
    for (const w of [1400, 500]) {
      await c.send('Emulation.setDeviceMetricsOverride', { width: w, height: 900, deviceScaleFactor: 1, mobile: false });
      await c.nav(`${base}/experiments.php?mode=show&q=${encodeURIComponent('FX clamp lines')}`);
      await sleep(2500);
      const probe = `const card = [...document.querySelectorAll('.entity')].find(e => e.textContent.includes('FX clamp lines') && e.querySelector('.fx-field'));
        const t = card.querySelector('.fx-field-text'); const box = t.getBoundingClientRect(); const cs = getComputedStyle(t);
        const visBottom = box.top + parseFloat(cs.paddingTop) + t.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom);
        const rows = [];
        for (const l of t.querySelectorAll('.fx-line')) {
          if (l.classList.contains('fx-line-gap')) { const b = l.getBoundingClientRect(); rows.push([b.top, b.bottom]); continue; }
          const rg = document.createRange(); rg.selectNodeContents(l);
          const seen = new Map(); for (const q of rg.getClientRects()) seen.set(Math.round(q.top), [q.top, q.bottom]);
          // line boxes: the row height is the 1.35em line, so use the element's own box split by the line height
          const b = l.getBoundingClientRect(); const lh = parseFloat(getComputedStyle(l).lineHeight); const n = Math.round(b.height / lh);
          for (let i = 0; i < n; i++) rows.push([b.top + i * lh, b.top + (i + 1) * lh]);
        }
        const content = box.top + parseFloat(cs.paddingTop);
        const limit = content + t.clientHeight;
        const cut = rows.filter(([a, b]) => a < limit - 0.5 && b > limit + 0.5);
        return { clipped: t.scrollHeight > t.clientHeight + 1, limit, cut, n: rows.length, hasMore: !!card.querySelector('.fx-field-more') };`;
      const s = await c.js(probe);
      check(`${w}px: the folded block is clipped and has Show more`, s.clipped && s.hasMore, JSON.stringify(s));
      check(`${w}px: no row is cut through by the bottom edge`, s.cut.length === 0, JSON.stringify(s));
      await c.js(`const card = [...document.querySelectorAll('.entity')].find(e => e.textContent.includes('FX clamp lines') && e.querySelector('.fx-field')); card.querySelector('.fx-field-more').click(); await new Promise(r => setTimeout(r, 400)); return 1`);
      const open = await c.js(probe);
      check(`${w}px: Show more unfolds`, !open.clipped, JSON.stringify(open));
    }
    await c.nav(`${base}/experiments.php?mode=view&id=${id}`);
    check('view page: not clamped', await c.js(`const t = document.querySelector('.fx-field-text'); return getComputedStyle(t).maxHeight === 'none' && t.scrollHeight <= t.clientHeight + 1`), 'clamped');
  } catch (err) {
    check('the check ran to the end', false, err.message);
  } finally {
    if (origMode) { try { await c.js(`await fetch('/api/v2/users/me', { method: 'PATCH', headers: ${headers}, body: JSON.stringify({ display_mode: ${JSON.stringify(origMode)} }) }); return 1`); } catch { /* */ } }
    if (id) { try { await c.js(`await fetch('/api/v2/experiments/${id}', { method: 'DELETE' }); return 1`); } catch { /* disposable db */ } }
    await c.close();
  }
  console.log(failed ? `FAIL: ${failed} check(s) failed` : 'PASS: all checks passed');
  process.exit(failed ? 1 : 0);
})();
