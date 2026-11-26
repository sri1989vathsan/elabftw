#!/usr/bin/env node
/**
 * Lineage permission masking (inventory branch only, needs the inventory stack and two ordinary accounts):
 *
 *   node tests/manual/lineage-permissions-check.js http://inventory.localhost:8975 OWNER_EMAIL BOB_EMAIL PASSWORD
 *
 * The owner makes four LINPERM entries: a private one (My entries, only the owner reads it) that is the parent of a lab one, which has one more private
 * and one lab daughter. The second user then asks for the lineage and the query of the lab entry: the private entries must show as "Item you cannot read"
 * (counted, never named, nothing leaks in the JSON), their details and lineage are refused, the second user cannot edit the lineage of entries that are
 * not theirs, and the page shows the grey boxes without Add parent. The owner's entries are deleted at the end. Two Chrome windows, one after the other.
 * EMAIL/PASSWORD: see tests/manual/TEST-ACCOUNTS.md.
 */
const { startChrome, sleep } = require('./cdp-lib');

const [base0, owner, other, password] = process.argv.slice(2);
if (!base0 || !owner || !other || !password) { console.error('usage: lineage-permissions-check.js BASEURL OWNER_EMAIL OTHER_EMAIL PASSWORD'); process.exit(2); }
const base = base0.replace(/\/$/, '');
let failed = 0;
const check = (name, ok, detail) => { if (!ok) failed++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : '  -> ' + detail}`); };

(async () => {
  let c = await startChrome(1100, 900);
  const made = [];
  const call = (method, p, body) => c.js(`const csrf = document.querySelector('meta[name=csrf-token]').content;
    const r = await fetch(${JSON.stringify(p)}, { method: ${JSON.stringify(method)}, credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest', 'X-CSRF-Token': csrf }, body: ${JSON.stringify(body ? JSON.stringify(body) : null)} });
    const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch (e) {}
    return { status: r.status, loc: r.headers.get('Location'), json, text };`);
  try {
    await c.login(base, owner, password);
    await c.nav(`${base}/registry.php`);
    const modules = (await call('GET', 'lineage-query.php?modules=1')).json.modules;
    const mk = async (title, register) => {
      const r = await call('POST', 'api/v2/inventory', { category: modules[0].id, title, register });
      const id = Number(String(r.loc).split('/').pop());
      if (!id) throw new Error('could not make ' + title);
      made.push(id);
      return id;
    };
    const secretParent = await mk('LINPERM secret parent', 'none');
    const middle = await mk('LINPERM middle', 'lab');
    const secretDaughter = await mk('LINPERM secret daughter', 'none');
    const openDaughter = await mk('LINPERM open daughter', 'lab');
    for (const [child, parent] of [[middle, secretParent], [secretDaughter, middle], [openDaughter, middle]]) {
      await call('POST', 'lineage.php', { action: 'add', entry: child, parent });
    }
    check('the owner sees all four', (await call('GET', `lineage.php?entry=${middle}`)).json.nodes.length === 4, '');

    await c.close();
    c = await startChrome(1100, 900);
    await c.login(base, other, password);
    await c.nav(`${base}/registry.php`);
    const graph = await call('GET', `lineage.php?entry=${middle}`);
    check('the second user can open the lab entry', graph.status === 200, String(graph.status));
    const states = (graph.json.nodes || []).map(n => n.state).sort().join();
    check('the private parent and daughter are "hidden" nodes, the lab ones readable', states === 'hidden,hidden,ok,ok', states);
    check('no title of a private entry in the graph JSON', !/secret/i.test(graph.text), '');
    const up = await call('GET', `lineage-query.php?entry=${middle}&direction=ancestors`);
    check('query ancestors: nothing named, one counted as unreadable', up.json.rows.length === 0 && up.json.hidden === 1 && !/secret/i.test(up.text), up.text.slice(0, 200));
    const down = await call('GET', `lineage-query.php?entry=${middle}&direction=descendants`);
    check('query descendants: only the open daughter, one counted', down.json.rows.length === 1 && down.json.rows[0].title === 'LINPERM open daughter' && down.json.hidden === 1 && !/secret/i.test(down.text), down.text.slice(0, 200));
    check('the private entry itself is refused (lineage, query, details)', (await call('GET', `lineage.php?entry=${secretParent}`)).status === 403 && (await call('GET', `lineage-query.php?entry=${secretParent}&direction=descendants`)).status === 403 && (await call('GET', `lineage.php?details=${secretParent}`)).status === 403, '');
    check('no edit of the lineage of entries of someone else (add, remove)', (await call('POST', 'lineage.php', { action: 'add', entry: openDaughter, parent: middle })).status === 403 && (await call('POST', 'lineage.php', { action: 'remove', entry: middle, parent: secretParent })).status === 403, '');
    await c.nav(`${base}/registry.php?mode=view&id=${middle}`);
    for (let i = 0; i < 60 && !(await c.js(`return document.querySelectorAll('#lineageRoot .lineage-box').length >= 4`).catch(() => false)); i++) await sleep(250);
    const boxes = await c.js(`return [...document.querySelectorAll('#lineageRoot .lineage-box')].map(b => b.getAttribute('class') + ':' + b.textContent)`);
    check('the page shows two grey "Item you cannot read" boxes', boxes.filter(b => /hidden/.test(b) && /Item you cannot read/.test(b)).length === 2 && !boxes.some(b => /secret/i.test(b)), JSON.stringify(boxes));
    check('no Add parent button for an entry the user cannot edit', !(await c.js(`return [...document.querySelectorAll('#lineageRoot .lineage-bar button')].some(b => b.textContent === 'Add parent')`)), '');
  } catch (error) {
    check('the check ran to the end', false, error.message);
  } finally {
    try {
      await c.close();
      c = await startChrome(1100, 900);
      await c.login(base, owner, password);
      await c.nav(`${base}/registry.php`);
      for (const id of made) await call('DELETE', `api/v2/inventory/${id}`).catch(() => {});
    } catch { /* the test data is disposable */ }
    await c.close();
  }
  console.log(failed ? `${failed} FAILED` : 'ALL PASS');
  process.exit(failed ? 1 : 0);
})();
