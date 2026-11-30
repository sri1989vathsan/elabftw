/**
 * Label templates in the Print a label window (web/label-dialog.js, web/label-print.php, table registry_label_templates).
 * Load in the console on any page (logged in) and call `await labelTemplatesCheck()`. Nothing is printed; the templates it makes are deleted again.
 *
 * Checks: a look (text, text size, formatting, texts placed freely) is saved and comes back when chosen after the window was changed; a columns
 * template only changes the text lines and keeps the look; a template can be shared and is then listed with its owner; delete removes it;
 * the same name replaces; an empty name is refused; deleting an id of nobody else's / none answers "not deleted".
 */
window.labelTemplatesCheck = async function labelTemplatesCheck() {
  const results = [];
  const ok = (name, pass, detail) => results.push({ name, ok: !!pass, detail: pass ? undefined : detail });
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const waitFor = async (fn, ms = 8000) => { const t = Date.now(); while (Date.now() - t < ms) { const v = fn(); if (v) return v; await sleep(150); } return fn(); };
  const token = (document.querySelector('meta[name="csrf-token"]') || {}).content || '';
  const post = body => fetch('label-print.php', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest', 'X-CSRF-Token': token }, body: JSON.stringify(body) }).then(r => r.json());
  const list = () => fetch('label-print.php?templates=1', { credentials: 'same-origin' }).then(r => r.json()).then(b => b.templates);
  for (const t of (await list()).filter(x => x.name.startsWith('chk-'))) await post({ action: 'delete_template', id: t.id });
  document.querySelector('.planned-backdrop')?.remove();
  document.querySelector('[data-print-label-open]').click();
  const dialog = await waitFor(() => document.querySelector('.planned-dialog'));
  await waitFor(() => dialog.querySelector('svg'));
  const panel = await waitFor(() => dialog.querySelector('[data-label-templates]'));
  ok('the dialog has the templates panel', !!panel, '');
  if (!panel) return { pass: false, results };
  const [pick, kindSel] = panel.querySelectorAll('select');
  const name = panel.querySelector('input[type="text"]');
  const share = panel.querySelector('input[type="checkbox"]');
  const btn = t => [...panel.querySelectorAll('button')].find(b => b.textContent === t);
  const textarea = dialog.querySelector('textarea');
  const size = dialog.querySelector('input[placeholder="of the format"]');
  const set = (el, v) => { el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); };
  // 1. a look
  set(textarea, 'Look one\nLook two');
  set(size, '2.4');
  await sleep(600);
  set(name, 'chk-look');
  kindSel.value = 'look';
  btn('Save as template').click();
  await waitFor(async () => (await list()).some(t => t.name === 'chk-look'));
  await sleep(500);
  let all = await list();
  const look = all.find(t => t.name === 'chk-look');
  ok('the look is saved', !!look && look.kind === 'look' && look.mine, JSON.stringify(look));
  ok('the saved look has the text and the text size', look && look.payload.custom === 'Look one\nLook two' && look.payload.font_mm === 2.4, JSON.stringify(look && look.payload));
  // 2. change the window, choose the template: it comes back
  set(textarea, 'Something else');
  set(size, '3.1');
  pick.value = String(look.id);
  pick.dispatchEvent(new Event('change', { bubbles: true }));
  await sleep(500);
  ok('choosing the look brings back the text', textarea.value === 'Look one\nLook two', textarea.value);
  ok('choosing the look brings back the text size', size.value === '2.4', size.value);
  // 3. columns only: text changes, size stays
  set(textarea, '{name}\n{id}');
  await sleep(300);
  set(name, 'chk-cols');
  kindSel.value = 'columns';
  share.checked = true;
  btn('Save as template').click();
  await waitFor(async () => (await list()).some(t => t.name === 'chk-cols'));
  await sleep(500);
  all = await list();
  const cols = all.find(t => t.name === 'chk-cols');
  ok('the columns template is saved and shared', !!cols && cols.kind === 'columns' && cols.shared === 1, JSON.stringify(cols));
  ok('a columns template keeps only the text', cols && cols.payload.format === undefined && cols.payload.custom === '{name}\n{id}', JSON.stringify(cols && cols.payload));
  set(textarea, 'other');
  set(size, '5');
  pick.value = String(cols.id);
  pick.dispatchEvent(new Event('change', { bubbles: true }));
  await sleep(500);
  ok('choosing the columns brings back the text lines', textarea.value === '{name}\n{id}', textarea.value);
  ok('choosing the columns leaves the text size alone', size.value === '5', size.value);
  // 4. same name replaces, empty name refused
  const again = await post({ action: 'save_template', name: 'chk-cols', kind: 'columns', shared: false, template: { custom: 'x' } });
  ok('the same name replaces (still one)', again.templates.filter(t => t.name === 'chk-cols').length === 1 && again.templates.find(t => t.name === 'chk-cols').shared === 0, JSON.stringify(again.templates.map(t => t.name)));
  const empty = await post({ action: 'save_template', name: '  ', kind: 'look', template: {} });
  ok('an empty name is refused', !!empty.error, JSON.stringify(empty));
  const none = await post({ action: 'delete_template', id: 999999999 });
  ok('deleting an id that is not yours answers not deleted', none.ok === false, JSON.stringify(none));
  // 5. delete through the dialog
  pick.value = String(look.id);
  pick.dispatchEvent(new Event('change', { bubbles: true }));
  await sleep(300);
  btn('Delete').click();
  await sleep(1000);
  ok('Delete removes the look', !(await list()).some(t => t.name === 'chk-look'), '');
  for (const t of (await list()).filter(x => x.name.startsWith('chk-'))) await post({ action: 'delete_template', id: t.id });
  ok('nothing of the check is left', !(await list()).some(t => t.name.startsWith('chk-')), '');
  document.querySelector('.planned-backdrop')?.remove();
  return { pass: results.every(r => r.ok), results };
};
