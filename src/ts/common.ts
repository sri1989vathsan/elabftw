/**
 * @author Nicolas CARPi @ Deltablot
 * @copyright 2012 Nicolas CARPi
 * @see https://www.elabftw.net Official website
 * @license AGPL-3.0
 * @package elabftw
 */
import { capColourPicker } from './cap-colours';
import $ from 'jquery';
import { ApiC } from './api';
import { Malle, InputType } from '@deltablot/malle';
import type { SelectOptions } from '@deltablot/malle';
import 'bootstrap/js/src/modal.js';
import Heartbeat from './Heartbeat.class';
import ScrollButtons from './ScrollButtons.class';
import FavoriteFilters from './FavoriteFilters.class';
import FoldersPanel from './FoldersPanel.class';
import TocPanel from './TocPanel.class';
import HtmlToolsPanel from './HtmlToolsPanel.class';
import CalendarActivity from './CalendarActivity.class';
import CommandPalette from './CommandPalette.class';
import { clearLocalStorage, rememberLastSelected, selectLastSelected } from './localStorage';
import {
  adjustHiddenState,
  clearForm,
  collectForm,
  escapeExtendedQuery,
  generateMetadataLink,
  handleReloads,
  getInput,
  getSafeElementById,
  getRandomColor,
  listenTrigger,
  makeSortableGreatAgain,
  mkSpin,
  mkSpinStop,
  permissionsToJson,
  relativeMoment,
  reloadElements,
  replaceWithTitle,
  toggleEditCompound,
  toggleGrayClasses,
  toggleIcon,
  TomSelect,
  updateEntityBody,
  updateCatStat,
  makeMalleableColumnsGreatAgain, rebuildTomSelectOptions,
  mountRors,
  mountOrdersAutoArchiveRules,
  initPermissionsTomSelects,
  PERMISSION_SELECT_IDS,
  reloadEntitiesShow,
} from './misc';
import i18next from './i18n';
import { Metadata } from './Metadata.class';
import { DateTime } from 'luxon';
import { Action, EntityType, Model, LinkSubModel, SingularEntityType } from './interfaces';
import type { MathJaxObject } from '@mathjax/src/js/components/startup.js';
declare const MathJax: MathJaxObject;
import 'bootstrap-markdown-fa5/js/bootstrap-markdown';
import 'bootstrap-markdown-fa5/locale/bootstrap-markdown.de.js';
import 'bootstrap-markdown-fa5/locale/bootstrap-markdown.es.js';
import 'bootstrap-markdown-fa5/locale/bootstrap-markdown.fr.js';
import 'bootstrap-markdown-fa5/locale/bootstrap-markdown.it.js';
import 'bootstrap-markdown-fa5/locale/bootstrap-markdown.ja.js';
import 'bootstrap-markdown-fa5/locale/bootstrap-markdown.kr.js';
import 'bootstrap-markdown-fa5/locale/bootstrap-markdown.nl.js';
import 'bootstrap-markdown-fa5/locale/bootstrap-markdown.pl.js';
import 'bootstrap-markdown-fa5/locale/bootstrap-markdown.ptBR.js';
import 'bootstrap-markdown-fa5/locale/bootstrap-markdown.ru.js';
import 'bootstrap-markdown-fa5/locale/bootstrap-markdown.sl.js';
import 'bootstrap-markdown-fa5/locale/bootstrap-markdown.sv.js';
import 'bootstrap-markdown-fa5/locale/bootstrap-markdown.zh.js';
import { notify } from './notify';
import TableSorting from './TableSorting.class';
import { KeyboardShortcuts } from './KeyboardShortcuts.class';
import JsonEditorHelper from './JsonEditorHelper.class';
import { Counter } from './Counter.class';
import { getEditor } from './Editor.class';
import Todolist from './Todolist.class';
import { entity } from './getEntity';
import { get, on } from './handlers';
import Tab from './Tab.class';
import { installRichContentCopy, removeLegacyTableCollapse } from './ClipboardContent';
import { core } from './core';
import { get as getFromSvelte } from 'svelte/store';
import { writable } from 'svelte/store';
import { applyTheme, isThemeVariant, updateThemeControls } from './theme';
import { mount } from 'svelte';
import './mention-keys';
import { askConfirm } from './confirm-dialog';
import { initBackToLink } from './back-to-link';
import { initWhatsNewPopup } from './whats-new-popup';
import { installPopupWheelLock } from './popup-wheel-lock';
import PrimaryColorPicker from './components/PrimaryColorPicker.svelte';

// we need to extend the interface from malle to add more properties
interface Status extends SelectOptions {
  id: number;
  color: string;
  title: string;
  is_current_team: number;
}

export const selectedEntities = writable<string[]>([]);

// only on entity page
const pageMode = new URLSearchParams(document.location.search).get('mode');

const getSingularEntryTypeFromEntityType = (entity: EntityType): SingularEntityType => {
  switch (entity) {
  case EntityType.Experiment:
    return SingularEntityType.Experiment;
    break;
  case EntityType.Item:
    return SingularEntityType.Item;
    break;
  case EntityType.Inventory:
    return SingularEntityType.Inventory;
  case EntityType.ItemType:
    return SingularEntityType.ItemType;
    break;
  case EntityType.Template:
    return SingularEntityType.Template;
    break;
  default:
    return SingularEntityType.Other;
  }
};

// Listen for this event to populate the modal text dynamically.
// On view/edit pages, use the current entity id,
// on the show page, get the item id of all checked boxes.
on('toggle-modal', (el: HTMLElement) => {
  if (el.matches('[data-target="deleteSelectedEntitiesModal"]')) {
    let checked = [];
    if (pageMode == 'view' || pageMode == 'edit') {
      checked.push(entity.id);
    } else {
      checked = getFromSvelte(selectedEntities);
      if (checked.length === 0) {
        notify.error('nothing-selected');
        return;
      }
    }
    const count = checked.length;
    const modalSelector = `#${el.dataset.target}`;
    const deleteMsg = document.getElementById('deleteEntityMessage');
    const deleteButton = document.getElementById('deleteSelectedEntitiesButton') as HTMLButtonElement;
    const entityName = document.getElementById('pageTitle')?.textContent?.trim().toLowerCase() ?? '';
    const entryName = getSingularEntryTypeFromEntityType(entity.type);
    const translatedEntryName = i18next.t(entryName.replace('_', '-')).toLowerCase();

    if (count == 1) {
      deleteMsg.textContent = i18next.t('info-deleted-entry', {entry: (translatedEntryName)});
    } else {
      deleteMsg.textContent = i18next.t('info-deleted-entries', {count: count, entity: entityName});
    }

    deleteButton.disabled = true;
    showModalAndFocusFirstInput(modalSelector);
    setTimeout(() => deleteButton.disabled = false, 2000);
  }
});

on('delete-selected-entities', async () => {
  if (pageMode == 'view' || pageMode == 'edit') {
    await ApiC.delete(`${entity.type}/${entity.id}`, { notifOnSaved:0 });
    sessionStorage.setItem('flash_deleted', i18next.t('delete_success'));
    window.location.href = window.location.pathname;
    return;
  }
  const checked = getFromSvelte(selectedEntities);
  if (checked.length === 0) {
    notify.error('nothing-selected');
    return;
  }
  // perform deletes
  const deletes = checked.map(id =>
    ApiC.delete(`${entity.type}/${id}`, { notifOnSaved:0 }),
  );
  Promise.all(deletes).then(() => {
    notify.success(i18next.t('delete_success'));
    reloadEntitiesShow();
  });
});

// code to hide navbar on scroll down, and show it on scroll up.
const root = document.documentElement;
const navbar = document.getElementById('main-navbar');
const entityStickyToolbar = document.getElementById('entityToolbar');

if (navbar) {
  navbar.classList.toggle('has-entity-toolbar', Boolean(entityStickyToolbar));
  let navbarHeight = navbar.offsetHeight;
  let entityToolbarHeight = entityStickyToolbar?.offsetHeight ?? 0;
  let lastScroll = Math.max(0, window.scrollY);
  let accumulatedScroll = 0;
  let ticking = false;
  let isNavbarHidden = false;
  const directionThreshold = 8;

  const applyStickyHeaderState = (): void => {
    const visibleNavbarHeight = isNavbarHidden ? 0 : navbarHeight;
    navbar.classList.toggle('hidden', isNavbarHidden);
    // The entity save/back toolbar stays visible even while the plain navbar
    // hides on scroll-down: losing one-click access to Save while reviewing
    // a long document is worse than the vertical space it costs. It just
    // docks higher — top: var(--navbar-height) on .sticky-toolbar already
    // tracks that — instead of disappearing along with the navbar.
    root.style.setProperty('--navbar-height', `${visibleNavbarHeight}px`);
    root.style.setProperty('--sticky-navbar-height', `${visibleNavbarHeight}px`);
    root.style.setProperty('--toolbar-height', `${entityToolbarHeight}px`);
    // TinyMCE's own sticky toolbar offset (how far from the viewport top it
    // docks) is otherwise computed once at editor init and never updated,
    // so it goes stale the moment the navbar hides/shows and causes a jump
    // right as the toolbar reaches sticky range. Let any active editor
    // recompute it live.
    window.dispatchEvent(new CustomEvent('elabftw-sticky-offset-changed', {
      detail: { offset: visibleNavbarHeight + entityToolbarHeight },
    }));
  };

  const measureStickyHeaders = (): void => {
    navbarHeight = navbar.offsetHeight;
    entityToolbarHeight = entityStickyToolbar?.offsetHeight ?? 0;
    applyStickyHeaderState();
  };

  measureStickyHeaders();
  const stickyHeaderObserver = new ResizeObserver(measureStickyHeaders);
  stickyHeaderObserver.observe(navbar);
  if (entityStickyToolbar) stickyHeaderObserver.observe(entityStickyToolbar);

  window.addEventListener('scroll', () => {
    if (ticking) {
      return;
    }

    ticking = true;

    window.requestAnimationFrame(() => {
      const currentScroll = Math.max(0, window.scrollY);
      const delta = currentScroll - lastScroll;
      if ((delta > 0 && accumulatedScroll < 0) || (delta < 0 && accumulatedScroll > 0)) {
        accumulatedScroll = 0;
      }
      accumulatedScroll += delta;

      let shouldHide = isNavbarHidden;
      if (currentScroll === 0 || accumulatedScroll <= -directionThreshold) {
        shouldHide = false;
      } else if (accumulatedScroll >= directionThreshold) {
        // An open dropdown (e.g. "More") that is taller than the viewport has
        // to be scrolled to reach its lower items; hiding the navbar then
        // would take the menu away mid-scroll. It hides again on the next
        // scroll after the dropdown closes.
        shouldHide = !navbar.querySelector('.dropdown-menu.show');
        if (!shouldHide) {
          accumulatedScroll = 0;
        }
      }

      if (shouldHide !== isNavbarHidden) {
        isNavbarHidden = shouldHide;
        applyStickyHeaderState();
        accumulatedScroll = 0;
      }

      lastScroll = currentScroll;
      ticking = false;
    });
  }, { passive: true });
}

