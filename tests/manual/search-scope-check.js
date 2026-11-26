#!/usr/bin/env node
/**
 * Search side panel: the Mine / Everyone scope (favorite-scope.ts). Headless Chrome (DevTools protocol, tests/manual/cdp-lib.js), two users:
 *
 *   node tests/manual/search-scope-check.js http://localhost:8973 [ALICE-EMAIL ALICE-PASSWORD BOB-EMAIL BOB-PASSWORD]
 *
 * Defaults: the Alice and Bob accounts of tests/manual/TEST-ACCOUNTS.md. Alice makes "SCOPECHK alice"; Bob makes "SCOPECHK bob open" (team can read)
 * and "SCOPECHK bob private" (only Bob). Asserts for Alice's Search panel: Mine (the default) lists only her entry; Everyone adds Bob's open entry and
 * never Bob's private one; the person select (Bob) narrows to him; back to Mine hides Bob again; the panel's note and aria labels say which scope is
 * on; a fresh page load starts on Mine again; the list page's own filters are untouched. Prints PASS/FAIL; exit code 1 on any failure.
 */
const { startChrome, sleep } = require('./cdp-lib');

const [base0, aEmail = 'alice.tester@example.test', aPass = 'Zz-Test-Pass-4821!', bEmail = 'bob.tester@example.test', bPass = 'Zz-Test-Pass-4821!'] = process.argv.slice(2);
if (!base0) { console.error('usage: search-scope-check.js BASEURL [ALICE-EMAIL ALICE-PASSWORD BOB-EMAIL BOB-PASSWORD]'); process.exit(2); }
const base = base0.replace(/\/$/, '');
let failed = 0;
const check = (name, ok, detail) => { if (!ok) failed++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : '  -> ' + detail}`); };

const api = (c, method, p, body) => c.js(`const r = await fetch('/api/v2/${p}', { method: '${method}', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest', 'X-CSRF-Token': document.querySelector('meta[name=csrf-token]').content }, body: ${body ? JSON.stringify(JSON.stringify(body)) : 'undefined'} }); const t = await r.text(); let j = null; try { j = JSON.parse(t); } catch (e) { /* no body */ } return { status: r.status, loc: r.headers.get('Location'), json: j };`);
const idOf = r => Number(String(r.loc || '').split('/').pop());

(async () => {
  const alice = await startChrome(1400, 1000);
  const bob = await startChrome(1400, 1000);
  const made = [];
  const clean = async (c) => {
    const list = await api(c, 'GET', 'experiments?q=SCOPECHK&scope=1&limit=50');
    for (const e of Array.isArray(list.json) ? list.json : []) if (/^SCOPECHK/.test(e.title || '')) await api(c, 'DELETE', `experiments/${e.id}`);
  };
  try {
    await alice.login(base, aEmail, aPass);
    await bob.login(base, bEmail, bPass);
    await alice.nav(`${base}/experiments.php`);
    await bob.nav(`${base}/experiments.php`);
    await clean(alice); await clean(bob);
    const a1 = idOf(await api(alice, 'POST', 'experiments', { title: 'SCOPECHK alice' }));
    const b1 = idOf(await api(bob, 'POST', 'experiments', { title: 'SCOPECHK bob open', canread_base: 30 }));
    const b2 = idOf(await api(bob, 'POST', 'experiments', { title: 'SCOPECHK bob private', canread_base: 10, canwrite_base: 10 }));
    made.push([alice, a1], [bob, b1], [bob, b2]);
    check('A0 three scratch entries were made', a1 > 0 && b1 > 0 && b2 > 0, `${a1} ${b1} ${b2}`);
    const bobId = (await api(bob, 'GET', 'users/me')).json.userid;
    check('A1 Alice may read the open entry of Bob and not the private one', (await api(alice, 'GET', `experiments/${b1}`)).status === 200 && (await api(alice, 'GET', `experiments/${b2}`)).status === 403, 'unexpected permissions in the test data');

    const open = async () => {
      await alice.nav(`${base}/experiments.php`);
      await alice.js(`document.getElementById('favoritesPanelOpener').click(); return 1`);
      await sleep(800);
    };
    const search = async () => {
      await alice.js(`const i = document.getElementById('favoriteFilterText'); i.value = 'SCOPECHK'; i.dispatchEvent(new Event('input', { bubbles: true })); return 1`);
      await sleep(1500);
    };
    // the titles listed in the panel, after the results settled
    const listed = async () => {
      let text = '';
      for (let i = 0; i < 30; i++) {
        text = await alice.js(`const r = document.getElementById('favoriteFilterResults'); return r ? r.textContent : ''`);
        if (/SCOPECHK|No match/.test(text)) break;
        await sleep(400);
      }
      await sleep(600);
      text = await alice.js(`return document.getElementById('favoriteFilterResults').textContent`);
      return { alice: text.includes('SCOPECHK alice'), bobOpen: text.includes('SCOPECHK bob open'), bobPrivate: text.includes('SCOPECHK bob private') };
    };
    const note = () => alice.js(`return document.querySelector('[data-favorite-scope-note]').textContent.trim()`);
    const pressed = () => alice.js(`return [...document.querySelectorAll('[data-favorite-scope] [data-scope]')].filter(b => b.getAttribute('aria-pressed') === 'true').map(b => b.dataset.scope).join(',')`);
    const click = which => alice.js(`document.querySelector('[data-favorite-scope] [data-scope="${which}"]').click(); return 1`);

    await open(); await search();
    check('B1 a fresh load starts on Mine', await pressed() === 'mine', await pressed());
    let r = await listed();
    check('B2 Mine lists Alice\'s entry only', r.alice && !r.bobOpen && !r.bobPrivate, JSON.stringify(r));
    check('B3 the note says only your own entries', /only your own/i.test(await note()), await note());
    check('B4 the control has an aria label and the buttons are real buttons', await alice.js(`const g = document.querySelector('[data-favorite-scope] [role=group]'); return !!g && g.getAttribute('aria-label').length > 3 && [...g.children].every(b => b.tagName === 'BUTTON')`), 'missing aria-label or not buttons');
    check('B5 the person select is hidden on Mine', await alice.js(`return document.querySelector('[data-favorite-scope-person]').hidden`), 'visible');

    await click('everyone'); await sleep(800);
    r = await listed();
    check('C1 Everyone adds Bob\'s open entry, never the private one', r.alice && r.bobOpen && !r.bobPrivate, JSON.stringify(r));
    check('C2 the note says everyone and what you may read', /everyone.*may read/i.test(await note()), await note());
    check('C3 Everyone is pressed, Mine is not', await pressed() === 'everyone', await pressed());
    check('C4 the person select is shown, keyboard reachable, and lists Bob', await alice.js(`const s = document.querySelector('[data-favorite-scope-person]'); return !s.hidden && s.getAttribute('aria-label').length > 3 && [...s.options].some(o => o.value === '${bobId}')`), 'no Bob in the select');

    await alice.js(`const s = document.querySelector('[data-favorite-scope-person]'); s.value = '${bobId}'; s.dispatchEvent(new Event('change', { bubbles: true })); return 1`); await sleep(800);
    r = await listed();
    check('D1 picking Bob lists his open entry only', !r.alice && r.bobOpen && !r.bobPrivate, JSON.stringify(r));
    check('D2 the note names the person', /bob/i.test(await note()), await note());

    await click('mine'); await sleep(800);
    r = await listed();
    check('E1 back on Mine: Alice only again', r.alice && !r.bobOpen && !r.bobPrivate, JSON.stringify(r));

    await click('everyone'); await sleep(500);
    await open(); await search();
    check('F1 a new page load starts on Mine again', await pressed() === 'mine', await pressed());
    r = await listed();
    check('F2 and lists only Alice\'s entry', r.alice && !r.bobOpen, JSON.stringify(r));
    check('F3 the list page\'s own filters were not changed by the panel', await alice.js(`return !/[?&](scope|owner)=/.test(location.search)`), 'the page address carries scope/owner');
  } finally {
    for (const [c, id] of made) await api(c, 'DELETE', `experiments/${id}`).catch(() => {});
    await alice.close(); await bob.close();
  }
  console.log(failed ? `${failed} FAILED` : 'ALL PASSED');
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
