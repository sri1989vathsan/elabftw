#!/usr/bin/env node
/**
 * Lineage for a selection of Database entries (inventory branch only): lineage-bulk.php and the "Lineage…" dialog of the With selected bar.
 *
 *   node tests/manual/lineage-bulk-check.js http://inventory.localhost:8975 EMAIL PASSWORD [shots-dir]
 *
 * Headless Chrome (tests/manual/cdp-lib.js). Makes BULKCHK entries through the API (parents A and B, children C1 C2 C3, X and Y, one deleted), then:
 *   - preview saves nothing (no link, no role, no changelog) and says "new" for each pair; apply saves exactly that, with an undo list
 *   - a second preview of the same says "exists"; a role given on an existing link says "role" (from derived) and apply changes only the role
 *   - add-daughter (the other entry gets every selected entry as parent), remove-parent / remove-daughter, "not-linked" for a link that is not there
 *   - links the choice does not name are untouched (C1 keeps B when A is taken away)
 *   - blocked with a reason: itself, a loop (A from its own descendant), a loop made by two links of the same batch, a removed entry
 *   - undo puts back exactly what apply did (links and roles)
 *   - bad input: no ids, an unknown role, more than 200 ids, a GET, no token
 *   - the page: Lineage… appears in the Actions on selected menu of the Database list after ticking rows, the dialog previews and applies, then Undo takes it back
 * Deletes what it made. Prints PASS/FAIL; exit code 1 on any failure.
 */
const { startChrome, sleep } = require('./cdp-lib');