// Priority navigation for the main menu bar: the logo/home icon and the
// create/notifications/help/user-menu icons always stay visible; the links
// in between (#navbar-primary-nav) are hidden one at a time, starting from
// the end, as soon as they'd stop fitting on one row, and reappear the same
// way as room reopens -- on load and on every resize. A hidden item is
// never moved out of #navbar-primary-nav (re-parenting a live Bootstrap
// dropdown broke its Popper-based positioning the first time this was
// tried -- once shown while re-parented it stayed mispositioned even after
// being moved back). Instead the "More" dropdown lists plain placeholder
// links for whichever items are currently hidden.
(function initPriorityNav(): void {
  const primaryNav = document.getElementById('navbar-primary-nav');
  const moreItem = document.getElementById('navbarMoreItem');
  const overflowMenu = document.getElementById('navbar-overflow-menu');
  if (!primaryNav || !moreItem || !overflowMenu) {
    return;
  }

  // Snapshot the collapsible items in their original order once -- each one
  // stays exactly here in the DOM for good; only its own display and its
  // placeholder's presence in the overflow menu change afterwards.
  const items = Array.from(primaryNav.children).filter(
    (el): el is HTMLElement => el instanceof HTMLElement && el.id !== 'navbarMoreItem',
  );
  if (items.length === 0) {
    return;
  }

  // Measure intrinsic widths again after resize/font loading. Measuring
  // hidden or flex-shrunk items underestimates the space their text needs.
  let widths: number[] | null = null;
  let moreWidth = 0;
  const outerWidth = (item: HTMLElement): number => {
    const style = getComputedStyle(item);
    return item.getBoundingClientRect().width
      + (parseFloat(style.marginLeft) || 0) + (parseFloat(style.marginRight) || 0);
  };

  const measure = (): void => {
    for (const item of items) {
      item.style.display = '';
    }
    moreItem.style.display = 'none';
    widths = items.map(outerWidth);
    moreItem.style.display = '';
    moreWidth = outerWidth(moreItem);
    moreItem.style.display = 'none';
  };

  const makeDivider = (): HTMLElement => {
    const divider = document.createElement('div');
    divider.className = 'dropdown-divider';
    return divider;
  };

  // A hidden item that's a plain link (Project management/Orders/Team/
  // Feedback) becomes an identical link in the "More" menu. One that's a
  // dropdown itself (Experiments/Resources/Tools/Links/Scheduler) used to
  // collapse to a single placeholder link (data-overflow-href on its
  // toggle, set in head.html) rather than nesting a second live dropdown
  // inside this one -- but that silently threw away every item inside it
  // except whichever one the placeholder happened to link to, reported
  // directly as not being able to see or reach a collapsed dropdown's own
  // items at all (worst for one like Links, which has no single landing
  // page of its own to begin with). Flattened into the More menu instead:
  // a disabled header naming the dropdown, followed by a real, clickable
  // copy of each of its own items.
  const placeholderFor = (item: HTMLElement): HTMLElement[] => {
    if (item.matches('a')) {
      const placeholder = document.createElement('a');
      placeholder.className = 'dropdown-item';
      placeholder.href = item.getAttribute('href') ?? '#';
      placeholder.innerHTML = item.innerHTML;
      return [placeholder];
    }
    const toggle = item.querySelector<HTMLAnchorElement>('.dropdown-toggle');
    const menu = item.querySelector<HTMLElement>('.dropdown-menu');
    const header = document.createElement('h6');
    header.className = 'dropdown-header';
    header.innerHTML = (toggle ?? item).innerHTML;
    // A divider on each side -- a flattened dropdown's own header isn't
    // visually distinct enough on its own from an ordinary plain-link
    // item sitting right above/below it, reported as not being able to
    // tell a dropdown's grouped items apart from the rest of the menu.
    const elements: HTMLElement[] = [makeDivider(), header];
    menu?.querySelectorAll<HTMLElement>(':scope > .dropdown-item, :scope > .dropdown-divider').forEach(child => {
      elements.push(child.cloneNode(true) as HTMLElement);
    });
    elements.push(makeDivider());
    return elements;
  };

  const apply = (): void => {
    measure();
    const itemWidths = widths as number[];
    const gap = parseFloat(getComputedStyle(primaryNav).columnGap) || 0;
    const available = Math.max(0, primaryNav.clientWidth - 2);
    const total = itemWidths.reduce((sum, w) => sum + w, 0) + gap * Math.max(0, items.length - 1);

    // Everything fits with no "More" button at all -- the common case.
    if (total <= available) {
      moreItem.style.display = 'none';
      overflowMenu.innerHTML = '';
      for (const item of items) {
        item.style.display = '';
      }
      return;
    }

    // On a very narrow window not even the "More" button fits next to the
    // icons on the right: show only its icon so it never overlaps them.
    moreItem.classList.remove('compact');
    if (moreWidth > available) {
      moreItem.classList.add('compact');
      moreItem.style.display = '';
      moreWidth = outerWidth(moreItem);
    }

    // Otherwise the "More" button itself takes up some of the row -- work
    // out how many items (from the start) still fit alongside it.
    let shown = 0;
    let sum = 0;
    for (let i = 0; i < items.length; i++) {
      if (sum + itemWidths[i] + gap + moreWidth > available) {
        break;
      }
      sum += itemWidths[i] + gap;
      shown++;
    }

    overflowMenu.innerHTML = '';
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (i < shown) {
        item.style.display = '';
      } else {
        item.style.display = 'none';
        placeholderFor(item).forEach(el => overflowMenu.appendChild(el));
      }
    }
    moreItem.style.display = shown < items.length ? '' : 'none';
  };

  // Until the fonts are in and the first fit has been worked out, the row is
  // kept invisible so the links do not visibly jump into "More" after a refresh.
  let revealed = false;
  const reveal = (): void => {
    if (revealed) return;
    revealed = true;
    primaryNav.classList.add('priority-ready');
  };
  apply();
  void document.fonts.ready.then(() => { apply(); reveal(); });
  setTimeout(reveal, 700);
  const observer = new ResizeObserver(apply);
  observer.observe(primaryNav);
  const secondaryNav = document.getElementById('navbar-secondary-nav');
  if (secondaryNav) observer.observe(secondaryNav);
  void document.fonts.ready.then(apply);
  document.fonts.addEventListener('loadingdone', apply);
})();

// "Back to ..." button after following an internal link (see back-to-link.ts)
initBackToLink();

// "What's new" popup after login (drawn by the server only when there is something new, see whats-new-popup.ts)
initWhatsNewPopup();
installPopupWheelLock();

// Narrow windows: one button shows or hides the rest of the sidebar button rail (see main.scss).
(function initSidepanelRailToggle(): void {
  const rail = document.getElementById('sidepanel-buttons');
  const toggle = document.getElementById('sidepanelRailToggle');
  if (!rail || !toggle) {
    return;
  }
  const setOpen = (open: boolean): void => {
    rail.classList.toggle('rail-open', open);
    toggle.setAttribute('aria-expanded', String(open));
    toggle.querySelector('i')?.classList.toggle('fa-bars', !open);
    toggle.querySelector('i')?.classList.toggle('fa-xmark', open);
  };
  toggle.addEventListener('click', () => setOpen(!rail.classList.contains('rail-open')));
  // Choosing one of the buttons folds the rail up again.
  rail.addEventListener('click', event => {
    const button = (event.target as HTMLElement).closest('.sidepanel-btn');
    if (button && button !== toggle) {
      setOpen(false);
    }
  });
})();

const container = document.getElementById('container')!;

on('set-theme', (el: HTMLElement) => {
  const targetTheme = Number.parseInt(el.dataset.themeVariant ?? '', 10);
  if (!isThemeVariant(targetTheme)) {
    return;
  }
  ApiC.patch(`${Model.User}/me`, { theme_variant: targetTheme }).then(() => {
    applyTheme(targetTheme);
    updateThemeControls(targetTheme);
    document.cookie = [`theme_variant=${targetTheme}`, 'Path=/', 'Max-Age=31536000', 'SameSite=Lax', 'Secure'].join('; ');
    const styles = getComputedStyle(document.documentElement);
    const primaryBg = styles.getPropertyValue('--primary');
    const primaryFg = styles.getPropertyValue('--primary-fg');

    // also set the value of inputs in appearance when theme changes page
    getInput('primaryBgInput').value = primaryBg;
    getInput('primaryFgInput').value = primaryFg;
  });
});

// The size of the interface: compact (default) or comfortable. Saved on the user (the server), applied at once, and remembered in localStorage for
// the login page and the first paint (see web/ui-size.js).
on('set-ui-size', (el: HTMLElement) => {
  const size = el.dataset.uiSize === 'comfortable' ? 'comfortable' : 'compact';
  ApiC.patch(`${Model.User}/me`, { ui_size: size }).then(() => {
    document.documentElement.setAttribute('data-ui-size', size);
    try {
      localStorage.setItem('ui-size', size);
    } catch {
      // localStorage might be unavailable
    }
    document.querySelectorAll<HTMLElement>('[data-action="set-ui-size"]').forEach(button => {
      button.setAttribute('aria-pressed', button.dataset.uiSize === size ? 'true' : 'false');
    });
  });
});

on('edit-openiris-link', (el: HTMLElement) => {
  const current = el.dataset.currentUrl ?? '';
  // eslint-disable-next-line no-alert
  const next = window.prompt(i18next.t('Enter the OpenIRIS booking URL'), current);
  if (next === null || next.trim() === '' || next.trim() === current) {
    return;
  }
  const url = next.trim();
  ApiC.patch(`${Model.Team}/current`, { openiris_url: url }).then(() => {
    el.dataset.currentUrl = url;
    const link = document.getElementById('openirisLink') as HTMLAnchorElement | null;
    if (link) {
      link.href = url;
    }
    notify.success();
  }).catch(() => notify.error('Please enter a valid URL.'));
});

const primaryColorPickerTarget = document.getElementById('primary-color-picker');

if (primaryColorPickerTarget) {
  mount(PrimaryColorPicker, {
    target: primaryColorPickerTarget,
  });
}

// HEARTBEAT
if (core.isAuth) {
  new Heartbeat();
}
// END HEARTBEAT


const FavoriteFiltersC = new FavoriteFilters();
const FoldersPanelC = new FoldersPanel();
const TodolistC = new Todolist();
const CalendarActivityC = new CalendarActivity();
const TocPanelC = new TocPanel();
const HtmlToolsPanelC = new HtmlToolsPanel();
new CommandPalette();
const entitySaveState = document.getElementById('entitySaveState');
document.addEventListener('elabftw-save-state', event => {
  if (!entitySaveState) return;
  const detail = (event as CustomEvent<{ state: string; detail?: string }>).detail;
  const state = detail?.state ?? 'unsaved';
  const labels: Record<string, string> = {
    saved: 'Saved',
    saving: 'Saving…',
    unsaved: 'Unsaved changes',
    offline: 'Offline — changes kept locally',
    error: 'Save failed — retrying when online',
  };
  const icons: Record<string, string> = {
    saved: 'fa-check-circle',
    saving: 'fa-spinner fa-spin',
    unsaved: 'fa-circle',
    offline: 'fa-cloud-arrow-down',
    error: 'fa-triangle-exclamation',
  };
  entitySaveState.dataset.state = state;
  const icon = entitySaveState.querySelector<HTMLElement>('i');
  const label = entitySaveState.querySelector<HTMLElement>('span');
  if (icon) icon.className = `fas ${icons[state] ?? icons.unsaved} fa-fw`;
  if (label) label.textContent = labels[state] ?? labels.unsaved;
  if (detail?.detail) entitySaveState.title = detail.detail;
});
const renderedBody = document.getElementById('body_view');
if (renderedBody) {
  removeLegacyTableCollapse(renderedBody);
  installRichContentCopy(renderedBody);
}
// Mount while hidden as well, so reminder badges continue to update even when
// the user has not opened the standalone calendar during this page visit.
CalendarActivityC.initialize();

const TableSortingC = new TableSorting();
// for searching inputs, allow specific triggers for East & South East Asian characters
const hasEastSEAsian = (s: string): boolean => (
  /\p{Script=Han}|\p{Script=Hiragana}|\p{Script=Katakana}|\p{Script=Hangul}|\p{Script=Thai}|\p{Script=Lao}|\p{Script=Khmer}|\p{Script=Myanmar}|\p{Script=Bopomofo}/u.test(s)
);

const countGraphemes = (text: string): number => {
  // use Intl.Segmenter to handle locale-sensitive text segmentation (graphemes, sentences, etc.,)
  const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
  return Array.from(graphemeSegmenter.segment(text)).length;
};

TableSortingC.init();
(new Tab()).init(document.querySelector('.tabbed-menu'));

makeSortableGreatAgain();
bindMoreFiltersOutsideClick();
mountRors();
mountOrdersAutoArchiveRules();

const userPrefs = document.getElementById('user-prefs').dataset;
if (userPrefs.scDisabled === '0') {
  const kbd = new KeyboardShortcuts(
    userPrefs.scCreate,
    userPrefs.scEdit,
    userPrefs.scTodolist,
    userPrefs.scFavorite,
    userPrefs.scSearch,
  );
  kbd.init();
}

// SIDE PANEL STATE
const openedSidePanel = localStorage.getItem('opened-sidepanel');
if (openedSidePanel === 'favorites'
  || openedSidePanel === Model.FavTag
  || openedSidePanel === Model.FavCategory
) {
  FavoriteFiltersC.toggle();
}
if (openedSidePanel === 'folders') {
  FoldersPanelC.toggle();
}
const legacyCalendarPanel = openedSidePanel === Model.Todolist
  && localStorage.getItem('todolistView') === 'calendar';
if (openedSidePanel === Model.Todolist && !legacyCalendarPanel) {
  TodolistC.toggle();
}
if (openedSidePanel === 'calendar-activity' || legacyCalendarPanel) {
  localStorage.removeItem('todolistView');
  CalendarActivityC.toggle();
}
if (openedSidePanel === 'toc') {
  TocPanelC.toggle();
}
if (openedSidePanel === 'html-tools') {
  HtmlToolsPanelC.toggle();
}
const requestedCalendar = new URLSearchParams(window.location.search);
if (requestedCalendar.get('calendar') === 'activity'
  || requestedCalendar.get('todo') === 'calendar'
) {
  CalendarActivityC.show();
}
// A to-do deadline notification links here with ?open=todolist&task=ID
// (see Transform.php/TodoDeadline.php) -- the Todolist panel is mounted by
// todolist.ts (loaded by page-loader.ts), not here, so show() alone (which
// only clears the hidden attribute) could reveal an empty container if that
// has not run yet. toggle() also calls initialize(), which mounts only once,
// matching the existing openedSidePanel-restore case just above; only call it when
// the panel isn't already open (open + already-initialized needs nothing
// further here -- Todolist.svelte's own onMount reads the task param).
if (requestedCalendar.get('open') === 'todolist') {
  const todolistPanel = document.getElementById('todolistPanel');
  if (todolistPanel?.hasAttribute('hidden') !== false) {
    TodolistC.toggle();
  }
}

// ACTIVATE REACTIVE COUNT OF .COUNTABLE ITEMS
document.querySelectorAll('[data-count-for]').forEach((container: HTMLElement) => new Counter(container));

// BACK TO TOP BUTTON
new ScrollButtons().init();

listenTrigger();
adjustHiddenState();
relativeMoment();
replaceWithTitle();

// set a random color to all the "create new" catstat modals
document.querySelectorAll('.randomColor').forEach((input: HTMLInputElement) => {
  input.value = getRandomColor();
});

