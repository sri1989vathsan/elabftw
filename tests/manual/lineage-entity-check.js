#!/usr/bin/env node
/**
 * Lineage of experiments and resources (inventory branch only: needs lineage.php with kind=experiments|items and the table lineage_entity_links, inv_012).
 *
 *   node tests/manual/lineage-entity-check.js http://inventory.localhost:8975 [ALICE-EMAIL ALICE-PASSWORD BOB-EMAIL BOB-PASSWORD] [shots-dir]
 *
 * Headless Chrome (tests/manual/cdp-lib.js), two users (the Alice and Bob accounts of tests/manual/TEST-ACCOUNTS.md; on a stack that has other test
 * accounts pass them). Alice makes LINENT experiments and resources; Bob makes two, one private. Asserts, through the endpoint and on the pages:
 *   - a parent added by hand shows on both ends (parents of the daughter, daughters of the parent), for experiments and for resources, and the strip
 *     gives the category and the start of the text; no role is offered or returned as anything but "derived"
 *   - removal from either end; a link to a deleted entry is shown as removed and can still be removed; an archived entry is still shown
 *   - same kind only: a parent that is not an entry of the kind is refused (ids are looked up in the table of the kind), an unknown kind is refused
 *   - a loop (an entry from its own descendant) and a link to itself are refused
 *   - what Bob cannot read is a "hidden" box without title, in the parents and in the daughters; Alice cannot add a link to Bob's entry she cannot edit,
 *     nor to a locked entry of her own
 *   - a tree of 200 descendants answers fast with the graph capped (40 boxes) and the list capped (100, "truncated")
 *   - the page: the Lineage section is on the view and the edit page of an experiment and of a resource, after the Links; Add parent / Add daughter
 *     through the search; the cross-less "Remove parent" in the strip; the section collapses and stays collapsed after a reload
 * Deletes what it made. Prints PASS/FAIL; exit code 1 on any failure.
 */
const { startChrome, sleep } = require('./cdp-lib');

