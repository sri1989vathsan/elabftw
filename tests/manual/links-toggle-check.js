/**
 * The Links heading of an entry (src/templates/links.html) closes and opens the whole Links section with everything inside it.
 * Open an entry (edit or view page, logged in) and call `await linksToggleCheck()`. Section state is put back afterwards; nothing is saved.
 */
window.linksToggleCheck = async function linksToggleCheck() {
  const results = [];
  const ok = (name, pass, detail) => results.push({ name, ok: !!pass, detail: pass ? undefined : detail });
  const head = document.querySelector("h3[aria-controls='linksDiv']");
  const body = document.getElementById('linksDiv');
  ok('the page has the Links heading and section', !!head && !!body, '');
  if (!head || !body) return { pass: false, results };
  const info = head.nextElementSibling;
  const subs = Array.from(body.querySelectorAll("h4[data-action='toggle-next']"));
  const was = { hidden: body.hidden, subs: subs.map(h => h.getAttribute('aria-expanded')) };
  if (body.hidden) head.click();
  ok('open: the section is visible', !body.hidden, '');
  // leave one sub-group closed and the rest open, as in the report
  if (subs[0]) subs[0].click();
  const subState = subs.map(h => h.getAttribute('aria-expanded'));
  head.click();
  ok('click Links: the whole section is hidden', body.hidden, 'linksDiv still shown');
  ok('click Links: the heading says closed', head.getAttribute('aria-expanded') === 'false', head.getAttribute('aria-expanded'));
  ok('click Links: the i button stays visible', !info || !info.hidden, 'the i button was hidden instead');
  ok('click Links: the sub-groups keep their own state', JSON.stringify(subs.map(h => h.getAttribute('aria-expanded'))) === JSON.stringify(subState), '');
  head.click();
  ok('click again: the section is back', !body.hidden, '');
  // put everything back
  if (subs[0]) subs[0].click();
  if (body.hidden !== was.hidden) head.click();
  return { pass: results.every(r => r.ok), results };
};
