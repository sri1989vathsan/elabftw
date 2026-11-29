#!/usr/bin/env node
/**
 * Lineage from a sheet (inventory branch only): lineage-sheet.php and the "Lineage from a sheet" dialog of the Database list.
 *
 *   node tests/manual/lineage-sheet-check.js http://inventory.localhost:8975 EMAIL PASSWORD [shots-dir]
 *
 * Headless Chrome (tests/manual/cdp-lib.js). Makes SHEETCHK entries through the API (parents P1 and P2, children K1 K2 K3, two entries with the same
 * title, one with spaces and capitals), then, through the endpoint:
 *   - preview saves nothing and says "new" for each pair found; apply saves exactly that, with an undo list; the same again says "exists"
 *   - titles match without regard to case and extra spaces; "#<id>" names an entry exactly
 *   - a name that matches nothing is "unresolved / not-found" and says which side; two entries with one title are "unresolved / ambiguous" with
 *     the candidates, and neither is guessed; the module filter narrows a name; a row with no parent or no name is skipped
 *   - the other pairs of the sheet still go through when one cannot be matched; links the sheet does not name stay; a loop and a link to itself are blocked
 *   - undo (lineage-bulk.php) puts back exactly what apply did
 *   - bad input: empty sheet, an unknown role, more than 500 rows, a GET
 *   - the page: the button is on the Database list, a pasted table (tab separated, with a heading) is read, the columns are assigned, Preview shows
 *     the states and the reason of a name that did not match, Apply makes the links, Undo takes them away
 * Deletes what it made. Prints PASS/FAIL; exit code 1 on any failure.
 */
const { startChrome, sleep } = require('./cdp-lib');

