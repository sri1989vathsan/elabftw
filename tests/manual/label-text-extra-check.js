/**
 * "Extra text width" of a label format (web/label-print.php, column registry_label_formats.text_extra_mm, field in the format editor).
 * Load in the console on any page (logged in) and call `await labelTextExtraCheck()`. Nothing is printed (dry run); nothing is saved.
 *
 * Checks: with a long line, more extra text width puts more characters on the first row (it wraps later); 0 equals the label of before;
 * the value is limited to 0..40 mm; a negative right margin of the same size gives the same wrapping as the extra width.
 */
window.labelTextExtraCheck = async function labelTextExtraCheck() {
  const results = [];
  const ok = (name, pass, detail) => results.push({ name, ok: !!pass, detail: pass ? undefined : detail });
  const token = (document.querySelector('meta[name="csrf-token"]') || {}).content || '';
  const run = design => fetch('label-print.php', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest', 'X-CSRF-Token': token }, body: JSON.stringify({ sample: true, dry: true, copies: 1, custom: '', format: -1, design: Object.assign({ width_mm: 33, height_mm: 15, margin_mm: 0, margin_left_mm: 0, margin_top_mm: 1, margin_right_mm: 0, margin_bottom_mm: 3, font_mm: 3, qr: false, lines: 'abcdefghij klmnopqrst uvwxyz0123 456789' }, design) }) }).then(r => r.json());
  const firstRow = a => ((a.lines && a.lines[0]) || '').length;
  const rowsOf = a => (a.elements || []).filter(e => e.type === 'text').map(e => e.text);
  const base = await run({});
  const wide = await run({ text_extra_mm: 8 });
  const same0 = await run({ text_extra_mm: 0 });
  const rows = a => rowsOf(a).length;
  ok('the dry run answers with elements', Array.isArray(base.elements) && base.elements.length > 0, JSON.stringify(base).slice(0, 120));
  const w = a => rowsOf(a).map(t => t.length).join(',');
  ok('extra width 8 mm lets the first row hold more characters', rowsOf(wide)[0].length > rowsOf(base)[0].length, w(base) + ' vs ' + w(wide));
  ok('extra width 0 is the label of before', w(same0) === w(base), w(base) + ' vs ' + w(same0));
  const neg = await run({ margin_right_mm: -8 });
  ok('a negative right margin of -8 mm wraps like extra width 8 mm', w(neg) === w(wide), w(neg) + ' vs ' + w(wide));
  const huge = await run({ text_extra_mm: 500 });
  const cap = await run({ text_extra_mm: 40 });
  ok('extra width is limited to 40 mm', w(huge) === w(cap), w(huge) + ' vs ' + w(cap));
  const minus = await run({ text_extra_mm: -5 });
  ok('a negative extra width counts as 0', w(minus) === w(base), w(minus) + ' vs ' + w(base));
  const bad = results.filter(r => !r.ok);
  console.table(results);
  return { pass: bad.length === 0, passed: results.length - bad.length, total: results.length, failed: bad };
};