const [base0, email, password, shots] = process.argv.slice(2);
if (!base0 || !email || !password) { console.error('usage: lineage-bulk-check.js BASEURL EMAIL PASSWORD [shots-dir]'); process.exit(2); }
const base = base0.replace(/\/$/, '');
let failed = 0;
const check = (name, ok, detail) => { if (!ok) failed++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : '  -> ' + detail}`); };

(async () => {
  const c = await startChrome(1400, 1100);
  const made = [];
  try {
    await c.login(base, email, password);
    await c.nav(`${base}/registry.php`);
    const call = (method, p, body, token = true) => c.js(`const csrf = document.querySelector('meta[name=csrf-token]').content;
      const r = await fetch(${JSON.stringify(p)}, { method: ${JSON.stringify(method)}, credentials: 'same-origin', headers: Object.assign({ 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' }, ${token} ? { 'X-CSRF-Token': csrf } : {}), body: ${JSON.stringify(body === undefined ? null : JSON.stringify(body))} });
      let json = null; try { json = await r.json(); } catch (e) {}
      return { status: r.status, loc: r.headers.get('Location'), json };`);
    const waitFor = async (expr, ms = 8000) => { const t = Date.now(); while (Date.now() - t < ms) { if (await c.js(`return !!(${expr})`)) return true; await sleep(200); } return false; };
    const modules = (await call('GET', 'lineage-query.php?modules=1')).json;
    if (!modules || !modules.modules.length) { check('a module exists to put the entries in', false, JSON.stringify(modules)); throw new Error('no module'); }
    const moduleId = modules.modules[0].id;
    const mk = async title => {
      const r = await call('POST', 'api/v2/inventory', { category: moduleId, title, register: 'both' });
      const id = Number(String(r.loc).split('/').pop());
      if (!id) throw new Error('could not make ' + title + ' (' + r.status + ')');
      made.push(id);
      return id;
    };
    const A = await mk('BULKCHK parent A');
    const B = await mk('BULKCHK parent B');
    const C1 = await mk('BULKCHK child C1');
    const C2 = await mk('BULKCHK child C2');
    const C3 = await mk('BULKCHK child C3');
    const X = await mk('BULKCHK loop X');
    const Y = await mk('BULKCHK loop Y');
    const G = await mk('BULKCHK gone G');
    const bulk = (mode, action, ids, other, role) => call('POST', 'lineage-bulk.php', { mode, action, ids, other, role });
    const get = async id => (await call('GET', `lineage.php?entry=${id}`)).json;
    const roleOf = (list, id) => (list.find(n => n.id === id) || {}).role;
    const states = r => (r.json.results || []).map(x => x.state);
    const parentsOf = async id => (await get(id)).parents.map(p => p.id).sort((a, b) => a - b);

    // preview saves nothing, apply saves what the preview said
    let r = await bulk('preview', 'add-parent', [C1, C2, C3], A, '');
    check('preview: add A as parent of three says "new" three times', r.status === 200 && JSON.stringify(states(r)) === JSON.stringify(['new', 'new', 'new']) && r.json.counts.new === 3, JSON.stringify(r.json));
    check('preview saved nothing', (await get(A)).descendants.length === 0, JSON.stringify((await get(A)).descendants));
    check('preview gives titles, not only ids', r.json.results[0].childTitle === 'BULKCHK child C1' && r.json.results[0].parentTitle === 'BULKCHK parent A', JSON.stringify(r.json.results[0]));
    r = await bulk('apply', 'add-parent', [C1, C2, C3], A, '');
    check('apply: three links made, with an undo list of three removals', r.status === 200 && r.json.counts.new === 3 && r.json.undo.length === 3 && r.json.undo.every(u => u.op === 'remove'), JSON.stringify(r.json));
    const gA = await get(A);
    check('A now has C1 C2 C3 as daughters', JSON.stringify(gA.descendants.map(d => d.id).sort((a, b) => a - b)) === JSON.stringify([C1, C2, C3]), JSON.stringify(gA.descendants));
    check('a new link without a role is "derived"', roleOf((await get(C1)).parents, A) === 'derived', '');
    r = await bulk('preview', 'add-parent', [C1, C2, C3], A, '');
    check('the same again says "exists"', JSON.stringify(states(r)) === JSON.stringify(['exists', 'exists', 'exists']), JSON.stringify(r.json));

    // a role on an existing link
    r = await bulk('preview', 'add-parent', [C1, C2, C3], A, 'backbone');
    check('a role on existing links says "role" (from derived)', JSON.stringify(states(r)) === JSON.stringify(['role', 'role', 'role']) && r.json.results[0].from === 'derived', JSON.stringify(r.json));
    check('preview left the role as it was', roleOf((await get(C1)).parents, A) === 'derived', '');
    r = await bulk('apply', 'add-parent', [C1, C2, C3], A, 'backbone');
    check('apply changed the role of all three', r.status === 200 && roleOf((await get(C2)).parents, A) === 'backbone' && roleOf((await get(C3)).parents, A) === 'backbone', JSON.stringify(r.json));
    const roleUndo = r.json.undo;
    r = await bulk('undo', undefined, undefined, undefined, undefined);
    check('undo with nothing is refused', r.status === 400, String(r.status));
    r = await call('POST', 'lineage-bulk.php', { mode: 'undo', pairs: roleUndo });
    check('undo puts the roles back to derived', r.status === 200 && roleOf((await get(C1)).parents, A) === 'derived', JSON.stringify(r.json));

    // add-daughter: C1 gets A and B as parents, in one go
    r = await bulk('apply', 'add-daughter', [A, B], C1, 'insert');
    check('add-daughter: C1 gets B as a new parent and A\'s role changes', r.status === 200 && r.json.counts.new === 1 && r.json.counts.role === 1, JSON.stringify(r.json.counts));
    check('C1 has A and B as parents now, B as insert', JSON.stringify(await parentsOf(C1)) === JSON.stringify([A, B]) && roleOf((await get(C1)).parents, B) === 'insert', JSON.stringify((await get(C1)).parents.map(p => [p.id, p.role])));

    // removing: only what is named
    r = await bulk('preview', 'remove-parent', [C1, C2, C3], A, '');
    check('preview remove: three "remove"', JSON.stringify(states(r)) === JSON.stringify(['remove', 'remove', 'remove']), JSON.stringify(r.json));
    check('preview removed nothing', JSON.stringify(await parentsOf(C1)) === JSON.stringify([A, B]), '');
    r = await bulk('apply', 'remove-parent', [C1, C2, C3], A, '');
    check('apply remove: A is no parent of C1 C2 C3 any more', r.status === 200 && (await get(A)).descendants.length === 0, JSON.stringify(r.json.counts));
    check('the link the choice did not name stays (C1 keeps B as insert)', JSON.stringify(await parentsOf(C1)) === JSON.stringify([B]) && roleOf((await get(C1)).parents, B) === 'insert', '');
    const removeUndo = r.json.undo;
    r = await bulk('preview', 'remove-parent', [C2], B, '');
    check('a link that is not there says "not-linked"', JSON.stringify(states(r)) === JSON.stringify(['not-linked']), JSON.stringify(r.json));
    r = await call('POST', 'lineage-bulk.php', { mode: 'undo', pairs: removeUndo });
    check('undo of the removal puts the three links back', r.status === 200 && (await get(A)).descendants.length === 3, JSON.stringify(r.json.counts));
    r = await bulk('apply', 'remove-daughter', [A, B], C1, '');
    check('remove-daughter: A and B stop being parents of C1 (C2 and C3 keep A)', r.status === 200 && r.json.counts.remove === 2 && (await parentsOf(C1)).length === 0 && JSON.stringify(await parentsOf(C2)) === JSON.stringify([A]), JSON.stringify(r.json.counts));

    // blocked
    r = await bulk('preview', 'add-parent', [A], A, '');
    check('blocked: an entry from itself', states(r)[0] === 'blocked' && r.json.results[0].reason === 'self', JSON.stringify(r.json));
    await bulk('apply', 'add-parent', [C1], A, '');
    r = await bulk('preview', 'add-parent', [A], C1, '');
    check('blocked: A from its own daughter C1 is a loop', states(r)[0] === 'blocked' && r.json.results[0].reason === 'loop', JSON.stringify(r.json));
    r = await call('POST', 'lineage-bulk.php', { mode: 'undo', pairs: [{ op: 'add', child: X, parent: Y }, { op: 'add', child: Y, parent: X }] });
    check('blocked: two links of one batch that would make a loop (the second is refused)', r.status === 200 && JSON.stringify(states(r)) === JSON.stringify(['new', 'blocked']) && r.json.results[1].reason === 'loop', JSON.stringify(r.json));
    check('and only the first was saved', JSON.stringify(await parentsOf(X)) === JSON.stringify([Y]) && (await parentsOf(Y)).length === 0, '');
    await call('DELETE', `api/v2/inventory/${G}`);
    r = await bulk('preview', 'add-parent', [C2], G, '');
    check('blocked: a removed entry', states(r)[0] === 'blocked' && r.json.results[0].reason === 'gone', JSON.stringify(r.json));

    // bad input
    check('no ids is refused', (await bulk('preview', 'add-parent', [], A, '')).status === 400, '');
    check('an unknown role is refused', (await bulk('preview', 'add-parent', [C1], A, 'mother')).status === 400, '');
    check('more than 200 ids is refused', (await bulk('preview', 'add-parent', Array.from({ length: 201 }, (_, i) => 100000 + i), A, '')).status === 400, '');
    check('an unknown action is refused', (await bulk('preview', 'adopt', [C1], A, '')).status === 400, '');
    check('a GET is refused', (await call('GET', 'lineage-bulk.php')).status === 405, '');
    r = await call('POST', 'lineage-bulk.php', { mode: 'apply', action: 'add-parent', ids: [C3], other: B }, false);
    check('a POST without the token does nothing (the core answers with no JSON)', r.json === null && !(await parentsOf(C3)).includes(B), JSON.stringify(r));

    // the page: tick C1..C3, Lineage…, preview, apply, undo
    await call('POST', 'lineage-bulk.php', { mode: 'undo', pairs: [C1, C2, C3].map(child => ({ op: 'remove', child, parent: A })) });
    check('a clean start for the page: A has no daughters', (await get(A)).descendants.length === 0, JSON.stringify((await get(A)).descendants));
    await c.nav(`${base}/registry.php?q=BULKCHK`);
    const rowBox = title => `[...document.querySelectorAll('.expandable-select-cell input')].find(b => b.getAttribute('aria-label') === 'Select ${title}')`;
    const titles = ['BULKCHK child C1', 'BULKCHK child C2', 'BULKCHK child C3'];
    const ticked = await waitFor(titles.map(t => `(${rowBox(t)})`).join(' && '), 20000);
    check('the three BULKCHK rows are on the first page of the list', ticked, 'raise the page size or delete old BULKCHK entries');
    if (ticked) {
      check('the Actions on selected menu is hidden before anything is ticked', await c.js(`return ![...document.querySelectorAll('button')].some(b => /^Actions on selected/.test(b.textContent) && !b.closest('[hidden]'))`), '');
      await c.js(`for (const t of ${JSON.stringify(titles)}) { const b = [...document.querySelectorAll('.expandable-select-cell input')].find(x => x.getAttribute('aria-label') === 'Select ' + t); if (!b.checked) b.click(); } return 1`);
      check('Actions on selected shows (3)', await waitFor(`[...document.querySelectorAll('button')].some(b => /^Actions on selected \\(3\\)/.test(b.textContent))`), '');
      await c.js(`[...document.querySelectorAll('button')].find(b => /^Actions on selected/.test(b.textContent)).click(); return 1`);
      check('Lineage… is in the menu', await waitFor(`[...document.querySelectorAll('button')].some(b => b.textContent === 'Lineage…' && !b.hidden)`), '');
      await c.js(`[...document.querySelectorAll('button')].find(b => b.textContent === 'Lineage…').click(); return 1`);
      check('the dialog opens and says how many are selected', await waitFor(`/3 selected entries/.test(document.querySelector('.lb-card')?.textContent || '')`), '');
      await c.js(`const s = document.querySelector('.lb-card input[type=search]'); s.value = 'BULKCHK parent A'; s.dispatchEvent(new Event('input', { bubbles: true })); return 1`);
      check('the search offers parent A', await waitFor(`[...document.querySelectorAll('.lb-results button')].some(b => /BULKCHK parent A/.test(b.textContent))`, 10000), '');
      await c.js(`[...document.querySelectorAll('.lb-results button')].find(b => /BULKCHK parent A/.test(b.textContent)).click(); return 1`);
      await c.js(`[...document.querySelectorAll('.lb-card button')].find(b => b.textContent === 'Preview').click(); return 1`);
      check('the preview lists three new links and saves nothing', await waitFor(`document.querySelectorAll('.lb-card .lb-badge').length === 3 && /Nothing is saved yet/.test(document.querySelector('.lb-card').textContent)`) && (await get(A)).descendants.length === 0, '');
      if (shots) await c.shot(`${shots}/lineage-bulk-preview.png`);
      await c.js(`[...document.querySelectorAll('.lb-card button')].find(b => /^Apply 3 changes/.test(b.textContent)).click(); return 1`);
      check('apply makes the three links', await waitFor(`/Done\\./.test(document.querySelector('.lb-card').textContent)`) && (await get(A)).descendants.length === 3, '');
      await c.js(`[...document.querySelectorAll('.lb-card button')].find(b => b.textContent === 'Undo').click(); return 1`);
      check('Undo takes them away again', await waitFor(`/Undone\\./.test(document.querySelector('.lb-card').textContent)`) && (await get(A)).descendants.length === 0, '');
      await c.js(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); return 1`);
      check('Escape closes the dialog', await waitFor(`!document.querySelector('.lb-overlay')`), '');
    }
  } catch (error) {
    check('the check ran to the end', false, error.message);
  } finally {
    try { for (const id of made) await c.js(`const csrf = document.querySelector('meta[name=csrf-token]')?.content || ''; await fetch('api/v2/inventory/${id}', { method: 'DELETE', credentials: 'same-origin', headers: { 'X-Requested-With': 'XMLHttpRequest', 'X-CSRF-Token': csrf } }); return 1`); } catch { /* */ }
    await c.close();
  }
  console.log(failed ? `${failed} FAILED` : 'ALL PASS');
  process.exit(failed ? 1 : 0);
})();
