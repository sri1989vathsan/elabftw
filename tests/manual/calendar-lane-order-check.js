#!/usr/bin/env node
/**
 * Calendar page (calendar.php): two tasks that start at the same time stay in the same lane (left / right) when one of them is resized.
 * Headless Chrome (DevTools protocol, tests/manual/cdp-lib.js), real mouse events:
 *
 *   node tests/manual/calendar-lane-order-check.js http://localhost:8973 EMAIL PASSWORD [shots-dir]
 *
 * Makes "LANECHK long" 10:00-13:00 and "LANECHK short" 10:00-12:00 on the shown week, side by side. Drags the bottom edge of the short one to end at
 * 13:15 (past the long one), reloads, drags it back to 12:00, reloads, and asserts after every step that the order left to right never changes
 * (the first-made task is on the left), and that the long one's lane does not change when its own end moves while the same tasks overlap.
 * Prints PASS/FAIL; exit code 1 on any failure. EMAIL/PASSWORD: see tests/manual/TEST-ACCOUNTS.md.
 */
const { startChrome, sleep } = require('./cdp-lib');

const [base0, email, password, shots] = process.argv.slice(2);
if (!base0 || !email || !password) { console.error('usage: calendar-lane-order-check.js BASEURL EMAIL PASSWORD [shots-dir]'); process.exit(2); }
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
    for (const t of (await api('GET', 'todolist')).json || []) if (/^LANECHK/.test(t.body || '')) await api('DELETE', `todolist/${t.id}`);
    const mk = async (title, hour, day, minutes) => {
      const d = new Date(); d.setDate(d.getDate() - ((d.getDay() + 6) % 7) + day); d.setHours(hour, 0, 0, 0);
      const r = await api('POST', 'todolist', { content: title, deadline: d.toISOString(), duration_minutes: minutes });
      const id = Number(String(r.loc).split('/').pop()); made.push(id); return id;
    };
    const get = async id => Number((await api('GET', `todolist/${id}`)).json.duration_minutes);
    const reload = async () => {
      await c.nav(`${base}/calendar.php`); await sleep(2000);
      await c.js(`[...document.querySelectorAll('button')].find(b => /^week$/i.test(b.textContent.trim()))?.click(); return 1`); await sleep(800);
    };
    const mouse = async (type, x, y) => c.send('Input.dispatchMouseEvent', { type, x, y, button: type === 'mouseMoved' ? 'none' : 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1 });
    const boxOf = (title, scroll = true) => c.js(`const el = [...document.querySelectorAll('.cal-ev')].find(e => e.textContent.includes(${JSON.stringify(title)})); if (!el) return null; if (${scroll}) el.scrollIntoView({ block: 'center', behavior: 'instant' }); await new Promise(r => setTimeout(r, 200)); const r = el.getBoundingClientRect(); const h = el.querySelector('.cal-resize').getBoundingClientRect(); return { left: r.left, width: r.width, handleX: h.left + h.width / 2, handleY: h.top + h.height / 2, hour: document.querySelectorAll('.cal-line')[1].getBoundingClientRect().top - document.querySelectorAll('.cal-line')[0].getBoundingClientRect().top };`);
    const dragBottom = async (title, dy) => {
      const b = await boxOf(title);
      const x = b.handleX, y = b.handleY - 1;
      await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
      await mouse('mousePressed', x, y);
      for (let i = 1; i <= 8; i++) { await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y: y + dy * i / 8, buttons: 1 }); await sleep(40); }
      await mouse('mouseReleased', x, y + dy);
      await sleep(1500);
    };
    const order = async (where) => {
      const l = await boxOf('LANECHK long', false), s = await boxOf('LANECHK short', false);
      if (!l || !s) { check(`${where}: both blocks shown`, false, JSON.stringify({ l, s })); return null; }
      check(`${where}: long (made first) stays on the left, short on the right`, l.left < s.left - 1, JSON.stringify({ longLeft: l.left, shortLeft: s.left }));
      return { l, s };
    };

    const long = await mk('LANECHK long', 10, 1, 180);
    const short = await mk('LANECHK short', 10, 1, 120);
    await reload();
    await order('start 10-13 / 10-12');
    const hour = (await boxOf('LANECHK short')).hour;
    // past the long one's end: 120 -> 195 minutes (13:15)
    await dragBottom('LANECHK short', hour * 1.25);
    check('short resized to 195 minutes', await get(short) === 195, String(await get(short)));
    await order('after the resize to 13:15 (no reload)');
    await reload();
    await order('after the resize to 13:15 and a reload');
    if (shots) await c.shot(`${shots}/calendar-lane-order-long.png`);
    // and back
    await dragBottom('LANECHK short', -hour * 1.25);
    check('short resized back to 120 minutes', await get(short) === 120, String(await get(short)));
    await order('after the resize back (no reload)');
    await reload();
    await order('after the resize back and a reload');
    // the long one's own end moves while the same two overlap: neither changes lane
    const before = await boxOf('LANECHK long');
    await dragBottom('LANECHK long', -hour * 0.5);
    check('long shortened by 30 minutes', await get(long) === 150, String(await get(long)));
    await reload();
    const after = await order('after shortening the long one');
    check('long keeps its left edge and width', after && Math.abs(after.l.left - before.left) < 1 && Math.abs(after.l.width - before.width) < 1, JSON.stringify({ before, after: after && after.l }));
  } catch (e) {
    failed++; console.log('FAIL  script error  -> ' + (e && e.stack || e));
  } finally {
    try { for (const id of made) await c.js(`await fetch('/api/v2/todolist/${id}', { method: 'DELETE', credentials: 'same-origin', headers: { 'X-Requested-With': 'XMLHttpRequest' } }); return 1`); } catch { /* */ }
    await c.close();
  }
  console.log(failed ? `${failed} FAILED` : 'ALL PASSED');
  process.exit(failed ? 1 : 0);
})();
