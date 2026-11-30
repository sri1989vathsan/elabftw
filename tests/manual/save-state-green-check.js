/**
 * The "Saved" badge of an entry (#entitySaveState, src/scss/main.scss) is green when saved, grey while it has unsaved changes; the Save button is green only while unsaved.
 * Open an entry (view or edit page, logged in) and call `await saveStateGreenCheck()`. Nothing is saved or changed in the entry.
 */
window.saveStateGreenCheck = async function saveStateGreenCheck() {
  const results = [];
  const ok = (name, pass, detail) => results.push({ name, ok: !!pass, detail: pass ? undefined : detail });
  const badge = document.getElementById('entitySaveState');
  ok('the page has the save badge', !!badge, '');
  if (!badge) return { pass: false, results };
  // read any css colour (rgb(), color(srgb ...)) as r, g, b, alpha through a canvas pixel; transitions are switched off so the end colour is read at once
  const off = document.createElement('style');
  off.textContent = '#entityToolbar *, #entitySaveState { transition: none !important; }';
  document.head.append(off);
  const px = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
  const toRgba = css => { px.clearRect(0, 0, 1, 1); px.fillStyle = '#000'; px.fillStyle = css; px.fillRect(0, 0, 1, 1); return Array.from(px.getImageData(0, 0, 1, 1).data); };
  const rgb = () => toRgba(getComputedStyle(badge).color);
  const green = ([r, g, b, a]) => a > 0 && g > r + 30 && g > b + 30;
  const before = badge.dataset.state;
  document.dispatchEvent(new CustomEvent('elabftw-save-state', { detail: { state: 'saved' } }));
  ok('saved: the badge is green', green(rgb()), getComputedStyle(badge).color);
  document.dispatchEvent(new CustomEvent('elabftw-save-state', { detail: { state: 'unsaved' } }));
  ok('unsaved: the badge is not green', !green(rgb()), getComputedStyle(badge).color);
  const saveBtn = document.querySelector("[data-action='update-entity-body']:not([data-redirect])");
  if (saveBtn) {
    const bg = () => toRgba(getComputedStyle(saveBtn).backgroundColor);
    document.dispatchEvent(new CustomEvent('elabftw-save-state', { detail: { state: 'unsaved' } }));
    ok('unsaved: the Save button is green', green(bg()), getComputedStyle(saveBtn).backgroundColor);
    document.dispatchEvent(new CustomEvent('elabftw-save-state', { detail: { state: 'saved' } }));
    ok('saved: the Save button is not green (quiet)', !green(bg()), getComputedStyle(saveBtn).backgroundColor);
  }
  document.dispatchEvent(new CustomEvent('elabftw-save-state', { detail: { state: before || 'saved' } }));
  off.remove();
  const bad = results.filter(r => !r.ok);
  console.table(results);
  return { pass: bad.length === 0, passed: results.length - bad.length, total: results.length, failed: bad };
};
