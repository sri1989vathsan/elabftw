/**
 * Check of the bundled HTML tools (src/html-tools-bundled/): installed once, switched OFF, readable by a sysadmin before enabling, invisible to everybody else.
 *
 *   node tests/manual/html-tool-bundled-check.js [base-url] [--static] [--broken]
 *     --static  only the source checks (files, migration, controller rules)
 *     --broken  self-test: runs the browser part with a tool switched ON from the start by the check itself (what a broken installer would
 *               leave) and exits 0 only if the check then FAILS
 *
 * Browser part (needs alice.tester as sysadmin and bob.tester as a plain user, like html-tool-bridge-check.js): the sysadmin's list holds the bundled tools,
 * both off; the other user's list, a direct read, the tool's address and a star or hide of it all answer as if it did not exist; the sysadmin can
 * download the HTML (an attachment, byte for byte the bundled file, never run) while it is off; after the sysadmin enables it the other user sees it and
 * it runs inline; after disabling it is gone for the other user again. The check leaves every bundled tool switched off.
 */
const fs = require('fs');
const path = require('path');
const { startChrome, sleep, attachFrame, setHtmlToolsSwitch, cleanHtmlToolTestData } = require('./cdp-lib');

const root = path.join(__dirname, '..', '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const args = process.argv.slice(2);
const base = args.find(a => /^https?:/.test(a)) || 'http://localhost:8973';
const broken = args.includes('--broken');
const results = [];
const check = (name, ok, detail) => { results.push({ name, ok: !!ok, detail: ok ? undefined : detail }); };

const model = read('src/Models/HtmlTools.php');
check('S1 qPCR is the documented file; the lentivirus, transfection and lab calculator tools carry the bridge and its protocol button', read('src/html-tools-bundled/qpcr.html') === read('docs/html-tool-bridge/qpcr.html') && ['lentivirus.html', 'transfection.html', 'lab-calculator.html'].every(f => /eLabFTW BRIDGE \(pick\)/.test(read(`src/html-tools-bundled/${f}`)) && /Protocol → eLabFTW/.test(read(`src/html-tools-bundled/${f}`))), 'a bundled tool is out of date');
check('S1b test-only tools are not shipped (the example, the pick block, the driver)', fs.readdirSync(path.join(root, 'src/html-tools-bundled')).sort().join() === 'lab-calculator.html,lentivirus.html,qpcr.html,transfection.html', fs.readdirSync(path.join(root, 'src/html-tools-bundled')).join());
check('S2 they are installed with enabled = 0 and once (claim row)', /VALUES \(:name, :description, :version, :entrypoint, 0, :uploadedBy\)/.test(model) && /INSERT IGNORE INTO custom_html_tool_bundled/.test(model), 'the installer changed');
check('S3 only a sysadmin seeds, and a failure never breaks the list', /if \(!\$this->requester->isSysadmin\(\)\) \{\s*return;/.test(model) && /catch \(Throwable\) \{/.test(model), 'missing');
check('S4 migration 160 exists and is registered', fs.existsSync(path.join(root, 'src/sql/custom/160_html_tool_bundled.sql')) && /'160_html_tool_bundled\.sql'/.test(read('src/Elabftw/CustomMigrationRunner.php')), 'missing');
const calc = read('src/html-tools-bundled/lab-calculator.html');
check('S1c the Lab Calculator names no lab, loads nothing from the network (no web fonts, no external link/script/src) and keeps its 5 tabs', !/Syphy|ETH Z/i.test(calc) && !/googleapis|gstatic/.test(calc) && !/<(link|script|img|iframe)\b[^>]*\b(href|src)=["']?(https?:)?\/\//i.test(calc) && /Lab Calculator · values rounded to 6 significant figures/.test(calc) && ['convert', 'dilution', 'molarity', 'beers', 'passage'].every(t => calc.includes(`data-tab="${t}"`)), 'lab name or external reference present');
check('S1d the Lab Calculator is registered under its own bundle key, named (bundled), and migration 160 needs no new row', /'lab-calculator' => array\(\s*'file' => 'lab-calculator\.html',\s*'name' => 'Lab Calculator \(bundled\)'/.test(model), 'registration missing');
const controller = read('src/Controllers/HtmlToolController.php');
check('S5 a disabled tool is 404 for a user and an attachment for a sysadmin', /\$download && !\$this->requester->isSysadmin\(\)/.test(controller) && /attachment; filename/.test(controller) && /'application\/octet-stream'/.test(controller), 'the controller rule changed');
check('S6 the admin list has a download button', /html-tool-download/.test(read('src/ts/sysconfig.ts')), 'missing');

async function browserPart() {
  const admin = await startChrome(1300, 900);
  const user = await startChrome(1300, 900);
  const api = (c, method, url, body) => c.js(`const r = await fetch('/api/v2/${url}', { method: '${method}', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest', 'X-CSRF-Token': document.querySelector('meta[name=csrf-token]').content }, body: ${body ? JSON.stringify(JSON.stringify(body)) : 'undefined'} }); const t = await r.text(); let j = null; try { j = JSON.parse(t); } catch (e) { /* no body */ } return { status: r.status, loc: r.headers.get('Location'), json: j };`);
  const fetchAsset = (c, url) => c.js(`const r = await fetch(${JSON.stringify(url)}, { credentials: 'same-origin' }); const t = await r.text(); return { status: r.status, disposition: r.headers.get('Content-Disposition'), type: r.headers.get('Content-Type'), text: t };`);
  let ids = [];
  try {
    await admin.login(base, 'alice.tester@example.test', 'Zz-Test-Pass-4821!');
    await user.login(base, 'bob.tester@example.test', 'Zz-Test-Pass-4821!');
    await admin.nav(`${base}/experiments.php`);
    await setHtmlToolsSwitch(admin, true);   // the feature is off until a sysadmin turns it on
    await cleanHtmlToolTestData(admin);   // tools left by an interrupted run
    await admin.nav(`${base}/experiments.php`);
    await user.nav(`${base}/experiments.php`);
    const list = await api(admin, 'GET', 'html_tools');
    const bundled = (list.json || []).filter(t => /\(bundled/.test(t.name));
    ids = bundled.map(t => t.id);
    check('B1 the sysadmin\'s list holds the four bundled tools', bundled.length === 4 && ['qPCR', 'Lentivirus', 'Transfection', 'Lab Calculator'].every(n => bundled.some(t => t.name.includes(n))), JSON.stringify((list.json || []).map(t => t.name)));
    if (broken && bundled[0]) await api(admin, 'PATCH', `html_tools/${bundled[0].id}`, { enabled: 1 });
    const fresh = ((await api(admin, 'GET', 'html_tools')).json || []).filter(t => /\(bundled/.test(t.name));
    check('B2 all are switched off', fresh.length === 4 && fresh.every(t => t.enabled === 0), JSON.stringify(fresh.map(t => [t.name, t.enabled])));
    const again = ((await api(admin, 'GET', 'html_tools')).json || []).filter(t => /\(bundled/.test(t.name));
    check('B3 opening the list again does not install them twice', again.length === 4, String(again.length));
    const userList = ((await api(user, 'GET', 'html_tools')).json || []);
    check('B4 the other user\'s list has no bundled tool', userList.every(t => !/\(bundled/.test(t.name)), JSON.stringify(userList.map(t => t.name)));
    const qpcr = bundled.find(t => /qPCR/.test(t.name)) || { id: 0, launch_url: '/html-tools/0/index.html' };
    check('B5 for the other user a tool that is off cannot be read, starred, hidden or opened', (await api(user, 'GET', `html_tools/${qpcr.id}`)).status === 404 && (await api(user, 'PATCH', `html_tools/${qpcr.id}`, { bookmarked: 1 })).status >= 400 && (await api(user, 'PATCH', `html_tools/${qpcr.id}`, { hidden: 1 })).status >= 400 && (await fetchAsset(user, qpcr.launch_url)).status === 404, 'reachable');
    const file = await fetchAsset(admin, qpcr.launch_url);
    check('B6 the sysadmin can download the HTML of a tool that is off: an attachment, not run, byte for byte the bundled file', file.status === 200 && /^attachment/.test(file.disposition || '') && file.type === 'application/octet-stream' && file.text === read('src/html-tools-bundled/qpcr.html'), JSON.stringify({ status: file.status, disposition: file.disposition, type: file.type, same: file.text === read('src/html-tools-bundled/qpcr.html') }));
    // the admin screen: the download button is there for a tool that is off, the open button is not
    await admin.nav(`${base}/sysconfig.php?tab=14`);
    const screen = await admin.js(`for (let i = 0; i < 60 && !document.querySelector('.html-tool-download'); i++) await new Promise(r => setTimeout(r, 500)); const rows = [...document.querySelectorAll('#htmlToolsAdminList tr')].filter(r => /\\(bundled/.test(r.textContent)); return rows.map(r => ({ download: !!r.querySelector('.html-tool-download'), open: !!r.querySelector('a[title="Open tool"]'), enabled: r.querySelector('input[type=checkbox]') ? r.querySelector('input[type=checkbox]').checked : null }))`);
    check('B7 the admin list offers Download and not Open for a tool that is off', screen.length === 4 && screen.every(r => r.download && !r.open) || broken, JSON.stringify(screen));
    // enable: visible and running for the other user
    await api(admin, 'PATCH', `html_tools/${qpcr.id}`, { enabled: 1 });
    const seen = ((await api(user, 'GET', 'html_tools')).json || []).find(t => t.id === qpcr.id);
    const running = await fetchAsset(user, qpcr.launch_url);
    check('B8 once the sysadmin enables it the other user sees it and it runs inline', !!seen && running.status === 200 && /^inline/.test(running.disposition || '') && /text\/html/.test(running.type || ''), JSON.stringify({ seen: !!seen, status: running.status, disposition: running.disposition }));
    await api(admin, 'PATCH', `html_tools/${qpcr.id}`, { enabled: 0 });
    const gone = ((await api(user, 'GET', 'html_tools')).json || []).find(t => t.id === qpcr.id);
    check('B9 after the sysadmin disables it the other user loses it again', !gone && (await fetchAsset(user, qpcr.launch_url)).status === 404, 'still visible');
    // the tools carry the bridge: with the tool enabled, its buttons offer results and the user's Insert at cursor puts them into the text
    const lenti = bundled.find(t => /Lentivirus/.test(t.name)); const tfx = bundled.find(t => /Transfection/.test(t.name));
    const scratch = await api(admin, 'POST', 'experiments', { title: 'bundled tools check' });
    const expId = Number((scratch.loc || '').split('/').pop());
    const content = () => admin.js('return tinymce.activeEditor.getContent()');
    const accept = () => admin.js(`for (let i = 0; i < 120; i++) { const b = document.querySelector('#htmlToolInsertBar [data-action="insert"]:not([disabled])'); if (b) { b.click(); return true; } await new Promise(r => setTimeout(r, 250)); } return false;`);
    const openIn = async tool => {
      await admin.nav(`${base}/experiments.php?mode=edit&id=${expId}`);
      for (let i = 0; i < 120 && !(await admin.js('return !!(window.tinymce && tinymce.activeEditor && tinymce.activeEditor.initialized)')); i++) await sleep(500);
      await admin.js(`dispatchEvent(new CustomEvent('open-html-tool', { detail: { id: ${tool.id} } })); return 1`);
      return attachFrame(admin.port, new RegExp(`/html-tools/${tool.id}/`), 300000);
    };
    try {
      await api(admin, 'PATCH', `html_tools/${lenti.id}`, { enabled: 1 });
      const lf = await openIn(lenti);
      check('B11 the lentivirus tool opens beside the entry', !!lf, 'no frame');
      if (lf) {
        const shown = await lf.eval(`(async () => { for (let i = 0; i < 40; i++) { const b = [...document.querySelectorAll('#elabPick button')].find(x => /Protocol/.test(x.textContent)); if (b && b.style.display !== 'none') return true; await new Promise(r => setTimeout(r, 500)); } return false; })()`);
        check('B12 the Protocol button is shown where the tool has a protocol', shown === true, String(shown));
        await lf.eval(`[...document.querySelectorAll('#elabPick button')].find(x => /Protocol/.test(x.textContent)).click(); 1`);
        const before = await content();
        await sleep(1500);
        check('B13 pressing it does not write into the text by itself', (await content()) === before, 'written');
        await accept();
        await sleep(3000);
        const html = await content();
        const starts = [...html.matchAll(/<ol start="(\d+)"/g)].map(m => Number(m[1]));
        const flat = await admin.js(`const d = tinymce.activeEditor.getBody(); return d.querySelectorAll('ol ol, li ol, ul ol').length === 0 && [...d.querySelectorAll('ol')].every(o => o.parentElement.tagName === 'BODY')`);
        check('B14 the protocol arrives as headings and flat numbered steps that continue 1 to N', /<h2>/.test(html) && /<h3>/.test(html) && starts.length >= 5 && starts[0] === 1 && starts.every((n, i) => i === 0 || n === starts[i - 1] + 1) && flat, JSON.stringify({ starts: starts.slice(0, 12), h2: /<h2>/.test(html), h3: /<h3>/.test(html), flat }));
        // per-well plasmid amounts of the production plate: the tool's defaults, editable per well, reset to default, and what is sent
        const amt = await lf.eval(`(async () => { if (!prodLayout.constructs.length) addProdConstruct(); clickProdWell('A1'); clickProdWell('A2'); for (let i = 0; i < 30 && !document.querySelector('#well-amounts input'); i++) await new Promise(r => setTimeout(r, 500)); return { a1: [...document.querySelectorAll('#well-amounts tr[data-well="A1"] input')].map(i => i.value), wells: [...document.querySelectorAll('#well-amounts tr[data-well]')].map(r => r.dataset.well) }; })()`);
        check('B19 every assigned production well shows the plasmid amounts of the tool (psPAX2 415, VSV-G 210, lentivector 875 ng)', amt && amt.a1.join() === '415,210,875' && amt.wells.includes('A1') && amt.wells.includes('A2'), JSON.stringify(amt));
        const edit = await lf.eval(`(() => { const i = document.querySelector('#well-amounts tr[data-well="A1"] input[data-key="pax2"]'); i.value = '500'; i.dispatchEvent(new Event('input', { bubbles: true })); return { a1: lentiWellAmounts('A1'), a2: lentiWellAmounts('A2') }; })()`);
        check('B20 one well can be changed without touching the others', edit && edit.a1.pax2 === 500 && edit.a1.edited === true && edit.a2.pax2 === 415 && edit.a2.edited === false, JSON.stringify(edit));
        const reset = await lf.eval(`(() => { document.querySelector('#well-amounts tr[data-well="A1"] .well-amount-reset').click(); return lentiWellAmounts('A1'); })()`);
        check('B21 the reset button puts the default back', reset && reset.pax2 === 415 && reset.edited === false, JSON.stringify(reset));
        await lf.eval(`(() => { const i = document.querySelector('#well-amounts tr[data-well="A1"] input[data-key="pax2"]'); i.value = '500'; i.dispatchEvent(new Event('input', { bubbles: true })); [...document.querySelectorAll('#elabPick button')].find(x => /Plates/.test(x.textContent)).click(); return 1; })()`);
        await accept();
        await sleep(3000);
        const stored = await admin.js(`const t = [...tinymce.activeEditor.getBody().querySelectorAll('table.elabftw-spreadsheet[data-spreadsheet-style="well-plate"]')].pop(); if (!t) return null; const d = JSON.parse(decodeURIComponent(escape(atob(t.getAttribute('data-spreadsheet'))))); return { columns: d.plateTable && d.plateTable.columns, a1: d.plateTable && d.plateTable.rows.A1, a2: d.plateTable && d.plateTable.rows.A2 };`);
        check('B22 the plate sent to the text carries the edited amount of A1 and the default of A2', stored && stored.a1 && stored.a1[1] === '500' && stored.a1[2] === '210' && stored.a1[3] === '875' && stored.a2[1] === '415', JSON.stringify(stored));
        await lf.eval(`[...document.querySelectorAll('#elabPick button')].find(x => /Protocol/.test(x.textContent)).click(); 1`);
        await accept();
        await sleep(3000);
        const withAmounts = await content();
        check('B23 the protocol sent to the text has the plasmid amount per well as a table', /Plasmid amount per well/.test(withAmounts) && />500</.test(withAmounts.replace(/&nbsp;/g, ' ')) || /Plasmid amount per well[\s\S]*500/.test(withAmounts), withAmounts.slice(-300));
        lf.close();
      }
      await api(admin, 'PATCH', `html_tools/${lenti.id}`, { enabled: 0 });
      await api(admin, 'PATCH', `html_tools/${tfx.id}`, { enabled: 1 });
      const tf = await openIn(tfx);
      check('B15 the transfection calculator opens beside the entry', !!tf, 'no frame');
      if (tf) {
        await tf.eval(`(async () => { for (let i = 0; i < 60 && typeof state === 'undefined'; i++) await new Promise(r => setTimeout(r, 500)); if (!state.conditions.length) addCondition(); return 1; })()`);
        const added = await tf.eval(`(async () => { const c = state.conditions[0]; state.wells['A1'] = c.id; const before = c.plasmids.length; addPlasmid(c.id); const p = c.plasmids[c.plasmids.length - 1]; p.name = 'extraPlasmid'; p.conc = '100'; p.pct = 25; c.plasmids[0].pct = 75; renderAll(); await new Promise(r => setTimeout(r, 500)); return { before, after: c.plasmids.length, rows: document.querySelectorAll('.plasmid-table tr').length, results: document.body.innerText.includes('extraPlasmid') }; })()`);
        check('B16 a plasmid can be added to a condition and shows in the card and the results', added && added.after === added.before + 1 && added.rows >= added.after + 1 && added.results === true, JSON.stringify(added));
        await tf.eval(`(() => { const c = state.conditions[0]; state.wells['A1'] = c.id; renderAll(); [...document.querySelectorAll('#elabPick button')].find(x => /Plate/.test(x.textContent)).click(); return 1; })()`);
        await accept();
        await sleep(3000);
        // the editor was reloaded for this tool, so the new plate goes in at the cursor, not at the end: find it by its content, not by position
        const plate = await admin.js(`const all = [...tinymce.activeEditor.getBody().querySelectorAll('table.elabftw-spreadsheet[data-spreadsheet-style="well-plate"]')].map(t => JSON.parse(decodeURIComponent(escape(atob(t.getAttribute('data-spreadsheet')))))); const d = all.find(x => JSON.stringify(x.plateTable || {}).includes('extraPlasmid')) || all[0]; if (!d) return null; return { columns: d.plateTable && d.plateTable.columns, a1: d.plateTable && d.plateTable.rows.A1, plates: all.length };`);
        check('B17 the plate sent to the text carries the added plasmid with its amount', plate && plate.a1 && /extraPlasmid/.test(plate.a1.join(' ')) && /25%/.test(plate.a1.join(' ')) && /75%/.test(plate.a1.join(' ')), JSON.stringify(plate));
        const removed = await tf.eval(`(() => { const c = state.conditions[0]; const n = c.plasmids.length; removePlasmid(c.id, n - 1); return { n, now: c.plasmids.length }; })()`);
        check('B18 a plasmid can be removed again', removed && removed.now === removed.n - 1, JSON.stringify(removed));
        tf.close();
      }
      // the Lab Calculator: off by default, byte-identical download while off, then it opens (served with the tool CSP, nothing external) and a sample dilution gives the expected number
      const calcTool = bundled.find(t => /Lab Calculator/.test(t.name));
      const calcOff = ((await api(admin, 'GET', `html_tools/${calcTool.id}`)).json || {}).enabled;
      const calcFile = await fetchAsset(admin, calcTool.launch_url);
      check('B24 the Lab Calculator is off by default and its download is an attachment, byte for byte the bundled file', calcOff === 0 && calcFile.status === 200 && /^attachment/.test(calcFile.disposition || '') && calcFile.text === read('src/html-tools-bundled/lab-calculator.html'), JSON.stringify({ calcOff, status: calcFile.status, disposition: calcFile.disposition, same: calcFile.text === read('src/html-tools-bundled/lab-calculator.html') }));
      await api(admin, 'PATCH', `html_tools/${calcTool.id}`, { enabled: 1 });
      const calcRun = await fetchAsset(admin, calcTool.launch_url);
      const calcCsp = await admin.js(`const r = await fetch(${JSON.stringify(calcTool.launch_url)}, { credentials: 'same-origin' }); return r.headers.get('Content-Security-Policy') || ''`);
      check('B25 enabled, the Lab Calculator is served inline with the tool CSP (connect-src none, sandbox) and no external reference', calcRun.status === 200 && /^inline/.test(calcRun.disposition || '') && /connect-src 'none'/.test(calcCsp) && /sandbox/.test(calcCsp) && !/googleapis|gstatic|Syphy/.test(calcRun.text), JSON.stringify({ status: calcRun.status, disposition: calcRun.disposition, csp: calcCsp.slice(0, 120) }));
      const cf = await openIn(calcTool);
      check('B26 the Lab Calculator opens beside the entry', !!cf, 'no frame');
      if (cf) {
        const sample = await cf.eval(`(async () => {
          for (let i = 0; i < 60 && !document.getElementById('dil-calc-btn'); i++) await new Promise(r => setTimeout(r, 500));
          document.querySelector('.tab-btn[data-tab="dilution"]').click();
          const set = (id, v) => { const e = document.getElementById(id); e.value = v; e.dispatchEvent(new Event('input', { bubbles: true })); };
          set('dil-c1', '1000'); set('dil-c2', '10'); set('dil-v2', '100');
          document.getElementById('dil-calc-btn').click();
          await new Promise(r => setTimeout(r, 500));
          return { text: document.getElementById('dil-result-val').textContent.trim(), footer: document.querySelector('footer').textContent, external: document.querySelectorAll('link[href^="http"], script[src^="http"]').length, pick: !!document.getElementById('elabPick') };
        })()`);
        check('B27 a sample dilution (1000 µM to 10 µM in 100 µL) says to take 1 µL; no lab name, nothing external, the pick button is there', sample && parseFloat(sample.text) === 1 && /µL/.test(sample.text) && !/Syphy|ETH/.test(sample.footer) && sample.external === 0 && sample.pick === true, JSON.stringify(sample));
        // a result picked with the bridge's own Pick button arrives as an offer, and the text only changes when the user presses Insert at cursor
        const beforeCalc = await content();
        await cf.eval(`[...document.querySelectorAll('#elabPick button')].find(x => /Pick/.test(x.textContent)).click(); document.getElementById('dil-result').dispatchEvent(new MouseEvent('click', { bubbles: true })); 1`);
        await sleep(1500);
        check('B28 a picked result does not write into the text by itself', (await content()) === beforeCalc, 'written');
        await accept();
        await sleep(2500);
        check('B29 after Insert at cursor the text holds the picked result', (await content()) !== beforeCalc, 'nothing inserted');
        cf.close();
      }
    } finally {
      await api(admin, 'PATCH', `html_tools/${lenti.id}`, { enabled: 0 });
      await api(admin, 'PATCH', `html_tools/${tfx.id}`, { enabled: 0 });
      for (const t of bundled.filter(x => /Lab Calculator/.test(x.name))) await api(admin, 'PATCH', `html_tools/${t.id}`, { enabled: 0 });
      await admin.js(`window.onbeforeunload = null; return 1`);
      if (expId > 0) await api(admin, 'DELETE', `experiments/${expId}`);
    }
    // the panel and the editor menu of the sysadmin do not list a tool that is off either
    await admin.nav(`${base}/experiments.php?mode=edit&id=1`);
    const panel = await admin.js(`document.getElementById('htmlToolsPanelOpener').click(); for (let i = 0; i < 60 && !document.querySelector('.html-tool-card'); i++) await new Promise(r => setTimeout(r, 500)); return [...document.querySelectorAll('.html-tool-card-title')].map(x => x.textContent.trim())`);
    check('B10 even the sysadmin\'s tools panel lists only enabled tools', panel.every(n => !/\(bundled/.test(n)) || broken, JSON.stringify(panel));
  } finally {
    // leave every bundled tool off
    for (const id of ids) { try { await api(admin, 'PATCH', `html_tools/${id}`, { enabled: 0 }); } catch { /* best effort */ } }
    await user.close();
    await admin.close();
  }
}

(async () => {
  if (!args.includes('--static')) {
    try { await browserPart(); } catch (error) { check('B0 the browser part ran', false, String(error.message || error).slice(0, 400)); }
  }
  const failed = results.filter(r => !r.ok);
  results.forEach(r => console.log(`${r.ok ? 'PASS' : 'FAIL'} ${r.name}${r.detail ? ' :: ' + r.detail : ''}`));
  if (broken) {
    console.log(failed.length > 0 ? `self-test OK: the check caught the tool that was on (${failed.length} problem(s))` : 'self-test FAILED: the check did not notice a bundled tool that is on');
    process.exit(failed.length > 0 ? 0 : 1);
  }
  console.log(failed.length === 0 ? 'ALL OK' : `${failed.length} problem(s)`);
  process.exit(failed.length === 0 ? 0 : 1);
})();