const [base0, aEmail = 'alice.tester@example.test', aPass = 'Zz-Test-Pass-4821!', bEmail = 'bob.tester@example.test', bPass = 'Zz-Test-Pass-4821!', shots] = process.argv.slice(2);
if (!base0) { console.error('usage: lineage-entity-check.js BASEURL [ALICE-EMAIL ALICE-PASSWORD BOB-EMAIL BOB-PASSWORD] [shots-dir]'); process.exit(2); }
const base = base0.replace(/\/$/, '');
let failed = 0;
const check = (name, ok, detail) => { if (!ok) failed++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : '  -> ' + detail}`); };

const call = (c, method, p, body) => c.js(`const csrf = document.querySelector('meta[name=csrf-token]').content;
  const r = await fetch(${JSON.stringify(p)}, { method: ${JSON.stringify(method)}, credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest', 'X-CSRF-Token': csrf }, body: ${JSON.stringify(body ? JSON.stringify(body) : null)} });
  let json = null; try { json = await r.json(); } catch (e) {}
  return { status: r.status, loc: r.headers.get('Location'), json };`);
const idOf = r => Number(String(r.loc || '').split('/').pop());

(async () => {
  const alice = await startChrome(1400, 1100);
  const bob = await startChrome(1400, 1100);
  const made = []; // [session, api name, id]
  try {
    await alice.login(base, aEmail, aPass);
    await bob.login(base, bEmail, bPass);
    await alice.nav(`${base}/experiments.php`);
    await bob.nav(`${base}/experiments.php`);
    const api = (c, m, p, b) => call(c, m, 'api/v2/' + p, b);
    const mk = async (c, name, title, extra) => {
      const r = await api(c, 'POST', name, Object.assign({ title }, extra || {}));
      const id = idOf(r);
      if (!id) throw new Error('could not make ' + title + ' (' + r.status + ')');
      made.push([c, name, id]);
      return id;
    };
    // an older run that stopped half way
    for (const [name, c] of [['experiments', alice], ['items', alice], ['experiments', bob]]) {
      const list = await api(c, 'GET', `${name}?q=LINENT&limit=300`);
      for (const e of Array.isArray(list.json) ? list.json : []) if (/^LINENT/.test(e.title || '')) await api(c, 'DELETE', `${name}/${e.id}`);
    }
    const lin = (c, kind, child, parent) => call(c, 'POST', `lineage.php?kind=${kind}`, { action: 'add', entry: child, parent });
    const unlink = (c, kind, child, parent) => call(c, 'POST', `lineage.php?kind=${kind}`, { action: 'remove', entry: child, parent });
    const get = async (c, kind, id) => (await call(c, 'GET', `lineage.php?kind=${kind}&entry=${id}`)).json;
    const ids = list => (list || []).map(n => n.id).sort((x, y) => x - y);

    // ---- experiments
    const E1 = await mk(alice, 'experiments', 'LINENT first run', { canread_base: 30 });
    const E2 = await mk(alice, 'experiments', 'LINENT repeat of the first');
    const E3 = await mk(alice, 'experiments', 'LINENT follow-up');
    const E4 = await mk(alice, 'experiments', 'LINENT unrelated');
    await api(alice, 'PATCH', `experiments/${E1}`, { body: '<p>Western blot of the lysates, <b>10 ug</b> per lane.</p>' });
    check('E1 add a parent by hand (E2 repeats E1)', (await lin(alice, 'experiments', E2, E1)).status === 200, '');
    check('E2 add a parent by hand (E3 follows up E2)', (await lin(alice, 'experiments', E3, E2)).status === 200, '');
    let g2 = await get(alice, 'experiments', E2);
    check('E3 both ends: the parent lists the daughter and the daughter the parent', JSON.stringify(ids(g2.parents)) === JSON.stringify([E1]) && JSON.stringify(ids(g2.daughters)) === JSON.stringify([E3]), JSON.stringify(g2.parents.concat(g2.daughters)));
    const g1 = await get(alice, 'experiments', E1);
    check('E4 the root sees its daughter and, in the list, the grand-daughter with its generation', JSON.stringify(ids(g1.daughters)) === JSON.stringify([E2]) && JSON.stringify(g1.descendants.map(d => [d.id, d.depth])) === JSON.stringify([[E2, 1], [E3, 2]]), JSON.stringify(g1.descendants));
    check('E5 a link has no role other than "derived" and a role in the request is ignored', g2.parents[0].role === 'derived' && (await call(alice, 'POST', 'lineage.php?kind=experiments', { action: 'add', entry: E4, parent: E1, role: 'backbone' })).status === 200 && (await get(alice, 'experiments', E4)).parents[0].role === 'derived', '');
    await unlink(alice, 'experiments', E4, E1);
    check('E6 the entry gives its category and the start of its text in the strip', (await call(alice, 'GET', `lineage.php?kind=experiments&details=${E1}`)).json.notes.startsWith('Western blot of the lysates'), JSON.stringify((await call(alice, 'GET', `lineage.php?kind=experiments&details=${E1}`)).json));
    check('E7 a loop is refused (E1 from E3) and so is a link to itself', (await lin(alice, 'experiments', E1, E3)).status === 422 && (await lin(alice, 'experiments', E1, E1)).status === 400, '');
    check('E8 the Database lineage is untouched: the default kind answers for an entry of the Database', (await call(alice, 'GET', 'lineage.php?entry=999999999')).status === 403, '');
    check('E9 an unknown kind is refused', (await call(alice, 'GET', `lineage.php?kind=users&entry=${E1}`)).status === 400 && (await call(alice, 'POST', 'lineage.php?kind=users', { action: 'add', entry: E1, parent: E2 })).status === 400, '');
    check('E10 a parent that is not an experiment is refused (an id that exists in no experiment)', (await lin(alice, 'experiments', E4, 987654321)).status === 403, '');

    // ---- resources: the same, in their own table (the same number as an experiment is another entry)
    const R1 = await mk(alice, 'items', 'LINENT stock');
    const R2 = await mk(alice, 'items', 'LINENT dilution');
    const R3 = await mk(alice, 'items', 'LINENT aliquot');
    check('R1 resource: a dilution made from the stock, an aliquot from the dilution', (await lin(alice, 'items', R2, R1)).status === 200 && (await lin(alice, 'items', R3, R2)).status === 200, '');
    const gr = await get(alice, 'items', R2);
    check('R2 resource both ends', JSON.stringify(ids(gr.parents)) === JSON.stringify([R1]) && JSON.stringify(ids(gr.daughters)) === JSON.stringify([R3]), JSON.stringify(gr));
    check('R3 resource loop refused', (await lin(alice, 'items', R1, R3)).status === 422, '');
    check('R4 a parent is looked up among the resources: an id that exists in no resource is refused', (await lin(alice, 'items', R1, 987654321)).status === 403, '');

    // ---- permissions with a second user
    const B1 = await mk(bob, 'experiments', 'LINENT bob open', { canread_base: 30, canwrite_base: 10 });
    const B2 = await mk(bob, 'experiments', 'LINENT bob private', { canread_base: 10, canwrite_base: 10 });
    check('P0 the test data: Alice reads the open entry of Bob and not the private one', (await api(alice, 'GET', `experiments/${B1}`)).status === 200 && (await api(alice, 'GET', `experiments/${B2}`)).status === 403, '');
    check('P1 Bob makes his open entry come from his private one', (await lin(bob, 'experiments', B1, B2)).status === 200, '');
    const gb = await get(alice, 'experiments', B1);
    const hidden = gb.parents[0];
    check('P2 Alice sees the private parent as a hidden box: no title, no category, nothing behind it', hidden && hidden.state === 'hidden' && hidden.title === 'Item you cannot read' && hidden.category === '' && !hidden.canWrite, JSON.stringify(gb.parents));
    check('P3 and its title is nowhere in the answer', !JSON.stringify(gb).includes('bob private'), '');
    check('P4 Alice cannot ask the details of the hidden entry', (await call(alice, 'GET', `lineage.php?kind=experiments&details=${B2}`)).status === 403, '');
    check('P5 Alice cannot add a link to an entry of Bob she cannot edit', (await lin(alice, 'experiments', B1, E1)).status === 403, '');
    check('P6 Alice cannot add Bob\'s private entry as a parent of her own', (await lin(alice, 'experiments', E4, B2)).status === 403, '');
    check('P7 Bob makes his private entry a daughter of Alice\'s E1 (he can read E1), Alice sees a hidden daughter', (await lin(bob, 'experiments', B2, E1)).status === 200 && (await get(alice, 'experiments', E1)).daughters.some(d => d.id === B2 && d.state === 'hidden' && d.title === 'Item you cannot read'), '');
    check('P8 Alice cannot remove a link of a hidden daughter, Bob can', (await unlink(alice, 'experiments', B2, E1)).status === 403 && (await unlink(bob, 'experiments', B2, E1)).status === 200 && (await unlink(bob, 'experiments', B1, B2)).status === 200, '');
    const L1 = await mk(alice, 'experiments', 'LINENT locked');
    await api(alice, 'PATCH', `experiments/${L1}`, { action: 'lock' });
    check('P9 a locked experiment keeps its links', (await lin(alice, 'experiments', L1, E1)).status === 403, '');
    await api(alice, 'PATCH', `experiments/${L1}`, { action: 'lock' });
    check('P10 after the unlock the link can be added', (await lin(alice, 'experiments', L1, E1)).status === 200, '');
    await unlink(alice, 'experiments', L1, E1);

    // ---- removal, archived, deleted
    check('D1 removal from the daughter side', (await unlink(alice, 'experiments', E3, E2)).status === 200 && (await get(alice, 'experiments', E2)).daughters.length === 0 && (await get(alice, 'experiments', E3)).parents.length === 0, '');
    await lin(alice, 'experiments', E3, E2);
    await api(alice, 'PATCH', `experiments/${E2}`, { action: 'archive' });
    const ga = await get(alice, 'experiments', E3);
    check('D2 an archived parent is still shown, readable', ga.parents.length === 1 && ga.parents[0].state === 'ok' && ga.parents[0].title.includes('repeat'), JSON.stringify(ga.parents));
    await api(alice, 'PATCH', `experiments/${E2}`, { action: 'archive' });
    await api(alice, 'DELETE', `experiments/${E2}`);
    const gd = await get(alice, 'experiments', E3);
    check('D3 a deleted parent is a "removed" box, the tree behind it is not followed', gd.parents.length === 1 && gd.parents[0].state === 'removed' && gd.parents[0].title === 'Removed item' && !gd.nodes.some(n => n.id === E1), JSON.stringify(gd.nodes));
    check('D4 the daughters of the survivor show the removed daughter too', (await get(alice, 'experiments', E1)).daughters.some(d => d.id === E2 && d.state === 'removed'), '');
    check('D5 the link to a removed parent can be removed', (await unlink(alice, 'experiments', E3, E2)).status === 200 && (await get(alice, 'experiments', E3)).parents.length === 0, '');
    await unlink(alice, 'experiments', E2, E1);

    // ---- a big tree: 1 root, 10 children, 190 grand-children
    const T = await mk(alice, 'experiments', 'LINENT tree root');
    const t0 = Date.now();
    const kids = [];
    for (let i = 0; i < 10; i++) { const k = await mk(alice, 'experiments', 'LINENT tree child ' + i); kids.push(k); await lin(alice, 'experiments', k, T); }
    for (let i = 0; i < 190; i++) { const k = await mk(alice, 'experiments', 'LINENT tree leaf ' + i); await lin(alice, 'experiments', k, kids[i % 10]); }
    console.log(`(200 entries made and linked in ${Math.round((Date.now() - t0) / 1000)} s)`);
    const started = Date.now();
    const gt = await get(alice, 'experiments', T);
    const took = Date.now() - started;
    check('T1 a tree of 200 descendants: the graph is capped at 40 boxes, the list at 100 with "truncated"', gt.nodes.length <= 40 && gt.descendants.length === 100 && gt.descendantsTruncated === true, `${gt.nodes.length} boxes, ${gt.descendants.length} listed`);
    check('T2 and it answers fast (under 3 s)', took < 3000, `${took} ms`);
    const gk = await get(alice, 'experiments', kids[0]);
    check('T3 a middle entry shows its 19 daughters and its parent', gk.daughters.length === 19 && gk.parents.length === 1, '');

    // ---- the pages
    const waitFor = async (c, expr, ms = 15000) => { for (let t = 0; t < ms; t += 250) { if (await c.js(`return !!(${expr})`).catch(() => false)) return true; await sleep(250); } return false; };
    const PE = await mk(alice, 'experiments', 'LINENT page parent');
    const PD = await mk(alice, 'experiments', 'LINENT page daughter');
    const PX = await mk(alice, 'experiments', 'LINENT page subject');
    await lin(alice, 'experiments', PX, E1);
    for (const mode of ['view', 'edit']) {
      await alice.nav(`${base}/experiments.php?mode=${mode}&id=${PX}`);
      check(`G1 experiment ${mode} page: the Lineage section is drawn with the parent as a box`, await waitFor(alice, `document.querySelectorAll('#lineageRoot .lineage-box').length >= 2`), 'no boxes');
      const order = await alice.js(`const h = [...document.querySelectorAll('h3')].map(x => x.textContent.trim()); return { lineage: h.indexOf('Lineage'), links: h.findIndex(x => /^Links/.test(x)), steps: h.findIndex(x => /^Steps/.test(x)) }`);
      check(`G2 experiment ${mode} page: the Lineage comes after the Links`, order.lineage >= 0 && (order.links < 0 || order.links < order.lineage), JSON.stringify(order));
      check(`G3 experiment ${mode} page: no role choice, no query strip, no Database guide card`, await alice.js(`const root = document.getElementById('lineageDiv'); return !document.getElementById('lineageQueryRoot') && !root.querySelector('select') && !document.querySelector('[data-guide-id=guide-lineage]')`), '');
    }
    await alice.nav(`${base}/experiments.php?mode=view&id=${PX}`);
    await waitFor(alice, `document.querySelectorAll('#lineageRoot .lineage-box').length >= 2`);
    const sub = await alice.js(`return [...document.querySelectorAll('#lineageRoot .lineage-box.parent')].map(b => [...b.querySelectorAll('text')].map(t => t.textContent).join(' | ')).join(';')`);
    check('G4 the parent box carries the entry title, not a role label', /first run/.test(sub) && !/Derived from/.test(sub), sub);
    // Add parent and Add daughter through the search
    const addThrough = async (button, term, title) => {
      await alice.js(`[...document.querySelectorAll('#lineageRoot .lineage-bar button')].find(b => b.textContent === ${JSON.stringify(button)}).click(); return 1`);
      await alice.js(`const i = document.querySelector('#lineageRoot .lineage-add-form input'); i.value = ${JSON.stringify(term)}; i.dispatchEvent(new Event('input', { bubbles: true })); return 1`);
      const offered = await waitFor(alice, `[...document.querySelectorAll('#lineageRoot .lineage-results button')].some(b => b.textContent.includes(${JSON.stringify(title)}))`);
      if (offered) await alice.js(`[...document.querySelectorAll('#lineageRoot .lineage-results button')].find(b => b.textContent.includes(${JSON.stringify(title)})).click(); return 1`);
      return offered;
    };
    check('G5 Add parent: search "page parent" and pick it', await addThrough('Add parent', 'LINENT page parent', 'page parent'), 'not offered');
    check('G6 the new parent is a box on the left', await waitFor(alice, `[...document.querySelectorAll('#lineageRoot .lineage-box.parent')].some(b => b.textContent.includes('page parent'))`), '');
    check('G7 Add daughter: search "page daughter" and pick it', await addThrough('Add daughter', 'LINENT page daughter', 'page daughter'), 'not offered');
    check('G8 the new daughter is a box on the right', await waitFor(alice, `[...document.querySelectorAll('#lineageRoot .lineage-box.daughter')].some(b => b.textContent.includes('page daughter'))`), '');
    check('G9 the other end shows it too (the daughter\'s page lists the subject as parent)', (await get(alice, 'experiments', PD)).parents.some(p => p.id === PX), '');
    check('G10 a daughter of this entry is not offered as its parent (loop)', !(await (async () => {
      await alice.js(`[...document.querySelectorAll('#lineageRoot .lineage-bar button')].find(b => b.textContent === 'Add parent').click(); const i = document.querySelector('#lineageRoot .lineage-add-form input'); i.value = 'LINENT page daughter'; i.dispatchEvent(new Event('input', { bubbles: true })); await new Promise(r => setTimeout(r, 1500)); return 1`);
      return alice.js(`return [...document.querySelectorAll('#lineageRoot .lineage-results button')].some(b => b.textContent.includes('page daughter'))`);
    })()), '');
    await alice.js(`[...document.querySelectorAll('#lineageRoot .lineage-box.parent')].find(b => b.textContent.includes('page parent')).dispatchEvent(new MouseEvent('click', { bubbles: true })); return 1`);
    check('G11 a click on a parent box shows Remove parent in the strip', await waitFor(alice, `[...document.querySelectorAll('#lineageRoot .lineage-strip button')].some(b => b.textContent === 'Remove parent')`), '');
    if (shots) await alice.shot(`${shots}/lineage-experiment.png`);
    await alice.js(`[...document.querySelectorAll('#lineageRoot .lineage-strip button')].find(b => b.textContent === 'Remove parent').click(); return 1`);
    check('G12 Remove parent takes the box away, and the link is gone on the other end', await waitFor(alice, `![...document.querySelectorAll('#lineageRoot .lineage-box')].some(b => b.textContent.includes('page parent'))`) && (await get(alice, 'experiments', PE)).daughters.length === 0, '');
    // collapse, reload, still collapsed
    await alice.js(`const h = [...document.querySelectorAll('h3')].find(x => x.textContent.trim() === 'Lineage'); h.click(); return 1`);
    await sleep(500);
    check('G13 the section collapses', await alice.js(`return document.getElementById('lineageDiv').hidden || getComputedStyle(document.getElementById('lineageDiv')).display === 'none'`), '');
    await alice.nav(`${base}/experiments.php?mode=view&id=${PX}`);
    await sleep(1200);
    check('G14 and stays collapsed after a reload', await alice.js(`return document.getElementById('lineageDiv').hidden || getComputedStyle(document.getElementById('lineageDiv')).display === 'none'`), '');
    await alice.js(`const h = [...document.querySelectorAll('h3')].find(x => x.textContent.trim() === 'Lineage'); h.click(); return 1`);
    // a resource page
    await alice.nav(`${base}/database.php?mode=view&id=${R2}`);
    check('G15 resource view page: the lineage shows the stock and the aliquot', await waitFor(alice, `document.querySelectorAll('#lineageRoot .lineage-box').length >= 3`), await alice.js(`return (document.getElementById('lineageRoot') || {}).textContent`));
    await alice.js(`[...document.querySelectorAll('#lineageRoot .lineage-box.parent')][0].dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); return 1`);
    await sleep(1500);
    check('G16 a double click opens the parent on the resource page', await alice.js(`return location.pathname.endsWith('database.php') && location.search.includes('id=${R1}')`), await alice.js(`return location.href`));
    await alice.nav(`${base}/database.php?mode=edit&id=${R2}`);
    check('G17 resource edit page has the section too', await waitFor(alice, `document.querySelectorAll('#lineageRoot .lineage-box').length >= 3`), '');
    // Bob's page: the hidden parent as a greyed box
    await lin(bob, 'experiments', B1, B2);
    await alice.nav(`${base}/experiments.php?mode=view&id=${B1}`);
    check('G18 Alice on Bob\'s entry: the private parent is a greyed "Item you cannot read" box and there is no Add parent', await waitFor(alice, `document.querySelector('#lineageRoot .lineage-box.hidden')?.textContent.includes('Item you cannot read')`) && await alice.js(`return ![...document.querySelectorAll('#lineageRoot .lineage-bar button')].some(b => b.textContent === 'Add parent')`), await alice.js(`return document.getElementById('lineageRoot').textContent.slice(0, 200)`));
  } catch (error) {
    check('the check ran to the end', false, error.stack || error.message);
  } finally {
    for (const [c, name, id] of made.reverse()) {
      try { await call(c, 'DELETE', `api/v2/${name}/${id}`); } catch { /* the test data is disposable */ }
    }
    await alice.close();
    await bob.close();
  }
  console.log(failed ? `${failed} FAILED` : 'ALL PASS');
  process.exit(failed ? 1 : 0);
})();
