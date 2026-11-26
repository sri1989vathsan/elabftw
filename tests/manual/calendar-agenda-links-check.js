#!/usr/bin/env node
/**
 * Activity calendar side panel (Tasks and steps): the title of a task and of a step is a real link.
 *
 *   node tests/manual/calendar-agenda-links-check.js http://localhost:8973 EMAIL PASSWORD
 *
 * Makes one to-do ("CALLNK ...") due now and deletes it at the end. Asserts: the task title is an <a> to
 * projectmanagement.php?task=ID with data-open-task-popup=ID; a ctrl-click is not cancelled (so a new tab opens);
 * a plain click opens the task popup on the same page; every step row title (if any is due) links to its entry with #step_view_ID.
 */
const { startChrome, sleep } = require('./cdp-lib');
const [base0, email, password] = process.argv.slice(2);
if (!base0 || !email || !password) { console.error('usage: calendar-agenda-links-check.js BASEURL EMAIL PASSWORD'); process.exit(2); }
const base = base0.replace(/\/$/, '');
let failed = 0;
const check = (name, ok, detail) => { if (!ok) failed++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : '  -> ' + detail}`); };
(async () => {
  const c = await startChrome(1400, 1000);
  let id = 0;
  const api = (method, p, body) => c.js(`const r = await fetch('/api/v2/${p}', { method: '${method}', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' }, body: ${JSON.stringify(body ? JSON.stringify(body) : null)} }); return { loc: r.headers.get('Location'), json: '${method}' === 'GET' ? await r.json() : null };`);
  try {
    await c.login(base, email, password);
    await c.nav(`${base}/calendar.php`);
    for (const t of (await api('GET', 'todolist')).json || []) if (/^CALLNK/.test(t.body || '')) await api('DELETE', `todolist/${t.id}`);
    const d = new Date(); d.setMinutes(d.getMinutes() + 5);
    const r = await api('POST', 'todolist', { content: 'CALLNK task', deadline: d.toISOString() });
    id = Number(String(r.loc).split('/').pop());
    await c.nav(`${base}/calendar.php`); await sleep(2500);
    const info = await c.js(`const a = [...document.querySelectorAll('.calendar-todo-entry a.calendar-entry-link')].find(x => x.textContent.trim() === 'CALLNK task');
      if (!a) return null;
      const ev = new MouseEvent('click', { bubbles: true, cancelable: true, ctrlKey: true, button: 0 });
      a.dispatchEvent(ev);
      return { href: a.getAttribute('href'), popup: a.dataset.openTaskPopup, ctrlCancelled: ev.defaultPrevented,
        steps: [...document.querySelectorAll('.calendar-todo-entry a.calendar-entry-link')].filter(x => !x.dataset.openTaskPopup).map(x => x.getAttribute('href')) };`);
    check('task title is a link', !!info && info.href === `projectmanagement.php?task=${id}` && info.popup === String(id), JSON.stringify(info));
    check('ctrl-click is left to the browser', !!info && info.ctrlCancelled === false, JSON.stringify(info));
    check('every step title links to its entry step', !!info && info.steps.every(h => /mode=view&id=\d+#step_view_\d+$/.test(h)), JSON.stringify(info && info.steps));
    await c.js(`[...document.querySelectorAll('.calendar-todo-entry a.calendar-entry-link')].find(x => x.textContent.trim() === 'CALLNK task').click(); return 1;`);
    await sleep(1500);
    const open = await c.js(`return location.pathname.endsWith('calendar.php') && document.body.innerText.includes('CALLNK task') && !!document.querySelector('.modal.show, [role=dialog], .todo-detail, .todo-popup');`);
    check('plain click opens the task popup here', open === true, String(open));
  } catch (e) { check('check ran', false, e && e.message || e); }
  if (id) await api('DELETE', `todolist/${id}`).catch(() => {});
  await c.close();
  process.exit(failed ? 1 : 0);
})();
