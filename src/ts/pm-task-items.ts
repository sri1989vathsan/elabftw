/**
 * Fork-only helpers shared by the Project Management board dialog, the to-do popup (Todolist.svelte)
 * and the Search side panel (FavoriteFilters.class.ts), so all three agree on what a step that is
 * "really" an experiment/resource looks like, and on which items a task already has.
 *
 * A step added with the Search panel's "Add as step" button has the body
 *   [label](elabftw-entity:type:id)
 * (see TodolistSteps::STEP_LINK_PATTERN on the PHP side, which must stay the same).
 */

export type StepEntityType = 'experiments' | 'items' | 'experiments_templates' | 'items_types';

export type StepEntityLink = { label: string; entityType: StepEntityType; entityId: number };

const STEP_LINK_PATTERN = /^\[(.+)\]\(elabftw-entity:([a-z_]+):(\d+)\)$/;
const STEP_ENTITY_TYPES: readonly string[] = ['experiments', 'items', 'experiments_templates', 'items_types'];

export function buildStepBody(label: string, entityType: string, entityId: number): string {
  return `[${label.replace(/([\\[\]])/g, '\\$1')}](elabftw-entity:${entityType}:${entityId})`;
}

export function parseStepEntityLink(body: string): StepEntityLink | null {
  const match = STEP_LINK_PATTERN.exec(body);
  if (!match || !STEP_ENTITY_TYPES.includes(match[2])) return null;
  return {
    label: match[1].replace(/\\([\\[\]])/g, '$1'),
    entityType: match[2] as StepEntityType,
    entityId: Number(match[3]),
  };
}

// Plain text for a step (aria-labels, lists without markup): the label of a pseudo-link, else the body.
export function stepPlainText(body: string): string {
  return parseStepEntityLink(body)?.label ?? body;
}

export function pmItemKey(entityType: string, entityId: number): string {
  return `${entityType}:${entityId}`;
}

export const PM_TASK_ITEMS_EVENT = 'elabftw:pm-task-items';

export type PmTaskItems = {
  // 0 is a card that is not saved yet (a draft)
  taskId: number;
  linked: string[];
  steps: string[];
};

// Tells the Search side panel what the open task has right now. Called from the dialogs' reactive
// state, so every add and delete, from any source, reaches the panel without separate dispatches.
export function publishPmTaskItems(
  taskId: number | null,
  links: ReadonlyArray<{ entity_type: string; entity_id: number | null }>,
  stepBodies: readonly string[],
): void {
  if (taskId === null) return;
  const detail: PmTaskItems = {
    taskId,
    linked: links.filter(link => link.entity_id !== null).map(link => pmItemKey(link.entity_type, link.entity_id as number)),
    steps: stepBodies.flatMap(body => {
      const parsed = parseStepEntityLink(body);
      return parsed ? [pmItemKey(parsed.entityType, parsed.entityId)] : [];
    }),
  };
  window.dispatchEvent(new CustomEvent(PM_TASK_ITEMS_EVENT, { detail }));
}
