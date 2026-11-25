/**
 * Check of the two-way HTML tool bridge (a tool reads the entry and saves a result back).
 *
 *   node tests/manual/html-tool-bridge-check.js [base-url] [--static] [--broken]
 *     base-url  default http://localhost:8973 (inventory: http://inventory.localhost:8975)
 *     --static  only the source checks (no app needed)
 *     --broken  self-test: puts a deliberately broken bridge in the page (one that answers any sender and every request with "ok") and
 *               exits 0 only if the check then FAILS, which shows the check can tell a broken bridge from a good one
 *
 * Needs the app running with the build you want to test and its dev proxy, headless Google Chrome, and the test account alice.tester@example.test
 * (TEST-ACCOUNTS.md) as a sysadmin (the tools are installed through the registry: UPDATE users SET is_sysadmin = 1 WHERE email = ...), and, for
 * the permission part, bob.tester@example.test. It installs two tools through the registry (tests/manual/html-tool-bridge-driver.html, which only
 * relays what the page tells it, and docs/html-tool-bridge/entry-example.html, the example tool) and a scratch experiment, and removes all three.
 *
 * Browser part: with the experiment open the driver tool asks for the context, the entry (title, text, tables, extra fields, tags), the
 * attachments, and saves extra fields and files (every refusal: unknown field, read-only field, bad option, bad number, bad file name, wrong
 * type, too big, locked entry, a user who cannot write, an unattached page); a message from the page itself or from another frame gets no answer;
 * the edit page hands over the text of the editor with unsaved changes; the example tool is clicked through and its result is in the entry;
 * the toolbar button and the side-rail icon list the tools, and exist only on the edit page of an entry (not on the view page, lists or dashboard). Exit code 1 on any problem.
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

const bridge = read('src/ts/html-tool-entry-bridge.ts');
const pageBridge = read('src/ts/html-tool-bridge.ts');
check('S1 the bridge answers get-context, get-entry, list-attachments, read-attachment and save-result', ['get-context', 'get-entry', 'list-attachments', 'read-attachment', 'save-result'].every(type => bridge.includes(`'${type}'`)), 'missing');
check('S2 only the tool frame is listened to', /event\.source !== frameWindow/.test(pageBridge), 'the source check is gone');
check('S3 a locked entry is refused', /Number\(entry\.locked\) === 1\) throw new BridgeError\('locked'/.test(bridge), 'missing');
check('S4 file names and types are limited', /WRITE_EXTENSIONS/.test(bridge) && /PNG_MAGIC/.test(bridge) && /FILE_NAME/.test(bridge), 'missing');
check('S5 extra fields are checked before any is written', /checked in full before anything is written/.test(bridge), 'missing');
check('S6 a new version replaces through the same call as the sequence viewer', /action', 'replace'/.test(bridge), 'missing');
check('S7 the feature flag is on', /HTML_TOOLS = true/.test(read('src/Elabftw/FeatureFlags.php')), 'FeatureFlags::HTML_TOOLS is false');
check('S8 the docs describe the messages', ['get-entry', 'save-result', 'read-attachment', 'list-attachments'].every(type => read('docs/html-tool-bridge/README.md').includes(type) && read('docs/html-tool-bridge/HTML-TOOL-RULES.md').includes(type)), 'missing');
check('S9 What\'s new entry exists', /"html-tools-two-way-bridge"/.test(read('src/whats-new.json')), 'missing');

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

async function browserPart() {
  const chrome = await startChrome(1500, 1000);
  const bob = await startChrome(1300, 900);
  let expId = 0;
  let bobExp = 0;
  const toolIds = [];
  const api = (c, method, url, body) => c.js(`const r = await fetch('/api/v2/${url}', { method: '${method}', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest', 'X-CSRF-Token': document.querySelector('meta[name=csrf-token]').content }, body: ${body ? JSON.stringify(JSON.stringify(body)) : 'undefined'} }); const t = await r.text(); let j = null; try { j = JSON.parse(t); } catch (e) { /* no body */ } return { status: r.status, loc: r.headers.get('Location'), json: j };`);
  const install = async (file, name) => {
    const text = read(file);
    const r = await chrome.js(`const f = new FormData(); f.append('file', new File([${JSON.stringify(text)}], ${JSON.stringify(path.basename(file))}, { type: 'text/html' })); f.append('name', ${JSON.stringify(name)});
      const r = await fetch('/api/v2/html_tools', { method: 'POST', credentials: 'same-origin', headers: { 'X-CSRF-Token': document.querySelector('meta[name=csrf-token]').content, 'X-Requested-With': 'XMLHttpRequest' }, body: f }); return { status: r.status, loc: r.headers.get('Location') };`);
    const id = Number((r.loc || '').split('/').pop());
    if (id > 0) toolIds.push(id);
    return { id, status: r.status };
  };
  // one request through the driver tool; null when nothing came back
  const ask = (c, type, payload) => c.js(`const frame = document.getElementById('htmlToolIframe'); const id = 'q' + Math.random().toString(36).slice(2);
    return await new Promise(resolve => { const on = e => { if (e.source === frame.contentWindow && e.data && e.data.driven === 1 && e.data.id === id) { removeEventListener('message', on); resolve(e.data.reply); } };
      addEventListener('message', on); frame.contentWindow.postMessage({ drive: 1, id, type: ${JSON.stringify(type)}, payload: ${JSON.stringify(payload || {})} }, '*'); setTimeout(() => { removeEventListener('message', on); resolve('timeout'); }, 40000); });`);
  const openTool = async (c, id) => {
    await c.js(`window.__ready = false; addEventListener('message', e => { if (e.data && e.data.driven === 1 && e.data.id === 'ready') window.__ready = true; }); dispatchEvent(new CustomEvent('open-html-tool', { detail: { id: ${id} } })); return 1`);
    for (let i = 0; i < 240 && !(await c.js('return window.__ready')); i++) await sleep(250);
    return c.js('return window.__ready');
  };
  const ok = (reply, extra = () => true) => !!reply && reply !== 'timeout' && reply.ok === true && extra(reply.data);
  const refused = (reply, code) => !!reply && reply !== 'timeout' && reply.ok === false && reply.error && reply.error.code === code;
  try {
    await chrome.login(base, 'alice.tester@example.test', 'Zz-Test-Pass-4821!');
    await chrome.nav(`${base}/experiments.php`);
    await setHtmlToolsSwitch(chrome, true);   // the feature is off until a sysadmin turns it on
    await cleanHtmlToolTestData(chrome);   // tools left by an interrupted run
    await chrome.nav(`${base}/experiments.php`);
    const driver = await install('tests/manual/html-tool-bridge-driver.html', 'Bridge check driver');
    check('B1 the driver tool was installed through the registry (needs a sysadmin account)', driver.id > 0, `status ${driver.status}`);
    if (!(driver.id > 0)) return;
    const example = await install('docs/html-tool-bridge/entry-example.html', 'Entry reader (check)');
    check('B2 the example tool was installed through the registry', example.id > 0, `status ${example.status}`);

    // a scratch experiment with text, two tables, extra fields and a tag
    const metadata = { extra_fields: {
      'Reader result': { type: 'text', value: '' },
      Count: { type: 'number', value: '1' },
      Kind: { type: 'select', value: 'A', options: ['A', 'B'] },
      Frozen: { type: 'text', value: 'keep', readonly: true },
      Done: { type: 'checkbox', value: 'off' },
    } };
    const made = await api(chrome, 'POST', 'experiments', { title: 'bridge check', metadata: JSON.stringify(metadata), tags: ['bridge-check'] });
    expId = Number((made.loc || '').split('/').pop());
    check('B3 a scratch experiment was created', expId > 0, JSON.stringify(made));
    if (!(expId > 0)) return;
    const body = '<p>First paragraph of the check.</p><p>Second paragraph.</p><table><tbody><tr><td>Gene</td><td>Volume</td></tr><tr><td>GAPDH</td><td>12.5</td></tr></tbody></table>'
      + '<table class="elabftw-spreadsheet" data-spreadsheet-style="standard"><caption>Plate map</caption><thead><tr><th class="spreadsheet-coordinate"></th><th class="spreadsheet-coordinate">A</th><th class="spreadsheet-coordinate">B</th></tr></thead><tbody><tr><th class="spreadsheet-coordinate">1</th><td>4</td><td>5</td></tr></tbody></table>';
    await api(chrome, 'PATCH', `experiments/${expId}`, { body });
    // let others read it (the permission part)
    await api(chrome, 'PATCH', `experiments/${expId}`, { canread_base: 30 });

    await chrome.nav(`${base}/experiments.php?mode=edit&id=${expId}`);
    check('B4 the tool opens beside the entry', await openTool(chrome, driver.id), 'the driver tool did not start');
    if (broken) {
      // the deliberately broken bridge: every request, from anybody, is answered "ok" with an empty result
      await chrome.js(`addEventListener('message', e => { const m = e.data; if (m && m.elabftw === 1 && m.requestId) (e.source || window).postMessage({ elabftw: 1, type: 'result', request: m.type, requestId: m.requestId, ok: true, data: { entry: {}, tables: [], extra_fields: {}, attachments: [] } }, '*'); }, true); return 1`);
    }

    const context = await ask(chrome, 'get-context');
    check('C1 get-context names the entry', ok(context, d => d.entry && d.entry.id === expId && d.entry.type === 'experiments' && d.entry.mode === 'edit' && d.entry.locked === false), JSON.stringify(context));
    const entry = await ask(chrome, 'get-entry');
    check('C2 get-entry gives the title, text and tags', ok(entry, d => d.title === 'bridge check' && /First paragraph of the check\./.test(d.body_text) && /Second paragraph/.test(d.body_text) && d.tags.includes('bridge-check') && d.id === expId), JSON.stringify(entry).slice(0, 400));
    check('C3 get-entry gives both tables as rows, without the spreadsheet\'s row and column labels', ok(entry, d => d.tables.length === 2 && JSON.stringify(d.tables[0].rows) === '[["Gene","Volume"],["GAPDH","12.5"]]' && d.tables[1].kind === 'standard' && d.tables[1].caption === 'Plate map' && JSON.stringify(d.tables[1].rows) === '[["4","5"]]'), JSON.stringify(entry && entry.data && entry.data.tables));
    check('C4 get-entry gives the extra fields with type, options and read-only', ok(entry, d => d.extra_fields.Count.value === '1' && d.extra_fields.Kind.options.join() === 'A,B' && d.extra_fields.Frozen.readonly === true), JSON.stringify(entry && entry.data && entry.data.extra_fields));
    const part = await ask(chrome, 'get-entry', { include: ['tags'] });
    check('C5 include limits what is returned', ok(part, d => Array.isArray(d.tags) && d.body_text === undefined && d.tables === undefined && d.extra_fields === undefined), JSON.stringify(part));
    check('C6 the tool is told it can write here', ok(entry, d => d.canWrite === true && d.mode === 'edit'), JSON.stringify(entry && entry.data));

    const empty = await ask(chrome, 'list-attachments');
    check('D1 list-attachments is empty at first', ok(empty, d => Array.isArray(d.attachments) && d.attachments.length === 0), JSON.stringify(empty));

    const saved = await ask(chrome, 'save-result', { extra_fields: { Count: 42, Kind: 'B', Done: true, 'Reader result': 'hello' } });
    check('E1 save-result writes extra field values', ok(saved, d => d.extra_fields.length === 4), JSON.stringify(saved));
    let fields = (await api(chrome, 'GET', `experiments/${expId}`)).json;
    const stored = JSON.parse(fields.metadata).extra_fields;
    check('E2 the values are in the entry (number, option, checkbox, text; others untouched)', String(stored.Count.value) === '42' && stored.Kind.value === 'B' && stored.Done.value === 'on' && stored['Reader result'].value === 'hello' && stored.Frozen.value === 'keep', JSON.stringify(stored));
    check('E3 an unknown field is refused', refused(await ask(chrome, 'save-result', { extra_fields: { Nope: 'x' } }), 'no-such-field'), 'accepted');
    check('E4 a read-only field is refused', refused(await ask(chrome, 'save-result', { extra_fields: { Frozen: 'x' } }), 'read-only'), 'accepted');
    check('E5 a value that is not an option is refused', refused(await ask(chrome, 'save-result', { extra_fields: { Kind: 'C' } }), 'bad-value'), 'accepted');
    check('E6 text in a number field is refused', refused(await ask(chrome, 'save-result', { extra_fields: { Count: 'abc' } }), 'bad-value'), 'accepted');
    const mixed = await ask(chrome, 'save-result', { extra_fields: { Count: 7, Kind: 'C' } });
    fields = (await api(chrome, 'GET', `experiments/${expId}`)).json;
    check('E7 one bad value keeps the good ones from being saved either', refused(mixed, 'bad-value') && String(JSON.parse(fields.metadata).extra_fields.Count.value) === '42', JSON.stringify(mixed));
    check('E8 save-result with nothing to save is refused', refused(await ask(chrome, 'save-result', {}), 'bad-request'), 'accepted');

    const v1 = await ask(chrome, 'save-result', { attachment: { name: 'result.json', text: '{"v":1}' }, comment: 'first' });
    check('F1 a JSON result is added as a file', ok(v1, d => d.attachment.name === 'result.json' && d.attachment.newVersion === false), JSON.stringify(v1));
    const v2 = await ask(chrome, 'save-result', { attachment: { name: 'result.json', text: '{"v":2}' } });
    check('F2 saving the same name again is the next version', ok(v2, d => d.attachment.newVersion === true && d.attachment.id > (v1.data && v1.data.attachment ? v1.data.attachment.id : 0)), JSON.stringify(v2));
    const listed = await ask(chrome, 'list-attachments');
    check('F3 list-attachments shows the newest version once', ok(listed, d => d.attachments.filter(a => a.name === 'result.json').length === 1 && d.attachments[0].id === (v2.data && v2.data.attachment ? v2.data.attachment.id : -1)), JSON.stringify(listed));
    const readBack = await ask(chrome, 'read-attachment', { name: 'result.json' });
    check('F4 read-attachment gives the newest text', ok(readBack, d => d.text === '{"v":2}' && d.size === 7), JSON.stringify(readBack));
    const png = await ask(chrome, 'save-result', { attachment: { name: 'plot.png', base64: PNG } });
    check('F5 a PNG result is added', ok(png, d => d.attachment.size > 50), JSON.stringify(png));
    const pngRead = await ask(chrome, 'read-attachment', { id: png.data && png.data.attachment ? png.data.attachment.id : 0 });
    check('F6 read-attachment gives a PNG as base64 (by id)', ok(pngRead, d => d.base64 === PNG), JSON.stringify(pngRead).slice(0, 200));
    check('F7 a file that is not a PNG is refused', refused(await ask(chrome, 'save-result', { attachment: { name: 'x.png', base64: 'aGVsbG8=' } }), 'bad-request'), 'accepted');
    check('F8 JSON that does not parse is refused', refused(await ask(chrome, 'save-result', { attachment: { name: 'x.json', text: '{nope' } }), 'bad-request'), 'accepted');
    check('F9 a path or a script name is refused', refused(await ask(chrome, 'save-result', { attachment: { name: '../x.json', text: '{}' } }), 'bad-name') && refused(await ask(chrome, 'save-result', { attachment: { name: 'run.php', text: 'x' } }), 'bad-name') && refused(await ask(chrome, 'save-result', { attachment: { name: 'a.html', text: 'x' } }), 'bad-name'), 'accepted');
    check('F10 a file above the cap is refused with an answer', refused(await ask(chrome, 'save-result', { attachment: { name: 'big.txt', text: 'x'.repeat(8_100_000) } }), 'too-large'), 'no refusal');
    check('F11 a 2 MB text file is accepted', ok(await ask(chrome, 'save-result', { attachment: { name: 'two.txt', text: 'y'.repeat(2_000_000) } })), 'refused');
    check('F12 reading a file that is not there is refused', refused(await ask(chrome, 'read-attachment', { name: 'nothing.json' }), 'not-found'), 'accepted');
    check('F13 an unknown request type gets no answer from the entry bridge (the page ignores it)', [null, 'timeout'].includes(await ask(chrome, 'get-everything')), 'answered');

    // the page itself and another frame are not the tool: no answer
    const forged = await chrome.js(`const got = []; const on = e => { if (e.data && e.data.type === 'result') got.push(e.data); }; addEventListener('message', on);
      postMessage({ elabftw: 1, type: 'get-entry', requestId: 'forged-1' }, '*');
      const other = document.createElement('iframe'); other.srcdoc = '<script>parent.postMessage({ elabftw: 1, type: "save-result", requestId: "forged-2", extra_fields: { Count: 99 } }, "*")<\\/script>'; document.body.appendChild(other);
      await new Promise(r => setTimeout(r, 2500)); removeEventListener('message', on); other.remove(); return got.length;`);
    check('G1 a message from the page itself or from another frame gets no answer', forged === 0, `${forged} answer(s)`);
    fields = (await api(chrome, 'GET', `experiments/${expId}`)).json;
    check('G2 and writes nothing', String(JSON.parse(fields.metadata).extra_fields.Count.value) === '42', 'changed');

    // locked (the entry is locked after the edit page is open: a locked entry has no edit page)
    await chrome.nav(`${base}/experiments.php?mode=edit&id=${expId}`);
    await openTool(chrome, driver.id);
    await api(chrome, 'PATCH', `experiments/${expId}`, { action: 'lock' });
    const lockedEntry = await ask(chrome, 'get-entry', { include: ['tags'] });
    check('H1 a locked entry can be read and reports locked, canWrite false', ok(lockedEntry, d => d.locked === true && d.canWrite === false), JSON.stringify(lockedEntry));
    check('H2 a locked entry refuses a result', refused(await ask(chrome, 'save-result', { extra_fields: { Count: 5 } }), 'locked') && refused(await ask(chrome, 'save-result', { attachment: { name: 'late.json', text: '{}' } }), 'locked'), 'accepted');
    await api(chrome, 'PATCH', `experiments/${expId}`, { action: 'lock' });

    // a user who cannot write any more: Bob opens the edit page of his own entry, then it is handed to Alice
    await bob.login(base, 'bob.tester@example.test', 'Zz-Test-Pass-4821!');
    const bobMade = await api(bob, 'POST', 'experiments', { title: 'bridge check (bob)', metadata: JSON.stringify(metadata), canwrite_base: 10, canread_base: 10 });
    bobExp = Number((bobMade.loc || '').split('/').pop());
    await bob.nav(`${base}/experiments.php?mode=edit&id=${bobExp}`);
    const bobReady = await openTool(bob, driver.id);
    check('I1 a second user can open the tool on the edit page of an entry', bobReady, 'the driver tool did not start for the second user');
    if (bobReady) {
      const own = await ask(bob, 'save-result', { extra_fields: { Count: 3 } });
      check('I2 the second user saves a field into his own entry', ok(own), JSON.stringify(own));
      const me = await chrome.js(`const j = await (await fetch('/api/v2/users/me', { credentials: 'same-origin' })).json(); return { userid: j.userid, team: j.team }`);
      // Bob gives the entry away (it is owner-only, so he may no longer write to it)
      const handed = await api(bob, 'PATCH', `experiments/${bobExp}`, { action: 'updateowner', userid: me.userid, team: me.team });
      check('I2b the entry was handed over', handed.status === 200, String(handed.status));
      const denied = await ask(bob, 'save-result', { extra_fields: { Count: 1 } });
      const deniedFile = await ask(bob, 'save-result', { attachment: { name: 'bob.json', text: '{}' } });
      fields = (await api(chrome, 'GET', `experiments/${bobExp}`)).json;
      check('I3 once the user may not write, the server refuses the fields and the file and nothing is written', !ok(denied) && !ok(deniedFile) && String(JSON.parse(fields.metadata).extra_fields.Count.value) === '3', JSON.stringify([denied, deniedFile]));
    }

    // HTML tools exist only on the edit page of an entry
    for (const [label, url] of [['the view page of an entry', `experiments.php?mode=view&id=${expId}`], ['the experiments list', 'experiments.php'], ['the dashboard', 'dashboard.php']]) {
      await chrome.nav(`${base}/${url}`);
      const present = await chrome.js(`return { icon: !!document.getElementById('htmlToolsPanelOpener'), panel: !!document.getElementById('htmlToolsPanel'), workspace: !!document.getElementById('htmlToolWorkspace') }`);
      check(`J1 no HTML tools icon, panel or workspace on ${label}`, !present.icon && !present.panel && !present.workspace, JSON.stringify(present));
    }
    await chrome.nav(`${base}/experiments.php?mode=view&id=${expId}`);
    check('J2 the editor toolbar button cannot exist on the view page (no editor)', await chrome.js(`return !document.querySelector('.tox-tbtn[aria-label^="HTML tools"]')`), 'present');

    // edit mode: the text of the editor, with changes that are not saved yet
    await chrome.nav(`${base}/experiments.php?mode=edit&id=${expId}`);
    for (let i = 0; i < 80 && !(await chrome.js('return !!(window.tinymce && tinymce.activeEditor && tinymce.activeEditor.initialized)')); i++) await sleep(500);
    if (!(await chrome.js('return !!(window.tinymce && tinymce.activeEditor)'))) throw new Error('the edit page has no editor: ' + await chrome.js('return location.href + " " + document.body.innerText.slice(0, 200)'));
    await chrome.js(`tinymce.activeEditor.setContent('<p>UNSAVED-MARKER text</p>'); return 1`);
    check('K1 the tool opens from the edit page', await openTool(chrome, driver.id), 'did not start');
    const edit = await ask(chrome, 'get-entry', { include: ['body'] });
    check('K2 on the edit page the text is the editor\'s (unsaved changes included)', ok(edit, d => d.body_from_editor === true && /UNSAVED-MARKER/.test(d.body_text) && !/First paragraph/.test(d.body_text)), JSON.stringify(edit).slice(0, 300));
    const editContext = await ask(chrome, 'get-context');
    check('K3 the edit page says mode edit and canWrite', ok(editContext, d => d.entry.mode === 'edit' && d.entry.canWrite === true), JSON.stringify(editContext));

    // toolbar button and side rail
    const toolbar = await chrome.js(`const b = document.querySelector('.tox-tbtn[aria-label^="HTML tools"]'); if (!b) return { button: false }; b.click(); await new Promise(r => setTimeout(r, 1200));
      const items = [...document.querySelectorAll('.tox-collection__item-label')].map(x => x.textContent.trim()); document.body.click(); return { button: true, items };`);
    check('L1 the editor toolbar has an HTML tools button that lists the installed tools', toolbar.button && toolbar.items.includes('Bridge check driver') && toolbar.items.includes('Entry reader (check)'), JSON.stringify(toolbar));
    await chrome.js(`document.getElementById('htmlToolClose')?.click(); return 1`);
    await chrome.nav(`${base}/experiments.php?mode=edit&id=${expId}`);
    const rail = await chrome.js(`const b = document.getElementById('htmlToolsPanelOpener'); if (!b) return { icon: false }; b.click(); for (let i = 0; i < 50 && document.querySelectorAll('.html-tool-card').length < 2; i++) await new Promise(r => setTimeout(r, 500));
      const panel = document.getElementById('htmlToolsPanel'); const names = [...document.querySelectorAll('.html-tool-card-title')].map(x => x.textContent.trim());
      return { icon: true, visible: !!panel && panel.getBoundingClientRect().width > 100, names };`);
    check('L2 the side-rail icon opens the panel with the tool list', rail.icon && rail.visible && rail.names.includes('Entry reader (check)') && rail.names.includes('Bridge check driver'), JSON.stringify(rail));

    // per-user bookmarks and hides (stored on the account; the sysadmin's enabled switch stays global)
    const prefs = async id => ((await api(chrome, 'GET', 'html_tools')).json || []).find(t => t.id === id) || {};
    await api(chrome, 'PATCH', `html_tools/${example.id}`, { bookmarked: 1 });
    await chrome.nav(`${base}/experiments.php?mode=edit&id=${expId}`);
    const listing = `for (let i = 0; i < 50 && document.querySelectorAll('.html-tool-card').length < 2; i++) await new Promise(r => setTimeout(r, 500));
      return { groups: [...document.querySelectorAll('.html-tool-group-title')].map(x => x.textContent.trim()), titles: [...document.querySelectorAll('.html-tool-card-title')].map(x => x.textContent.trim()) };`;
    const lister = await chrome.js(`document.getElementById('htmlToolsPanelOpener').click(); ${listing}`);
    check('N1 a bookmarked tool is listed first, under a Bookmarked group', lister.groups[0] === 'Bookmarked' && lister.titles[0] === 'Entry reader (check)', JSON.stringify(lister));
    const menu = async () => chrome.js(`const b = document.querySelector('.tox-tbtn[aria-label^="HTML tools"]'); if (document.querySelector('.tox-collection__item-label')) { b.click(); await new Promise(r => setTimeout(r, 800)); } b.click(); for (let i = 0; i < 40 && !document.querySelector('.tox-collection__item-label'); i++) await new Promise(r => setTimeout(r, 500));
      const items = [...document.querySelectorAll('.tox-collection__item-label')].map(x => x.textContent.trim()); document.body.click(); return items;`);
    for (let i = 0; i < 40 && !(await chrome.js('return !!document.querySelector(".tox-tbtn[aria-label^=\'HTML tools\']")')); i++) await sleep(500);
    const menuA = await menu();
    check('N2 the editor menu lists the bookmarked tool first, marked with a star, and offers Manage', menuA[0] === '★ Entry reader (check)' && menuA.some(x => /^Manage tools/.test(x)), JSON.stringify(menuA));
    // star and hide through the buttons of the panel
    await chrome.js(`const card = [...document.querySelectorAll('.html-tool-card')].find(c => /Bridge check driver/.test(c.textContent)); card.querySelector('.html-tool-bookmark').click(); await new Promise(r => setTimeout(r, 1500)); return 1`);
    check('N3 the star button saves the bookmark on the account', (await prefs(driver.id)).bookmarked === 1, JSON.stringify(await prefs(driver.id)));
    await chrome.js(`const card = [...document.querySelectorAll('.html-tool-card')].find(c => /Bridge check driver/.test(c.textContent)); card.querySelector('.html-tool-hide').click(); await new Promise(r => setTimeout(r, 1500)); return 1`);
    const afterHide = await chrome.js(`return [...document.querySelectorAll('.html-tool-card-title')].map(x => x.textContent.trim())`);
    check('N4 a hidden tool leaves the panel list and is saved as hidden', !afterHide.includes('Bridge check driver') && (await prefs(driver.id)).hidden === 1, JSON.stringify(afterHide));
    const menuB = await menu();
    check('N5 a hidden tool leaves the editor menu', !menuB.some(x => /Bridge check driver/.test(x)) && menuB.some(x => /Entry reader/.test(x)), JSON.stringify(menuB));
    const bobView = ((await api(bob, 'GET', 'html_tools')).json || []).find(t => t.id === driver.id) || {};
    check('N6 the choices are the user\'s own (another user sees neither)', bobView.bookmarked === 0 && bobView.hidden === 0, JSON.stringify(bobView));
    await chrome.js(`document.getElementById('htmlToolsShowHidden').click(); await new Promise(r => setTimeout(r, 500)); return 1`);
    const manage = await chrome.js(`return { groups: [...document.querySelectorAll('.html-tool-group-title')].map(x => x.textContent.trim()), titles: [...document.querySelectorAll('.html-tool-card-hidden .html-tool-card-title')].map(x => x.textContent.trim()) }`);
    check('N7 Manage shows the hidden tools in a Hidden group', manage.groups.includes('Hidden') && manage.titles.includes('Bridge check driver'), JSON.stringify(manage));
    await chrome.js(`document.querySelector('.html-tool-card-hidden .html-tool-hide').click(); await new Promise(r => setTimeout(r, 1500)); return 1`);
    check('N8 a hidden tool can be shown again', (await prefs(driver.id)).hidden === 0, JSON.stringify(await prefs(driver.id)));
    // the sysadmin's switch is global and a user can never reach a disabled tool
    await api(chrome, 'PATCH', `html_tools/${example.id}`, { enabled: 0 });
    const bobList = ((await api(bob, 'GET', 'html_tools')).json || []).map(t => t.id);
    const bobTry = await api(bob, 'PATCH', `html_tools/${example.id}`, { hidden: 0, bookmarked: 1 });
    const bobAdmin = await api(bob, 'PATCH', `html_tools/${driver.id}`, { name: 'renamed by bob' });
    check('N9 a disabled tool is not listed to other users and their star or hide of it is refused', !bobList.includes(example.id) && bobTry.status >= 400, JSON.stringify([bobList.includes(example.id), bobTry.status]));
    check('N10 only a sysadmin can rename or switch tools (a user\'s PATCH with other keys is refused)', bobAdmin.status >= 400 && (await prefs(driver.id)).name === 'Bridge check driver', String(bobAdmin.status));
    await api(chrome, 'PATCH', `html_tools/${example.id}`, { enabled: 1 });
    await api(chrome, 'PATCH', `html_tools/${example.id}`, { bookmarked: 0 });

    // readable in every theme: the text of the new panel parts against the background it really sits on, at least 4.5 : 1
    await api(chrome, 'PATCH', `html_tools/${driver.id}`, { hidden: 1 });
    await api(chrome, 'PATCH', `html_tools/${example.id}`, { bookmarked: 1 });
    await chrome.nav(`${base}/experiments.php?mode=edit&id=${expId}`);
    await chrome.js(`document.getElementById('htmlToolsPanelOpener').click(); for (let i = 0; i < 50 && !document.getElementById('htmlToolsShowHidden'); i++) await new Promise(r => setTimeout(r, 500)); document.getElementById('htmlToolsShowHidden')?.click(); await new Promise(r => setTimeout(r, 500)); return 1`);
    const contrast = await chrome.js(`
      const canvas = document.createElement('canvas'); canvas.width = canvas.height = 1; const g = canvas.getContext('2d', { willReadFrequently: true });
      const rgba = css => { g.clearRect(0, 0, 1, 1); g.fillStyle = '#000'; g.fillStyle = css; g.fillRect(0, 0, 1, 1); const d = g.getImageData(0, 0, 1, 1).data; g.clearRect(0, 0, 1, 1); g.fillRect(0, 0, 1, 1); const a = g.getImageData(0, 0, 1, 1).data[3] / 255; return [d[0], d[1], d[2], a]; };
      // colours are drawn on a transparent canvas, so alpha is read back from the pixel itself
      const parse = css => { g.clearRect(0, 0, 1, 1); g.fillStyle = css; g.fillRect(0, 0, 1, 1); const d = g.getImageData(0, 0, 1, 1).data; return [d[0], d[1], d[2], d[3] / 255]; };
      const over = (top, bottom) => { const a = top[3] + bottom[3] * (1 - top[3]); return a === 0 ? [255, 255, 255, 1] : [0, 1, 2].map(i => (top[i] * top[3] + bottom[i] * bottom[3] * (1 - top[3])) / a).concat([a]); };
      const lum = c => { const f = v => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }; return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]); };
      const background = el => { const chain = []; for (let n = el; n; n = n.parentElement) chain.push(parse(getComputedStyle(n).backgroundColor)); let c = [255, 255, 255, 1]; for (const layer of chain.reverse()) c = over(layer, c); return c; };
      const selectors = ['#htmlToolsPanel h3', '#htmlToolsPanel .color-medium', '#htmlToolsStatus', '.html-tool-group-title', '.html-tool-manage', '#htmlToolsShowHidden', '.html-tool-card-title', '.html-tool-card-hidden .html-tool-card-title', '.html-tool-card-description', '.html-tool-version', '.html-tool-card-actions .btn-primary', '.html-tool-card-actions .html-tool-bookmark', '.html-tool-card-actions .html-tool-hide'];
      const out = {};
      for (const theme of ['light', 'dark', 'midnight']) {
        document.documentElement.classList.remove('dark-mode', 'midnight'); if (theme !== 'light') document.documentElement.classList.add(theme === 'dark' ? 'dark-mode' : 'midnight');
        await new Promise(r => setTimeout(r, 500));
        out[theme] = [];
        for (const selector of selectors) for (const el of document.querySelectorAll(selector)) {
          const rect = el.getBoundingClientRect(); if (rect.width === 0 || rect.height === 0) continue;
          const bg = background(el); const fg = over(parse(getComputedStyle(el).color), bg);
          const a = lum(fg) + 0.05, b = lum(bg) + 0.05; const ratio = Math.max(a, b) / Math.min(a, b);
          // the icon of a button has no text of its own: the button's colour is what counts
          out[theme].push({ selector, text: (el.textContent || '').trim().slice(0, 24), ratio: Math.round(ratio * 100) / 100 });
        }
      }
      document.documentElement.classList.remove('dark-mode', 'midnight');
      return out;`);
    for (const [theme, rows] of Object.entries(contrast)) {
      const low = rows.filter(r => r.ratio < 4.5);
      check(`O1 ${theme}: the HTML tools panel text has a contrast of at least 4.5 : 1 (${rows.length} parts measured)`, rows.length >= 10 && low.length === 0, JSON.stringify(low.length ? low : `only ${rows.length} parts measured`));
    }
    check('O2 the Manage link and the Hidden group were measured', ['light', 'dark', 'midnight'].every(t => contrast[t].some(r => r.selector === '.html-tool-manage') && contrast[t].some(r => r.selector === '.html-tool-card-hidden .html-tool-card-title')), 'missing');
    await api(chrome, 'PATCH', `html_tools/${driver.id}`, { hidden: 0 });
    await api(chrome, 'PATCH', `html_tools/${example.id}`, { bookmarked: 0 });

    // the example tool, clicked through inside its frame (an isolated world sees the sandboxed document)
    // a fresh page and a fresh list (the list of the page above was loaded before the star, hide and contrast steps changed it)
    await chrome.nav(`${base}/experiments.php?mode=edit&id=${expId}`);
    await chrome.js(`document.getElementById('htmlToolsPanelOpener').click(); for (let i = 0; i < 120 && ![...document.querySelectorAll('.html-tool-card-title')].some(x => x.textContent.trim() === 'Entry reader (check)'); i++) await new Promise(r => setTimeout(r, 500)); return 1`);
    await chrome.js(`document.querySelectorAll('.html-tool-card').forEach(card => { if (card.querySelector('.html-tool-card-title').textContent.trim() === 'Entry reader (check)') card.querySelector('button').click(); }); return 1`);
    await sleep(2500);
    // the sandboxed tool frame is a debugging target of its own (see attachFrame in cdp-lib.js)
    const toolFrame = await attachFrame(chrome.port, new RegExp(`/html-tools/${example.id}/`), 300000);
    const whyNot = toolFrame ? '' : JSON.stringify({ page: await chrome.js(`return { src: document.getElementById('htmlToolIframe')?.getAttribute('src'), cards: [...document.querySelectorAll('.html-tool-card-title')].map(x => x.textContent.trim()), href: location.href }`), targets: (await (await fetch(`http://127.0.0.1:${chrome.port}/json/list`)).json()).map(t => `${t.type} ${t.url.slice(0, 60)}`) });
    check('M1 the example tool is open in its frame', !!toolFrame, `no tool frame ${whyNot}`);
    if (toolFrame) {
      const inTool = expression => toolFrame.eval(expression);
      await inTool(`document.getElementById('read').click(); 1`);
      await sleep(2500);
      const afterRead = await inTool(`({ status: document.getElementById('status').textContent, saveDisabled: document.getElementById('save').disabled, out: document.getElementById('out').textContent.slice(0, 400) })`);
      check('M2 the example tool reads the entry', /Read \d+ words and 2 table/.test(afterRead.status) && afterRead.saveDisabled === false && /bridge check/.test(afterRead.out), JSON.stringify(afterRead));
      await inTool(`document.getElementById('save').click(); 1`);
      await sleep(3000);
      const afterSave = await inTool(`document.getElementById('status').textContent`);
      check('M3 the example tool saves its result', /^Saved:/.test(afterSave), afterSave);
      const uploads = (await api(chrome, 'GET', `experiments/${expId}/uploads`)).json || [];
      const stored2 = JSON.parse((await api(chrome, 'GET', `experiments/${expId}`)).json.metadata).extra_fields;
      check('M4 the result file and the "Reader result" field are in the entry', uploads.some(u => u.real_name === 'entry-reader-result.json') && /words/.test(stored2['Reader result'].value), JSON.stringify({ uploads: uploads.map(u => u.real_name), field: stored2['Reader result'] }));
    }
  } finally {
    for (const id of toolIds) { try { await api(chrome, 'DELETE', `html_tools/${id}`); } catch { /* scratch only */ } }
    for (const id of [expId, bobExp]) if (id > 0) { try { await api(chrome, 'DELETE', `experiments/${id}`); } catch { /* scratch only */ } }
    await bob.close();
    await chrome.close();
  }
}

(async () => {
  if (!args.includes('--static')) {
    try { await browserPart(); } catch (error) { check('B0 the browser part ran', false, String(error.message || error).slice(0, 400)); }
  }
  const failed = results.filter(r => !r.ok);
  results.forEach(r => console.log(`${r.ok ? 'PASS' : 'FAIL'} ${r.name}${r.detail ? ' :: ' + r.detail : ''}`));
  if (broken) {
    // a setup problem (B...: no login, no sysadmin, app restarting) proves nothing; only failures of the bridge assertions count
    const setup = failed.filter(r => /^B[1-4]\b/.test(r.name));
    const caught = failed.filter(r => !/^B[1-4]\b/.test(r.name));
    if (setup.length > 0) console.log('self-test INCONCLUSIVE: the setup failed, so the broken bridge was not exercised');
    else console.log(caught.length > 0 ? `self-test OK: the check caught the broken bridge (${caught.length} problem(s))` : 'self-test FAILED: the check did not notice a broken bridge');
    process.exit(setup.length === 0 && caught.length > 0 ? 0 : 1);
  }
  console.log(failed.length === 0 ? 'ALL OK' : `${failed.length} problem(s)`);
  process.exit(failed.length === 0 ? 0 : 1);
})();
