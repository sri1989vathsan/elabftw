<script lang="ts">
  import { onDestroy, onMount, tick } from 'svelte';
  import { ApiC } from '../api';
  import i18next from '../i18n';
  import { openCalendarSettings } from '../calendar-settings';
  import { core } from '../core';
  import {
    feedError as feedErrorStore,
    feedText as feedTextStore,
    feeds as feedsStore,
    loadCalendarSettings,
    refreshFeeds,
    toggleFeed,
    viewPrefs as prefsStore,
  } from '../calendarSettings';
  import { parseFeed } from '../icalFeed';
  import { readProjectCalendars, setProjectCalendar, setTaskCalendar, watchCalendarChoices, type CalendarChoices } from '../googleTaskCalendars';
  import { Model } from '../interfaces';
  import { saveUserPref, syncUserPrefs } from '../userPrefs';
  import { Notification as AppNotification } from '../Notifications.class';

  // The calendar page: the to-do tasks of the user (the deadline is when a task starts, its duration how long it lasts) in a day, week
  // or month view. A task block is moved by dragging it and made longer or shorter by dragging its lower edge; a click opens the task.
  // Events of other calendars (Google Calendar) come in through the 'elabftw:calendar-events' window event and are shown next to the tasks.

  type View = 'day' | 'week' | 'month';

  type CalEvent = {
    key: string;
    kind: 'task' | 'external';
    id: number;
    title: string;
    start: Date;
    end: Date;
    done: boolean;
    color: string;
    // the name of the calendar an external event comes from, and its id
    source?: string;
    calendar?: string;
    // the project of a task (0: none)
    project?: number;
    url?: string;
  };

  type RawTask = {
    id: number;
    body: string;
    deadline: string;
    duration_minutes?: number | null;
    completed_at: string | null;
    project_id?: number | null;
  };

  type Project = { id: number; name: string; parent_id: number | null };

  type GoogleCalendar = { id: string; summary: string; color: string; shown: boolean };

  type Placed = CalEvent & { top: number; height: number; lane: number; lanes: number };

  const t = i18next.t.bind(i18next);
  const notify = new AppNotification();

  // the height of an hour of the grid: by default the grid fits the working hours (the rest of the day is reached by scrolling), the + and -
  // buttons change it, and the choice is kept per account in this browser
  const ZOOM_KEY = 'elabftw-calendar-page-zoom';
  const MIN_HOUR = 24;
  const MAX_HOUR = 192;
  const SNAP = 15;
  // what the page remembers is kept per eLabFTW account (two people can use one browser)
  const account = (key: string): string => `${key}:${core.currentUserid ?? 0}`;
  const VIEW_KEY = 'elabftw-calendar-page-view';
  const TASK_COLOR = '#5f6b7a';
  const PALETTE = ['#0c58ab', '#7c3aed', '#1a7f4b', '#b45309', '#be185d', '#0f766e', '#c2410c', '#4d7c0f'];
  const HIDDEN_KEY = 'elabftw-calendar-page-hidden-projects';
  const DAY_MS = 86400000;

  function startOfDay(date: Date): Date {
    const copy = new Date(date);
    copy.setHours(0, 0, 0, 0);
    return copy;
  }

  function addDays(date: Date, days: number): Date {
    const copy = new Date(date);
    copy.setDate(copy.getDate() + days);
    return copy;
  }

  function mondayOf(date: Date): Date {
    const day = startOfDay(date);
    return addDays(day, -((day.getDay() + 6) % 7));
  }

  function isView(value: string | null): value is View {
    return value === 'day' || value === 'week' || value === 'month';
  }

  function savedView(): View {
    try {
      const stored = window.localStorage.getItem(account(VIEW_KEY));
      return isView(stored) ? stored : 'week';
    } catch {
      return 'week';
    }
  }

  function savedZoom(): number | null {
    try {
      const value = Number(window.localStorage.getItem(account(ZOOM_KEY)));
      return Number.isFinite(value) && value >= MIN_HOUR && value <= MAX_HOUR ? value : null;
    } catch {
      return null;
    }
  }

  let view: View = savedView();
  // pixels per hour chosen with the buttons (null: fit the working hours), and the height of the window the grid is measured against
  let zoom: number | null = savedZoom();
  let windowHeight = typeof window === 'undefined' ? 900 : window.innerHeight;
  $: fitHour = Math.min(MAX_HOUR, Math.max(MIN_HOUR, (windowHeight * 0.68 - 2) / Math.max(1, prefs.end - prefs.start)));
  $: HOUR = zoom ?? fitHour;

  // zooming keeps the hour at the top of the grid where it is
  async function setZoom(next: number | null): Promise<void> {
    const before = HOUR;
    const topHour = gridEl ? gridEl.scrollTop / before : 0;
    zoom = next === null ? null : Math.min(MAX_HOUR, Math.max(MIN_HOUR, Math.round(next)));
    try {
      if (zoom === null) window.localStorage.removeItem(account(ZOOM_KEY));
      else window.localStorage.setItem(account(ZOOM_KEY), String(zoom));
    } catch { /* the zoom is then just not remembered */ }
    await tick();
    if (gridEl) gridEl.scrollTop = topHour * HOUR;
  }
  let cursor = startOfDay(new Date());
  let tasks: CalEvent[] = [];
  let external: CalEvent[] = [];
  let loading = true;
  let gridEl: HTMLDivElement | null = null;
  let columnsEl: HTMLDivElement | null = null;
  let now = new Date();
  let scrolledFor = '';
  let refreshTimer: number | undefined;
  let clockTimer: number | undefined;
  // `from`: where the task was before the drag; `pointer`: where the mouse is (for the label that says where the task will end up)
  let drag: { key: string; mode: 'move' | 'resize'; start: Date; end: Date; from: { start: Date; end: Date }; pointer: { x: number; y: number } } | null = null;
  let suppressClick = false;
  // a region selected with the mouse on the empty grid (minutes of the day, in the column `index`), and the new task made from it
  let selection: { index: number; lo: number; hi: number } | null = null;
  let newTask: { start: Date; end: Date } | null = null;
  // the Google calendar of the new task, when the to-dos go to a Google Calendar (empty: the calendar of the sync settings)
  let calendarChoices: CalendarChoices = { usable: false, calendars: [], target: 'primary' };
  let newCalendar = '';
  // the Google calendar of each project (0 is no project), chosen in the Calendars menu
  let projectCalendars: Record<string, string> = readProjectCalendars();
  function chooseProjectCalendar(id: number, calendarId: string): void {
    setProjectCalendar(id, calendarId || null);
    projectCalendars = readProjectCalendars();
    // the sync puts the events of the project's tasks on that calendar
    window.dispatchEvent(new CustomEvent('todolist-changed'));
  }
  let stopCalendars: (() => void) | null = null;
  let newTitle = '';
  let newProject: number | null = null;
  let newBusy = false;
  let newTitleInput: HTMLInputElement | undefined;
  let monthDay: Date | null = null;
  // the calendars of the page: the projects of the tasks (each can be shown or hidden, 0 is "No project"), and the Google calendars
  let projects: Project[] = [];
  let hiddenProjects: number[] = readHidden();
  let googleState: 'unknown' | 'off' | 'needs' | 'ready' = 'unknown';
  let googleCalendars: GoogleCalendar[] = [];
  let menuOpen = false;
  // the calendars from a web address and how the grid looks are set in the calendar settings window (on any page): read here
  loadCalendarSettings();
  $: feeds = $feedsStore;
  $: feedText = $feedTextStore;
  $: feedError = $feedErrorStore;
  $: prefs = $prefsStore;
  let menuEl: HTMLElement | undefined;

  function closeMenu(event: Event): void {
    if (menuOpen && menuEl && !menuEl.contains(event.target as Node)) {
      menuOpen = false;
    }
    if (jumpOpen && jumpEl && !jumpEl.contains(event.target as Node)) {
      jumpOpen = false;
    }
  }

  // the title opens a small window to go to any month and year
  let jumpOpen = false;
  let jumpEl: HTMLElement | undefined;
  $: jumpYears = Array.from({ length: 41 }, (_, index) => cursor.getFullYear() - 20 + index);
  $: jumpMonths = Array.from({ length: 12 }, (_, index) => new Date(2000, index, 1).toLocaleDateString(undefined, { month: 'long' }));

  function jumpTo(year: number, month: number): void {
    // the same day of the month when it exists there (the 31st in a month of 30 days goes to the 1st)
    const day = cursor.getDate() <= new Date(year, month + 1, 0).getDate() ? cursor.getDate() : 1;
    cursor = startOfDay(new Date(year, month, view === 'month' ? 1 : day));
  }

  function isWeekend(date: Date): boolean {
    return date.getDay() === 0 || date.getDay() === 6;
  }

  function readHidden(): number[] {
    try {
      const parsed = JSON.parse(window.localStorage.getItem(account(HIDDEN_KEY)) ?? '[]') as unknown;
      return Array.isArray(parsed) ? parsed.filter((id): id is number => typeof id === 'number') : [];
    } catch {
      return [];
    }
  }

  // the days of the view, and the range read from the server (a day more on each side)
  $: days = view === 'day'
    ? [startOfDay(cursor)]
    : view === 'week'
      ? Array.from({ length: 7 }, (_, index) => addDays(mondayOf(cursor), index)).filter(day => prefs.weekends || !isWeekend(day))
      : Array.from({ length: 42 }, (_, index) => addDays(mondayOf(new Date(cursor.getFullYear(), cursor.getMonth(), 1)), index)).filter(day => prefs.weekends || !isWeekend(day));
  $: rangeKey = `${view}|${days[0].getTime()}|${days.length}`;
  $: if (rangeKey) void load();
  // the events of the calendars from web addresses, for the days read
  $: feedEvents = ((): CalEvent[] => {
    if (days.length === 0) return [];
    const range = { from: addDays(days[0], -1), to: addDays(days[days.length - 1], 2) };
    return feeds.filter(feed => feed.shown && feedText[feed.id] !== undefined).flatMap(feed => {
      try {
        return parseFeed(feedText[feed.id], range).map(item => ({
          key: `feed-${feed.id}-${item.key}`,
          kind: 'external' as const,
          id: 0,
          title: item.title,
          start: item.start,
          end: item.end,
          done: false,
          color: feed.color,
          source: feed.name,
          calendar: `feed:${feed.id}`,
        }));
      } catch {
        return [];
      }
    });
  })();
  $: shownGoogle = new Set(googleCalendars.filter(calendar => calendar.shown).map(calendar => calendar.id));
  $: undragged = [
    ...tasks.filter(task => !hiddenProjects.includes(task.project ?? 0)),
    ...feedEvents,
    ...external.filter(event => googleState !== 'ready' || event.calendar === undefined || shownGoogle.has(event.calendar)),
  ].map(event => (event.kind === 'task' ? { ...event, color: projectColor(event.project ?? 0) } : event));
  // `drag` is passed in so that the blocks are placed again whenever the mouse moves (Svelte only watches what the statement names)
  $: events = undragged.map(event => applyDrag(event, drag));
  // the project calendars: a colour each, a project with a parent is written "Parent / Project"
  $: projectChoices = [...projects].sort((a, b) => projectName(a.id).localeCompare(projectName(b.id)));
  $: sorted = [...projects].sort((a, b) => a.id - b.id);
  $: projectName = (id: number): string => {
    const project = projects.find(item => item.id === id);
    if (!project) return t('No project');
    const parent = project.parent_id === null ? null : projects.find(item => item.id === project.parent_id);
    return parent ? `${parent.name} / ${project.name}` : project.name;
  };
  $: projectColor = (id: number): string => {
    const index = sorted.findIndex(item => item.id === id);
    return index < 0 ? TASK_COLOR : PALETTE[index % PALETTE.length];
  };
  // only the projects that have a task in the days shown are listed, the ones that are hidden stay listed
  $: usedProjects = [...new Set([...tasks.map(task => task.project ?? 0), ...hiddenProjects])]
    .sort((a, b) => (a === 0 ? 1 : b === 0 ? -1 : projectName(a).localeCompare(projectName(b))));
  // an event that fills whole days (from midnight to midnight: holidays, birthdays) is not a block of the grid but a strip above it
  // the blocks stay in the lane they have while one is dragged (laying them out again around the dragged block made it, and its
  // neighbours, jump sideways as soon as it touched another one): only the dragged block takes its new time
  $: columns = view === 'month' ? [] : days.map(day => layoutDay(day, undragged, drag, HOUR));
  $: allDayRows = view === 'month' ? [] : days.map(day => events.filter(event => isAllDay(event) && event.start.getTime() < day.getTime() + DAY_MS && event.end.getTime() > day.getTime()));
  $: hasAllDay = allDayRows.some(list => list.length > 0);
  $: byDay = view === 'month' ? groupByDay(events, days) : new Map<string, CalEvent[]>();
  $: title = periodLabel(view, cursor, days);
  // the whole day is in the grid (the working hours are where it starts, the rest is reached by scrolling)
  const hourSpan = { first: 0, last: 24 };
  $: hours = Array.from({ length: hourSpan.last - hourSpan.first }, (_, index) => hourSpan.first + index);
  $: nowTop = (now.getHours() + now.getMinutes() / 60 - hourSpan.first) * HOUR;
  $: if (view !== 'month' && gridEl && scrolledFor !== rangeKey) {
    scrolledFor = rangeKey;
    gridEl.scrollTop = Math.max(0, prefs.start * HOUR);
  }
  $: try { window.localStorage.setItem(account(VIEW_KEY), view); saveUserPref(account(VIEW_KEY), view); } catch { /* the view is then just not remembered */ }

  function layoutDay(day: Date, list: CalEvent[], current: typeof drag, hourPx: number): Placed[] {
    const timed = list.filter(event => !isAllDay(event));
    const base = place(timed, day, hourSpan.first, hourPx);
    if (!current) return base;
    const original = base.find(item => item.key === current.key);
    const moved = timed.find(event => event.key === current.key);
    const rest = base.filter(item => item.key !== current.key);
    if (!moved) return rest;
    const placed = place([applyDrag(moved, current)], day, hourSpan.first, hourPx)[0];
    if (!placed) return rest;
    return [...rest, original ? { ...placed, lane: original.lane, lanes: original.lanes } : placed];
  }

  function applyDrag(event: CalEvent, current: typeof drag): CalEvent {
    return current && current.key === event.key ? { ...event, start: current.start, end: current.end } : event;
  }

  function isAllDay(event: CalEvent): boolean {
    const midnight = (date: Date): boolean => date.getHours() === 0 && date.getMinutes() === 0;
    return event.kind === 'external' && event.end.getTime() - event.start.getTime() >= DAY_MS - 3600000 && midnight(event.start) && midnight(event.end);
  }

  function sameDay(a: Date, b: Date): boolean {
    return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  }

  function dayKey(date: Date): string {
    return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`;
  }

  function groupByDay(list: CalEvent[], shown: Date[]): Map<string, CalEvent[]> {
    const map = new Map<string, CalEvent[]>();
    for (const day of shown) {
      const from = day.getTime();
      const to = from + DAY_MS;
      map.set(dayKey(day), list.filter(event => event.start.getTime() < to && event.end.getTime() > from).sort((a, b) => a.start.getTime() - b.start.getTime()));
    }
    return map;
  }

  // The events of one day side by side where they overlap: a lane per overlapping event, the width shared by the lanes of the cluster.
  function place(list: CalEvent[], day: Date, firstHour: number, hourPx: number): Placed[] {
    const from = day.getTime();
    const to = from + DAY_MS;
    const items = list
      .filter(event => event.start.getTime() < to && event.end.getTime() > from)
      // Same start: a stable order by key (task-2 before task-10), never by end or length, so resizing a task cannot swap it with its neighbour.
      .sort((a, b) => a.start.getTime() - b.start.getTime() || a.key.localeCompare(b.key, undefined, { numeric: true }));
    const out: Placed[] = [];
    let cluster: Placed[] = [];
    let laneEnds: number[] = [];
    let clusterEnd = 0;
    const flush = (): void => {
      for (const item of cluster) item.lanes = laneEnds.length;
      out.push(...cluster);
      cluster = [];
      laneEnds = [];
    };
    for (const event of items) {
      const start = Math.max(event.start.getTime(), from);
      const end = Math.min(event.end.getTime(), to);
      if (cluster.length > 0 && start >= clusterEnd) flush();
      let lane = laneEnds.findIndex(laneEnd => laneEnd <= start);
      if (lane === -1) {
        lane = laneEnds.length;
        laneEnds.push(end);
      } else {
        laneEnds[lane] = end;
      }
      clusterEnd = Math.max(clusterEnd, end);
      const top = (start - from) / 3600000 * hourPx - firstHour * hourPx;
      const height = Math.max(20, (end - start) / 3600000 * hourPx - 2);
      cluster.push({ ...event, top, height, lane, lanes: 1 });
    }
    flush();
    return out;
  }

  function periodLabel(mode: View, current: Date, shown: Date[]): string {
    if (mode === 'day') {
      return current.toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
    }
    if (mode === 'month') {
      return current.toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
    }
    const first = shown[0];
    const last = shown[shown.length - 1];
    const sameMonth = first.getMonth() === last.getMonth();
    const left = first.toLocaleDateString(undefined, sameMonth ? { day: 'numeric' } : { day: 'numeric', month: 'short' });
    const right = last.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
    return `${left} – ${right}`;
  }

  function timeText(date: Date): string {
    return date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hour12: false });
  }

  function hourClock(minute: number): string {
    return `${String(Math.floor(minute / 60) % 24).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;
  }

  function hourLabel(hour: number): string {
    return `${String(hour).padStart(2, '0')}:00`;
  }

  async function load(): Promise<void> {
    const from = addDays(days[0], -1);
    const to = addDays(days[days.length - 1], 2);
    const params = new URLSearchParams({ calendar: '1', deadline_from: from.toISOString(), deadline_to: to.toISOString() });
    try {
      const raw = await ApiC.getJson(`${Model.Todolist}?${params.toString()}`) as RawTask[];
      tasks = raw.filter(task => task.deadline).map(task => {
        const start = new Date(task.deadline);
        const minutes = Number(task.duration_minutes) > 0 ? Number(task.duration_minutes) : 30;
        return {
          key: `task-${task.id}`,
          kind: 'task' as const,
          id: Number(task.id),
          title: task.body,
          start,
          end: new Date(start.getTime() + minutes * 60000),
          done: task.completed_at !== null,
          color: TASK_COLOR,
          project: task.project_id ?? 0,
          url: `projectmanagement.php?task=${task.id}`,
        };
      });
    } catch (error) {
      notify.error(error instanceof Error ? error.message : 'Could not load the calendar.');
    } finally {
      loading = false;
    }
  }

  function toggleProject(id: number): void {
    hiddenProjects = hiddenProjects.includes(id) ? hiddenProjects.filter(value => value !== id) : [...hiddenProjects, id];
    try { window.localStorage.setItem(account(HIDDEN_KEY), JSON.stringify(hiddenProjects)); saveUserPref(account(HIDDEN_KEY), JSON.stringify(hiddenProjects)); } catch { /* not remembered */ }
  }

  function setAllProjects(on: boolean): void {
    hiddenProjects = on ? [] : usedProjects;
    try { window.localStorage.setItem(account(HIDDEN_KEY), JSON.stringify(hiddenProjects)); saveUserPref(account(HIDDEN_KEY), JSON.stringify(hiddenProjects)); } catch { /* not remembered */ }
  }

  // a Google calendar is shown or hidden by the sync (the same choice as in the panel of the to-dos)
  function toggleGoogle(calendar: GoogleCalendar): void {
    googleCalendars = googleCalendars.map(item => (item.id === calendar.id ? { ...item, shown: !item.shown } : item));
    window.dispatchEvent(new CustomEvent('elabftw:calendar-toggle', { detail: { id: calendar.id, on: !calendar.shown } }));
  }

  function connectGoogle(): void {
    window.dispatchEvent(new CustomEvent('elabftw:calendar-connect'));
  }

  function onGoogleList(event: Event): void {
    const detail = (event as CustomEvent<{ state: 'off' | 'needs' | 'ready'; calendars: GoogleCalendar[] }>).detail;
    googleState = detail?.state ?? 'off';
    googleCalendars = detail?.calendars ?? [];
  }

  async function loadProjects(): Promise<void> {
    try {
      projects = await ApiC.getJson(`${Model.TodolistProjects}?archived=0`) as Project[];
    } catch {
      projects = [];
    }
  }

  function go(direction: number): void {
    cursor = view === 'month'
      ? new Date(cursor.getFullYear(), cursor.getMonth() + direction, 1)
      : view === 'week'
        ? addDays(cursor, direction * 7)
        : nextShownDay(cursor, direction);
  }

  // one day further or back, over Saturday and Sunday when they are not shown
  function nextShownDay(from: Date, direction: number): Date {
    let day = addDays(from, direction);
    while (!prefs.weekends && isWeekend(day)) {
      day = addDays(day, direction);
    }
    return day;
  }

  function today(): void {
    cursor = startOfDay(new Date());
  }

  function openDay(day: Date): void {
    cursor = startOfDay(day);
    view = 'day';
  }

  // ---- dragging a task block: the block itself moves it (to another time, or another day in the week view), its lower edge changes
  // how long it lasts; both snap to 15 minutes and are saved when the mouse is let go
  function startDrag(pointer: PointerEvent, event: Placed, mode: 'move' | 'resize'): void {
    if (event.kind !== 'task' || pointer.button !== 0) return;
    const startX = pointer.clientX;
    const startY = pointer.clientY;
    const origin = { start: new Date(event.start), end: new Date(event.end) };
    const columnWidth = columnsEl && days.length > 0 ? columnsEl.clientWidth / days.length : 1;
    let moved = false;
    const move = (e: PointerEvent): void => {
      const dy = e.clientY - startY;
      const dx = e.clientX - startX;
      if (!moved && Math.hypot(dx, dy) < 4) return;
      moved = true;
      const minutes = Math.round(dy / HOUR * 60 / SNAP) * SNAP;
      if (mode === 'resize') {
        const end = new Date(Math.max(origin.start.getTime() + SNAP * 60000, origin.end.getTime() + minutes * 60000));
        drag = { key: event.key, mode, start: origin.start, end, from: origin, pointer: { x: e.clientX, y: e.clientY } };
        return;
      }
      let dayShift = 0;
      if (view === 'week') {
        const index = days.findIndex(day => sameDay(day, origin.start));
        const target = Math.min(days.length - 1, Math.max(0, index + Math.round(dx / columnWidth)));
        dayShift = index < 0 ? 0 : Math.round((days[target].getTime() - days[index].getTime()) / DAY_MS);
      }
      const shiftMs = (dayShift * 24 * 60 + minutes) * 60000;
      const start = new Date(origin.start.getTime() + shiftMs);
      // a move to another day keeps the clock time (summer time must not shift the task by an hour)
      if (dayShift !== 0) {
        start.setTime(addDays(origin.start, dayShift).getTime() + minutes * 60000);
      }
      drag = { key: event.key, mode, start, end: new Date(start.getTime() + (origin.end.getTime() - origin.start.getTime())), from: origin, pointer: { x: e.clientX, y: e.clientY } };
    };
    const up = async (): Promise<void> => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      const result = drag;
      drag = null;
      if (!moved || !result) return;
      suppressClick = true;
      window.setTimeout(() => { suppressClick = false; }, 0);
      try {
        const payload = result.mode === 'resize'
          ? { duration_minutes: Math.round((result.end.getTime() - result.start.getTime()) / 60000) }
          : { deadline: result.start.toISOString() };
        await ApiC.patch(`${Model.Todolist}/${event.id}`, { ...payload, notifOnSaved: 0 });
        window.dispatchEvent(new CustomEvent('todolist-changed'));
      } catch (error) {
        notify.error(error instanceof Error ? error.message : 'Could not save the change.');
      }
      await load();
    };
    pointer.preventDefault();
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  }

  // ---- selecting a region of the empty grid with the mouse: a window asks for the title, then a task is made that begins at the top of
  // the region and ends at the bottom of it (15 minutes at least)
  function startSelect(pointer: PointerEvent, index: number): void {
    if (pointer.button !== 0 || !columnsEl || (pointer.target as HTMLElement).closest('.cal-ev, .cal-select-box')) return;
    const top = columnsEl.getBoundingClientRect().top;
    const minuteAt = (y: number): number => Math.min(1440 - SNAP, Math.max(0, Math.floor(((y - top) / HOUR * 60 + hourSpan.first * 60) / SNAP) * SNAP));
    const anchor = minuteAt(pointer.clientY);
    const startY = pointer.clientY;
    let moved = false;
    const move = (e: PointerEvent): void => {
      if (!moved && Math.abs(e.clientY - startY) < 4) return;
      moved = true;
      const here = minuteAt(e.clientY);
      selection = { index, lo: Math.min(anchor, here), hi: Math.max(anchor, here) + SNAP };
    };
    const up = (): void => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      const chosen = selection;
      selection = null;
      if (!moved || !chosen) return;
      const day = days[index];
      void openNewTask(new Date(day.getFullYear(), day.getMonth(), day.getDate(), 0, chosen.lo), new Date(day.getFullYear(), day.getMonth(), day.getDate(), 0, chosen.hi));
    };
    pointer.preventDefault();
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  }

  async function openNewTask(start: Date, end: Date): Promise<void> {
    newTask = { start, end };
    newTitle = '';
    newCalendar = '';
    await tick();
    newTitleInput?.focus();
  }

  function closeNewTask(): void {
    newTask = null;
    newBusy = false;
  }

  async function saveNewTask(): Promise<void> {
    if (!newTask || newTitle.trim() === '') return;
    newBusy = true;
    try {
      const createdId = await ApiC.post2location(Model.Todolist, {
        notifOnSaved: 0,
        content: newTitle.trim(),
        deadline: newTask.start.toISOString(),
        duration_minutes: Math.max(5, Math.min(1440, Math.round((newTask.end.getTime() - newTask.start.getTime()) / 60000))),
        project_id: newProject,
      });
      if (newCalendar !== '') {
        setTaskCalendar(createdId, newCalendar);
      }
      window.dispatchEvent(new CustomEvent('todolist-changed'));
      newTask = null;
      await load();
    } catch (error) {
      notify.error(error instanceof Error ? error.message : 'Could not create the task.');
    } finally {
      newBusy = false;
    }
  }

  function onLinkClick(event: MouseEvent): void {
    if (suppressClick) {
      event.preventDefault();
      event.stopPropagation();
    }
  }

  function onExternal(event: Event): void {
    const detail = (event as CustomEvent<{ events: Array<{ key: string; calendar?: string; title: string; start: string; end: string; color?: string; source?: string; url?: string }> }>).detail;
    external = (detail?.events ?? []).map(item => ({
      key: item.key,
      kind: 'external' as const,
      id: 0,
      title: item.title,
      start: new Date(item.start),
      end: new Date(item.end),
      done: false,
      color: item.color ?? '#7c3aed',
      source: item.source,
      calendar: item.calendar,
      url: item.url,
    }));
  }

  onMount(() => {
    // the view and the hidden projects chosen in another browser
    void syncUserPrefs().then(changed => {
      if (!changed) return;
      view = savedView();
      hiddenProjects = readHidden();
    });
    window.addEventListener('todolist-changed', load);
    window.addEventListener('elabftw:calendar-events', onExternal);
    window.addEventListener('elabftw:calendar-list', onGoogleList);
    stopCalendars = watchCalendarChoices(choices => { calendarChoices = choices; });
    void loadProjects();
    refreshFeeds(true);
    // a request for the events of other calendars, for the days that are shown (answered by the sync, when it is on)
    window.dispatchEvent(new CustomEvent('elabftw:calendar-ready'));
    // refreshed while the page is on screen: tasks edited in a popup, by another person, in another tab
    refreshTimer = window.setInterval(() => {
      if (!document.hidden && drag === null) {
        void load();
        refreshFeeds();
      }
    }, 20000);
    clockTimer = window.setInterval(() => { now = new Date(); }, 30000);
  });

  onDestroy(() => {
    window.removeEventListener('todolist-changed', load);
    window.removeEventListener('elabftw:calendar-events', onExternal);
    window.removeEventListener('elabftw:calendar-list', onGoogleList);
    stopCalendars?.();
    window.clearInterval(refreshTimer);
    window.clearInterval(clockTimer);
  });

  // what the sync needs to know to ask for the right days
  $: if (typeof window !== 'undefined' && days.length > 0) {
    window.dispatchEvent(new CustomEvent('elabftw:calendar-range', { detail: { from: addDays(days[0], -1).toISOString(), to: addDays(days[days.length - 1], 2).toISOString() } }));
  }
