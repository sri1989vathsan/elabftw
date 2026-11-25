#!/usr/bin/env node
/**
 * Project Management: experiments/resources attached to a task from the Search side panel.
 *
 *   node tests/manual/pm-task-items-check.js EMAIL PASSWORD [base-url] [--broken]
 *
 * base-url is the http dev proxy (default http://localhost:8973). Headless Chrome, logged in as EMAIL: creates a card, opens it in
 * (1) the Boards dialog and (2) the to-do popup, opens the Search panel and, for its first result, checks (PASS/FAIL per line):
 *   - "Add as step" gives a step with a badge and a clickable title (not the raw [label](elabftw-entity:...) text) and a link
 *   - the panel then marks both the "Link to task" and the "Add as step" button (disabled, "Already ...")
 *   - removing the link in the dialog un-marks only the link button, removing the step un-marks the step button (live, no reload)
 *   - attaching again after both were removed works, for the link and for the step (the report: "if I delete items I cannot reattach")
 * Exit code 1 if anything failed. The card it creates is left behind (disposable test data).
 *
 *   --broken  self-test: swallows the dialog-to-panel message (elabftw:pm-task-items) so the panel cannot know what the task has; exits 0
 *             only if the check then FAILS, which shows the check can tell a broken app from a good one.
 */
const path = require('path');
const { startChrome, sleep } = require(path.join(__dirname, 'cdp-lib.js'));

const args = process.argv.slice(2).filter(a => !a.startsWith('--'));
const broken = process.argv.includes('--broken');
const [email, password] = args;
const base = (args[2] || 'http://localhost:8973').replace(/\/$/, '');
if (!email || !password) { console.error('usage: pm-task-items-check.js EMAIL PASSWORD [base-url] [--broken]'); process.exit(2); }