// look for elements that should have focus
const needFocus = (document.querySelector('[data-focus="1"]') as HTMLInputElement);
if (needFocus) {
  needFocus.focus();
}

// START SAFARI DETECTION
// iOS browsers often look like Safari UA; exclude by tokens:
// https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/User-Agent
const FORBIDDEN_UA_TOKENS = [
  'Chrome',
  'CriOS',
  'Edg',
  'EdgiOS',
  'OPT',
  'OPiOS',
  'Firefox',
  'FxiOS',
  'SamsungBrowser',
];

const isSafari = (): boolean => {
  const ua = navigator.userAgent ?? '';
  const vendor = navigator.vendor ?? '';

  if (vendor !== 'Apple Computer, Inc.') return false;
  if (!ua.includes('Safari/')) return false;
  if (!ua.includes('Version/')) return false;

  for (const token of FORBIDDEN_UA_TOKENS) {
    if (ua.includes(token)) return false;
  }
  return true;
};

const isDismissedSafari = localStorage.getItem('dismiss_safari_warning_v1') === '1';
if (isSafari() && !isDismissedSafari) {
  document.getElementById('safariWarning').removeAttribute('hidden');
}
// END SAFARI DETECTION

// generic announcement/admin announcement messages, plus the dashboard's own
// announcement feed (dashboard.html) -- re-run after that's swapped in by
// reloadElements() (see admin.ts's announcement handlers), since a fresh
// server-rendered fragment always starts from the "nothing dismissed yet,
// nothing measured yet" state.
export function refreshAnnouncementWidgets(): void {
  document.querySelectorAll<HTMLElement>('[data-dismiss-key]').forEach((msg) => {
    if (localStorage.getItem(`dismiss_${msg.dataset.dismissKey}`) !== '1') {
      msg.parentElement.removeAttribute('hidden');
    }
  });

  // dashboard announcement feed: a card is rendered as "New" (see
  // DashboardController's notifIdByAnnouncementId) exactly while its
  // AnnouncementPublished notification for this user is still
  // unacknowledged -- the same read/unread signal the bell dropdown and
  // notification history use, not a separate tracked-on-the-client flag.
  // Acking it here (once, per card, per page load) is what makes the
  // highlight not come back on a later visit: the next render simply won't
  // find an unacked notification for it any more.
  document.querySelectorAll<HTMLElement>('[data-announcement-notif-id]').forEach((card) => {
    const notifId = card.dataset.announcementNotifId;
    if (!notifId || card.dataset.announcementNotifAcked) {
      return;
    }
    card.dataset.announcementNotifAcked = '1';
    ApiC.patch(`${Model.User}/me/${Model.Notification}/${notifId}`, { is_ack: 1 });
  });

  // dashboard announcement feed: only show the "Show more" link for an
  // entry whose body text actually got clamped, not every entry
  document.querySelectorAll<HTMLElement>('[data-announcement-body]').forEach((body) => {
    const readMore = body.nextElementSibling;
    if (!readMore) return;
    readMore.classList.add('d-none');
    if (body.scrollHeight > body.clientHeight + 1) {
      readMore.classList.remove('d-none');
    }
    // Expand/collapse the full text in place instead of navigating to the
    // history page -- the clamp is a plain CSS class (see .announcement-
    // feed-body-clamp), and the complete body is already sitting in the DOM
    // underneath it, so toggling the class is all showing/hiding the rest
    // takes. The two labels come from the template (data-label-more/-less,
    // both already run through Twig's own |trans) rather than a hardcoded
    // string here, matching how this link's initial text is translated.
    readMore.addEventListener('click', (event) => {
      event.preventDefault();
      const nowClamped = body.classList.toggle('announcement-feed-body-clamp');
      readMore.textContent = (nowClamped
        ? readMore.getAttribute('data-label-more')
        : readMore.getAttribute('data-label-less')) ?? readMore.textContent;
    });
  });
}
refreshAnnouncementWidgets();

makeMalleableColumnsGreatAgain();

initPermissionsTomSelects();

on('team-scope-change', async (el: HTMLElement) => {
  const scope = Number(el.dataset.value);
  const identifier = el.dataset.identifier;
  if (!identifier) return;
  // custom scope button for team select
  const menu = el.parentElement;
  if (menu) {
    menu.querySelectorAll('.dropdown-item').forEach((item) => {
      item.classList.remove('active');
      item.querySelector('i')?.classList.remove('color-white');
    });
  }
  el.classList.add('active');
  el.querySelector('i')?.classList.add('color-white');

  const btn = el.closest('.btn-group')?.querySelector('button.dropdown-toggle');
  if (btn) {
    // clear existing content
    btn.replaceChildren();
    const icon = document.createElement('i');
    icon.classList.add('fas', 'fa-fw', scope === 1 ? 'fa-user' : 'fa-globe', 'mx-1');
    const text = document.createTextNode(scope === 1 ? i18next.t('my-teams') : i18next.t('all-teams'));
    btn.append(text, icon);
  }
  let teams;

  if (scope === 1) {
    const user = await ApiC.getJson(`${Model.User}/me`);
    teams = user.teams;
  } else {
    const allTeams = await ApiC.getJson('teams');
    teams = allTeams.filter((t) => t.visible !== 0);
  }
  const select = document.querySelector(`#${identifier}_select_teams`) as HTMLSelectElement;
  if (!select) return;
  rebuildTomSelectOptions(select, {
    options: teams.map(team => ({
      value: `team:${team.id}`,
      text: team.name,
    })),
  });
});

document.addEventListener('scope-changed', () => {
  const permissionSelects = document.querySelectorAll<HTMLSelectElement>(PERMISSION_SELECT_IDS);
  permissionSelects.forEach(select => rebuildTomSelectOptions(select));
});

// tom-select for team selection on login and register page, and idp selection
['init_team_select', 'team', 'team_selection_select', 'idp_login_select'].forEach(id =>{
  if (document.getElementById(id)) {
    new TomSelect(`#${id}`, {
      plugins: [
        'dropdown_input',
        'no_active_items',
      ],
      // we also remember the last selected one in localStorage
      onChange: rememberLastSelected(id),
      onInitialize: selectLastSelected(id),
      // users get confused when their team doesn't show up (default is 50)
      // so make it huge because otherwise one needs to explain that user needs to type to start filtering team names
      // but users don't know how to type, only click and scroll, so it doesn't come to their mind.
      maxOptions: 2222,
    });
  }
});

notify.flashSuccess();

if (entity.type !== EntityType.Other && (pageMode === 'view' || pageMode === 'edit')) {
  // MALLEABLE ENTITY TITLE
  new Malle({
    after: (original, _, value) => {
      // special case for title: update the page title on update
      if (original.id === 'documentTitle') {
        document.title = value;
      }
      return true;
    },
    onEdit: (original, _, input) => {
      if (original.innerText === 'unset') {
        input.value = '';
        original.classList.remove('font-italic');
      }
      return true;
    },
    inputClasses: ['form-control'],
    fun: (value, original) => {
      const params = {};
      params[original.dataset.target] = value;
      return ApiC.patch(`${original.dataset.endpoint}/${original.dataset.id}`, params)
        .then(res => res.json())
        .then(json => json[original.dataset.target]);
    },
    listenOn: '.malleable-title',
    returnedValueIsTrustedHtml: false,
    tooltip: i18next.t('click-to-edit'),
  }).listen();

  // CATEGORY AND STATUS
  const notsetOpts = {id: null, title: i18next.t('not-set'), color: 'bdbdbd', is_current_team: 1};
  let statusEndpoint = `${Model.Team}/current/items_status`;
  let categoryEndpoint = `${Model.Team}/current/resources_categories`;
  if (entity.type === EntityType.Experiment || entity.type === EntityType.Template) {
    categoryEndpoint = `${Model.Team}/current/experiments_categories`;
    statusEndpoint = `${Model.Team}/current/experiments_status`;
  }

  // this is a cache for category or status for malle
  const optionsCache = [];
  // this promise will fetch the categories or status on click
  const getCatStatArr = (endpoint: string): Promise<Status[]> => {
    if (!optionsCache[endpoint]) {
      optionsCache[endpoint] = ApiC.getJson(`${endpoint}?limit=9000`)
        .then(json => {
          const arr = Array.from(json) as Status[];
          arr.unshift(notsetOpts);
          return arr as SelectOptions[];
        });
    }
    return optionsCache[endpoint];
  };

  // Ensure the select opens with the currently displayed category/status selected
  // for both category & status malleables
  const selectCurrentCatStatOption = (original: HTMLElement, _: Event, input: HTMLInputElement | HTMLSelectElement): boolean => {
    const select = input as HTMLSelectElement;
    const currentId = original.dataset.id?.trim();
    if (currentId && Array.from(select.options).some(option => option.value === currentId)) {
      select.value = currentId;
      return true;
    }
    const currentText = original.textContent?.trim() ?? '';
    for (let i = 0; i < select.options.length; i++) {
      const option = select.options.item(i);
      if ((option?.textContent?.trim() ?? '') === currentText) {
        option.selected = true;
        select.value = option.value;
        break;
      }
    }
    return true;
  };

  const getCurrentTeamCatStatOptions = async (endpoint: string): Promise<Status[]> =>
    ((await getCatStatArr(endpoint)) as Status[])
      .filter((catStat: Status) => catStat.is_current_team === 1);

  // MALLEABLE STATUS
  new Malle({
    after: (elem: HTMLElement, _: Event, value: string) => {
      const icon = document.createElement('i');
      icon.classList.add('fas', 'fa-circle', 'mr-1');
      const splitValue = value.split('|');
      icon.style.color = `#${splitValue[1]}`;
      elem.insertBefore(icon, elem.firstChild);
      return true;
    },
    onEdit: selectCurrentCatStatOption,
    inputClasses: ['form-control', 'ml-2'],
    formClasses: ['form-inline'],
    fun: (value: string, original: HTMLElement) => updateCatStat(original.dataset.target, entity, value).then(color => {
      original.style.setProperty('--bg', `#${color}`);
      return color;
    }),
    inputType: InputType.Select,
    selectOptionsValueKey: 'id',
    selectOptionsTextKey: 'title',
    selectOptions: () => getCurrentTeamCatStatOptions(statusEndpoint),
    listenOn: '.malleableStatus',
    returnedValueIsTrustedHtml: false,
    tooltip: i18next.t('click-to-edit'),
  }).listen();

  // MALLEABLE CATEGORY
  new Malle({
    after: (elem: HTMLElement, _: Event, value: string) => {
      const splitValue = value.split('|');
      elem.dataset.id = splitValue[0];
      elem.style.setProperty('--bg', `#${splitValue[1]}`);
      return true;
    },
    onEdit: selectCurrentCatStatOption,
    inputClasses: ['form-control'],
    formClasses: ['form-inline'],
    fun: (value: string, original: HTMLElement) => updateCatStat(original.dataset.target, entity, value),
    inputType: InputType.Select,
    selectOptionsValueKey: 'id',
    selectOptionsTextKey: 'title',
    selectOptions: () => getCurrentTeamCatStatOptions(categoryEndpoint),
    listenOn: '.malleableCategory',
    returnedValueIsTrustedHtml: false,
    tooltip: i18next.t('click-to-edit'),
  }).listen();
}

/**
 * Add listeners for filter bar on top of a table
 * The "filter" data attribute value is the id of the tbody element with rows to filter
 */
document.querySelectorAll('input[data-filter-target]').forEach((input: HTMLInputElement) => {
  const target = document.getElementById(input.dataset.filterTarget);
  const targetType = input.dataset.targetType;
  // FIRST LISTENER is to filter the rows
  input.addEventListener('keyup', () => {
    target.querySelectorAll(`#${input.dataset.filterTarget} ${targetType}`).forEach((row: HTMLTableRowElement|HTMLUListElement) => {
      // show or hide the row if it matches the query
      if (row.innerText.toLowerCase().includes(input.value.toLowerCase())) {
        row.removeAttribute('hidden');
      } else {
        row.hidden = true;
      }
    });
  });
  // SECOND LISTENER on the clear input button
  input.nextElementSibling.addEventListener('click', () => {
    input.value = '';
    input.focus();
    target.querySelectorAll(`#${input.dataset.filterTarget} ${targetType}`).forEach((row: HTMLTableRowElement) => {
      row.removeAttribute('hidden');
    });
  });
});

function getAncestorDetails(el: Element): HTMLDetailsElement[] {
  const detailsEls: HTMLDetailsElement[] = [];
  let parent = el.parentElement;
  while (parent) {
    if (parent.tagName.toLowerCase() === 'details') {
      detailsEls.push(parent as HTMLDetailsElement);
    }
    parent = parent.parentElement;
  }
  return detailsEls;
}

/**
* Add an event listener on wheel event to prevent scrolling down with a number input selected.
* Without this, the number will change to the next integer and information entered is lost.
* Use the "passive" option to avoid impact on performance.
*/
document.addEventListener('wheel', () => {
  const activeElement = document.activeElement;
  if (activeElement instanceof HTMLInputElement && activeElement.type === 'number') {
    activeElement.blur();
  }
}, { passive: true });

/**
 * make 'toggle next' elements accessible by keyboard
 * redirect to click event
 */
