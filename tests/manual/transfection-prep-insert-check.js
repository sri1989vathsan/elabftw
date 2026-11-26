#!/usr/bin/env node
/**
 * Transfection Batch Calculator (src/html-tools-bundled/transfection.html), static check that does not need a running eLabFTW:
 *   node tests/manual/transfection-prep-insert-check.js
 * Runs the tool's own script in a node vm against a small stub DOM and checks
 *  1. List view: + adds a plasmid (a 4th plasmid column appears, the calculation uses it), - removes it again; the buttons only where they make sense;
 *  2. "Insert in eLabFTW": with two conditions and wells assigned, the button sends one insert-table per results table (master tube A, then the
 *     per-condition one), header row first, rows equal to the visible cells (empty rows skipped, colspans padded), and nothing is sent when there
 *     is no results table ('Nothing to insert'); outside eLabFTW (no bridge) it sends nothing.
 * Prints PASS/FAIL; exit code 1 on any failure.
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const html = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'html-tools-bundled', 'transfection.html'), 'utf8');
const scripts = [...html.matchAll(/<script>\n([\s\S]*?)<\/script>/g)].map(m => m[1]);
const main = scripts[0];
const prep = scripts.find(s => /function prepSummaryMessages/.test(s));
let failed = 0;
const check = (name, ok, detail) => { if (!ok) failed++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : '  -> ' + detail}`); };
check('T0 the button and its script are in the file', /id="prep-insert-btn"/.test(html) && !!prep && /class="btn-copy"/.test(html.match(/<button[^>]*prep-insert-btn[^>]*>/)[0]), 'missing');

// --- a tiny DOM for the results HTML: tables, rows, cells (text = innerText), colspan
function parseTables(htmlText) {
  const tables = [];
  const re = /<table([^>]*)>([\s\S]*?)<\/table>/g;
  let m;
  while ((m = re.exec(htmlText))) {
    const cls = (/class="([^"]*)"/.exec(m[1]) || [])[1] || '';
    const trs = [...m[2].matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)].map(r => ({
      querySelectorAll: () => [...r[1].matchAll(/<(th|td)([^>]*)>([\s\S]*?)<\/\1>/g)].map(c => ({
        innerText: c[3].replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/\s+/g, ' '),
        getAttribute: n => (new RegExp(n + '="([^"]*)"').exec(c[2]) || [])[1] || null,
      })),
    }));
    tables.push({ classList: { contains: c => cls.split(' ').includes(c) }, querySelectorAll: () => trs });
  }
  return tables;
}

function makeTool(inFrame) {
  const els = {};
  const el = id => els[id] || (els[id] = new Proxy({ id, style: { setProperty() {}, removeProperty() {} }, classList: { add() {}, remove() {}, toggle() {}, contains: () => false }, innerHTML: '', value: '', dataset: {}, children: [] }, {
    get: (t, k) => (k in t ? t[k] : typeof k === 'string' ? (() => el(id + '.' + k)) : undefined),
    set: (t, k, v) => { t[k] = v; return true; },
  }));
  const sent = []; const notes = [];
  const document = {
    getElementById: el, createElement: () => el('new'), addEventListener() {}, body: el('body'), documentElement: el('html'), title: 'x',
    querySelector: sel => (sel === '#results-title .excess-note' ? { innerText: '(volumes include 10% excess)' } : el(sel)),
    querySelectorAll: sel => (/results-container table/.test(sel) ? parseTables(els['results-container'] ? els['results-container'].innerHTML : '') : []),
  };
  const win = { addEventListener() {}, parent: null, localStorage: { getItem: () => null, setItem() {} } };
  win.parent = inFrame ? {} : win;
  const ctx = vm.createContext({ document, window: win, console, navigator: {}, localStorage: win.localStorage, setTimeout, setInterval: () => 0, clearTimeout, confirm: () => true, alert() {}, fetch: () => Promise.reject(new Error('no')), Math, Date, JSON });
  if (inFrame) { ctx.elabftwSend = m => sent.push(m); ctx.elabftwNote = t => notes.push(t); }
  vm.runInContext(main, ctx);
  vm.runInContext(prep, ctx);
  return { ctx, run: code => vm.runInContext(code, ctx), el, sent, notes };
}

try {
  const t = makeTool(true);
  const listHtml = () => t.el('list-table').innerHTML;
  const headers = () => (listHtml().match(/<th>Plasmid \d+/g) || []).length;
  t.run("state.mode='list'; renderAll();");
  check('L1 list view starts with 3 plasmid columns and a + button per condition', headers() === 3 && (listHtml().match(/plasmid-add/g) || []).length === 2, `${headers()} columns`);
  check('L2 every plasmid has a - button while its condition has more than one', t.run('state.conditions.every(c=>c.plasmids.length>=3)') && (listHtml().match(/plasmid-remove/g) || []).length === 6, String((listHtml().match(/plasmid-remove/g) || []).length));
  // make a one-plasmid condition: removing twice leaves one with no - button
  t.run('removePlasmid(state.conditions[1].id,2); removePlasmid(state.conditions[1].id,1);');
  check('L3 a condition with one plasmid has no - button (the other has 3)', (listHtml().match(/plasmid-remove/g) || []).length === 3 && t.run('state.conditions[1].plasmids.length') === 1, 'remove count');
  t.run('addPlasmid(state.conditions[1].id); addPlasmid(state.conditions[1].id); addPlasmid(state.conditions[1].id); addPlasmid(state.conditions[1].id);');
  check('L4 + in list mode adds a plasmid and the header count follows (4 columns)', t.run('state.conditions[1].plasmids.length') === 5 && headers() === 5, `${headers()} columns`);
  t.run('removePlasmid(state.conditions[1].id,4); removePlasmid(state.conditions[1].id,3); removePlasmid(state.conditions[1].id,2);removePlasmid(state.conditions[1].id,1);');
  t.run('addPlasmid(state.conditions[0].id);');
  check('L5 a 4th plasmid column appears for a condition with a 4th plasmid', t.run('state.conditions[0].plasmids.length') === 4 && headers() === 4, `${headers()} columns`);
  t.run('const c0=state.conditions[0]; c0.plasmids[0].pct=50; c0.plasmids[0].conc=500; c0.plasmids[3].pct=50; c0.plasmids[3].conc=250; c0.plasmids[3].name="fourth"; c0.plasmids[1].pct=0; c0.plasmids[2].pct=0; renderAll();');
  const fourth = t.run('(state.protocol==="jetOPTIMUS"?calculateCondJopt:calculateCondL3K)(state.conditions[0]).plasmidTotals.find(p=>p.name==="fourth")');
  check('L6 the calculation uses the 4th plasmid (its volume is counted)', !!fourth && fourth.vol_ul > 0, JSON.stringify(fourth));
  t.run('removePlasmid(state.conditions[0].id,3);');
  check('L7 - removes it again and the header follows', t.run('state.conditions[0].plasmids.length') === 3 && headers() === 3, `${headers()} columns`);

  // --- Insert in eLabFTW
  for (const protocol of ['lipofectamine3000', 'jetOPTIMUS']) {
    const u = makeTool(true);
    u.run(`state.mode='list'; state.protocol='${protocol}'; state.listWells[state.conditions[0].id]=4; state.listWells[state.conditions[1].id]=6; state.conditions[0].plasmids[0].pct=100; state.conditions[0].plasmids[0].conc=500; renderAll();`);
    const tables = parseTables(u.el('results-container').innerHTML);
    u.run('insertPrepSummary()');
    const want = tables.map(tb => tb.querySelectorAll().map(tr => { const cells = []; tr.querySelectorAll().forEach(td => { cells.push(td.innerText.trim()); for (let k = 1; k < (parseInt(td.getAttribute('colspan')) || 1); k++) cells.push(''); }); return cells; }).filter(r => r.some(Boolean)));
    const got = u.sent.filter(m => m.type === 'insert-table');
    const expectedCount = protocol === 'jetOPTIMUS' ? 1 : 2;
    check(`I1 ${protocol}: one insert-table per results table (${expectedCount})`, tables.length === expectedCount && got.length === expectedCount, `${tables.length} tables, ${got.length} sent`);
    check(`I2 ${protocol}: header first, rows equal the visible cells`, got.length === want.length && got.every((m, i) => JSON.stringify([m.columns, ...m.rows]) === JSON.stringify(want[i])), JSON.stringify(got.map(m => m.columns)));
    check(`I3 ${protocol}: captions say Prep summary, the 10% excess note is kept, master tube named`, got.every(m => /^Prep summary/.test(m.caption) && /10% excess/.test(m.caption) && m.caption.length <= 120) && (expectedCount === 1 || /Master tube A/.test(got[0].caption)), JSON.stringify(got.map(m => m.caption)));
    check(`I4 ${protocol}: the first row is the header of the table (th cells), with the condition rows after it`, got.every(m => m.columns.length >= 3 && m.rows.length >= 2) && got[got.length - 1].columns[0] === 'Condition / Component', JSON.stringify(got[got.length - 1].columns));
  }
  // nothing to send when empty
  const e = makeTool(true);
  e.run('state.listWells={}; state.conditions.forEach(c=>e_=0); state.conditions=[]; renderAll();');
  e.run('insertPrepSummary()');
  check('I5 nothing sent when there is no results table; the note says Nothing to insert', e.sent.length === 0 && e.notes[0] === 'Nothing to insert', JSON.stringify([e.sent.length, e.notes]));
  // outside eLabFTW
  const o = makeTool(false);
  o.run('insertPrepSummary()');
  check('I6 outside eLabFTW (no bridge) the button does nothing and is not shown', o.sent.length === 0 && o.el('prep-insert-btn').style.display !== '' && /prep-insert-btn" style="[^"]*display:none/.test(html), JSON.stringify(o.el('prep-insert-btn').style));
  check('I7 inside eLabFTW the button is shown', t.el('prep-insert-btn').style.display === '', JSON.stringify(t.el('prep-insert-btn').style));
} catch (err) { failed++; console.log('FAIL  check crashed -> ' + (err.stack || err)); }

// --- visibility of the input boxes: border colour vs the background it sits on, both themes, from the CSS variables
{
  const css = html.match(/<style>([\s\S]*?)<\/style>/)[1];
  const vars = block => Object.fromEntries([...block.matchAll(/--([\w-]+):\s*(#[0-9a-f]{6})/gi)].map(m => [m[1], m[2]]));
  const light = vars(css.match(/:root \{([\s\S]*?)\n\}/)[1]);
  const dark = vars(css.match(/:root\[data-theme="dark"\] \{([\s\S]*?)\n\}/)[1]);
  const darkAuto = vars(css.match(/prefers-color-scheme: dark\) \{\s*:root:not\(\[data-theme="light"\]\) \{([\s\S]*?)\n  \}/)[1]);
  const lum = h => { const c = [1, 3, 5].map(i => parseInt(h.substr(i, 2), 16) / 255).map(v => (v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4))); return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]; };
  const ratio = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
  const selectors = ['.cond-notes {', '.exp-notes-global {', '.field-row select, .field-row input[type=number]', '.plasmid-table input {', '.list-table td input, .list-table td select {'];
  const using = selectors.filter(sel => { const i = css.indexOf(sel); return i >= 0 && /border: 1px solid var\(--input-border\)/.test(css.slice(i, css.indexOf('}', i))); });
  check('C1 every editable-field rule (plasmid table, list table, field rows, condition and experiment notes) uses --input-border', using.length === selectors.length, `${using.length}/${selectors.length}`);
  const nums = [];
  for (const [name, v] of [['light', light], ['dark', dark], ['dark (system)', darkAuto]]) {
    for (const bg of ['surface', 'surface2']) {
      const r = ratio(v['input-border'] || '#000000', v[bg]);
      nums.push(`${name}/${bg} ${r.toFixed(2)}`);
      check(`C2 ${name}: input border vs --${bg} has contrast >= 3 (${r.toFixed(2)}:1)`, !!v['input-border'] && r >= 3, r.toFixed(2));
    }
    const f = ratio(v.accent, v.surface);
    check(`C3 ${name}: the focus colour (--accent) stands out from the input border and background (${f.toFixed(2)}:1 on --surface)`, f >= 3 && v.accent !== v['input-border'], f.toFixed(2));
  }
  // layout guard: the plasmid table must not be wider than the card (the Name input has an intrinsic width; the % and the remove button were clipped)
  check('C4 plasmid table: table-layout fixed, a colgroup with widths for the number columns and the remove button, and min-width:0 on the name input and its wrapper',
    /\.plasmid-table \{[^}]*table-layout:\s*fixed/.test(css) && /\.plasmid-table td > div \{[^}]*min-width:\s*0/.test(css) && /\.plasmid-table td > div > input \{[^}]*min-width:\s*0/.test(css) && /<table class="plasmid-table">\s*<colgroup>(<col[^>]*>){5}<\/colgroup>/.test(html), 'layout rules missing');
  console.log('      contrast now: ' + nums.join(', '));
}
console.log(failed ? `\n${failed} FAILED` : '\nall passed');
process.exit(failed ? 1 : 0);
