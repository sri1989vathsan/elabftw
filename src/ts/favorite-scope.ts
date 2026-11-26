/**
 * Fork-only: the "Mine / Everyone" scope of the Search side panel (templates/favorite-scope.html).
 *
 * "Mine" (the default on every page load, nothing is remembered) searches only the entries the user owns. "Everyone" removes the owner filter
 * (API scope=3), optionally keeping one person (owner=ID). The server still applies its read permissions to every result, so Everyone never
 * shows more than the user may read. Only the side panel is affected: the list pages and their filters are not touched.
 * The state lives in the page itself (aria-pressed of the two buttons, the value of the person select), so the two FavoriteFilters instances
 * of a page share it.
 */
const ROOT = '[data-favorite-scope]';

const root = (): HTMLElement | null => document.querySelector<HTMLElement>(ROOT);

export function isEveryone(): boolean {
  return root()?.querySelector('[data-scope="everyone"]')?.getAttribute('aria-pressed') === 'true';
}

/** The owner picked in the person select ('' = all people). */
function person(): string {
  return root()?.querySelector<HTMLSelectElement>('[data-favorite-scope-person]')?.value ?? '';
}

/** Adds the scope (and the chosen person) to the query of a search request of the side panel. */
export function applyScopeParams(params: URLSearchParams): void {
  if (!root()) return;
  // A request that already covers the whole team (scope 3, e.g. a shared target) is left alone: Mine must not hide shared entries
  const shared = params.get('scope') === '3';
  markSharedScope(shared);
  if (shared) return;
  if (!isEveryone()) {
    params.set('scope', '1');
    return;
  }
  params.set('scope', '3');
  const owner = person();
  if (owner && !params.has('owner')) params.set('owner', owner);
}

function updateNote(): void {
  const note = document.querySelector<HTMLElement>('[data-favorite-scope-note]');
  const select = document.querySelector<HTMLSelectElement>('[data-favorite-scope-person]');
  if (!note || !select) return;
  const everyone = isEveryone();
  const shared = root()?.dataset.sharedTarget === '1';
  select.toggleAttribute('hidden', !everyone || shared);
  if (shared) {
    note.textContent = 'These entries are shared: the whole team is searched.';
  } else if (!everyone) {
    note.textContent = 'Showing only your own entries.';
  } else if (person()) {
    note.textContent = `Showing ${select.selectedOptions[0]?.textContent?.trim() ?? 'this person'}'s entries that you may read.`;
  } else {
    note.textContent = 'Showing everyone\'s entries that you may read.';
  }
}

/** A search target whose entries are shared by the whole team ignores Mine; the status line says so. */
function markSharedScope(shared: boolean): void {
  const el = root();
  if (!el || (el.dataset.sharedTarget === '1') === shared) return;
  el.dataset.sharedTarget = shared ? '1' : '0';
  updateNote();
}

/** Fills the person select from the owner options of the manage panel (loaded lazily); keeps the current choice. */
export function fillPeople(): void {
  const select = document.querySelector<HTMLSelectElement>('[data-favorite-scope-person]');
  const source = document.getElementById('favoriteFilterOwnerOptions');
  if (!select || !source) return;
  const current = select.value;
  Array.from(select.querySelectorAll('option[data-person]')).forEach(option => option.remove());
  source.querySelectorAll<HTMLOptionElement>('option[value^="owner:all:"]').forEach(option => {
    const added = document.createElement('option');
    added.value = option.value.replace('owner:all:', '');
    added.textContent = option.textContent?.trim() ?? '';
    added.dataset.person = '1';
    select.append(added);
  });
  select.value = current;
  updateNote();
}

/** Wires the control once per page; onChange runs the search again. */
export function bindScope(onChange: () => void): void {
  const el = root();
  if (!el || el.dataset.scopeReady) return;
  el.dataset.scopeReady = '1';
  el.querySelectorAll<HTMLButtonElement>('[data-scope]').forEach(button => {
    button.addEventListener('click', () => {
      el.querySelectorAll<HTMLButtonElement>('[data-scope]').forEach(other => {
        const on = other === button;
        other.classList.toggle('active', on);
        other.setAttribute('aria-pressed', on ? 'true' : 'false');
      });
      updateNote();
      onChange();
    });
  });
  el.querySelector('[data-favorite-scope-person]')?.addEventListener('change', () => {
    updateNote();
    onChange();
  });
  fillPeople();
}
