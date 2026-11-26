#!/usr/bin/env node
/**
 * Calendar page (calendar.php): resizing a task by its lower edge changes only its length, and the grid has an adjustable zoom.
 * Headless Chrome (DevTools protocol, tests/manual/cdp-lib.js), real mouse events:
 *
 *   node tests/manual/calendar-zoom-resize-check.js http://localhost:8973 EMAIL PASSWORD [shots-dir]
 *
 * Makes three to-dos ("CALCHK ...") on the shown week and deletes them at the end. Asserts, in the week view and the day view:
 *  (a) dragging the bottom edge down 1 hour: deadline unchanged, duration + 60; up 30 minutes: duration - 30, deadline unchanged;
 *      the block's top does not move during or after the drag;
 *  (b) dragging the body 1 hour down moves the deadline by 1 hour and keeps the duration;
 *  (c) the grid shows all 24 hours (scrollable), the first view is scrolled to the working hours;
 *  (d) the zoom control (+ / - / reset) changes the hour height, the choice is remembered after a reload, and a resize still works zoomed.
 * Prints PASS/FAIL; exit code 1 on any failure. EMAIL/PASSWORD: see tests/manual/TEST-ACCOUNTS.md.
 */
const fs = require('fs');
const { startChrome, sleep } = require('./cdp-lib');

