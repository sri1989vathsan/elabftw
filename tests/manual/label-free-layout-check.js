/**
 * Free placement of label texts ("Place the texts freely" in the Print a label dialog, web/label-dialog.js + web/label-layout.php).
 * Load in the console on any page (logged in) and call `await labelFreeLayoutCheck()`. Nothing is printed: only dry runs (the preview and
 * its ZPL) are asked for, and nothing is saved in a format.
 *
 * Checks: the boxes come from the lines; a box dragged in the preview moves its x / y; the preview outline and the ZPL put the text at the
 * same dots (^FT / ^FO at x_mm * dpi / 25.4, mirrored when the format is turned by 180 degrees); two texts can share a line; Add / remove;
 * turning it off gives exactly the ZPL of before (stacked lines).
 */
window.labelFreeLayoutCheck = async function labelFreeLayoutCheck() {
  const results = [];
  const ok = (name, pass, detail) => results.push({ name, ok: !!pass, detail: pass ? undefined : detail });
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const waitFor = async (fn, ms = 8000) => { const t = Date.now(); while (Date.now() - t < ms) { const v = fn(); if (v) return v; await sleep(150); } return fn(); };
  const token = (document.querySelector('meta[name="csrf-token"]') || {}).content || '';
  const dry = body => fetch('label-print.php', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest', 'X-CSRF-Token': token }, body: JSON.stringify(Object.assign({ generic: true, dry: true, copies: 1, format: -1 }, body)) }).then(r => r.json());
  document.querySelector('.planned-backdrop')?.remove();
  const item = document.querySelector('[data-print-label-open]');
  ok('the Tools menu has "Print label"', !!item, '');
  if (!item) return { pass: false, results };
  item.click();
  const dialog = await waitFor(() => document.querySelector('.planned-dialog'));
  await waitFor(() => dialog.querySelector('svg'));
  const format = dialog.querySelector('select');
  await waitFor(() => format && format.options.length > 0);
  const formatId = format.value === '' ? -1 : Number(format.value);
  const text = dialog.querySelector('textarea');
  text.value = 'Left one\nRight one';
  text.dispatchEvent(new Event('input', { bubbles: true }));
  await sleep(1200);
  const before = await dry({ format: formatId, custom: 'Left one\nRight one', boxes: false });
  const toggle = dialog.querySelector('[data-label-free] input[type="checkbox"]');
  ok('the dialog has "Place the texts freely"', !!toggle, '');
  if (!toggle) return { pass: false, results };
  if (toggle.checked) { toggle.click(); await sleep(800); }
  toggle.click();
  const rows = () => [...dialog.querySelectorAll('[data-label-free] [data-label-box]')];
  ok('two boxes from the two lines', rows().length === 2, rows().length);
  ok('the text box is hidden while the texts are placed freely', text.closest('label').hidden === true, '');
  const outlines = await waitFor(() => { const o = dialog.querySelectorAll('svg rect[data-label-box]'); return o.length === 2 ? o : null; });
  ok('two dashed outlines in the preview', !!outlines, dialog.querySelectorAll('svg rect[data-label-box]').length);
  if (!outlines) return { pass: false, results };
  // drag the second text to the right and up, by pointer events on its outline
  const svg = dialog.querySelector('svg');
  const o = outlines[1];
  const box = o.getBoundingClientRect();
  const x0 = box.left + 3;
  const y0 = box.top + 3;
  const xInput = () => rows()[1].querySelector('[data-key="x_mm"]');
  const yInput = () => rows()[1].querySelector('[data-key="y_mm"]');
  const startX = Number(xInput().value);
  o.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: x0, clientY: y0, pointerId: 7 }));
  for (let i = 1; i <= 5; i++) o.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: x0 + i * 12, clientY: y0 - i * 2, pointerId: 7 }));
  o.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, clientX: x0 + 60, clientY: y0 - 10, pointerId: 7 }));
  ok('dragging moves x to the right', Number(xInput().value) > startX + 1, `${startX} -> ${xInput().value}`);
  // the second text on the same line as the first
  const y1 = rows()[0].querySelector('[data-key="y_mm"]').value;
  yInput().value = y1;
  yInput().dispatchEvent(new Event('input', { bubbles: true }));
  await sleep(1500);
  const boxes = rows().map(r => ({ text: r.querySelector('input[type="text"]').value, x_mm: Number(r.querySelector('[data-key="x_mm"]').value), y_mm: Number(r.querySelector('[data-key="y_mm"]').value), size_mm: Number(r.querySelector('[data-key="size_mm"]').value) || 0 }));
  const free = await dry({ format: formatId, custom: 'Left one\nRight one', boxes });
  ok('the dry run is in free placement', free.free === true && free.boxes.length === 2, JSON.stringify(free).slice(0, 200));
  // the format's printer offset (offset_x_mm) moves the print, not the preview; any user can read it from a dry run of a text at x = 0
  // (the admin-only formats listing is not needed)
  const probe = await dry({ format: formatId, custom: 'x', boxes: [{ text: 'x', x_mm: 0, y_mm: 0, size_mm: 2 }] });
  const probeX = Number(((probe.zpl.match(/\^FT(\d+),/) || [])[1]));
  const offPx = probe.rotated ? probe.width - probeX : probeX;
  const dpm = free.width / Number(free.width_mm);
  const fts = (free.zpl.match(/\^FT(\d+),(\d+)/g) || []).map(m => m.slice(3).split(',').map(Number));
  boxes.forEach((b, i) => {
    const xd = Math.round(Math.max(0, b.x_mm) * dpm); // a text cannot start left of the label (a format with a negative left margin starts at -0.5)
    const want = free.rotated ? free.width - xd - offPx : xd + offPx;
    ok(`ZPL x of text ${i + 1} is its dragged x (${b.x_mm} mm)`, fts[i] && Math.abs(fts[i][0] - want) <= 1, JSON.stringify({ ft: fts[i], want }));
    ok(`preview outline ${i + 1} is at the same x / y`, Math.abs(free.boxes[i].x - xd) <= 1 && Math.abs(free.boxes[i].y - Math.round(b.y_mm * dpm)) <= 1, JSON.stringify(free.boxes[i]));
  });
  ok('two texts on one line: the same baseline in the ZPL', fts.length === 2 && fts[0][1] === fts[1][1], JSON.stringify(fts));
  const drawn = [...svg.ownerDocument.querySelectorAll('.planned-dialog svg rect[data-label-box]')].map(r => Number(r.getAttribute('x')));
  ok('the outlines drawn in the dialog match the dry run', drawn.length === 2 && drawn.every((x, i) => Math.abs(x - free.boxes[i].x) <= 1), JSON.stringify({ drawn, dry: free.boxes.map(b => b.x) }));
  // add and remove
  [...dialog.querySelectorAll('[data-label-free] button')].find(b => b.textContent === 'Add a text').click();
  ok('Add a text adds a third box', rows().length === 3, rows().length);
  rows()[2].querySelector('button').click();
  ok('removing it leaves two', rows().length === 2, rows().length);
  // the margins are drawn while the texts are placed freely too, also a negative one (its line lies outside the label)
  const frameRect = () => dialog.querySelector('svg rect[data-label-margins]');
  const fr = frameRect();
  ok('free placement: the margin frame is drawn', !!fr, '');
  ok('free placement: the frame is at the margins of the format (also negative ones)', !!fr && free.margins && Math.abs(Number(fr.getAttribute('x')) - free.margins.left) <= 1 && Math.abs(Number(fr.getAttribute('width')) - (free.width - free.margins.left - free.margins.right)) <= 1, JSON.stringify({ x: fr && fr.getAttribute('x'), w: fr && fr.getAttribute('width'), m: free.margins }));
  ok('the preview shows what lies outside the label (overflow visible)', getComputedStyle(dialog.querySelector('svg')).overflow === 'visible', getComputedStyle(dialog.querySelector('svg')).overflow);
  // all four margin lines lie inside the preview panel (also with margins of -10 mm: the drawing gets room for them), in free placement ...
  const panel = () => dialog.querySelector('svg').parentElement;
  const inside = () => { const f = frameRect(); if (!f) return false; const b = f.getBoundingClientRect(); const p = panel().getBoundingClientRect(); return b.left >= p.left && b.right <= p.right && b.top >= p.top && b.bottom <= p.bottom; };
  ok('free placement: all four margin lines are inside the preview panel', inside(), '');
  // wrap: a width puts the words of a text onto several lines; the handle on the outline's right edge is there
  ok('every outline has a wrap handle on its right edge', dialog.querySelectorAll('svg rect[data-label-grip]').length === 2, dialog.querySelectorAll('svg rect[data-label-grip]').length);
  ok('every text has a wrap width input', rows().every(r => r.querySelector('[data-key="w_mm"]')), '');
  const wrapped = await dry({ format: formatId, custom: 'x', boxes: [{ text: 'alpha beta gamma delta epsilon', x_mm: 1, y_mm: 1, size_mm: 2.5, w_mm: 12 }] });
  ok('a wrap width makes several lines in the ZPL', (wrapped.zpl.match(/\^FT/g) || []).length >= 2, (wrapped.zpl || '').slice(0, 200));
  ok('the outline is as wide as the wrap width', wrapped.boxes && wrapped.boxes[0] && Math.abs(wrapped.boxes[0].w - Math.round(12 * wrapped.width / Number(wrapped.width_mm))) <= 1, JSON.stringify(wrapped.boxes));
  const unwrapped = await dry({ format: formatId, custom: 'x', boxes: [{ text: 'alpha beta', x_mm: 1, y_mm: 1, size_mm: 2.5, w_mm: 0 }] });
  ok('no wrap width and it fits = one line', (unwrapped.zpl.match(/\^FT/g) || []).length === 1, '');
  const edge = await dry({ format: formatId, custom: 'x', boxes: [{ text: 'one two three four five six seven eight nine ten', x_mm: 1, y_mm: 1, size_mm: 2.5, w_mm: 0 }] });
  ok('no wrap width and too long = wraps at the right edge of the label', (edge.zpl.match(/\^FT/g) || []).length >= 2, (edge.zpl || '').slice(0, 200));
  // off again: exactly the label of before
  toggle.click();
  await sleep(300);
  const after = await dry({ format: formatId, custom: 'Left one\nRight one', boxes: false });
  ok('turned off: the stacked label is unchanged (same ZPL)', after.zpl === before.zpl && after.free === false, '');
  ok('turned off: the text box is back', text.closest('label').hidden === false, '');
  await sleep(1200);
  ok('stacked mode: all four margin lines are inside the preview panel', inside(), '');
  // ... and when the left and top lines are dragged far outside the label (clamped to -10 mm), in the stacked mode and then in free placement
  const dragFar = (line, dx, dy) => { const b = line.getBoundingClientRect(); const x = b.left + b.width / 2; const y = b.top + b.height / 2; line.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: x, clientY: y, pointerId: 9 })); line.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: x + dx, clientY: y + dy, pointerId: 9 })); line.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, clientX: x + dx, clientY: y + dy, pointerId: 9 })); };
  const lines4 = () => [...dialog.querySelectorAll('svg line')];
  dragFar(lines4()[0], -400, 0);
  await sleep(1500);
  dragFar(lines4()[2], 0, -400);
  await sleep(1500);
  ok('the drag took: left and top are -10.0 mm', /bottom: -10\.0 \/ -10\.0 \//.test(panel().textContent), panel().textContent.slice(-90));
  ok('left and top dragged to -10 mm: the frame is still inside the preview panel', inside(), '');
  toggle.click();
  await sleep(1800);
  ok('free placement with those margins: all four lines are inside the preview panel', inside(), '');
  toggle.click();
  await sleep(800);
  ok('text is not clipped at the label edge (visible outside the white part)', !dialog.querySelector('svg [clip-path]') && !dialog.querySelector('svg clipPath'), '');
  ok('stacked mode: the margin frame and its four drag handles are drawn', !!frameRect() && dialog.querySelectorAll('svg line').length === 4, dialog.querySelectorAll('svg line').length);
  document.querySelector('.planned-backdrop')?.remove();
  return { pass: results.every(r => r.ok), results };
};