document.getElementById('container').addEventListener('keydown', event => {
  const el = event.target as HTMLElement;
  if (el.matches('[data-action="toggle-next"]')
      && (event.key === ' ' || event.key === 'Enter' || event.key === 'Spacebar')) {
    el.dispatchEvent(new Event('click', { bubbles: true, cancelable: false }));
    event.preventDefault();
  }
});

on('show-policy', (el: HTMLElement) => {
  fetch('app/controllers/UnauthRequestHandler.php').then(resp => resp.json()).then(json => {
    const policy = json[el.dataset.policy];
    let title: string;
    // TODO i18n
    switch (el.dataset.policy) {
    case 'tos':
      title = json.tos_name;
      break;
    case 'a11y':
      title = json.a11y_name;
      break;
    case 'legal':
      title = json.legal_name;
      break;
    default:
      title = json.privacy_name;
    }
    (document.getElementById('policiesModalLabel') as HTMLHeadElement).innerText = title;
    (document.getElementById('policiesModalBody') as HTMLDivElement).innerHTML = policy;
    // modal plugin requires jquery
    $('#policiesModal').modal('toggle');
  });
});

on('reload-on-click', (el: HTMLElement) => reloadElements([el.dataset.target]));
on('switch-editor', () => getEditor().switch(entity).then(() => window.location.reload()));
on('destroy-favtags', (el: HTMLElement) => {
  if (confirm(i18next.t('generic-delete-warning'))) {
    ApiC.delete(`${Model.FavTag}/${el.dataset.id}`).then(() => reloadElements(['favtagsTagsDiv']));
  }
});

// the All / Exp / Res / templates tabs of the search panel set the (hidden) Type select, which FavoriteFilters reads
on('select-favorite-target', (el: HTMLElement) => {
  const select = document.getElementById('favoriteFilterTarget') as HTMLSelectElement | null;
  if (!select || !el.dataset.targetValue || select.value === el.dataset.targetValue) return;
  select.value = el.dataset.targetValue;
  select.dispatchEvent(new Event('change', { bubbles: true }));
});

// Categories and statuses are only listed once a specific Type is selected, so a
// favourite added while "All" is selected would be saved but stay hidden. Switch to
// its own type so it shows up right away.
const showFavoriteType = (type: string): void => {
  const select = document.getElementById('favoriteFilterTarget') as HTMLSelectElement | null;
  if (!select || select.value !== 'all' || !['experiments', 'resources'].includes(type)) return;
  select.value = type;
  FavoriteFiltersC.updateTarget();
};

on('create-favcategory', () => {
  const select = document.getElementById('favoriteCategorySelect') as HTMLSelectElement | null;
  if (!select?.value) return;
  const [categoryType, categoryId] = select.value.split(':');
  if (!categoryType || !categoryId) return;
  ApiC.post(Model.FavCategory, {
    category_type: categoryType,
    category_id: parseInt(categoryId, 10),
  }).then(() => FavoriteFiltersC.reloadSections(['favoriteCategoriesDiv']))
    .then(() => showFavoriteType(categoryType));
});

on('destroy-favcategory', (el: HTMLElement) => {
  if (confirm(i18next.t('generic-delete-warning'))) {
    ApiC.delete(`${Model.FavCategory}/${el.dataset.id}`)
      .then(() => FavoriteFiltersC.reloadSections(['favoriteCategoriesDiv']));
  }
});

on('create-and-favorite-category', async () => {
  const input = document.getElementById('favoriteNewCategoryName') as HTMLInputElement | null;
  const color = document.getElementById('favoriteNewCategoryColor') as HTMLInputElement | null;
  const name = input?.value.trim() ?? '';
  if (!input || !name) {
    input?.setCustomValidity('Enter a category name.');
    input?.reportValidity();
    return;
  }
  input.setCustomValidity('');

  const target = FavoriteFiltersC.getTarget();
  const categoryType = target === 'resources' || target === 'items_types' ? 'resources' : 'experiments';
  const endpoint = categoryType === 'experiments' ? 'experiments_categories' : 'resources_categories';
  const categoryId = await ApiC.post2location(`${Model.Team}/current/${endpoint}`, {
    name,
    color: color?.value,
  });
  await ApiC.post(Model.FavCategory, {
    category_type: categoryType,
    category_id: categoryId,
  });
  input.value = '';
  await FavoriteFiltersC.reloadSections(['favoriteCategoriesDiv']);
  showFavoriteType(categoryType);
});

on('create-favfilter', () => {
  const select = document.getElementById('favoriteFilterSelect') as HTMLSelectElement | null;
  if (!select?.value) return;
  const [filterType, targetType, targetId] = select.value.split(':');
  if (!filterType || !targetType || !targetId) return;
  ApiC.post(Model.FavFilter, {
    filter_type: filterType,
    target_type: targetType,
    target_id: parseInt(targetId, 10),
  }).then(() => FavoriteFiltersC.reloadSections(['favoriteStatusesDiv', 'favoriteOwnersDiv']))
    .then(() => { if (filterType === 'status') showFavoriteType(targetType); });
});

on('destroy-favfilter', (el: HTMLElement) => {
  if (confirm(i18next.t('generic-delete-warning'))) {
    ApiC.delete(`${Model.FavFilter}/${el.dataset.id}`)
      .then(() => FavoriteFiltersC.reloadSections(['favoriteStatusesDiv', 'favoriteOwnersDiv']));
  }
});

on('apply-favorite-filters', () => FavoriteFiltersC.applyAndClose());
on('clear-favorite-filters', () => FavoriteFiltersC.clear());

on('insert-param-and-reload', async (el: HTMLElement) => {
  const params = new URLSearchParams(document.location.search.slice(1));
  const target = el.dataset.target;
  const value = (el as HTMLInputElement).value;
  if (!target) return;
  if (value) {
    params.set(target, value);
  } else {
    params.delete(target);
  }
  window.history.replaceState({}, '', `?${params.toString()}`);
  await handleReloads(el.dataset.reload);
});

// used on displayMessage divs: we save the fact that it was closed
on('save-dismiss', (el: HTMLElement) => {
  if (el.dataset.dismissKey) {
    localStorage.setItem(`dismiss_${el.dataset.dismissKey}`, '1');
  }
});

on('add-query-filter', (el: HTMLElement) => {
  const params = new URLSearchParams(document.location.search.substring(1));
  params.set(el.dataset.key, el.dataset.value);
  // make sure to set the offset to 0, see #4826
  params.set('offset', '0');
  window.location.href = `?${params.toString()}`;
});

on('scroll-top', () => {
  document.documentElement.scrollTo({
    top: 0,
    behavior: 'smooth',
  });
});

// Refresh of the Search panel: run the current query again, the button spins until the results are in
on('refresh-search', (el: HTMLElement) => {
  const icon = el.querySelector('i');
  icon?.classList.add('fa-spin');
  void FavoriteFiltersC.refresh().finally(() => icon?.classList.remove('fa-spin'));
});

// a short spin on the icon of a refresh button, so the click is seen; the button keeps its size
function spinRefreshIcon(el: HTMLElement, ms = 700): void {
  const icon = el.querySelector('i');
  icon?.classList.add('fa-spin');
  window.setTimeout(() => icon?.classList.remove('fa-spin'), ms);
}

on('refresh-todolist', (el: HTMLElement) => {
  spinRefreshIcon(el);
  window.dispatchEvent(new CustomEvent('todolist-changed'));
});

on('edit-openiris-link', (el: HTMLElement) => {
  const link = document.getElementById('openirisLink') as HTMLAnchorElement | null;
  if (!link) return;
  const currentUrl = el.dataset.currentUrl ?? link.href;
  const nextUrl = window.prompt(i18next.t('Enter the OpenIRIS booking URL'), currentUrl);
  if (nextUrl === null || nextUrl.trim() === '' || nextUrl.trim() === currentUrl) return;
  const trimmed = nextUrl.trim();
  ApiC.patch(`${Model.Team}/current`, {openiris_url: trimmed}).then(() => {
    link.href = trimmed;
    el.dataset.currentUrl = trimmed;
    notify.success();
  }).catch((error: Error) => notify.error(error.message));
});

on('edit-labcollector-inventory-link', (el: HTMLElement) => {
  const link = document.getElementById('labcollectorInventoryLink') as HTMLAnchorElement | null;
  if (!link) return;
  const currentUrl = el.dataset.currentUrl ?? link.href;
  const nextUrl = window.prompt(i18next.t('Enter the LabCollector URL'), currentUrl);
  if (nextUrl === null || nextUrl.trim() === '' || nextUrl.trim() === currentUrl) return;
  const trimmed = nextUrl.trim();
  ApiC.patch(`${Model.Team}/current`, {labcollector_url: trimmed}).then(() => {
    link.href = trimmed;
    el.dataset.currentUrl = trimmed;
    notify.success();
  }).catch((error: Error) => notify.error(error.message));
});

// The editable team links under Links (MoorLab Wiki, ETHIS, MoorLab Zoom): the button names the
// team column to change (data-field) and the link element to update (data-link-id).
// Key features page: show only the entries of one area (or all of them).
on('whats-new-filter', (el: HTMLElement) => {
  const area = el.dataset.area ?? '';
  document.querySelectorAll<HTMLElement>('.whats-new-entry').forEach(entry => {
    entry.hidden = area !== '' && entry.dataset.area !== area;
  });
  document.querySelectorAll<HTMLElement>('[data-action="whats-new-filter"]').forEach(chip => {
    const active = chip === el;
    chip.classList.toggle('btn-primary', active);
    chip.classList.toggle('btn-outline-primary', !active);
    chip.setAttribute('aria-pressed', String(active));
  });
});

// "i" buttons next to features: open that feature's guide card as a popup, wherever you are.
on('open-guide-card', async (el: HTMLElement) => {
  const card = el.dataset.card;
  if (!card) return;
  try {
    const response = await fetch(`whats-new.php?card=${encodeURIComponent(card)}`, { credentials: 'same-origin' });
    if (!response.ok) throw new Error(String(response.status));
    const holder = document.createElement('div');
    holder.innerHTML = await response.text();
    const modal = holder.querySelector<HTMLElement>('.modal');
    if (!modal) throw new Error('no popup');
    document.getElementById(modal.id)?.remove();
    // opened from a box of the Database (Who can edit, My modules) that sits above the usual modals
    modal.style.zIndex = '100001';
    document.body.appendChild(modal);
    $(modal).on('hidden.bs.modal', () => modal.remove());
    $(modal).modal('show');
  } catch {
    window.location.href = `whats-new.php#whats-new-${encodeURIComponent(card)}`;
  }
});

on('edit-team-link', (el: HTMLElement) => {
  const { field, linkId, label } = el.dataset;
  const link = linkId ? document.getElementById(linkId) as HTMLAnchorElement | null : null;
  if (!field || !link) return;
  const currentUrl = el.dataset.currentUrl ?? link.href;
  const nextUrl = window.prompt(i18next.t('Enter the URL for {{name}}', { name: label ?? '' }), currentUrl);
  if (nextUrl === null || nextUrl.trim() === '' || nextUrl.trim() === currentUrl) return;
  const trimmed = nextUrl.trim();
  ApiC.patch(`${Model.Team}/current`, { [field]: trimmed }).then(() => {
    link.href = trimmed;
    el.dataset.currentUrl = trimmed;
    notify.success();
  }).catch(() => notify.error('Please enter a valid URL.'));
});