</script>

<svelte:window bind:innerHeight={windowHeight} on:click={closeMenu} on:keydown={event => { if (event.key === 'Escape') { menuOpen = false; jumpOpen = false; newTask = null; } }} />

<div class='cal-page'>
  <div class='cal-toolbar'>
    <div class='cal-nav'>
      <button type='button' class='btn btn-secondary btn-sm' on:click={today}>{t('Today')}</button>
      <button type='button' class='btn btn-ghost btn-sm' aria-label={t('Previous')} on:click={() => go(-1)}><i class='fas fa-chevron-left' aria-hidden='true'></i></button>
      <button type='button' class='btn btn-ghost btn-sm' aria-label={t('Next')} on:click={() => go(1)}><i class='fas fa-chevron-right' aria-hidden='true'></i></button>
      <div class='cal-jump' bind:this={jumpEl}>
        <button type='button' class='cal-title-button' aria-haspopup='true' aria-expanded={jumpOpen} title={t('Go to a month or year')} on:click={() => { jumpOpen = !jumpOpen; }}>
          <h2 class='cal-title'>{title}</h2><i class='fas fa-caret-down ml-1' aria-hidden='true'></i>
        </button>
        {#if jumpOpen}
          <div class='cal-jump-panel' role='group' aria-label={t('Go to a month or year')}>
            <select class='form-control form-control-sm' aria-label={t('Month')} value={cursor.getMonth()} on:change={event => jumpTo(cursor.getFullYear(), Number(event.currentTarget.value))}>
              {#each jumpMonths as name, index (index)}
                <option value={index}>{name}</option>
              {/each}
            </select>
            <select class='form-control form-control-sm' aria-label={t('Year')} value={cursor.getFullYear()} on:change={event => jumpTo(Number(event.currentTarget.value), cursor.getMonth())}>
              {#each jumpYears as year (year)}
                <option value={year}>{year}</option>
              {/each}
            </select>
          </div>
        {/if}
      </div>
    </div>
    <div class='cal-right'>
      {#if view !== 'month'}
        <div class='cal-zoom btn-group' role='group' aria-label={t('Zoom')}>
          <button type='button' class='btn btn-ghost btn-sm' data-cal-zoom='out' aria-label={t('Zoom out')} title={t('Zoom out')} disabled={HOUR <= MIN_HOUR} on:click={() => setZoom(HOUR / 1.25)}><i class='fas fa-magnifying-glass-minus' aria-hidden='true'></i></button>
          <button type='button' class='btn btn-ghost btn-sm' data-cal-zoom='reset' aria-label={t('Fit the working hours')} title={t('Fit the working hours')} disabled={zoom === null} on:click={() => setZoom(null)}><i class='fas fa-arrows-up-down' aria-hidden='true'></i></button>
          <button type='button' class='btn btn-ghost btn-sm' data-cal-zoom='in' aria-label={t('Zoom in')} title={t('Zoom in')} disabled={HOUR >= MAX_HOUR} on:click={() => setZoom(HOUR * 1.25)}><i class='fas fa-magnifying-glass-plus' aria-hidden='true'></i></button>
        </div>
      {/if}
    <div class='cal-views' role='group' aria-label={t('View')}>
      {#each ['day', 'week', 'month'] as mode (mode)}
        <button type='button' class='btn btn-sm' class:btn-primary={view === mode} class:btn-ghost={view !== mode} aria-pressed={view === mode} on:click={() => { view = mode as View; }}>
          {mode === 'day' ? t('Day') : mode === 'week' ? t('Week') : t('Month')}
        </button>
      {/each}
    </div>
      <div class='cal-menu' bind:this={menuEl}>
        <button type='button' class='btn btn-secondary btn-sm' aria-haspopup='true' aria-expanded={menuOpen} on:click={() => { menuOpen = !menuOpen; }}>
          <i class='fas fa-layer-group fa-fw mr-1' aria-hidden='true'></i><span class='cal-btn-label'>{t('Calendars')}</span> <i class='fas fa-caret-down' aria-hidden='true'></i>
        </button>
        {#if menuOpen}
          <div class='cal-menu-panel' role='group' aria-label={t('Calendars')}>
            <div class='cal-menu-head'>
              <span class='cal-sources-title'>{t('My tasks')}</span>
              {#if usedProjects.length > 1}
                <span>
                  <button type='button' class='btn btn-ghost btn-sm' on:click={() => setAllProjects(true)}>{t('All')}</button>
                  <button type='button' class='btn btn-ghost btn-sm' on:click={() => setAllProjects(false)}>{t('None')}</button>
                </span>
              {/if}
            </div>
            {#each usedProjects as id (id)}
              <label class='cal-source' class:cal-off={hiddenProjects.includes(id)} style='--c:{projectColor(id)}'>
                <input type='checkbox' checked={!hiddenProjects.includes(id)} on:change={() => toggleProject(id)} />
                <span class='cal-dot'></span>{id === 0 ? t('No project') : projectName(id)}
              </label>
            {:else}
              <span class='pm-muted small'>{t('No tasks in these days')}</span>
            {/each}
            {#if calendarChoices.usable && usedProjects.length > 0}
              <div class='cal-menu-head'><span class='cal-sources-title'>{t('Google calendar of each project')}</span></div>
              {#each usedProjects as id (id)}
                <label class='cal-project-calendar small'>
                  <span class='cal-project-name' style='--c:{projectColor(id)}'><span class='cal-dot'></span>{id === 0 ? t('No project') : projectName(id)}</span>
                  <select class='form-control form-control-sm' value={projectCalendars[String(id)] ?? ''} on:change={event => chooseProjectCalendar(id, event.currentTarget.value)}>
                    <option value=''>{t('The sync settings')}</option>
                    {#each calendarChoices.calendars as calendar (calendar.id)}
                      <option value={calendar.id}>{calendar.summary}</option>
                    {/each}
                  </select>
                </label>
              {/each}
            {/if}
            <div class='cal-menu-head'><span class='cal-sources-title'>{t('Google calendars')}</span></div>
            {#if googleState === 'ready'}
              {#each googleCalendars as calendar (calendar.id)}
                <label class='cal-source' class:cal-off={!calendar.shown} style='--c:{calendar.color}'>
                  <input type='checkbox' checked={calendar.shown} on:change={() => toggleGoogle(calendar)} />
                  <span class='cal-dot'></span>{calendar.summary}
                </label>
              {/each}
            {/if}
            {#if googleState === 'unknown'}
              <span class='pm-muted small'>{t('Google is not set up here: ask the administrator to turn on the Google sync.')}</span>
            {:else}
              {#if googleState === 'needs'}
                <button type='button' class='btn btn-secondary btn-sm' on:click={connectGoogle}>{t('Show my Google calendars')}</button>
                <span class='pm-muted small'>{t('Allow Google Calendar once to choose which calendars are shown here.')}</span>
              {/if}
            {/if}
            {#if feeds.length > 0}
              <div class='cal-menu-head'><span class='cal-sources-title'>{t('Calendars from a web address')}</span></div>
              {#each feeds as feed (feed.id)}
                <label class='cal-source' class:cal-off={!feed.shown} style='--c:{feed.color}'>
                  <input type='checkbox' checked={feed.shown} on:change={() => toggleFeed(feed.id)} />
                  <span class='cal-dot'></span>{feed.name}
                  {#if feedError[feed.id] && feed.shown}<i class='fas fa-triangle-exclamation text-danger' title={feedError[feed.id]} aria-label={feedError[feed.id]}></i>{/if}
                </label>
              {/each}
            {/if}
            <div class='cal-menu-foot'>
              <button type='button' class='btn btn-ghost btn-sm' on:click={() => { menuOpen = false; openCalendarSettings(); }}>
                <i class='fas fa-gear fa-fw mr-1' aria-hidden='true'></i>{t('Settings')}
              </button>
              <span class='pm-muted small'>{t('Connect Google, add a calendar from a web address or share your tasks in Settings.')}</span>
            </div>
          </div>
        {/if}
      </div>
    </div>
  </div>

  <div class='cal-main'>
  <div class='cal-view-area'>
  {#if view === 'month'}
    <div class='cal-month' style='--cols:{prefs.weekends ? 7 : 5}'>
      {#each days.slice(0, prefs.weekends ? 7 : 5) as day (day.getTime())}
        <div class='cal-month-head'>{day.toLocaleDateString(undefined, { weekday: 'short' })}</div>
      {/each}
      {#each days as day (day.getTime())}
        {@const list = byDay.get(dayKey(day)) ?? []}
        <div class='cal-month-cell' class:cal-other={day.getMonth() !== cursor.getMonth()} class:cal-today={sameDay(day, now)}>
          <button type='button' class='cal-month-num' on:click={() => openDay(day)} title={t('Open this day')}>{day.getDate()}</button>
          {#each list.slice(0, 3) as event (event.key)}
            <a class='cal-chip' class:cal-done={event.done} style='--c:{event.color}' href={event.url ?? '#'} data-open-task-popup={event.kind === 'task' ? event.id : undefined} title={event.title} on:click={onLinkClick}>
              {#if !isAllDay(event)}<span class='cal-chip-time'>{timeText(event.start)}</span> {/if}{event.title}
            </a>
          {/each}
          {#if list.length > 3}
            <button type='button' class='cal-more' on:click={() => openDay(day)}>+{list.length - 3} {t('more')}</button>
          {/if}
        </div>
      {/each}
    </div>
  {:else}
    <div class='cal-head' style='--n:{days.length}'>
      <div class='cal-gutter'></div>
      {#each days as day (day.getTime())}
        <button type='button' class='cal-day-head' class:cal-today={sameDay(day, now)} on:click={() => openDay(day)}>
          <span class='cal-dow'>{day.toLocaleDateString(undefined, { weekday: 'short' })}</span>
          <span class='cal-dom'>{day.getDate()}</span>
        </button>
      {/each}
    </div>
    {#if hasAllDay}
      <div class='cal-head cal-allday' style='--n:{days.length}'>
        <div class='cal-gutter'></div>
        {#each allDayRows as list, index (index)}
          <div class='cal-allday-cell'>
            {#each list as event (event.key)}
              <span class='cal-allday-chip' style='--c:{event.color}' title={`${event.title}${event.source ? `  (${event.source})` : ''}`}>{event.title}</span>
            {/each}
          </div>
        {/each}
      </div>
    {/if}
    <div class='cal-grid' data-cal-grid bind:this={gridEl}>
      <div class='cal-body' style='height:{HOUR * hours.length}px'>
        <div class='cal-hours'>
          {#each hours as hour (hour)}
            <div class='cal-hour' style='top:{(hour - hourSpan.first) * HOUR}px'><span>{hour === hourSpan.first ? '' : hourLabel(hour)}</span></div>
          {/each}
        </div>
        <div class='cal-columns' bind:this={columnsEl} style='--n:{days.length}'>
          {#each hours as hour (hour)}
            <div class='cal-line' style='top:{(hour - hourSpan.first) * HOUR}px'></div>
          {/each}
          {#each days as day, index (day.getTime())}
            <div class='cal-col' class:cal-today={sameDay(day, now)} class:cal-drop={drag !== null && sameDay(day, drag.start)} style='left:{index / days.length * 100}%;width:{100 / days.length}%' role='presentation' on:pointerdown={(pointer) => startSelect(pointer, index)}>
              {#each columns[index] ?? [] as event (event.key)}
                <a
                  class='cal-ev'
                  class:cal-done={event.done}
                  class:cal-dragging={drag !== null && drag.key === event.key}
                  class:cal-external={event.kind === 'external'}
                  style='top:{event.top}px;height:{event.height}px;left:{event.lane / event.lanes * 100}%;width:{100 / event.lanes}%;--c:{event.color}'
                  href={event.url ?? '#'}
                  data-open-task-popup={event.kind === 'task' ? event.id : undefined}
                  draggable='false'
                  title={`${timeText(event.start)}–${timeText(event.end)}  ${event.title}${event.source ? `  (${event.source})` : ''}`}
                  on:pointerdown={(pointer) => startDrag(pointer, event, 'move')}
                  on:click={onLinkClick}
                >
                  <span class='cal-ev-time'>{timeText(event.start)}–{timeText(event.end)}</span>
                  <span class='cal-ev-title'>{event.title}</span>
                  {#if event.kind === 'task'}
                    <span class='cal-resize' role='presentation' title={t('Drag to change how long it takes')} on:pointerdown|stopPropagation={(pointer) => startDrag(pointer, event, 'resize')}></span>
                  {/if}
                </a>
              {/each}
              {#if drag && drag.mode === 'move' && sameDay(day, drag.from.start)}
                <div class='cal-ghost' style='top:{((drag.from.start.getTime() - day.getTime()) / 3600000 - hourSpan.first) * HOUR}px;height:{Math.max(20, (drag.from.end.getTime() - drag.from.start.getTime()) / 3600000 * HOUR - 2)}px'></div>
              {/if}
              {#if selection && selection.index === index}
                <div class='cal-select-box' style='top:{(selection.lo / 60 - hourSpan.first) * HOUR}px;height:{(selection.hi - selection.lo) / 60 * HOUR}px'>
                  {hourClock(selection.lo)}–{hourClock(selection.hi)}
                </div>
              {/if}
              {#if sameDay(day, now) && nowTop >= 0 && nowTop <= HOUR * hours.length}
                <div class='cal-now' style='top:{nowTop}px'></div>
              {/if}
            </div>
          {/each}
        </div>
      </div>
    </div>
  {/if}
  {#if loading}<p class='pm-muted small mt-2'>{t('Loading')}…</p>{/if}
  </div>
  </div>
</div>

{#if drag}
  <div class='cal-drag-tip' style='left:{drag.pointer.x + 14}px;top:{drag.pointer.y + 14}px'>
    {drag.start.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' })} · {timeText(drag.start)}–{timeText(drag.end)}
  </div>
{/if}

{#if newTask}
  <div class='cal-modal-backdrop' role='presentation' on:mousedown|self={closeNewTask}>
    <form class='cal-modal' role='dialog' aria-modal='true' aria-labelledby='cal-new-title' on:submit|preventDefault={saveNewTask}>
      <h3 id='cal-new-title' class='h5'>{t('New task')}</h3>
      <div class='small'>
        <i class='fas fa-clock fa-fw mr-1' aria-hidden='true'></i>{newTask.start.toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' })}, {timeText(newTask.start)}–{timeText(newTask.end)}
      </div>
      <label class='cal-modal-field'>
        <span class='small'>{t('Title')}</span>
        <input class='form-control' type='text' bind:this={newTitleInput} bind:value={newTitle} autocomplete='off' />
      </label>
      <label class='cal-modal-field'>
        <span class='small'>{t('Project')}</span>
        <select class='form-control' bind:value={newProject}>
          <option value={null}>{t('Unfiled')}</option>
          {#each projectChoices as project (project.id)}
            <option value={project.id}>{projectName(project.id)}</option>
          {/each}
        </select>
      </label>
      {#if calendarChoices.usable}
        <label class='cal-modal-field'>
          <span class='small'>{t('Google calendar')}</span>
          <select class='form-control' bind:value={newCalendar}>
            <option value=''>{t('The calendar of the project or of the sync settings')}</option>
            {#each calendarChoices.calendars as calendar (calendar.id)}
              <option value={calendar.id}>{calendar.summary}</option>
            {/each}
          </select>
        </label>
      {/if}
      <div class='cal-modal-buttons'>
        <button type='button' class='btn btn-ghost' on:click={closeNewTask}>{t('Cancel')}</button>
        <button type='submit' class='btn btn-primary' disabled={newBusy || newTitle.trim() === ''}>{t('Add task')}</button>
      </div>
    </form>
  </div>
{/if}

<style>
  .cal-page {
    --cal-line: color-mix(in srgb, var(--secondary, #888) 28%, transparent);
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
  }

  .cal-toolbar {
    align-items: center;
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
    justify-content: space-between;
  }

  .cal-nav {
    align-items: center;
    display: flex;
    flex-wrap: wrap;
    gap: 0.35rem;
  }

  .cal-title {
    font-size: 1.15rem;
    margin: 0;
  }

  .cal-jump {
    margin-left: 0.5rem;
    position: relative;
  }

  .cal-title-button {
    align-items: center;
    background: none;
    border: 0;
    color: inherit;
    cursor: pointer;
    display: flex;
    padding: 0.1rem 0.3rem;
  }

  .cal-title-button:hover {
    background: color-mix(in srgb, var(--secondary, #888) 15%, transparent);
    border-radius: 0.3rem;
  }

  .cal-jump-panel {
    background: var(--mainbackground, #fff);
    border: 1px solid var(--cal-line);
    border-radius: 0.4rem;
    box-shadow: 0 0.3rem 1rem rgba(0, 0, 0, 0.2);
    display: flex;
    gap: 0.4rem;
    left: 0;
    padding: 0.5rem;
    position: absolute;
    top: 100%;
    z-index: 20;
  }

  .cal-views {
    display: flex;
    gap: 0.25rem;
  }

  .cal-sources-title {
    font-size: 0.72rem;
    font-weight: 600;
    text-transform: uppercase;
  }

  .cal-right {
    align-items: center;
    display: flex;
    flex-wrap: wrap;
    gap: 0.35rem;
  }

  .cal-toolbar :global(.btn) {
    line-height: 1.2;
    padding: 0.2rem 0.5rem;
    white-space: nowrap;
  }

  /* a narrow window: the buttons are only icons (and the count) */
  @media (max-width: 760px) {
    .cal-btn-label {
      display: none;
    }

    .cal-title {
      font-size: 1rem;
    }
  }

  .cal-menu {
    position: relative;
  }

  .cal-menu-foot {
    border-top: 1px solid var(--cal-line);
    margin-top: 0.4rem;
    padding-top: 0.3rem;
  }

  .cal-menu-panel {
    background: var(--mainbackground, #fff);
    border: 1px solid var(--cal-line);
    border-radius: 0.4rem;
    box-shadow: 0 0.25rem 0.8rem rgba(0, 0, 0, 0.3);
    display: flex;
    flex-direction: column;
    gap: 0.2rem;
    max-height: 70vh;
    min-width: 17rem;
    overflow: auto;
    padding: 0.5rem 0.65rem;
    position: absolute;
    right: 0;
    top: 100%;
    z-index: 30;
  }

  .cal-main {
    align-items: flex-start;
    display: flex;
    flex-wrap: wrap;
    gap: 0.75rem;
  }

  .cal-view-area {
    flex: 1 1 28rem;
    min-width: 0;
  }






  .cal-dot {
    background: var(--c);
  }



  .cal-col.cal-drop {
    background: color-mix(in srgb, var(--primary) 9%, transparent);
  }

  .cal-project-calendar {
    align-items: center;
    display: flex;
    gap: 0.4rem;
    justify-content: space-between;
    margin: 0.15rem 0;
  }

  .cal-project-name {
    align-items: center;
    display: flex;
    gap: 0.35rem;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .cal-project-calendar select {
    flex: none;
    width: 8.5rem;
  }

  .cal-ghost {
    border: 1.5px dashed var(--primary);
    border-radius: 0.25rem;
    left: 2px;
    opacity: 0.6;
    pointer-events: none;
    position: absolute;
    right: 2px;
  }

  .cal-drag-tip {
    background: var(--primary);
    border-radius: 0.3rem;
    box-shadow: 0 0.2rem 0.6rem rgba(0, 0, 0, 0.3);
    color: var(--primary-fg, #fff);
    font-size: 0.78rem;
    padding: 0.15rem 0.5rem;
    pointer-events: none;
    position: fixed;
    white-space: nowrap;
    z-index: 1100;
  }

  .cal-select-box {
    background: color-mix(in srgb, var(--primary) 22%, transparent);
    border: 1px solid var(--primary);
    border-radius: 0.25rem;
    font-size: 0.7rem;
    left: 2px;
    overflow: hidden;
    padding: 0 0.25rem;
    pointer-events: none;
    position: absolute;
    right: 2px;
    z-index: 4;
  }

  .cal-modal-backdrop {
    align-items: center;
    background: rgba(0, 0, 0, 0.45);
    display: flex;
    inset: 0;
    justify-content: center;
    padding: 1rem;
    position: fixed;
    z-index: 1050;
  }

  .cal-modal {
    background: var(--mainbackground, #fff);
    border-radius: 0.5rem;
    box-shadow: 0 0.5rem 2rem rgba(0, 0, 0, 0.4);
    display: flex;
    flex-direction: column;
    gap: 0.6rem;
    max-width: 30rem;
    padding: 1rem 1.1rem;
    width: 100%;
  }

  .cal-modal-field {
    display: flex;
    flex-direction: column;
    gap: 0.15rem;
    margin: 0;
  }

  .cal-modal-buttons {
    display: flex;
    gap: 0.5rem;
    justify-content: flex-end;
  }

  .cal-menu-head {
    align-items: center;
    display: flex;
    justify-content: space-between;
    margin-top: 0.3rem;
  }

  .cal-source {
    align-items: center;
    cursor: pointer;
    display: flex;
    font-size: 0.85rem;
    gap: 0.4rem;
    margin: 0;
    padding: 0.1rem 0;
  }

  .cal-source input {
    margin: 0;
  }

  .cal-source.cal-off {
    opacity: 0.55;
  }

  .cal-dot {
    background: var(--c);
    border-radius: 50%;
    display: inline-block;
    height: 0.6rem;
    width: 0.6rem;
  }

  .cal-head {
    display: grid;
    grid-template-columns: 3.2rem repeat(var(--n), minmax(0, 1fr));
  }

  .cal-allday {
    margin-bottom: 0.2rem;
  }

  .cal-allday-cell {
    border-left: 1px solid var(--cal-line);
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
    padding: 0 2px;
  }

  .cal-allday-chip {
    background: color-mix(in srgb, var(--c) 22%, var(--mainbackground, #fff));
    border-left: 3px solid var(--c);
    border-radius: 0.2rem;
    font-size: 0.72rem;
    overflow: hidden;
    padding: 0 0.3rem;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .cal-day-head {
    background: none;
    border: 0;
    border-left: 1px solid var(--cal-line);
    color: inherit;
    cursor: pointer;
    padding: 0.25rem 0;
    text-align: center;
  }

  .cal-dow {
    display: block;
    font-size: 0.72rem;
    text-transform: uppercase;
  }

  .cal-dom {
    display: inline-block;
    font-size: 1.1rem;
    min-width: 1.9rem;
    padding: 0.1rem 0;
  }

  .cal-day-head.cal-today .cal-dom {
    background: var(--primary);
    border-radius: 999px;
    color: #fff;
  }

  .cal-grid {
    border: 1px solid var(--cal-line);
    border-radius: 0.4rem;
    max-height: 68vh;
    overflow-y: auto;
  }

  .cal-body {
    display: grid;
    grid-template-columns: 3.2rem minmax(0, 1fr);
    position: relative;
  }

  .cal-hours,
  .cal-columns {
    position: relative;
  }

  .cal-hour {
    color: var(--secondary, #888);
    font-size: 0.68rem;
    height: 0;
    position: absolute;
    right: 0.35rem;
    text-align: right;
  }

  .cal-hour span {
    position: relative;
    top: -0.45em;
  }

  .cal-line {
    border-top: 1px solid var(--cal-line);
    left: 0;
    position: absolute;
    right: 0;
  }

  .cal-col {
    border-left: 1px solid var(--cal-line);
    bottom: 0;
    position: absolute;
    top: 0;
  }

  .cal-col.cal-today {
    background: color-mix(in srgb, var(--primary) 6%, transparent);
  }

  .cal-now {
    border-top: 2px solid #d93025;
    left: 0;
    pointer-events: none;
    position: absolute;
    right: 0;
    z-index: 3;
  }

  .cal-ev {
    background: color-mix(in srgb, var(--c) 18%, var(--mainbackground, #fff));
    border: 1px solid var(--c);
    border-left-width: 4px;
    border-radius: 0.3rem;
    box-sizing: border-box;
    color: inherit;
    cursor: grab;
    display: block;
    font-size: 0.74rem;
    line-height: 1.2;
    overflow: hidden;
    padding: 0.1rem 0.3rem 0.35rem;
    position: absolute;
    text-decoration: none;
    touch-action: none;
    user-select: none;
    z-index: 2;
  }

  .cal-ev:hover {
    color: inherit;
    text-decoration: none;
    z-index: 4;
  }

  .cal-ev.cal-dragging {
    box-shadow: 0 0.25rem 0.8rem rgba(0, 0, 0, 0.3);
    cursor: grabbing;
    z-index: 5;
  }

  .cal-ev.cal-external {
    cursor: default;
    opacity: 0.9;
  }

  .cal-ev.cal-done,
  .cal-chip.cal-done {
    opacity: 0.55;
    text-decoration: line-through;
  }

  .cal-ev-time {
    display: block;
    font-size: 0.66rem;
    opacity: 0.8;
  }

  .cal-ev-title {
    display: block;
    font-weight: 600;
  }

  .cal-resize {
    bottom: 0;
    cursor: ns-resize;
    /* a grip that is easy to hit (a missed grip moves the task instead), but never most of a short block */
    height: min(11px, 40%);
    left: 0;
    position: absolute;
    right: 0;
  }

  .cal-resize::after {
    background: var(--c);
    border-radius: 2px;
    bottom: 1px;
    content: '';
    height: 2px;
    left: 40%;
    opacity: 0.6;
    position: absolute;
    right: 40%;
  }

  .cal-month {
    border-left: 1px solid var(--cal-line);
    border-top: 1px solid var(--cal-line);
    display: grid;
    grid-template-columns: repeat(var(--cols, 7), minmax(0, 1fr));
  }

  .cal-month-head {
    border-bottom: 1px solid var(--cal-line);
    border-right: 1px solid var(--cal-line);
    font-size: 0.72rem;
    padding: 0.2rem;
    text-align: center;
    text-transform: uppercase;
  }

  .cal-month-cell {
    border-bottom: 1px solid var(--cal-line);
    border-right: 1px solid var(--cal-line);
    min-height: 6.5rem;
    min-width: 0;
    padding: 0.15rem 0.2rem;
  }

  .cal-month-cell.cal-other {
    opacity: 0.5;
  }

  .cal-month-cell.cal-today {
    background: color-mix(in srgb, var(--primary) 8%, transparent);
  }

  .cal-month-num {
    background: none;
    border: 0;
    color: inherit;
    cursor: pointer;
    font-size: 0.8rem;
    padding: 0 0.2rem;
  }

  .cal-chip {
    background: color-mix(in srgb, var(--c) 18%, var(--mainbackground, #fff));
    border-left: 3px solid var(--c);
    border-radius: 0.25rem;
    color: inherit;
    display: block;
    font-size: 0.72rem;
    margin-top: 2px;
    overflow: hidden;
    padding: 0 0.25rem;
    text-decoration: none;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .cal-chip:hover {
    color: inherit;
    text-decoration: none;
  }

  .cal-chip-time {
    opacity: 0.75;
  }

  .cal-more {
    background: none;
    border: 0;
    color: var(--primary);
    cursor: pointer;
    font-size: 0.72rem;
    padding: 0 0.25rem;
  }
</style>
