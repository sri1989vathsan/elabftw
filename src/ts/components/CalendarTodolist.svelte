<script lang="ts">
  import { onDestroy, onMount, tick } from 'svelte';
  import { ApiC } from '../api';
  import { core } from '../core';
  import i18next from '../i18n';
  import { EntityType, Model } from '../interfaces';
  import { Notification as AppNotification } from '../Notifications.class';
  import StepModel from '../Step.class';
  import { shortDue } from '../shortDue';

  // This whole component mounts inside the Activity Calendar side panel
  // (#calendarActivity), which carries the [hidden] attribute whenever that
  // panel isn't open. [hidden] collapses every descendant regardless of its
  // own CSS -- the reminder banner below is deliberately position:fixed so
  // it floats free of the panel's own layout, but a fixed position does
  // nothing against an ancestor's display:none; it still gets collapsed to
  // zero size (confirmed live: clientHeight/offsetHeight both 0 despite the
  // node's content and classes being correct). Portal it out to #container,
  // the same fix already used for Todolist.svelte's own detail dialog for
  // the identical reason. Only the banner is portalled, not the whole
  // component -- the sidebar calendar below is fine staying hidden while
  // its own panel is closed.
  function portalToContainer(node: HTMLElement): { destroy(): void } {
    const container = document.getElementById('container') ?? document.body;
    container.appendChild(node);
    return {
      destroy(): void {
        node.remove();
      },
    };
  }

  type Todo = {
    id: number;
    body: string;
    notes: string | null;
    deadline: string | null;
    reminder_minutes: number | null;
    creation_time: string;
    completed_at: string | null;
  };

  // What readActiveReminders() (Todolist.php) actually returns -- only
  // incomplete, assigned-to-me tasks that have both a deadline and a
  // reminder set, with none of the extra columns/joins the full Todo type
  // above carries.
  type ReminderTask = {
    id: number;
    body: string;
    deadline: string;
    reminder_minutes: number;
  };

  type StepDeadline = {
    entity_type: 'experiments' | 'items';
    entity_page: string;
    entity_id: number;
    entity_title: string;
    entity_userid: number;
    owner_fullname: string;
    step_id: number;
    step_body: string;
    deadline: string;
    deadline_notif: number;
  };

  type FinishedStep = {
    entity_type: 'experiments' | 'items';
    entity_page: string;
    entity_id: number;
    entity_title: string;
    entity_userid: number;
    step_id: number;
    step_body: string;
    finished_time: string;
  };

  type CalendarEntry = {
    key: string;
    source: 'todo' | 'step';
    id: number;
    body: string;
    notes: string | null;
    deadline: string;
    reminderMinutes: number | null;
    completedAt: string | null;
    userid: number;
    ownerFullname: string;
    entityId?: number;
    entityPage?: string;
    entityTitle?: string;
    entityType?: 'experiments' | 'items';
  };

  type Person = {
    userid: number;
    fullname: string;
  };

  type ActivityHeading = {
    index: number;
    level: number;
    text: string;
    date: string;
    parent_index: number | null;
    anchor: string;
  };

  type EntityActivity = {
    id: number;
    title: string;
    date: string;
    entity_type: 'experiments' | 'items';
    entity_page: string;
    userid: number;
    owner_fullname: string;
    headings: ActivityHeading[];
  };

  type VisibleActivityHeading = ActivityHeading & {
    depth: number;
    contextual: boolean;
  };

  type AgendaEntityActivity = EntityActivity & {
    visibleHeadings: VisibleActivityHeading[];
  };

  type ActivityResponse = {
    from: string;
    to: string;
    experiments: EntityActivity[];
    items: EntityActivity[];
  };

  type CalendarCell = {
    date: Date;
    key: string;
    day: number;
    inMonth: boolean;
    isToday: boolean;
    count: number;
    taskCount: number;
    experimentCount: number;
    resourceCount: number;
    overdue: boolean;
    taskTone: 'none' | 'activity' | 'upcoming' | 'today' | 'overdue' | 'completed';
  };

  const t = i18next.t.bind(i18next);
  const notify = new AppNotification();
  const urgentWindowMs = 60 * 60 * 1000;
  const selectedDateStorageKey = 'activity-calendar-selected-date';
  const selectedRangeEndStorageKey = 'activity-calendar-selected-range-end';
  const monthStorageKey = 'activity-calendar-month';
  const viewModeStorageKey = 'activity-calendar-view-mode';
  const periodAnchorStorageKey = 'activity-calendar-period-anchor';
  const showWeekendsStorageKey = 'activity-calendar-show-weekends';
  const highlightedTaskId = parseInt(
    new URLSearchParams(window.location.search).get('task') ?? '',
    10,
  );
  let locale = 'en-gb';
  let calendarTasks: Todo[] = [];
  let activeTasks: ReminderTask[] = [];
  let stepDeadlines: StepDeadline[] = [];
  // steps already finished, listed on the day they were completed
  let finishedSteps: FinishedStep[] = [];
  // due-only, unbounded -- separate from stepDeadlines above, which is
  // capped at 100 rows and feeds the full calendar grid's day markers, not
  // the reminder check (see loadReminderData()'s own comment)
  let activeStepReminders: StepDeadline[] = [];
  let entityActivities: EntityActivity[] = [];
  let entries: CalendarEntry[] = [];
  let reminderEntries: CalendarEntry[] = [];
  let bannerEntries: { key: string; deadline: string; body: string; deadlineLabel: string; overdue: boolean; href: string | null }[] = [];
  // A small chip (clock and count) in the bottom right corner; a click opens the full reminder. It stays the way the person left it for the
  // rest of the session, so it does not open itself again on every page.
  const BANNER_OPEN_KEY = 'todo-reminder-banner-open';
  // an opened reminder never carries over to the next page: it starts as the chip
  let bannerCollapsed = true;
  let calendarCells: CalendarCell[] = [];
  let agendaEntries: CalendarEntry[] = [];
  let agendaExperiments: AgendaEntityActivity[] = [];
  let agendaResources: AgendaEntityActivity[] = [];
  let agendaCount = 0;
  let activitySearch = '';
  let showTasks = true;
  let showExperiments = true;
  let showResources = true;
  // the team scope toggle is admin-only; ignore any stale non-admin
  // localStorage value from before this restriction (or from a team where
  // the user is no longer an admin) rather than stranding them in team scope
  let teamScope = core.isAdmin && localStorage.getItem(`${Model.Todolist}StepsShowTeam`) === '1';
  // empty means everyone; only meaningful (and only shown) for an admin
  // viewing team scope
  let personFilter = '';
  let monthCursor = storedMonthCursor();
  // With no selected date, the agenda displays the entire visible calendar
  // range. This makes entity activity available on every eLabFTW page.
  let selectedDate = sessionStorage.getItem(selectedDateStorageKey) ?? '';
  // Empty means the selection is just the single selectedDate above.
  // Dragging across day cells sets this to the day the drag ends on.
  let selectedRangeEnd = sessionStorage.getItem(selectedRangeEndStorageKey) ?? '';
  let isRangeSelecting = false;
  let loading = true;
  let reminderTimer: number | undefined;
  let autoRefreshTimer: number | undefined;
  let draggedTaskId: number | null = null;
  let dragOverDate = '';
  let calendarMonthLabel = '';
  let visibleMonthActivityCount = 0;
  let loadSequence = 0;
  let viewMode: 'day' | 'week' | 'month' = isViewMode(sessionStorage.getItem(viewModeStorageKey))
    ? (sessionStorage.getItem(viewModeStorageKey) as 'day' | 'week' | 'month')
    : 'month';
  let periodAnchor = sessionStorage.getItem(periodAnchorStorageKey) ?? dateKey(new Date());
  let showWeekends = localStorage.getItem(showWeekendsStorageKey) !== '0';

  $: entries = [
    ...calendarTasks
      .map(task => ({
        key: `todo-${task.id}`,
        source: 'todo' as const,
        id: Number(task.id),
        body: task.body,
        notes: task.notes,
        deadline: task.deadline as string,
        reminderMinutes: task.reminder_minutes === null
          ? null
          : Number(task.reminder_minutes),
        completedAt: task.completed_at,
        userid: core.currentUserid,
        ownerFullname: '',
      })),
    ...stepDeadlines.map(step => ({
      key: `step-${step.entity_type}-${step.step_id}`,
      source: 'step' as const,
      id: Number(step.step_id),
      body: step.step_body,
      notes: null,
      deadline: step.deadline,
      reminderMinutes: Number(step.deadline_notif) === 1 ? 30 : null,
      completedAt: null,
      userid: Number(step.entity_userid),
      ownerFullname: step.owner_fullname,
      entityId: Number(step.entity_id),
      entityPage: step.entity_page,
      entityTitle: step.entity_title,
      entityType: step.entity_type,
    })),
    ...finishedSteps.map(step => ({
      key: `step-done-${step.entity_type}-${step.step_id}`,
      source: 'step' as const,
      id: Number(step.step_id),
      body: step.step_body,
      notes: null,
      deadline: step.finished_time,
      reminderMinutes: null,
      completedAt: step.finished_time,
      userid: Number(step.entity_userid),
      ownerFullname: '',
      entityId: Number(step.entity_id),
      entityPage: step.entity_page,
      entityTitle: step.entity_title,
      entityType: step.entity_type,
    })),
  ].sort((a, b) => new Date(a.deadline).getTime() - new Date(b.deadline).getTime());
  $: reminderEntries = [
    // readActiveReminders() already filters to incomplete, assigned,
    // deadline+reminder_minutes-set tasks server-side -- no further
    // filtering or null-handling needed here.
    ...activeTasks.map(task => ({
      key: `todo-${task.id}`,
      source: 'todo' as const,
      id: Number(task.id),
      body: task.body,
      notes: null,
      deadline: task.deadline,
      reminderMinutes: Number(task.reminder_minutes),
      completedAt: null,
      userid: core.currentUserid,
      ownerFullname: '',
    })),
    ...activeStepReminders.map(step => ({
      key: `step-${step.entity_type}-${step.step_id}`,
      source: 'step' as const,
      id: Number(step.step_id),
      body: step.step_body,
      notes: null,
      deadline: step.deadline,
      reminderMinutes: Number(step.deadline_notif) === 1 ? 30 : null,
      completedAt: null,
      userid: Number(step.entity_userid),
      ownerFullname: step.owner_fullname,
      entityId: Number(step.entity_id),
      entityPage: step.entity_page,
      entityTitle: step.entity_title,
      entityType: step.entity_type,
    })),
  ];
  // the people list always reflects the full team-scoped dataset, not the
  // currently filtered-down one, so picking a person doesn't shrink the
  // list of people to pick from
  $: teamPeople = teamScope ? buildTeamPeople(entries, entityActivities) : [];
  $: filteredEntries = personFilter
    ? entries.filter(entry => entry.userid === Number(personFilter))
    : entries;
  $: filteredActivities = personFilter
    ? entityActivities.filter(activity => activity.userid === Number(personFilter))
    : entityActivities;
  $: calendarCells = buildCalendarCells(monthCursor, filteredEntries, filteredActivities);
  $: activeRange = selectionRange(selectedDate, selectedRangeEnd);
  $: agendaEntries = showTasks
    ? filteredEntries.filter(entry => (
      matchesAgendaDate(dateKey(new Date(entry.deadline)), activeRange, monthCursor, showWeekends, viewMode)
        && matchesSearch(`${entry.body} ${entry.notes ?? ''} ${entry.entityTitle ?? ''}`, activitySearch)
    ))
    : [];
  $: agendaExperiments = showExperiments
    ? buildAgendaEntities('experiments', filteredActivities, activeRange, monthCursor, activitySearch, showWeekends, viewMode)
    : [];
  $: agendaResources = showResources
    ? buildAgendaEntities('items', filteredActivities, activeRange, monthCursor, activitySearch, showWeekends, viewMode)
    : [];
  $: agendaCount = agendaEntries.length + agendaExperiments.length + agendaResources.length;
  $: calendarMonthLabel = formatMonthLabel(monthCursor, locale);
  $: visibleMonthActivityCount = countMonthActivity(monthCursor, filteredEntries, filteredActivities);
  $: updateUrgentBadges(reminderEntries);
  $: sessionStorage.setItem(viewModeStorageKey, viewMode);
  $: sessionStorage.setItem(periodAnchorStorageKey, periodAnchor);
  $: localStorage.setItem(showWeekendsStorageKey, showWeekends ? '1' : '0');
  $: periodCells = viewMode === 'month'
    ? calendarCells
    : viewMode === 'week'
      ? weekSlice(calendarCells, periodAnchor)
      : daySlice(calendarCells, periodAnchor);
  $: displayedCells = viewMode === 'day' || showWeekends
    ? periodCells
    : periodCells.filter(cell => cell.date.getDay() !== 0 && cell.date.getDay() !== 6);
  $: columnCount = viewMode === 'day' ? 1 : (showWeekends ? 7 : 5);
  $: periodLabel = viewMode === 'month'
    ? calendarMonthLabel
    : viewMode === 'week'
      ? formatWeekLabel(periodCells, locale)
      : formatDayLabel(periodAnchor, locale);
  $: periodCount = viewMode === 'month'
    ? visibleMonthActivityCount
    : displayedCells.reduce((sum, cell) => sum + cell.count, 0);

  function isViewMode(value: string | null): boolean {
    return value === 'day' || value === 'week' || value === 'month';
  }

  function setViewMode(mode: 'day' | 'week' | 'month'): void {
    if (viewMode === mode) return;
    viewMode = mode;
    if (mode !== 'month') {
      periodAnchor = selectedDate || periodAnchor || dateKey(new Date());
    }
    syncSelectionToPeriod();
  }

  // Keeps the agenda (task/step/experiment/resource list below the grid)
  // scoped to whatever date range is currently visible, so navigating with
  // the prev/next arrows or switching Day/Week/Month updates the agenda
  // list and its label automatically instead of leaving a stale selection.
  function syncSelectionToPeriod(): void {
    if (viewMode === 'month') {
      selectedDate = '';
      selectedRangeEnd = '';
      sessionStorage.removeItem(selectedDateStorageKey);
      sessionStorage.removeItem(selectedRangeEndStorageKey);
      return;
    }
    if (viewMode === 'day') {
      selectedDate = periodAnchor;
      selectedRangeEnd = periodAnchor;
    } else {
      const mondayKey = mondayOfWeek(periodAnchor);
      const sunday = new Date(`${mondayKey}T12:00:00`);
      sunday.setDate(sunday.getDate() + 6);
      selectedDate = mondayKey;
      selectedRangeEnd = dateKey(sunday);
    }
    persistSelection();
  }

  function mondayOfWeek(key: string): string {
    const date = new Date(`${key}T12:00:00`);
    const offset = (date.getDay() + 6) % 7;
    date.setDate(date.getDate() - offset);
    return dateKey(date);
  }

  function weekSlice(cells: CalendarCell[], anchorKey: string): CalendarCell[] {
    const mondayKey = mondayOfWeek(anchorKey);
    const startIndex = cells.findIndex(cell => cell.key === mondayKey);
    if (startIndex === -1) return cells.slice(0, 7);
    return cells.slice(startIndex, startIndex + 7);
  }

  function daySlice(cells: CalendarCell[], anchorKey: string): CalendarCell[] {
    const match = cells.find(cell => cell.key === anchorKey);
    return match ? [match] : [];
  }

  function formatWeekLabel(cells: CalendarCell[], activeLocale: string): string {
    if (cells.length === 0) return '';
    const first = cells[0].date;
    const last = cells[cells.length - 1].date;
    const dayFmt = new Intl.DateTimeFormat(activeLocale, { day: 'numeric' });
    const monthFmt = new Intl.DateTimeFormat(activeLocale, { month: 'short' });
    const yearFmt = new Intl.DateTimeFormat(activeLocale, { year: 'numeric' });
    const sameMonth = first.getMonth() === last.getMonth() && first.getFullYear() === last.getFullYear();
    const startLabel = sameMonth ? dayFmt.format(first) : `${monthFmt.format(first)} ${dayFmt.format(first)}`;
    return `${startLabel}–${monthFmt.format(last)} ${dayFmt.format(last)}, ${yearFmt.format(last)}`;
  }

  function formatDayLabel(key: string, activeLocale: string): string {
    return new Intl.DateTimeFormat(activeLocale, {
      weekday: 'long',
      month: 'short',
      day: 'numeric',
    }).format(new Date(`${key}T12:00:00`));
  }

  function shiftPeriod(direction: number): void {
    if (viewMode === 'month') {
      changeMonth(direction);
      return;
    }
    const days = viewMode === 'week' ? 7 : 1;
    const next = new Date(`${periodAnchor}T12:00:00`);
    next.setDate(next.getDate() + days * direction);
    periodAnchor = dateKey(next);
    const nextMonthStart = new Date(next.getFullYear(), next.getMonth(), 1);
    if (nextMonthStart.getTime() !== monthCursor.getTime()) {
      monthCursor = nextMonthStart;
      sessionStorage.setItem(monthStorageKey, dateKey(monthCursor));
      void load();
    }
    syncSelectionToPeriod();
  }

  function dateKey(date: Date): string {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  }

  function storedMonthCursor(): Date {
    const stored = sessionStorage.getItem(monthStorageKey);
    if (stored && /^\d{4}-\d{2}-01$/.test(stored)) {
      const parsed = new Date(`${stored}T12:00:00`);
      if (!Number.isNaN(parsed.getTime())) return parsed;
    }
    const today = new Date();
    return new Date(today.getFullYear(), today.getMonth(), 1);
  }

  function buildCalendarCells(
    month: Date,
    calendarEntries: CalendarEntry[],
    activities: EntityActivity[],
  ): CalendarCell[] {
    const start = calendarStart(month);
    const today = dateKey(new Date());
    const now = Date.now();
    return Array.from({ length: 42 }, (_, index) => {
      const date = new Date(start);
      date.setDate(start.getDate() + index);
      const key = dateKey(date);
      const dayEntries = calendarEntries.filter(entry => (
        dateKey(new Date(entry.deadline)) === key
      ));
      const activeDayEntries = dayEntries.filter(entry => entry.completedAt === null);
      const overdue = activeDayEntries.some(entry => new Date(entry.deadline).getTime() < now);
      const experimentCount = activities.filter(activity => (
        activity.entity_type === 'experiments' && activityOccursOn(activity, key)
      )).length;
      const resourceCount = activities.filter(activity => (
        activity.entity_type === 'items' && activityOccursOn(activity, key)
      )).length;
      return {
        date,
        key,
        day: date.getDate(),
        inMonth: date.getMonth() === month.getMonth(),
        isToday: key === today,
        count: dayEntries.length + experimentCount + resourceCount,
        taskCount: dayEntries.length,
        experimentCount,
        resourceCount,
        overdue,
        taskTone: dayEntries.length === 0
          ? (experimentCount + resourceCount > 0 ? 'activity' : 'none')
          : overdue
            ? 'overdue'
            : activeDayEntries.length === 0
              ? 'completed'
              : key === today
                ? 'today'
                : 'upcoming',
      };
    });
  }

  function calendarStart(month: Date): Date {
    const first = new Date(month.getFullYear(), month.getMonth(), 1);
    const mondayOffset = (first.getDay() + 6) % 7;
    const start = new Date(first);
    start.setDate(first.getDate() - mondayOffset);
    start.setHours(0, 0, 0, 0);
    return start;
  }

  function calendarTaskQuery(): string {
    const start = calendarStart(monthCursor);
    const end = new Date(start);
    end.setDate(start.getDate() + 42);
    const params = new URLSearchParams({
      calendar: '1',
      deadline_from: start.toISOString(),
      deadline_to: end.toISOString(),
    });
    return `${Model.Todolist}?${params.toString()}`;
  }

  // steps finished since the first day shown (the server returns the latest 200)
  function finishedStepsQuery(): string {
    const params = new URLSearchParams({
      completed: '1',
      completed_since: calendarStart(monthCursor).toISOString(),
      scope: teamScope ? 'team' : 'user',
    });
    return `unfinished_steps?${params.toString()}`;
  }

  function calendarActivityQuery(): string {
    const start = calendarStart(monthCursor);
    const end = new Date(start);
    end.setDate(start.getDate() + 41);
    const params = new URLSearchParams({
      from: dateKey(start),
      to: dateKey(end),
      scope: teamScope ? 'team' : 'user',
    });
    return `${Model.CalendarActivity}?${params.toString()}`;
  }

  function countMonthActivity(
    month: Date,
    calendarEntries: CalendarEntry[],
    activities: EntityActivity[],
  ): number {
    const taskCount = calendarEntries.filter(entry => {
      const deadline = new Date(entry.deadline);
      return deadline.getFullYear() === month.getFullYear()
        && deadline.getMonth() === month.getMonth();
    }).length;
    const entityKeys = new Set<string>();
    activities.forEach(activity => {
      activityDates(activity).forEach(date => {
        const parsed = new Date(`${date}T12:00:00`);
        if (parsed.getFullYear() === month.getFullYear()
          && parsed.getMonth() === month.getMonth()
        ) {
          entityKeys.add(`${activity.entity_type}-${activity.id}-${date}`);
        }
      });
    });
    return taskCount + entityKeys.size;
  }

  function activityDates(activity: EntityActivity): Set<string> {
    return new Set([activity.date, ...activity.headings.map(heading => heading.date)]);
  }

  function activityOccursOn(activity: EntityActivity, date: string): boolean {
    return activity.date === date || activity.headings.some(heading => heading.date === date);
  }

  function matchesSearch(value: string, search: string): boolean {
    const query = search.trim().toLocaleLowerCase();
    return query.length === 0 || value.toLocaleLowerCase().includes(query);
  }

  // Empty selectedDate means no selection (agenda shows the whole visible
  // month). Otherwise the selection is the single day selectedDate, unless
  // dragging across cells set selectedRangeEnd to a different day.
  function selectionRange(start: string, end: string): { start: string; end: string } | null {
    if (!start) return null;
    const rangeEnd = end || start;
    return start <= rangeEnd ? { start, end: rangeEnd } : { start: rangeEnd, end: start };
  }

  function isWeekend(key: string): boolean {
    const day = new Date(`${key}T12:00:00`).getDay();
    return day === 0 || day === 6;
  }

  // weekendsVisible/mode are passed in explicitly (rather than read from the
  // component's own showWeekends/viewMode) so that every $: block calling
  // this function references them directly -- Svelte's reactivity only
  // tracks identifiers appearing in the reactive statement itself, not ones
  // read inside a called function's body, so closing over them here would
  // silently fail to re-run the agenda filters when the toggle/view changes.
  function matchesAgendaDate(
    date: string,
    range: { start: string; end: string } | null,
    month: Date,
    weekendsVisible: boolean,
    mode: 'day' | 'week' | 'month',
  ): boolean {
    if (!weekendsVisible && mode !== 'day' && isWeekend(date)) return false;
    if (range) return date >= range.start && date <= range.end;
    const start = calendarStart(month);
    const end = new Date(start);
    end.setDate(start.getDate() + 41);
    return date >= dateKey(start) && date <= dateKey(end);
  }

  function buildAgendaEntities(
    type: 'experiments' | 'items',
    activities: EntityActivity[],
    range: { start: string; end: string } | null,
    month: Date,
    search: string,
    weekendsVisible: boolean,
    mode: 'day' | 'week' | 'month',
  ): AgendaEntityActivity[] {
    const result: AgendaEntityActivity[] = [];
    const normalizedSearch = search.trim().toLocaleLowerCase();
    activities
      .filter(activity => activity.entity_type === type
        && [...activityDates(activity)].some(date => matchesAgendaDate(date, range, month, weekendsVisible, mode)))
      .forEach(activity => {
        const byIndex = new Map(activity.headings.map(heading => [heading.index, heading]));
        const included = new Set<number>();
        activity.headings
          .filter(heading => matchesAgendaDate(heading.date, range, month, weekendsVisible, mode))
          .forEach(heading => {
            included.add(heading.index);
            let parentIndex = heading.parent_index;
            while (parentIndex !== null) {
              included.add(parentIndex);
              parentIndex = byIndex.get(parentIndex)?.parent_index ?? null;
            }
          });

        const dateVisibleHeadings = activity.headings
          .filter(heading => included.has(heading.index))
          .map(heading => {
            let depth = 0;
            let parentIndex = heading.parent_index;
            while (parentIndex !== null && included.has(parentIndex)) {
              depth++;
              parentIndex = byIndex.get(parentIndex)?.parent_index ?? null;
            }
            return {
              ...heading,
              depth,
              contextual: !matchesAgendaDate(heading.date, range, month, weekendsVisible, mode),
            };
          });

        // A calendar search should narrow a matching experiment/resource to
        // the matching headings, rather than revealing every heading from
        // that entry. The filtering is entirely in-memory on the activity
        // already loaded for the visible calendar range.
        const visibleHeadings = normalizedSearch.length === 0
          ? dateVisibleHeadings
          : dateVisibleHeadings.filter(heading => (
            heading.text.toLocaleLowerCase().includes(normalizedSearch)
          ));
        const titleMatches = normalizedSearch.length > 0
          && activity.title.toLocaleLowerCase().includes(normalizedSearch);
        if (normalizedSearch.length > 0 && !titleMatches && visibleHeadings.length === 0) {
          return;
        }
        result.push({ ...activity, visibleHeadings });
      });
    return result;
  }

  function entityUrl(activity: EntityActivity): string {
    return `/${activity.entity_page}?mode=view&id=${activity.id}`;
  }

  function headingUrl(activity: EntityActivity, heading: ActivityHeading): string {
    const url = new URL(entityUrl(activity), window.location.origin);
    if (heading.anchor) {
      url.hash = heading.anchor;
    } else {
      url.searchParams.set('activity_heading', String(heading.index));
      url.hash = `activity-heading-${heading.index + 1}`;
    }
    return `${url.pathname}${url.search}${url.hash}`;
  }

  function confirmEntityNavigation(event: MouseEvent, activity: EntityActivity): void {
    if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    const params = new URLSearchParams(window.location.search);
    if (params.get('mode') !== 'edit') return;
    const currentId = Number.parseInt(params.get('id') ?? '', 10);
    const currentPage = window.location.pathname.split('/').pop();
    if (currentId === activity.id && currentPage === activity.entity_page) return;
    if (!window.confirm(t('You are editing an entry. Leave this page and risk losing unsaved changes?'))) {
      event.preventDefault();
    }
  }

  function formatMonthLabel(month: Date, activeLocale: string): string {
    return new Intl.DateTimeFormat(activeLocale, {
      month: 'long',
      year: 'numeric',
    }).format(month);
  }

  function weekdayLabels(): string[] {
    const monday = new Date(2026, 0, 5);
    const labels = Array.from({ length: 7 }, (_, index) => {
      const date = new Date(monday);
      date.setDate(monday.getDate() + index);
      return new Intl.DateTimeFormat(locale, { weekday: 'narrow' }).format(date);
    });
    return showWeekends ? labels : labels.slice(0, 5);
  }

  function formatDeadline(value: string): string {
    return new Intl.DateTimeFormat(locale, {
      dateStyle: 'medium',
      timeStyle: 'short',
    }).format(new Date(value));
  }

  function formatAgendaLabel(range: typeof activeRange): string {
    if (!range) return t('All visible dates');
    if (range.start === range.end) {
      return new Intl.DateTimeFormat(locale, {
        dateStyle: 'full',
      }).format(new Date(`${range.start}T12:00:00`));
    }
    const formatter = new Intl.DateTimeFormat(locale, { dateStyle: 'medium' });
    return `${formatter.format(new Date(`${range.start}T12:00:00`))} – ${formatter.format(new Date(`${range.end}T12:00:00`))}`;
  }
  // a plain function call in the template (the old {agendaLabel()}) only
  // reactively updates for template expressions that directly reference a
  // reactive variable -- Svelte's compiler only sees the function name
  // itself here, not activeRange inside its body, so clicking Today (which
  // only reassigns selectedDate/activeRange) never re-rendered this text.
  // A $: declaration reads activeRange directly, so it's tracked properly.
  $: agendaLabel = formatAgendaLabel(activeRange);

  function isCellSelected(key: string): boolean {
    return activeRange !== null && key >= activeRange.start && key <= activeRange.end;
  }

  function persistSelection(): void {
    sessionStorage.setItem(selectedDateStorageKey, selectedDate);
    if (selectedRangeEnd && selectedRangeEnd !== selectedDate) {
      sessionStorage.setItem(selectedRangeEndStorageKey, selectedRangeEnd);
    } else {
      sessionStorage.removeItem(selectedRangeEndStorageKey);
    }
  }

  function selectDay(cell: CalendarCell): void {
    selectedDate = cell.key;
    selectedRangeEnd = cell.key;
    periodAnchor = cell.key;
    persistSelection();
    if (!cell.inMonth) {
      monthCursor = new Date(cell.date.getFullYear(), cell.date.getMonth(), 1);
      sessionStorage.setItem(monthStorageKey, dateKey(monthCursor));
      void load();
    }
  }

  // Dragging the mouse across day cells selects a date range: mousedown
  // starts it, mouseenter on another cell while the button is held extends
  // it, and mouseup (tracked at the window level so releasing outside the
  // grid still ends the drag) commits it to sessionStorage.
  function beginRangeSelect(cell: CalendarCell): void {
    isRangeSelecting = true;
    selectedDate = cell.key;
    selectedRangeEnd = cell.key;
  }

  function extendRangeSelect(cell: CalendarCell): void {
    if (!isRangeSelecting) return;
    selectedRangeEnd = cell.key;
  }

  function endRangeSelect(): void {
    if (!isRangeSelecting) return;
    isRangeSelecting = false;
    persistSelection();
  }

  function changeMonth(offset: number): void {
    monthCursor = new Date(monthCursor.getFullYear(), monthCursor.getMonth() + offset, 1);
    selectedDate = '';
    selectedRangeEnd = '';
    sessionStorage.setItem(monthStorageKey, dateKey(monthCursor));
    sessionStorage.removeItem(selectedDateStorageKey);
    sessionStorage.removeItem(selectedRangeEndStorageKey);
    void load();
  }

  function selectToday(): void {
    const today = new Date();
    monthCursor = new Date(today.getFullYear(), today.getMonth(), 1);
    selectedDate = dateKey(today);
    selectedRangeEnd = selectedDate;
    periodAnchor = selectedDate;
    sessionStorage.setItem(monthStorageKey, dateKey(monthCursor));
    persistSelection();
    void load();
  }

  function selectAllVisibleDates(): void {
    selectedDate = '';
    selectedRangeEnd = '';
    sessionStorage.removeItem(selectedDateStorageKey);
    sessionStorage.removeItem(selectedRangeEndStorageKey);
  }

  function setCalendarScope(useTeamScope: boolean): void {
    if (useTeamScope && !core.isAdmin) return;
    if (teamScope === useTeamScope) return;
    teamScope = useTeamScope;
    if (!teamScope) personFilter = '';
    localStorage.setItem(`${Model.Todolist}StepsShowTeam`, teamScope ? '1' : '0');
    const tasksScopeSwitch = document.getElementById(`${Model.Todolist}StepsShowTeam`) as HTMLInputElement | null;
    if (tasksScopeSwitch) tasksScopeSwitch.checked = teamScope;
    window.dispatchEvent(new CustomEvent('todolist-scope-changed'));
  }

  // Built from the full (unfiltered) team-scoped dataset so picking a
  // person doesn't shrink the list of people left to pick from.
  function buildTeamPeople(calendarEntries: CalendarEntry[], activities: EntityActivity[]): Person[] {
    const byId = new Map<number, string>();
    activities.forEach(activity => {
      if (activity.userid) byId.set(activity.userid, activity.owner_fullname || `#${activity.userid}`);
    });
    calendarEntries.forEach(entry => {
      if (entry.source === 'step' && entry.userid) {
        byId.set(entry.userid, entry.ownerFullname || `#${entry.userid}`);
      }
    });
    return Array.from(byId, ([userid, fullname]) => ({ userid, fullname }))
      .sort((a, b) => a.fullname.localeCompare(b.fullname));
  }

  function startTaskDrag(event: DragEvent, entry: CalendarEntry): void {
    if (entry.source !== 'todo' || entry.completedAt !== null) return;
    draggedTaskId = entry.id;
    event.dataTransfer?.setData('text/plain', String(entry.id));
    if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move';
  }

  function allowDayDrop(event: DragEvent, key: string): void {
    if (draggedTaskId === null) return;
    event.preventDefault();
    dragOverDate = key;
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
  }

  function finishTaskDrag(): void {
    draggedTaskId = null;
    dragOverDate = '';
  }

  async function dropTaskOnDay(event: DragEvent, cell: CalendarCell): Promise<void> {
    event.preventDefault();
    const taskId = draggedTaskId;
    finishTaskDrag();
    if (taskId === null) return;
    const task = calendarTasks.find(item => Number(item.id) === taskId && item.completed_at === null);
    if (!task?.deadline) return;
    const currentDeadline = new Date(task.deadline);
    const movedDeadline = new Date(cell.date);
    movedDeadline.setHours(
      currentDeadline.getHours(),
      currentDeadline.getMinutes(),
      currentDeadline.getSeconds(),
      0,
    );
    try {
      await ApiC.patch(`${Model.Todolist}/${taskId}`, {deadline: movedDeadline.toISOString()});
      monthCursor = new Date(cell.date.getFullYear(), cell.date.getMonth(), 1);
      selectedDate = cell.key;
      selectedRangeEnd = cell.key;
      await load();
      window.dispatchEvent(new CustomEvent('todolist-changed'));
    } catch (error) {
      notify.error(error instanceof Error ? error.message : 'The task date could not be changed.');
      await load();
    }
  }

  async function completeTask(id: number): Promise<void> {
    try {
      await ApiC.patch(`${Model.Todolist}/${id}`, { completed: true });
      await load();
      window.dispatchEvent(new CustomEvent('todolist-changed'));
    } catch (error) {
      notify.error(error instanceof Error ? error.message : 'The task could not be marked done.');
    }
  }

  async function completeStep(entry: { id: number; entityId?: number; entityType?: string }): Promise<void> {
    const entityType = entry.entityType;
    const entityId = entry.entityId;
    if (!entityType || entityId === undefined) return;
    try {
      await new StepModel({ type: entityType as EntityType, id: entityId }).finish(entry.id);
      await load();
      window.dispatchEvent(new CustomEvent('todolist-changed'));
    } catch (error) {
      notify.error(error instanceof Error ? error.message : 'The step could not be marked done.');
    }
  }

  // Only the pieces reminderEntries is actually built from (active todos +
  // unfinished step deadlines) -- this runs on every page load regardless
  // of whether the Activity Calendar panel has ever been opened (see the
  // eager CalendarActivityC.initialize() call in common.ts, which exists
  // so reminder badges/the banner keep working while the panel stays
  // closed). The other two requests (the full month grid, entity activity
  // feed) only matter for the calendar/agenda UI itself, so there's no
  // reason to pay for them on every single page for every user just to
  // check reminders -- loadCalendarExtras() below covers those, and only
  // runs once the panel is actually opened.
  async function loadReminderData(): Promise<void> {
    // readActiveReminders() (Todolist.php) for tasks, and a parallel
    // unfinished_steps?reminders=1 for steps, rather than reusing either
    // endpoint's own paginated list (capped at 100 rows) for the reminder
    // check -- that would silently miss a due reminder past the first page
    // for any account/team with more open tasks or step deadlines than
    // that. The plain (non-reminders) unfinished_steps call below is kept
    // as-is: it still feeds the full calendar grid's day markers, which
    // need every upcoming step, not just ones due right now.
    const [activeResponse, stepResponse, activeStepResponse] = await Promise.all([
      ApiC.getJson(`${Model.Todolist}?reminders=1`) as Promise<ReminderTask[]>,
      ApiC.getJson(`unfinished_steps?scope=${teamScope ? 'team' : 'user'}`) as Promise<{
        calendar?: StepDeadline[];
      }>,
      ApiC.getJson(`unfinished_steps?reminders=1&scope=${teamScope ? 'team' : 'user'}`) as Promise<{
        calendar?: StepDeadline[];
      }>,
    ]);
    activeTasks = activeResponse;
    stepDeadlines = stepResponse.calendar ?? [];
    activeStepReminders = activeStepResponse.calendar ?? [];
    window.setTimeout(checkReminders, 0);
  }

  async function loadCalendarExtras(expectedSequence: number): Promise<void> {
    const [calendarResponse, activityResponse, finishedResponse] = await Promise.all([
      ApiC.getJson(calendarTaskQuery()) as Promise<Todo[]>,
      ApiC.getJson(calendarActivityQuery()) as Promise<ActivityResponse>,
      ApiC.getJson(finishedStepsQuery()) as Promise<{ completed_steps?: FinishedStep[] }>,
    ]);
    // A newer request (e.g. the user navigated to a different month before
    // this one resolved) already won -- don't let this now-stale response
    // overwrite it.
    if (expectedSequence !== loadSequence) return;
    calendarTasks = calendarResponse;
    finishedSteps = finishedResponse.completed_steps ?? [];
    entityActivities = [
      ...(activityResponse.experiments ?? []),
      ...(activityResponse.items ?? []),
    ];
  }

  function isPanelOpen(): boolean {
    return document.getElementById('calendarActivityPanel')?.hasAttribute('hidden') === false;
  }

  async function load(): Promise<void> {
    const requestSequence = ++loadSequence;
    loading = true;
    const panelOpen = isPanelOpen();
    await (panelOpen
      ? Promise.all([loadReminderData(), loadCalendarExtras(requestSequence)])
      : loadReminderData());
    // Month navigation can start another request before this one completes.
    // Never let an older month overwrite the latest selected month.
    if (requestSequence !== loadSequence) return;
    loading = false;
  }

  async function refreshCalendarSidebar(): Promise<void> {
    const button = document.getElementById('calendarActivityRefresh') as HTMLButtonElement | null;
    const icon = button?.querySelector('i');
    button?.setAttribute('disabled', '');
    button?.setAttribute('aria-busy', 'true');
    icon?.classList.add('fa-spin');
    try {
      await load();
    } finally {
      button?.removeAttribute('disabled');
      button?.removeAttribute('aria-busy');
      icon?.classList.remove('fa-spin');
    }
  }

  function checkReminders(): void {
    const now = Date.now();
    // Every full page navigation remounts this component from scratch, so
    // a one-shot "have I ever shown this" flag (what the individual toasts
    // this banner replaced used) would mean an item silently never
    // reappears on the next page once it's been shown once -- the banner
    // would look like it "disappeared" while the task is still just as
    // overdue. A persistent status banner should instead keep reflecting
    // whatever is currently due on every page, and only stop showing an
    // entry once the user actually dismisses it. Track dismissal (not
    // one-time display) per entry, still in sessionStorage so a dismissal
    // holds for the rest of this browser session/tab.
    bannerEntries = reminderEntries.reduce<typeof bannerEntries>((accumulator, entry) => {
      if (entry.reminderMinutes === null) return accumulator;
      const deadline = new Date(entry.deadline).getTime();
      const remindAt = deadline - entry.reminderMinutes * 60000;
      if (now < remindAt) return accumulator;
      const dismissKey = `todo-reminder-dismissed-${entry.key}-${entry.deadline}`;
      if (sessionStorage.getItem(dismissKey)) return accumulator;
      accumulator.push({
        key: entry.key,
        deadline: entry.deadline,
        body: entry.body,
        deadlineLabel: formatDeadline(entry.deadline),
        overdue: deadline < now,
        href: entry.source === 'step' && entry.entityPage && entry.entityId
          ? `${entry.entityPage}?mode=view&id=${entry.entityId}#step_view_${entry.id}`
          : null,
      });
      return accumulator;
    }, []);
    updateUrgentBadges(reminderEntries, now);
  }

  function dismissReminderBanner(): void {
    bannerEntries.forEach(entry => {
      sessionStorage.setItem(`todo-reminder-dismissed-${entry.key}-${entry.deadline}`, '1');
    });
    bannerEntries = [];
  }

  // The reminder opens from the chip and goes back to it by itself: on a click outside, Esc, a scroll of the page, leaving the page,
  // and after 8 seconds without the pointer or the keyboard being inside it.
  const AUTO_COLLAPSE_MS = 8000;
  let autoCollapseTimer: number | undefined;
  let pointerInside = false;
  let focusInside = false;
  let openedAtScroll = 0;
  let openListenersOn = false;

  function rememberBannerOpen(open: boolean): void {
    try {
      sessionStorage.setItem(BANNER_OPEN_KEY, open ? '1' : '0');
    } catch {
      // the choice is only a convenience
    }
  }

  function clearAutoCollapse(): void {
    if (autoCollapseTimer !== undefined) window.clearTimeout(autoCollapseTimer);
    autoCollapseTimer = undefined;
  }

  function armAutoCollapse(): void {
    clearAutoCollapse();
    if (bannerCollapsed || pointerInside || focusInside) return;
    autoCollapseTimer = window.setTimeout(collapseReminderBanner, AUTO_COLLAPSE_MS);
  }

  const onOpenPointerDown = (event: Event): void => {
    const target = event.target as Node | null;
    if (target && (target as Element).closest?.('.reminder-banner')) return;
    collapseReminderBanner();
  };
  const onOpenKeyDown = (event: KeyboardEvent): void => {
    if (event.key === 'Escape') collapseReminderBanner();
  };
  const onOpenScroll = (event: Event): void => {
    const target = event.target as Element | Document | null;
    // the list of the reminder scrolls on its own: that is not leaving it
    if (target instanceof Element && target.closest('.reminder-banner')) return;
    if (target === document || target === document.documentElement || target === document.body) {
      if (Math.abs(window.scrollY - openedAtScroll) < 8) return;
    }
    collapseReminderBanner();
  };
  const onLeavePage = (): void => rememberBannerOpen(false);

  function listenWhileOpen(on: boolean): void {
    if (on === openListenersOn) return;
    openListenersOn = on;
    if (on) {
      document.addEventListener('pointerdown', onOpenPointerDown, true);
      document.addEventListener('keydown', onOpenKeyDown, true);
      window.addEventListener('scroll', onOpenScroll, true);
      window.addEventListener('pagehide', onLeavePage);
    } else {
      document.removeEventListener('pointerdown', onOpenPointerDown, true);
      document.removeEventListener('keydown', onOpenKeyDown, true);
      window.removeEventListener('scroll', onOpenScroll, true);
      window.removeEventListener('pagehide', onLeavePage);
    }
  }

  function expandReminderBanner(): void {
    bannerCollapsed = false;
    pointerInside = false;
    focusInside = false;
    openedAtScroll = window.scrollY;
    rememberBannerOpen(true);
    listenWhileOpen(true);
    armAutoCollapse();
  }

  function collapseReminderBanner(): void {
    if (bannerCollapsed) return;
    const hadFocusInside = focusInside;
    bannerCollapsed = true;
    pointerInside = false;
    focusInside = false;
    clearAutoCollapse();
    listenWhileOpen(false);
    rememberBannerOpen(false);
    // the focus was in the panel that is gone: give it to the chip
    if (hadFocusInside) void tick().then(() => document.querySelector<HTMLElement>('.reminder-chip')?.focus());
  }

  function toggleReminderBanner(): void {
    if (bannerCollapsed) expandReminderBanner();
    else collapseReminderBanner();
  }

  // Top right, where the old toast was, and it stays there. When a notice is already there (a "Saved" or "2 issues" toast) or the column of
  // buttons at the right edge, the chip or the opened reminder sits just below / beside it instead, never on top of it.
  const REMINDER_TOP = 66;
  function placeReminder(node: HTMLElement): { destroy(): void } {
    let frame = 0;
    // a fixed wrapper that draws nothing itself (the column of scroll buttons) stands for the visible things inside it
    const draws = (el: HTMLElement): boolean => {
      const cs = getComputedStyle(el);
      const background = cs.backgroundColor.match(/[\d.]+/g) ?? [];
      return background.length === 3 || Number.parseFloat(background[3]) > 0 || Number.parseFloat(cs.borderTopWidth) > 0
        || cs.boxShadow !== 'none' || Array.from(el.childNodes).some(child => child.nodeType === 3 && (child.textContent ?? '').trim() !== '');
    };
    const visibleParts = (el: HTMLElement): HTMLElement[] => (draws(el) || el.children.length === 0
      ? [el]
      : Array.from(el.querySelectorAll<HTMLElement>('*')).filter(child => {
        const box = child.getBoundingClientRect();
        const cs = getComputedStyle(child);
        return box.width > 2 && box.height > 2 && cs.visibility !== 'hidden' && cs.display !== 'none' && draws(child);
      }));
    const avoidables = (): HTMLElement[] => Array.from(document.querySelectorAll<HTMLElement>('body *')).filter(el => {
      if (el === node || node.contains(el) || el.contains(node)) return false;
      const cs = getComputedStyle(el);
      // Only things that really sit where the chip does: notices (the toasts, "2 issues") and the narrow column of buttons at the right edge.
      // A sticky toolbar or tab bar is not one of them: the chip stays top right, over the page, rather than dropping into the middle of it.
      const isNotice = el.closest('#overlay-container') !== null;
      const box0 = el.getBoundingClientRect();
      const isEdgeColumn = cs.position === 'fixed' && box0.width <= 120 && box0.left > window.innerWidth / 2;
      if (!isNotice && !isEdgeColumn) return false;
      if (cs.visibility === 'hidden' || cs.display === 'none' || Number.parseFloat(cs.opacity) === 0) return false;
      const box = el.getBoundingClientRect();
      if (box.width < 2 || box.height < 2) return false;
      if (el.id === 'main-navbar' || el.closest('#main-navbar')) return false;
      // a wrapper that is as wide as the window and tall is a backdrop or a layout box, not a thing to avoid
      if (box.width > window.innerWidth * 0.9 && box.height > window.innerHeight * 0.5) return false;
      return true;
    }).flatMap(visibleParts);
    const place = (): void => {
      frame = 0;
      let top = REMINDER_TOP;
      let right = 16;
      node.style.top = `${top}px`;
      node.style.right = `${right}px`;
      node.style.maxHeight = '';
      const things = avoidables();
      for (let pass = 0; pass < 6; pass++) {
        const mine = node.getBoundingClientRect();
        const hit = things.find(el => {
          const box = el.getBoundingClientRect();
          return mine.left < box.right && mine.right > box.left && mine.top < box.bottom && mine.bottom > box.top;
        });
        if (!hit) break;
        const hitBox = hit.getBoundingClientRect();
        if (hitBox.width <= 120 && hitBox.left > window.innerWidth / 2) {
          // a narrow thing at the right edge (the column of scroll buttons): the reminder sits to the left of it
          right += Math.ceil(mine.right - hitBox.left) + 8;
          node.style.right = `${right}px`;
        } else if (node.classList.contains('reminder-banner') && hitBox.top > mine.top + 110 && hitBox.top < window.innerHeight) {
          // something lower down (the edit toolbar): the opened reminder gets less high, its list scrolls, rather than lying over it
          node.style.maxHeight = `${Math.floor(hitBox.top - top - 8)}px`;
        } else {
          top = Math.ceil(hitBox.bottom) + 6;
          node.style.top = `${top}px`;
        }
      }
    };
    const schedule = (): void => {
      if (!frame) frame = window.requestAnimationFrame(place);
    };
    place();
    window.addEventListener('resize', schedule);
    window.addEventListener('scroll', schedule, { passive: true, capture: true });
    const overlay = document.getElementById('overlay-container');
    const watcher = new MutationObserver(schedule);
    watcher.observe(document.body, { childList: true, subtree: true });
    if (overlay) watcher.observe(overlay, { childList: true, subtree: true, attributes: true });
    return {
      destroy(): void {
        if (frame) window.cancelAnimationFrame(frame);
        window.removeEventListener('resize', schedule);
        window.removeEventListener('scroll', schedule, true);
        watcher.disconnect();
      },
    };
  }

  function updateUrgentBadges(
    calendarEntries: CalendarEntry[],
    now = Date.now(),
  ): void {
    const urgentDeadline = now + urgentWindowMs;
    const urgent = calendarEntries.filter(entry => {
      const deadline = new Date(entry.deadline).getTime();
      return Number.isFinite(deadline) && deadline <= urgentDeadline;
    }).length;
    ['todolistReminderBadge', 'activityCalendarReminderBadge'].forEach(id => {
      const badge = document.getElementById(id);
      if (!badge) return;
      badge.textContent = String(urgent);
      badge.toggleAttribute('hidden', urgent === 0);
    });
  }

  function isOverdue(entry: CalendarEntry): boolean {
    return entry.completedAt === null && new Date(entry.deadline).getTime() < Date.now();
  }

  function isHighlighted(entry: CalendarEntry): boolean {
    return entry.source === 'todo' && entry.id === highlightedTaskId;
  }

  onMount(() => {
    locale = document.getElementById('user-prefs')?.dataset?.jslang || 'en-gb';
    if (viewMode !== 'month') syncSelectionToPeriod();
    const refreshButton = document.getElementById('calendarActivityRefresh');
    const reload = (): void => {
      void load();
    };
    const reloadScope = (): void => {
      teamScope = core.isAdmin && localStorage.getItem(`${Model.Todolist}StepsShowTeam`) === '1';
      if (!teamScope) personFilter = '';
      void load();
    };
    const refresh = (): void => {
      void refreshCalendarSidebar();
    };
    refreshButton?.addEventListener('click', refresh);
    window.addEventListener('todolist-changed', reload);
    window.addEventListener('todolist-scope-changed', reloadScope);
    document.addEventListener('visibilitychange', checkReminders);
    // tracked at the window level so releasing the mouse button outside the
    // calendar grid (e.g. the drag ran past its edge) still ends the drag
    window.addEventListener('mouseup', endRangeSelect);
    reminderTimer = window.setInterval(checkReminders, 30000);
    // Pick up what other people did (finished steps, new assignments) without pressing refresh: every
    // 30 seconds, only while the calendar panel is open and the page is visible.
    autoRefreshTimer = window.setInterval(() => {
      const openPanel = document.getElementById('calendarActivityPanel');
      if (document.hidden || !openPanel || openPanel.hasAttribute('hidden')) return;
      void load();
    }, 30000);
    void load();
    // load() only fetches the calendar/agenda data (loadCalendarExtras)
    // when the panel is already open at call time -- on eager mount that's
    // essentially never true, since the panel stays closed until the user
    // opens it. Watch for that open transition and fetch the deferred
    // extras then, once, so opening the panel for the first time in a page
    // visit doesn't show an empty calendar.
    let calendarExtrasLoaded = false;
    const panel = document.getElementById('calendarActivityPanel');
    const panelObserver = panel
      ? new MutationObserver(() => {
        if (calendarExtrasLoaded || panel.hasAttribute('hidden')) return;
        calendarExtrasLoaded = true;
        // Same stale-response guard load() uses: if the user opens the
        // panel and immediately navigates to a different month before this
        // resolves, don't let this now-outdated fetch clobber that newer
        // month's data.
        void loadCalendarExtras(++loadSequence);
      })
      : null;
    panelObserver?.observe(panel as Node, { attributeFilter: ['hidden'] });
    return () => {
      window.removeEventListener('todolist-changed', reload);
      window.removeEventListener('todolist-scope-changed', reloadScope);
      document.removeEventListener('visibilitychange', checkReminders);
      window.removeEventListener('mouseup', endRangeSelect);
      refreshButton?.removeEventListener('click', refresh);
      panelObserver?.disconnect();
    };
  });

  onDestroy(() => {
    clearAutoCollapse();
    listenWhileOpen(false);
    if (reminderTimer !== undefined) window.clearInterval(reminderTimer);
    if (autoRefreshTimer !== undefined) window.clearInterval(autoRefreshTimer);
  });
