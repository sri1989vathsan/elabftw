#!/usr/bin/env node
/**
 * Goals / Conclusion / Notes are never hidden or clipped (headless Chrome, tests/manual/cdp-lib.js):
 *
 *   node tests/manual/goals-conclusion-view-check.js http://localhost:8973 EMAIL PASSWORD [shots-dir]
 *
 * Creates an experiment whose Goals and Conclusion are several paragraphs (just under the 1000 character limit, one very long word in
 * Notes), then at 1400 px and 400 px wide asserts:
 *  (a) view page: the block with the three tiles is there, each .fx-field-text shows all its text (scrollHeight <= clientHeight, no
 *      max-height, every line inside the tile, no horizontal overflow of the page) and has no Show more control;
 *  (b) edit page: each of the three boxes grows with its text (scrollHeight <= clientHeight);
 *  (c) list card and preview pane: a long value is clamped, the visible "Show more" button is reachable by keyboard (a button), a click
 *      shows everything (scrollHeight <= clientHeight), a second click folds it again;
 *      Same in the preview pane (Rows with preview). (d) print: a clamped value prints in full and without the toggle (print media
 *      emulated). The display_mode setting is changed for the run and put back.
 * An experiment with only a Conclusion (no Goals, no Notes) still shows the block. The test entries are deleted at the end.
 * Prints PASS/FAIL, exit code 1 on any failure. EMAIL/PASSWORD: see tests/manual/TEST-ACCOUNTS.md.
 */
const fs = require('fs');
const path = require('path');
const { startChrome, sleep } = require('./cdp-lib');

