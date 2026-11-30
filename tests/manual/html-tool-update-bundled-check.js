/**
 * "Update to the bundled version" in the HTML tools list (Administration, sysadmin only; src/Models/HtmlTools.php updateToBundled()).
 * Load in the console on the admin page (sysconfig.php, logged in as sysadmin) and call `await htmlToolUpdateBundledCheck()`.
 * It overwrites the HTML of the installed Transfection tool with the shipped one (test stack only: an old uploaded copy is replaced).
 *
 * Checks: a tool named like a bundled one has bundled_key and a button in the list; a tool with another name has neither; the update keeps id,
 * name and on/off; afterwards the served HTML equals the shipped one (it has the plasmid add button); a tool with no bundled version is refused.
 */
window.htmlToolUpdateBundledCheck = async function htmlToolUpdateBundledCheck() {
  const results = [];
  const ok = (name, pass, detail) => results.push({ name, ok: !!pass, detail: pass ? undefined : detail });
  const token = (document.querySelector('meta[name="csrf-token"]') || {}).content || '';
  const api = (method, url, body) => fetch(url, { method, credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest', 'X-CSRF-Token': token }, body: body ? JSON.stringify(body) : undefined });
  const tools = await (await api('GET', 'api/v2/html_tools')).json();
  const tf = tools.filter(t => t.bundled_key === 'transfection');
  ok('a Transfection tool carries bundled_key', tf.length > 0, JSON.stringify(tools.map(t => [t.name, t.bundled_key])));
  if (!tf.length) return { pass: false, results };
  const t = tf[0];
  const other = tools.find(x => !x.bundled_key);
  const rows = [...document.querySelectorAll('#htmlToolsAdminList tr')];
  const withBtn = rows.filter(r => r.querySelector('.html-tool-update-bundled')).length;
  ok('the list has an update button for every bundled-named tool', withBtn === tools.filter(x => x.bundled_key).length, withBtn);
  const r = await api('PATCH', `api/v2/html_tools/${t.id}`, { update_to_bundled: true });
  const after = await r.json();
  ok('the update is accepted', r.ok, r.status);
  ok('id, name and on/off are kept', after.id === t.id && after.name === t.name && after.enabled === t.enabled, JSON.stringify(after));
  const served = await (await fetch(t.launch_url, { credentials: 'same-origin' })).text();
  ok('the served HTML has the plasmid add button', served.includes('plasmid-add'), served.length);
  if (other) {
    const bad = await api('PATCH', `api/v2/html_tools/${other.id}`, { update_to_bundled: true });
    ok('a tool with no bundled version is refused', !bad.ok, bad.status);
  }
  return { pass: results.every(x => x.ok), results };
};
