<script lang="ts">
  import { onMount } from 'svelte';
  import { ApiC } from '../api';
  import { core } from '../core';
  import { saveUserPref, syncUserPrefs, userPrefKey } from '../userPrefs';
  import i18next from '../i18n';
  import { Model } from '../interfaces';
  import { Notification as AppNotification } from '../Notifications.class';
  import { applyMention, extractMentionQuery, wrapMentionsAsHtml, stripMentionHtml } from '../mentions';
  import { fetchLinkPreviewLabel, handleLinkPreviewPaste } from '../linkPreview';
  import { parseStepEntityLink, publishPmTaskItems, stepPlainText } from '../pm-task-items';
  import ProjectCanvas from './ProjectCanvas.svelte';

  // Closes the @mention dropdown on any click outside its own container --
  // it otherwise stayed open until a mention was picked, even after
  // clicking elsewhere on the page.
  // Keeps a dialog's dimmed overlay to the right of any open side panel
  // (Search, Folders, To-do...), so the dialog centers in the space that is
  // actually visible instead of the whole window, where a wide side panel
  // would cover part of it. The panel can be opened, resized or closed while
  // the dialog is up (e.g. "Open Search to link"), so the panel's edge is re-read
  // whenever a panel changes: its size (ResizeObserver: opening, closing and
  // dragging the resizer all change it), its hidden/style/class attributes,
  // the end of a CSS transition, the window size, and after any click (a panel
  // that did not exist yet, like the lazily built Folders panel, is picked up
  // then). It used to poll every 150 ms, i.e. about 6.7 forced layouts a second
  // for as long as a dialog was open.
  function avoidSidebar(node: HTMLElement): { destroy(): void } {
    const update = (): void => {
      let left = 0;
      document.querySelectorAll<HTMLElement>('.side-panel:not([hidden])').forEach(panel => {
        const { right, width } = panel.getBoundingClientRect();
        if (width > 0 && right > left) left = right;
      });
      const value = `${Math.round(left)}px`;
      if (node.style.left !== value) node.style.left = value;
    };
    const resizeObserver = new ResizeObserver(update);
    const attributeObserver = new MutationObserver(update);
    const watched = new Set<Element>();
    const watch = (): void => {
      document.querySelectorAll('.side-panel, #sidepanel-buttons').forEach(element => {
        if (watched.has(element)) return;
        watched.add(element);
        resizeObserver.observe(element);
        attributeObserver.observe(element, { attributes: true, attributeFilter: ['hidden', 'style', 'class'] });
      });
    };
    let frame = 0;
    const rescan = (): void => {
      if (frame !== 0) return;
      frame = window.requestAnimationFrame(() => {
        frame = 0;
        watch();
        update();
      });
    };
    watch();
    update();
    window.addEventListener('resize', rescan);
    document.addEventListener('transitionend', rescan, true);
    document.addEventListener('click', rescan, true);
    return {
      destroy: () => {
        resizeObserver.disconnect();
        attributeObserver.disconnect();
        window.removeEventListener('resize', rescan);
        document.removeEventListener('transitionend', rescan, true);
        document.removeEventListener('click', rescan, true);
        if (frame !== 0) window.cancelAnimationFrame(frame);
      },
    };
  }

  function clickOutside(node: HTMLElement, onOutsideClick: () => void): { destroy(): void } {
    const handleClick = (event: MouseEvent): void => {
      if (event.target instanceof Node && !node.contains(event.target)) {
        onOutsideClick();
      }
    };
    document.addEventListener('click', handleClick, true);
    return {
      destroy(): void {
        document.removeEventListener('click', handleClick, true);
      },
    };
  }

  type Priority = 'low' | 'medium' | 'high';

  type ColumnKind = 'todo' | 'in_progress' | 'done' | 'custom';

  type Column = {
    id: number;
    name: string;
    kind: ColumnKind;
    ordering: number;
    hidden: boolean;
  };

  type Task = {
    id: number;
    body: string;
    notes: string | null;
    description: string | null;
    deadline: string | null;
    completed_at: string | null;
    archived_at: string | null;
    updated_at: string | null;
    updated_by_fullname: string | null;
    ordering: number;
    in_progress: boolean;
    pinned: boolean;
    priority: Priority | null;
    column_id: number | null;
    // the kind of task.column_id's own column -- present even when that
    // column belongs to a different project's private copy than whatever
    // is in `columns` right now (see tasksInColumn() below)
    column_kind: ColumnKind | null;
    creation_time: string;
    userid: number;
    team: number;
    assigned_userid: number | null;
    project_id: number | null;
    creator_fullname: string;
    assigned_fullname: string | null;
    assignees: TeamMember[];
    comment_count: number;
    project_name: string | null;
    project_parent_name: string | null;
    entity_links: EntityLink[];
    steps?: Step[];
  };

  type TeamMember = {
    userid: number;
    fullname: string;
  };

  type ProjectStatus = 'planning' | 'active' | 'on_hold' | 'done';

  type Project = {
    id: number;
    name: string;
    description: string | null;
    target_end_date: string | null;
    status: ProjectStatus;
    userid: number;
    members: TeamMember[];
    archived: boolean;
    ordering: number;
    parent_id: number | null;
  };

  type TaskComment = {
    id: number;
    body: string;
    created_at: string;
    userid: number;
    author_fullname: string;
  };

  type EntityLinkType = 'experiments' | 'items' | 'experiments_templates' | 'items_types' | 'weblink';

  type EntityLink = {
    id: number;
    entity_type: EntityLinkType;
    entity_id: number | null;
    url: string | null;
    title: string | null;
    // Only ever set for entity_type 'experiments'/'items' -- everything
    // else (templates, weblinks) has no status to show (see
    // TodolistEntityLinks::readAll()'s own comment).
    status_title: string | null;
    status_color: string | null;
  };

  // One row per linked entity across every task in a project (see
  // Todolist::readEntityLinksSummary()) -- reuses entityViewUrl()'s own
  // EntityLink shape (just id-less, since a summary row IS one link, not a
  // list of them on a single task) so the "All links" popup can render each
  // row with the exact same badge/link markup as a task's own link list.
  // link_id is todolist_entity_links' own primary key -- needed as the
  // Svelte #each key since (task_id, entity_type, entity_id/url) can
  // collide: weblinks have no entity_id (always NULL), and the table's own
  // unique constraint doesn't dedupe on NULL, so one task can hold two
  // weblink rows with the same URL.
  type LinkSummaryItem = {
    link_id: number;
    task_id: number;
    task_body: string;
    project_id: number | null;
    project_name: string | null;
    project_parent_name: string | null;
    entity_type: EntityLinkType;
    entity_id: number | null;
    url: string | null;
    title: string;
    status_title: string | null;
    status_color: string | null;
  };

  type Step = {
    id: number;
    body: string;
    ordering: number;
    finished: boolean;
    // Set when this step's body is a linked-entity pseudo-link (see
    // parseStepLink()) pointing at an experiment/resource that has a
    // status -- resolved server-side, see TodolistSteps::readAll().
    status_title: string | null;
    status_color: string | null;
  };

  const t = i18next.t.bind(i18next);
  const notify = new AppNotification();

  // Offset-based pages aren't a stable snapshot: a task created, completed,
  // or reordered between two "Load more" clicks can shift the underlying
  // ordering enough that the same row reappears in a later page. Cheap
  // insurance against a duplicate id ending up in `tasks` twice, applied at
  // every append site rather than trusting the server's page boundaries to
  // never overlap.
  function appendUnique(existing: Task[], incoming: Task[]): Task[] {
    const seenIds = new Set(existing.map(task => task.id));
    return [...existing, ...incoming.filter(task => !seenIds.has(task.id))];
  }

  let tasks: Task[] = [];
  // team-wide open/done totals for the progress bar -- see load() and the
  // doneCount/donePercent/totalCount reactive statements below. open/done
  // are scoped to activeProjectId (see load()); teamOpen/teamDone are
  // always the unscoped team-wide totals, from the same query.
  let teamCounts: { open: number; done: number; teamOpen: number; teamDone: number } | null = null;
  // open and done tasks each page through their own offset -- see load()
  // and loadMoreTasks() -- rather than the list re-fetching from scratch
  // with an ever-larger LIMIT every time more is needed
  const PAGE_SIZE = 100;
  let openOffset = 0;
  let completedOffset = 0;
  let hasMoreOpen = false;
  let hasMoreCompleted = false;
  let loadingMore = false;
  let teamMembers: TeamMember[] = [];
  let projects: Project[] = [];
  let columns: Column[] = [];
  // null = the "Unfiled" bucket (tasks with no project); 'all' = every project combined
  let activeProjectId: number | null | 'all' = 'all';
  let loading = true;
  // 'assigned' shows tasks assigned to me (by myself or someone else);
  // 'created' shows tasks I set up, whether for myself or someone else;
  // 'all' is the union of both -- never a view of everyone else's work
  // 'team' is the backend's own unscoped param -- despite the name, it's
  // not literally "every task in the team" (readAll()'s own visibility
  // check already restricts each task to its project's members, or to
  // its own creator/assignee(s) when it has no project, unconditionally);
  // confusingly, 'all' means "created by me OR assigned to me", which
  // is not what a board default should hide everything else behind
  let scope: 'assigned' | 'created' | 'all' | 'team' = 'team';
  // set while the detail dialog is open for a task that doesn't exist yet
  // (opened via a column's "+" button) -- steps and links can still be
  // added, buffered here since there's no task id to attach them to yet;
  // saveDetail() posts the task first, then each buffered step/link, then
  // closes. Comments stay hidden -- there's nothing to discuss yet.
  let creatingNewTask = false;
  let newTaskColumnId: number | null = null;
  let draftSteps: string[] = [];
  let draftCreatedTaskId: number | null = null;
  let draftLinks: { url: string; label: string }[] = [];
  let draftEntityLinks: { entity_type: EntityLinkType; entity_id: number; title: string }[] = [];
  let linksSummaryOpen = false;
  let linksSummaryItems: LinkSummaryItem[] = [];
  // the "N cards" list that is open (only one at a time)
  let openLinksGroupKey: string | null = null;
  // The same experiment, resource or web address linked from several cards (or a card and its duplicate)
  // is listed once, with every card it is linked from.
  type LinkSummaryGroup = {
    key: string;
    item: LinkSummaryItem;
    cards: Array<Pick<LinkSummaryItem, 'task_id' | 'task_body' | 'project_name' | 'project_parent_name'>>;
  };
  function groupLinkSummary(items: LinkSummaryItem[]): LinkSummaryGroup[] {
    const groups = new Map<string, LinkSummaryGroup>();
    for (const item of items) {
      const key = `${item.entity_type}:${item.entity_id ?? ''}:${item.url ?? ''}`;
      let group = groups.get(key);
      if (!group) {
        group = { key, item, cards: [] };
        groups.set(key, group);
      }
      if (!group.cards.some(card => card.task_id === item.task_id)) {
        group.cards.push({
          task_id: item.task_id,
          task_body: item.task_body,
          project_name: item.project_name,
          project_parent_name: item.project_parent_name,
        });
      }
    }
    return [...groups.values()];
  }
  $: linksSummaryGroups = groupLinkSummary(linksSummaryItems);
  let loadingLinksSummary = false;
  let loadingMoreLinksSummary = false;
  let linksSummaryOffset = 0;
  let linksSummaryHasMore = false;

  let detailTask: Task | null = null;
  let detailEditing = false;
  let detailTitle = '';
  let detailDeadline = '';
  let detailAssignees: TeamMember[] = [];
  let detailPriority: Priority | '' = '';
  let detailProjectId: number | null = null;
  let detailDescription = '';
  let detailNotes = '';
  let savingDetail = false;
  let detailComments: TaskComment[] = [];
  let loadingComments = false;
  let newCommentText = '';
  // users @-mentioned in the comment currently being drafted, and the
  // dropdown of matching team members while typing "@something"
  let commentMentions: TeamMember[] = [];
  let mentionCandidates: TeamMember[] = [];
  let postingComment = false;
  let descriptionEl: HTMLDivElement;

  // Read-only preview shown in a card's own collapsible comments chip --
  // separate from detailComments (the detail popup's own, editable list),
  // lazy-loaded the first time a given card's comments are expanded, so
  // opening a column full of cards doesn't fetch comments no one looked at.
  let cardComments: Record<number, TaskComment[]> = {};
  let loadingCardComments = new Set<number>();

  async function loadCardComments(taskId: number): Promise<void> {
    if (taskId in cardComments || loadingCardComments.has(taskId)) return;
    loadingCardComments = new Set([...loadingCardComments, taskId]);
    try {
      cardComments[taskId] = await ApiC.getJson(`${Model.Todolist}/${taskId}/${Model.Comment}`) as TaskComment[];
    } catch (error) {
      notify.error(error instanceof Error ? error.message : 'Could not load comments.');
    } finally {
      loadingCardComments.delete(taskId);
      loadingCardComments = new Set(loadingCardComments);
    }
  }
  const CARD_STEPS_LIMIT = 5;
  let expandedStepsTaskIds = new Set<number>();

  function toggleStepsExpanded(taskId: number): void {
    const next = new Set(expandedStepsTaskIds);
    if (next.has(taskId)) next.delete(taskId); else next.add(taskId);
    expandedStepsTaskIds = next;
  }

  let notesEl: HTMLDivElement;
  let detailEntityLinks: EntityLink[] = [];
  let loadingEntityLinks = false;
  let weblinkUrl = '';
  let weblinkLabel = '';
  let addingWeblink = false;
  let detailSteps: Step[] = [];
  let loadingSteps = false;
  let newStepText = '';
  let addingStep = false;
  const COLUMN_TASK_LIMIT = 5;
  let expandedColumns: Record<number, boolean> = {};
  // search/priority now narrow the list server-side (see load()); a
  // debounced call there re-fetches rather than this re-filtering an
  // already-loaded array, so results stay correct past whatever page is
  // actually loaded -- same reasoning as Orders' own search box
  let searchQuery = '';
  let priorityFilter: Priority | 'all' = 'all';

  // Archived tasks are excluded from every other fetch (open/completed,
  // counts, calendar -- see Todolist::readAll()'s own archived filter), so
  // this is the only place one can be found again to unarchive it or just
  // look it up. Its own separate fetch, on demand, rather than folded into
  // load() above -- archived tasks are rare compared to open/completed
  // ones, not needed on every board load.
  let archivedModalOpen = false;
  let archivedTasks: Task[] = [];
  let loadingArchived = false;

  $: activeProject = typeof activeProjectId === 'number' ? (projects.find(p => p.id === activeProjectId) ?? null) : null;
  // A parent project's member can already see and manage a subproject's
  // tasks -- Todolist::readAll()/TodolistProjects::readAll() both grant
  // that via a live membership check against the *parent*, not by copying
  // rows into the subproject's own todolist_project_members, so adding or
  // removing someone from the parent already takes effect immediately
  // there. But this dropdown only ever read the subproject's own explicit
  // members, so an inherited parent member had access yet never showed up
  // as assignable within the subproject's board -- unioning with the
  // parent's own members (deduped) here mirrors that same inheritance,
  // still computed live off current membership rather than copied.
  $: activeProjectParent = activeProject?.parent_id !== null && activeProject?.parent_id !== undefined
    ? (projects.find(p => p.id === activeProject.parent_id) ?? null)
    : null;
  $: assignableMembers = activeProject
    ? [
      ...activeProject.members,
      ...(activeProjectParent?.members.filter(m => !activeProject.members.some(am => am.userid === m.userid)) ?? []),
    ]
    : teamMembers;

  // Subprojects (parent_id set) never get their own top-level tab -- only
  // topLevelProjects do. Viewing one is reached through its parent's own
  // dropdown instead (see subprojectsOfActive below), which just switches
  // activeProjectId to the subproject's id like any other project switch.
  $: topLevelProjects = projects.filter(project => project.parent_id === null);
  // flat list for a plain <select> (a task's project picker, "Parent
  // project" when creating one), ordered so each subproject follows
  // directly after its own parent rather than wherever it sorts on its own
  $: projectPickerOptions = topLevelProjects.flatMap(project => [
    project,
    ...projects.filter(candidate => candidate.parent_id === project.id),
  ]);
  // whichever top-level tab should show as active -- itself, if a
  // top-level project (or "all"/unfiled/nothing) is active, or its parent's
  // if a subproject is
  $: effectiveTopLevelId = typeof activeProjectId === 'number'
    ? (activeProject?.parent_id ?? activeProjectId)
    : activeProjectId;
  $: subprojectsOfActive = typeof effectiveTopLevelId === 'number'
    ? projects.filter(project => project.parent_id === effectiveTopLevelId)
    : [];
  // viewing the top-level project "as itself" (rather than one specific
  // subproject picked from the dropdown) always means every one of its
  // subprojects' tasks roll in too -- there's no separate "just the
  // parent's own tasks, nothing from subprojects" view
  $: viewingAllSubprojects = typeof activeProjectId === 'number'
    && activeProjectId === effectiveTopLevelId
    && subprojectsOfActive.length > 0;

  // Plain (non-reactive) re-derivation of viewingAllSubprojects, for
  // taskFilterParams()/loadCounts() to call right after activeProjectId is
  // reassigned (selectProject(), onMount()) -- both run synchronously and
  // call load()/loadCounts() in that same tick, before Svelte flushes the
  // $: statements above on a microtask. Reading the reactive
  // viewingAllSubprojects there would still see its value from *before*
  // this switch, silently dropping include_subprojects=1 on the fetch that
  // actually matters (the one triggered by the switch itself).
  function computeViewingAllSubprojects(id: number | null | 'all'): boolean {
    if (typeof id !== 'number') return false;
    const project = projects.find(p => p.id === id) ?? null;
    const topLevelId = project?.parent_id ?? id;
    return id === topLevelId && projects.some(p => p.parent_id === topLevelId);
  }

  // project/priority/search/scope are all applied server-side now (see
  // load()'s taskFilterParams() and its own scope=${scope}) -- tasks is
  // already exactly the right set, page by page, so there's nothing left
  // to filter here. Scope used to be client-side only, re-filtering
  // whatever team-wide page happened to already be loaded -- correct while
  // everything fit on one page, but with more tasks than that, the
  // current user's own assigned/created tasks could easily fall outside
  // the loaded page entirely while still existing further in, showing as
  // empty or incomplete. Sending scope to the backend doesn't risk hiding
  // anything a project member should see either: that visibility is
  // already enforced unconditionally in readAll()'s WHERE clause,
  // regardless of scope -- scope only ever narrows within what's already
  // visible.
  $: visibleTasks = tasks;
  $: doneColumn = columns.find(c => c.kind === 'done') ?? null;
  $: todoColumn = columns.find(c => c.kind === 'todo') ?? null;

  // `columns` only ever holds ONE project's column set at a time (see
  // loadColumns()) -- but in "All" scope, visibleTasks spans every project,
  // and each project gets its own private copy of column ids the first
  // time its board is opened (TodolistColumns::ensureProjectColumns()).
  // Matching by raw column_id would silently drop any task whose column
  // belongs to a project other than whichever one `columns` happens to be
  // scoped to right now, so match by column "kind" instead in that case --
  // it's the one thing every project's copy of a built-in column shares.
  // A single project's own tab keeps matching by exact id, since multiple
  // custom columns there can share kind 'custom' and must stay distinct.
  function tasksInColumn(column: Column, list: Task[]): Task[] {
    // same reasoning as the "all" case above: viewing a top-level project
    // combined with its subprojects mixes in tasks whose column_id belongs
    // to each subproject's own private copy of the columns, not this one
    return activeProjectId === 'all' || viewingAllSubprojects
      ? list.filter(task => task.column_kind === column.kind)
      : list.filter(task => task.column_id === column.id);
  }

  // team-wide totals from the server (see load()), independent of the
  // list's own LIMIT and of whatever priority/search/project filter is
  // currently applied -- computing this from visibleTasks.length instead
  // would go quietly wrong the moment the team has more tasks than a
  // single page of the list actually loads, exactly the same way the
  // list itself would silently miss tasks past that same page.
  $: totalCount = teamCounts ? teamCounts.open + teamCounts.done : visibleTasks.length;
  $: doneCount = teamCounts ? teamCounts.done : (doneColumn ? tasksInColumn(doneColumn, visibleTasks).length : 0);
  $: donePercent = totalCount === 0 ? 0 : Math.round((doneCount / totalCount) * 100);
  // still doesn't reflect the priority/search/Assigned-Created-All-tab
  // filters (see Todolist::readCounts()) -- labelled so that's not implied
  $: progressScopeLabel = typeof activeProjectId === 'number'
    ? t('project progress')
    : activeProjectId === null
      ? t('unfiled progress')
      : t('team progress');
  // true, self-correcting cursor pagination signal (mirrors Todolist.svelte's
  // own canLoadMore): a page came back short of PAGE_SIZE, so there's
  // nothing more for that cursor, regardless of what the (deliberately
  // unfiltered, see loadCounts()) aggregate counts say
  $: hasMoreTasks = hasMoreOpen || hasMoreCompleted;

  function canManage(task: Task): boolean {
    if (task.userid === core.currentUserid
      || task.assignees.some(a => a.userid === core.currentUserid)
      || core.isAdmin) {
      return true;
    }
    // mirrors Todolist::canWriteOrExplode() server-side: a project member
    // can manage any task in that project, not just their own/assigned ones
    if (task.project_id === null) return false;
    const project = projects.find(p => p.id === task.project_id);
    if (!project) return false;
    return project.userid === core.currentUserid
      || project.members.some(m => m.userid === core.currentUserid);
  }

  function addAssignee(list: TeamMember[], userid: number, pool: TeamMember[]): TeamMember[] {
    if (list.some(m => m.userid === userid)) return list;
    const member = pool.find(m => m.userid === userid);
    return member ? [...list, member] : list;
  }

  function initials(fullname: string): string {
    const parts = fullname.trim().split(/\s+/).filter(Boolean);
    if (parts.length === 0) return '?';
    if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
    return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
  }

  function removeAssignee(list: TeamMember[], userid: number): TeamMember[] {
    return list.filter(m => m.userid !== userid);
  }

  function priorityLabel(priority: Priority): string {
    return {
      low: t('Low'),
      medium: t('Medium'),
      high: t('High'),
    }[priority];
  }

  function projectStatusLabel(status: ProjectStatus): string {
    return {
      planning: t('Planning'),
      active: t('Active'),
      on_hold: t('On hold'),
      done: t('Done'),
    }[status];
  }

  function formatDeadline(deadline: string | null): string {
    if (!deadline) return '';
    return new Date(deadline).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
  }

  type DeadlineUrgency = { label: string; severity: 'overdue' | 'due-soon' };

  // A completed task's deadline is history, not a live countdown -- no
  // indicator once it's done. Calendar-day difference (not a raw ms/24h
  // divide) so "overdue" flips at local midnight, matching what a person
  // means by "yesterday" rather than a fuzzy 24h-multiple boundary.
  function deadlineUrgency(task: Task): DeadlineUrgency | null {
    if (!task.deadline || task.completed_at) return null;
    const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
    const diffDays = Math.round((startOfDay(new Date(task.deadline)).getTime() - startOfDay(new Date()).getTime()) / 86400000);
    if (diffDays < 0) {
      const days = Math.abs(diffDays);
      return { label: days === 1 ? t('1 day overdue') : `${days} ${t('days overdue')}`, severity: 'overdue' };
    }
    if (diffDays === 0) return { label: t('Due today'), severity: 'due-soon' };
    if (diffDays === 1) return { label: t('Due tomorrow'), severity: 'due-soon' };
    if (diffDays <= 3) return { label: `${t('Due in')} ${diffDays} ${t('days')}`, severity: 'due-soon' };
    return null;
  }

  // "today"/"yesterday"/"N days ago" for a recent change, falling back to
  // the plain date once it's old enough that a relative count stops being
  // the more scannable option -- same calendar-day logic as deadlineUrgency.
  function formatRelativeUpdate(timestamp: string): string {
    const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
    const diffDays = Math.round((startOfDay(new Date()).getTime() - startOfDay(new Date(timestamp)).getTime()) / 86400000);
    if (diffDays === 0) return t('today');
    if (diffDays === 1) return t('yesterday');
    if (diffDays > 1 && diffDays <= 6) return `${diffDays} ${t('days ago')}`;
    return formatDeadline(timestamp);
  }

  function formatCommentTime(timestamp: string): string {
    return new Date(timestamp).toLocaleString(undefined, {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  }

  // Strips rich-text HTML down to a short plain-text snippet for the card
  // preview -- the full formatted version still shows in the detail dialog.
  function plainPreview(html: string | null, maxLen = 140): string {
    if (!html) return '';
    const div = document.createElement('div');
    div.innerHTML = html;
    const text = (div.textContent ?? '').replace(/\s+/g, ' ').trim();
    return text.length > maxLen ? `${text.slice(0, maxLen).trimEnd()}…` : text;
  }

  const ENTITY_TYPE_PAGES: Partial<Record<EntityLinkType, string>> = {
    experiments: 'experiments.php',
    items: 'database.php',
    experiments_templates: 'templates.php',
    items_types: 'resources-templates.php',
  };

  // Widened past EntityLink itself (rather than that exact type) so
  // LinkSummaryItem -- the "All links in this project" popup's own row
  // shape, which has no "id" of its own -- can reuse this unchanged too.
  function entityViewUrl(link: Pick<EntityLink, 'entity_type' | 'entity_id' | 'url'>): string {
    if (link.entity_type === 'weblink') return link.url ?? '#';
    return `${ENTITY_TYPE_PAGES[link.entity_type]}?mode=view&id=${link.entity_id}`;
  }

  // A step's own body is always plain text (see its render sites below,
  // {step.body} rather than {@html step.body}) -- an entity added as a
  // step via the Search side panel's "Add as step" button
  // (FavoriteFilters.class.ts's insertPmTaskStep()) stores it as
  // "[label](elabftw-entity:type:id)", a made-up pseudo-scheme carrying
  // the entity's real type/id directly rather than a URL string. An
  // earlier version stored the entity's actual page URL and tried to
  // reverse-match its path back to an entity type here -- that depended
  // on two different files independently resolving the same relative
  // page path to the same absolute one, which didn't hold if the app is
  // served under any path prefix, breaking both the link itself ("An
  // internal error occurred") and the type-from-URL guess (always
  // falling back to the generic "Link" badge). Carrying type/id directly
  // and building the href with entityViewUrl() -- the exact same
  // function a real entity_link already uses below -- removes that
  // mismatch entirely.
  function parseStepLink(body: string): { label: string; url: string; entityType: EntityLinkType } | null {
    const parsed = parseStepEntityLink(body);
    if (!parsed) return null;
    const url = entityViewUrl({ entity_type: parsed.entityType, entity_id: parsed.entityId, url: null });
    return { label: parsed.label, url, entityType: parsed.entityType };
  }

  // Links pasted into the task dialog are stored as weblinks, including
  // links to our own experiments/resources. Group those without rewriting
  // the stored link or treating another server's records as local entities.
  function boardLinkType(link: EntityLink): EntityLinkType {
    if (link.entity_type !== 'weblink' || !link.url) return link.entity_type;
    try {
      const url = new URL(link.url, window.location.href);
      if (url.origin !== window.location.origin || !/^[1-9]\d*$/.test(url.searchParams.get('id') ?? '')) return 'weblink';
      for (const type of ['experiments', 'items'] as const) {
        if (url.pathname === new URL(ENTITY_TYPE_PAGES[type]!, window.location.href).pathname) return type;
      }
    } catch {
      // Leave malformed or unsupported links in the generic link group.
    }
    return 'weblink';
  }

  function entityTypeLabel(type: EntityLinkType): string {
    return {
      experiments: t('Experiment'),
      items: t('Resource'),
      experiments_templates: t('Template'),
      items_types: t('Resource template'),
      weblink: t('Link'),
    }[type];
  }

  // Single source of truth for the icon shown for a linked entity's type --
  // used both for the inline badge below and for taskLinkGroups' own compact
  // chips, so the two can't drift apart. entityTypeLabel() still supplies
  // the title/aria-label for anyone not relying on the icon alone.
  function entityTypeIcon(type: EntityLinkType): string {
    return {
      experiments: 'fa-flask',
      items: 'fa-cubes',
      experiments_templates: 'fa-file',
      items_types: 'fa-file',
      weblink: 'fa-link',
    }[type];
  }

  // Same markup/class as the status pill on an entity's own "Links" tab
  // (see link-view-one.html) -- reused here so a linked experiment/resource
  // shows the identical status badge wherever it's referenced from project
  // management.
  function statusBadgeStyle(color: string | null): string {
    return `--bg: #${color || 'bdbdbd'}`;
  }

  // Non-empty groups of a task's entity_links, one per link type, each
  // still carrying its own links so the card's compact icon+count chip
  // stays individually expandable. A plain function rather than a
  // template {@const} since the latter must be the immediate child of
  // an {#if}/{#each}/etc, not a bare element like the card's outer <div>.
  function taskLinkGroups(task: Task) {
    return [
      { type: 'experiments' as const, label: t('Experiments') },
      { type: 'items' as const, label: t('Resources') },
      { type: 'weblink' as const, label: t('Links') },
      { type: 'experiments_templates' as const, label: t('Templates') },
      { type: 'items_types' as const, label: t('Resource template') },
    ]
      .map(group => ({ ...group, icon: entityTypeIcon(group.type), links: task.entity_links.filter(link => boardLinkType(link) === group.type) }))
      .filter(group => group.links.length > 0);
  }

  async function loadTeamMembers(): Promise<void> {
    try {
      teamMembers = await ApiC.getJson('users?currentTeam=1') as TeamMember[];
    } catch (error) {
      notify.error(error instanceof Error ? error.message : 'Could not load team members.');
    }
  }

  let showArchivedProjects = false;

  async function loadProjects(): Promise<void> {
    try {
      projects = await ApiC.getJson(`${Model.TodolistProjects}?archived=${showArchivedProjects ? '1' : '0'}`) as Project[];
    } catch (error) {
      notify.error(error instanceof Error ? error.message : 'Could not load projects.');
    }
  }

  function toggleShowArchivedProjects(): void {
    showArchivedProjects = !showArchivedProjects;
    void loadProjects();
  }

  // Scoped to activeProjectId so the percentage tracks whichever project
  // tab is selected instead of always showing the whole team's -- see
  // Todolist::readCounts(). Kept separate from load() so switching project
  // tabs (selectProject(), which never re-fetches the task list itself --
  // see its own comment) can still refresh just this, cheaply, instead of
  // leaving stale numbers under a label that now claims to match the newly
  // selected project.
  async function loadCounts(): Promise<void> {
    try {
      const countsParam = typeof activeProjectId === 'number'
        ? `&project_id=${activeProjectId}${computeViewingAllSubprojects(activeProjectId) ? '&include_subprojects=1' : ''}`
        : activeProjectId === null ? '&unfiled=1' : '';
      const counts = await ApiC.getJson(`${Model.Todolist}?scope=team&counts=1${countsParam}`) as Array<{
        open_count: number;
        done_count: number;
        team_open_count: number;
        team_done_count: number;
      }>;
      teamCounts = counts[0]
        ? {
          open: counts[0].open_count,
          done: counts[0].done_count,
          teamOpen: counts[0].team_open_count,
          teamDone: counts[0].team_done_count,
        }
        : null;
    } catch (error) {
      notify.error(error instanceof Error ? error.message : 'Could not load card counts.');
    }
  }

  // project/unfiled + priority + search, shared by load() and
  // loadMoreTasks() -- everything that narrows *which* tasks match, as
  // opposed to which page of them. Scope stays deliberately unsent (see
  // load()'s own comment) -- project/priority/search all just narrow which
  // rows qualify regardless of who can see them, but scope decides which
  // slice of a project's own visible tasks to show, and the "team" fetch
  // has to keep seeing all of them for that slicing to stay correct.
  function taskFilterParams(): string {
    let params = '&include_steps=1';
    // Compact view never renders notes/description/entity_links (see
    // cardDensity below) -- skip fetching them too, rather than paying
    // for the heaviest fields on every task just to throw them away.
    if (cardDensity === 'compact') params += '&include_details=0';
    if (typeof activeProjectId === 'number') {
      params += `&project_id=${activeProjectId}`;
      if (computeViewingAllSubprojects(activeProjectId)) params += '&include_subprojects=1';
    } else if (activeProjectId === null) {
      params += '&unfiled=1';
    }
    if (priorityFilter !== 'all') params += `&priority=${priorityFilter}`;
    const trimmedSearch = searchQuery.trim();
    if (trimmedSearch !== '') params += `&search=${encodeURIComponent(trimmedSearch)}`;
    return params;
  }

  async function load(): Promise<void> {
    loading = true;
    try {
      // readAll() only returns either open or completed tasks per call
      // (the sidebar To-do widget relies on that split), so the board
      // fetches both and merges them to populate the To do/Done columns.
      // scope is sent as-is (Assigned/Created/All/Team) -- readAll()'s
      // project-membership visibility check is unconditional regardless of
      // scope, so narrowing the fetch by scope can't hide a task a member
      // should see; it only narrows which of the tasks already visible to
      // them get returned. project/priority/search also narrow this fetch
      // (taskFilterParams()) -- counts is a separate, cheap aggregate
      // query, deliberately left unfiltered by scope/priority/search/project
      // (see its own comment), so the progress bar still means "whole
      // project", not "whatever's currently filtered into view".
      const filterParams = taskFilterParams();
      const [open, done] = await Promise.all([
        ApiC.getJson(`${Model.Todolist}?scope=${scope}&limit=${PAGE_SIZE}&offset=0${filterParams}`) as Promise<Task[]>,
        ApiC.getJson(`${Model.Todolist}?scope=${scope}&completed=1&limit=${PAGE_SIZE}&offset=0${filterParams}`) as Promise<Task[]>,
        loadCounts(),
      ]);
      tasks = [...open, ...done];
      openOffset = open.length;
      completedOffset = done.length;
      hasMoreOpen = open.length === PAGE_SIZE;
      hasMoreCompleted = done.length === PAGE_SIZE;
    } catch (error) {
      notify.error(error instanceof Error ? error.message : 'Could not load cards.');
    } finally {
      loading = false;
    }
  }

  // Appends only the next page for whichever cursor(s) still have more,
  // rather than the old approach of growing a single LIMIT and re-fetching
  // (and thus re-transferring) everything already loaded on every click.
  async function loadMoreTasks(): Promise<void> {
    loadingMore = true;
    try {
      const filterParams = taskFilterParams();
      const requests: Promise<void>[] = [];
      if (hasMoreOpen) {
        requests.push((async () => {
          const page = await ApiC.getJson(
            `${Model.Todolist}?scope=${scope}&limit=${PAGE_SIZE}&offset=${openOffset}${filterParams}`,
          ) as Task[];
          tasks = appendUnique(tasks, page);
          openOffset += page.length;
          hasMoreOpen = page.length === PAGE_SIZE;
        })());
      }
      if (hasMoreCompleted) {
        requests.push((async () => {
          const page = await ApiC.getJson(
            `${Model.Todolist}?scope=${scope}&completed=1&limit=${PAGE_SIZE}&offset=${completedOffset}${filterParams}`,
          ) as Task[];
          tasks = appendUnique(tasks, page);
          completedOffset += page.length;
          hasMoreCompleted = page.length === PAGE_SIZE;
        })());
      }
      await Promise.all(requests);
    } catch (error) {
      notify.error(error instanceof Error ? error.message : 'Could not load more cards.');
    } finally {
      loadingMore = false;
    }
  }

  let searchDebounceTimeout: ReturnType<typeof setTimeout> | null = null;

  function onSearchInput(): void {
    if (searchDebounceTimeout) clearTimeout(searchDebounceTimeout);
    searchDebounceTimeout = setTimeout(() => void load(), 300);
  }

  function onPriorityFilterChange(): void {
    void load();
  }

  onMount(() => {
    // the choices made in another browser: copied here once, then the page shows them
    void syncUserPrefs().then(changed => {
      if (!changed) return;
      canvasView = readCanvasView();
      cardDensity = loadCardDensity(activeProjectId);
    });
    const searchParams = new URLSearchParams(window.location.search);
    const projectParam = searchParams.get('project');
    let explicitProjectSelection = false;
    if (projectParam === 'all') {
      activeProjectId = 'all';
      explicitProjectSelection = true;
    } else {
      const numericParam = Number(projectParam);
      if (Number.isInteger(numericParam) && numericParam > 0) {
        activeProjectId = numericParam;
        explicitProjectSelection = true;
      }
    }

    // a notification (task assignment, mention in a comment) links here
    // with ?task=<id> -- make sure that task is actually visible (it may
    // belong to a project/scope other than whatever's currently selected)
    // and open its detail dialog once it's loaded
    const taskParam = Number(searchParams.get('task'));
    if (Number.isInteger(taskParam) && taskParam > 0) {
      activeProjectId = 'all';
      scope = 'team';
      explicitProjectSelection = true;
    }

    void loadTeamMembers();
    void loadProjects().then(() => {
      // default to the left-most project tab (same order the tabs render
      // in) rather than "All", unless the URL already asked for something
      // specific -- loadColumns()/load() both need the right
      // activeProjectId before they run, hence waiting on this first
      if (!explicitProjectSelection && projects.length > 0) {
        activeProjectId = projects[0].id;
        // the tab the person had open last time, when it is still there
        try {
          const last = window.localStorage.getItem(userPrefKey('pm-last-project'));
          if (last === 'all') activeProjectId = 'all';
          else if (last !== null && projects.some(project => String(project.id) === last)) activeProjectId = Number(last);
        } catch {
          // the first tab it is
        }
      }
      cardDensity = loadCardDensity(activeProjectId);
      void loadColumns();
      void load().then(async () => {
        if (!Number.isInteger(taskParam) || taskParam <= 0) return;
        let task = tasks.find(t => t.id === taskParam);
        if (!task) {
          // not on the first page of results (readAll() caps at 100) --
          // fetch it directly rather than making the user hunt for it
          try {
            task = await ApiC.getJson(`${Model.Todolist}/${taskParam}`) as Task;
            tasks = [...tasks, task];
          } catch {
            return;
          }
        }
        // now that we know which project the task actually belongs to,
        // land on that project's tab instead of leaving "All" selected --
        // load() above already resolved before this runs, so the counts it
        // fetched are for whatever activeProjectId was at that point, not
        // this one; refresh them to match
        activeProjectId = task.project_id ?? 'all';
        void loadCounts();
        openDetail(task);
      });
    });

    // Lets the Search side panel offer a "Link to card" button on its
    // results (see FavoriteFilters.class.ts) while a task's detail dialog is
    // open, the same way it offers "Link" while editing an experiment.
    const onEntityLinkAdded = (): void => {
      if (detailTask) void loadEntityLinks(detailTask.id);
    };
    window.addEventListener('elabftw:pm-entity-link-added', onEntityLinkAdded);
    // Same mechanism, for the Search side panel's "Add as step" button
    // (see FavoriteFilters.class.ts's insertPmTaskStep()) -- refreshes
    // this task's step list so the newly added one shows up without
    // needing to close and reopen the detail dialog.
    const onStepAdded = (): void => {
      if (detailTask) {
        void loadSteps(detailTask.id);
        void refreshTaskInBoard(detailTask.id);
      }
    };
    window.addEventListener('elabftw:pm-step-added', onStepAdded);
    const onDraftItem = (event: Event): void => {
      if (!creatingNewTask || savingDetail) return;
      const { entityType, entityId, title, body } = (event as CustomEvent<{
        entityType: EntityLinkType; entityId: number; title: string; body?: string;
      }>).detail;
      if (!ENTITY_TYPE_PAGES[entityType] || !Number.isInteger(entityId) || entityId <= 0) return;
      if (!draftEntityLinks.some(link => link.entity_type === entityType && link.entity_id === entityId)) {
        draftEntityLinks = [...draftEntityLinks, { entity_type: entityType, entity_id: entityId, title }];
      }
      if (body) draftSteps = [...draftSteps, body];
    };
    window.addEventListener('elabftw:pm-draft-item', onDraftItem);
    return () => {
      window.removeEventListener('elabftw:pm-draft-item', onDraftItem);
      window.removeEventListener('elabftw:pm-entity-link-added', onEntityLinkAdded);
      window.removeEventListener('elabftw:pm-step-added', onStepAdded);
      window.dispatchEvent(new CustomEvent('elabftw:pm-task-link-target', { detail: null }));
    };
  });

  function selectScope(next: 'assigned' | 'created' | 'all' | 'team'): void {
    scope = next;
    void load();
  }

  function selectProject(id: number | null | 'all'): void {
    activeProjectId = id;
    // the tab opened next time (when the address does not name a project)
    try {
      window.localStorage.setItem(userPrefKey('pm-last-project'), id === null ? 'unfiled' : String(id));
    } catch {
      // not remembered in this browser
    }
    saveUserPref(userPrefKey('pm-last-project'), id === null ? 'unfiled' : String(id));
    cardDensity = loadCardDensity(id);
    // project is now sent to load() itself (see taskFilterParams()) --
    // switching tabs has to re-fetch the list, not just columns/counts,
    // now that the list is actually scoped by it
    void loadColumns();
    void load();
  }

  // Compact/expanded is remembered per project (or the All/Unfiled tab),
  // not one global switch -- a project used for quick scanning shouldn't
  // force the same density on one you actually work the detail of, and
  // vice versa. Per-browser (localStorage), not a synced team setting.
  // which projects have their "Goals / description" open (remembered in this browser, one flag per project)
  const DESCRIPTION_OPEN_KEY = 'pm-description-open';
  function readDescriptionOpen(): Record<string, boolean> {
    try {
      return JSON.parse(localStorage.getItem(DESCRIPTION_OPEN_KEY) || '{}') as Record<string, boolean>;
    } catch {
      return {};
    }
  }
  let descriptionOpen: Record<string, boolean> = readDescriptionOpen();
  function toggleDescription(projectId: number): void {
    descriptionOpen = { ...descriptionOpen, [String(projectId)]: !descriptionOpen[String(projectId)] };
    try {
      localStorage.setItem(DESCRIPTION_OPEN_KEY, JSON.stringify(descriptionOpen));
    } catch {
      // the choice just is not remembered
    }
  }
  let subprojectMenuOpen = false;
  let cardDensity: 'compact' | 'expanded' = 'compact';

  // Board (columns) or canvas (free-form cards and arrows), the card density of each project and the last project tab are remembered per user on the
  // server (userPrefs.ts): this browser's copy is the fast first paint, the server's value wins once it has answered (see onMount).
  function readCanvasView(): boolean {
    try {
      // a choice made before it was kept on the server is in this browser under the plain name
      return (window.localStorage.getItem(userPrefKey('pm-canvas-view')) ?? window.localStorage.getItem('pm-canvas-view')) === '1';
    } catch {
      return false;
    }
  }
  let canvasView = readCanvasView();

  function toggleCanvasView(): void {
    canvasView = !canvasView;
    const key = userPrefKey('pm-canvas-view');
    try {
      window.localStorage.setItem(key, canvasView ? '1' : '0');
    } catch {
      // the choice just is not remembered in this browser
    }
    saveUserPref(key, canvasView ? '1' : '0');
  }

  function cardDensityStorageKey(id: number | null | 'all'): string {
    return userPrefKey(`elabftw-pm-density-${id ?? 'unfiled'}`);
  }

  function loadCardDensity(id: number | null | 'all'): 'compact' | 'expanded' {
    try {
      // compact unless the person chose the expanded cards for this board
      return (localStorage.getItem(cardDensityStorageKey(id)) ?? localStorage.getItem(`elabftw-pm-density-${id ?? 'unfiled'}`)) === 'expanded' ? 'expanded' : 'compact';
    } catch {
      return 'compact';
    }
  }

  function toggleCardDensity(): void {
    cardDensity = cardDensity === 'compact' ? 'expanded' : 'compact';
    try {
      localStorage.setItem(cardDensityStorageKey(activeProjectId), cardDensity);
    } catch {
      // best-effort -- a private/blocked-storage browser just won't remember it across reloads
    }
    saveUserPref(cardDensityStorageKey(activeProjectId), cardDensity);
    // taskFilterParams() (and therefore what notes/description/entity_links
    // actually got fetched) depends on cardDensity -- switching to expanded
    // without this would show blank notes/description until an unrelated
    // reload happened to refetch them; switching to compact without this
    // just leaves the already-fetched detail in memory an extra moment,
    // harmless but worth a fresh fetch anyway for consistency.
    void load();
  }

  function openNewTaskInColumn(columnId: number): void {
    draftCreatedTaskId = null;
    draftEntityLinks = [];
    creatingNewTask = true;
    newTaskColumnId = columnId;
    draftSteps = [];
    draftLinks = [];
    newStepText = '';
    weblinkUrl = '';
    weblinkLabel = '';
    detailTask = {
      id: 0,
      body: '',
      notes: null,
      description: null,
      deadline: null,
      completed_at: null,
      archived_at: null,
      ordering: 0,
      in_progress: false,
      pinned: false,
      priority: null,
      column_id: columnId,
      column_kind: columns.find(c => c.id === columnId)?.kind ?? null,
      creation_time: '',
      userid: core.currentUserid,
      team: 0,
      assigned_userid: null,
      project_id: typeof activeProjectId === 'number' ? activeProjectId : null,
      creator_fullname: '',
      assigned_fullname: null,
      assignees: [],
      project_name: null,
      project_parent_name: null,
      entity_links: [],
    };
    detailEditing = true;
    detailTitle = '';
    detailDeadline = '';
    detailAssignees = [];
    detailPriority = '';
    detailProjectId = detailTask.project_id;
    detailDescription = '';
    detailNotes = '';
    window.dispatchEvent(new CustomEvent('elabftw:pm-task-link-target', { detail: { id: 0, title: t('New card') } }));
  }

  async function loadColumns(): Promise<void> {
    try {
      const params = typeof activeProjectId === 'number' ? { project_id: String(activeProjectId) } : {};
      columns = await ApiC.getJson(Model.TodolistColumns, params) as Column[];
    } catch (error) {
      notify.error(error instanceof Error ? error.message : 'Could not load columns.');
    }
  }

  function sortedColumns(list: Column[]): Column[] {
    return [...list].sort((a, b) => a.ordering - b.ordering);
  }

  // the board itself (and anywhere a task gets assigned a column) only
  // ever shows non-hidden columns -- Manage columns is the one place that
  // still lists every column, hidden ones included, so they can be shown
  // again
  function visibleColumns(list: Column[]): Column[] {
    return sortedColumns(list).filter(column => !column.hidden);
  }

  async function toggleColumnHidden(column: Column): Promise<void> {
    try {
      await ApiC.patch(`${Model.TodolistColumns}/${column.id}`, { hidden: !column.hidden });
      column.hidden = !column.hidden;
      columns = columns;
    } catch (error) {
      notify.error(error instanceof Error ? error.message : 'Could not update this column.');
    }
  }

  function adjacentColumn(column: Column, direction: -1 | 1): Column | null {
    const sorted = sortedColumns(columns);
    const idx = sorted.findIndex(c => c.id === column.id);
    return sorted[idx + direction] ?? null;
  }

  function toggleColumnExpanded(columnId: number): void {
    expandedColumns = { ...expandedColumns, [columnId]: !expandedColumns[columnId] };
  }

  // Single entry point for every column-to-column transition, used by both
  // the move buttons and drag-and-drop below, so a task moved either way
  // always ends up fully consistent (Todolist::patch() keeps completed_at/
  // in_progress in sync with whichever column's "kind" the task lands in).
  async function moveTaskToColumn(task: Task, columnId: number): Promise<void> {
    if (task.column_id === columnId) return;
    try {
      await ApiC.patch(`${Model.Todolist}/${task.id}`, { column_id: columnId });
      await load();
    } catch (error) {
      notify.error(error instanceof Error ? error.message : 'Could not move the card.');
    }
  }

  // Moves this task one slot within the same column. columnTasks is
  // passed in already sorted the same way the board renders it (pinned
  // DESC, ordering ASC, creation DESC -- see Todolist::readAll()), so a
  // pinned task's neighbor is always another pinned one and an unpinned
  // task's neighbor always unpinned -- moving by one array index can
  // never cross that boundary.
  //
  // Renumbers the whole column sequentially (0..n-1) rather than just
  // swapping this task's ordering with its neighbor's: unlike columns
  // (whose default rows get explicit sequential ordering on creation,
  // see 034_todolist_columns.sql) or steps (postAction() sets
  // COALESCE(MAX(ordering)+1, 0) on insert), nothing ever sets a new
  // task's own ordering -- most of a column's tasks can easily still
  // share whatever tied default they were all created with, and swapping
  // two equal values would silently do nothing the first time this is
  // ever used on that column.
  async function moveTask(task: Task, direction: -1 | 1, columnTasks: Task[]): Promise<void> {
    const index = columnTasks.findIndex(t => t.id === task.id);
    const targetIndex = index + direction;
    if (targetIndex < 0 || targetIndex >= columnTasks.length) return;
    const reordered = [...columnTasks];
    const [moved] = reordered.splice(index, 1);
    reordered.splice(targetIndex, 0, moved);
    // Only PATCH the entries whose ordering actually needs to change --
    // once a column's tasks have distinct sequential values (which this
    // same loop establishes the first time it runs there), a single-step
    // move only ever touches the 2 that swapped places, not the whole
    // column. Still renumbers everyone the first time a column is used
    // (its own comment above explains why that's needed then), but a 100-
    // task column doesn't pay for 100 requests on every later move.
    const changed = reordered
      .map((t, i) => ({ id: t.id, ordering: i, unchanged: t.ordering === i }))
      .filter(entry => !entry.unchanged);
    try {
      // notifOnSaved: 0 on every PATCH but the batch's own single success
      // toast after -- otherwise moving one task fires one "Saved" toast
      // per request the move happens to need (2 in steady state, more the
      // first time a column is used), for what reads as one user action.
      await Promise.all(changed.map(entry => ApiC.patch(`${Model.Todolist}/${entry.id}`, { ordering: entry.ordering, notifOnSaved: 0 })));
      notify.success();
      await load();
    } catch (error) {
      notify.error(error instanceof Error ? error.message : 'Could not reorder that card.');
    }
  }

  let selectedTaskIds = new Set<number>();

  function toggleTaskSelect(taskId: number): void {
    const next = new Set(selectedTaskIds);
    if (next.has(taskId)) {
      next.delete(taskId);
    } else {
      next.add(taskId);
    }
    selectedTaskIds = next;
  }

  async function bulkMoveToColumn(columnId: number): Promise<void> {
    const ids = [...selectedTaskIds];
    if (ids.length === 0) return;
    try {
      await Promise.all(ids.map(id => ApiC.patch(`${Model.Todolist}/${id}`, { column_id: columnId, notifOnSaved: 0 })));
      notify.success();
      selectedTaskIds = new Set();
      await load();
    } catch (error) {
      notify.error(error instanceof Error ? error.message : 'Could not move the selected cards.');
    }
  }

  async function togglePin(task: Task): Promise<void> {
    try {
      await ApiC.patch(`${Model.Todolist}/${task.id}`, { pinned: !task.pinned });
      await load();
    } catch (error) {
      notify.error(error instanceof Error ? error.message : 'Could not update the card.');
    }
  }

  let draggedTaskId: number | null = null;
  let draggedColumnId: number | null = null;
  let dragOverColumn: number | null = null;
  // empty columns fold into a narrow strip; the ones the person opened stay open (until the page is reloaded)
  let openEmptyColumns: Record<number, boolean> = {};

  function startTaskDrag(event: DragEvent, id: number): void {
    draggedTaskId = id;
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData('text/plain', String(id));
    }
  }

  function finishTaskDrag(): void {
    draggedTaskId = null;
    dragOverColumn = null;
  }

  function startColumnDrag(event: DragEvent, id: number): void {
    draggedColumnId = id;
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData('text/plain', `column:${id}`);
    }
  }

  function finishColumnDrag(): void {
    draggedColumnId = null;
    dragOverColumn = null;
  }

  function allowColumnDrop(event: DragEvent, columnId: number): void {
    if (draggedTaskId === null && draggedColumnId === null) return;
    event.preventDefault();
    dragOverColumn = columnId;
  }

  // One drop target per column serves both drags: a task dropped there
  // moves into that column; a column header dropped there swaps that
  // column's whole position with the drop target's.
  async function dropOnColumn(event: DragEvent, columnId: number): Promise<void> {
    event.preventDefault();
    if (draggedColumnId !== null) {
      const sourceId = draggedColumnId;
      finishColumnDrag();
      if (sourceId === columnId) return;
      await reorderColumn(sourceId, columnId);
      return;
    }
    const taskId = draggedTaskId;
    finishTaskDrag();
    // dragging a task that's part of a multi-selection moves the whole
    // selection together, not just the one card that was dragged
    if (taskId !== null && selectedTaskIds.size > 1 && selectedTaskIds.has(taskId)) {
      await bulkMoveToColumn(columnId);
      return;
    }
    const task = taskId === null ? undefined : tasks.find(t => t.id === taskId);
    if (task) await moveTaskToColumn(task, columnId);
  }

  async function reorderColumn(sourceId: number, targetId: number): Promise<void> {
    const sorted = sortedColumns(columns);
    const sourceIdx = sorted.findIndex(c => c.id === sourceId);
    const targetIdx = sorted.findIndex(c => c.id === targetId);
    if (sourceIdx === -1 || targetIdx === -1) return;
    const reordered = [...sorted];
    const [moved] = reordered.splice(sourceIdx, 1);
    reordered.splice(targetIdx, 0, moved);
    try {
      const changes = reordered
        .map((column, index) => ({ column, index }))
        .filter(({ column, index }) => column.ordering !== index);
      await Promise.all(
        changes.map(({ column, index }) => ApiC.patch(`${Model.TodolistColumns}/${column.id}`, { ordering: index, notifOnSaved: 0 })),
      );
      if (changes.length > 0) notify.success();
      await loadColumns();
    } catch (error) {
      notify.error(error instanceof Error ? error.message : 'Could not reorder that column.');
    }
  }

  let draggedProjectId: number | null = null;
  let dragOverProjectId: number | null = null;

  function startProjectDrag(event: DragEvent, id: number): void {
    draggedProjectId = id;
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData('text/plain', `project:${id}`);
    }
  }

  function finishProjectDrag(): void {
    draggedProjectId = null;
    dragOverProjectId = null;
  }

  function allowProjectDrop(event: DragEvent, projectId: number): void {
    if (draggedProjectId === null) return;
    event.preventDefault();
    dragOverProjectId = projectId;
  }

  async function dropOnProjectTab(event: DragEvent, projectId: number): Promise<void> {
    event.preventDefault();
    const sourceId = draggedProjectId;
    finishProjectDrag();
    if (sourceId === null || sourceId === projectId) return;
    await reorderProject(sourceId, projectId);
  }

  // Only reorders among topLevelProjects -- the tab bar only lets a
  // top-level project be dragged in the first place, but reordering over
  // the full `projects` list (subprojects mixed in) would reassign every
  // subproject's ordering to its position in that interleaved list too,
  // scrambling the per-parent ordering scope postAction() maintains.
  async function reorderProject(sourceId: number, targetId: number): Promise<void> {
    const sourceIdx = topLevelProjects.findIndex(p => p.id === sourceId);
    const targetIdx = topLevelProjects.findIndex(p => p.id === targetId);
    if (sourceIdx === -1 || targetIdx === -1) return;
    const reordered = [...topLevelProjects];
    const [moved] = reordered.splice(sourceIdx, 1);
    reordered.splice(targetIdx, 0, moved);
    try {
      const changes = reordered
        .map((project, index) => ({ project, index }))
        .filter(({ project, index }) => project.ordering !== index);
      await Promise.all(
        changes.map(({ project, index }) => ApiC.patch(`${Model.TodolistProjects}/${project.id}`, { ordering: index, notifOnSaved: 0 })),
      );
      if (changes.length > 0) notify.success();
      await loadProjects();
    } catch (error) {
      notify.error(error instanceof Error ? error.message : 'Could not reorder that project.');
    }
  }

  let columnDialogOpen = false;
  let newColumnName = '';
  let addingColumn = false;

  function openColumnDialog(): void {
    columnDialogOpen = true;
  }

  function closeColumnDialog(): void {
    columnDialogOpen = false;
    newColumnName = '';
  }

  async function addColumn(): Promise<void> {
    const name = newColumnName.trim();
    if (!name) return;
    addingColumn = true;
    try {
      await ApiC.post(Model.TodolistColumns, {
        name,
        project_id: typeof activeProjectId === 'number' ? activeProjectId : null,
      });
      newColumnName = '';
      await loadColumns();
    } catch (error) {
      notify.error(error instanceof Error ? error.message : 'Could not add that column.');
    } finally {
      addingColumn = false;
    }
  }

  async function renameColumn(column: Column, name: string): Promise<void> {
    const trimmed = name.trim();
    if (!trimmed || trimmed === column.name) return;
    try {
      await ApiC.patch(`${Model.TodolistColumns}/${column.id}`, { name: trimmed });
      await loadColumns();
    } catch (error) {
      notify.error(error instanceof Error ? error.message : 'Could not rename that column.');
    }
  }

  async function deleteColumn(column: Column): Promise<void> {
    if (!confirm(`Delete the "${column.name}" column? Any tasks in it move to whichever column is now first.`)) return;
    try {
      await ApiC.delete(`${Model.TodolistColumns}/${column.id}`);
      await Promise.all([loadColumns(), load()]);
    } catch (error) {
      notify.error(error instanceof Error ? error.message : 'Could not delete that column.');
    }
  }

  async function moveColumn(column: Column, direction: -1 | 1): Promise<void> {
    const swapWith = adjacentColumn(column, direction);
    if (!swapWith) return;
    try {
      await Promise.all([
        ApiC.patch(`${Model.TodolistColumns}/${column.id}`, { ordering: swapWith.ordering, notifOnSaved: 0 }),
        ApiC.patch(`${Model.TodolistColumns}/${swapWith.id}`, { ordering: column.ordering, notifOnSaved: 0 }),
      ]);
      notify.success();
      await loadColumns();
    } catch (error) {
      notify.error(error instanceof Error ? error.message : 'Could not reorder that column.');
    }
  }

  async function deleteTask(task: Task): Promise<void> {
    try {
      await ApiC.delete(`${Model.Todolist}/${task.id}`);
      if (detailTask?.id === task.id) closeDetail();
      await load();
    } catch (error) {
      notify.error(error instanceof Error ? error.message : 'Could not delete the card.');
    }
  }

  // Opens the "Duplicate task" dialog -- lets the destination project/
  // subproject be changed before the copy is actually created, defaulting
  // to the task's own. Confirming is confirmDuplicateTask() below.
  let duplicatingTask: Task | null = null;
  let duplicateTargetProjectId: number | null = null;
  let duplicatingTaskBusy = false;

  function openDuplicateDialog(task: Task): void {
    duplicatingTask = task;
    duplicateTargetProjectId = task.project_id;
  }

  function closeDuplicateDialog(): void {
    if (duplicatingTaskBusy) return;
    duplicatingTask = null;
  }

  // Copies the full task -- title, notes, description, deadline, priority,
  // assignees, and now its steps and linked items too, each needing its
  // own follow-up request against the new task, same shape as the "create
  // new task" draft flow above does for a brand-new task. The task list's
  // own row can have notes/description/entity_links stripped out under the
  // compact density view (see taskFilterParams()), so the source task and
  // its steps/links are all re-fetched fresh here rather than trusting
  // whatever's already in `tasks`. Opens the freshly created copy's own
  // detail popup right away, closing the original's first, so it reads as
  // "here's your duplicate" rather than silently creating something
  // off-screen.
  async function confirmDuplicateTask(): Promise<void> {
    const task = duplicatingTask;
    if (!task || duplicatingTaskBusy) return;
    duplicatingTaskBusy = true;
    try {
      const [fullTask, steps, entityLinks] = await Promise.all([
        ApiC.getJson(`${Model.Todolist}/${task.id}`) as Promise<Task>,
        ApiC.getJson(`${Model.Todolist}/${task.id}/steps`) as Promise<Step[]>,
        ApiC.getJson(`${Model.Todolist}/${task.id}/entity_links`) as Promise<EntityLink[]>,
      ]);
      const newId = await ApiC.post2location(Model.Todolist, {
        content: fullTask.body,
        notes: fullTask.notes,
        description: fullTask.description,
        deadline: fullTask.deadline,
        assignee_userids: fullTask.assignees.map(a => a.userid),
        priority: fullTask.priority,
        project_id: duplicateTargetProjectId,
        column_id: fullTask.column_id,
      });
      // notifOnSaved: 0 on these -- post2location above already fired the
      // one "Saved" toast for creating the task; each step/link is a
      // followup request for that same single duplicate action, not a
      // save of its own.
      for (const step of steps) {
        await ApiC.post(`${Model.Todolist}/${newId}/steps`, { body: step.body, notifOnSaved: 0 });
      }
      for (const link of entityLinks) {
        await ApiC.post(`${Model.Todolist}/${newId}/entity_links`, link.entity_type === 'weblink'
          ? { entity_type: 'weblink', url: link.url, label: link.title, notifOnSaved: 0 }
          : { entity_type: link.entity_type, entity_id: link.entity_id, notifOnSaved: 0 });
      }
      closeDetail();
      duplicatingTask = null;
      await load();
      const created = tasks.find(t => t.id === newId) ?? await ApiC.getJson(`${Model.Todolist}/${newId}`) as Task;
      openDetail(created);
    } catch (error) {
      notify.error(error instanceof Error ? error.message : 'Could not duplicate the card.');
    } finally {
      duplicatingTaskBusy = false;
    }
  }

  // Same field copy as confirmDuplicateTask above (including steps and
  // linked items), but for a whole selection at once, each staying in its
  // own project -- opening a detail popup, let alone a destination-project
  // dialog, per copy wouldn't make sense here, so this just creates them
  // all and reloads, the same shape as the other bulk actions
  // (bulkMoveToColumn) below.
  let copyingTasks = false;
  async function bulkDuplicateTasks(): Promise<void> {
    const selected = tasks.filter(t => selectedTaskIds.has(t.id) && canManage(t));
    if (selected.length === 0 || copyingTasks) return;
    copyingTasks = true;
    try {
      // Bound request pressure; remove successful copies from the selection
      // so a failed remainder can be retried without duplicating successes.
      for (const task of selected) {
        const [fullTask, steps, entityLinks] = await Promise.all([
          ApiC.getJson(`${Model.Todolist}/${task.id}`) as Promise<Task>,
          ApiC.getJson(`${Model.Todolist}/${task.id}/steps`) as Promise<Step[]>,
          ApiC.getJson(`${Model.Todolist}/${task.id}/entity_links`) as Promise<EntityLink[]>,
        ]);
        const newId = draftCreatedTaskId ?? await ApiC.post2location(Model.Todolist, {
          content: fullTask.body,
          notes: fullTask.notes,
          description: fullTask.description,
          deadline: fullTask.deadline,
          assignee_userids: fullTask.assignees.map(a => a.userid),
          priority: fullTask.priority,
          project_id: fullTask.project_id,
          column_id: fullTask.column_id,
        });
        for (const step of steps) {
          await ApiC.post(`${Model.Todolist}/${newId}/steps`, { body: step.body, notifOnSaved: 0 });
        }
        for (const link of entityLinks) {
          await ApiC.post(`${Model.Todolist}/${newId}/entity_links`, link.entity_type === 'weblink'
            ? { entity_type: 'weblink', url: link.url, label: link.title, notifOnSaved: 0 }
            : { entity_type: link.entity_type, entity_id: link.entity_id, notifOnSaved: 0 });
        }
        selectedTaskIds = new Set([...selectedTaskIds].filter(id => id !== task.id));
      }
      notify.success();
      selectedTaskIds = new Set();
    } catch (error) {
      notify.error(error instanceof Error ? error.message : 'Could not duplicate the selected cards.');
    } finally {
      copyingTasks = false;
      await load();
    }
  }

  let archivingTasks = false;
  async function bulkArchiveTasks(): Promise<void> {
    const selected = tasks.filter(t => selectedTaskIds.has(t.id) && canManage(t));
    if (selected.length === 0 || archivingTasks) return;
    archivingTasks = true;
    try {
      for (const task of selected) {
        await ApiC.patch(`${Model.Todolist}/${task.id}`, { archived: true });
        if (detailTask?.id === task.id) closeDetail();
        selectedTaskIds = new Set([...selectedTaskIds].filter(id => id !== task.id));
      }
      notify.success();
      selectedTaskIds = new Set();
    } catch (error) {
      notify.error(error instanceof Error ? error.message : 'Could not archive the selected cards.');
    } finally {
      archivingTasks = false;
      await load();
    }
  }

  let deletingTasks = false;
  async function bulkDeleteTasks(): Promise<void> {
    const selected = tasks.filter(t => selectedTaskIds.has(t.id) && canManage(t));
    if (selected.length === 0 || deletingTasks) return;
    if (!window.confirm(`${t('Delete')} ${selected.length} ${t('cards')}? ${t('This cannot be undone.')}`)) return;
    deletingTasks = true;
    try {
      for (const task of selected) {
        await ApiC.delete(`${Model.Todolist}/${task.id}`);
        if (detailTask?.id === task.id) closeDetail();
        selectedTaskIds = new Set([...selectedTaskIds].filter(id => id !== task.id));
      }
      notify.success();
      selectedTaskIds = new Set();
    } catch (error) {
      notify.error(error instanceof Error ? error.message : 'Could not delete the selected cards.');
    } finally {
      deletingTasks = false;
      await load();
    }
  }

  // Archiving keeps the task around (unlike deleteTask above) but takes it
  // off the active board/counts entirely -- see Todolist::readAll()'s own
  // archived filter. Closes the detail popup on archive since the task no
  // longer belongs in the (unarchived) board this popup was opened from.
  async function archiveTask(task: Task): Promise<void> {
    try {
      await ApiC.patch(`${Model.Todolist}/${task.id}`, { archived: true });
      if (detailTask?.id === task.id) closeDetail();
      await load();
    } catch (error) {
      notify.error(error instanceof Error ? error.message : 'Could not archive the card.');
    }
  }

  async function unarchiveTask(task: Task): Promise<void> {
    try {
      await ApiC.patch(`${Model.Todolist}/${task.id}`, { archived: false });
      archivedTasks = archivedTasks.filter(t => t.id !== task.id);
      if (detailTask?.id === task.id) closeDetail();
      await load();
    } catch (error) {
      notify.error(error instanceof Error ? error.message : 'Could not unarchive the card.');
    }
  }

  async function openArchivedModal(): Promise<void> {
    archivedModalOpen = true;
    loadingArchived = true;
    try {
      archivedTasks = await ApiC.getJson(`${Model.Todolist}?scope=team&archived=1&limit=100`) as Task[];
    } catch (error) {
      notify.error(error instanceof Error ? error.message : 'Could not load archived cards.');
    } finally {
      loadingArchived = false;
    }
  }

  function closeArchivedModal(): void {
    archivedModalOpen = false;
    archivedTasks = [];
  }

  // Naively slicing the stored UTC string's first 10 characters used to
  // shift the date shown here by a day for any requester not in UTC+0:
  // getDeadline() (server-side) interprets a plain "YYYY-MM-DD" as
  // *local* midnight before converting to UTC for storage, so e.g. a
  // Zurich (UTC+2) user picking 2026-09-20 gets it stored as
  // 2026-09-19T22:00:00Z -- slicing that string gives back 09-19, one day
  // earlier than what was actually picked. Since that (wrong) value is
  // bound straight into the edit form and always resubmitted on save, every
  // edit silently shifted the deadline back a day, even ones that never
  // touched it. Parsing into a Date and reading its *local* getters instead
  // reverses the server's local-midnight interpretation correctly -- same
  // approach as OrdersBoard.svelte's own toLocalInputValue().
  function toDateInputValue(deadline: string | null): string {
    if (!deadline) return '';
    const date = new Date(deadline);
    const pad = (n: number): string => String(n).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  }

  type LinksSummaryPage = { items: LinkSummaryItem[]; has_next_page: boolean };

  // Which project this popup is currently scoped to, captured once when it
  // opens (rather than re-read from activeProjectId on every "Load more")
  // so paging in stays consistent even if the user switches tabs behind it.
  let linksSummaryProjectId: number | null = null;
  let linksSummaryIncludeSubprojects = false;

  // Fetches every linked entity across every task in the active project --
  // the whole subtree (parent + every subproject) when viewing a top-level
  // project "as itself", same as the board's own task list does, but just
  // that one subproject's own links when a specific subproject tab is
  // active (computeViewingAllSubprojects() mirrors taskFilterParams()'s own
  // rule for exactly this reason). Not the paginated task list already in
  // `tasks`: that's capped at PAGE_SIZE and, on the "All" tab, isn't even
  // scoped to one project to begin with. Paginated itself (PAGE_SIZE per
  // page, "Load more" below) rather than fetched all at once -- a project
  // with a large number of links would otherwise mean one unbounded query
  // and an unbounded DOM list every time this popup opens.
  async function openLinksSummary(): Promise<void> {
    if (typeof activeProjectId !== 'number') return;
    linksSummaryProjectId = activeProjectId;
    linksSummaryIncludeSubprojects = computeViewingAllSubprojects(activeProjectId);
    linksSummaryOpen = true;
    openLinksGroupKey = null;
    linksSummaryItems = [];
    linksSummaryOffset = 0;
    linksSummaryHasMore = false;
    loadingLinksSummary = true;
    try {
      const subprojectsParam = linksSummaryIncludeSubprojects ? '&include_subprojects=1' : '';
      const [page] = await ApiC.getJson(
        `${Model.Todolist}?project_id=${linksSummaryProjectId}${subprojectsParam}&links_summary=1&limit=${PAGE_SIZE}&offset=0`,
      ) as LinksSummaryPage[];
      linksSummaryItems = page.items;
      linksSummaryOffset = page.items.length;
      linksSummaryHasMore = page.has_next_page;
    } catch (error) {
      notify.error(error instanceof Error ? error.message : 'Could not load links for this project.');
    } finally {
      loadingLinksSummary = false;
    }
  }

  async function loadMoreLinksSummary(): Promise<void> {
    if (linksSummaryProjectId === null) return;
    loadingMoreLinksSummary = true;
    try {
      const subprojectsParam = linksSummaryIncludeSubprojects ? '&include_subprojects=1' : '';
      const [page] = await ApiC.getJson(
        `${Model.Todolist}?project_id=${linksSummaryProjectId}${subprojectsParam}&links_summary=1&limit=${PAGE_SIZE}&offset=${linksSummaryOffset}`,
      ) as LinksSummaryPage[];
      linksSummaryItems = [...linksSummaryItems, ...page.items];
      linksSummaryOffset += page.items.length;
      linksSummaryHasMore = page.has_next_page;
    } catch (error) {
      notify.error(error instanceof Error ? error.message : 'Could not load more links.');
    } finally {
      loadingMoreLinksSummary = false;
    }
  }

  function closeLinksSummary(): void {
    linksSummaryOpen = false;
    linksSummaryItems = [];
    linksSummaryOffset = 0;
    linksSummaryHasMore = false;
    linksSummaryProjectId = null;
  }

  // Opens a task referenced from the links summary popup, fetching it
  // directly if it's not among the board's own currently-loaded (and
  // possibly differently-filtered/paginated) task list -- same fallback
  // onMount() already uses for a notification's own ?task= link.
  async function openTaskFromSummary(taskId: number): Promise<void> {
    closeLinksSummary();
    let task = tasks.find(t => t.id === taskId);
    if (!task) {
      try {
        task = await ApiC.getJson(`${Model.Todolist}/${taskId}`) as Task;
      } catch (error) {
        notify.error(error instanceof Error ? error.message : 'Could not open this card.');
        return;
      }
    }
    openDetail(task);
  }

  function openDetail(task: Task, editing = false): void {
    detailTask = task;
    detailEditing = editing;
    detailTitle = task.body;
    detailDeadline = toDateInputValue(task.deadline);
    detailAssignees = [...task.assignees];
    detailPriority = task.priority ?? '';
    detailProjectId = task.project_id;
    detailDescription = task.description ?? '';
    detailNotes = task.notes ?? '';
    newCommentText = '';
    weblinkUrl = '';
    weblinkLabel = '';
    // not the previous task's items while this one's load
    detailEntityLinks = [];
    detailSteps = [];
    void loadComments(task.id);
    void loadEntityLinks(task.id);
    void loadSteps(task.id);
    window.dispatchEvent(new CustomEvent('elabftw:pm-task-link-target', { detail: { id: task.id, title: task.body } }));
  }

  // Tells the Search side panel which items the open (or new, id 0) card has, to mark them there
  $: panelTaskId = creatingNewTask ? 0 : detailTask?.id ?? null;
  $: publishPmTaskItems(
    panelTaskId,
    creatingNewTask ? draftEntityLinks : detailEntityLinks,
    creatingNewTask ? draftSteps : detailSteps.map(step => step.body),
  );

  function closeDetail(): void {
    detailTask = null;
    detailEditing = false;
    creatingNewTask = false;
    newTaskColumnId = null;
    draftSteps = [];
    draftLinks = [];
    detailComments = [];
    detailEntityLinks = [];
    detailSteps = [];
    newStepText = '';
    window.dispatchEvent(new CustomEvent('elabftw:pm-task-link-target', { detail: null }));
  }

  function startEdit(): void {
    detailEditing = true;
  }

  function cancelEdit(): void {
    if (!detailTask) return;
    if (creatingNewTask) {
      closeDetail();
      return;
    }
    detailTitle = detailTask.body;
    detailDeadline = toDateInputValue(detailTask.deadline);
    detailAssignees = [...detailTask.assignees];
    detailPriority = detailTask.priority ?? '';
    detailProjectId = detailTask.project_id;
    detailDescription = detailTask.description ?? '';
    detailNotes = detailTask.notes ?? '';
    detailEditing = false;
  }

  async function saveDetail(): Promise<void> {
    if (!detailTask) return;
    const title = detailTitle.trim();
    if (!title) {
      notify.error('Enter a card title.');
      return;
    }
    savingDetail = true;
    try {
      if (creatingNewTask) {
        const newId = await ApiC.post2location(Model.Todolist, {
          content: title,
          deadline: detailDeadline || null,
          assignee_userids: detailAssignees.map(a => a.userid),
          priority: detailPriority || null,
          project_id: detailProjectId,
          column_id: newTaskColumnId,
        });
        draftCreatedTaskId = newId;
        // notifOnSaved: 0 on these -- the post2location above already
        // fired the one "Saved" toast for creating the task; each step/
        // link is a followup request for that same single save action,
        // not a save of its own.
        while (draftSteps.length) {
          const body = draftSteps[0];
          await ApiC.post(`${Model.Todolist}/${newId}/steps`, { body, notifOnSaved: 0 });
          draftSteps = draftSteps.slice(1);
        }
        while (draftLinks.length) {
          const link = draftLinks[0];
          await ApiC.post(`${Model.Todolist}/${newId}/entity_links`, {
            entity_type: 'weblink',
            url: link.url,
            label: link.label,
            notifOnSaved: 0,
          });
          draftLinks = draftLinks.slice(1);
        }
        for (const link of draftEntityLinks) {
          await ApiC.post(`${Model.Todolist}/${newId}/entity_links`, {
            entity_type: link.entity_type, entity_id: link.entity_id, notifOnSaved: 0,
          });
        }
        closeDetail();
        await load();
        return;
      }
      await ApiC.patch(`${Model.Todolist}/${detailTask.id}`, {
        content: title,
        deadline: detailDeadline || null,
        assignee_userids: detailAssignees.map(a => a.userid),
        priority: detailPriority || null,
        project_id: detailProjectId,
        description: descriptionEl?.innerHTML ?? detailDescription,
        notes: notesEl?.innerHTML ?? detailNotes,
      });
      const updated = await ApiC.getJson(`${Model.Todolist}/${detailTask.id}`) as Task;
      detailTask = updated;
      detailDescription = updated.description ?? '';
      detailNotes = updated.notes ?? '';
      detailEditing = false;
      await load();
    } catch (error) {
      notify.error(error instanceof Error ? error.message : 'Could not save the card.');
    } finally {
      savingDetail = false;
    }
  }

  async function loadEntityLinks(taskId: number): Promise<void> {
    loadingEntityLinks = true;
    try {
      const links = await ApiC.getJson(`${Model.Todolist}/${taskId}/entity_links`) as EntityLink[];
      const visibleLinks = links.filter(link => link.title !== null);
      tasks = tasks.map(task => task.id === taskId ? { ...task, entity_links: visibleLinks } : task);
      if (detailTask?.id === taskId) {
        detailEntityLinks = visibleLinks;
        detailTask = { ...detailTask, entity_links: visibleLinks };
      }
    } catch (error) {
      notify.error(error instanceof Error ? error.message : 'Could not load linked items.');
    } finally {
      loadingEntityLinks = false;
    }
  }

  function normalizeWeblinkUrl(input: string): string | null {
    let candidate = input.trim();
    if (!candidate) return null;
    // A bare "\\server\share" (Windows UNC path notation) is a common way
    // people write a network share -- accept it as shorthand for smb://.
    if (/^\\\\/.test(candidate)) candidate = `smb://${candidate.slice(2).replace(/\\/g, '/')}`;
    if (!/^[a-z][a-z\d+.-]*:/i.test(candidate)) candidate = `https://${candidate}`;
    try {
      const url = new URL(candidate);
      return ['http:', 'https:', 'smb:'].includes(url.protocol) ? url.toString() : null;
    } catch {
      return null;
    }
  }

  // Same host/share/path convention as file-folder-references.ts and
  // links.html's Data section, so a network share renders exactly the same
  // way here: a real smb:// link for Mac, and a copy-to-clipboard \\UNC\path
  // button for Windows (data-action="copy-unc-path" is a global handler
  // already wired in common.ts, so it works here with no extra JS).
  function smbCore(url: string): string | null {
    return url.startsWith('smb://') ? url.slice('smb://'.length) : null;
  }

  function uncPath(core: string): string {
    return `\\\\${core.replace(/\//g, '\\')}`;
  }

  function removeDraftLink(index: number): void {
    draftLinks = draftLinks.filter((_, i) => i !== index);
  }

  async function addWeblink(): Promise<void> {
    if (!detailTask) return;
    const url = normalizeWeblinkUrl(weblinkUrl);
    if (!url) {
      notify.error('Enter a valid web address.');
      return;
    }
    const explicitLabel = weblinkLabel.trim();
    if (creatingNewTask) {
      const draftEntry = { url, label: explicitLabel || url };
      draftLinks = [...draftLinks, draftEntry];
      weblinkUrl = '';
      weblinkLabel = '';
      // No explicit label -- draftEntry is already visible with the bare
      // url as a placeholder; fetch the real title in the background and
      // patch this same entry in place once it resolves.
      if (!explicitLabel) {
        void fetchLinkPreviewLabel(url).then(label => {
          draftLinks = draftLinks.map(entry => (entry === draftEntry ? { ...entry, label } : entry));
        });
      }
      return;
    }
    const taskId = detailTask.id;
    addingWeblink = true;
    try {
      const linkId = await ApiC.post2location(`${Model.Todolist}/${taskId}/entity_links`, {
        entity_type: 'weblink',
        url,
        label: explicitLabel || url,
      });
      weblinkUrl = '';
      weblinkLabel = '';
      await loadEntityLinks(taskId);
      void refreshTaskInBoard(taskId);
      if (!explicitLabel) void upgradeWeblinkLabel(taskId, linkId, url);
    } catch (error) {
      notify.error(error instanceof Error ? error.message : 'Could not add that link.');
    } finally {
      addingWeblink = false;
    }
  }

  async function upgradeWeblinkLabel(taskId: number, linkId: number, url: string): Promise<void> {
    try {
      const label = await fetchLinkPreviewLabel(url);
      await ApiC.patch(`${Model.Todolist}/${taskId}/entity_links/${linkId}`, { url, label });
      if (detailTask?.id === taskId) await loadEntityLinks(taskId);
      void refreshTaskInBoard(taskId);
    } catch {
      // Best effort -- the link keeps its bare-url fallback label.
    }
  }

  let editingWeblinkId: number | null = null;
  let editWeblinkUrl = '';
  let editWeblinkLabel = '';

  function startEditWeblink(link: EntityLink): void {
    editingWeblinkId = link.id;
    editWeblinkUrl = link.url ?? '';
    editWeblinkLabel = link.title ?? '';
  }

  function cancelEditWeblink(): void {
    editingWeblinkId = null;
  }

  async function saveEditWeblink(link: EntityLink): Promise<void> {
    if (!detailTask) return;
    const url = editWeblinkUrl.trim();
    if (!url) return;
    try {
      await ApiC.patch(`${Model.Todolist}/${detailTask.id}/entity_links/${link.id}`, {
        url,
        label: editWeblinkLabel.trim(),
      });
      editingWeblinkId = null;
      await loadEntityLinks(detailTask.id);
      void refreshTaskInBoard(detailTask.id);
    } catch (error) {
      notify.error(error instanceof Error ? error.message : 'Could not save that link.');
    }
  }

  async function removeEntityLink(link: EntityLink): Promise<void> {
    if (!detailTask) return;
    try {
      await ApiC.delete(`${Model.Todolist}/${detailTask.id}/entity_links/${link.id}`);
      await loadEntityLinks(detailTask.id);
      void refreshTaskInBoard(detailTask.id);
    } catch (error) {
      notify.error(error instanceof Error ? error.message : 'Could not remove that link.');
    }
  }

  async function loadSteps(taskId: number): Promise<void> {
    loadingSteps = true;
    try {
      detailSteps = await ApiC.getJson(`${Model.Todolist}/${taskId}/steps`) as Step[];
      tasks = tasks.map(task => task.id === taskId ? { ...task, steps: detailSteps } : task);
    } catch (error) {
      notify.error(error instanceof Error ? error.message : 'Could not load steps.');
    } finally {
      loadingSteps = false;
    }
  }

  function removeDraftStep(index: number): void {
    draftSteps = draftSteps.filter((_, i) => i !== index);
  }

  async function addStep(): Promise<void> {
    if (!detailTask) return;
    const body = newStepText.trim();
    if (!body) return;
    if (creatingNewTask) {
      draftSteps = [...draftSteps, body];
      newStepText = '';
      return;
    }
    addingStep = true;
    try {
      await ApiC.post(`${Model.Todolist}/${detailTask.id}/steps`, { body });
      newStepText = '';
      await loadSteps(detailTask.id);
      void refreshTaskInBoard(detailTask.id);
    } catch (error) {
      notify.error(error instanceof Error ? error.message : 'Could not add that step.');
    } finally {
      addingStep = false;
    }
  }

  async function toggleStep(step: Step): Promise<void> {
    if (!detailTask) return;
    try {
      await ApiC.patch(`${Model.Todolist}/${detailTask.id}/steps/${step.id}`, { finished: !step.finished });
      await loadSteps(detailTask.id);
      void refreshTaskInBoard(detailTask.id);
    } catch (error) {
      notify.error(error instanceof Error ? error.message : 'Could not update that step.');
    }
  }

  let savingBoardSteps = new Set<number>();
  async function toggleBoardStep(task: Task, step: Step): Promise<void> {
    if (!canManage(task) || savingBoardSteps.has(step.id)) return;
    savingBoardSteps = new Set([...savingBoardSteps, step.id]);
    const finished = !step.finished;
    try {
      await ApiC.patch(`${Model.Todolist}/${task.id}/steps/${step.id}`, { finished });
      tasks = tasks.map(item => item.id === task.id
        ? { ...item, steps: item.steps?.map(value => value.id === step.id ? { ...value, finished } : value) }
        : item);
      if (detailTask?.id === task.id) await loadSteps(task.id);
      void refreshTaskInBoard(task.id);
    } catch (error) {
      notify.error(error instanceof Error ? error.message : 'Could not update that step.');
    } finally {
      savingBoardSteps = new Set([...savingBoardSteps].filter(id => id !== step.id));
    }
  }

  async function removeStep(step: Step): Promise<void> {
    if (!detailTask) return;
    try {
      await ApiC.delete(`${Model.Todolist}/${detailTask.id}/steps/${step.id}`);
      await loadSteps(detailTask.id);
      void refreshTaskInBoard(detailTask.id);
    } catch (error) {
      notify.error(error instanceof Error ? error.message : 'Could not remove that step.');
    }
  }

  // Swaps this step's ordering with its immediate neighbor's -- same
  // adjacent-swap approach as moveColumn() above, simpler and less error-
  // prone than a full drag-and-drop reorder for what's normally a short
  // list. detailSteps is already sorted by ordering (TodolistSteps::
  // readAll()'s own ORDER BY), so direction -1/1 is just the previous/
  // next array index.
  async function moveStep(step: Step, direction: -1 | 1): Promise<void> {
    if (!detailTask) return;
    const index = detailSteps.findIndex(s => s.id === step.id);
    const swapWith = detailSteps[index + direction];
    if (!swapWith) return;
    try {
      await Promise.all([
        ApiC.patch(`${Model.Todolist}/${detailTask.id}/steps/${step.id}`, { ordering: swapWith.ordering, notifOnSaved: 0 }),
        ApiC.patch(`${Model.Todolist}/${detailTask.id}/steps/${swapWith.id}`, { ordering: step.ordering, notifOnSaved: 0 }),
      ]);
      notify.success();
      await loadSteps(detailTask.id);
    } catch (error) {
      notify.error(error instanceof Error ? error.message : 'Could not reorder that step.');
    }
  }

  let editingStepId: number | null = null;
  let editStepDraft = '';

  function startEditStep(step: Step): void {
    editingStepId = step.id;
    editStepDraft = step.body;
  }

  function cancelEditStep(): void {
    editingStepId = null;
  }

  async function saveEditStep(step: Step): Promise<void> {
    if (!detailTask) return;
    const body = editStepDraft.trim();
    if (!body) return;
    try {
      await ApiC.patch(`${Model.Todolist}/${detailTask.id}/steps/${step.id}`, { body });
      editingStepId = null;
      await loadSteps(detailTask.id);
      void refreshTaskInBoard(detailTask.id);
    } catch (error) {
      notify.error(error instanceof Error ? error.message : 'Could not save that step.');
    }
  }

  // Detail-popup mutations (comments, steps, links) each update their own
  // local state (detailComments/detailSteps/detailEntityLinks) so the
  // popup itself feels instant, but that never touched the card sitting
  // behind it -- its comment_count, updated_at/updated_by_fullname,
  // steps and entity_links all stayed exactly as they were when the
  // popup opened. Re-fetching this one task and swapping it into `tasks`
  // (rather than a full load(), which would re-fetch the whole board) is
  // what saveDetail()'s own load() already does more heavily for the
  // title/notes/etc. fields; this covers everything else.
  async function refreshTaskInBoard(taskId: number): Promise<void> {
    try {
      const fresh = await ApiC.getJson(`${Model.Todolist}/${taskId}`) as Task;
      // readOne() (unlike the board's own bulk list fetch) never sets
      // steps at all -- carry over whatever's already in `tasks`
      // (loadSteps()/toggleBoardStep() are the ones that keep it current)
      // instead of wiping every existing step out from under it.
      tasks = tasks.map(t => t.id === taskId ? { ...fresh, steps: t.steps } : t);
    } catch {
      // best-effort -- the card just stays stale until the next full load()
    }
  }

  async function loadComments(taskId: number): Promise<void> {
    loadingComments = true;
    try {
      detailComments = await ApiC.getJson(`${Model.Todolist}/${taskId}/${Model.Comment}`) as TaskComment[];
    } catch (error) {
      notify.error(error instanceof Error ? error.message : 'Could not load comments.');
    } finally {
      loadingComments = false;
    }
  }

  async function postComment(): Promise<void> {
    const body = newCommentText.trim();
    if (!body || !detailTask) return;
    postingComment = true;
    try {
      const mentionedUserids = commentMentions
        .filter(m => body.includes(`@${m.fullname}`))
        .map(m => m.userid);
      const htmlBody = wrapMentionsAsHtml(body, teamMembers);
      await ApiC.post(`${Model.Todolist}/${detailTask.id}/${Model.Comment}`, { body: htmlBody, mentioned_userids: mentionedUserids });
      newCommentText = '';
      commentMentions = [];
      await loadComments(detailTask.id);
      void refreshTaskInBoard(detailTask.id);
    } catch (error) {
      notify.error(error instanceof Error ? error.message : 'Could not post the comment.');
    } finally {
      postingComment = false;
    }
  }

  // a task tied to a project can only be usefully mentioned-at by that
  // project's own members (plus its creator, who isn't always in the
  // explicit member list) -- narrows the dropdown and matches who can
  // actually see the task per Todolist's own visibility rules
  function mentionPoolForTask(task: Task | null): TeamMember[] {
    if (!task || task.project_id === null) return teamMembers;
    const project = projects.find(p => p.id === task.project_id);
    if (!project) return teamMembers;
    const pool = [...project.members];
    for (const userid of [project.userid, core.currentUserid]) {
      if (!pool.some(m => m.userid === userid)) {
        const member = teamMembers.find(m => m.userid === userid);
        if (member) pool.push(member);
      }
    }
    return pool;
  }

  function onCommentInput(): void {
    const query = extractMentionQuery(newCommentText);
    if (query === null) {
      mentionCandidates = [];
      return;
    }
    const lower = query.toLowerCase();
    mentionCandidates = mentionPoolForTask(detailTask).filter(m => m.fullname.toLowerCase().includes(lower)).slice(0, 5);
  }

  function pickMention(member: TeamMember): void {
    const query = extractMentionQuery(newCommentText) ?? '';
    newCommentText = applyMention(newCommentText, query, member.fullname);
    if (!commentMentions.some(m => m.userid === member.userid)) {
      commentMentions = [...commentMentions, member];
    }
    mentionCandidates = [];
  }

  async function deleteComment(comment: TaskComment): Promise<void> {
    if (!detailTask) return;
    try {
      await ApiC.delete(`${Model.Todolist}/${detailTask.id}/${Model.Comment}/${comment.id}`);
      await loadComments(detailTask.id);
      void refreshTaskInBoard(detailTask.id);
    } catch (error) {
      notify.error(error instanceof Error ? error.message : 'Could not delete the comment.');
    }
  }

  let editingCommentId: number | null = null;
  let editCommentDraft = '';

  function startEditComment(comment: TaskComment): void {
    editingCommentId = comment.id;
    editCommentDraft = stripMentionHtml(comment.body);
  }

  function cancelEditComment(): void {
    editingCommentId = null;
  }

  async function saveEditComment(comment: TaskComment): Promise<void> {
    if (!detailTask) return;
    const text = editCommentDraft.trim();
    if (!text) return;
    try {
      const body = wrapMentionsAsHtml(text, teamMembers);
      await ApiC.patch(`${Model.Todolist}/${detailTask.id}/${Model.Comment}/${comment.id}`, { body });
      editingCommentId = null;
      await loadComments(detailTask.id);
      void refreshTaskInBoard(detailTask.id);
    } catch (error) {
      notify.error(error instanceof Error ? error.message : 'Could not save this comment.');
    }
  }

  // A lightweight rich-text toolbar (contenteditable + execCommand) rather
  // than wiring the full TinyMCE editor into a Svelte-managed dialog -- gives
  // headings/bullets/bold without the added integration risk.
  function exec(el: HTMLElement | undefined, cmd: string, value?: string): void {
    if (!el) return;
    el.focus();
    document.execCommand(cmd, false, value ?? '');
    // execCommand('removeFormat') only strips inline styling (bold,
    // italic, ...) -- it leaves block-level formatting (headings,
    // blockquotes) untouched, so a heading stays a heading. Follow it
    // with formatBlock to a plain paragraph to actually reset the block.
    if (cmd === 'removeFormat') {
      document.execCommand('formatBlock', false, '<p>');
    }
  }

  function insertLink(el: HTMLElement | undefined): void {
    if (!el) return;
    const input = window.prompt(t('Enter a URL'));
    const url = input?.trim();
    if (!url) return;
    el.focus();
    const selection = window.getSelection();
    if (selection && !selection.isCollapsed && selection.toString().trim() !== '') {
      document.execCommand('createLink', false, url);
      return;
    }
    const link = document.createElement('a');
    link.href = url;
    link.target = '_blank';
    link.rel = 'noreferrer noopener';
    link.textContent = url;
    document.execCommand('insertHTML', false, link.outerHTML);
  }

  // project dialog: null = creating a new project; a project = editing it
  let projectDialogOpen = false;
  let editingProject: Project | null = null;
  let dialogName = '';
  let dialogDescription = '';
  let dialogDescriptionEl: HTMLDivElement;
  let dialogTargetEndDate = '';
  let dialogStatus: ProjectStatus = 'planning';
  let dialogMembers: TeamMember[] = [];
  let dialogParentId: number | null = null;
  let savingProject = false;

  // initialParentId only applies when creating a brand-new project (e.g.
  // the "Add subproject" button next to a project's own subproject
  // dropdown) -- re-parenting an existing project isn't supported (a
  // subproject that already has its own subprojects would break the
  // one-level-deep rule), so editing one leaves its parent as read-only
  function openProjectDialog(project: Project | null, initialParentId: number | null = null): void {
    editingProject = project;
    dialogName = project?.name ?? '';
    dialogDescription = project?.description ?? '';
    dialogTargetEndDate = toDateInputValue(project?.target_end_date ?? null);
    dialogStatus = project?.status ?? 'planning';
    // A brand-new subproject defaults to its parent's own member list --
    // the two stay independent from then on (editing either one's members
    // afterward never touches the other), this only seeds the starting
    // point so members don't have to be picked again from scratch.
    const parentProject = !project && initialParentId !== null
      ? projects.find(p => p.id === initialParentId) ?? null
      : null;
    dialogMembers = project
      ? [...project.members]
      : (parentProject ? [...parentProject.members] : []);
    dialogParentId = project ? project.parent_id : initialParentId;
    // whoever's managing a project should always end up a member of it,
    // whether that's by explicitly picking themselves (no longer possible,
    // see the "Add a member" dropdown) or just opening the dialog
    const self = teamMembers.find(m => m.userid === core.currentUserid);
    if (self && !dialogMembers.some(m => m.userid === self.userid)) {
      dialogMembers = [...dialogMembers, self];
    }
    projectEntityLinks = [];
    cancelEditProjectWeblink();
    projectWeblinkUrl = '';
    projectWeblinkLabel = '';
    if (project) void loadProjectEntityLinks(project.id);
    projectDialogOpen = true;
  }

  function closeProjectDialog(): void {
    projectDialogOpen = false;
  }

  let projectEntityLinks: EntityLink[] = [];
  let loadingProjectEntityLinks = false;
  let projectWeblinkUrl = '';
  let projectWeblinkLabel = '';
  let addingProjectWeblink = false;
  let editingProjectWeblinkId: number | null = null;
  let editProjectWeblinkUrl = '';
  let editProjectWeblinkLabel = '';

  async function loadProjectEntityLinks(projectId: number): Promise<void> {
    loadingProjectEntityLinks = true;
    try {
      const links = await ApiC.getJson(`${Model.TodolistProjects}/${projectId}/entity_links`) as EntityLink[];
      projectEntityLinks = links.filter(link => link.title !== null);
    } catch (error) {
      notify.error(error instanceof Error ? error.message : 'Could not load linked items.');
    } finally {
      loadingProjectEntityLinks = false;
    }
  }

  async function addProjectWeblink(): Promise<void> {
    if (!editingProject) return;
    const url = normalizeWeblinkUrl(projectWeblinkUrl);
    if (!url) {
      notify.error('Enter a valid web address.');
      return;
    }
    const explicitLabel = projectWeblinkLabel.trim();
    const projectId = editingProject.id;
    addingProjectWeblink = true;
    try {
      const linkId = await ApiC.post2location(`${Model.TodolistProjects}/${projectId}/entity_links`, {
        entity_type: 'weblink',
        url,
        label: explicitLabel || url,
      });
      projectWeblinkUrl = '';
      projectWeblinkLabel = '';
      await loadProjectEntityLinks(projectId);
      if (!explicitLabel) void upgradeProjectWeblinkLabel(projectId, linkId, url);
    } catch (error) {
      notify.error(error instanceof Error ? error.message : 'Could not add that link.');
    } finally {
      addingProjectWeblink = false;
    }
  }

  async function upgradeProjectWeblinkLabel(projectId: number, linkId: number, url: string): Promise<void> {
    try {
      const label = await fetchLinkPreviewLabel(url);
      await ApiC.patch(`${Model.TodolistProjects}/${projectId}/entity_links/${linkId}`, { url, label });
      if (editingProject?.id === projectId) await loadProjectEntityLinks(projectId);
    } catch {
      // Best effort -- the link keeps its bare-url fallback label.
    }
  }

  function startEditProjectWeblink(link: EntityLink): void {
    editingProjectWeblinkId = link.id;
    editProjectWeblinkUrl = link.url ?? '';
    editProjectWeblinkLabel = link.title ?? '';
  }

  function cancelEditProjectWeblink(): void {
    editingProjectWeblinkId = null;
  }

  async function saveEditProjectWeblink(link: EntityLink): Promise<void> {
    if (!editingProject) return;
    const url = editProjectWeblinkUrl.trim();
    if (!url) return;
    try {
      await ApiC.patch(`${Model.TodolistProjects}/${editingProject.id}/entity_links/${link.id}`, {
        url,
        label: editProjectWeblinkLabel.trim(),
      });
      editingProjectWeblinkId = null;
      await loadProjectEntityLinks(editingProject.id);
    } catch (error) {
      notify.error(error instanceof Error ? error.message : 'Could not save that link.');
    }
  }

  async function removeProjectEntityLink(link: EntityLink): Promise<void> {
    if (!editingProject) return;
    try {
      await ApiC.delete(`${Model.TodolistProjects}/${editingProject.id}/entity_links/${link.id}`);
      await loadProjectEntityLinks(editingProject.id);
    } catch (error) {
      notify.error(error instanceof Error ? error.message : 'Could not remove that link.');
    }
  }

  function addDialogMember(userid: number): void {
    if (dialogMembers.some(m => m.userid === userid)) return;
    const member = teamMembers.find(m => m.userid === userid);
    if (member) dialogMembers = [...dialogMembers, member];
  }

  function removeDialogMember(userid: number): void {
    dialogMembers = dialogMembers.filter(m => m.userid !== userid);
  }

  async function saveProject(): Promise<void> {
    const name = dialogName.trim();
    if (!name) return;
    savingProject = true;
    try {
      const memberIds = dialogMembers.map(m => m.userid);
      const description = dialogDescriptionEl?.innerHTML ?? dialogDescription;
      if (editingProject) {
        await ApiC.patch(`${Model.TodolistProjects}/${editingProject.id}`, {
          name,
          description,
          target_end_date: dialogTargetEndDate || null,
          status: dialogStatus,
          members: memberIds,
        });
      } else {
        const response = await ApiC.post(Model.TodolistProjects, {
          name,
          description,
          target_end_date: dialogTargetEndDate || null,
          status: dialogStatus,
          members: memberIds,
          parent_id: dialogParentId,
        });
        const location = response.headers.get('Location') ?? '';
        const newId = Number(location.split('/').filter(Boolean).pop());
        if (Number.isInteger(newId) && newId > 0) {
          selectProject(newId);
          void loadCounts();
        }
      }
      closeProjectDialog();
      await loadProjects();
    } catch (error) {
      notify.error(error instanceof Error ? error.message : 'Could not save the project.');
    } finally {
      savingProject = false;
    }
  }

  async function setProjectArchived(archived: boolean): Promise<void> {
    if (!editingProject) return;
    if (archived && !window.confirm(t('Archive this project? It disappears from the normal project list, and so do its cards (from All, search and progress counts too) -- nothing is deleted, and it can be restored later from "Show archived".'))) return;
    savingProject = true;
    try {
      await ApiC.patch(`${Model.TodolistProjects}/${editingProject.id}`, { archived });
      if (archived && activeProjectId === editingProject.id) {
        // archiving a subproject stays on its parent (still viewing it,
        // combined with whatever subprojects are left) instead of jumping
        // all the way out to the global "All" tab
        selectProject(editingProject.parent_id ?? 'all');
        void loadCounts();
      }
      closeProjectDialog();
      await loadProjects();
    } catch (error) {
      notify.error(error instanceof Error ? error.message : 'Could not update the project.');
    } finally {
      savingProject = false;
    }
  }
