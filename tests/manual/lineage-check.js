#!/usr/bin/env node
/**
 * Lineage tab and lineage query of the Database (inventory branch only): needs the inventory stack.
 *
 *   node tests/manual/lineage-check.js http://inventory.localhost:8975 EMAIL PASSWORD [shots-dir]
 *
 * Headless Chrome (tests/manual/cdp-lib.js). Makes LINCHK entries through the API (A backbone and B insert of C, C of D, A of E with no role, a lone
 * F), then checks: roles saved and read back, "derived" for a link without a role, loop / self link / unknown role refused, the descendants list with
 * generations, a deleted parent shown as a removed box (and its link removable), the query (descendants, ancestors, role, module, text, leaves only,
 * depth cap), and the page: the graph boxes with the roles as subtitles, the strip with type / location / notes on a click, Add parent with a role,
 * Remove parent, the list of descendants, the Query strip with its table, Copy as table and Download CSV. Deletes what it made.
 * Prints PASS/FAIL; exit code 1 on any failure. EMAIL/PASSWORD: see tests/manual/TEST-ACCOUNTS.md. The permission masking (an entry the viewer cannot
 * read is counted, not named) is checked on stub data by lineage-query-check.php.
 */
const { startChrome, sleep } = require('./cdp-lib');

const [base0, email, password, shots] = process.argv.slice(2);
if (!base0 || !email || !password) { console.error('usage: lineage-check.js BASEURL EMAIL PASSWORD [shots-dir]'); process.exit(2); }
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
      const r = await fetch(${JSON.stringify(p)}, { method: ${JSON.stringify(method)}, credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest', 'X-CSRF-Token': csrf }, body: ${JSON.stringify(body ? JSON.stringify(body) : null)} });
      let json = null; try { json = await r.json(); } catch (e) {}
      return { status: r.status, loc: r.headers.get('Location'), json };`);
    const modules = (await call('GET', 'lineage-query.php?modules=1')).json;
    if (!modules || !modules.modules.length) { check('a module exists to put the entries in', false, JSON.stringify(modules)); throw new Error('no module'); }
    const moduleA = modules.modules[0].id;
    const moduleB = (modules.modules[1] || modules.modules[0]).id;
    const mk = async (title, category) => {
      const r = await call('POST', 'api/v2/inventory', { category, title, register: 'none' });
      const id = Number(String(r.loc).split('/').pop());
      if (!id) throw new Error('could not make ' + title + ' (' + r.status + ')');
      made.push(id);
      return id;
    };
    const A = await mk('LINCHK backbone A', moduleA);
    const B = await mk('LINCHK insert B', moduleB);
    const Cc = await mk('LINCHK child C', moduleA);
    const D = await mk('LINCHK grandchild D', moduleA);
    const E = await mk('LINCHK legacy E', moduleA);
    const F = await mk('LINCHK lone F', moduleA);
    const link = (child, parent, role) => call('POST', 'lineage.php', { action: 'add', entry: child, parent, role });
    const get = async id => (await call('GET', `lineage.php?entry=${id}`)).json;
    const query = async params => (await call('GET', 'lineage-query.php?' + new URLSearchParams(params))).json;

    check('add parent with role backbone', (await link(Cc, A, 'backbone')).status === 200, '');
    check('add parent with role insert', (await link(Cc, B, 'insert')).status === 200, '');
    check('a link with no role (like every existing one)', (await call('POST', 'lineage.php', { action: 'add', entry: E, parent: A })).status === 200, '');
    check('grandchild D from C with role template', (await link(D, Cc, 'template')).status === 200, '');
    const g = await get(Cc);
    const roleOf = (list, id) => (list.find(n => n.id === id) || {}).role;
    check('roles read back for C', roleOf(g.parents, A) === 'backbone' && roleOf(g.parents, B) === 'insert' && g.daughters.length === 1, JSON.stringify(g.parents.map(p => [p.id, p.role])));
    check('a link without a role is "derived"', roleOf((await get(E)).parents, A) === 'derived', '');
    check('a loop is refused (A from D)', (await link(A, D, 'insert')).status === 422, '');
    check('a self link is refused', (await link(A, A, 'insert')).status === 400, '');
    check('an unknown role is refused', (await link(F, A, 'mother')).status === 400, '');
    check('changing the role of a link (insert -> other)', (await link(Cc, B, 'other')).status === 200 && roleOf((await get(Cc)).parents, B) === 'other', '');
    await link(Cc, B, 'insert');
    const gA = await get(A);
    check('descendants list with generations', JSON.stringify(gA.descendants.map(d => [d.id, d.depth])) === JSON.stringify([[Cc, 1], [E, 1], [D, 2]].sort((x, y) => x[1] - y[1] || x[0] - y[0])), JSON.stringify(gA.descendants));

    // the query
    const ids = r => (r.rows || []).map(x => x.id).sort((x, y) => x - y);
    const sorted = list => list.slice().sort((x, y) => x - y);
    check('query: descendants of A', JSON.stringify(ids(await query({ entry: A, direction: 'descendants' }))) === JSON.stringify(sorted([Cc, E, D])), '');
    check('query: leaves only', JSON.stringify(ids(await query({ entry: A, direction: 'descendants', leaves: '1' }))) === JSON.stringify(sorted([E, D])), '');
    check('query: depth 1', JSON.stringify(ids(await query({ entry: A, direction: 'descendants', depth: '1' }))) === JSON.stringify(sorted([Cc, E])), '');
    check('query: depth is capped at 25', (await query({ entry: A, direction: 'descendants', depth: '999' })).depth === 25, '');
    check('query: ancestors of D', JSON.stringify(ids(await query({ entry: D, direction: 'ancestors' }))) === JSON.stringify(sorted([Cc, A, B])), '');
    check('query: ancestors with role backbone', JSON.stringify(ids(await query({ entry: D, direction: 'ancestors', role: 'backbone' }))) === JSON.stringify([A]), '');
    check('query: text filter', JSON.stringify(ids(await query({ entry: A, direction: 'descendants', text: 'legacy' }))) === JSON.stringify([E]), '');
    if (moduleA !== moduleB) check('query: module filter', JSON.stringify(ids(await query({ entry: Cc, direction: 'ancestors', module: String(moduleB) }))) === JSON.stringify([B]), '');
    const row = (await query({ entry: A, direction: 'descendants' })).rows.find(x => x.id === D);
    check('query: the path from the start with titles', row && row.path.map(p => p.id).join() === [A, Cc, D].join() && row.path[0].title.includes('backbone A'), JSON.stringify(row));
    check('query: an unknown role is refused', (await call('GET', `lineage-query.php?entry=${A}&role=mother`)).status === 400, '');

    // the page
    await c.nav(`${base}/registry.php?mode=view&id=${Cc}`);
    const waitFor = async (expr, ms = 15000) => { for (let t = 0; t < ms; t += 250) { if (await c.js(`return !!(${expr})`).catch(() => false)) return true; await sleep(250); } return false; };
    check('the graph is drawn', await waitFor(`document.querySelectorAll('#lineageRoot .lineage-box').length >= 4`), 'no boxes');
    await c.js(`document.getElementById('lineageRoot').scrollIntoView({ block: 'center' }); return 1`);
    const boxes = await c.js(`return [...document.querySelectorAll('#lineageRoot .lineage-box')].map(b => ({ kind: b.getAttribute('class'), text: [...b.querySelectorAll('text')].map(t => t.textContent).join(' | ') }))`);
    check('parents left with their role as subtitle, the entry in the middle', boxes.some(b => /parent/.test(b.kind) && /backbone A \| Backbone/.test(b.text)) && boxes.some(b => /parent/.test(b.kind) && /insert B \| Insert/.test(b.text)) && boxes.some(b => /current/.test(b.kind)), JSON.stringify(boxes));
    check('the daughter is on the right', boxes.some(b => /daughter/.test(b.kind) && /grandchild D/.test(b.text)), JSON.stringify(boxes));
    const xs = await c.js(`const x = t => [...document.querySelectorAll('#lineageRoot .lineage-box')].find(b => b.textContent.includes(t)).getBoundingClientRect().left; return [x('backbone A'), x('child C'), x('grandchild D')]`);
    check('columns go left to right: parent, entry, daughter', xs[0] < xs[1] && xs[1] < xs[2], JSON.stringify(xs));
    await c.js(`[...document.querySelectorAll('#lineageRoot .lineage-box')].find(b => b.textContent.includes('backbone A')).dispatchEvent(new MouseEvent('click', { bubbles: true })); return 1`);
    check('a click shows type, location and notes in the strip', await waitFor(`/Type/.test(document.querySelector('#lineageRoot .lineage-strip')?.textContent) && /Location/.test(document.querySelector('#lineageRoot .lineage-strip').textContent) && /Notes/.test(document.querySelector('#lineageRoot .lineage-strip').textContent) && /Remove parent/.test(document.querySelector('#lineageRoot .lineage-strip').textContent)`), await c.js(`return document.querySelector('#lineageRoot .lineage-strip')?.textContent`));
    if (shots) await c.shot(`${shots}/lineage-graph.png`);
    // Remove parent through the strip, then add it back with a role through the form
    await c.js(`[...document.querySelectorAll('#lineageRoot .lineage-strip button')].find(b => b.textContent === 'Remove parent').click(); return 1`);
    check('Remove parent takes the box away', await waitFor(`![...document.querySelectorAll('#lineageRoot .lineage-box')].some(b => b.textContent.includes('backbone A'))`), '');
    await c.js(`[...document.querySelectorAll('#lineageRoot .lineage-bar button')].find(b => b.textContent === 'Add parent').click(); return 1`);
    await c.js(`const i = document.querySelector('#lineageRoot .lineage-add-form input'); i.value = 'LINCHK backbone A'; i.dispatchEvent(new Event('input', { bubbles: true })); document.querySelector('#lineageRoot .lineage-add-form select').value = 'backbone'; return 1`);
    check('the search offers A', await waitFor(`[...document.querySelectorAll('#lineageRoot .lineage-results button')].some(b => b.textContent.includes('backbone A'))`), '');
    check('a daughter of C is not offered as a parent (loop)', !(await c.js(`const i = document.querySelector('#lineageRoot .lineage-add-form input'); i.value = 'LINCHK grandchild'; i.dispatchEvent(new Event('input', { bubbles: true })); await new Promise(r => setTimeout(r, 1200)); return [...document.querySelectorAll('#lineageRoot .lineage-results button')].some(b => b.textContent.includes('grandchild D'))`)), '');
    await c.js(`const i = document.querySelector('#lineageRoot .lineage-add-form input'); i.value = 'LINCHK backbone A'; i.dispatchEvent(new Event('input', { bubbles: true })); await new Promise(r => setTimeout(r, 1200)); [...document.querySelectorAll('#lineageRoot .lineage-results button')].find(b => b.textContent.includes('backbone A')).click(); return 1`);
    check('Add parent with a role puts the box back as Backbone', await waitFor(`[...document.querySelectorAll('#lineageRoot .lineage-box.parent')].some(b => /backbone A \\| Backbone/.test([...b.querySelectorAll('text')].map(t => t.textContent).join(' | ')))`), '');
    await c.js(`[...document.querySelectorAll('#lineageRoot .lineage-bar button')].find(b => /descendants as a list/.test(b.textContent)).click(); return 1`);
    check('All descendants as a list', await waitFor(`/grandchild D/.test(document.querySelector('#lineageRoot .lineage-list')?.textContent)`), '');
    // a removed parent is a greyed box, not an error
    await call('DELETE', `api/v2/inventory/${B}`);
    await c.nav(`${base}/registry.php?mode=view&id=${Cc}`);
    check('a deleted parent is a greyed "Removed item" box', await waitFor(`document.querySelector('#lineageRoot .lineage-box.removed')?.textContent.includes('Removed item')`), await c.js(`return document.getElementById('lineageRoot').textContent.slice(0, 200)`));
    check('the link to a removed parent can be removed', (await call('POST', 'lineage.php', { action: 'remove', entry: Cc, parent: B })).status === 200 && !(await get(Cc)).nodes.some(n => n.id === B), '');
    // the query strip
    check('the Query strip is there', await waitFor(`document.querySelector('#lineageQueryRoot select')`), '');
    await c.js(`const q = document.getElementById('lineageQueryRoot'); q.querySelector('select').value = 'ancestors'; q.querySelectorAll('select')[2].value = 'backbone'; [...q.querySelectorAll('button')].find(b => b.textContent === 'Run').click(); return 1`);
    check('Run: ancestors with role backbone gives A', await waitFor(`/backbone A/.test(document.querySelector('#lineageQueryRoot .lineage-table')?.textContent) && /Backbone/.test(document.querySelector('#lineageQueryRoot .lineage-table').textContent)`), await c.js(`return document.getElementById('lineageQueryRoot').textContent.slice(0, 300)`));
    check('Copy as table and Download CSV are offered', await c.js(`return ['Copy as table', 'Download CSV'].every(t => [...document.querySelectorAll('#lineageQueryRoot button')].some(b => b.textContent === t))`), '');
    if (shots) await c.shot(`${shots}/lineage-query.png`);
  } catch (error) {
    check('the check ran to the end', false, error.message);
  } finally {
    try { for (const id of made) await c.js(`const csrf = document.querySelector('meta[name=csrf-token]')?.content || ''; await fetch('api/v2/inventory/${id}', { method: 'DELETE', credentials: 'same-origin', headers: { 'X-Requested-With': 'XMLHttpRequest', 'X-CSRF-Token': csrf } }); return 1`).catch(() => {}); } catch { /* the test data is disposable */ }
    await c.close();
  }
  console.log(failed ? `${failed} FAILED` : 'ALL PASS');
  process.exit(failed ? 1 : 0);
})();
