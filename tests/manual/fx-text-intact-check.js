#!/usr/bin/env node
/**
 * Goals / Notes / Conclusion text is shown exactly as saved (headless Chrome, tests/manual/cdp-lib.js):
 *
 *   node tests/manual/fx-text-intact-check.js http://localhost:8973 EMAIL PASSWORD
 *
 * Regression for src/templates/fx-field.html, where `trim('right')` meant "strip the characters r, i, g, h, t from both ends" (Twig's
 * first argument is the character list), so "https://" lost its first letters and "the right" lost its last ones. Saves an entry whose
 * lines start and end with those letters, and a URL, then asserts the view page and the print view show every line unchanged (only the
 * trailing blanks go). The test entry is deleted at the end. Prints PASS/FAIL, exit code 1 on any failure.
 */
const { startChrome } = require('./cdp-lib');

const [base0, email, password] = process.argv.slice(2);
if (!base0 || !email || !password) { console.error('usage: fx-text-intact-check.js BASEURL EMAIL PASSWORD'); process.exit(2); }
const base = base0.replace(/\/$/, '');
let failed = 0;
const check = (name, ok, detail) => { if (!ok) failed++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : '  -> ' + detail}`); };
const LINES = {
  experiment_goal: ['right light thigh', 'https://example.org/right/here.html?x=right', 'high tide, bright night'],
  experiment_notes: ['the list is right', 'ring right', 'tight   '],
  experiment_conclusion: ['rigorous result, all right', 'https://example.org/it', 'tiring weight'],
};
(async () => {
  const c = await startChrome(1400, 900);
  let id = 0;
  try {
    await c.login(base, email, password);
    await c.nav(`${base}/experiments.php`);
    const body = {};
    for (const k of Object.keys(LINES)) body[k] = LINES[k].join('\n');
    const r = await c.js(`const res = await fetch('/api/v2/experiments', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(${JSON.stringify({ title: 'FX text intact', ...body })}) }); return res.status + ' ' + res.headers.get('location');`);
    id = parseInt(r.split('/').pop(), 10);
    if (!id) throw new Error('could not create the test experiment: ' + r);
    for (const media of ['screen', 'print']) {
      await c.send('Emulation.setEmulatedMedia', { media: media === 'print' ? 'print' : '' });
      await c.nav(`${base}/experiments.php?mode=view&id=${id}`);
      const lines = await c.js(`return [...document.querySelectorAll('.fx-field .fx-line:not(.fx-line-gap)')].map(e => e.textContent)`);
      const want = Object.values(LINES).flat().map(l => l.replace(/\s+$/, ''));
      check(`${media}: ${want.length} lines shown`, lines.length === want.length, JSON.stringify(lines));
      for (const w of want) check(`${media}: "${w}" intact`, lines.includes(w), JSON.stringify(lines));
    }
  } catch (err) {
    check('the check ran to the end', false, err.message);
  } finally {
    await c.send('Emulation.setEmulatedMedia', { media: '' }).catch(() => {});
    if (id) { try { await c.js(`await fetch('/api/v2/experiments/${id}', { method: 'DELETE' }); return 1`); } catch { /* disposable db */ } }
    await c.close();
  }
  console.log(failed ? `FAIL: ${failed} check(s) failed` : 'PASS: all checks passed');
  process.exit(failed ? 1 : 0);
})();
