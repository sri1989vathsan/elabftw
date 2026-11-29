/**
 * The column of scroll buttons (#scrollButtons) does not lie on an HTML tool opened in the right sidebar.
 * Load in the console on an entry page (logged in, a tool installed and enabled) and call `await htmlToolScrollButtonsCheck()`.
 * Opens the first tool of the HTML tools panel, checks that the buttons end left of the tool's edge, closes it again.
 */
window.htmlToolScrollButtonsCheck = async function htmlToolScrollButtonsCheck() {
  const results = [];
  const ok = (name, pass, detail) => results.push({ name, ok: !!pass, detail: pass ? undefined : detail });
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const buttons = document.getElementById('scrollButtons');
  ok('the scroll buttons exist (wide window)', !!buttons && getComputedStyle(buttons).display !== 'none', '');
  if (!buttons) return { pass: false, results };
  const tab = document.querySelector('[data-action="toggle-sidepanel"][data-target="html-tools"], #htmlToolsToggle');
  if (tab) tab.click();
  await sleep(1500);
  const launch = document.querySelector('#htmlToolsList [data-tool-id], #htmlToolsList button, #htmlToolsList a');
  ok('a tool is listed', !!launch, '');
  if (!launch) return { pass: false, results };
  launch.click();
  await sleep(1500);
  const workspace = document.getElementById('htmlToolWorkspace');
  ok('the tool opens in the sidebar', workspace && !workspace.hidden, '');
  if (!workspace || workspace.hidden) return { pass: false, results };
  const kids = [...buttons.querySelectorAll('.scroll-button')].map(b => b.getBoundingClientRect()).filter(r => r.width > 0);
  const left = workspace.getBoundingClientRect().left;
  ok('every scroll button ends left of the tool', kids.length > 0 && kids.every(r => r.right <= left + 1), JSON.stringify({ left, rights: kids.map(r => Math.round(r.right)) }));
  document.querySelector('#htmlToolWorkspace [data-action="close-html-tool"], #htmlToolWorkspaceClose')?.click();
  return { pass: results.every(r => r.ok), results };
};