const [base0, email, password, shots] = process.argv.slice(2);
if (!base0 || !email || !password) { console.error('usage: calendar-zoom-resize-check.js BASEURL EMAIL PASSWORD [shots-dir]'); process.exit(2); }
const base = base0.replace(/\/$/, '');
let failed = 0;
const check = (name, ok, detail) => { if (!ok) failed++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : '  -> ' + detail}`); };

(async () => {
  const c = await startChrome(1400, 1000);
  const made = [];
  try {
    await c.login(base, email, password);
    await c.nav(`${base}/calendar.php`);
    const api = (method, p, body) => c.js(`const r = await fetch('/api/v2/${p}', { method: '${method}', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' }, body: ${JSON.stringify(body ? JSON.stringify(body) : null)} }); return { status: r.status, loc: r.headers.get('Location'), json: '${method}' === 'GET' ? await r.json() : null };`);
    // leftovers of an earlier run that died
    for (const t of (await api('GET', 'todolist')).json || []) if (/^CALCHK/.test(t.body || '')) await api('DELETE', `todolist/${t.id}`);
    const mk = async (title, hour, day, minutes) => {
      const d = new Date(); d.setDate(d.getDate() - ((d.getDay() + 6) % 7) + day); d.setHours(hour, 0, 0, 0);
      const r = await api('POST', 'todolist', { content: title, deadline: d.toISOString(), duration_minutes: minutes });
      const id = Number(String(r.loc).split('/').pop()); made.push(id); return id;
    };
    const get = async id => { const r = (await api('GET', `todolist/${id}`)).json; return { deadline: r.deadline, duration: Number(r.duration_minutes) }; };
    const reload = async () => { await c.nav(`${base}/calendar.php`); await sleep(2000); };
    const showWeek = async () => { await c.js(`[...document.querySelectorAll('button')].find(b => /^week$/i.test(b.textContent.trim()))?.click(); return 1`); await sleep(800); };
    const mouse = async (type, x, y) => c.send('Input.dispatchMouseEvent', { type, x, y, button: type === 'mouseMoved' ? 'none' : 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1 });
    const dragBy = async (x, y, dy, dx = 0) => {
      await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
      await mouse('mousePressed', x, y);
      for (let i = 1; i <= 8; i++) { await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: x + dx * i / 8, y: y + dy * i / 8, buttons: 1 }); await sleep(40); }
      await mouse('mouseReleased', x + dx, y + dy);
      await sleep(1500);
    };
    const boxOf = (title, scroll = true) => c.js(`const el = [...document.querySelectorAll('.cal-ev')].find(e => e.textContent.includes(${JSON.stringify(title)})); if (!el) return null; if (${scroll}) el.scrollIntoView({ block: 'center', behavior: 'instant' }); await new Promise(r => setTimeout(r, 200)); const r = el.getBoundingClientRect(); const h = el.querySelector('.cal-resize').getBoundingClientRect(); const body = document.querySelector('.cal-body').getBoundingClientRect(); return { top: r.top - body.top, left: r.left, width: r.width, bottom: r.bottom, handleY: h.top + h.height / 2, handleX: h.left + h.width / 2, hour: document.querySelector('.cal-line') ? document.querySelectorAll('.cal-line')[1].getBoundingClientRect().top - document.querySelectorAll('.cal-line')[0].getBoundingClientRect().top : 0 };`);

    const a = await mk('CALCHK week', 10, 1, 60);
    await reload();
    await showWeek();
    for (const view of ['week', 'day']) {
      if (view === 'day') {
        await c.js(`const t = new Date(); [...document.querySelectorAll('button')].find(b => /^day$/i.test(b.textContent.trim()))?.click(); return 1`);
        await sleep(800);
      }
      const id = view === 'week' ? a : await mk('CALCHK day', 11, ((new Date().getDay() + 6) % 7), 60);
      if (view === 'day') await reload();
      if (view === 'day') { await c.js(`[...document.querySelectorAll('button')].find(b => /^day$/i.test(b.textContent.trim()))?.click(); return 1`); await sleep(800); }
      const title = view === 'week' ? 'CALCHK week' : 'CALCHK day';
      let b = await boxOf(title);
      if (!b) { check(`${view}: block found`, false, 'not shown'); continue; }
      const before = await get(id);
      const hour = b.hour || 48;
      await dragBy(b.handleX, b.handleY - 1, hour);
      let after = await get(id);
      const b2 = await boxOf(title);
      check(`${view}: resize down 1 h keeps the deadline`, after.deadline === before.deadline, JSON.stringify({ before, after }));
      check(`${view}: resize down 1 h adds 60 minutes`, after.duration === before.duration + 60, JSON.stringify({ before, after }));
      check(`${view}: block top did not move`, b2 && Math.abs(b2.top - b.top) < 1.5, JSON.stringify({ b, b2 }));
      await dragBy(b2.handleX, b2.handleY - 1, -hour / 2);
      const after2 = await get(id);
      check(`${view}: resize up 30 min keeps the deadline, removes 30 minutes`, after2.deadline === before.deadline && after2.duration === before.duration + 30, JSON.stringify({ before, after2 }));
      const b3 = await boxOf(title);
      await dragBy(b3.left + 20, b3.handleY - 25, hour);
      const after3 = await get(id);
      const shift = (Date.parse(after3.deadline) - Date.parse(before.deadline)) / 60000;
      check(`${view}: body drag moves 1 hour, same duration`, shift === 60 && after3.duration === after2.duration, JSON.stringify({ before, after3 }));
      if (shots) await c.shot(`${shots}/calendar-${view}.png`);
    }
    // two tasks that overlap share the width of the column: shortening or lengthening one must not make it (or the other) jump sideways
    {
      await reload();
      const x1 = await mk('CALCHK over A', 14, 2, 60);
      const x2 = await mk('CALCHK over B', 14, 2, 90);
      await reload();
      await c.js(`[...document.querySelectorAll('button')].find(b => /^week$/i.test(b.textContent.trim()))?.click(); return 1`);
      await sleep(800);
      const bb = await boxOf('CALCHK over B');
      const ba = await boxOf('CALCHK over A', false);
      const beforeA = await get(x1);
      await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: ba.handleX, y: ba.handleY - 1 });
      await mouse('mousePressed', ba.handleX, ba.handleY - 1);
      for (let i = 1; i <= 8; i++) { await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: ba.handleX, y: ba.handleY - 1 - (ba.hour / 2) * i / 8, buttons: 1 }); await sleep(40); }
      const mid = await boxOf('CALCHK over A', false);
      const midB = await boxOf('CALCHK over B', false);
      await mouse('mouseReleased', ba.handleX, ba.handleY - 1 - ba.hour / 2);
      await sleep(1500);
      check('overlap: while shortening, the dragged block keeps its place and width', mid && Math.abs(mid.left - ba.left) < 1 && Math.abs(mid.width - ba.width) < 1 && Math.abs(mid.top - ba.top) < 1, JSON.stringify({ ba, mid }));
      check('overlap: while shortening, the other block keeps its place and width', midB && Math.abs(midB.left - bb.left) < 1 && Math.abs(midB.width - bb.width) < 1, JSON.stringify({ bb, midB }));
      const afterA = await get(x1);
      check('overlap: the resize grip of a block is at least 9 px tall', (await c.js(`return document.querySelector('.cal-ev .cal-resize').getBoundingClientRect().height`)) >= 9, 'too thin');
      check('overlap: shortened by 30 minutes, deadline unchanged', afterA.deadline === beforeA.deadline && afterA.duration === beforeA.duration - 30, JSON.stringify({ beforeA, afterA }));
    }
    // the day view of today's week is left; the rest is the grid and the zoom
    const grid = () => c.js(`const g = document.querySelector('.cal-grid, .cal-scroll') || document.querySelector('.cal-body').parentElement; return { hours: document.querySelectorAll('.cal-line').length, lineGap: document.querySelectorAll('.cal-line')[1].getBoundingClientRect().top - document.querySelectorAll('.cal-line')[0].getBoundingClientRect().top, scrollTop: g.scrollTop, clientH: g.clientHeight, scrollH: g.scrollHeight };`);
    const g0 = await grid();
    check('grid has 24 hour lines (the whole day reachable)', g0.hours === 24, JSON.stringify(g0));
    check('grid scrolls (more than it shows)', g0.scrollH > g0.clientH + 10, JSON.stringify(g0));
    const zoomBtn = label => c.js(`const b = document.querySelector('[data-cal-zoom="${label}"]'); if (!b) return false; b.click(); return true;`);
    await reload();
    const first = await c.js(`const g = document.querySelector('[data-cal-grid]'); const first = document.querySelector('.cal-line'); const top = g.getBoundingClientRect().top; const lines = [...document.querySelectorAll('.cal-line')].map(l => (l.getBoundingClientRect().top - top) / (document.querySelectorAll('.cal-line')[1].getBoundingClientRect().top - first.getBoundingClientRect().top)); return { visibleHours: g.clientHeight / (document.querySelectorAll('.cal-line')[1].getBoundingClientRect().top - first.getBoundingClientRect().top), scrollTopHours: g.scrollTop / (document.querySelectorAll('.cal-line')[1].getBoundingClientRect().top - first.getBoundingClientRect().top) };`).catch(() => null);
    check('first view fits the working hours (about 10 hours visible, starts near 08:00)', first && first.visibleHours > 9 && first.visibleHours < 11.5 && Math.abs(first.scrollTopHours - 8) < 0.6, JSON.stringify(first));
    const gapOf = () => c.js(`const l = document.querySelectorAll('.cal-line'); return l[1].getBoundingClientRect().top - l[0].getBoundingClientRect().top;`);
    const gap0 = await gapOf();
    check('zoom in control exists', await zoomBtn('in'), 'no [data-cal-zoom="in"]');
    await sleep(300);
    const gapIn = await gapOf();
    check('zoom in makes the hours taller', gapIn > gap0, JSON.stringify({ gap0, gapIn }));
    await zoomBtn('out'); await zoomBtn('out'); await sleep(300);
    const gapOut = await gapOf();
    check('zoom out makes the hours shorter', gapOut < gap0, JSON.stringify({ gap0, gapOut }));
    await reload();
    check('zoom is remembered after a reload', Math.abs((await gapOf()) - gapOut) < 0.5, JSON.stringify({ gapOut, now: await gapOf() }));
    // a resize still works when zoomed
    const z = await boxOf('CALCHK week');
    if (z) {
      const before = await get(a);
      await dragBy(z.handleX, z.handleY - 1, z.hour);
      const after = await get(a);
      check('zoomed: resize down 1 h keeps the deadline, adds 60 minutes', after.deadline === before.deadline && after.duration === before.duration + 60, JSON.stringify({ before, after }));
    } else check('zoomed: block found', false, 'not shown');
    await zoomBtn('reset'); await sleep(300);
    check('reset goes back to the default', Math.abs((await gapOf()) - gap0) < 0.5, JSON.stringify({ gap0, now: await gapOf() }));
    if (shots) await c.shot(`${shots}/calendar-grid.png`);
  } catch (e) {
    failed++; console.log('FAIL  script error  -> ' + (e && e.stack || e));
  } finally {
    try { for (const id of made) await c.js(`await fetch('/api/v2/todolist/${id}', { method: 'DELETE', credentials: 'same-origin', headers: { 'X-Requested-With': 'XMLHttpRequest' } }); return 1`); } catch { /* */ }
    await c.close();
  }
  console.log(failed ? `${failed} FAILED` : 'ALL PASSED');
  process.exit(failed ? 1 : 0);
})();