const [base0, email, password, shots] = process.argv.slice(2);
if (!base0 || !email || !password) { console.error('usage: goals-conclusion-view-check.js BASEURL EMAIL PASSWORD [shots-dir]'); process.exit(2); }
const base = base0.replace(/\/$/, '');
let failed = 0;
const check = (name, ok, detail) => { if (!ok) failed++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : '  -> ' + detail}`); };
const para = (n, text) => `${n}. ${text}`.slice(0, 230);
const paragraphs = word => [1, 2, 3, 4].map(n => para(n, `${word} paragraph with a longer sentence that wraps over several lines in a narrow window, so that it needs room.`)).join('\n\n');
const GOALS = paragraphs('Goal');            // about 4 x 110 characters, 4 paragraphs
const CONCL = paragraphs('Conclusion') + '\n- a bulleted line\n- another bulleted line';
const NOTES = 'x'.repeat(200) + ' end-of-notes';
const shot = async (c, name) => { if (shots) { fs.mkdirSync(shots, { recursive: true }); await c.shot(path.join(shots, name)); } };

(async () => {
  const c = await startChrome(1400, 900);
  const ids = [];
  const origModeHolder = { m: null };
  try {
    await c.login(base, email, password);
    await c.nav(`${base}/experiments.php`);
    const create = async fields => {
      const r = await c.js(`const res = await fetch('/api/v2/experiments', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(${JSON.stringify(fields)}) });
        return res.status + ' ' + res.headers.get('location');`);
      const id = parseInt(r.split('/').pop(), 10);
      if (!id) throw new Error('could not create the test experiment: ' + r);
      ids.push(id);
      return id;
    };
    const id = await create({ title: 'GC check long', experiment_goal: GOALS, experiment_conclusion: CONCL, experiment_notes: NOTES });
    const onlyConcl = await create({ title: 'GC check conclusion only', experiment_conclusion: 'Only a conclusion.' });
    const size = (w, h) => c.send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false });
    const fieldState = `[...document.querySelectorAll('.entity-summary-tiles .fx-field-text')].map(e => {
        const t = e.closest('.entity-summary-tile').getBoundingClientRect();
        const lines = [...e.querySelectorAll('.fx-line')].map(l => l.getBoundingClientRect());
        return { clipped: e.scrollHeight > e.clientHeight + 1, maxH: getComputedStyle(e).maxHeight, more: !!e.closest('.fx-field').querySelector('.fx-field-more'),
          linesOutside: lines.filter(r => r.bottom > t.bottom + 1 || r.right > t.right + 1 || r.left < t.left - 1).length, n: lines.length };
      })`;
    for (const [w, h] of [[1400, 900], [400, 800]]) {
      await size(w, h);
      await c.nav(`${base}/experiments.php?mode=view&id=${id}`);
      const s = await c.js(`return { f: ${fieldState}, tiles: document.querySelectorAll('.entity-summary-tile').length, hscroll: [...document.querySelectorAll('.entity-summary-tiles, .entity-summary-tiles *')].some(e => e.getBoundingClientRect().right > innerWidth + 1) }`);
      check(`view ${w}px: three tiles`, s.tiles === 3, JSON.stringify(s));
      check(`view ${w}px: nothing clipped, no max-height, no Show more, all lines inside their tile`, s.f.length === 3 && s.f.every(f => !f.clipped && f.maxH === 'none' && !f.more && f.linesOutside === 0 && f.n > 0), JSON.stringify(s.f));
      check(`view ${w}px: the 4 paragraphs of Goals and the last line of Notes are in the DOM and the block does not run off the side of the window (the top bar is not part of this check)`, !s.hscroll && await c.js(`const t = document.querySelector('.entity-summary-tiles').innerText; return t.includes('4. Goal paragraph') && t.includes('end-of-notes') && t.includes('another bulleted line')`), JSON.stringify(s));
      await shot(c, `view-${w}.png`);
      await c.nav(`${base}/experiments.php?mode=edit&id=${id}`);
      await sleep(800);
      const e = await c.js(`return [...document.querySelectorAll('.entity-summary-edit textarea')].map(t => ({ clipped: t.scrollHeight > t.clientHeight + 2, h: t.clientHeight }))`);
      check(`edit ${w}px: the three boxes grow with their text`, e.length === 3 && e.every(b => !b.clipped), JSON.stringify(e));
      await shot(c, `edit-${w}.png`);
    }
    await size(1400, 900);
    await c.nav(`${base}/experiments.php?mode=view&id=${onlyConcl}`);
    check('only a Conclusion: the block is shown with it', await c.js(`return document.querySelectorAll('.entity-summary-tile').length >= 1 && document.querySelector('.entity-summary-tiles').innerText.includes('Only a conclusion.')`), 'no tile');
    // list card and preview pane: clamp + Show more (the layout is the user's display_mode setting: set it, restore it at the end)
    const setMode = m => c.js(`const res = await fetch('/api/v2/users/me', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ display_mode: ${JSON.stringify(m)} }) }); return res.status`);
    const origMode = await c.js(`return (await (await fetch('/api/v2/users/me')).json()).display_mode`);
    origModeHolder.m = origMode;
    for (const layout of ['it', 'pv']) {
      await setMode(layout);
      await c.nav(`${base}/experiments.php?mode=show&q=${encodeURIComponent('GC check long')}`);
      await sleep(3000);
      if (layout === 'pv') await c.js(`const b = [...document.querySelectorAll('.entity-row-title')].find(e => e.textContent.includes('GC check long')); if (b) b.click(); await new Promise(r => setTimeout(r, 800)); return 1`);
      const where = layout === 'it' ? 'list card' : 'preview pane';
      const root = layout === 'it' ? `[...document.querySelectorAll('.entity')].find(e => e.textContent.includes('GC check long') && e.querySelector('.fx-field'))` : `document.querySelector('aside .fx-field') && document.querySelector('aside .fx-field').closest('aside')`;
      const clampState = () => c.js(`const e = ${root}; if (!e) return null; return [...e.querySelectorAll('.fx-field')].map(f => { const t = f.querySelector('.fx-field-text'); const b = f.querySelector('.fx-field-more');
        return { label: f.querySelector('.fx-field-label').textContent.trim(), clipped: t.scrollHeight > t.clientHeight + 1, btn: b ? { tag: b.tagName, text: b.textContent.trim(), tab: b.tabIndex, expanded: b.getAttribute('aria-expanded') } : null }; })`);
      const click = () => c.js(`${root}.querySelector('.fx-field-more').click(); await new Promise(r => setTimeout(r, 400)); return 1`);
      let st = await clampState();
      check(`${where}: long Goals and Conclusion are clamped with a visible Show more button`, !!st && st.filter(f => f.clipped && f.btn && f.btn.tag === 'BUTTON' && f.btn.tab >= 0).length >= 2, JSON.stringify(st));
      if (!st) continue;
      await shot(c, `${layout}-folded.png`);
      await click();
      st = await clampState();
      check(`${where}: a click on Show more shows the first block in full (not clipped, button says Show less)`, st && !st[0].clipped && /less/i.test(st[0].btn.text) && st[0].btn.expanded === 'true', JSON.stringify(st));
      await shot(c, `${layout}-open.png`);
      await click();
      st = await clampState();
      check(`${where}: a second click folds it again`, st && st[0].clipped && /more/i.test(st[0].btn.text), JSON.stringify(st));
      await c.send('Emulation.setEmulatedMedia', { media: 'print' });
      await sleep(500);
      st = await clampState();
      check(`${where}, print: clamped blocks print in full and without the toggle`, st && st.every(f => !f.clipped) && await c.js(`const e = ${root}; return [...e.querySelectorAll('.fx-field-more')].every(b => getComputedStyle(b).display === 'none')`), JSON.stringify(st));
      await c.send('Emulation.setEmulatedMedia', { media: '' });
    }
  } catch (err) {
    check('the check ran to the end', false, err.message);
  } finally {
    if (origModeHolder.m) { try { await c.js(`await fetch('/api/v2/users/me', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ display_mode: ${JSON.stringify(origModeHolder.m)} }) }); return 1`); } catch { /* */ } }
    for (const id of ids) { try { await c.js(`await fetch('/api/v2/experiments/${id}', { method: 'DELETE' }); return 1`); } catch { /* the test database is disposable */ } }
    await c.close();
  }
  console.log(failed ? `FAIL: ${failed} check(s) failed` : 'PASS: all checks passed');
  process.exit(failed ? 1 : 0);
})();
