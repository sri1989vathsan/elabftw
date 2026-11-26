/**
 * Check of the structured protocol: insert-protocol, and "Tidy pasted protocol" (plain text such as the qPCR builder wrote it becomes
 * headings, a key/value table, numbered steps, component tables and a well plate).
 *
 *   node tests/manual/html-tool-protocol-check.js [base-url] [--static] [--broken]
 *     --static  only the converter checks on the fixture (no app, no browser); the converter is src/ts/protocol-text.ts, run by node itself
 *     --broken  self-test: runs the converter checks on a copy of the converter with faults put in (the dash-rule table detection, the plate
 *               rows, the step lines) and exits 0 only if the check then FAILS
 *
 * Fixture: tests/manual/fixtures/qpcr-protocol-sample.txt, the text in the layout renderProtocol() of docs/html-tool-bridge/qpcr.html writes (banner,
 * setup list, five steps with a component table and two Eppendorf blocks, a plate map with a key, notes). Replace it with a real export to try that.
 * Browser part (needs the app, Chrome, alice.tester as sysadmin like html-tool-bridge-check.js): a tool sends the sample as insert-text and as
 * insert-protocol, the text is pasted as plain text, and the editor must hold <h2>, a numbered list that starts at 5, real spreadsheets and a well
 * plate, no box-drawing line; text that is not clearly a protocol stays text and is not converted; one Undo takes an insertion away.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');
const { startChrome, sleep, setHtmlToolsSwitch, cleanHtmlToolTestData } = require('./cdp-lib');

const root = path.join(__dirname, '..', '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const args = process.argv.slice(2);
const base = args.find(a => /^https?:/.test(a)) || 'http://localhost:8973';
const broken = args.includes('--broken');
const results = [];
const check = (name, ok, detail) => { results.push({ name, ok: !!ok, detail: ok ? undefined : detail }); };
const sample = read('tests/manual/fixtures/qpcr-protocol-sample.txt');

async function loadConverter() {
  let file = path.join(root, 'src/ts/protocol-text.ts');
  if (broken) {
    // faults a careless change could bring: tables no longer found, the plate map not read, step lines lost
    let text = read('src/ts/protocol-text.ts');
    const mutations = [
      [/const TABLE_RULE = .*;/, 'const TABLE_RULE = /^$never$/;'],
      [/\/\^\[A-P\]\$\/\.test\(parts\[0\]\)/, 'false'],
      [/const STEP = .*;/, 'const STEP = /^\\s*Stepp\\s+(\\d)\\s*(x)(.*)$/;'],
    ];
    for (const [pattern, replacement] of mutations) {
      if (!pattern.test(text)) throw new Error('the self-test could not break the converter: ' + pattern);
      text = text.replace(pattern, replacement);
    }
    file = path.join(os.tmpdir(), `protocol-text-broken-${process.pid}.ts`);
    fs.writeFileSync(file, text);
  }
  return import(pathToFileURL(file).href);
}

async function converterPart() {
  const mod = await loadConverter();
  const blocks = mod.protocolFromText(sample);
  check('P1 the sample is recognised as a protocol', Array.isArray(blocks), 'null: not converted');
  const list = blocks || [];
  const of = type => list.filter(b => b.type === type);
  const title = of('title')[0];
  check('P2 the banner gives the title and the date and lab line', title && /qPCR PROTOCOL/.test(title.text) && /TEST EXPERIMENT/.test(title.text) && title.meta.some(m => /Date: 2026-11-25/.test(m) && /Lab: Test lab/.test(m)), JSON.stringify(title));
  check('P3 the underlined titles become headings', ['Reaction setup', 'Master mix preparation', 'Plate map', 'Experiment notes'].every(h => of('heading').some(b => b.text === h)), JSON.stringify(of('heading').map(b => b.text)));
  const kv = of('keyvalue')[0];
  check('P4 the setup is a key/value table of six rows with the volume line whole', kv && kv.rows.length === 6 && kv.rows[2][0] === 'Reaction volume' && /20 µL.*18\.0 µL MMix \+ 2 µL template/.test(kv.rows[2][1]), JSON.stringify(kv));
  check('P5 Step 1 to Step 5 are numbered steps in order', JSON.stringify(of('step').map(b => b.number)) === '[1,2,3,4,5]' && /Prepare combined SYBR/.test(of('step')[0].text), JSON.stringify(of('step').map(b => b.number)));
  check('P6 a step keeps its detail line', of('step')[1] && of('step')[1].lines.some(l => /346\.5 µL ÷ 2 = 173\.3 µL per eppendorf/.test(l)), JSON.stringify(of('step')[1]));
  const tables = of('table');
  check('P7 the component list is a table of four columns and two rows', tables[0] && tables[0].columns.length === 4 && tables[0].columns[0] === 'Component' && tables[0].columns[3] === 'Total' && tables[0].rows.length === 2 && tables[0].rows[1][3] === '148.5 µL', JSON.stringify(tables[0]));
  check('P8 each Eppendorf block is a table with its total', tables.length === 3 && /^Eppendorf A: Housekeeping \(GAPDH\)$/.test(tables[1] && tables[1].caption) && tables[1].rows.length === 3 && /Total MMix/.test(tables[1].rows[2][0]) && tables[1].rows[2][1] === '178.3 µL' && /9 wells/.test(tables[1].rows[2][2]), JSON.stringify(tables.slice(1)));
  const plate = of('plate')[0];
  check('P9 the plate map is a 96-well plate with the 18 filled wells', plate && plate.plateSize === 96 && Object.keys(plate.wells).length === 18, JSON.stringify(plate && Object.keys(plate.wells).length));
  // well by well, as the text map says: row A gene A in columns 1-6, row B NTC 1-3, row C gene B 1-6, row D NTC 1-3, the rest empty
  const expected = {};
  for (let c = 1; c <= 6; c++) { expected['A' + c] = 'Housekeeping (GAPDH)'; expected['C' + c] = 'Gene of Interest'; }
  for (let c = 1; c <= 3; c++) { expected['B' + c] = 'NTC'; expected['D' + c] = 'NTC'; }
  const wrong = [];
  for (const row of 'ABCDEFGH') for (let c = 1; c <= 12; c++) {
    const name = row + c; const have = plate && plate.wells[name] ? plate.wells[name].group : undefined;
    if (have !== expected[name]) wrong.push(`${name}: ${have} (want ${expected[name]})`);
  }
  check('P10 every well is where the text map has it (A1-A6 housekeeping, B1-B3 NTC, C1-C6 gene of interest, D1-D3 NTC, all others empty)', plate && wrong.length === 0, wrong.slice(0, 8).join(' | '));
  check('P10b one colour group per gene from the key, and the NTC, three different colours', plate && ['Housekeeping (GAPDH)', 'Gene of Interest', 'NTC'].every(n => plate.groups.some(g => g.name === n)) && new Set(plate.groups.map(g => g.color)).size === 3, JSON.stringify(plate && plate.groups));
  check('P11 the Key line is not a paragraph of its own (the legend carries it) and the notes are kept', !list.some(b => b.type === 'text' && /^Key:/.test(b.text)) && list.some(b => b.type === 'text' && /RNA clean-up/.test(b.text)), 'missing');
  const out = JSON.stringify(list).toLowerCase();
  // every word and number counts, case aside; the plate map's own title line (its legend is in the key line), the word Step (it is the list number) and the grid are not text
  const tokens = sample.split('\n').filter(l => !/^PLATE MAP|^Key:|^\s+1\s+2\s|^  [A-H]\s/.test(l)).join(' ').split(/\s+/).filter(t => /[\p{L}\p{N}]/u.test(t) && !/^[═─·]+$/.test(t) && t !== 'Step');
  const lost = tokens.filter(t => !out.includes(t.replace(/^\(|\)$/g, '').toLowerCase()) && !/^[—·]$/.test(t));
  check('P12 no word or number of the sample is lost', lost.length === 0, lost.slice(0, 12).join(' | '));
  check('P13 the result has no box-drawing line', !/[═─]{3}/.test(out), 'a rule is left in the blocks');
  // not sure: left alone
  const unsure = [
    'Mix 10 µL of buffer with 5 µL of enzyme and incubate at 37 C for 30 minutes. Stop the reaction with EDTA and put the tubes on ice before loading the gel.',
    'Step 1 — Add the buffer\nStep 2 — Add the enzyme\nStep 3 — Incubate for thirty minutes at thirty-seven degrees\nStep 4 — Stop the reaction with EDTA',
    'NOTES\n─────\n  one line of a note that is long enough to pass the length rule but has no further structure at all, only words',
    '',
  ];
  check('P14 text that is not clearly a protocol is not converted (null)', unsure.every(text => mod.protocolFromText(text) === null), JSON.stringify(unsure.map(t => mod.protocolFromText(t) === null)));
  // the qPCR tool does not write a lab nobody entered: no hard-coded lab name, an empty Lab field, and the line carries Lab only when it is filled
  for (const file of ['docs/html-tool-bridge/qpcr.html', 'src/html-tools-bundled/qpcr.html']) {
    const tool = read(file);
    check(`P18 ${file}: no hard-coded lab, a Lab field that is empty by default, the header line adds Lab only when it is filled`, !/Syphy/.test(tool) && /id="expLab"/.test(tool) && !/id="expLab"[^>]*value=/.test(tool) && (tool.match(/getElementById\('expLab'\)/g) || []).length >= 3, 'a lab name is still written by the tool');
  }
  // the message side
  const clean = mod.sanitizeBlocks([{ type: 'title', text: 'T', meta: ['a'] }, { type: 'bogus' }, 5, { type: 'step', number: 9999, text: 'x' }, { type: 'plate', plateSize: 97, wells: {} }, { type: 'table', columns: ['a'], rows: Array.from({ length: 1000 }, () => ['1']) }]);
  check('P16 a message is rebuilt: unknown blocks dropped, step number and rows capped, a bad plate size refused', clean && clean.length === 3 && clean[1].number === 999 && clean[2].rows.length === 399, JSON.stringify(clean && clean.map(b => b.type)));
  check('P17 more than 200 blocks are cut and an empty list is refused', mod.sanitizeBlocks(Array.from({ length: 500 }, () => ({ type: 'text', text: 'x' }))).length === 200 && mod.sanitizeBlocks([]) === null && mod.sanitizeBlocks('x') === null, 'caps');
}

async function browserPart() {
  const chrome = await startChrome(1500, 1000);
  let expId = 0; let toolId = 0;
  const api = (method, url, body) => chrome.js(`const r = await fetch('/api/v2/${url}', { method: '${method}', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest', 'X-CSRF-Token': document.querySelector('meta[name=csrf-token]').content }, body: ${body ? JSON.stringify(JSON.stringify(body)) : 'undefined'} }); return { status: r.status, loc: r.headers.get('Location') };`);
  const drive = (type, payload) => chrome.js(`const frame = document.getElementById('htmlToolIframe'); const id = 'p' + Math.random().toString(36).slice(2);
    return await new Promise(resolve => { const on = e => { if (e.source === frame.contentWindow && e.data && e.data.driven === 1 && e.data.id === id) { removeEventListener('message', on); resolve(e.data.reply); } };
      addEventListener('message', on); frame.contentWindow.postMessage({ drive: 1, id, type: ${JSON.stringify(type)}, payload: ${JSON.stringify(payload || {})} }, '*'); setTimeout(() => resolve('timeout'), 10000); });`);
  // a tool only offers what it wants to insert; the user's press of Insert at cursor is what writes (the bar above the tool)
  const acceptInsert = () => chrome.js(`for (let i = 0; i < 120; i++) { const b = document.querySelector('#htmlToolInsertBar [data-action="insert"]:not([disabled])'); if (b) { b.click(); return true; } await new Promise(r => setTimeout(r, 250)); } return false;`);
  const content = () => chrome.js('return tinymce.activeEditor.getContent()');
  // the app can be slow (a build running beside it): wait for the result instead of a fixed time
  const settle = async (test, ms = 90000) => { for (let t = 0; t < ms; t += 500) { if (test(await content())) return; await sleep(500); } };
  const reset = () => chrome.js(`tinymce.activeEditor.setContent('<p>start</p>'); tinymce.activeEditor.undoManager.clear(); tinymce.activeEditor.undoManager.add(); return 1`);
  const structure = html => ({
    h2: /<h2>/.test(html), ol5: /<ol start="5">/.test(html), tables: (html.match(/<table[^>]*elabftw-spreadsheet/g) || []).length, plate: /data-spreadsheet-style="well-plate"/.test(html),
    rules: /[═─]{3}/.test(html), pre: /<pre/.test(html),
  });
  try {
    await chrome.login(base, 'alice.tester@example.test', 'Zz-Test-Pass-4821!');
    await chrome.nav(`${base}/experiments.php`);
    await setHtmlToolsSwitch(chrome, true);   // the feature is off until a sysadmin turns it on
    await cleanHtmlToolTestData(chrome);   // tools left by an interrupted run
    await chrome.nav(`${base}/experiments.php`);
    const text = read('tests/manual/html-tool-bridge-driver.html');
    const up = await chrome.js(`const f = new FormData(); f.append('file', new File([${JSON.stringify(text)}], 'driver.html', { type: 'text/html' })); f.append('name', 'Protocol check driver');
      const r = await fetch('/api/v2/html_tools', { method: 'POST', credentials: 'same-origin', headers: { 'X-CSRF-Token': document.querySelector('meta[name=csrf-token]').content, 'X-Requested-With': 'XMLHttpRequest' }, body: f }); return { status: r.status, loc: r.headers.get('Location') };`);
    toolId = Number((up.loc || '').split('/').pop());
    check('B1 the driver tool was installed (needs a sysadmin account)', toolId > 0, `status ${up.status}`);
    const made = await api('POST', 'experiments', { title: 'protocol check' });
    expId = Number((made.loc || '').split('/').pop());
    check('B2 a scratch experiment was created', expId > 0, JSON.stringify(made));
    if (!(toolId > 0 && expId > 0)) return;
    await chrome.nav(`${base}/experiments.php?mode=edit&id=${expId}`);
    for (let i = 0; i < 60 && !(await chrome.js('return !!(window.tinymce && tinymce.activeEditor && tinymce.activeEditor.initialized && window.elabftwSpreadsheetDiagnostics !== undefined || (window.tinymce && tinymce.activeEditor && tinymce.activeEditor.initialized))')); i++) await sleep(500);
    await chrome.js(`window.__ready = false; addEventListener('message', e => { if (e.data && e.data.driven === 1 && e.data.id === 'ready') window.__ready = true; }); dispatchEvent(new CustomEvent('open-html-tool', { detail: { id: ${toolId} } })); return 1`);
    for (let i = 0; i < 240 && !(await chrome.js('return window.__ready')); i++) await sleep(250);
    // 0. nothing is written without the user: the tool's offer waits in the bar
    await reset();
    await drive('insert-text', { text: 'SILENT-MARKER offered by the tool' });
    await sleep(3000);
    check('E1 what a tool sends is not written into the text by itself', !/SILENT-MARKER/.test(await content()), 'it was inserted without a press of Insert at cursor');
    const bar = await chrome.js(`const bar = document.getElementById('htmlToolInsertBar'); return { shown: !!bar && !bar.hidden && bar.getBoundingClientRect().height > 0, items: bar ? bar.querySelectorAll('.html-tool-insert-item').length : 0, text: bar ? bar.textContent.slice(0, 120) : '' }`);
    check('E2 the offer is shown above the tool with Insert at cursor and Dismiss', bar.shown && bar.items === 1 && /SILENT-MARKER/.test(bar.text), JSON.stringify(bar));
    await chrome.js(`document.querySelector('#htmlToolInsertBar [data-action="dismiss"]').click(); return 1`);
    await sleep(500);
    check('E3 Dismiss removes the offer and writes nothing', !/SILENT-MARKER/.test(await content()) && (await chrome.js(`return document.getElementById('htmlToolInsertBar').hidden`)), 'still there');
    await drive('insert-text', { text: 'EXPLICIT-MARKER offered by the tool' });
    await sleep(1500);
    await acceptInsert();
    await settle(h => /EXPLICIT-MARKER/.test(h));
    check('E4 Insert at cursor puts it into the text, and the offer is gone', /EXPLICIT-MARKER/.test(await content()) && (await chrome.js(`return document.querySelectorAll('#htmlToolInsertBar .html-tool-insert-item').length`)) === 0, 'not inserted');
    await drive('insert-text', { text: 'STALE-MARKER from a tool that is then reloaded' });
    await sleep(1000);
    await chrome.js(`window.__ready = false; document.getElementById('htmlToolReload').click(); return 1`);
    await sleep(1500);
    check('E5 an offer is dropped when the tool is reloaded', (await chrome.js(`return document.querySelectorAll('#htmlToolInsertBar .html-tool-insert-item').length`)) === 0, 'still offered');
    for (let i = 0; i < 240 && !(await chrome.js('return window.__ready')); i++) await sleep(250);
    // 1. insert-text with the sample
    await reset();
    await drive('insert-text', { text: sample });
    await acceptInsert();
    await settle(h => /well-plate/.test(h));
    let html = await content(); let s = structure(html);
    check('T1 insert-text with the sample gives a title, a list that starts at 5, five spreadsheets and a well plate', s.h2 && s.ol5 && s.tables >= 5 && s.plate, JSON.stringify(s));
    check('T2 and no line of box-drawing characters or monospace block is left', !s.rules && !s.pre, JSON.stringify(s));
    check('T3 the parts are in order: title, setup, steps, plate', html.indexOf('<h2>') < html.indexOf('Reaction setup') && html.indexOf('Reaction setup') < html.indexOf('Master mix preparation') && html.indexOf('Master mix preparation') < html.indexOf('well-plate'), 'order');
    check('T4 the numbers are in the tables (198 µL, 178.3 µL)', /198(\s|&nbsp;)(µ|&micro;)L/.test(html) && /178\.3(\s|&nbsp;)(µ|&micro;)L/.test(html), 'missing');
    // each spreadsheet is its own step of the editor's history: Ctrl+Z steps back through the insertion until the text is as it was
    let undos = 0;
    for (; undos < 30; undos++) {
      html = await content();
      if (!/<h2>|elabftw-spreadsheet|<ol/.test(html)) break;
      await chrome.js('tinymce.activeEditor.undoManager.undo(); return 1');
    }
    check('T5 repeated Undo takes the whole insertion away, leaving the text as it was', undos < 30 && /start/.test(html), `${undos} undo(s): ${html.slice(0, 160)}`);
    await reset();
    await drive('insert-text', { text: sample });
    await acceptInsert();
    await settle(h => /well-plate/.test(h));
    // the structure in the editor: one flat list that goes 1 to 5, real header rows, sensible columns, every well where the text map has it
    const inspect = `const doc = (window.tinymce && tinymce.activeEditor && tinymce.activeEditor.getDoc && document.querySelector('.tox-edit-area__iframe') ? tinymce.activeEditor.getDoc() : document);
      const root = doc.body; const lists = [...root.querySelectorAll('ol')];
      const ref = doc.createElement('ol'); ref.innerHTML = '<li>ref</li>'; (lists[0] ? lists[0].parentElement : root).appendChild(ref); const refLeft = ref.querySelector('li').getBoundingClientRect().left; const refPad = doc.defaultView.getComputedStyle(ref).paddingLeft; ref.remove();
      const items = lists.map(ol => ({ start: ol.getAttribute('start'), nested: !!ol.closest('li, ul') && ol.parentElement.tagName !== 'BODY' && !!ol.parentElement.closest('li'), parent: ol.parentElement.tagName, type: doc.defaultView.getComputedStyle(ol).listStyleType, left: ol.querySelector('li') ? ol.querySelector('li').getBoundingClientRect().left : null, pad: doc.defaultView.getComputedStyle(ol).paddingLeft, text: (ol.textContent || '').trim().slice(0, 30) }));
      const notebooks = [...root.querySelectorAll('table.elabftw-spreadsheet[data-spreadsheet-style="standard"]')].map(t => { const first = [...(t.querySelector('tbody tr') ? t.querySelector('tbody tr').children : [])].filter(x => x.tagName === 'TD'); return { gutter: t.querySelectorAll('thead th.spreadsheet-coordinate').length - 1, letters: [...t.querySelectorAll('thead th.spreadsheet-coordinate')].map(x => x.textContent.trim()).join(''), rowNumber: t.querySelector('tbody th.spreadsheet-coordinate') ? t.querySelector('tbody th.spreadsheet-coordinate').textContent.trim() : '', headerCells: first.length, headText: first.map(x => x.textContent.trim()), headBold: first.every(x => parseInt(doc.defaultView.getComputedStyle(x).fontWeight, 10) >= 600), widths: [...t.querySelectorAll('col')].slice(1).map(c => parseFloat(c.style.width) || 0), tableWidth: t.getBoundingClientRect().width, bodyWidth: root.getBoundingClientRect().width }; });
      const plate = root.querySelector('table.elabftw-spreadsheet[data-spreadsheet-style="well-plate"]'); const coloured = [];
      const seen = {}; if (plate) plate.querySelectorAll('tbody tr').forEach((tr, r) => [...tr.children].filter(c => c.tagName === 'TD').forEach((td, c) => { seen[String.fromCharCode(65 + r) + (c + 1)] = td.style.backgroundColor; }));
      // a well is coloured when it has one of the three group colours (blue, red, grey), whatever the table's own shading is
      const GROUP = { 'rgb(59, 130, 246)': 'blue', 'rgb(239, 68, 68)': 'red', 'rgb(139, 150, 176)': 'grey' };
      Object.entries(seen).forEach(([name, colour]) => { if (GROUP[colour]) coloured.push(name + '=' + GROUP[colour]); });
      return { items, refLeft, refPad, notebooks, coloured, nestedLists: root.querySelectorAll('li ol, li ul, ol ol, ul ol').length };`;
    const ins = await chrome.js(inspect);
    check('T1b the steps are one flat list: five lists at the top level that start at 1, 2, 3, 4, 5 in order, none nested', ins.nestedLists === 0 && JSON.stringify(ins.items.map(i => i.start)) === '["1","2","3","4","5"]' && ins.items.every(i => i.parent === 'BODY' && !i.nested), JSON.stringify(ins.items.map(i => [i.start, i.parent])));
    check('T1c each list is decimal, with the left offset of a normal top-level list', ins.items.every(i => i.type === 'decimal' && Math.abs(i.left - ins.refLeft) <= 1 && i.pad === ins.refPad), JSON.stringify({ ref: [ins.refLeft, ins.refPad], items: ins.items.map(i => [i.type, i.left, i.pad]) }));
    check('T1d step 2 has its note under it (same item), not an item of its own', /Split base mix[\s\S]*173\.3 µL per eppendorf/.test(ins.items[1] && (await chrome.js(`return tinymce.activeEditor.getDoc().querySelectorAll('ol')[1].textContent`))), JSON.stringify(ins.items[1]));
    check('T1e the component list and the two Eppendorf blocks are grid spreadsheets (A, B, C across the top, 1 down the side) whose first row is a bold header', ins.notebooks.length >= 4 && ins.notebooks.every(n => n.headerCells >= 2 && n.headBold && n.gutter === n.headerCells && n.letters.startsWith('AB') && n.rowNumber === '1') && ins.notebooks[1].headText.join() === 'Component,Per rxn,× 19.8 adj,Total', JSON.stringify(ins.notebooks.map(n => n.headText)));
    check('T1f the columns are sized to what they hold and the tables fit the text', ins.notebooks.every(n => n.widths.length > 0 && n.widths.every(w => w >= 60 && w <= 330) && n.tableWidth <= n.bodyWidth + 2), JSON.stringify(ins.notebooks.map(n => [n.widths, Math.round(n.tableWidth), Math.round(n.bodyWidth)])));
    const want = [...'ABCD'].flatMap(row => Array.from({ length: row === 'A' || row === 'C' ? 6 : 3 }, (_, c) => `${row}${c + 1}=${{ A: 'blue', B: 'grey', C: 'red', D: 'grey' }[row]}`)).sort().join();
    check('T1g the plate has colour in exactly the wells of the text map (A1-A6 blue, B1-B3 grey, C1-C6 red, D1-D3 grey) and nowhere else', ins.coloured.slice().sort().join() === want, JSON.stringify(ins.coloured));
    // saved, then the view page and the printed page
    const body = await content();
    await chrome.js(`const r = await fetch('/api/v2/experiments/${expId}', { method: 'PATCH', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest', 'X-CSRF-Token': document.querySelector('meta[name=csrf-token]').content }, body: JSON.stringify({ body: ${JSON.stringify(body)} }) }); return r.status`);
    // saved: no "unsaved changes" question when leaving the edit page
    await chrome.js('tinymce.activeEditor.setDirty(false); window.onbeforeunload = null; return 1');
    await chrome.nav(`${base}/experiments.php?mode=view&id=${expId}`);
    await sleep(4000);
    const view = await chrome.js(inspect);
    check('V1 on the view page the steps are still one flat decimal list 1 to 5 at the normal offset', view.nestedLists === 0 && JSON.stringify(view.items.map(i => i.start)) === '["1","2","3","4","5"]' && view.items.every(i => i.type === 'decimal' && Math.abs(i.left - view.refLeft) <= 1), JSON.stringify(view.items.map(i => [i.start, i.type, i.left, view.refLeft])));
    check('V2 on the view page every tool table is still a grid spreadsheet with the A/B/C and 1/2/3 gutter and a bold first row', view.notebooks.length >= 4 && view.notebooks.every(n => n.gutter === n.headerCells && n.letters.startsWith('AB') && n.rowNumber === '1' && n.headBold), JSON.stringify(view.notebooks.map(n => [n.letters, n.rowNumber, n.headBold])));
    const pdf = await chrome.send('Page.printToPDF', { printBackground: true, preferCSSPageSize: true });
    const file = path.join(os.tmpdir(), `protocol-check-${expId}.pdf`);
    fs.writeFileSync(file, Buffer.from(pdf.data, 'base64'));
    let pdfText = null;
    try { pdfText = require('child_process').execFileSync('pdftotext', ['-layout', file, '-'], { encoding: 'utf8' }); } catch { pdfText = null; }
    fs.rmSync(file, { force: true });
    if (pdfText === null) results.push({ name: 'V2 the printed page numbers the steps 1 to 5 (pdftotext not installed: skipped)', ok: true });
    else check('V2 the printed page numbers the steps 1 to 5 and has no lettered or roman item', [1, 2, 3, 4, 5].every(n => new RegExp(`(^|\\s)${n}\\.\\s+\\S`, 'm').test(pdfText)) && !/(^|\\s)(iv|v|b|c)\\.\\s+(Pipette|Add|Split)/m.test(pdfText), pdfText.slice(0, 600));
    await chrome.nav(`${base}/experiments.php?mode=edit&id=${expId}`);
    for (let i = 0; i < 80 && !(await chrome.js('return !!(window.tinymce && tinymce.activeEditor && tinymce.activeEditor.initialized)')); i++) await sleep(500);
    await chrome.js(`window.__ready = false; addEventListener('message', e => { if (e.data && e.data.driven === 1 && e.data.id === 'ready') window.__ready = true; }); dispatchEvent(new CustomEvent('open-html-tool', { detail: { id: ${toolId} } })); return 1`);
    for (let i = 0; i < 240 && !(await chrome.js('return window.__ready')); i++) await sleep(250);
    // 2. insert-protocol, as the qPCR tool sends it
    await reset();
    await drive('insert-protocol', { sections: [{ type: 'title', text: 'Direct', meta: ['Date: today'] }, { type: 'heading', text: 'Setup' }, { type: 'keyvalue', columns: ['Setting', 'Value'], rows: [['A', '1'], ['B', '2']] }, { type: 'step', number: 5, text: 'Do five' }, { type: 'table', caption: 'List', columns: ['x', 'y'], rows: [['1', '2']] }, { type: 'plate', plateSize: 96, wells: { A1: { label: 'G', group: 'Gene', color: '#3b82f6' } }, groups: [{ name: 'Gene', color: '#3b82f6' }] }, { type: 'text', text: 'Key: G=Gene' }] });
    await acceptInsert();
    await settle(h => /well-plate/.test(h));
    html = await content(); s = structure(html);
    check('T6 insert-protocol gives the same structure from sections', s.h2 && s.ol5 && s.tables >= 3 && s.plate, JSON.stringify(s));
    await reset();
    await drive('insert-protocol', { sections: [{ type: 'bogus' }, 7] });
    await acceptInsert();
    await sleep(1500);
    check('T7 a protocol with nothing usable inserts nothing', !/elabftw-spreadsheet|<h2>/.test(await content()), 'inserted');
    // 3. text that is not clearly a protocol stays text
    await reset();
    await drive('insert-text', { text: 'Mix the buffer with the enzyme.\n\nIncubate 30 minutes at 37 C and stop with EDTA before loading the gel.' });
    await acceptInsert();
    await settle(h => /Mix the buffer/.test(h));
    html = await content(); s = structure(html);
    check('T8 plain text that is not a protocol stays plain paragraphs', /Mix the buffer/.test(html) && !s.h2 && s.tables === 0, JSON.stringify(s));
    // 4. a plain-text paste
    await reset();
    await chrome.js(`const body = tinymce.activeEditor.getBody(); tinymce.activeEditor.focus(); const dt = new DataTransfer(); dt.setData('text/plain', ${JSON.stringify(sample)});
      body.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true })); return 1`);
    await settle(h => /well-plate/.test(h));
    html = await content(); s = structure(html);
    check('T9 pasting the sample as plain text tidies it into the same structure', s.h2 && s.ol5 && s.tables >= 5 && s.plate && !s.rules, JSON.stringify(s));
    await reset();
    await chrome.js(`const body = tinymce.activeEditor.getBody(); tinymce.activeEditor.focus(); const dt = new DataTransfer(); dt.setData('text/plain', 'Just a sentence pasted from somewhere, nothing like a protocol at all.');
      body.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true })); return 1`);
    await settle(h => /Just a sentence/.test(h));
    html = await content();
    check('T10 pasting ordinary text is left to the editor (not converted)', !/<h2>|elabftw-spreadsheet/.test(html), html.slice(0, 200));
    // 5. the toolbar menu offers the tidy command and tells when nothing was converted
    const menu = await chrome.js(`const b = document.querySelector('.tox-tbtn[aria-label^="HTML tools"]'); if (!b) return null; b.click(); for (let i = 0; i < 40 && !document.querySelector('.tox-collection__item-label'); i++) await new Promise(r => setTimeout(r, 500));
      const items = [...document.querySelectorAll('.tox-collection__item-label')].map(x => x.textContent.trim()); document.body.click(); return items;`);
    check('T11 the HTML tools menu has Tidy pasted protocol', Array.isArray(menu) && menu.some(x => /^Tidy pasted protocol/.test(x)), JSON.stringify(menu));
  } finally {
    if (toolId > 0) { try { await api('DELETE', `html_tools/${toolId}`); } catch { /* scratch only */ } }
    if (expId > 0) { try { await api('DELETE', `experiments/${expId}`); } catch { /* scratch only */ } }
    await chrome.close();
  }
}

(async () => {
  try { await converterPart(); } catch (error) { check('P0 the converter ran', false, String(error.message || error).slice(0, 300)); }
  if (!args.includes('--static') && !broken) {
    try { await browserPart(); } catch (error) { check('B0 the browser part ran', false, String(error.message || error).slice(0, 400)); }
  }
  const failed = results.filter(r => !r.ok);
  results.forEach(r => console.log(`${r.ok ? 'PASS' : 'FAIL'} ${r.name}${r.detail ? ' :: ' + r.detail : ''}`));
  if (broken) {
    const caught = failed.filter(r => !/^P0/.test(r.name));
    console.log(failed.some(r => /^P0/.test(r.name)) ? 'self-test INCONCLUSIVE: the broken converter did not load' : (caught.length > 0 ? `self-test OK: the check caught the broken converter (${caught.length} problem(s))` : 'self-test FAILED: the check did not notice a broken converter'));
    process.exit(!failed.some(r => /^P0/.test(r.name)) && caught.length > 0 ? 0 : 1);
  }
  console.log(failed.length === 0 ? 'ALL OK' : `${failed.length} problem(s)`);
  process.exit(failed.length === 0 ? 0 : 1);
})();