</script>

{#if bannerEntries.length > 0}
  {#if bannerCollapsed}
    <button
      type='button'
      class='reminder-chip'
      role='status'
      use:portalToContainer
      use:placeReminder
      on:click={toggleReminderBanner}
      aria-expanded='false'
      aria-label={bannerEntries.length === 1 ? t('1 task due soon') : t('{{count}} tasks due soon', { count: bannerEntries.length })}
      title={bannerEntries.length === 1 ? t('1 task due soon') : t('{{count}} tasks due soon', { count: bannerEntries.length })}
    >
      <i class='fas fa-clock' aria-hidden='true'></i>
      <span class='reminder-chip-count'>{bannerEntries.length}</span>
    </button>
  {:else}
    <div
      class='reminder-banner'
      role='status'
      use:portalToContainer
      use:placeReminder
      on:mouseenter={() => { pointerInside = true; clearAutoCollapse(); }}
      on:mouseleave={() => { pointerInside = false; armAutoCollapse(); }}
      on:focusin={() => { focusInside = true; clearAutoCollapse(); }}
      on:focusout={() => { focusInside = false; armAutoCollapse(); }}
    >
      <div class='reminder-banner-header'>
        <button type='button' class='reminder-banner-toggle' on:click={toggleReminderBanner} aria-expanded='true'>
          <i class='fas fa-clock fa-fw reminder-banner-icon' aria-hidden='true'></i>
          <span class='reminder-banner-summary'>
            <span class='reminder-banner-title'>
              {bannerEntries.length === 1
                ? t('1 task due soon')
                : t('{{count}} tasks due soon', { count: bannerEntries.length })}
            </span>
            <span class='reminder-banner-subtitle'>{t('Deadlines approaching')}</span>
          </span>
        </button>
        <button type='button' class='btn btn-link guide-info-btn p-0 reminder-banner-info' data-action='open-guide-card' data-card='guide-reminders' title={t('About Deadline reminders in the guide')} aria-label={t('About Deadline reminders in the guide')}><i class='fas fa-circle-info' aria-hidden='true'></i></button>
        <button
          type='button'
          class='reminder-banner-dismiss'
          aria-label={t('Collapse')}
          title={t('Collapse')}
          on:click={toggleReminderBanner}
        >
          <i class='fas fa-xmark' aria-hidden='true'></i>
        </button>
      </div>
      <ul class='reminder-banner-list'>
        {#each bannerEntries as entry (entry.key)}
          <li class='reminder-banner-item'>
            <i class='fas fa-list-check fa-fw' aria-hidden='true'></i>
            {#if entry.href}
              <a class='reminder-banner-item-body' href={entry.href}>{entry.body}</a>
            {:else}
              <span class='reminder-banner-item-body'>{entry.body}</span>
            {/if}
            <span class='reminder-banner-item-when' class:reminder-banner-item-overdue={entry.overdue}>
              {entry.overdue ? t('Overdue') : entry.deadlineLabel}
            </span>
          </li>
        {/each}
      </ul>
      <div class='reminder-banner-footer'>
        <button type='button' class='reminder-banner-clear' on:click={dismissReminderBanner}>{t('Dismiss all')}</button>
      </div>
    </div>
  {/if}
{/if}

<section class='calendar-todo-month' aria-label={t('Activity calendar')}>
  {#if core.isAdmin}
    <div class='calendar-scope-selector' role='group' aria-label={t('Calendar scope')}>
      <button
        type='button'
        class:active={!teamScope}
        class='btn btn-sm'
        aria-pressed={!teamScope}
        on:click={() => setCalendarScope(false)}
      >
        <i class='fas fa-user fa-fw mr-1' aria-hidden='true'></i>{t('User')}
      </button>
      <button
        type='button'
        class:active={teamScope}
        class='btn btn-sm'
        aria-pressed={teamScope}
        on:click={() => setCalendarScope(true)}
      >
        <i class='fas fa-users fa-fw mr-1' aria-hidden='true'></i>{t('Team')}
      </button>
    </div>
    {#if teamScope && teamPeople.length > 0}
      <div class='calendar-person-filter'>
        <label class='sr-only' for='calendarPersonFilter'>{t('Filter by person')}</label>
        <select id='calendarPersonFilter' class='form-control form-control-sm' bind:value={personFilter}>
          <option value=''>{t('Everyone')}</option>
          {#each teamPeople as person (person.userid)}
            <option value={String(person.userid)}>{person.fullname}</option>
          {/each}
        </select>
      </div>
    {/if}
  {/if}
  <details class='calendar-activity-picker mb-2' open>
    <summary class='calendar-activity-summary'>{t('Calendar')}</summary>
    <div class='calendar-view-controls'>
      <div class='calendar-view-toggle' role='group' aria-label={t('Calendar view')}>
        <button type='button' class:active={viewMode === 'day'} on:click={() => setViewMode('day')}>{t('Day')}</button>
        <button type='button' class:active={viewMode === 'week'} on:click={() => setViewMode('week')}>{t('Week')}</button>
        <button type='button' class:active={viewMode === 'month'} on:click={() => setViewMode('month')}>{t('Month')}</button>
      </div>
      <label class='calendar-weekend-toggle'>
        <input type='checkbox' bind:checked={showWeekends} />
        {t('Show weekends')}
      </label>
    </div>
    <div class='calendar-month-header'>
      <button type='button' class='btn btn-sm calendar-month-nav' on:click={() => shiftPeriod(-1)} aria-label={t('Previous')}>
        <i class='fas fa-chevron-left' aria-hidden='true'></i>
      </button>
      <div class='calendar-month-copy'>
        <span class='calendar-month-eyebrow'>{t('Lab activity')}</span>
        <div class='calendar-month-title'>
          <strong>{periodLabel}</strong>
          <span>{periodCount} {t('entries')}</span>
        </div>
      </div>
      <button type='button' class='btn btn-sm calendar-month-nav' on:click={() => shiftPeriod(1)} aria-label={t('Next')}>
        <i class='fas fa-chevron-right' aria-hidden='true'></i>
      </button>
    </div>
    {#if viewMode !== 'day'}
      <div class='calendar-todo-weekdays' aria-hidden='true' style={`grid-template-columns: repeat(${columnCount}, minmax(0, 1fr))`}>
        {#each weekdayLabels() as weekday}
          <span>{weekday}</span>
        {/each}
      </div>
    {/if}
    <div class='calendar-todo-grid' style={`grid-template-columns: repeat(${columnCount}, minmax(0, 1fr))`}>
      {#each displayedCells as cell (cell.key)}
        <button
          type='button'
          class:outside={!cell.inMonth}
          class:today={cell.isToday}
          class:selected={isCellSelected(cell.key)}
          class:has-overdue={cell.overdue}
          class:calendar-day-drag-over={dragOverDate === cell.key}
          class:single-day={viewMode === 'day'}
          class='calendar-todo-day'
          on:click={() => selectDay(cell)}
          on:mousedown={() => beginRangeSelect(cell)}
          on:mouseenter={() => extendRangeSelect(cell)}
          on:dragover={(event) => allowDayDrop(event, cell.key)}
          on:drop={(event) => void dropTaskOnDay(event, cell)}
          aria-label={`${cell.key}, ${cell.count} ${t('calendar entries')}`}
          aria-pressed={isCellSelected(cell.key)}
        >
          <span class='calendar-day-number'>{cell.day}</span>
          {#if cell.count > 0}
            <span class='calendar-day-type-dots' aria-hidden='true'>
              {#if cell.taskCount > 0}<i class='calendar-type-dot calendar-type-task'></i>{/if}
              {#if cell.experimentCount > 0}<i class='calendar-type-dot calendar-type-experiment'></i>{/if}
              {#if cell.resourceCount > 0}<i class='calendar-type-dot calendar-type-resource'></i>{/if}
            </span>
          {/if}
          {#if cell.count > 0}
            <small
              class={`calendar-day-count calendar-day-count-${cell.taskTone}`}
              aria-label={`${cell.count} ${t('calendar entries')}`}
            >{cell.count}</small>
          {/if}
        </button>
      {/each}
    </div>
    <div class='calendar-legend'>
      <span><i class='calendar-legend-dot task-dot'></i>{t('Tasks')}</span>
      <span><i class='calendar-legend-dot experiment-dot'></i>{t('Experiments')}</span>
      <span><i class='calendar-legend-dot resource-dot'></i>{t('Resources')}</span>
      <span><i class='calendar-legend-dot overdue-dot'></i>{t('Overdue')}</span>
    </div>
    <div class='d-flex calendar-month-actions'>
      <button
        type='button'
        class:active={!selectedDate}
        class='btn btn-sm btn-outline-primary mr-2'
        aria-pressed={!selectedDate}
        on:click={selectAllVisibleDates}
      >
        <i class='fas fa-layer-group fa-fw mr-1' aria-hidden='true'></i>{t('All visible dates')}
      </button>
      <button type='button' class='btn btn-sm btn-outline-primary mr-2' on:click={selectToday}>
        <i class='fas fa-location-crosshairs fa-fw mr-1' aria-hidden='true'></i>{t('Today')}
      </button>
    </div>
  </details>
</section>

<section class='calendar-todo-agenda mt-3' aria-labelledby='calendarTodoAgendaHeading'>
  <div class='calendar-agenda-header'>
    <div>
      <span class='calendar-agenda-eyebrow'>{t('Agenda')}</span>
      <h4 id='calendarTodoAgendaHeading' class='h5 mb-0'>{agendaLabel}</h4>
    </div>
    <span class='badge badge-primary'>{agendaCount}</span>
  </div>
  <div class='calendar-agenda-controls mb-3'>
    <label class='sr-only' for='calendarActivitySearch'>{t('Filter this day')}</label>
    <div class='input-group input-group-sm mb-2'>
      <div class='input-group-prepend'>
        <span class='input-group-text'><i class='fas fa-magnifying-glass' aria-hidden='true'></i></span>
      </div>
      <input
        id='calendarActivitySearch'
        type='search'
        class='form-control'
        placeholder={t('Filter tasks, entries, or headers')}
        bind:value={activitySearch}
      />
    </div>
    <div class='btn-group btn-group-sm d-flex calendar-activity-toggles' role='group' aria-label={t('Calendar entry types')}>
      <button type='button' class:active={showTasks} class='btn btn-outline-primary flex-fill' aria-pressed={showTasks} on:click={() => showTasks = !showTasks}>
        <i class='fas fa-list-check fa-fw' aria-hidden='true'></i><span class='sr-only'>{t('Tasks')}</span>
      </button>
      <button type='button' class:active={showExperiments} class='btn btn-outline-primary flex-fill' aria-pressed={showExperiments} on:click={() => showExperiments = !showExperiments}>
        <i class='fas fa-flask fa-fw' aria-hidden='true'></i><span class='sr-only'>{t('Experiments')}</span>
      </button>
      <button type='button' class:active={showResources} class='btn btn-outline-primary flex-fill' aria-pressed={showResources} on:click={() => showResources = !showResources}>
        <i class='fas fa-box-archive fa-fw' aria-hidden='true'></i><span class='sr-only'>{t('Resources')}</span>
      </button>
    </div>
  </div>
  {#if loading}
    <div class='fx-skeleton' aria-busy='true'><span class='sr-only'>{t('Loading')}…</span><span></span><span></span><span></span></div>
  {:else if agendaCount === 0}
    <p class='text-muted fx-empty'>{t('No matching activity for this date.')}</p>
  {:else}
    {#if agendaEntries.length > 0}
      <details class='calendar-activity-group' open>
        <summary>
          <i class='fas fa-list-check fa-fw mr-2' aria-hidden='true'></i>{t('Tasks and steps')}
          <span class='badge badge-secondary ml-auto'>{agendaEntries.length}</span>
        </summary>
        <ul class='list-group calendar-activity-tree'>
          {#each agendaEntries as entry (entry.key)}
            <li
              class:calendar-todo-overdue={isOverdue(entry)}
              class:calendar-todo-completed={entry.completedAt !== null}
              class:calendar-todo-highlight={isHighlighted(entry)}
              class='list-group-item calendar-todo-entry'
              title={[entry.body, entry.entityTitle, entry.notes, entry.reminderMinutes === null ? '' : (entry.reminderMinutes === 0 ? t('At deadline') : `${entry.reminderMinutes} ${t('minutes before')}`)].filter(Boolean).join(' — ')}
              id={entry.source === 'todo' ? `calendar-todo-${entry.id}` : undefined}
            >
              <div class='d-flex align-items-start'>
                {#if entry.completedAt}
                  <i class='fas fa-circle-check calendar-completed-icon fa-fw mr-2 mt-1' aria-hidden='true'></i>
                {:else if entry.source === 'step'}
                  <button type='button' class='btn btn-ghost btn-sm calendar-task-drag-handle mr-1' style='visibility:hidden' disabled tabindex='-1' aria-hidden='true'>
                    <i class='fas fa-grip-vertical' aria-hidden='true'></i>
                  </button>
                  <button type='button' class='btn btn-ghost btn-sm mr-1' on:click={() => completeStep(entry)} title={t('done')} aria-label={t('Mark experiment step complete')}>
                    <i class='fas fa-check' aria-hidden='true'></i>
                  </button>
                {:else}
                  <button type='button' class='btn btn-ghost btn-sm calendar-task-drag-handle mr-1' draggable='true' on:dragstart={(event) => startTaskDrag(event, entry)} on:dragend={finishTaskDrag} title={t('Drag to another calendar day')} aria-label={t('Drag to another calendar day')}>
                    <i class='fas fa-grip-vertical' aria-hidden='true'></i>
                  </button>
                  <button type='button' class='btn btn-ghost btn-sm mr-1' on:click={() => completeTask(entry.id)} title={t('done')} aria-label={t('Mark task done')}>
                    <i class='fas fa-check' aria-hidden='true'></i>
                  </button>
                {/if}
                <div class='flex-grow-1 min-width-0'>
                  <span class='calendar-entry-source'>
                    {entry.source === 'todo' ? t('Task') : (entry.entityType === 'items' ? t('Resource step') : t('Experiment step'))}
                  </span>
                  {#if entry.source === 'step' && entry.entityPage && entry.entityId}
                    <strong><a class='calendar-entry-link' href={`${entry.entityPage}?mode=view&id=${entry.entityId}#step_view_${entry.id}`}>{entry.body}</a></strong>
                  {:else if entry.source === 'todo'}
                    <strong><a class='calendar-entry-link' href={`projectmanagement.php?task=${entry.id}`} data-open-task-popup={entry.id}>{entry.body}</a></strong>
                  {:else}
                    <strong>{entry.body}</strong>
                  {/if}
                  {#if entry.source === 'step'}
                    <div class='small'><a href={`${entry.entityPage}?mode=view&id=${entry.entityId}#step_view_${entry.id}`}>{entry.entityTitle}</a></div>
                  {/if}
                  <div class:font-weight-bold={isOverdue(entry)} class='small calendar-todo-deadline' title={formatDeadline(entry.deadline)}>
                    <i class='fas fa-clock fa-fw mr-1' aria-hidden='true'></i>{shortDue(entry.deadline, locale)}
                    {#if isOverdue(entry)}<span class='sr-only'> · {t('Overdue')}</span>{/if}
                  </div>
                  {#if entry.completedAt}<div class='small calendar-task-completed'><i class='fas fa-check fa-fw mr-1' aria-hidden='true'></i>{t('Completed')} {formatDeadline(entry.completedAt)}</div>{/if}
                  {#if entry.notes}<p class='small mb-1 mt-1 calendar-task-notes'>{entry.notes}</p>{/if}
                  {#if entry.reminderMinutes !== null}<div class='small text-muted'><i class='fas fa-bell fa-fw mr-1' aria-hidden='true'></i>{entry.reminderMinutes === 0 ? t('At deadline') : `${entry.reminderMinutes} ${t('minutes before')}`}</div>{/if}
                </div>
              </div>
            </li>
          {/each}
        </ul>
      </details>
    {/if}

    {#each [
      { key: 'experiments', label: t('Experiments'), icon: 'fa-flask', entries: agendaExperiments },
      { key: 'items', label: t('Resources'), icon: 'fa-box-archive', entries: agendaResources },
    ] as group (group.key)}
      {#if group.entries.length > 0}
        <details class={`calendar-activity-group calendar-activity-group-${group.key}`} open>
          <summary>
            <i class={`fas ${group.icon} fa-fw mr-2`} aria-hidden='true'></i>{group.label}
            <span class='badge badge-secondary ml-auto'>{group.entries.length}</span>
          </summary>
          <ul class='calendar-entity-list list-unstyled mb-0'>
            {#each group.entries as activity (`${activity.entity_type}-${activity.id}`)}
              <li class='calendar-entity-node'>
                <details open>
                  <summary class='calendar-entity-summary'>
                    <i class='fas fa-file-lines fa-fw mr-2' aria-hidden='true'></i>
                    <a href={entityUrl(activity)} on:click={(event) => confirmEntityNavigation(event, activity)}>{activity.title || t('Untitled')}</a>
                    <time class='calendar-entity-date badge badge-light ml-auto' datetime={activity.date}>{activity.date}</time>
                  </summary>
                  {#if activity.visibleHeadings.length > 0}
                    <ul class='calendar-heading-tree list-unstyled mb-1'>
                      {#each activity.visibleHeadings as heading (heading.index)}
                        <li class:calendar-heading-context={heading.contextual} class='calendar-heading-node' style={`padding-left:${0.25 + (heading.depth * 0.82)}rem`}>
                          <span class='calendar-tree-branch' aria-hidden='true'>└</span>
                          <i class={`fas fa-heading calendar-heading-level-${heading.level} fa-fw mr-1`} aria-hidden='true'></i>
                          <a href={headingUrl(activity, heading)} on:click={(event) => confirmEntityNavigation(event, activity)}>{heading.text}</a>
                          {#if heading.contextual}<span class='badge badge-light ml-1'>{t('context')}</span>{/if}
                          {#if !activeRange || activeRange.start !== activeRange.end}<time class='calendar-heading-date ml-auto' datetime={heading.date}>{heading.date}</time>{/if}
                        </li>
                      {/each}
                    </ul>
                  {:else}
                    <p class='small text-muted calendar-entity-no-headings mb-1'>{t('No headers in this entry.')}</p>
                  {/if}
                </details>
              </li>
            {/each}
          </ul>
        </details>
      {/if}
    {/each}
  {/if}
</section>


<style>
  /* Sits fixed top-right, just under the sticky main navbar (56px is its
     rendered height), distinct from the generic top-left save/error toast
     stack in #overlay-container -- this is specifically for grouped
     deadline reminders, replacing what used to be one warning toast per
     due task. z-index above regular content but below modals. */
  .reminder-banner {
    background: var(--lightgold);
    border-radius: 0.4rem;
    box-shadow: 0 0.25rem 0.75rem rgba(0, 0, 0, 0.25);
    display: flex;
    flex-direction: column;
    position: fixed;
    /* top right like the old toast, dropping down from the chip's place; placeReminder moves it lower when something is in the way */
    max-width: min(340px, calc(100vw - 2rem));
    right: 1rem;
    top: 66px;
    width: 100%;
    z-index: 1030;
  }

  .reminder-banner-header {
    align-items: flex-start;
    display: flex;
    gap: 0.3rem;
    padding: 0.7rem 0.6rem 0.7rem 0.8rem;
  }

  .reminder-banner-toggle {
    align-items: flex-start;
    background: transparent;
    border: 0;
    display: flex;
    flex: 1;
    gap: 0.6rem;
    min-width: 0;
    padding: 0;
    text-align: left;
  }

  .reminder-banner-icon {
    color: var(--strongest);
    margin-top: 0.15rem;
  }

  .reminder-banner-summary {
    display: flex;
    flex: 1;
    flex-direction: column;
    min-width: 0;
  }

  .reminder-banner-title {
    color: var(--strongest);
    font-weight: 700;
    font-size: 0.9rem;
  }

  .reminder-banner-subtitle {
    color: var(--strongest);
    font-size: 0.75rem;
    opacity: 0.8;
  }

  /* the compact form: a small amber pill with the clock and the number of tasks, in the bottom right corner */
  .reminder-chip {
    align-items: center;
    background: var(--lightgold);
    border: 1px solid rgba(0, 0, 0, 0.18);
    border-radius: 999px;
    box-shadow: 0 0.15rem 0.5rem rgba(0, 0, 0, 0.25);
    color: var(--strongest);
    cursor: pointer;
    display: inline-flex;
    font-size: 0.75rem;
    font-weight: 700;
    gap: 0.3rem;
    height: 1.5rem;
    justify-content: center;
    min-width: 2.2rem;
    padding: 0 0.55rem;
    position: fixed;
    right: 1rem;
    /* top right like the old toast, just under the navbar; placeReminder moves it lower when something is in the way */
    top: 66px;
    z-index: 1030;
  }

  .reminder-chip:hover,
  .reminder-chip:focus-visible {
    filter: brightness(0.96);
  }

  .reminder-banner-footer {
    border-top: 1px solid rgba(0, 0, 0, 0.15);
    display: flex;
    justify-content: flex-end;
    padding: 0.25rem 0.6rem;
  }

  .reminder-banner-clear {
    background: transparent;
    border: 0;
    color: var(--strongest);
    cursor: pointer;
    font-size: 0.72rem;
    opacity: 0.75;
    padding: 0.1rem 0.3rem;
    text-decoration: underline;
  }

  .reminder-banner-clear:hover {
    opacity: 1;
  }

  /* the "i" of the guide card, left of the close button */
  .reminder-banner-header :global(.guide-info-btn.btn) {
    height: 1.4rem;
    justify-content: center;
    margin-top: 0.15rem;
    top: 0;
    width: 1.4rem;
  }

  .reminder-banner-header :global(.guide-info-btn.btn > i) {
    font-size: 1rem;
  }

  .reminder-banner-dismiss {
    align-items: center;
    background: transparent;
    border: 0;
    color: var(--strongest);
    cursor: pointer;
    display: flex;
    height: 1.4rem;
    justify-content: center;
    margin-top: 0.15rem;
    opacity: 0.7;
    padding: 0;
    width: 1.4rem;
  }

  .reminder-banner-dismiss:hover {
    opacity: 1;
  }

  .reminder-banner-list {
    border-top: 1px solid rgba(0, 0, 0, 0.15);
    list-style: none;
    margin: 0;
    flex: 1 1 auto;
    max-height: min(220px, calc(100vh - 160px));
    min-height: 0;
    overflow-y: auto;
    padding: 0;
  }

  .reminder-banner-item {
    align-items: center;
    border-bottom: 1px solid rgba(0, 0, 0, 0.1);
    color: var(--strongest);
    display: flex;
    font-size: 0.8rem;
    gap: 0.5rem;
    padding: 0.5rem 0.8rem;
  }

  .reminder-banner-item:last-child {
    border-bottom: 0;
  }

  .reminder-banner-item-body {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .reminder-banner-item-when {
    font-size: 0.72rem;
    opacity: 0.85;
    white-space: nowrap;
  }

  .reminder-banner-item-overdue {
    font-weight: 700;
    opacity: 1;
  }

  .calendar-todo-month,
  .calendar-todo-agenda {
    --calendar-count-overdue: #b91c1c;
    --calendar-count-today: #b45309;
    --calendar-count-upcoming: #6d28d9;
    --calendar-count-completed: #2e8b57;
    background: var(--chrome-bg);
    border: 1px solid var(--secondary);
    border-radius: 0.25rem;
    color: var(--chrome-fg);
    overflow: hidden;
    padding: 0.85rem;
  }

  .calendar-scope-selector {
    background: color-mix(in srgb, var(--chrome-bg) 88%, var(--primary));
    border: 1px solid var(--secondary);
    border-radius: 0.55rem;
    display: grid;
    gap: 0.25rem;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    margin-bottom: 0.65rem;
    padding: 0.25rem;
  }

  .calendar-scope-selector .btn {
    border: 0;
    border-radius: 0.38rem;
    color: var(--chrome-fg);
    font-size: 0.75rem;
    font-weight: 700;
  }

  .calendar-scope-selector .btn.active {
    background: var(--primary);
    box-shadow: 0 0.18rem 0.4rem color-mix(in srgb, var(--primary) 26%, transparent);
    color: var(--primary-fg, #fff);
  }

  .calendar-person-filter {
    margin-bottom: 0.65rem;
  }

  .calendar-person-filter .form-control {
    background: var(--chrome-bg);
    border-color: var(--secondary);
    color: var(--chrome-fg);
  }

  .calendar-todo-month .fas,
  .calendar-todo-agenda .fas {
    color: inherit;
  }

  /* mirrors .toc-section-filter-picker/-summary in main.scss (the ToC
     panel's own collapsible) so the disclosure look stays consistent
     across side panels */
  .calendar-activity-picker {
    border: 1px solid var(--secondary);
    border-radius: 0.25rem;
    padding: 0.5rem;
  }

  .calendar-activity-summary {
    color: var(--chrome-fg);
    cursor: pointer;
    font-size: 0.9rem;
    font-weight: 600;
    margin-bottom: 0.4rem;
    user-select: none;
  }

  .calendar-month-header {
    align-items: center;
    background: linear-gradient(
      135deg,
      color-mix(in srgb, var(--primary) 48%, #172033),
      color-mix(in srgb, var(--primary) 30%, #4c3f91)
    );
    border: 0;
    border-radius: 0.85rem;
    box-shadow: 0 0.35rem 0.9rem color-mix(in srgb, var(--primary) 24%, transparent);
    color: #fff;
    display: flex;
    justify-content: space-between;
    margin-bottom: 0.75rem;
    min-height: 4.3rem;
    padding: 0.55rem 0.65rem;
  }

  .calendar-month-copy {
    min-width: 0;
    text-align: center;
  }

  .calendar-month-eyebrow {
    display: block;
    font-size: 0.6rem;
    font-weight: 700;
    letter-spacing: 0.12em;
    margin-bottom: 0.12rem;
    opacity: 0.78;
    text-transform: uppercase;
  }

  .calendar-month-title {
    align-items: center;
    display: flex;
    flex-direction: column;
    line-height: 1.15;
  }

  .calendar-month-title strong {
    font-size: 1rem;
    letter-spacing: 0.01em;
  }

  .calendar-month-title span {
    font-size: 0.66rem;
    margin-top: 0.2rem;
    opacity: 0.82;
  }

  .calendar-month-nav {
    align-items: center;
    background: rgba(255, 255, 255, 0.16);
    border: 1px solid rgba(255, 255, 255, 0.34);
    border-radius: 50%;
    color: #fff;
    display: inline-flex;
    flex: 0 0 auto;
    height: 2.1rem;
    justify-content: center;
    padding: 0;
    transition: background 120ms ease, transform 120ms ease;
    width: 2.1rem;
  }

  .calendar-month-nav:hover {
    background: rgba(255, 255, 255, 0.28);
    color: #fff;
    transform: scale(1.05);
  }

  .calendar-view-controls {
    align-items: center;
    display: flex;
    flex-wrap: wrap;
    gap: 0.4rem 0.6rem;
    justify-content: space-between;
    margin-bottom: 0.5rem;
  }

  .calendar-view-toggle {
    display: flex;
    gap: 0.25rem;
  }

  .calendar-view-toggle button {
    background: var(--chrome-bg);
    border: 1px solid var(--chrome-muted);
    border-radius: 0.35rem;
    color: var(--chrome-fg);
    font-size: 0.7rem;
    padding: 0.2rem 0.55rem;
  }

  .calendar-view-toggle button.active {
    background: var(--primary);
    border-color: var(--primary);
    color: #fff;
    font-weight: 700;
  }

  .calendar-weekend-toggle {
    align-items: center;
    color: var(--chrome-fg);
    display: flex;
    font-size: 0.7rem;
    gap: 0.3rem;
    margin: 0;
    white-space: nowrap;
  }

  .calendar-todo-weekdays,
  .calendar-todo-grid {
    display: grid;
    gap: 0.32rem;
  }

  .calendar-todo-weekdays {
    background: color-mix(in srgb, var(--chrome-bg) 82%, var(--primary));
    border-radius: 0.65rem;
    margin-bottom: 0.35rem;
    padding: 0.2rem 0.12rem;
  }

  .calendar-todo-weekdays span {
    color: var(--chrome-fg);
    font-size: 0.64rem;
    font-weight: 800;
    letter-spacing: 0.08em;
    padding: 0.15rem 0;
    text-align: center;
    text-transform: uppercase;
  }

  .calendar-todo-day {
    align-items: flex-start;
    aspect-ratio: 1 / 1.04;
    background: var(--chrome-bg);
    border: 1px solid var(--chrome-muted);
    border-radius: 0.35rem;
    color: var(--chrome-fg);
    display: flex;
    font-size: 0.76rem;
    justify-content: flex-start;
    min-width: 0;
    padding: 0.3rem;
    position: relative;
    transition: background 120ms ease, box-shadow 120ms ease, transform 120ms ease;
  }

  .calendar-todo-day:hover {
    background: color-mix(in srgb, var(--chrome-bg) 72%, var(--primary));
    box-shadow: 0 0.3rem 0.65rem rgba(0, 0, 0, 0.28);
    transform: translateY(-2px);
  }

  .calendar-todo-day.selected {
    background: color-mix(in srgb, var(--chrome-bg) 62%, var(--primary));
    border-color: var(--primary);
    box-shadow: 0 0 0 2px color-mix(in srgb, var(--primary) 18%, transparent);
  }

  .calendar-todo-day.calendar-day-drag-over {
    background: color-mix(in srgb, var(--chrome-bg) 55%, var(--primary));
    border-color: var(--primary);
    box-shadow: inset 0 0 0 2px var(--primary);
    transform: scale(1.04);
  }

  .calendar-todo-day.today {
    background: var(--chrome-bg);
    box-shadow: inset 0 0 0 2px var(--primary);
    font-weight: 700;
  }

  .calendar-todo-day.today .calendar-day-number {
    align-items: center;
    background: color-mix(in srgb, var(--primary) 48%, #172033);
    border-radius: 50%;
    box-shadow: 0 0.2rem 0.45rem color-mix(in srgb, var(--primary) 30%, transparent);
    color: #fff;
    display: inline-flex;
    height: 1.28rem;
    justify-content: center;
    width: 1.28rem;
  }

  .calendar-todo-day.outside {
    background: transparent;
    opacity: 0.32;
  }

  .calendar-todo-day.single-day {
    aspect-ratio: auto;
    min-height: 3.4rem;
  }

  .calendar-day-number {
    line-height: 1.28rem;
  }

  .calendar-day-type-dots {
    bottom: 0.3rem;
    display: inline-flex;
    gap: 0.14rem;
    left: 0.28rem;
    position: absolute;
  }

  .calendar-type-dot {
    border: 1px solid var(--chrome-bg);
    border-radius: 50%;
    height: 0.42rem;
    width: 0.42rem;
  }

  .calendar-type-task,
  .calendar-legend-dot.task-dot {
    background: #6d28d9;
  }

  .calendar-type-experiment,
  .calendar-legend-dot.experiment-dot {
    background: #1677b8;
  }

  .calendar-type-resource,
  .calendar-legend-dot.resource-dot {
    background: #2e8b57;
  }

  .calendar-day-count {
    align-items: center;
    border: 2px solid var(--chrome-bg);
    border-radius: 50%;
    bottom: 0.22rem;
    box-shadow: 0 0.2rem 0.45rem rgba(31, 41, 55, 0.24);
    color: #fff;
    display: inline-flex;
    font-size: 0.65rem;
    font-weight: 800;
    height: 1.45rem;
    justify-content: center;
    line-height: 1;
    padding: 0;
    position: absolute;
    right: 0.22rem;
    width: 1.45rem;
  }

  .calendar-day-count-upcoming {
    background: var(--calendar-count-upcoming);
  }

  .calendar-day-count-today {
    background: var(--calendar-count-today);
  }

  .calendar-day-count-overdue {
    background: var(--calendar-count-overdue);
  }

  .calendar-day-count-completed {
    background: var(--calendar-count-completed);
  }

  .calendar-day-count-activity {
    background: color-mix(in srgb, var(--primary) 72%, #1677b8);
  }

  .calendar-legend {
    align-items: center;
    color: var(--chrome-muted);
    display: flex;
    flex-wrap: wrap;
    font-size: 0.66rem;
    gap: 0.58rem;
    justify-content: center;
    margin-top: 0.7rem;
  }

  .calendar-legend span {
    align-items: center;
    display: inline-flex;
    gap: 0.25rem;
  }

  .calendar-legend-dot {
    border: 2px solid var(--chrome-bg);
    border-radius: 50%;
    box-shadow: 0 0.1rem 0.3rem rgba(31, 41, 55, 0.22);
    display: inline-block;
    height: 0.8rem;
    width: 0.8rem;
  }

  .calendar-legend-dot.overdue-dot {
    background: var(--calendar-count-overdue);
  }

  .calendar-month-actions {
    background: var(--chrome-bg);
    border-top: 1px solid var(--secondary);
    border-radius: 0.25rem;
    flex-wrap: wrap;
    gap: 0.35rem;
    justify-content: center;
    margin-top: 0.7rem;
    padding: 0.45rem;
  }

  .calendar-month-actions .btn {
    margin-right: 0 !important;
  }

  .calendar-agenda-header {
    align-items: center;
    border-bottom: 1px solid var(--secondary);
    display: flex;
    justify-content: space-between;
    margin: -0.1rem 0 0.7rem;
    padding-bottom: 0.6rem;
  }

  .calendar-agenda-eyebrow {
    color: var(--chrome-muted);
    display: block;
    font-size: 0.65rem;
    font-weight: 700;
    letter-spacing: 0.08em;
    text-transform: uppercase;
  }

  .calendar-agenda-controls {
    background: color-mix(in srgb, var(--chrome-bg) 92%, var(--primary));
    border: 1px solid var(--secondary);
    border-radius: 0.55rem;
    padding: 0.55rem;
  }

  .calendar-agenda-controls .form-control,
  .calendar-agenda-controls .input-group-text {
    background: var(--chrome-bg);
    border-color: var(--secondary);
    color: var(--chrome-fg);
  }

  .calendar-activity-toggles .btn {
    border-color: var(--chrome-muted);
    color: var(--chrome-fg);
  }

  .calendar-activity-toggles .btn.active {
    background: var(--primary);
    border-color: var(--primary);
    color: var(--primary-fg, #fff);
  }

  .calendar-activity-group {
    background: color-mix(in srgb, var(--chrome-bg) 96%, var(--primary));
    border: 1px solid var(--secondary);
    border-radius: 0.55rem;
    margin-bottom: 0.55rem;
    overflow: hidden;
  }

  .calendar-activity-group > summary {
    align-items: center;
    background: color-mix(in srgb, var(--chrome-bg) 86%, var(--primary));
    color: var(--chrome-fg);
    cursor: pointer;
    display: flex;
    font-size: 0.8rem;
    font-weight: 700;
    list-style: none;
    padding: 0.55rem 0.65rem;
  }

  .calendar-activity-group > summary::-webkit-details-marker,
  .calendar-entity-summary::-webkit-details-marker {
    display: none;
  }

  .calendar-activity-group > summary::before,
  .calendar-entity-summary::before {
    content: '›';
    display: inline-block;
    font-size: 1rem;
    margin-right: 0.35rem;
    transform: rotate(0deg);
    transition: transform 120ms ease;
  }

  .calendar-activity-group[open] > summary::before,
  .calendar-entity-node details[open] > .calendar-entity-summary::before {
    transform: rotate(90deg);
  }

  .calendar-activity-tree {
    padding: 0.55rem;
  }

  .calendar-entity-list {
    padding: 0.45rem;
  }

  .calendar-entity-node {
    background: var(--chrome-bg);
    border: 1px solid var(--secondary);
    border-left: 3px solid #1677b8;
    border-radius: 0.4rem;
    margin-bottom: 0.4rem;
    overflow: hidden;
  }

  .calendar-activity-group-items .calendar-entity-node {
    border-left-color: #2e8b57;
  }

  .calendar-entity-summary {
    align-items: center;
    color: var(--chrome-fg);
    cursor: pointer;
    display: flex;
    font-size: 0.78rem;
    font-weight: 700;
    list-style: none;
    padding: 0.5rem 0.55rem;
  }

  .calendar-entity-summary a,
  .calendar-heading-node a {
    color: color-mix(in srgb, var(--primary) 72%, var(--chrome-fg));
    min-width: 0;
    overflow-wrap: anywhere;
  }

  .calendar-entity-summary a {
    flex: 1 1 auto;
  }

  .calendar-entity-date {
    background: color-mix(in srgb, var(--chrome-bg) 78%, var(--primary));
    color: var(--chrome-fg);
    flex: 0 0 auto;
    font-size: 0.6rem;
  }

  .calendar-heading-tree {
    border-top: 1px solid var(--secondary);
    padding: 0.32rem 0.42rem 0.35rem;
  }

  .calendar-heading-node {
    align-items: center;
    color: var(--chrome-fg);
    display: flex;
    font-size: 0.75rem;
    min-height: 1.75rem;
    padding-bottom: 0.22rem;
    padding-right: 0.2rem;
    padding-top: 0.22rem;
  }

  .calendar-heading-node:hover {
    background: color-mix(in srgb, var(--chrome-bg) 80%, var(--primary));
    border-radius: 0.35rem;
  }

  .calendar-tree-branch {
    color: var(--chrome-muted);
    font-family: monospace;
    margin-right: 0.3rem;
  }

  .calendar-heading-date {
    color: var(--chrome-muted);
    flex: 0 0 auto;
    font-size: 0.58rem;
    padding-left: 0.35rem;
  }

  .calendar-heading-context {
    opacity: 0.78;
  }

  .calendar-heading-context .badge,
  .calendar-entity-no-headings {
    margin-left: 1.1rem;
  }

  .calendar-todo-entry {
    background: var(--chrome-bg);
    border-color: var(--secondary);
    border-left: 3px solid var(--primary);
    border-radius: 0.25rem !important;
    color: var(--chrome-fg);
    margin-bottom: 0.45rem;
  }

  .calendar-todo-entry.calendar-todo-overdue {
    background: var(--chrome-bg);
    border-color: var(--secondary);
    border-left-color: var(--side-panel-danger, #ff8a7a);
  }

  .calendar-todo-entry.calendar-todo-completed {
    border-left-color: var(--calendar-count-completed);
  }

  .calendar-task-drag-handle {
    color: var(--chrome-fg);
    cursor: grab;
    flex: 0 0 auto;
    line-height: 1;
    padding: 0.1rem 0.2rem;
  }

  .calendar-task-drag-handle:active {
    cursor: grabbing;
  }

  .calendar-todo-entry .fas {
    color: var(--primary);
  }

  .calendar-todo-entry.calendar-todo-overdue .fas {
    color: var(--side-panel-danger, #ff8a7a);
  }

  .calendar-todo-entry.calendar-todo-completed .calendar-completed-icon,
  .calendar-task-completed,
  .calendar-task-completed .fas {
    color: color-mix(in srgb, var(--calendar-count-completed) 70%, var(--chrome-fg));
  }

  .calendar-task-notes {
    white-space: pre-wrap;
  }

  .calendar-entry-source {
    color: var(--chrome-muted);
    display: block;
    font-size: 0.65rem;
    font-weight: 700;
    letter-spacing: 0.04em;
    margin-bottom: 0.1rem;
    text-transform: uppercase;
  }

  .calendar-entry-link {
    color: inherit;
  }

  .calendar-entry-link:hover {
    text-decoration: underline;
  }

  .calendar-todo-highlight {
    animation: calendar-highlight 2s ease-in-out 2;
  }

  .calendar-todo-deadline {
    color: var(--chrome-muted);
  }

  .calendar-todo-overdue .calendar-todo-deadline {
    color: var(--side-panel-danger, #ff8a7a);
  }

  .calendar-todo-agenda .text-muted {
    color: var(--chrome-muted) !important;
  }

  .calendar-month-actions .btn-outline-primary {
    border-color: var(--chrome-muted);
    color: var(--chrome-fg);
  }

  .min-width-0 {
    min-width: 0;
  }

  @keyframes calendar-highlight {
    50% {
      background-color: color-mix(in srgb, var(--warning) 25%, transparent);
    }
  }
</style>