const [base0, email, password, shots] = process.argv.slice(2);
if (!base0 || !email || !password) { console.error('usage: lineage-sheet-check.js BASEURL EMAIL PASSWORD [shots-dir]'); process.exit(2); }
const base = base0.replace(/\/$/, '');
let failed = 0;
const check = (name, ok, detail) => { if (!ok) failed++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : '  -> ' + detail}`); };

(async () => {
  const c = await startChrome(1400, 1100);
  const made = [];
  try {
    await c.login(base, email, password);
    await c.nav(`${base}/registry.php`);
    const call = (method, p, body) => c.js(`const csrf = document.querySelector('meta[name=csrf-token]').content;
      const r = await fetch(${JSON.stringify(p)}, { method: ${JSON.stringify(method)}, credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest', 'X-CSRF-Token': csrf }, body: ${JSON.stringify(body === undefined ? null : JSON.stringify(body))} });
      let json = null; try { json = await r.json(); } catch (e) {}
      return { status: r.status, loc: r.headers.get('Location'), json };`);
    const waitFor = async (expr, ms = 8000) => { const t = Date.now(); while (Date.now() - t < ms) { if (await c.js(`return !!(${expr})`)) return true; await sleep(200); } return false; };
    const modules = (await call('GET', 'lineage-query.php?modules=1')).json;
    if (!modules || !modules.modules.length) { check('a module exists to put the entries in', false, JSON.stringify(modules)); throw new Error('no module'); }
    const moduleA = modules.modules[0].id;
    const moduleB = (modules.modules[1] || modules.modules[0]).id;
    const mk = async (title, category = moduleA) => {
      const r = await call('POST', 'api/v2/inventory', { category, title, register: 'both' });
      const id = Number(String(r.loc).split('/').pop());
      if (!id) throw new Error('could not make ' + title + ' (' + r.status + ')');
      made.push(id);
      return id;
    };
    const P1 = await mk('SHEETCHK parent P1');
    const P2 = await mk('SHEETCHK Parent   P2');
    const K1 = await mk('SHEETCHK child K1');
    const K2 = await mk('SHEETCHK child K2');
    const K3 = await mk('SHEETCHK child K3');
    const D1 = await mk('SHEETCHK twin', moduleA);
    const D2 = await mk('SHEETCHK twin', moduleB);
    const sheet = (mode, rows, role, category) => call('POST', 'lineage-sheet.php', { mode, rows, role, category });
    const get = async id => (await call('GET', `lineage.php?entry=${id}`)).json;
    const parentsOf = async id => (await get(id)).parents.map(p => p.id).sort((a, b) => a - b);
    const states = r => (r.json.results || []).map(x => x.state);

    let r = await sheet('preview', [{ child: 'SHEETCHK child K1', parents: ['SHEETCHK parent P1'] }, { child: 'SHEETCHK child K2', parents: ['SHEETCHK parent P1', 'sheetchk parent p2'] }], '');
    check('preview: three pairs found, all "new" (a name matches with another case and extra spaces)', r.status === 200 && JSON.stringify(states(r)) === JSON.stringify(['new', 'new', 'new']), JSON.stringify(r.json));
    check('preview saved nothing', (await parentsOf(K1)).length === 0 && (await parentsOf(K2)).length === 0, '');
    check('the answer has the names of the sheet and the titles found', r.json.results[0].childName === 'SHEETCHK child K1' && r.json.results[2].parentTitle === 'SHEETCHK Parent   P2', JSON.stringify(r.json.results[2]));
    r = await sheet('apply', [{ child: 'SHEETCHK child K1', parents: ['SHEETCHK parent P1'] }, { child: 'SHEETCHK child K2', parents: ['SHEETCHK parent P1', 'sheetchk parent p2'] }], '');
    check('apply: three links made, with an undo list', r.status === 200 && r.json.counts.new === 3 && r.json.undo.length === 3, JSON.stringify(r.json.counts));
    check('K1 has P1, K2 has P1 and P2', JSON.stringify(await parentsOf(K1)) === JSON.stringify([P1]) && JSON.stringify(await parentsOf(K2)) === JSON.stringify([P1, P2]), '');
    const firstUndo = r.json.undo;
    r = await sheet('preview', [{ child: 'SHEETCHK child K1', parents: ['SHEETCHK parent P1'] }], '');
    check('the same again says "exists"', JSON.stringify(states(r)) === JSON.stringify(['exists']), JSON.stringify(r.json));

    // names that do not match
    r = await sheet('preview', [{ child: 'SHEETCHK child K3', parents: ['no such thing', 'SHEETCHK parent P1'] }, { child: 'SHEETCHK twin', parents: ['SHEETCHK parent P1'] }], '');
    check('a name that matches nothing is unresolved / not-found, on the parent side', r.json.results[0].state === 'unresolved' && r.json.results[0].reason === 'not-found' && r.json.results[0].side === 'parent', JSON.stringify(r.json.results[0]));
    check('the other pair of the same row still goes through', r.json.results[1].state === 'new', JSON.stringify(r.json.results[1]));
    check('two entries with one title are unresolved / ambiguous, with the candidates, on the child side', r.json.results[2].state === 'unresolved' && r.json.results[2].reason === 'ambiguous' && r.json.results[2].side === 'child' && r.json.results[2].candidates.length === 2 && r.json.results[2].candidates.some(x => x.startsWith('#' + D1)), JSON.stringify(r.json.results[2]));
    r = await sheet('preview', [{ child: `#${K3}`, parents: ['SHEETCHK twin'] }], '', moduleB);
    check('the module filter narrows a name to one entry', r.json.results[0].state === 'new' && r.json.results[0].parent === D2, JSON.stringify(r.json.results[0]));
    r = await sheet('preview', [{ child: `#${K3}`, parents: [`#${D1}`] }], '');
    check('#id names an entry exactly', r.json.results[0].state === 'new' && r.json.results[0].parent === D1, JSON.stringify(r.json.results[0]));
    r = await sheet('preview', [{ child: 'SHEETCHK child K3', parents: [] }, { child: '', parents: ['SHEETCHK parent P1'] }, { child: 'SHEETCHK child K3', parents: ['SHEETCHK parent P1'] }], '');
    check('a row with no parent and a row with no name are skipped', (r.json.results || []).length === 1 && r.json.results[0].state === 'new', JSON.stringify(r.json));

    // rules of the lineage tab
    r = await sheet('preview', [{ child: 'SHEETCHK parent P1', parents: ['SHEETCHK child K1'] }, { child: 'SHEETCHK child K1', parents: ['SHEETCHK child K1'] }], '');
    check('blocked: a loop (P1 from its own daughter K1)', r.json.results[0].state === 'blocked' && r.json.results[0].reason === 'loop', JSON.stringify(r.json.results[0]));
    check('blocked: an entry from itself', r.json.results[1].state === 'blocked' && r.json.results[1].reason === 'self', JSON.stringify(r.json.results[1]));
    // a role: new links get it, an existing one is not changed unless a role is asked for
    r = await sheet('apply', [{ child: 'SHEETCHK child K3', parents: ['SHEETCHK parent P1'] }], 'backbone');
    const roleOf = async (child, parent) => ((await get(child)).parents.find(p => p.id === parent) || {}).role;
    check('a role given in the dialog is saved on the new link', r.json.counts.new === 1 && await roleOf(K3, P1) === 'backbone', JSON.stringify(r.json.counts));
    r = await sheet('preview', [{ child: 'SHEETCHK child K3', parents: ['SHEETCHK parent P1'] }], '');
    check('with no role asked for, an existing link keeps its role ("exists")', states(r)[0] === 'exists' && await roleOf(K3, P1) === 'backbone', JSON.stringify(r.json));
    r = await call('POST', 'lineage-bulk.php', { mode: 'undo', pairs: [{ op: 'remove', child: K3, parent: P1 }] });
    check('undo removes the link made with a role', r.status === 200 && (await parentsOf(K3)).length === 0, JSON.stringify(r.json));
    r = await call('POST', 'lineage-bulk.php', { mode: 'undo', pairs: firstUndo });
    check('undo of the first apply takes the three links away', r.status === 200 && (await parentsOf(K1)).length === 0 && (await parentsOf(K2)).length === 0, JSON.stringify(r.json));

    // bad input
    check('an empty sheet is refused', (await sheet('preview', [], '')).status === 400, '');
    check('rows with no pair are refused', (await sheet('preview', [{ child: 'x', parents: [] }], '')).status === 400, '');
    check('an unknown role is refused', (await sheet('preview', [{ child: 'a', parents: ['b'] }], 'mother')).status === 400, '');
    check('more than 500 rows is refused', (await sheet('preview', Array.from({ length: 501 }, () => ({ child: 'a', parents: ['b'] })), '')).status === 400, '');
    check('a GET is refused', (await call('GET', 'lineage-sheet.php')).status === 405, '');

    // the page: paste a table, assign columns, preview, apply, undo
    await c.nav(`${base}/registry.php`);
    check('the Lineage from a sheet button is on the Database list', await waitFor(`[...document.querySelectorAll('button')].some(b => /Lineage from a sheet/.test(b.textContent))`, 15000), '');
    await c.js(`[...document.querySelectorAll('button')].find(b => /Lineage from a sheet/.test(b.textContent)).click(); return 1`);
    check('the dialog opens', await waitFor(`/Lineage from a sheet/.test(document.querySelector('.lb-card h4')?.textContent || '')`), '');
    const pasted = 'Entry\tDerived from\tNotes\nSHEETCHK child K1\tSHEETCHK parent P1\tfirst\nSHEETCHK child K2\tSHEETCHK parent P1; SHEETCHK parent P2\t\nSHEETCHK child K3\tnot an entry anywhere\t';
    await c.js(`const t = document.querySelector('.lb-card textarea'); t.value = ${JSON.stringify(pasted)}; t.dispatchEvent(new Event('input', { bubbles: true })); return 1`);
    check('the table is read: heading ticked, columns Entry, Parent and Ignore (the Notes column)', await waitFor(`document.querySelector('.lb-card input[type=checkbox]')?.checked && [...document.querySelectorAll('.lb-card table select')].map(s => s.value).join() === 'entry,parent,ignore'`), '');
    await c.js(`[...document.querySelectorAll('.lb-card button')].find(b => b.textContent === 'Preview').click(); return 1`);
    check('the preview shows three new links and one name that did not match, and saves nothing', await waitFor(`/Nothing is saved yet/.test(document.querySelector('.lb-card').textContent) && document.querySelectorAll('.lb-card .lb-badge').length === 4 && /matches no entry you can read/.test(document.querySelector('.lb-card').textContent)`) && (await parentsOf(K1)).length === 0, '');
    if (shots) await c.shot(`${shots}/lineage-sheet-preview.png`);
    await c.js(`[...document.querySelectorAll('.lb-card button')].find(b => /^Apply 3 changes/.test(b.textContent)).click(); return 1`);
    check('apply makes the three links', await waitFor(`/Done\\./.test(document.querySelector('.lb-card').textContent)`) && JSON.stringify(await parentsOf(K2)) === JSON.stringify([P1, P2]) && JSON.stringify(await parentsOf(K1)) === JSON.stringify([P1]), '');
    await c.js(`[...document.querySelectorAll('.lb-card button')].find(b => b.textContent === 'Undo').click(); return 1`);
    check('Undo takes them away', await waitFor(`/Undone\\./.test(document.querySelector('.lb-card').textContent)`) && (await parentsOf(K1)).length === 0 && (await parentsOf(K2)).length === 0, '');
    await c.js(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); return 1`);
    check('Escape closes the dialog', await waitFor(`!document.querySelector('.lb-overlay')`), '');
  } catch (error) {
    check('the check ran to the end', false, error.message);
  } finally {
    try { for (const id of made) await c.js(`const csrf = document.querySelector('meta[name=csrf-token]')?.content || ''; await fetch('api/v2/inventory/${id}', { method: 'DELETE', credentials: 'same-origin', headers: { 'X-Requested-With': 'XMLHttpRequest', 'X-CSRF-Token': csrf } }); return 1`); } catch { /* */ }
    await c.close();
  }
  console.log(failed ? `${failed} FAILED` : 'ALL PASS');
  process.exit(failed ? 1 : 0);
})();
