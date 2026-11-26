#!/usr/bin/env node
/**
 * The mind map's "Add an experiment" list copes with a 255-character title (headless Chrome, tests/manual/cdp-lib.js):
 *
 *   node tests/manual/mindmap-long-title-check.js http://localhost:8973 EMAIL PASSWORD
 *
 * Creates a project and an experiment whose title is 255 characters without a space, opens the mind map (Project management page),
 * clicks Experiment, searches for it and asserts the row is no wider than the picker, the page has no horizontal scrollbar, and the
 * Add button of the row is inside the picker. Project and experiment are deleted at the end. Prints PASS/FAIL, exit code 1 on failure.
 */
const { startChrome, sleep } = require('./cdp-lib');

const [base0, email, password] = process.argv.slice(2);
if (!base0 || !email || !password) { console.error('usage: mindmap-long-title-check.js BASEURL EMAIL PASSWORD'); process.exit(2); }
const base = base0.replace(/\/$/, '');
let failed = 0;
const check = (name, ok, detail) => { if (!ok) failed++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : '  -> ' + detail}`); };
const TITLE = ('LongTitle' + 'x'.repeat(300)).slice(0, 255);
(async () => {
  const c = await startChrome(1400, 900);
  let expId = 0; let projId = 0; let saved = null;
  try {
    await c.login(base, email, password);
    await c.nav(`${base}/projectmanagement.php`);
    const hdr = `{ 'Content-Type': 'application/json' }`;
    let r = await c.js(`const res = await fetch('/api/v2/experiments', { method: 'POST', headers: ${hdr}, body: JSON.stringify({ title: ${JSON.stringify(TITLE)} }) }); return res.status + ' ' + res.headers.get('location');`);
    expId = parseInt(r.split('/').pop(), 10);
    if (!expId) throw new Error('could not create the experiment: ' + r);
    r = await c.js(`const res = await fetch('/api/v2/todolist_projects', { method: 'POST', headers: ${hdr}, body: JSON.stringify({ name: 'Mindmap long title check' }) }); return res.status + ' ' + res.headers.get('location');`);
    projId = parseInt(r.split('/').pop(), 10);
    if (!projId) throw new Error('could not create the project: ' + r);
    // the canvas view is remembered per user (pm-canvas-view:<user id>) as well as in the plain key: remember them, set both to 1
    saved = await c.js(`const o = {}; for (const k of Object.keys(localStorage).filter(k => k.startsWith('pm-canvas-view'))) o[k] = localStorage.getItem(k); localStorage.setItem('pm-canvas-view', '1'); for (const k of Object.keys(o)) localStorage.setItem(k, '1'); return o`);
    await c.nav(`${base}/projectmanagement.php`);
    // a busy machine needs time: wait for the project tab, click it, wait for the canvas toolbar
    await c.js(`for (let i = 0; i < 60 && ![...document.querySelectorAll('.pm-project-tab')].some(e => e.textContent.trim().startsWith('Mindmap long title check')); i++) await new Promise(r => setTimeout(r, 500));
      const t = [...document.querySelectorAll('.pm-project-tab')].find(e => e.textContent.trim().startsWith('Mindmap long title check')); if (t) t.click();
      for (let i = 0; i < 40 && !document.querySelector('.pmc-toolbar'); i++) await new Promise(r => setTimeout(r, 500));
      if (!document.querySelector('.pmc-toolbar')) { const m = document.querySelector('button[aria-label="Open the mind map"]'); if (m) m.click(); }  // the saved preference came from the server as "board"
      for (let i = 0; i < 40 && !document.querySelector('.pmc-toolbar'); i++) await new Promise(r => setTimeout(r, 500));
      return 1`);
    await c.js(`const b = [...document.querySelectorAll('.pmc-toolbar button')].find(e => e.textContent.includes('Experiment')); b.click(); await new Promise(r => setTimeout(r, 600));
      // no search text: the list opens with the latest experiments, and the test one is the newest (the search box does not find it by a word prefix)
      for (let n = 0; n < 60 && ![...document.querySelectorAll('.pmc-picker-row')].some(e => e.textContent.includes('LongTitle')); n++) await new Promise(r => setTimeout(r, 500)); return 1`);
    const m = await c.js(`const p = document.querySelector('.pmc-picker'); const row = p && [...p.querySelectorAll('.pmc-picker-row')].find(e => e.textContent.includes('LongTitle'));
      if (!row) return null; const pr = p.getBoundingClientRect(); const rr = row.getBoundingClientRect(); const btn = row.querySelector('button').getBoundingClientRect();
      return { picker: pr.width, row: rr.width, btnRight: btn.right, pickerRight: pr.right, docW: document.documentElement.scrollWidth, winW: innerWidth, pickerScroll: p.scrollWidth - p.clientWidth };`);
    check('the long-title row is in the picker', !!m, 'no row (project not opened?)');
    if (m) {
      check('row no wider than the picker', m.row <= m.picker + 1, JSON.stringify(m));
      check('Add button inside the picker', m.btnRight <= m.pickerRight + 1, JSON.stringify(m));
      check('picker has no horizontal scroll', m.pickerScroll <= 1, JSON.stringify(m));
      check('page has no horizontal scrollbar', m.docW <= m.winW + 1, JSON.stringify(m));
    }
  } catch (err) {
    check('the check ran to the end', false, err.message);
  } finally {
    if (saved) await c.js(`for (const k of Object.keys(localStorage).filter(k => k.startsWith('pm-canvas-view'))) localStorage.removeItem(k); const o = ${JSON.stringify(saved)}; for (const k of Object.keys(o)) localStorage.setItem(k, o[k]); return 1`).catch(() => {});
    if (expId) await c.js(`await fetch('/api/v2/experiments/${expId}', { method: 'DELETE' }); return 1`).catch(() => {});
    if (projId) await c.js(`await fetch('/api/v2/todolist_projects/${projId}', { method: 'DELETE' }); return 1`).catch(() => {});
    await c.close();
  }
  console.log(failed ? `FAIL: ${failed} check(s) failed` : 'PASS: all checks passed');
  process.exit(failed ? 1 : 0);
})();