on('toggle-all-notif-settings', (el: HTMLElement) => {
  const checkbox = el as HTMLInputElement;
  const wantEmail = checkbox.dataset.suffix === '_email';
  document.querySelectorAll<HTMLInputElement>('#notificationsSettings ~ div input[data-target^="notif_"]').forEach(input => {
    const isEmail = input.dataset.target?.endsWith('_email') ?? false;
    if (isEmail !== wantEmail || input.checked === checkbox.checked) return;
    input.checked = checkbox.checked;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
});

on('toggle-sidepanel', (el: HTMLElement, event: Event) => {
  // this action might exist on a link: prevent jump to top
  event.preventDefault();
  let SidePanelC;
  if (el.dataset.target === 'toc') {
    SidePanelC = TocPanelC;
  } else if (el.dataset.target === 'html-tools') {
    SidePanelC = HtmlToolsPanelC;
  } else if (el.dataset.target === 'folders') {
    SidePanelC = FoldersPanelC;
  } else if (el.dataset.target === 'favorites') {
    SidePanelC = FavoriteFiltersC;
  } else if (el.dataset.target === 'calendar-activity') {
    SidePanelC = CalendarActivityC;
  } else {
    SidePanelC = TodolistC;
  }
  if (el.dataset.purpose === 'hide') {
    return SidePanelC.hide();
  }
  SidePanelC.toggle();
});

// Refresh the TOC panel contents
on('refresh-toc', (el: HTMLElement) => {
  spinRefreshIcon(el);
  TocPanelC.refresh();
});

on('toggle-pin', (el: HTMLElement) => {
  let id = entity.id;
  if (isNaN(id) || id === null) {
    id = parseInt(el.dataset.id, 10);
  }
  ApiC.patch(`${entity.type}/${id}`, {action: Action.Pin}).then(() => {
    // toggle appearance of button and icon
    toggleGrayClasses(el.classList);
    el.querySelector('i').classList.toggle('color-weak');
  });
});

/*
 * Enable/disable dependent container based on its toggle
 * example usage:
 * <input type='checkbox' data-action='toggle-dependent' data-target-toggle='divToDisable' />
 * <div id='divToDisable'><input type='text' value='abcd'></div>
 */
on('toggle-dependent', (el: HTMLInputElement) => {
  const targetId = el.dataset.targetToggle;
  if (!targetId) return;
  const container = document.getElementById(targetId);
  if (!container) return;
  const disabled = !el.checked;
  container.style.opacity = disabled ? '0.5' : '';
  container
    .querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>('input, select, textarea')
    .forEach(input => {
      input.disabled = disabled;
    });
});

on('save-booking-settings', async (_, e:Event): Promise<void | Response> => {
  e.preventDefault();
  const form = document.getElementById('editBookingParamsForm') as HTMLFormElement;
  const params = collectForm(form);
  await ApiC.patch(`items/${form.dataset.itemId}`, params);
  reloadElements(['topToolbar', 'permissionsDiv']);
  $('#bookingParamsModal').modal('hide');
});

on('transfer-ownership', async (_, e:Event) => {
  e.preventDefault();
  const params = collectForm(document.getElementById('ownershipTransferForm'));
  if (!params['targetUserId'] || !params['targetTeamId']) {
    return;
  }
  const userid = Number.parseInt(String(params['targetUserId']).split(' ')[0], 10);
  const team = Number.parseInt(String(params['targetTeamId']), 10);
  await ApiC.patch(`${entity.type}/${entity.id}`, { notifOnSaved: 0, action: Action.UpdateOwner, userid, team });
  sessionStorage.setItem('flash_ownershipTransfer', i18next.t('ownership-transfer'));
  const path = window.location.pathname.toLowerCase();
  if (path.includes('experiment')) {
    window.location.href = 'experiments.php';
  } else if (path.includes('database') || path.includes('resource')) {
    window.location.href = 'database.php';
  } else {
    window.location.href = 'dashboard.php';
  }
});

on(Action.Restore, () => {
  ApiC.patch(`${entity.type}/${entity.id}`, { action: Action.Restore })
    .then(() => window.location.href = `?mode=view&id=${entity.id}`);
});

on('reload-page', () => location.reload());
on('remove-parent', (el: HTMLElement) => el.parentElement.remove());

on('clear-form', (el: HTMLElement) => {
  const target = document.getElementById(el.dataset.target);
  const inputs = target.querySelectorAll('input');
  inputs.forEach(input => input.value = '');
});

on('save-permissions', (el: HTMLElement) => {
  const params = {};
  params[el.dataset.rw] = collectPermissionsFromModal(el.dataset.identifier);
  const baseSelect = getSafeElementById(`${el.dataset.identifier}_select_base`) as HTMLSelectElement;
  params[baseSelect.name] = baseSelect.value;

  const divId = el.dataset.identifier + 'Div';
  // if we're editing the default read/write permissions for experiments, this data attribute will be set
  if (el.dataset.isUserDefault) {
    // we need to replace canread/canwrite with default_read/default_write for user attribute
    let paramKey = 'default_read';
    if (el.dataset.rw === 'canwrite') {
      paramKey = 'default_write';
    }
    // create a new key and delete the old one
    params[paramKey] = params[el.dataset.rw];
    delete params[el.dataset.rw];
    ApiC.patch(`${Model.User}/me`, params).then(() => reloadElements([divId]));
  } else if (el.dataset.rw === 'canwrite') {
    // Nobody can edit what they cannot see: whoever is given write access is
    // also added to Visibility, and the visibility level is raised to the
    // write level if that is wider. Changing Visibility alone never touches
    // Can write.
    ApiC.getJson(`${entity.type}/${entity.id}`).then(current => {
      const chosen = selectedPermissionTargets(el.dataset.identifier);
      if (chosen.length > 0) {
        params['canread'] = mergePermissionsJson(current.canread, chosen);
      }
      if (Number(baseSelect.value) > Number(current.canread_base)) {
        params['canread_base'] = baseSelect.value;
      }
      return ApiC.patch(`${entity.type}/${entity.id}`, params);
    }).then(() => reloadElements(['canreadDiv', 'canwriteDiv']));
  } else {
    ApiC.patch(`${entity.type}/${entity.id}`, params).then(() => reloadElements([divId]));
  }
});

function selectedPermissionTargets(identifier: string): string[] {
  return [
    ...(($('#' + identifier + '_select_teams').val() as string[] | null) ?? []),
    ...(($('#' + identifier + '_select_teamgroups').val() as string[] | null) ?? []),
    ...(($('#' + identifier + '_select_users').val() as string[] | null) ?? []),
  ];
}

function collectPermissionsFromModal(identifier: string): string {
  const teams = ($('#' + identifier + '_select_teams').val() as string[] | null) ?? [];
  const teamgroups = ($('#' + identifier + '_select_teamgroups').val() as string[] | null) ?? [];
  const users = ($('#' + identifier + '_select_users').val() as string[] | null) ?? [];
  return permissionsToJson(
    teams.concat(teamgroups).concat(users),
  );
}

// change both read & write permissions in one go
// (asks in the page itself: some browsers block or auto-dismiss the native
// confirm() box, which made the button silently do nothing)
on('save-permissions-both', async (el: HTMLElement) => {
  if (!await askConfirm(i18next.t('entity-apply-both-permissions-warning'), 'Apply')) {
    return;
  }
  const permissions = collectPermissionsFromModal(el.dataset.identifier);
  const baseSelect = getSafeElementById(`${el.dataset.identifier}_select_base`) as HTMLSelectElement;
  const params = {canread: permissions, canread_base: baseSelect.value, canwrite: permissions, canwrite_base: baseSelect.value};
  ApiC.patch(`${entity.type}/${entity.id}`, params).then(() => reloadElements(['canreadDiv', 'canwriteDiv']));
});

// merge newly selected teams/teamgroups/users into an existing canread or
// canwrite permissions JSON, without touching whatever was already there
function mergePermissionsJson(existing: string, extra: string[]): string {
  let parsed: { teams?: number[]; teamgroups?: number[]; users?: number[] };
  try {
    parsed = JSON.parse(existing || '{}');
  } catch {
    parsed = {};
  }
  const addFrom = (prefix: string): number[] => extra
    .filter(value => value.startsWith(prefix))
    .map(value => parseInt(value.split(':')[1], 10));
  return JSON.stringify({
    teams: Array.from(new Set([...(parsed.teams ?? []), ...addFrom('team:')])),
    teamgroups: Array.from(new Set([...(parsed.teamgroups ?? []), ...addFrom('teamgroup:')])),
    users: Array.from(new Set([...(parsed.users ?? []), ...addFrom('user:')])),
  });
}

// union of teams/teamgroups/users already granted read OR write access, so
// the Share modal can show what's already shared instead of always opening empty
function unionPermissionsJson(canread: string, canwrite: string): { teams: number[]; teamgroups: number[]; users: number[] } {
  const parse = (json: string): { teams?: number[]; teamgroups?: number[]; users?: number[] } => {
    try {
      return JSON.parse(json || '{}');
    } catch {
      return {};
    }
  };
  const read = parse(canread);
  const write = parse(canwrite);
  return {
    teams: Array.from(new Set([...(read.teams ?? []), ...(write.teams ?? [])])),
    teamgroups: Array.from(new Set([...(read.teamgroups ?? []), ...(write.teamgroups ?? [])])),
    users: Array.from(new Set([...(read.users ?? []), ...(write.users ?? [])])),
  };
}

// pre-fill the Share modal with whoever the entry is already shared with,
// so reopening it shows the previous selection instead of starting empty
$('#permModal-share').on('show.bs.modal', async () => {
  const current = await ApiC.getJson(`${entity.type}/${entity.id}`);
  const permissions = unionPermissionsJson(current.canread, current.canwrite);

  const teamsSelect = document.getElementById('share_select_teams') as HTMLSelectElement & { tomselect?: { setValue: (v: string[]) => void } };
  teamsSelect?.tomselect?.setValue(permissions.teams.map(id => `team:${id}`));

  const teamgroupsSelect = document.getElementById('share_select_teamgroups') as HTMLSelectElement & { tomselect?: { setValue: (v: string[]) => void } };
  teamgroupsSelect?.tomselect?.setValue(permissions.teamgroups.map(id => `teamgroup:${id}`));

  const usersSelect = document.getElementById('share_select_users') as HTMLSelectElement & {
    tomselect?: { addOption: (o: { value: string; text: string }) => void; setValue: (v: string[]) => void };
  };
  if (usersSelect?.tomselect && permissions.users.length > 0) {
    const users = await Promise.all(permissions.users.map(id => ApiC.getJson(`users/${id}`)));
    users.forEach(u => usersSelect.tomselect.addOption({value: `user:${u.userid}`, text: `${u.fullname} (${u.email})`}));
    usersSelect.tomselect.setValue(permissions.users.map(id => `user:${id}`));
  }

  const baseSelect = document.getElementById('share_select_base') as HTMLSelectElement;
  if (baseSelect) baseSelect.value = current.canread_base || current.canwrite_base || '';
});

// Fill the Visibility / Can write window with what the entry has right now,
// every time it opens: the windows are drawn once with the page, so after a
// change made from the other window (or Apply to Read & Write, or Share) they
// would otherwise still show the old people.
type TomSelectLike = HTMLSelectElement & {
  tomselect?: {
    addOption: (o: { value: string; text: string }) => void;
    clear: (silent?: boolean) => void;
    setValue: (v: string[], silent?: boolean) => void;
  };
};

// only the latest opening of a window may fill it (a slower earlier one must not overwrite it)
const permissionFillTokens: Record<string, number> = {};

async function fillPermissionWindow(rw: 'canread' | 'canwrite'): Promise<void> {
  if (!entity?.id || !entity?.type) return;
  const token = (permissionFillTokens[rw] ?? 0) + 1;
  permissionFillTokens[rw] = token;
  const current = await ApiC.getJson(`${entity.type}/${entity.id}`);
  let parsed: { teams?: number[]; teamgroups?: number[]; users?: number[] } = {};
  try {
    parsed = JSON.parse(current[rw] || '{}');
  } catch {
    parsed = {};
  }
  const ids = parsed.users ?? [];
  const found = await Promise.all(ids.map(id => ApiC.getJson(`users/${id}`).catch(() => null)));
  if (permissionFillTokens[rw] !== token) return;
  const fill = (id: string, values: string[], options: { value: string; text: string }[] = []): void => {
    const select = document.getElementById(id) as TomSelectLike | null;
    if (!select?.tomselect) return;
    select.tomselect.clear(true);
    options.forEach(option => select.tomselect.addOption(option));
    select.tomselect.setValue(values, true);
  };
  fill(`${rw}_select_teams`, (parsed.teams ?? []).map(id => `team:${id}`));
  fill(`${rw}_select_teamgroups`, (parsed.teamgroups ?? []).map(id => `teamgroup:${id}`));
  const people = found.filter(u => u !== null);
  fill(
    `${rw}_select_users`,
    people.map(u => `user:${u.userid}`),
    people.map(u => ({value: `user:${u.userid}`, text: `${u.fullname} (${u.email})`})),
  );
  const base = document.getElementById(`${rw}_select_base`) as HTMLSelectElement | null;
  if (base) base.value = String(current[`${rw}_base`]);
}

$('#permModal-canread').on('show.bs.modal', () => { fillPermissionWindow('canread'); });
$('#permModal-canwrite').on('show.bs.modal', () => { fillPermissionWindow('canwrite'); });

// the "Share" modal: grant read-only or read & write access to whoever is
// selected, on top of (never instead of) the existing lists -- unlike
// save-permissions/save-permissions-both, which replace a list wholesale.
// "Read & write" makes Visibility and Can write identical.
on('save-permissions-share', async (el: HTMLElement) => {
  const selected = [
    ...(($('#share_select_teams').val() as string[] | null) ?? []),
    ...(($('#share_select_teamgroups').val() as string[] | null) ?? []),
    ...(($('#share_select_users').val() as string[] | null) ?? []),
  ];
  const base = (document.getElementById('share_select_base') as HTMLSelectElement).value;
  if (selected.length === 0 && !base) return;
  const level = el.dataset.level;
  const current = await ApiC.getJson(`${entity.type}/${entity.id}`);
  const params: Record<string, string> = {};
  if (level === 'both') {
    // Read & write: Visibility and Can write end up with exactly the same
    // people -- whoever already had either, plus the new picks -- and the
    // same base level when one was chosen.
    const already = unionPermissionsJson(current.canread, current.canwrite);
    const everyone = [
      ...already.teams.map(id => `team:${id}`),
      ...already.teamgroups.map(id => `teamgroup:${id}`),
      ...already.users.map(id => `user:${id}`),
      ...selected,
    ];
    const same = mergePermissionsJson('{}', everyone);
    params['canread'] = same;
    params['canwrite'] = same;
    if (base) {
      params['canread_base'] = base;
      params['canwrite_base'] = base;
    }
  } else {
    if (selected.length > 0) params['canread'] = mergePermissionsJson(current.canread, selected);
    if (base) params['canread_base'] = base;
  }
  await ApiC.patch(`${entity.type}/${entity.id}`, params);
  await reloadElements(['canreadDiv', 'canwriteDiv']);
  // the modal's show.bs.modal handler re-syncs the picker from the entity's
  // current state next time it's opened, so nothing needs clearing here
});

on('select-lang', () => {
  const select = (document.getElementById('langSelect') as HTMLSelectElement);
  fetch(`app/controllers/UnauthRequestHandler.php?lang=${select.value}`).then(() => window.location.reload());
});

/* TOGGLE NEXT ACTION
 * An element with "toggle-next" as data-action value will appear clickable.
 * Clicking on it will toggle the "hidden" attribute of the next sibling element by default.
 */
on('toggle-next', (el: HTMLElement) => {
  let targetEl = el.nextElementSibling as HTMLElement;
  if (el.dataset.toggleTarget) {
    targetEl = document.getElementById(el.dataset.toggleTarget);
  }
  const isHidden = targetEl.toggleAttribute('hidden');
  el.setAttribute('aria-expanded', String(!isHidden));

  // might want to toggle another element with toggle-extra
  if (el.dataset.toggleTargetExtra) {
    document.getElementById(el.dataset.toggleTargetExtra).toggleAttribute('hidden');
  }

  // save the hidden state of the target element in localStorage
  if (targetEl.dataset.saveHidden) {
    localStorage.setItem(`${targetEl.dataset.saveHidden}-isHidden`, isHidden ? '1' : '0');
  }

  // now deal with icon of executor element
  toggleIcon(el, isHidden);
});

// START STORAGE
on('toggle-all-storage', (el: HTMLElement) => {
  // expand or collapse all storage nodes
  const root = document.getElementById('storageDiv');
  const state = el.dataset.expand === '1';
  if (root) {
    const detailsElements = root.querySelectorAll('details');
    detailsElements.forEach((details: HTMLDetailsElement) => {
      details.open = state;
    });
  }
});

on('rename-storage', (el: HTMLElement) => {
  const name = prompt('Name')?.trim();
  if (!name) return;
  ApiC.patch(`storage_units/${el.dataset.id}`, {name: name}).then(() => {
    reloadElements(['storageDiv']).then(() => {
      const parent: HTMLDetailsElement = document.querySelector(`details[data-id="${el.dataset.id}"]`);
      if (parent) {
        parent.open = true;
        // now open ancestors too
        getAncestorDetails(parent).forEach(details => details.open = true);
      }
    });
  });
});
on('add-storage-children', (el: HTMLElement) => {
  const unitName = prompt(i18next.t('location-name'));
  if (!unitName || !unitName.trim()) {
    return;
  }
  const params = {
    parent_id: el.dataset.parentId,
    name: unitName.trim(),
  };
  ApiC.post('storage_units', params).then(() => {
    reloadElements(['storageDiv']).then(() => {
      const parent: HTMLDetailsElement = document.querySelector(`details[data-id="${params.parent_id}"]`);
      if (parent) {
        parent.open = true;
        // now open ancestors too
        getAncestorDetails(parent).forEach(details => details.open = true);
      }
    });
  });
});
// CONTAINER DISTRIBUTION across multiple storage locations
// Each storage location in the "Add container" modal has a -/number/+ stepper.
// The user distributes a target number of containers (#containerMultiplierInput) across
// the locations; the steppers can never sum above the target, and the "Store containers"
// button is only enabled once they sum exactly to it.

/**
 * Read a non-negative integer from a number input. Blank, negative or non-integer
 * values (e.g. a manually typed 1.9) collapse to 0 so a fractional entry can never
 * feed the distribution math or submit a different count than what is shown.
 */
const intFromInput = (el: HTMLInputElement | null): number => {
  const value = el?.valueAsNumber ?? NaN;
  return Number.isInteger(value) && value >= 0 ? value : 0;
};

/** All the per-location quantity inputs currently rendered in the modal. */
const containerStepperInputs = (): HTMLInputElement[] =>
  Array.from(document.querySelectorAll('input[data-action="container-qty-input"]'));

/** The target total number of containers to distribute. */
const containerTarget = (): number =>
  intFromInput(document.getElementById('containerMultiplierInput') as HTMLInputElement | null);

/** The number of containers currently assigned across all locations. */
const containerAssigned = (): number =>
  containerStepperInputs().reduce((sum, input) => sum + intFromInput(input), 0);

/** Update the assigned/target counter and enable submit only at an exact match. */
function refreshContainerDistribution(): void {
  const target = containerTarget();
  const assigned = containerAssigned();
  const assignedEl = document.getElementById('containerAssignedCount');
  const targetEl = document.getElementById('containerTargetCount');
  if (assignedEl) assignedEl.textContent = String(assigned);
  if (targetEl) targetEl.textContent = String(target);
  const submitBtn = document.getElementById('storeContainersBtn') as HTMLButtonElement | null;
  if (submitBtn) submitBtn.disabled = target === 0 || assigned !== target;
}

/**
 * Sum of every stepper except the one passed in (identity match, robust whether or
 * not the input's own value has already been updated by the browser).
 */
const otherSteppersTotal = (except: HTMLInputElement): number =>
  containerStepperInputs()
    .filter(input => input !== except)
    .reduce((sum, input) => sum + intFromInput(input), 0);

/** Set a stepper to a value, clamped so the total assigned can never exceed the target. */
function setStepperValue(input: HTMLInputElement, value: number): void {
  const max = Math.max(0, containerTarget() - otherSteppersTotal(input));
  input.value = String(Math.min(Math.max(0, value), max));
  refreshContainerDistribution();
}

/** Clamp every stepper down when the target total is reduced below what is already assigned. */
function reclampAllSteppers(): void {
  const target = containerTarget();
  let running = 0;
  containerStepperInputs().forEach(input => {
    let value = intFromInput(input);
    if (running + value > target) {
      value = Math.max(0, target - running);
    }
    input.value = String(value);
    running += value;
  });
  refreshContainerDistribution();
}

/** Resolve the quantity input that belongs to a clicked +/- button. */
const stepperFor = (el: HTMLElement): HTMLInputElement | null =>
  document.querySelector(`input[data-action="container-qty-input"][data-storage-id="${el.dataset.storageId}"]`);

on('container-qty-plus', (el: HTMLElement) => {
  const input = stepperFor(el);
  if (input) setStepperValue(input, intFromInput(input) + 1);
});
on('container-qty-minus', (el: HTMLElement) => {
  const input = stepperFor(el);
  if (input) setStepperValue(input, intFromInput(input) - 1);
});

// primary and secondary storage of a registry entry: the picker is loaded when needed
on('open-storage-picker', async (el: HTMLElement) => {
  (await import(/* webpackChunkName: 'storage-picker' */ './storage-picker')).openStoragePicker(el);
});

on('make-primary-container', (el: HTMLElement) => {
  ApiC.patch(`${entity.type}/${entity.id}/containers/${el.dataset.id}`, { is_primary: 1 })
    .then(() => reloadElements(['storageDivContent']));
});

// the choice of the cap colour in the dialog that adds containers
const capHost = document.getElementById('containerCapColour');
const capChoice = capHost ? capColourPicker('') : null;
if (capHost && capChoice) {
  capHost.append(capChoice.element);
}

on('store-containers-distributed', () => {
  const submitBtn = document.getElementById('storeContainersBtn') as HTMLButtonElement | null;
  // guard against double submit: a disabled button means a batch is already in flight
  if (submitBtn?.disabled) {
    return;
  }
  const qty_stored = (document.getElementById('containerQtyStoredInput') as HTMLInputElement).value;
  const qty_unit = (document.getElementById('containerQtyUnitSelect') as HTMLSelectElement).value;
  const note = (document.getElementById('containerCommentInput') as HTMLInputElement | null)?.value.trim() ?? '';
  const storedAt = (document.getElementById('containerStoredAtInput') as HTMLInputElement | null)?.value ?? '';
  const expiresAt = (document.getElementById('containerExpiresInput') as HTMLInputElement | null)?.value ?? '';
  const postCalls = containerStepperInputs().flatMap(input => {
    const count = intFromInput(input);
    return Array.from({ length: count }, () =>
      ApiC.post(`${entity.type}/${entity.id}/containers/${input.dataset.storageId}`, {
        qty_stored: qty_stored,
        qty_unit: qty_unit,
        ...(note !== '' ? { comment: note } : {}),
        ...(storedAt !== '' ? { stored_at: storedAt } : {}),
        ...(capChoice && capChoice.get() !== '' ? { cap_colour: capChoice.get() } : {}),
        ...(expiresAt !== '' ? { expires_at: expiresAt } : {}),
      }),
    );
  });
  if (postCalls.length === 0) {
    return;
  }
  // lock the button while the batch runs so a second click cannot create a duplicate distribution
  if (submitBtn) submitBtn.disabled = true;
  // Execute all POST calls and reload elements after all are resolved
  Promise.all(postCalls)
    .then(() => {
      reloadElements(['storageDivContent']);
      $('#storageModal').modal('hide');
    })
    .catch((error) => notify.error(error))
    .finally(() => {
      if (submitBtn) submitBtn.disabled = false;
    });
});

// the steppers' number inputs and the target total fire 'input', not 'click', so they are
// handled with a delegated listener rather than via on()
const storageModalEl = document.getElementById('storageModal');
if (storageModalEl) {
  document.getElementById('container')?.addEventListener('input', (event: Event) => {
    const target = event.target as HTMLElement | null;
    const stepper = target?.closest('input[data-action="container-qty-input"]') as HTMLInputElement | null;
    if (stepper) {
      setStepperValue(stepper, intFromInput(stepper));
      return;
    }
    if (target?.id === 'containerMultiplierInput') {
      reclampAllSteppers();
    }
  });
  // reset all steppers each time the modal opens so a reopened modal starts clean
  $('#storageModal').on('show.bs.modal', () => {
    containerStepperInputs().forEach(input => { input.value = '0'; });
    refreshContainerDistribution();
  });
}

on('delete-storage-root', (el: HTMLElement) => ApiC.delete(`storage_units/${el.dataset.id}`).then(() => reloadElements(['storageDiv'])));

on('destroy-container', (el: HTMLElement) => {
  if (confirm(i18next.t('generic-delete-warning'))) {
    ApiC.delete(`${entity.type}/${entity.id}/containers/${el.dataset.id}`).then(() => reloadElements(['storageDivContent']));
  }
});

// the tubes of a box can be selected and removed together
const selectedTubes = (group: Element): HTMLInputElement[] => [...group.querySelectorAll<HTMLInputElement>('.storage-tube-select:checked')];

function refreshTubeSelection(group: Element | null): void {
  if (!group) return;
  const count = selectedTubes(group).length;
  const button = group.querySelector<HTMLElement>('.storage-remove-selected');
  if (button) {
    button.hidden = count === 0;
    const label = button.querySelector('.storage-remove-label');
    if (label) label.textContent = `Remove selected (${count})`;
  }
}

on('toggle-tube-select', (el: HTMLElement) => {
  refreshTubeSelection(el.closest('.storage-group'));
});

on('select-all-tubes', (el: HTMLElement) => {
  const group = el.closest('.storage-group');
  group?.querySelectorAll<HTMLInputElement>('.storage-tube-select').forEach(box => {
    box.checked = (el as HTMLInputElement).checked;
  });
  refreshTubeSelection(group ?? null);
});

on('destroy-selected-containers', async (el: HTMLElement) => {
  const group = el.closest('.storage-group');
  if (!group) return;
  const ids = selectedTubes(group).map(box => box.dataset.id);
  if (ids.length === 0 || !confirm(i18next.t('generic-delete-warning'))) return;
  for (const id of ids) {
    await ApiC.delete(`${entity.type}/${entity.id}/containers/${id}`);
  }
  await reloadElements(['storageDivContent']);
});

on('move-container', (el: HTMLElement) => {
  const modal = document.getElementById('moveStorageModal');
  if (!modal) return;
  modal.dataset.containerId = el.dataset.id;
  $('#moveStorageModal').modal('show');
});

on('move-storage', (el: HTMLElement) => {
  const modal = document.getElementById('moveStorageUnitModal');
  if (!modal) return;
  const storageId = el.dataset.id;
  modal.dataset.storageId = storageId;
  // disable self + descendants as valid targets
  modal.querySelectorAll('button[data-action="move-storage-target"]').forEach((btn: HTMLButtonElement) => {
    btn.disabled = false;
  });
  const selfDetails = modal.querySelector(`details[data-id="${storageId}"]`) as HTMLDetailsElement | null;
  const selfRoot = modal.querySelector(`.box[data-root-id="${storageId}"]`);
  const scope = selfDetails ?? selfRoot;
  if (scope) {
    scope.querySelectorAll('button[data-action="move-storage-target"]').forEach((btn: HTMLButtonElement) => {
      btn.disabled = true;
    });
    // also disable the root-level "Move here" if this unit is itself a root
    if (selfRoot) {
      const rootBtn = selfRoot.querySelector(':scope > div > div > button[data-action="move-storage-target"]') as HTMLButtonElement | null;
      if (rootBtn) rootBtn.disabled = true;
    }
  }
  $('#moveStorageUnitModal').modal('show');
});

on('move-storage-target', (el: HTMLElement) => {
  const modal = document.getElementById('moveStorageUnitModal');
  const storageId = modal?.dataset.storageId;
  const newParentId = el.dataset.id;
  if (!storageId || !newParentId) return;
  ApiC.patch(`storage_units/${storageId}`, { parent_id: parseInt(newParentId, 10) })
    .then(() => reloadElements(['storageDiv']))
    .catch((error) => notify.error(error));
});

on('move-storage-to-root', () => {
  const modal = document.getElementById('moveStorageUnitModal');
  const storageId = modal?.dataset.storageId;
  if (!storageId) return;
  ApiC.patch(`storage_units/${storageId}`, { parent_id: null })
    .then(() => reloadElements(['storageDiv']))
    .catch((error) => notify.error(error));
});

on('move-container-target', (el: HTMLElement) => {
  const modal = document.getElementById('moveStorageModal');
  const containerId = modal?.dataset.containerId;
  const newStorageId = el.dataset.id;
  if (!containerId || !newStorageId) return;
  ApiC.patch(`${entity.type}/${entity.id}/containers/${containerId}`, { storage_id: parseInt(newStorageId, 10) })
    .then(() => reloadElements(['storageDivContent']))
    .catch((error) => notify.error(error));
});

on('destroy-storage', (el: HTMLElement) => {
  if (confirm(i18next.t('generic-delete-warning'))) {
    ApiC.delete(`storage_units/${el.dataset.id}`).then(() => reloadElements(['storageDiv']));
  }
});

on('replace-with-next', (el: HTMLElement) => {
  const targetEl = el.nextElementSibling as HTMLElement;
  // show the target
  targetEl.toggleAttribute('hidden');
  // hide clicked element
  el.toggleAttribute('hidden');
});
// TODO this requires jquery for now. Not in BS5.
on('toggle-modal', (el: HTMLElement) => {
  const modalSelector = `#${el.dataset.target}`;
  showModalAndFocusFirstInput(modalSelector);
});

// autofocus the first input of a modal
function focusFirstTextInputOnShown(modalSelector: string) {
  const modal = document.querySelector<HTMLElement>(modalSelector);
  if (!modal) return;
  $(modal).one('shown.bs.modal', () => {
    modal.querySelector<HTMLElement>(
      'input:is([type="text"], [type="search"], [type="email"], [type="url"], [type="tel"], [type="password"], [type="number"]):not([disabled]):not([readonly]):not(.ts-wrapper input), ' +
      'input:not([type]):not([disabled]):not([readonly]):not(.ts-wrapper input), ' +
      'textarea:not([disabled]):not([readonly])',
    )?.focus();
  });
}

function ensureModalIsContainerChild(modal: HTMLElement): void {
  // we do that to avoid issues with sticky navbar/z-index
  if (modal.parentElement !== container) {
    container.appendChild(modal);
  }
}

export function showModal(modalSelector: string) {
  const modal = document.querySelector<HTMLElement>(modalSelector);
  if (!modal) return;

  ensureModalIsContainerChild(modal);
  $(modal).modal('show');
}

export function showModalAndFocusFirstInput(modalSelector: string) {
  focusFirstTextInputOnShown(modalSelector);
  showModal(modalSelector);
}

on('update-entity-body', async (el: HTMLElement) => {
  const redirectTarget = el.dataset.redirect;
  const shouldRedirect = redirectTarget === 'view' || redirectTarget === 'list' || redirectTarget === 'folder';
  const wasSaved = await updateEntityBody(shouldRedirect);
  if (shouldRedirect && wasSaved) {
    sessionStorage.setItem('flash_saved', i18next.t('saved'));
    let destination = '?mode=view&id=' + entity.id;
    if (redirectTarget === 'list') destination = window.location.pathname;
    // an entry filed in a folder goes back to that folder
    if (redirectTarget === 'folder') destination = el.dataset.folderUrl ?? window.location.pathname;
    window.location.replace(destination);
  }
});

on('search-pubchem', (el: HTMLElement) => {
  const inputEl = el.parentElement.parentElement.querySelector('input') as HTMLInputElement;
  if (!inputEl.checkValidity()) {
    inputEl.reportValidity();
    return;
  }
  const elOldHTML = mkSpin(el);
  const resultTableDiv = document.getElementById('pubChemSearchResultTableDiv');
  // we will handle errors differently here
  ApiC.getJson(`compounds?search_pubchem_${el.dataset.from}=${inputEl.value}`, { notifOnError: 0 }).then(json => {
    const compounds = Array.isArray(json) ? json : [json];
    const table = document.createElement('table');
    table.classList.add('table');

    // a good cas to try this code: 56392-17-7 (has 10 cids)
    const thead = document.createElement('thead');
    const headerRow = document.createElement('tr');
    ['CID', 'CAS', i18next.t('name'), i18next.t('import')].forEach(text => {
      const th = document.createElement('th');
      th.textContent = text;
      headerRow.appendChild(th);
    });
    thead.appendChild(headerRow);
    table.appendChild(thead);

    const tbody = document.createElement('tbody');
    table.appendChild(tbody);
    compounds.forEach(compound => {
      const row = document.createElement('tr');
      // CID column
      const cidCell = document.createElement('td');
      const cidLink = document.createElement('a');
      cidLink.href = `https://pubchem.ncbi.nlm.nih.gov/compound/${compound.cid}`;
      cidLink.classList.add('external-link');
      cidLink.target = '_blank';
      cidLink.rel = 'noopener';
      cidLink.textContent = compound.cid;
      cidCell.appendChild(cidLink);
      row.appendChild(cidCell);

      // CAS column
      const casCell = document.createElement('td');
      casCell.textContent = compound.cas;
      row.appendChild(casCell);

      // Name column
      const nameCell = document.createElement('td');
      nameCell.textContent = compound.name;
      row.appendChild(nameCell);

      // Import column
      const importCell = document.createElement('td');
      const importBtn = document.createElement('button');
      importBtn.classList.add('btn', 'btn-primary');
      importBtn.innerText = i18next.t('import');
      importBtn.dataset.cid = String(compound.cid);
      importBtn.dataset.action = 'import-compound';
      importCell.appendChild(importBtn);
      row.appendChild(importCell);

      tbody.appendChild(row);
    });
    // clear any previous result
    resultTableDiv.innerHTML = '';
    resultTableDiv.appendChild(table);
  }).catch(err => {
    console.error(err);
    resultTableDiv.innerText = err;
  }).finally(() => {
    mkSpinStop(el, elOldHTML);
  });
});

on('search-entity-from-compound', (el: HTMLElement) => {
  // try and grab the CAS for the search
  let query = (document.getElementById('compoundInput-cas_number') as HTMLInputElement).value;
  // if no cas, use the name
  if (!query) {
    query = (document.getElementById('compoundInput-name') as HTMLInputElement).value;
  }
  window.location.href = `${el.dataset.page}.php?q="${encodeURIComponent(query)}"`;
});

on('import-compound', (el: HTMLElement) => {
  const elOldHTML = mkSpin(el);
  const params = {cid: parseInt(el.dataset.cid, 10), action: Action.Duplicate};
  ApiC.post2location('compounds', params).then(() => {
    document.dispatchEvent(new CustomEvent('dataReload'));
  }).catch(err => {
    console.error(err);
  }).finally(() => {
    mkSpinStop(el, elOldHTML);
    el.setAttribute('disabled', 'disabled');
  });
});

on('create-resource-from-compound', (el: HTMLElement) => {
  const compoundId = (document.getElementById('compoundInput-id') as HTMLInputElement).value;
  // create either from template or category
  let payload = {};
  if (el.dataset.tplid) {
    payload = { template: el.dataset.tplid };
  } else if (el.dataset.catid) {
    payload = { category: parseInt(el.dataset.catid, 10) };
  }
  ApiC.post2location('items', payload).then(id => {
    // now create a link with that compound
    ApiC.post(`items/${id}/${LinkSubModel.CompoundsLinks}/${compoundId}`).then(() => {
      // also change the title
      const compoundName = (document.getElementById('compoundInput-name') as HTMLInputElement).value;
      ApiC.patch(`items/${id}`, {title: compoundName}).then(() => {
        window.location.href = `/database.php?mode=edit&id=${id}`;
      });
    });
  });
});

on('save-compound', (el: HTMLElement, event: Event) => {
  event.preventDefault();
  try {
    if (el.dataset.compoundId) { // edit
      const form = document.getElementById('editCompoundForm') as HTMLFormElement;
      const params = collectForm(form);
      ApiC.patch(`compounds/${el.dataset.compoundId}`, params).then(() => {
        document.dispatchEvent(new CustomEvent('dataReload'));
        $('#editCompoundModal').modal('hide');
        form.reset();
      });
    } else { // create
      const form = document.getElementById('createCompoundForm') as HTMLFormElement;
      const params = collectForm(form);
      ApiC.post2location('compounds', params).then(id => {
        ApiC.getJson(`compounds/${id}`).then((json) => {
          setTimeout(() => {
            toggleEditCompound(json);
          }, 500);
          document.dispatchEvent(new CustomEvent('dataReload'));
          $('#createCompoundModal').modal('hide');
          form.reset();
        });
      });
    }
  } catch (err) {
    notify.error(err);
    return;
  }
});
on('delete-compound', () => {
  const btn = document.getElementById('deleteCompoundsBtn');
  const idList = btn.dataset.target.split(',');
  if (!confirm(`Delete ${idList.length} compound(s)?`)) {
    return;
  }
  idList.forEach(id => ApiC.delete(`compounds/${id}`));
  document.dispatchEvent(new CustomEvent('dataReload'));
});
on('restore-compounds', () => {
  const btn = document.getElementById('restoreCompoundsBtn');
  const idList = btn.dataset.target.split(',');
  idList.forEach(id => ApiC.patch(`compounds/${id}`, {state: 1}));
  document.dispatchEvent(new CustomEvent('dataReload'));
});

// PASSWORD VISIBILITY TOGGLE
on('toggle-password', (el: HTMLElement) => {
  // toggle eye icon
  const icon = el.firstChild as HTMLElement;
  icon.classList.toggle('fa-eye');
  icon.classList.toggle('fa-eye-slash');

  // toggle input type
  const input = el.parentElement.parentElement.querySelector('input');

  let attribute = 'password';
  if (input.getAttribute('type') === 'password') {
    attribute = 'text';
  }
  input.type = attribute;
});

on('logout', () => {
  localStorage.setItem('logout_msg', '1');
  window.location.href = 'app/logout.php';
});

const logoutMessageDiv = document.getElementById('logoutMessage');
if (logoutMessageDiv  && localStorage.getItem('logout_msg')) {
  logoutMessageDiv.removeAttribute('hidden');
  clearLocalStorage();
}

on('ack-notif', (el: HTMLElement) => {
  // the element carrying data-ack isn't always the immediate parent -- the
  // navbar bell dropdown (head.html) wraps notifWeb's own markup in an
  // extra <span class="notif-body"> for its icon layout, unlike the plain
  // "notification history" page (notifications.html), so el.parentElement
  // alone would miss it there and silently skip marking the click as read
  const ackHost = el.closest('[data-ack]') as HTMLElement | null;
  if (ackHost && ackHost.dataset.ack === '0') {
    // is_ack must be sent explicitly -- UserNotifications::patch() used to
    // rely on a missing/omitted is_ack defaulting to true server-side, but
    // BinaryValue::tryFrom(0) resolves to a valid BinaryValue::False rather
    // than null, so that fallback never actually triggered and every click
    // here silently re-set is_ack back to 0 (still unread) no matter what.
    ApiC.patch(`${Model.User}/me/${Model.Notification}/${el.dataset.id}`, { is_ack: 1 }).then(() => {
      if (el.dataset.href) {
        window.location.href = el.dataset.href;
      } else {
        reloadElements(['navbarNotifDiv']);
      }
    });
  } else {
    if (el.dataset.href) {
      window.location.href = el.dataset.href;
    }
  }
});

on('destroy-notif', () => ApiC.delete(`${Model.User}/me/${Model.Notification}`).then(() => reloadElements(['navbarNotifDiv'])));

// "Mark as unread" button on the notification history page (notifications.html)
// -- that page is plain server-rendered, not a fragment kept in sync like
// navbarNotifDiv, so a full reload is the simplest way to reflect the change
on('unack-notif', (el: HTMLElement) => {
  ApiC.patch(`${Model.User}/me/${Model.Notification}/${el.dataset.id}`, { is_ack: 0 }).then(() => {
    window.location.reload();
  });
});

// CREATE EXPERIMENT, TEMPLATE or DATABASE item: main create button in top right
// Show more / Show less of a clamped Goals, Conclusion or Notes block (see fx-field.html)
on('toggle-field-more', (el: HTMLElement) => {
  const open = el.closest('.fx-field')?.classList.toggle('is-open') ?? false;
  el.setAttribute('aria-expanded', open ? 'true' : 'false');
  el.textContent = (open ? el.dataset.less : el.dataset.more) ?? '';
});

// Goals / Conclusion / Notes boxes on the edit page grow with their text, so a long value is never hidden behind a scrollbar
function growSummaryBox(box: HTMLTextAreaElement): void {
  box.style.height = 'auto';
  box.style.height = `${box.scrollHeight + 2}px`;
}
function growSummaryBoxes(): void {
  document.querySelectorAll<HTMLTextAreaElement>('.entity-summary-edit textarea').forEach(growSummaryBox);
}
document.addEventListener('input', (event) => {
  const box = event.target;
  if (box instanceof HTMLTextAreaElement && box.closest('.entity-summary-edit')) {
    growSummaryBox(box);
  }
});
window.addEventListener('load', growSummaryBoxes);
window.addEventListener('resize', growSummaryBoxes);

on('create-entity', async (el: HTMLElement, event: Event) => {
  event.preventDefault();
  const form = document.getElementById('createNewForm') as HTMLFormElement;
  const params = collectForm(form);
  if (el.dataset.tplid) {
    params['template'] = parseInt(el.dataset.tplid, 10);
  } else if (el.dataset.entityid) {
    params['entity'] = parseInt(el.dataset.entityid, 10);
  }
  // look for any tag present in the url, we will create the entry with these tags
  const urlParams = new URLSearchParams(document.location.search);
  const tags = urlParams.getAll('tags[]');
  if (tags) {
    params['tags'] = tags;
  }
  let page = 'experiments.php';
  if (el.dataset.type === 'experiments_templates') {
    page = 'templates.php';
  }
  if (el.dataset.type === 'items_types') {
    page = 'resources-templates.php';
  }
  if (el.dataset.type === 'database' || el.dataset.type === 'items') {
    el.dataset.type = 'items';
    page = 'database.php';
  }
  // the next dialog offers the folder of this entry first (see create-new.ts)
  if (el.dataset.type === 'experiments' || el.dataset.type === 'items' || el.dataset.type === 'database') {
    try {
      localStorage.setItem('create-last-folder', String(params['folder_id'] ?? ''));
    } catch {
      // localStorage might be unavailable
    }
  }
  const id = await ApiC.post2location(`${el.dataset.type}`, params);
  if (params['compound']) {
    await ApiC.post(`${el.dataset.type}/${id}/compounds_links/${params['compound']}`, {});
  }
  window.location.href = `${page}?mode=edit&id=${id}`;
});

on('report-bug', (el: HTMLElement, event: Event) => {
  event.preventDefault();
  el.querySelector('i').classList.add('moving-bug');
  setTimeout(() => window.location.assign('https://github.com/elabftw/elabftw/issues/new/choose'), 3000);
});

// TOGGLE ANONYMOUS READ ACCESS
on('toggle-anonymous-access', () => {
  ApiC.patch(`${entity.type}/${entity.id}`, {action: Action.AccessKey}).then(response => response.json()).then(json => {
    document.getElementById('anonymousAccessUrlDiv').toggleAttribute('hidden');
    (document.getElementById('anonymousAccessUrlInput') as HTMLInputElement).value = json.sharelink;
  });
});

on('reload-color', (el: HTMLElement) => {
  (el.nextElementSibling as HTMLInputElement).value = getRandomColor();
});

// CREATE CATEGORY OR STATUS
on('create-catstat', (el: HTMLElement, e: Event) => {
  e.preventDefault();
  // the same macro can be included more than once on one page (e.g. the
  // admin panel's Category manager tab, experiments + resources side by
  // side), so find this button's own modal/reload target instead of a
  // hardcoded id that would always hit the first instance on the page
  const modal = el.closest('.modal') as HTMLElement;
  const reloadTarget = el.dataset.reloadTarget ?? 'catStatDiv';
  try {
    const params = collectForm(modal);
    ApiC.post(`${Model.Team}/current/${el.dataset.endpoint}`, params).then(() => {
      $(modal).modal('toggle');
      reloadElements([reloadTarget]);
      clearForm(modal);
      // assign a new random color after clearing the form
      const colorInput = (modal.querySelector('input[type="color"]') as HTMLInputElement);
      colorInput.value = getRandomColor();
    });
  } catch (e) {
    console.error(e);
  }
});
// DESTROY CATEGORY/STATUS
on('destroy-catstat', (el: HTMLElement) => {
  if (confirm(i18next.t('generic-delete-warning'))) {
    ApiC.delete(`${Model.Team}/current/${el.dataset.endpoint}/${el.dataset.id}`)
      .then(() => el.parentElement.parentElement.parentElement.remove());
  }
});
on('copy-to-clipboard', (el: HTMLElement) => {
  navigator.clipboard.writeText((document.getElementById(el.dataset.target) as HTMLInputElement).value);
  // indicate that the data was copied by changing the icon into text and back into the icon
  const previousHTML = el.innerHTML;
  window.setTimeout(function() {
    el.innerHTML = previousHTML;
  }, 1337);
  el.innerText = i18next.t('copied');
});

// REMOVE COMPOUND LINK
on('delete-compound-link', (el: HTMLElement) => ApiC.delete(`${entity.type}/${entity.id}/${LinkSubModel.CompoundsLinks}/${el.dataset.id}`)
  .then(() => reloadElements(['compoundDiv'])));

// CLICK the NOW button of a time or date extra field
on('update-to-now', (el: HTMLElement) => {
  const input = el.closest('.input-group').querySelector('input');
  // use Luxon lib here
  const now = DateTime.local();
  // date format
  let format = 'yyyy-MM-dd';
  if (input.type === 'time') {
    format = 'HH:mm';
  }
  if (input.type === 'datetime-local') {
    /* eslint-disable-next-line quotes */
    format = "yyyy-MM-dd'T'HH:mm";
  }
  input.value = now.toFormat(format);
  // trigger change event so it is saved
  input.dispatchEvent(new Event('change'));
});

// TOGGLE BODY
on('toggle-body', (el: HTMLElement) => {
  const randId = el.dataset.randid;
  const bodyDiv = document.getElementById(randId);
  let action = 'hide';
  // transform the + in - and vice versa
  if (bodyDiv.hasAttribute('hidden')) {
    action = 'show';
  }
  toggleIcon(el, !bodyDiv.hasAttribute('hidden'));
  // don't reload body if it is already loaded for show action
  // and the hide action is just toggle hidden attribute and do nothing else
  if ((action === 'show' && bodyDiv.dataset.bodyLoaded) || action === 'hide') {
    bodyDiv.toggleAttribute('hidden');
    return;
  }

  const contentDiv = bodyDiv.querySelector('div');

  // prepare the get request
  const entityId = parseInt(el.dataset.id, 10);
  let queryUrl = `${el.dataset.type}/${entityId}`;
  // special case for revisions
  if (el.dataset.revid) {
    queryUrl += `/revisions/${el.dataset.revid}`;
  }
  ApiC.getJson(queryUrl).then(async json => {
    // skip extra fields on the revisions page (focus remains on body). See #6053
    if (window.location.pathname !== '/revisions.php') {
      // add extra fields elements from metadata json
      const entity = {type: el.dataset.type as EntityType, id: entityId};
      const MetadataC = new Metadata(entity, new JsonEditorHelper(entity));
      MetadataC.metadataDiv = contentDiv;
      MetadataC.display('view').then(() => {
        // go over all the type: url elements and create a link dynamically
        generateMetadataLink();
      });
    }
    // add html content
    contentDiv.innerHTML = json.body_html;

    // adjust the width of the children
    // get the width of the parent. The -30 is to make it smaller than parent even with the margins
    const width = document.getElementById('parent_' + randId).clientWidth - 30;
    bodyDiv.style.width = String(width);

    // ask mathjax to parse the freshly loaded body
    await MathJax.typesetPromise([bodyDiv]);

    TableSortingC.init();

    bodyDiv.toggleAttribute('hidden');
    bodyDiv.dataset.bodyLoaded = '1';
  });
});

on('autocomplete', (el: HTMLElement) => {
  // depending on the type of results, we will want different attributes and formatting
  let transformer = entity => {
    const cat = entity.category_title ? `${entity.category_title} - ` : '';
    const stat = entity.status_title ? `${entity.status_title} - ` : '';
    return `${entity.id} - ${cat}${stat}${entity.title}`;
  };
  // useid data attribute is used in admin panel to grab the userid from input
  if (el.dataset.target === 'users') {
    transformer = user => `${user.userid} - ${user.fullname} (${user.email})`;
  }
  if (el.dataset.target === 'compounds') {
    transformer = compound => `${compound.id} - ${compound.name} ${compound.cas_number ? ` (CAS: ${compound.cas_number})` : ''}`;
  }

  // use autocomplete jquery-ui plugin
  $(el).autocomplete({
    // this option is necessary or the autocomplete box will get lost under the permissions modal
    appendTo: el.dataset.identifier ? `#autocompleteAnchorDiv_${el.dataset.identifier}` : '',
    source: function(request: Record<string, string>, response: (data: Array<string>) => void): void {
      const term = (request.term || '').trim();
      // for East/Southeast Asian terms, we allow search with 1 grapheme
      const isShortScript = hasEastSEAsian(term);
      const minChars = isShortScript ? 1 : 3;
      if (countGraphemes(term) < minChars) {
        const msg = isShortScript ? [] : [i18next.t('type-3-chars')];
        response(msg);
        return;
        // TODO make it unselectable/grayed out or something, maybe once we use homegrown autocomplete
      }
      const queryTerm = ['experiments', 'items'].includes(el.dataset.target)
        ? escapeExtendedQuery(term)
        : term;

      const params = new URLSearchParams();
      params.set('q', queryTerm);

      // allow filtering users within a specific team
      if (el.dataset.team) {
        const teamId = document.getElementById(el.dataset.team) as HTMLInputElement | HTMLSelectElement;
        if (teamId?.value) {
          params.set('team', teamId.value);
        }
      }
      ApiC.getJson(`${el.dataset.target}/?${params.toString()}`).then(json => {
        if (!Array.isArray(json) || json.length === 0) {
          response([i18next.t('not-found')]);
          return;
        }
        response(json.map(entry => transformer(entry)));
      });
    },
  });
});

on('query', (el: HTMLElement) => {
  const url = new URL(window.location.href);
  // query format: order-sort
  const query = el.dataset.target.split('-');
  url.searchParams.set('order', query[0]);
  url.searchParams.set('sort', query[1]);
  window.location.href = url.href;
});

on(Action.EmailBookers, (el: HTMLElement, event: Event) => {
  event.preventDefault();
  const form = document.getElementById('notifySurroundingBookersForm') as HTMLFormElement;
  const params = collectForm(form);
  params['action'] = Action.EmailBookers;
  params['entity_id'] = entity.id;
  const button = (el as HTMLButtonElement);
  const buttonText = button.innerText;
  button.disabled = true;
  button.innerText = i18next.t('please-wait');
  ApiC.post('instance', params).then(() => {
    form.reset();
    $('#sendBookingsEmailModal').modal('hide');
    button.innerText = buttonText;
  }).catch(() => {
    button.innerText = i18next.t('error');
    // TODO don't hardcode colors
    button.style.backgroundColor = '#e6614c';
  }).finally(() => button.disabled = false);
});

on('delete-compounds', (el: HTMLElement) => {
  const idList = el.dataset.target.split(',');
  if (!confirm(i18next.t('multi-changes-confirm', { num: idList.length }))) {
    return;
  }
  idList.forEach(id => ApiC.delete(`compounds/${id}`));
  document.dispatchEvent(new CustomEvent('dataReload'));
});

on('scope-change', async (el: HTMLElement) => {
  // only set it in query if we want to, which prevents an issue on dashboard where value was taken from query param "scope"
  if (el.dataset.setQueryParam === '1') {
    const params = new URLSearchParams(document.location.search);
    params.set('scope', el.dataset.value);
    history.pushState(null, '', `?${params.toString()}`);
  }
  const userParams = {};
  userParams[el.dataset.target] = el.dataset.value;
  await ApiC.patch('users/me', userParams);
  await handleReloads(el.dataset.reload);
  document.dispatchEvent(new Event('scope-changed'));
});

/**
 * MAIN click listener on container
 */
document.getElementById('favoriteFilterTarget')?.addEventListener('change', () => {
  FavoriteFiltersC.updateTarget();
});
container.addEventListener('click', (event: Event) => {
  const rawTarget = event.target as HTMLElement | null;
  const el = rawTarget?.closest('[data-action]') as HTMLElement | null;
  if (!el || ! container.contains(el)) return;
  const set =  get(el.dataset.action);
  if (!set) return;
  // do not use for..of here!
  set.forEach(fn => {
    try {
      fn(el, event);
    } catch (err) {
      console.error('Handler error for action:', el.dataset.action, err);
      notify.error(err);
    }
  });
});

// Same dispatch as the click listener above, but for 'change' -- a
// deliberately separate data-change-action attribute rather than reusing
// data-action, since an element can be both clicked (its own data-action)
// and changed (e.g. a checkbox fires both), and conflating the two would
// fire a click-only handler a second time on every change. Needed for
// controls where "click" isn't the natural trigger, like a <select> or a
// plain <input type=file> (data-trigger='change' looks similar but is a
// wholly different, unrelated mechanism -- see triggerHandler() in
// misc.ts, built for inline-editable data-model/data-target fields, not
// data-action handlers; using it here silently calls the wrong code).
container.addEventListener('change', (event: Event) => {
  const rawTarget = event.target as HTMLElement | null;
  const el = rawTarget?.closest('[data-change-action]') as HTMLElement | null;
  if (!el || !container.contains(el)) return;
  const set = get(el.dataset.changeAction);
  if (!set) return;
  set.forEach(fn => {
    try {
      fn(el, event);
    } catch (err) {
      console.error('Handler error for change-action:', el.dataset.changeAction, err);
      notify.error(err);
    }
  });
});

function bindMoreFiltersOutsideClick(): void {
  document.querySelectorAll<HTMLElement>('[class*="-popover"]').forEach(popover => {
    const details = popover.closest('details');
    if (!details) return;

    document.addEventListener('click', event => {
      const target = event.target;
      if (details.open && target instanceof Node && !details.contains(target)) {
        details.open = false;
      }
    });
  });
}