const failed = [];
const check = (name, ok, detail) => {
  if (!ok) failed.push(name);
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' | ' + detail : ''}`);
};

(async () => {
  const c = await startChrome(1500, 950);
  const rawJs = c.js.bind(c);
  c.js = code => Promise.race([rawJs(code), new Promise((_, rej) => setTimeout(() => rej(new Error('js timeout')), 40000))]);
  // a loaded dev machine makes page loads slow: poll instead of fixed sleeps
  const waitFor = async (what, code, ms = 90000) => {
    const t = Date.now();
    while (Date.now() - t < ms) { try { if (await c.js(code)) return true; } catch { /* page busy or navigating */ } await sleep(400); }
    return false;
  };
  c.nav = async url => { await c.send('Page.navigate', { url }); await sleep(1500); await waitFor('page', "return document.readyState === 'complete'", 120000); };

  const A = "[...document.querySelectorAll('#favoriteFilterResults article')].find(a => a.querySelector('[data-pm-mark]'))";
  const D = "document.querySelector('.pm-overlay-task')";
  const btn = mark => `${A}?.querySelector('button[data-pm-mark=${mark}]')`;
  const stepBtn = btn('steps');
  const linkBtn = btn('linked');
  const marked = b => `(() => { const b = ${b}; return !!b && b.disabled && /^Already/.test(b.title) && !!b.querySelector('.fa-check'); })()`;
  const unmarked = b => `(() => { const b = ${b}; return !!b && !b.disabled && !/^Already/.test(b.title) && !b.querySelector('.fa-check'); })()`;
  const click = async expr => { await c.js(`const b = ${expr}; if (!b) return 0; b.click(); return 1`); };
  const dialogCounts = () => c.js(`const o = ${D}; return o ? JSON.stringify({ links: o.querySelectorAll('.pm-entity-link').length, steps: o.querySelectorAll('.pm-step').length }) : null`).then(v => v && JSON.parse(v));
  const waitCounts = (links, steps) => waitFor('counts', `const o = ${D}; return !!o && o.querySelectorAll('.pm-entity-link').length === ${links} && o.querySelectorAll('.pm-step').length === ${steps}`, 30000);

  try {
    await c.nav(`${base}/login.php`);
    await waitFor('login form', "return !!document.getElementById('email')");
    await c.js(`document.getElementById('email').value = ${JSON.stringify(email)}; document.getElementById('password').value = ${JSON.stringify(password)};
      const b = [...document.querySelectorAll('button[type=submit]')].find(x => /login/i.test(x.textContent)); setTimeout(() => b.click(), 50); return 0`);
    await waitFor('logged in', "return !/login\\.php/.test(location.pathname)");

    for (const surface of ['board', 'popup']) {
      console.log(`-- ${surface === 'board' ? 'Boards dialog' : 'To-do popup'}`);
      await c.nav(`${base}/projectmanagement.php`);
      const taskId = await c.js(`const r = await fetch('/api/v2/todolist', { method: 'POST', headers: { 'Content-Type': 'application/json',
        'X-CSRF-Token': document.querySelector('meta[name=csrf-token]').content, 'X-Requested-With': 'XMLHttpRequest' },
        body: JSON.stringify({ content: 'pm-task-items check ${surface} ' + Date.now() }) }); return (r.headers.get('location') || '').split('/').filter(Boolean).pop()`);
      check('card created', /^\d+$/.test(String(taskId)), `id ${taskId}`);

      if (surface === 'board') {
        await c.nav(`${base}/projectmanagement.php?task=${taskId}`);
      } else {
        await c.nav(`${base}/dashboard.php`);
        await c.js("document.getElementById('todolistPanelOpener').click(); return 1");
        await waitFor('card in to-do panel', "return [...document.querySelectorAll('.todo-title-btn')].some(b => /pm-task-items check popup/.test(b.textContent))");
        await c.js("const b = [...document.querySelectorAll('.todo-title-btn')].find(b => /pm-task-items check popup/.test(b.textContent)); b.click(); return 1");
      }
      check('task dialog opens', await waitFor('dialog', `return !!${D}`));
      if (broken) {
        await c.js(`const orig = window.dispatchEvent.bind(window); window.dispatchEvent = e => e.type === 'elabftw:pm-task-items' ? true : orig(e); return 1`);
      }
      await c.js("document.getElementById('favoritesPanelOpener').click(); return 1");
      const haveResults = await waitFor('search results', `return !!${A} && !!${stepBtn} && !!${linkBtn}`);
      check('Search panel shows a result with the task buttons', haveResults);
      if (!haveResults) continue;
      check('nothing marked before anything is attached', await c.js(`return ${unmarked(stepBtn)} && ${unmarked(linkBtn)}`));

      // Add as step: step + link
      await click(stepBtn);
      check('Add as step: the dialog shows one step and one link', await waitCounts(1, 1), JSON.stringify(await dialogCounts()));
      const step = await c.js(`const s = ${D}.querySelector('.pm-step-body'); const a = s && s.querySelector('a'); return JSON.stringify({ raw: !!s && /elabftw-entity/.test(s.textContent), badge: !!(s && s.querySelector('.badge')), a: a ? a.textContent.trim() : null, href: a ? a.getAttribute('href') : null })`);
      const st = JSON.parse(step || '{}');
      check('the step is a badge and a clickable title, not raw text', !st.raw && st.badge && !!st.a && /\?mode=view&id=\d+$/.test(st.href || ''), step);
      check('panel marks the step button', await waitFor('marked step', `return ${marked(stepBtn)}`, 15000));
      check('panel marks the link button', await waitFor('marked link', `return ${marked(linkBtn)}`, 15000));

      // remove the link only
      await c.js(`${D}.querySelector('.pm-entity-link .pm-comment-delete').click(); return 1`);
      check('link removed in the dialog', await waitCounts(0, 1));
      check('panel un-marks the link button (live)', await waitFor('unmarked link', `return ${unmarked(linkBtn)}`, 15000));
      check('panel keeps the step button marked', await c.js(`return ${marked(stepBtn)}`));

      // remove the step
      await c.js(`${D}.querySelector('.pm-step .pm-comment-delete[title=Remove]').click(); return 1`);
      await sleep(600);
      await c.js("const ok = [...document.querySelectorAll('.confirm-dialog .btn-danger')][0]; if (ok) ok.click(); return 1");
      check('step removed in the dialog', await waitCounts(0, 0));
      check('panel un-marks the step button (live)', await waitFor('unmarked step', `return ${unmarked(stepBtn)}`, 15000));

      // attach again after the delete
      await click(linkBtn);
      check('re-attach the link after deleting it', await waitCounts(1, 0));
      check('panel marks the link button again', await waitFor('marked link', `return ${marked(linkBtn)}`, 15000));
      await c.js(`${D}.querySelector('.pm-entity-link .pm-comment-delete').click(); return 1`);
      await waitCounts(0, 0);
      await click(stepBtn);
      check('re-add as step after deleting both', await waitCounts(1, 1));
      check('panel marks both again', await waitFor('both marked', `return ${marked(stepBtn)} && ${marked(linkBtn)}`, 15000));
    }
  } catch (error) {
    check('check ran to the end', false, error.message);
  } finally {
    await c.close();
  }

  if (broken) {
    console.log(failed.length > 0 ? `self-test OK: the check caught the broken app (${failed.length} problem(s))` : 'self-test FAILED: the check did not notice a broken app');
    process.exit(failed.length > 0 ? 0 : 1);
  }
  console.log(failed.length === 0 ? 'ALL PASSED' : `${failed.length} FAILED: ${failed.join('; ')}`);
  process.exit(failed.length === 0 ? 0 : 1);
})();