</script>

<div class="pm-board">
  <div class="pm-project-row">
    {#each topLevelProjects as project (project.id)}
      <button
        type="button"
        class="pm-project-tab"
        class:active={effectiveTopLevelId === project.id}
        class:pm-project-tab-drag-over={dragOverProjectId === project.id}
        draggable="true"
        on:click={() => selectProject(project.id)}
        on:dragstart={(event) => startProjectDrag(event, project.id)}
        on:dragend={finishProjectDrag}
        on:dragover={(event) => allowProjectDrop(event, project.id)}
        on:dragleave={() => { if (dragOverProjectId === project.id) dragOverProjectId = null; }}
        on:drop={(event) => dropOnProjectTab(event, project.id)}
      >
        {project.name}
      </button>
    {/each}
    <button type="button" class="pm-project-tab" class:active={activeProjectId === 'all'} on:click={() => selectProject('all')}>
      {t('All')}
    </button>
    <button type="button" class="pm-project-tab" class:active={activeProjectId === null} on:click={() => selectProject(null)}>
      {t('Unfiled')}
    </button>
    {#if activeProject && activeProject.parent_id === null}
      <button type="button" class="pm-manage-btn" title={t('Manage this project')} aria-label={t('Manage this project')} on:click={() => openProjectDialog(activeProject)}>
        <i class="fas fa-pen fa-fw" aria-hidden="true"></i>
      </button>
    {/if}
    <button type="button" class="pm-project-tab-new" on:click={() => openProjectDialog(null)}>+ {t('New project')}</button>
    <button type="button" class="pm-manage-btn" class:active={showArchivedProjects} title={showArchivedProjects ? t('Show active projects') : t('Show archived projects')} aria-label={showArchivedProjects ? t('Show active projects') : t('Show archived projects')} on:click={toggleShowArchivedProjects}>
      <i class="fas fa-box-archive fa-fw" aria-hidden="true"></i>
    </button>
    <button type="button" class="pm-manage-btn ml-auto" class:active={canvasView} title={canvasView ? t('Back to the board') : t('Open the mind map')} aria-label={canvasView ? t('Back to the board') : t('Open the mind map')} aria-pressed={canvasView} on:click={toggleCanvasView}>
      <i class="fas fa-brain fa-fw" aria-hidden="true"></i>
    </button>
    <button type="button" class="pm-manage-btn" title={cardDensity === 'compact' ? t('Switch to expanded view') : t('Switch to compact view')} aria-label={cardDensity === 'compact' ? t('Switch to expanded view') : t('Switch to compact view')} on:click={toggleCardDensity}>
      <i class="fas {cardDensity === 'compact' ? 'fa-expand' : 'fa-compress'} fa-fw" aria-hidden="true"></i>
    </button>
    <button type="button" class="pm-manage-btn" title={t('Manage columns')} aria-label={t('Manage columns')} on:click={openColumnDialog}>
      <i class="fas fa-table-columns fa-fw" aria-hidden="true"></i>
    </button>
    <button
      type="button"
      class="pm-manage-btn"
      title={t('View my sidebar to-dos')}
      aria-label={t('View my sidebar to-dos')}
      on:click={() => {
        const panel = document.getElementById('todolistPanel');
        if (panel?.hasAttribute('hidden')) {
          (document.querySelector('[data-action="toggle-sidepanel"][data-target="todolist"]') as HTMLElement | null)?.click();
        }
      }}
    >
      <i class="fas fa-list-check fa-fw" aria-hidden="true"></i>
    </button>
  </div>

  {#if typeof effectiveTopLevelId === 'number'}
    {@const topLevelProject = projects.find(p => p.id === effectiveTopLevelId) ?? null}
    {#if topLevelProject}
      <div class="pm-project-description">
        <div class="pm-project-line">
          <strong class="pm-project-name-heading">{topLevelProject.name}</strong>
          {#if visibleTasks.length > 0}
            <span class="pm-progress-chip" title={`${doneCount} / ${totalCount} ${progressScopeLabel}`}>{donePercent}% · {doneCount}/{totalCount}</span>
          {/if}
          {#if topLevelProject.target_end_date}
            <span class="pm-muted small"><i class="fas fa-flag-checkered fa-fw mr-1" aria-hidden="true"></i>{t('Target')}: {formatDeadline(topLevelProject.target_end_date)}</span>
          {/if}
          <button type="button" class="pm-desc-toggle" aria-expanded={!!descriptionOpen[String(topLevelProject.id)]} on:click={() => toggleDescription(topLevelProject.id)}>
            {t('Goals / description')} <i class="fas {descriptionOpen[String(topLevelProject.id)] ? 'fa-caret-up' : 'fa-caret-down'}" aria-hidden="true"></i>
          </button>
          <span class="pm-project-actions">
      <details class="pm-more-menu" bind:open={subprojectMenuOpen}>
        <summary class="pm-manage-btn" title={t('More')} aria-label={t('More')}><i class="fas fa-ellipsis fa-fw" aria-hidden="true"></i></summary>
        <div class="pm-more-pop">
          <button type="button" class="pm-more-item" on:click={() => { subprojectMenuOpen = false; openProjectDialog(null, effectiveTopLevelId); }}>
            <i class="fas fa-plus fa-fw mr-1" aria-hidden="true"></i>{t('Add subproject')}
          </button>
          <button type="button" class="pm-more-item" on:click={() => { subprojectMenuOpen = false; openLinksSummary(); }}>
            <i class="fas fa-link fa-fw mr-1" aria-hidden="true"></i>{t('All links')}
          </button>
          {#if subprojectsOfActive.length > 0 && !viewingAllSubprojects && activeProject}
            <button type="button" class="pm-more-item" on:click={() => { subprojectMenuOpen = false; openProjectDialog(activeProject); }}>
              <i class="fas fa-pen fa-fw mr-1" aria-hidden="true"></i>{t('Manage this subproject')}
            </button>
          {/if}
        </div>
      </details>
      <button type="button" class="btn btn-link guide-info-btn p-0" data-action="open-guide-card" data-card="guide-collaboration" title={t('About members, assignments and comments in the guide')} aria-label={t('About members, assignments and comments in the guide')}>
        <i class="fas fa-circle-info" aria-hidden="true"></i>
      </button>
          </span>
        </div>
        {#if descriptionOpen[String(topLevelProject.id)]}
          {#if topLevelProject.description}
            <div class="pm-project-description-body">{@html topLevelProject.description}</div>
          {:else}
            <button type="button" class="pm-desc-add" on:click={() => openProjectDialog(topLevelProject)}>{t('Add description')}</button>
          {/if}
        {/if}
      </div>
    {/if}

    {#if subprojectsOfActive.length > 0}
    <div class="pm-subproject-row">
      {#if subprojectsOfActive.length > 0}
        <div class="pm-subproject-chips" role="group" aria-label={t('Filter by subproject')}>
          <button type="button" class="pm-chip" class:active={activeProjectId === effectiveTopLevelId} aria-pressed={activeProjectId === effectiveTopLevelId} on:click={() => selectProject(effectiveTopLevelId)}>{t('All')}</button>
          {#each subprojectsOfActive as subproject (subproject.id)}
            <button type="button" class="pm-chip" class:active={activeProjectId === subproject.id} aria-pressed={activeProjectId === subproject.id} on:click={() => selectProject(subproject.id)}>{subproject.name}</button>
          {/each}
        </div>
      {/if}
    </div>
    {/if}

    {#if subprojectsOfActive.length > 0 && !viewingAllSubprojects && activeProject}
      <div class="pm-project-description pm-subproject-description">
        <div class="pm-project-line">
          <strong class="pm-project-name-heading">{activeProject.name}</strong>
          {#if visibleTasks.length > 0}
            <span class="pm-progress-chip" title={`${doneCount} / ${totalCount} ${progressScopeLabel}`}>{donePercent}% · {doneCount}/{totalCount}</span>
          {/if}
          {#if activeProject.target_end_date}
            <span class="pm-muted small"><i class="fas fa-flag-checkered fa-fw mr-1" aria-hidden="true"></i>{t('Target')}: {formatDeadline(activeProject.target_end_date)}</span>
          {/if}
          <button type="button" class="pm-desc-toggle" aria-expanded={!!descriptionOpen[String(activeProject.id)]} on:click={() => toggleDescription(activeProject.id)}>
            {t('Goals / description')} <i class="fas {descriptionOpen[String(activeProject.id)] ? 'fa-caret-up' : 'fa-caret-down'}" aria-hidden="true"></i>
          </button>
        </div>
        {#if descriptionOpen[String(activeProject.id)]}
          {#if activeProject.description}
            <div class="pm-project-description-body">{@html activeProject.description}</div>
          {:else}
            <button type="button" class="pm-desc-add" on:click={() => openProjectDialog(activeProject)}>{t('Add description')}</button>
          {/if}
        {/if}
      </div>
    {/if}
  {/if}

  <div class="pm-search pm-toolbar-search d-flex align-items-center" style="gap:0.5rem">
    <div class="flex-grow-1">
      <input
        class="form-control form-control-sm"
        type="search"
        placeholder={t('Search cards…')}
        title={t('Searches title, notes, description, project, priority, people and linked items')}
        bind:value={searchQuery}
        on:input={onSearchInput}
      />
    </div>
    <select class="form-control form-control-sm pm-priority-filter" bind:value={priorityFilter} on:change={onPriorityFilterChange} aria-label={t('Filter by priority')}>
      <option value="all">{t('All priorities')}</option>
      <option value="low">{priorityLabel('low')}</option>
      <option value="medium">{priorityLabel('medium')}</option>
      <option value="high">{priorityLabel('high')}</option>
    </select>
  </div>
  {#if visibleTasks.length > 0 && typeof effectiveTopLevelId !== 'number'}
    <div class="pm-progress mt-2" title={`${doneCount} / ${totalCount} ${progressScopeLabel}`}>
      <div class="pm-progress-bar" style={`width: ${donePercent}%`}></div>
      <span class="pm-progress-label">{donePercent}% {progressScopeLabel}</span>
    </div>
  {/if}
  {#if hasMoreTasks}
    <button type="button" class="btn btn-link btn-sm pm-load-more" on:click={loadMoreTasks} disabled={loadingMore}>
      {loadingMore ? t('Loading') + '…' : t('Load more cards')}
    </button>
  {/if}

  <div class="pm-toolbar-add">
    <button
      type="button"
      class="btn btn-primary"
      on:click={() => openNewTaskInColumn(todoColumn?.id ?? visibleColumns(columns)[0]?.id ?? 0)}
      disabled={columns.length === 0}
    >
      <i class="fas fa-plus fa-fw mr-1" aria-hidden="true"></i>{t('Add card')}
    </button>
  </div>

  <div class="d-flex align-items-center pm-toolbar-scope">
    <div class="btn-group btn-group-sm" role="group" aria-label={t('Card view')}>
      <button type="button" class={scope === 'team' ? 'btn btn-sm btn-secondary' : 'btn btn-sm btn-ghost'} on:click={() => selectScope('team')}>
        <i class="fas fa-list fa-fw mr-1" aria-hidden="true"></i>{t('All')}
      </button>
      <button type="button" class={scope === 'assigned' ? 'btn btn-sm btn-secondary' : 'btn btn-sm btn-ghost'} on:click={() => selectScope('assigned')}>
        <i class="fas fa-user fa-fw mr-1" aria-hidden="true"></i>{t('Assigned to me')}
      </button>
      <button type="button" class={scope === 'created' ? 'btn btn-sm btn-secondary' : 'btn btn-sm btn-ghost'} on:click={() => selectScope('created')}>
        <i class="fas fa-pen-to-square fa-fw mr-1" aria-hidden="true"></i>{t('Created by me')}
      </button>
    </div>
    <button type="button" class="btn btn-sm btn-ghost ml-1 pm-archived-btn" title={t('Archived')} aria-label={t('Archived')} on:click={openArchivedModal}>
      <i class="fas fa-box-archive fa-fw" aria-hidden="true"></i><span class="pm-btn-label ml-1">{t('Archived')}</span>
    </button>
  </div>

  {#if selectedTaskIds.size > 0}
    <div class="pm-bulk-bar d-flex align-items-center flex-wrap mb-2">
      <span class="mr-2">{selectedTaskIds.size} {t('selected')}</span>
      <select
        class="form-control form-control-sm mr-2"
        style="width:auto"
        value=""
        on:change={(event) => {
          const value = (event.target as HTMLSelectElement).value;
          if (value !== '') void bulkMoveToColumn(Number(value));
          (event.target as HTMLSelectElement).value = '';
        }}
        aria-label={t('Move to column')}
      >
        <option value="" disabled>{t('Move to column…')}</option>
        {#each visibleColumns(columns) as column (column.id)}
          <option value={column.id}>{column.name}</option>
        {/each}
      </select>
      <button type="button" class="btn btn-secondary btn-sm mr-2" disabled={copyingTasks} on:click={bulkDuplicateTasks}>
        <i class="fas fa-clone fa-fw mr-1" aria-hidden="true"></i>{copyingTasks ? t('Copying…') : t('Copy selected')}
      </button>
      <button type="button" class="btn btn-secondary btn-sm mr-2" disabled={archivingTasks} on:click={bulkArchiveTasks}>
        <i class="fas fa-box-archive fa-fw mr-1" aria-hidden="true"></i>{archivingTasks ? t('Archiving…') : t('Archive')}
      </button>
      <button type="button" class="btn btn-danger-ghost btn-sm mr-2" disabled={deletingTasks} on:click={bulkDeleteTasks}>
        <i class="fas fa-trash fa-fw mr-1" aria-hidden="true"></i>{deletingTasks ? t('Deleting…') : t('Delete')}
      </button>
      <button type="button" class="btn btn-ghost btn-sm" on:click={() => selectedTaskIds = new Set()}>{t('Clear selection')}</button>
    </div>
  {/if}

  {#if canvasView}
    {#if typeof effectiveTopLevelId === 'number'}
      <ProjectCanvas {projects} rootId={effectiveTopLevelId} activeId={activeProjectId} onOpenTask={openTaskFromSummary} taskVersion={tasks.map(task => `${task.id}:${task.project_id ?? ''}:${task.body}:${task.completed_at ?? ''}:${task.column_id ?? ''}:${task.updated_at ?? ''}`).join('|')} />
    {:else}
      <p class="pm-muted mt-3">{t('Pick a project above to open its canvas.')}</p>
    {/if}
  {:else if loading && tasks.length === 0}
    <p class="pm-muted">{t('Loading')}…</p>
  {:else}
    <div class="pm-columns">
      {#each visibleColumns(columns) as column (column.id)}
        {@const columnTasks = tasksInColumn(column, visibleTasks)}
        {@const columnExpanded = !!expandedColumns[column.id]}
        {@const shownTasks = columnExpanded ? columnTasks : columnTasks.slice(0, COLUMN_TASK_LIMIT)}
        {@const hiddenCount = columnTasks.length - shownTasks.length}
        {@const collapsedColumn = columnTasks.length === 0 && !openEmptyColumns[column.id] && dragOverColumn !== column.id}
        <div
          class="pm-column"
          class:pm-column-collapsed={collapsedColumn}
          data-kind={column.kind}
          class:pm-column-drag-over={dragOverColumn === column.id}
          on:dragover={(event) => allowColumnDrop(event, column.id)}
          on:dragleave={() => { if (dragOverColumn === column.id) dragOverColumn = null; }}
          on:drop={(event) => dropOnColumn(event, column.id)}
        >
          {#if collapsedColumn}
            <button type="button" class="pm-column-strip" title={`${t('Show')} ${column.name}`} aria-label={`${column.name}, 0 ${t('cards')}. ${t('Show')}`} on:click={() => { openEmptyColumns = { ...openEmptyColumns, [column.id]: true }; }}>
              <span class="pm-column-strip-name">{column.name}</span><span class="badge badge-secondary">0</span>
            </button>
          {:else}
          <div class="d-flex align-items-center pm-column-header">
            <h3
              class="h6 pm-column-title"
              draggable="true"
              title={t('Drag to reorder this column')}
              on:dragstart={(event) => startColumnDrag(event, column.id)}
              on:dragend={finishColumnDrag}
            >{column.name} <span class="badge badge-secondary">{columnTasks.length}</span></h3>
            <button type="button" class="btn-unstyled pm-column-add-btn ml-auto" title={`${t('Add a card to')} ${column.name}`} aria-label={`${t('Add a card to')} ${column.name}`} on:click={() => openNewTaskInColumn(column.id)}>
              <i class="fas fa-plus fa-fw" aria-hidden="true"></i>
            </button>
          </div>
          {#if columnTasks.length === 0}
            <p class="pm-muted">{t('Nothing here.')}</p>
          {/if}
          {#each shownTasks as task (task.id)}
            <div
              class="pm-card pm-task"
              class:pm-card-compact={cardDensity === 'compact'}
              class:pm-task-done={column.kind === 'done'}
              class:pm-task-pinned={task.pinned}
              draggable={canManage(task)}
              on:dragstart={(event) => startTaskDrag(event, task.id)}
              on:dragend={finishTaskDrag}
            >
              <div class="d-flex align-items-start">
                {#if canManage(task)}
                  <input
                    type="checkbox"
                    class="pm-task-select-checkbox mr-2 mt-1"
                    checked={selectedTaskIds.has(task.id)}
                    on:change={() => toggleTaskSelect(task.id)}
                    title={t('Select')}
                    aria-label={t('Select')}
                  />
                {/if}
                <button type="button" class="pm-task-title-btn flex-grow-1" on:click={() => openDetail(task)}>{task.body}</button>
              </div>
              {#if canManage(task)}
                <div class="pm-task-actions">
                  <button type="button" class="btn btn-ghost btn-sm pm-icon-button" title={t('Move up')} aria-label={t('Move up')} disabled={columnTasks.indexOf(task) === 0} on:click={() => moveTask(task, -1, columnTasks)}>
                    <i class="fas fa-chevron-up fa-fw" aria-hidden="true"></i>
                  </button>
                  <button type="button" class="btn btn-ghost btn-sm pm-icon-button" title={t('Move down')} aria-label={t('Move down')} disabled={columnTasks.indexOf(task) === columnTasks.length - 1} on:click={() => moveTask(task, 1, columnTasks)}>
                    <i class="fas fa-chevron-down fa-fw" aria-hidden="true"></i>
                  </button>
                  {#if doneColumn}
                    <button type="button" class="btn btn-ghost btn-sm pm-icon-button" class:pm-icon-button-active={column.kind === 'done'} title={column.kind === 'done' ? t('Mark as not done') : t('Mark as done')} aria-label={column.kind === 'done' ? t('Mark as not done') : t('Mark as done')} on:click={() => moveTaskToColumn(task, column.kind === 'done' ? (todoColumn?.id ?? column.id) : doneColumn.id)}>
                      <i class={`fas ${column.kind === 'done' ? 'fa-rotate-left' : 'fa-check'} fa-fw`} aria-hidden="true"></i>
                    </button>
                  {/if}
                  <button type="button" class="btn btn-ghost btn-sm pm-icon-button" title={t('Edit')} aria-label={t('Edit')} on:click={() => openDetail(task, true)}>
                    <i class="fas fa-pen fa-fw" aria-hidden="true"></i>
                  </button>
                  <!-- Duplicate, Archive/Unarchive, Pin/Unpin, Move to
                       <column> and Delete folded into one dropdown -- with
                       move up/down, mark-done and edit already covering the
                       common actions, a whole row of separate buttons for
                       these less-frequent ones was more chrome than the
                       card needed. Bootstrap's dropdown.js (already loaded
                       globally, see builder.js) delegates off data-toggle
                       rather than needing its own per-element init, so this
                       works as-is on a Svelte-rendered button. -->
                  <div class="dropdown pm-task-more-dropdown">
                    <button type="button" class="btn btn-ghost btn-sm pm-icon-button" data-toggle="dropdown" aria-haspopup="true" aria-expanded="false" title={t('More actions')} aria-label={t('More actions')}>
                      <i class="fas fa-ellipsis-vertical fa-fw" aria-hidden="true"></i>
                    </button>
                    <div class="dropdown-menu dropdown-menu-right">
                      <button type="button" class="dropdown-item pm-task-more-item" title={t('Duplicate')} aria-label={t('Duplicate')} on:click={() => openDuplicateDialog(task)}>
                        <i class="fas fa-copy fa-fw" aria-hidden="true"></i><span class="pm-task-more-item-label">{t('Duplicate')}</span>
                      </button>
                      {#if task.archived_at}
                        <button type="button" class="dropdown-item pm-task-more-item" title={t('Unarchive')} aria-label={t('Unarchive')} on:click={() => unarchiveTask(task)}>
                          <i class="fas fa-box-open fa-fw" aria-hidden="true"></i><span class="pm-task-more-item-label">{t('Unarchive')}</span>
                        </button>
                      {:else}
                        <button type="button" class="dropdown-item pm-task-more-item" title={t('Archive')} aria-label={t('Archive')} on:click={() => archiveTask(task)}>
                          <i class="fas fa-box-archive fa-fw" aria-hidden="true"></i><span class="pm-task-more-item-label">{t('Archive')}</span>
                        </button>
                      {/if}
                      <button type="button" class="dropdown-item pm-task-more-item" title={task.pinned ? t('Unpin') : t('Pin to top')} aria-label={task.pinned ? t('Unpin') : t('Pin to top')} on:click={() => togglePin(task)}>
                        <i class="fas fa-thumbtack fa-fw" aria-hidden="true"></i><span class="pm-task-more-item-label">{task.pinned ? t('Unpin') : t('Pin to top')}</span>
                      </button>
                      {#each visibleColumns(columns).filter(c => c.id !== column.id) as target (target.id)}
                        <button type="button" class="dropdown-item pm-task-more-item" title={`${t('Move to')} ${target.name}`} aria-label={`${t('Move to')} ${target.name}`} on:click={() => moveTaskToColumn(task, target.id)}>
                          <i class="fas fa-arrow-right fa-fw" aria-hidden="true"></i><span class="pm-task-more-item-label">{target.name}</span>
                        </button>
                      {/each}
                      <button type="button" class="dropdown-item pm-task-more-item text-danger" title={t('Delete')} aria-label={t('Delete')} on:click={() => deleteTask(task)}>
                        <i class="fas fa-trash fa-fw" aria-hidden="true"></i><span class="pm-task-more-item-label">{t('Delete')}</span>
                      </button>
                    </div>
                  </div>
                </div>
              {/if}
              {#if activeProjectId === 'all' || viewingAllSubprojects}
                <span class="badge badge-info mt-1">{#if activeProjectId === 'all' && task.project_parent_name}{task.project_parent_name} › {/if}{task.project_name ?? t('Unfiled')}</span>
              {/if}
              {#if task.priority}
                <span class="badge pm-priority pm-priority-{task.priority} mt-1" title={priorityLabel(task.priority)}>{priorityLabel(task.priority)}</span>
              {/if}
              {#if task.deadline}
                {@const urgency = deadlineUrgency(task)}
                <div class="pm-task-meta" class:pm-deadline-overdue={urgency?.severity === 'overdue'} class:pm-deadline-due-soon={urgency?.severity === 'due-soon'} class:pm-muted={!urgency}>
                  <i class="fas fa-calendar fa-fw mr-1" aria-hidden="true"></i>{formatDeadline(task.deadline)}{#if urgency}<span class="ml-1">({urgency.label})</span>{/if}
                </div>
              {/if}
              {#if cardDensity === 'expanded'}
              {#if task.description}
                <p class="pm-muted pm-task-preview">{plainPreview(task.description)}</p>
              {/if}
              {#if task.notes}
                <p class="pm-muted pm-task-preview">{plainPreview(task.notes)}</p>
              {/if}
              {#if task.steps?.length}
                {@const stepsExpanded = expandedStepsTaskIds.has(task.id)}
                {@const visibleSteps = stepsExpanded ? task.steps : task.steps.slice(0, CARD_STEPS_LIMIT)}
                {@const hiddenStepsCount = task.steps.length - visibleSteps.length}
                <details class="pm-task-steps mt-2" open>
                  <summary class="d-flex justify-content-between pm-muted"><strong>{t('Steps')}</strong><span>{task.steps.filter(step => step.finished).length} / {task.steps.length}</span></summary>
                  {#each visibleSteps as step (step.id)}
                    {@const stepLink = parseStepLink(step.body)}
                    <label class="d-flex align-items-start mb-1">
                      <input type="checkbox" class="mr-2 mt-1" checked={step.finished} disabled={!canManage(task) || savingBoardSteps.has(step.id)} on:change={(event) => { event.currentTarget.checked = step.finished; void toggleBoardStep(task, step); }} />
                      <span style:text-decoration={step.finished ? 'line-through' : 'none'}>
                        {#if stepLink}
                          <span class="badge badge-info mr-1" title={entityTypeLabel(stepLink.entityType)} aria-label={entityTypeLabel(stepLink.entityType)}><i class="fas {entityTypeIcon(stepLink.entityType)} fa-fw" aria-hidden="true"></i></span>{#if step.status_title}<span class="catstat-btn status-btn mr-1" style={statusBadgeStyle(step.status_color)} title={step.status_title} aria-label={step.status_title}><i class="fas fa-circle fa-fw" aria-hidden="true"></i></span>{/if}<a href={stepLink.url} on:click={(event) => event.stopPropagation()}>{stepLink.label}</a>
                        {:else}
                          {step.body}
                        {/if}
                      </span>
                    </label>
                  {/each}
                  {#if hiddenStepsCount > 0 || stepsExpanded && task.steps.length > CARD_STEPS_LIMIT}
                    <button type="button" class="btn-unstyled pm-muted" on:click={() => toggleStepsExpanded(task.id)}>
                      {stepsExpanded ? t('Show less') : `${t('See')} ${hiddenStepsCount} ${t('more')}`}
                    </button>
                  {/if}
                </details>
              {/if}
              {#if taskLinkGroups(task).length || task.comment_count > 0}
                <div class="pm-task-links-row mt-2">
                  {#each taskLinkGroups(task) as group (group.type)}
                    <details class="pm-task-links-group">
                      <summary title={group.label} aria-label={`${group.links.length} ${group.label}`}><i class="fas {group.icon} fa-fw" aria-hidden="true"></i>{group.links.length}</summary>
                      {#each group.links as link (link.id)}
                        <div class="pm-task-link-chip-item d-flex align-items-center">
                          <span class="badge badge-info mr-1" title={entityTypeLabel(boardLinkType(link))} aria-label={entityTypeLabel(boardLinkType(link))}><i class="fas {entityTypeIcon(boardLinkType(link))} fa-fw" aria-hidden="true"></i></span>
                          {#if link.status_title}<span class="catstat-btn status-btn mr-1" style={statusBadgeStyle(link.status_color)} title={link.status_title} aria-label={link.status_title}><i class="fas fa-circle fa-fw" aria-hidden="true"></i></span>{/if}
                          <a class="d-block" href={entityViewUrl(link)} target="_blank" rel="noopener noreferrer">{link.title || `${entityTypeLabel(link.entity_type)} #${link.entity_id}`}</a>
                        </div>
                      {/each}
                    </details>
                  {/each}
                  {#if task.comment_count > 0}
                    <details class="pm-task-links-group" on:toggle={(event) => { if ((event.target as HTMLDetailsElement).open) void loadCardComments(task.id); }}>
                      <summary title={t('Comments')} aria-label={`${task.comment_count} ${t('Comments')}`}><i class="fas fa-comment fa-fw" aria-hidden="true"></i>{task.comment_count}</summary>
                      {#if loadingCardComments.has(task.id)}
                        <p class="pm-muted mb-0">{t('Loading')}…</p>
                      {:else}
                        {#each cardComments[task.id] ?? [] as comment (comment.id)}
                          <div class="pm-card-comment-preview mb-2">
                            <span class="pm-card-comment-author">{comment.author_fullname}</span>
                            <span class="pm-card-comment-body">{@html comment.body}</span>
                          </div>
                        {/each}
                        <button type="button" class="btn-unstyled pm-card-comment-reply" on:click={() => openDetail(task)}>{t('Reply')}…</button>
                      {/if}
                    </details>
                  {/if}
                </div>
              {/if}
              {/if}
              {#if task.updated_at && task.updated_by_fullname}
                <button type="button" class="btn-unstyled pm-muted pm-task-updated" on:click={() => openDetail(task)}>
                  {t('Updated')} {formatRelativeUpdate(task.updated_at)} {t('by')} {task.updated_by_fullname}
                </button>
              {/if}
              <div class="pm-task-meta d-flex align-items-center flex-wrap mt-1">
                {#if task.assignees.length === 0}
                  <span class="badge badge-info mr-1"><i class="fas fa-user fa-fw mr-1" aria-hidden="true"></i>{t('Unassigned')}</span>
                {:else}
                  <div class="pm-avatar-group">
                    {#each task.assignees as assignee (assignee.userid)}
                      <span class="pm-avatar" title={assignee.fullname}>{initials(assignee.fullname)}</span>
                    {/each}
                  </div>
                {/if}
                {#if scope === 'created' && !task.assignees.some(a => a.userid === task.userid)}
                  <span class="pm-muted mr-1">{t('from')} {task.creator_fullname}</span>
                {/if}
              </div>
            </div>
          {/each}
          {#if hiddenCount > 0 || columnExpanded && columnTasks.length > COLUMN_TASK_LIMIT}
            <button type="button" class="btn btn-link btn-sm pm-show-older" on:click={() => toggleColumnExpanded(column.id)}>
              {columnExpanded ? t('Show less') : `${t('Show')} ${hiddenCount} ${t('older')}`}
            </button>
          {/if}
          {/if}
        </div>
      {/each}
    </div>
  {/if}
</div>

{#if detailTask}
  <div class="pm-overlay pm-overlay-task" role="presentation" use:avoidSidebar>
    <div class="pm-dialog pm-dialog-wide" role="dialog" aria-modal="true" aria-labelledby="pmDetailTitle">
      <div class="pm-dialog-header">
        <h4 id="pmDetailTitle" class="mb-0">{detailEditing ? t('Edit card') : detailTask.body}</h4>
        {#if detailTask.project_name}
          <span class="badge badge-info">{#if detailTask.project_parent_name}{detailTask.project_parent_name} / {/if}{detailTask.project_name}</span>
        {/if}
        <button type="button" class="pm-close-btn" on:click={closeDetail} aria-label={t('Close')}>&times;</button>
      </div>
      <div class="pm-dialog-body">

        {#if detailEditing}
          <div class="pm-dialog-field">
            <label class="pm-label" for="pm-detail-title">{t('Title')}</label>
            <input id="pm-detail-title" type="text" class="form-control" bind:value={detailTitle} />
          </div>

          <div class="d-flex pm-dialog-row">
            <div class="pm-dialog-field flex-grow-1">
              <label class="pm-label" for="pm-detail-deadline">{t('Deadline')}</label>
              <input id="pm-detail-deadline" type="date" class="form-control" bind:value={detailDeadline} />
            </div>
            <div class="pm-dialog-field flex-grow-1">
              <label class="pm-label" for="pm-detail-priority">{t('Priority')}</label>
              <select id="pm-detail-priority" class="form-control" bind:value={detailPriority}>
                <option value="">{t('None')}</option>
                <option value="low">{t('Low')}</option>
                <option value="medium">{t('Medium')}</option>
                <option value="high">{t('High')}</option>
              </select>
            </div>
          </div>
          <div class="d-flex pm-dialog-row">
            <div class="pm-dialog-field flex-grow-1">
              <label class="pm-label" for="pm-detail-project">{t('Project')}</label>
              <select id="pm-detail-project" class="form-control" bind:value={detailProjectId}>
                <option value={null}>{t('Unfiled')}</option>
                {#each projectPickerOptions as project (project.id)}
                  <option value={project.id}>{project.parent_id !== null ? `- ${project.name}` : project.name}</option>
                {/each}
              </select>
            </div>
            {#if creatingNewTask}
              <div class="pm-dialog-field flex-grow-1">
                <label class="pm-label" for="pm-detail-column">{t('Column')}</label>
                <select id="pm-detail-column" class="form-control" bind:value={newTaskColumnId}>
                  {#each visibleColumns(columns) as column (column.id)}
                    <option value={column.id}>{column.name}</option>
                  {/each}
                </select>
              </div>
            {/if}
          </div>
          <div class="d-flex pm-dialog-row">
            <div class="pm-dialog-field flex-grow-1">
              <label class="pm-label" for="pm-detail-assignee">{t('Assigned to')}</label>
              <div class="pm-chips">
                {#each detailAssignees as member (member.userid)}
                  <span class="pm-chip">
                    {member.fullname}
                    <button type="button" aria-label={`${t('Remove')} ${member.fullname}`} on:click={() => detailAssignees = removeAssignee(detailAssignees, member.userid)}>&times;</button>
                  </span>
                {/each}
              </div>
              <select
                id="pm-detail-assignee"
                class="form-control"
                value=""
                on:change={(event) => { const value = (event.target as HTMLSelectElement).value; if (value) detailAssignees = addAssignee(detailAssignees, Number(value), assignableMembers); (event.target as HTMLSelectElement).value = ''; }}
              >
                <option value="" disabled>{t('Yourself, if left empty')}</option>
                {#each assignableMembers.filter(member => !detailAssignees.some(a => a.userid === member.userid)) as member (member.userid)}
                  <option value={member.userid}>{member.userid === core.currentUserid ? t('Myself') : member.fullname}</option>
                {/each}
              </select>
            </div>
          </div>
          {#if !creatingNewTask}
          <div class="small pm-muted mb-2">
            {t('Created by')} {detailTask.creator_fullname}
          </div>
          {/if}

          <div class="pm-dialog-field">
            <div class="d-flex align-items-center justify-content-between">
              <span class="pm-label mb-0">{t('Description')}</span>
              <button type="button" class="btn-unstyled pm-field-edit-btn" title={t('Edit')} aria-label={t('Edit description')} on:mousedown|preventDefault={() => descriptionEl?.focus()}>
                <i class="fas fa-pen fa-fw" aria-hidden="true"></i>
              </button>
            </div>
            <div
              id="pm-detail-description"
              class="rte-content form-control"
              contenteditable="true"
              role="textbox"
              aria-multiline="true"
              aria-label={t('Description')}
              bind:this={descriptionEl}
              on:paste={(event) => handleLinkPreviewPaste(event, descriptionEl)}
            >{@html detailDescription}</div>
          </div>

          <div class="pm-dialog-field">
            <span class="pm-label">{t('Notes')}</span>
            <div class="rte-toolbar" role="toolbar" aria-label={t('Formatting')}>
              <button type="button" class="rte-btn" title={t('Heading')} on:mousedown|preventDefault={() => exec(notesEl, 'formatBlock', '<h4>')}><i class="fas fa-heading" aria-hidden="true"></i></button>
              <button type="button" class="rte-btn" title={t('Bold')} on:mousedown|preventDefault={() => exec(notesEl, 'bold')}><i class="fas fa-bold" aria-hidden="true"></i></button>
              <button type="button" class="rte-btn" title={t('Italic')} on:mousedown|preventDefault={() => exec(notesEl, 'italic')}><i class="fas fa-italic" aria-hidden="true"></i></button>
              <button type="button" class="rte-btn" title={t('Bullet list')} on:mousedown|preventDefault={() => exec(notesEl, 'insertUnorderedList')}><i class="fas fa-list-ul" aria-hidden="true"></i></button>
              <button type="button" class="rte-btn" title={t('Numbered list')} on:mousedown|preventDefault={() => exec(notesEl, 'insertOrderedList')}><i class="fas fa-list-ol" aria-hidden="true"></i></button>
              <button type="button" class="rte-btn" title={t('Insert link')} on:mousedown|preventDefault={() => insertLink(notesEl)}><i class="fas fa-link" aria-hidden="true"></i></button>
              <button type="button" class="rte-btn" title={t('Clear formatting')} on:mousedown|preventDefault={() => exec(notesEl, 'removeFormat')}><i class="fas fa-eraser" aria-hidden="true"></i></button>
            </div>
            <div
              id="pm-detail-notes"
              class="rte-content form-control"
              contenteditable="true"
              role="textbox"
              aria-multiline="true"
              aria-label={t('Notes')}
              bind:this={notesEl}
              on:paste={(event) => handleLinkPreviewPaste(event, notesEl)}
            >{@html detailNotes}</div>
          </div>
        {:else}
          {#if detailTask.priority}
            <span class="badge pm-priority pm-priority-{detailTask.priority} mb-1">{priorityLabel(detailTask.priority)}</span>
          {/if}
          {#if detailTask.deadline}
            <div class="small pm-muted mb-1"><i class="fas fa-calendar fa-fw mr-1" aria-hidden="true"></i>{formatDeadline(detailTask.deadline)}</div>
          {/if}
          <div class="small mb-1 d-flex align-items-center flex-wrap">
            {#if detailTask.assignees.length === 0}
              <span class="badge badge-info mr-1"><i class="fas fa-user fa-fw mr-1" aria-hidden="true"></i>{t('Unassigned')}</span>
            {:else}
              <div class="pm-avatar-group mr-2">
                {#each detailTask.assignees as assignee (assignee.userid)}
                  <span class="pm-avatar" title={assignee.fullname}>{initials(assignee.fullname)}</span>
                {/each}
              </div>
            {/if}
          </div>
          <div class="small pm-muted mb-2">
            {t('Created by')} {detailTask.creator_fullname}
          </div>

          <div class="pm-dialog-field">
            <span class="pm-label">{t('Description')}</span>
            {#if detailTask.description}
              <div class="rte-content">{@html detailTask.description}</div>
            {:else}
              <p class="pm-muted small mb-0">{t('No description yet.')}</p>
            {/if}
          </div>
          <div class="pm-dialog-field">
            <span class="pm-label">{t('Notes')}</span>
            {#if detailTask.notes}
              <div class="rte-content">{@html detailTask.notes}</div>
            {:else}
              <p class="pm-muted small mb-0">{t('No notes yet.')}</p>
            {/if}
          </div>
        {/if}

        <div class="pm-dialog-field">
          <div class="d-flex align-items-center justify-content-between">
            <span class="pm-label mb-0">{t('Linked items')}</span>
              <button
                type="button"
                class="btn btn-ghost btn-sm"
                on:click={() => {
                  const panel = document.getElementById('favoritesPanel');
                  if (panel?.hasAttribute('hidden')) {
                    (document.querySelector('[data-action="toggle-sidepanel"][data-target="favorites"]') as HTMLElement | null)?.click();
                  }
                }}
              >
                <i class="fas fa-magnifying-glass fa-fw mr-1" aria-hidden="true"></i>{t('Open Search to link')}
              </button>
          </div>
          {#if creatingNewTask}
            {#each draftEntityLinks as link, index (`${link.entity_type}:${link.entity_id}`)}
              <div class="d-flex align-items-center mb-1">
                <span class="badge badge-info mr-1" title={entityTypeLabel(link.entity_type)} aria-label={entityTypeLabel(link.entity_type)}><i class="fas {entityTypeIcon(link.entity_type)} fa-fw" aria-hidden="true"></i></span>
                <a class="mr-auto" href={entityViewUrl({ ...link, url: null })} target="_blank" rel="noopener noreferrer">{link.title}</a>
                <button type="button" class="btn-unstyled" aria-label={t('Remove')} on:click={() => draftEntityLinks = draftEntityLinks.filter((_, i) => i !== index)}><i class="fas fa-trash fa-fw" aria-hidden="true"></i></button>
              </div>
            {/each}
            {#if draftLinks.length === 0 && draftEntityLinks.length === 0}
              <p class="pm-muted small">{t('No linked items yet.')}</p>
            {:else}
              <ul class="pm-entity-link-list">
                {#each draftLinks as link, index (index)}
                  <li class="pm-entity-link">
                    <span class="mr-auto text-break">{link.label}</span>
                    <button type="button" class="btn-unstyled pm-comment-delete" title={t('Remove')} aria-label={t('Remove')} on:click={() => removeDraftLink(index)}>
                      <i class="fas fa-trash fa-fw" aria-hidden="true"></i>
                    </button>
                  </li>
                {/each}
              </ul>
            {/if}
          {:else if loadingEntityLinks}
            <p class="pm-muted small">{t('Loading')}…</p>
          {:else if detailEntityLinks.length === 0}
            <p class="pm-muted small">{t('No linked items yet.')}</p>
          {:else}
            <ul class="pm-entity-link-list">
              {#each detailEntityLinks as link (link.id)}
                <li class="pm-entity-link">
                  {#if editingWeblinkId === link.id}
                    <input
                      type="url"
                      class="form-control form-control-sm mr-1"
                      bind:value={editWeblinkUrl}
                      aria-label={t('Web address')}
                    />
                    <input
                      type="text"
                      class="form-control form-control-sm mr-1"
                      bind:value={editWeblinkLabel}
                      placeholder={t('Label (optional)')}
                      aria-label={t('Link label')}
                    />
                    <button type="button" class="btn btn-primary btn-sm mr-1" disabled={!editWeblinkUrl.trim()} on:click={() => saveEditWeblink(link)}>{t('Save')}</button>
                    <button type="button" class="btn btn-ghost btn-sm" on:click={cancelEditWeblink}>{t('Cancel')}</button>
                  {:else}
                    {#if link.entity_type === 'weblink' && link.url && smbCore(link.url)}
                      <i class="fas fa-server fa-fw mr-1" aria-hidden="true"></i>
                      <span class="mr-auto text-break">{link.title}</span>
                      <a class="btn-unstyled mr-1" href={link.url} title={t('Open on Mac (smb://)')} aria-label={t('Open on Mac')}>
                        <i class="fab fa-apple fa-fw" aria-hidden="true"></i>
                      </a>
                      <button type="button" class="btn-unstyled mr-1" data-action="copy-unc-path" data-unc={uncPath(smbCore(link.url) ?? '')} title={t('Copy Windows path (paste into Explorer)')} aria-label={t('Copy Windows path')}>
                        <i class="fab fa-windows fa-fw" aria-hidden="true"></i>
                      </button>
                    {:else}
                      <span class="badge badge-info mr-1" title={entityTypeLabel(link.entity_type)} aria-label={entityTypeLabel(link.entity_type)}><i class="fas {entityTypeIcon(link.entity_type)} fa-fw" aria-hidden="true"></i></span>
                      {#if link.status_title}<span class="catstat-btn status-btn mr-1" style={statusBadgeStyle(link.status_color)} title={link.status_title} aria-label={link.status_title}><i class="fas fa-circle fa-fw" aria-hidden="true"></i></span>{/if}
                      <a class="mr-auto text-break" href={entityViewUrl(link)} target="_blank" rel="noreferrer noopener">{link.title}</a>
                    {/if}
                    <div class="pm-item-actions">
                      {#if link.entity_type === 'weblink'}
                        <button type="button" class="btn-unstyled pm-comment-delete" title={t('Edit')} aria-label={t('Edit')} on:click={() => startEditWeblink(link)}>
                          <i class="fas fa-pen fa-fw" aria-hidden="true"></i>
                        </button>
                      {/if}
                      <button type="button" class="btn-unstyled pm-comment-delete" title={t('Remove')} aria-label={t('Remove')} on:click={() => removeEntityLink(link)}>
                        <i class="fas fa-trash fa-fw" aria-hidden="true"></i>
                      </button>
                    </div>
                  {/if}
                </li>
              {/each}
            </ul>
          {/if}
          <div class="d-flex pm-dialog-row">
            <input
              type="url"
              class="form-control"
              placeholder={t('https://… or smb://…')}
              bind:value={weblinkUrl}
              aria-label={t('Web address')}
            />
            <input
              type="text"
              class="form-control"
              placeholder={t('Label (optional)')}
              bind:value={weblinkLabel}
              aria-label={t('Link label')}
            />
            <button type="button" class="btn btn-secondary ml-2" disabled={addingWeblink || !weblinkUrl.trim()} on:click={addWeblink}>{t('Add')}</button>
          </div>
        </div>

        <div class="pm-dialog-field">
          <span class="pm-label">{t('Steps')}</span>
          {#if creatingNewTask}
            {#if draftSteps.length === 0}
              <p class="pm-muted small">{t('No steps yet.')}</p>
            {:else}
              <ul class="pm-step-list">
                {#each draftSteps as step, index (index)}
                  {@const stepLink = parseStepLink(step)}
                  <li class="pm-step">
                    <span class="pm-step-body">
                      {#if stepLink}
                        <span class="badge badge-info mr-1" title={entityTypeLabel(stepLink.entityType)} aria-label={entityTypeLabel(stepLink.entityType)}><i class="fas {entityTypeIcon(stepLink.entityType)} fa-fw" aria-hidden="true"></i></span><a href={stepLink.url} target="_blank" rel="noopener noreferrer">{stepLink.label}</a>
                      {:else}{step}{/if}
                    </span>
                    <button type="button" class="btn-unstyled pm-comment-delete" title={t('Remove')} aria-label={t('Remove')} on:click={() => removeDraftStep(index)}>
                      <i class="fas fa-trash fa-fw" aria-hidden="true"></i>
                    </button>
                  </li>
                {/each}
              </ul>
            {/if}
          {:else if loadingSteps}
            <p class="pm-muted small">{t('Loading')}…</p>
          {:else if detailSteps.length === 0}
            <p class="pm-muted small">{t('No steps yet.')}</p>
          {:else}
            <ul class="pm-step-list">
              {#each detailSteps as step (step.id)}
                <li class="pm-step" class:pm-step-done={step.finished}>
                  {#if editingStepId === step.id}
                    <input
                      type="text"
                      class="form-control form-control-sm mr-2"
                      maxlength="500"
                      bind:value={editStepDraft}
                      on:keydown={(event) => { if (event.key === 'Enter') { event.preventDefault(); void saveEditStep(step); } }}
                    />
                    <button type="button" class="btn btn-primary btn-sm mr-1" disabled={!editStepDraft.trim()} on:click={() => saveEditStep(step)}>{t('Save')}</button>
                    <button type="button" class="btn btn-ghost btn-sm" on:click={cancelEditStep}>{t('Cancel')}</button>
                  {:else}
                    {@const stepLink = parseStepLink(step.body)}
                    <input
                      type="checkbox"
                      checked={step.finished}
                      on:change={() => toggleStep(step)}
                      aria-label={stepPlainText(step.body)}
                    />
                    <span class="pm-step-body">
                      {#if stepLink}
                        <span class="badge badge-info mr-1" title={entityTypeLabel(stepLink.entityType)} aria-label={entityTypeLabel(stepLink.entityType)}><i class="fas {entityTypeIcon(stepLink.entityType)} fa-fw" aria-hidden="true"></i></span>{#if step.status_title}<span class="catstat-btn status-btn mr-1" style={statusBadgeStyle(step.status_color)} title={step.status_title} aria-label={step.status_title}><i class="fas fa-circle fa-fw" aria-hidden="true"></i></span>{/if}<a href={stepLink.url} target="_blank" rel="noreferrer noopener">{stepLink.label}</a>
                      {:else}
                        {step.body}
                      {/if}
                    </span>
                    <div class="pm-item-actions">
                      <button type="button" class="btn-unstyled pm-comment-delete" title={t('Move up')} aria-label={t('Move up')} disabled={detailSteps.indexOf(step) === 0} on:click={() => moveStep(step, -1)}>
                        <i class="fas fa-arrow-up fa-fw" aria-hidden="true"></i>
                      </button>
                      <button type="button" class="btn-unstyled pm-comment-delete" title={t('Move down')} aria-label={t('Move down')} disabled={detailSteps.indexOf(step) === detailSteps.length - 1} on:click={() => moveStep(step, 1)}>
                        <i class="fas fa-arrow-down fa-fw" aria-hidden="true"></i>
                      </button>
                      <button type="button" class="btn-unstyled pm-comment-delete" title={t('Edit')} aria-label={t('Edit')} on:click={() => startEditStep(step)}>
                        <i class="fas fa-pen fa-fw" aria-hidden="true"></i>
                      </button>
                      <button type="button" class="btn-unstyled pm-comment-delete" title={t('Remove')} aria-label={t('Remove')} on:click={() => removeStep(step)}>
                        <i class="fas fa-trash fa-fw" aria-hidden="true"></i>
                      </button>
                    </div>
                  {/if}
                </li>
              {/each}
            </ul>
          {/if}
          <div class="d-flex pm-dialog-row">
            <input
              type="text"
              class="form-control"
              placeholder={t('Add a step…')}
              bind:value={newStepText}
              on:keydown={(event) => { if (event.key === 'Enter') { event.preventDefault(); void addStep(); } }}
            />
            <button type="button" class="btn btn-secondary ml-2" disabled={addingStep || !newStepText.trim()} on:click={addStep}>{t('Add')}</button>
          </div>
        </div>

        {#if !creatingNewTask}
        <div class="pm-dialog-field">
          <span class="pm-label">{t('Comments')}</span>
          {#if loadingComments}
            <p class="pm-muted small">{t('Loading')}…</p>
          {:else if detailComments.length === 0}
            <p class="pm-muted small">{t('No comments yet.')}</p>
          {:else}
            <ul class="pm-comment-list">
              {#each detailComments as comment (comment.id)}
                <li class="pm-comment">
                  <div class="pm-comment-meta">
                    <strong>{comment.author_fullname}</strong>
                    <span class="pm-muted">{formatCommentTime(comment.created_at)}</span>
                    {#if core.isAdmin || comment.userid === core.currentUserid}
                      <div class="pm-item-actions">
                        <button type="button" class="btn-unstyled pm-comment-delete" title={t('Edit')} aria-label={t('Edit')} on:click={() => startEditComment(comment)}>
                          <i class="fas fa-pen fa-fw" aria-hidden="true"></i>
                        </button>
                        <button type="button" class="btn-unstyled pm-comment-delete" title={t('Delete')} aria-label={t('Delete')} on:click={() => deleteComment(comment)}>
                          <i class="fas fa-trash fa-fw" aria-hidden="true"></i>
                        </button>
                      </div>
                    {/if}
                  </div>
                  {#if editingCommentId === comment.id}
                    <div class="d-flex">
                      <input
                        type="text"
                        class="form-control form-control-sm mr-2"
                        maxlength="5000"
                        bind:value={editCommentDraft}
                        on:keydown={(event) => { if (event.key === 'Enter') { event.preventDefault(); void saveEditComment(comment); } }}
                      />
                      <button type="button" class="btn btn-primary btn-sm mr-1" disabled={!editCommentDraft.trim()} on:click={() => saveEditComment(comment)}>{t('Save')}</button>
                      <button type="button" class="btn btn-ghost btn-sm" on:click={cancelEditComment}>{t('Cancel')}</button>
                    </div>
                    {#if wrapMentionsAsHtml(editCommentDraft, teamMembers).includes('elabftw-mention')}
                      <div class="pm-mention-preview small pm-muted mt-1">{@html wrapMentionsAsHtml(editCommentDraft, teamMembers)}</div>
                    {/if}
                  {:else}
                    <div class="pm-comment-body">{@html comment.body}</div>
                  {/if}
                </li>
              {/each}
            </ul>
          {/if}
          <div use:clickOutside={() => { mentionCandidates = []; }}>
            <div class="d-flex pm-comment-form">
              <input
                type="text"
                class="form-control"
                placeholder={t('Add a comment… (type @ to mention someone)')}
                bind:value={newCommentText}
                on:input={onCommentInput}
                on:keydown={(event) => { if (event.key === 'Enter') { event.preventDefault(); void postComment(); } }}
              />
              {#if mentionCandidates.length > 0}
                <ul class="pm-mention-results">
                  {#each mentionCandidates as member (member.userid)}
                    <li>
                      <button type="button" class="btn-unstyled pm-mention-result" on:click={() => pickMention(member)}>
                        {member.fullname}
                      </button>
                    </li>
                  {/each}
                </ul>
              {/if}
              <button type="button" class="btn btn-secondary ml-2" disabled={postingComment || !newCommentText.trim()} on:click={postComment}>{t('Post')}</button>
            </div>
            {#if wrapMentionsAsHtml(newCommentText, teamMembers).includes('elabftw-mention')}
              <div class="pm-mention-preview small pm-muted mt-1">{@html wrapMentionsAsHtml(newCommentText, teamMembers)}</div>
            {/if}
          </div>
        </div>
        {/if}
      </div>
      <div class="pm-dialog-footer">
        {#if !detailEditing && !creatingNewTask && canManage(detailTask)}
          <div class="d-flex mr-auto" style="gap:0.5rem">
            {#if detailTask.archived_at}
              <button type="button" class="btn btn-secondary pm-icon-button" title={t('Unarchive')} aria-label={t('Unarchive')} on:click={() => unarchiveTask(detailTask)}>
                <i class="fas fa-box-open fa-fw" aria-hidden="true"></i>
              </button>
            {:else}
              <button type="button" class="btn btn-secondary pm-icon-button" title={t('Archive')} aria-label={t('Archive')} on:click={() => archiveTask(detailTask)}>
                <i class="fas fa-box-archive fa-fw" aria-hidden="true"></i>
              </button>
            {/if}
            <button type="button" class="btn btn-secondary pm-icon-button" title={t('Duplicate')} aria-label={t('Duplicate')} on:click={() => detailTask && openDuplicateDialog(detailTask)}>
              <i class="fas fa-copy fa-fw" aria-hidden="true"></i>
            </button>
            <button type="button" class="btn btn-danger-ghost pm-icon-button" title={t('Delete')} aria-label={t('Delete')} on:click={() => deleteTask(detailTask)}>
              <i class="fas fa-trash-alt fa-fw" aria-hidden="true"></i>
            </button>
          </div>
        {/if}
        {#if detailEditing}
          <button type="button" class="btn btn-ghost" on:click={cancelEdit}>{t('Cancel')}</button>
          <button type="button" class="btn btn-primary" disabled={savingDetail} on:click={saveDetail}>{t('Save')}</button>
        {:else}
          <button type="button" class="btn btn-ghost" on:click={closeDetail}>{t('Close')}</button>
          {#if canManage(detailTask)}
            <button type="button" class="btn btn-primary" on:click={startEdit}>{t('Edit')}</button>
          {/if}
        {/if}
      </div>
    </div>
  </div>
{/if}

{#if projectDialogOpen}
  <div class="pm-overlay" role="presentation" use:avoidSidebar on:click={(event) => { if (event.target === event.currentTarget) closeProjectDialog(); }}>
    <div class="pm-dialog pm-dialog-wide" role="dialog" aria-modal="true" aria-labelledby="pmProjectDialogTitle">
      <div class="pm-dialog-header">
        <h4 id="pmProjectDialogTitle" class="mb-0">
          {#if editingProject}
            {editingProject.parent_id !== null ? t('Manage subproject') : t('Manage project')}
          {:else}
            {dialogParentId !== null ? t('New subproject') : t('New project')}
          {/if}
        </h4>
        <button type="button" class="pm-close-btn" on:click={closeProjectDialog} aria-label={t('Close')}>&times;</button>
      </div>
      <div class="pm-dialog-body">
        <div class="pm-dialog-field">
          <label class="pm-label" for="pm-project-name">{t('Project name')}</label>
          <input id="pm-project-name" type="text" class="form-control" bind:value={dialogName} maxlength="255" />
        </div>
        {#if !editingProject}
          <div class="pm-dialog-field">
            <label class="pm-label" for="pm-project-parent">{t('Parent project')}</label>
            <select id="pm-project-parent" class="form-control" bind:value={dialogParentId}>
              <option value={null}>{t('None (top-level project)')}</option>
              {#each topLevelProjects as project (project.id)}
                <option value={project.id}>{project.name}</option>
              {/each}
            </select>
          </div>
        {:else if editingProject.parent_id !== null}
          <p class="pm-muted small">
            {t('Subproject of')} {projects.find(p => p.id === editingProject?.parent_id)?.name ?? ''}
          </p>
        {/if}
        <div class="d-flex pm-dialog-row">
          <div class="pm-dialog-field flex-grow-1">
            <label class="pm-label" for="pm-project-target-end-date">{t('Target end date')}</label>
            <input id="pm-project-target-end-date" type="date" class="form-control" bind:value={dialogTargetEndDate} />
          </div>
          <div class="pm-dialog-field flex-grow-1">
            <label class="pm-label" for="pm-project-status">{t('Status')}</label>
            <select id="pm-project-status" class="form-control" bind:value={dialogStatus}>
              <option value="planning">{projectStatusLabel('planning')}</option>
              <option value="active">{projectStatusLabel('active')}</option>
              <option value="on_hold">{projectStatusLabel('on_hold')}</option>
              <option value="done">{projectStatusLabel('done')}</option>
            </select>
          </div>
        </div>
        <div class="pm-dialog-field">
          <span class="pm-label">{t('Goals / description')}</span>
          <div class="rte-toolbar" role="toolbar" aria-label={t('Formatting')}>
            <button type="button" class="rte-btn" title={t('Heading')} on:mousedown|preventDefault={() => exec(dialogDescriptionEl, 'formatBlock', '<h4>')}><i class="fas fa-heading" aria-hidden="true"></i></button>
            <button type="button" class="rte-btn" title={t('Bold')} on:mousedown|preventDefault={() => exec(dialogDescriptionEl, 'bold')}><i class="fas fa-bold" aria-hidden="true"></i></button>
            <button type="button" class="rte-btn" title={t('Italic')} on:mousedown|preventDefault={() => exec(dialogDescriptionEl, 'italic')}><i class="fas fa-italic" aria-hidden="true"></i></button>
            <button type="button" class="rte-btn" title={t('Bullet list')} on:mousedown|preventDefault={() => exec(dialogDescriptionEl, 'insertUnorderedList')}><i class="fas fa-list-ul" aria-hidden="true"></i></button>
            <button type="button" class="rte-btn" title={t('Numbered list')} on:mousedown|preventDefault={() => exec(dialogDescriptionEl, 'insertOrderedList')}><i class="fas fa-list-ol" aria-hidden="true"></i></button>
            <button type="button" class="rte-btn" title={t('Insert link')} on:mousedown|preventDefault={() => insertLink(dialogDescriptionEl)}><i class="fas fa-link" aria-hidden="true"></i></button>
            <button type="button" class="rte-btn" title={t('Clear formatting')} on:mousedown|preventDefault={() => exec(dialogDescriptionEl, 'removeFormat')}><i class="fas fa-eraser" aria-hidden="true"></i></button>
          </div>
          <div
            id="pm-project-desc"
            class="rte-content form-control"
            contenteditable="true"
            role="textbox"
            aria-multiline="true"
            aria-label={t('Goals / description')}
            bind:this={dialogDescriptionEl}
            on:paste={(event) => handleLinkPreviewPaste(event, dialogDescriptionEl)}
          >{@html dialogDescription}</div>
        </div>
        <div class="pm-dialog-field">
          <label class="pm-label" for="pm-project-picker">{t('Team members on this project')}</label>
          <div class="pm-chips">
            {#each dialogMembers as member (member.userid)}
              <span class="pm-chip">
                {member.fullname}
                <button type="button" aria-label={`${t('Remove')} ${member.fullname}`} on:click={() => removeDialogMember(member.userid)}>&times;</button>
              </span>
            {/each}
          </div>
          <select id="pm-project-picker" class="form-control" on:change={(event) => { const value = (event.target as HTMLSelectElement).value; if (value) addDialogMember(Number(value)); (event.target as HTMLSelectElement).value = ''; }}>
            <option value="">+ {t('Add a member')}…</option>
            {#each teamMembers.filter(member => member.userid !== core.currentUserid && !dialogMembers.some(m => m.userid === member.userid)) as member (member.userid)}
              <option value={member.userid}>{member.fullname}</option>
            {/each}
          </select>
        </div>
        {#if editingProject}
          <div class="pm-dialog-field">
            <div class="d-flex align-items-center justify-content-between">
              <span class="pm-label mb-0">{t('Linked items')}</span>
              <button
                type="button"
                class="btn btn-ghost btn-sm"
                on:click={() => {
                  const panel = document.getElementById('favoritesPanel');
                  if (panel?.hasAttribute('hidden')) {
                    (document.querySelector('[data-action="toggle-sidepanel"][data-target="favorites"]') as HTMLElement | null)?.click();
                  }
                }}
              >
                <i class="fas fa-magnifying-glass fa-fw mr-1" aria-hidden="true"></i>{t('Open Search to link')}
              </button>
            </div>
            {#if loadingProjectEntityLinks}
              <p class="pm-muted small">{t('Loading')}…</p>
            {:else if projectEntityLinks.length === 0}
              <p class="pm-muted small">{t('No linked items yet.')}</p>
            {:else}
              <ul class="pm-entity-link-list">
                {#each projectEntityLinks as link (link.id)}
                  <li class="pm-entity-link">
                    {#if editingProjectWeblinkId === link.id}
                      <input
                        type="url"
                        class="form-control form-control-sm mr-1"
                        bind:value={editProjectWeblinkUrl}
                        aria-label={t('Web address')}
                      />
                      <input
                        type="text"
                        class="form-control form-control-sm mr-1"
                        bind:value={editProjectWeblinkLabel}
                        placeholder={t('Label (optional)')}
                        aria-label={t('Link label')}
                      />
                      <button type="button" class="btn btn-primary btn-sm mr-1" disabled={!editProjectWeblinkUrl.trim()} on:click={() => saveEditProjectWeblink(link)}>{t('Save')}</button>
                      <button type="button" class="btn btn-ghost btn-sm" on:click={cancelEditProjectWeblink}>{t('Cancel')}</button>
                    {:else}
                      {#if link.entity_type === 'weblink' && link.url && smbCore(link.url)}
                        <i class="fas fa-server fa-fw mr-1" aria-hidden="true"></i>
                        <span class="mr-auto text-break">{link.title}</span>
                        <a class="btn-unstyled mr-1" href={link.url} title={t('Open on Mac (smb://)')} aria-label={t('Open on Mac')}>
                          <i class="fab fa-apple fa-fw" aria-hidden="true"></i>
                        </a>
                        <button type="button" class="btn-unstyled mr-1" data-action="copy-unc-path" data-unc={uncPath(smbCore(link.url) ?? '')} title={t('Copy Windows path (paste into Explorer)')} aria-label={t('Copy Windows path')}>
                          <i class="fab fa-windows fa-fw" aria-hidden="true"></i>
                        </button>
                      {:else}
                        <span class="badge badge-info mr-1" title={entityTypeLabel(link.entity_type)} aria-label={entityTypeLabel(link.entity_type)}><i class="fas {entityTypeIcon(link.entity_type)} fa-fw" aria-hidden="true"></i></span>
                        {#if link.status_title}<span class="catstat-btn status-btn mr-1" style={statusBadgeStyle(link.status_color)} title={link.status_title} aria-label={link.status_title}><i class="fas fa-circle fa-fw" aria-hidden="true"></i></span>{/if}
                        <a class="mr-auto text-break" href={entityViewUrl(link)} target="_blank" rel="noreferrer noopener">{link.title}</a>
                      {/if}
                      <div class="pm-item-actions">
                        {#if link.entity_type === 'weblink'}
                          <button type="button" class="btn-unstyled pm-comment-delete" title={t('Edit')} aria-label={t('Edit')} on:click={() => startEditProjectWeblink(link)}>
                            <i class="fas fa-pen fa-fw" aria-hidden="true"></i>
                          </button>
                        {/if}
                        <button type="button" class="btn-unstyled pm-comment-delete" title={t('Remove')} aria-label={t('Remove')} on:click={() => removeProjectEntityLink(link)}>
                          <i class="fas fa-trash fa-fw" aria-hidden="true"></i>
                        </button>
                      </div>
                    {/if}
                  </li>
                {/each}
              </ul>
            {/if}
            <div class="d-flex pm-dialog-row">
              <input
                type="url"
                class="form-control"
                placeholder={t('https://… or smb://…')}
                bind:value={projectWeblinkUrl}
                aria-label={t('Web address')}
              />
              <input
                type="text"
                class="form-control ml-2"
                placeholder={t('Label (optional)')}
                bind:value={projectWeblinkLabel}
                aria-label={t('Link label')}
              />
              <button type="button" class="btn btn-secondary ml-2" disabled={addingProjectWeblink || !projectWeblinkUrl.trim()} on:click={addProjectWeblink}>{t('Add')}</button>
            </div>
          </div>
        {/if}
      </div>
      <div class="pm-dialog-footer">
        {#if editingProject}
          <button type="button" class="btn btn-danger-ghost mr-auto" disabled={savingProject} on:click={() => setProjectArchived(!editingProject.archived)}>
            {editingProject.archived ? t('Unarchive project') : t('Archive project')}
          </button>
        {/if}
        <button type="button" class="btn btn-ghost" on:click={closeProjectDialog}>{t('Cancel')}</button>
        <button type="button" class="btn btn-primary" disabled={savingProject || dialogName.trim() === ''} on:click={saveProject}>
          {editingProject ? t('Save changes') : t('Create project')}
        </button>
      </div>
    </div>
  </div>
{/if}

{#if duplicatingTask}
  <div class="pm-overlay" role="presentation" use:avoidSidebar on:click={(event) => { if (event.target === event.currentTarget) closeDuplicateDialog(); }}>
    <div class="pm-dialog" role="dialog" aria-modal="true" aria-labelledby="pmDuplicateTaskTitle">
      <div class="pm-dialog-header">
        <h4 id="pmDuplicateTaskTitle" class="mb-0">{t('Duplicate card')}</h4>
        <button type="button" class="pm-close-btn" on:click={closeDuplicateDialog} aria-label={t('Close')}>&times;</button>
      </div>
      <div class="pm-dialog-body">
        <p class="pm-muted small">{duplicatingTask.body}</p>
        <div class="pm-dialog-field">
          <label class="pm-label" for="pm-duplicate-project">{t('Project')}</label>
          <select id="pm-duplicate-project" class="form-control" bind:value={duplicateTargetProjectId}>
            <option value={null}>{t('Unfiled')}</option>
            {#each projectPickerOptions as project (project.id)}
              <option value={project.id}>{project.parent_id !== null ? `- ${project.name}` : project.name}</option>
            {/each}
          </select>
        </div>
      </div>
      <div class="pm-dialog-footer">
        <button type="button" class="btn btn-ghost" disabled={duplicatingTaskBusy} on:click={closeDuplicateDialog}>{t('Cancel')}</button>
        <button type="button" class="btn btn-primary" disabled={duplicatingTaskBusy} on:click={confirmDuplicateTask}>{t('Duplicate')}</button>
      </div>
    </div>
  </div>
{/if}

{#if linksSummaryOpen}
  <div class="pm-overlay" role="presentation" use:avoidSidebar on:click={(event) => { if (event.target === event.currentTarget) closeLinksSummary(); }}>
    <div class="pm-dialog pm-dialog-wide pm-dialog-links" role="dialog" aria-modal="true" aria-labelledby="pmLinksSummaryTitle">
      <div class="pm-dialog-header">
        <h4 id="pmLinksSummaryTitle" class="mb-0">
          {linksSummaryIncludeSubprojects ? t('All links in') : t('Links in')}
          {projects.find(p => p.id === linksSummaryProjectId)?.name ?? ''}
        </h4>
        <button type="button" class="pm-close-btn" on:click={closeLinksSummary} aria-label={t('Close')}>&times;</button>
      </div>
      <div class="pm-dialog-body">
        {#if loadingLinksSummary}
          <p class="pm-muted small mb-0">{t('Loading')}…</p>
        {:else if linksSummaryItems.length === 0}
          <p class="pm-muted small mb-0">
            {linksSummaryIncludeSubprojects
              ? t('No links yet in this project or its subprojects.')
              : t('No links yet in this subproject.')}
          </p>
        {:else}
          <ul class="pm-entity-link-list pm-links-summary-list">
            {#each linksSummaryGroups as group (group.key)}
              {@const item = group.item}
              <li class="pm-entity-link">
                <span class="badge badge-info mr-1" title={entityTypeLabel(item.entity_type)} aria-label={entityTypeLabel(item.entity_type)}><i class="fas {entityTypeIcon(item.entity_type)} fa-fw" aria-hidden="true"></i></span>
                {#if item.status_title}<span class="catstat-btn status-btn mr-1" style={statusBadgeStyle(item.status_color)} title={item.status_title} aria-label={item.status_title}><i class="fas fa-circle fa-fw" aria-hidden="true"></i></span>{/if}
                <a class="mr-auto text-break" href={entityViewUrl(item)} target="_blank" rel="noreferrer noopener">{item.title}</a>
                {#if group.cards.length === 1}
                  {@const card = group.cards[0]}
                  <div class="pm-link-cards">
                    <span class="pm-link-card">
                      {#if card.project_name}
                        <span class="badge badge-light" title={t('Project')}>
                          {#if card.project_parent_name}{card.project_parent_name} / {/if}{card.project_name}
                        </span>
                      {/if}
                      <button type="button" class="btn btn-ghost btn-sm" on:click={() => openTaskFromSummary(card.task_id)}>
                        <i class="fas fa-list-check fa-fw mr-1" aria-hidden="true"></i>{card.task_body}
                      </button>
                    </span>
                  </div>
                {:else}
                  <!-- linked from several cards: the count, and a list of them that opens below this row (one at a time) -->
                  <div class="pm-link-cards-menu" class:open={openLinksGroupKey === group.key}>
                    <button type="button" class="btn btn-ghost btn-sm" aria-expanded={openLinksGroupKey === group.key} on:click={() => openLinksGroupKey = openLinksGroupKey === group.key ? null : group.key}>
                      <i class="fas fa-list-check fa-fw mr-1" aria-hidden="true"></i>{group.cards.length} {t('cards')}
                      <i class="fas {openLinksGroupKey === group.key ? 'fa-caret-up' : 'fa-caret-down'} fa-fw ml-1" aria-hidden="true"></i>
                    </button>
                    {#if openLinksGroupKey === group.key}
                      <ul class="pm-link-cards-dropdown">
                        {#each group.cards as card (card.task_id)}
                          <li>
                            {#if card.project_name}
                              <span class="badge badge-light" title={t('Project')}>
                                {#if card.project_parent_name}{card.project_parent_name} / {/if}{card.project_name}
                              </span>
                            {/if}
                            <button type="button" class="btn btn-ghost btn-sm" on:click={() => openTaskFromSummary(card.task_id)}>{card.task_body}</button>
                          </li>
                        {/each}
                      </ul>
                    {/if}
                  </div>
                {/if}
              </li>
            {/each}
          </ul>
          {#if linksSummaryHasMore}
            <button type="button" class="btn btn-link btn-sm pm-load-more" on:click={loadMoreLinksSummary} disabled={loadingMoreLinksSummary}>
              {loadingMoreLinksSummary ? t('Loading') + '…' : t('Load more links')}
            </button>
          {/if}
        {/if}
      </div>
    </div>
  </div>
{/if}

{#if archivedModalOpen}
  <div class="pm-overlay" role="presentation" use:avoidSidebar on:click={(event) => { if (event.target === event.currentTarget) closeArchivedModal(); }}>
    <div class="pm-dialog" role="dialog" aria-modal="true" aria-labelledby="pmArchivedTitle">
      <div class="pm-dialog-header">
        <h4 id="pmArchivedTitle" class="mb-0">{t('Archived cards')}</h4>
        <button type="button" class="pm-close-btn" on:click={closeArchivedModal} aria-label={t('Close')}>&times;</button>
      </div>
      <div class="pm-dialog-body">
        {#if loadingArchived}
          <p class="pm-muted small mb-0">{t('Loading')}…</p>
        {:else if archivedTasks.length === 0}
          <p class="pm-muted small mb-0">{t('No archived cards.')}</p>
        {:else}
          <ul class="pm-entity-link-list">
            {#each archivedTasks as task (task.id)}
              <li class="pm-entity-link">
                <button type="button" class="btn-unstyled mr-auto text-break text-left" on:click={() => { closeArchivedModal(); openDetail(task); }}>
                  {task.body}
                </button>
                {#if task.project_name}
                  <span class="badge badge-light ml-2" title={t('Project')}>
                    {#if task.project_parent_name}{task.project_parent_name} / {/if}{task.project_name}
                  </span>
                {/if}
                <button type="button" class="btn btn-ghost btn-sm ml-2" on:click={() => unarchiveTask(task)}>
                  <i class="fas fa-box-open fa-fw mr-1" aria-hidden="true"></i>{t('Unarchive')}
                </button>
              </li>
            {/each}
          </ul>
        {/if}
      </div>
    </div>
  </div>
{/if}

{#if columnDialogOpen}
  <div class="pm-overlay" role="presentation" use:avoidSidebar on:click={(event) => { if (event.target === event.currentTarget) closeColumnDialog(); }}>
    <div class="pm-dialog" role="dialog" aria-modal="true" aria-labelledby="pmColumnDialogTitle">
      <div class="pm-dialog-header">
        <h4 id="pmColumnDialogTitle" class="mb-0">{t('Manage columns')}</h4>
        <button type="button" class="pm-close-btn" on:click={closeColumnDialog} aria-label={t('Close')}>&times;</button>
      </div>
      <div class="pm-dialog-body">
        <p class="pm-muted small mt-0">
          {activeProject ? t('Editing the columns for this project\'s board only.') : t('Editing the team\'s default columns, used by Unfiled and All projects, and by any project that hasn\'t customized its own yet.')}
        </p>
        <ul class="pm-column-manage-list">
          {#each sortedColumns(columns) as column (column.id)}
            <li class="pm-column-manage-row" class:pm-column-manage-row-hidden={column.hidden}>
              <input
                type="text"
                class="form-control"
                value={column.name}
                on:blur={(event) => renameColumn(column, (event.target as HTMLInputElement).value)}
              />
              <button type="button" class="btn-unstyled pm-icon-button" title={t('Move left')} aria-label={t('Move left')} disabled={!adjacentColumn(column, -1)} on:click={() => moveColumn(column, -1)}>
                <i class="fas fa-arrow-left fa-fw" aria-hidden="true"></i>
              </button>
              <button type="button" class="btn-unstyled pm-icon-button" title={t('Move right')} aria-label={t('Move right')} disabled={!adjacentColumn(column, 1)} on:click={() => moveColumn(column, 1)}>
                <i class="fas fa-arrow-right fa-fw" aria-hidden="true"></i>
              </button>
              <button type="button" class="btn-unstyled pm-icon-button" title={column.hidden ? t('Show on the board') : t('Hide from the board')} aria-label={column.hidden ? t('Show on the board') : t('Hide from the board')} on:click={() => toggleColumnHidden(column)}>
                <i class={`fas ${column.hidden ? 'fa-eye-slash' : 'fa-eye'} fa-fw`} aria-hidden="true"></i>
              </button>
              <button type="button" class="btn-unstyled pm-comment-delete" title={t('Delete')} aria-label={t('Delete')} disabled={columns.length <= 1} on:click={() => deleteColumn(column)}>
                <i class="fas fa-trash fa-fw" aria-hidden="true"></i>
              </button>
            </li>
          {/each}
        </ul>
        <div class="d-flex pm-dialog-row">
          <input
            type="text"
            class="form-control"
            placeholder={t('New column name…')}
            bind:value={newColumnName}
            maxlength="100"
            on:keydown={(event) => { if (event.key === 'Enter') { event.preventDefault(); void addColumn(); } }}
          />
          <button type="button" class="btn btn-secondary ml-2" disabled={addingColumn || !newColumnName.trim()} on:click={addColumn}>{t('Add')}</button>
        </div>
      </div>
      <div class="pm-dialog-footer">
        <button type="button" class="btn btn-primary" on:click={closeColumnDialog}>{t('Done')}</button>
      </div>
    </div>
  </div>
{/if}
