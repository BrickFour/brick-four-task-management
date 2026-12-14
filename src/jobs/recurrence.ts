/**
 * Recurring task occurrences.
 *
 * A recurring task is a series: the task that was created with "recurring" switched on is
 * occurrence 0, and each repeat is a new task (recurrence_series_id = first task's id,
 * recurrence_index = 1, 2, ...). The job below creates the next occurrence once its start
 * time arrives, until someone stops the series (recurrence_active = false).
 *
 * Runs from more than one warm serverless instance at once, so every occurrence gets a
 * deterministic id (`<seriesId>-r<index>`): two instances creating the same occurrence
 * upsert the same Mongo document instead of creating duplicates.
 */

import { addDays, addMonths, addWeeks } from 'date-fns';
import { tasksStore } from '../db/tasksStore';
import { todosStore } from '../db/todosStore';
import { calendarStore } from '../db/calendarStore';
import { fetchTaskByIdFromMongo } from '../db/mongodb';
import { Task, User } from '../types';
import { notifyUser } from '../utils/notify';

type Pattern = 'DAILY' | 'WEEKLY' | 'MONTHLY';

function addPeriods(base: Date, pattern: Pattern, n: number): Date {
  switch (pattern) {
    case 'DAILY':
      return addDays(base, n);
    case 'WEEKLY':
      return addWeeks(base, n);
    case 'MONTHLY':
      return addMonths(base, n);
  }
}

function seriesIdOf(task: Task): string {
  return task.recurrence_series_id || task.id;
}

/** The top task of a recurring series that `task` belongs to (group-task children → container). */
export function findSeriesRoot(task: Task): Task | undefined {
  let cur: Task | undefined = task;
  while (cur && cur.parent_task_id) {
    const parent = tasksStore.tasks.get(cur.parent_task_id);
    if (!parent || parent.is_deleted || !parent.is_recurring || !cur.is_recurring) break;
    cur = parent;
  }
  return cur;
}

/** Every task in the series of `root` (all occurrences, plus their per-employee children). */
function tasksInSeries(seriesId: string): Task[] {
  const roots = Array.from(tasksStore.tasks.values()).filter(
    (t) => !t.is_deleted && !t.parent_task_id && (t.id === seriesId || t.recurrence_series_id === seriesId)
  );
  const rootIds = new Set(roots.map((r) => r.id));
  const children = Array.from(tasksStore.tasks.values()).filter(
    (t) => !t.is_deleted && t.is_recurring && t.parent_task_id && rootIds.has(t.parent_task_id)
  );
  return [...roots, ...children];
}

/** Stops (active=false) or resumes (active=true) a recurring series. Returns tasks updated. */
export function setRecurrenceActive(root: Task, active: boolean, actor: User): number {
  const nowIso = new Date().toISOString();
  const all = tasksInSeries(seriesIdOf(root));
  for (const t of all) {
    t.recurrence_active = active;
    t.recurrence_stopped_at = active ? null : nowIso;
    t.recurrence_stopped_by_id = active ? null : actor.id;
    t.updated_at = nowIso;
    tasksStore.tasks.set(t.id, t); // persists
  }
  return all.length;
}

function cloneForOccurrence(source: Task, id: string, overrides: Partial<Task>): Task {
  const nowIso = new Date().toISOString();
  return {
    ...source,
    id,
    status: 'TODO',
    progress_percent: 0,
    is_manual_progress: false,
    completed_at: null,
    completed_on_time: null,
    submitted_late: null,
    submission_count: 0,
    last_submitted_at: null,
    first_submitted_at: null,
    is_overdue: false,
    overdue_since: null,
    progress_info: undefined,
    checklist: undefined,
    delegated_to: undefined,
    watchers: undefined,
    created_at: nowIso,
    updated_at: nowIso,
    ...overrides,
  };
}

function copyChecklist(fromTaskId: string, toTaskId: string) {
  const items = Array.from(tasksStore.checklistItems.values())
    .filter((c) => c.task_id === fromTaskId)
    .sort((a, b) => a.position - b.position);
  const nowIso = new Date().toISOString();
  for (const item of items) {
    const newId = `${toTaskId}-cl${item.position}`;
    tasksStore.checklistItems.set(newId, {
      ...item,
      id: newId,
      task_id: toTaskId,
      is_done: false,
      created_at: nowIso,
      updated_at: nowIso,
    });
  }
}

function announce(task: Task) {
  calendarStore.syncTaskDeadlineEvent(task);
  try {
    todosStore.createTodo(task.assigned_to_id, {
      title: task.title,
      due_date: task.due_date,
      linked_task_id: task.id,
    });
  } catch (e) {
    console.error('[recurrence] Failed to create linked to-do:', e);
  }
  if (task.assigned_to_id !== task.created_by_id) {
    notifyUser(
      task.assigned_to_id,
      'Recurring Task: New Occurrence',
      `A new occurrence of "${task.title}" has been assigned to you.`,
      'TASK_ASSIGNED',
      task.id
    );
  }
}

let spawnInFlight = false;

/**
 * Creates the next occurrence of every active recurring series whose next start time has
 * arrived. If several periods were missed (e.g. the app was idle), only the most recent one
 * is created — a daily task doesn't flood someone with a backlog of copies.
 */
export async function spawnDueRecurringTasks(now: Date = new Date()): Promise<number> {
  if (spawnInFlight) return 0;
  spawnInFlight = true;
  let created = 0;
  try {
    const series = new Map<string, Task[]>();
    for (const t of tasksStore.tasks.values()) {
      if (t.is_deleted || !t.is_recurring || t.parent_task_id) continue;
      const sid = seriesIdOf(t);
      (series.get(sid) || series.set(sid, []).get(sid)!).push(t);
    }

    for (const [seriesId, occurrences] of series) {
      if (occurrences.some((o) => o.recurrence_active === false)) continue; // stopped

      const latest = occurrences.reduce((a, b) => ((b.recurrence_index || 0) > (a.recurrence_index || 0) ? b : a));
      const pattern = latest.recurrence_pattern as Pattern;
      if (!['DAILY', 'WEEKLY', 'MONTHLY'].includes(pattern)) continue;

      const first = occurrences.find((o) => o.id === seriesId) || latest;
      const anchor = new Date(first.start_date || first.created_at || now);
      if (Number.isNaN(anchor.getTime())) continue;

      let index = (latest.recurrence_index || 0) + 1;
      if (addPeriods(anchor, pattern, index) > now) continue; // not due yet
      while (addPeriods(anchor, pattern, index + 1) <= now) index++; // skip missed periods

      const newId = `${seriesId}-r${index}`;
      if (tasksStore.tasks.has(newId)) continue;
      const already = await fetchTaskByIdFromMongo(newId); // created by a sibling instance?
      if (already) {
        Map.prototype.set.call(tasksStore.tasks, newId, already);
        continue;
      }

      const start = addPeriods(anchor, pattern, index);
      const srcStart = new Date(latest.start_date || latest.created_at || now).getTime();
      const durationMs = latest.due_date ? Math.max(0, new Date(latest.due_date).getTime() - srcStart) : null;
      const due = durationMs !== null ? new Date(start.getTime() + durationMs) : null;

      const occurrence = cloneForOccurrence(latest, newId, {
        root_task_id: newId,
        parent_task_id: null,
        depth: 0,
        start_date: start.toISOString(),
        due_date: due ? due.toISOString() : null,
        recurrence_series_id: seriesId,
        recurrence_index: index,
        recurrence_active: true,
        recurrence_stopped_at: null,
        recurrence_stopped_by_id: null,
      });
      tasksStore.tasks.set(newId, occurrence);
      copyChecklist(latest.id, newId);
      created++;

      if (occurrence.task_type === 'PROJECT') {
        // Group task: one fresh subtask per employee, like at creation time.
        const children = Array.from(tasksStore.tasks.values())
          .filter((c) => !c.is_deleted && c.is_recurring && c.parent_task_id === latest.id)
          .sort((a, b) => a.assigned_to_id.localeCompare(b.assigned_to_id));
        children.forEach((child, n) => {
          const childId = `${newId}-c${n}`;
          const childTask = cloneForOccurrence(child, childId, {
            parent_task_id: newId,
            root_task_id: newId,
            depth: 1,
            start_date: occurrence.start_date,
            due_date: occurrence.due_date,
            recurrence_series_id: seriesId,
            recurrence_index: index,
            recurrence_active: true,
          });
          tasksStore.tasks.set(childId, childTask);
          copyChecklist(child.id, childId);
          announce(childTask);
        });
        calendarStore.syncTaskDeadlineEvent(occurrence);
      } else {
        announce(occurrence);
      }

      tasksStore.activityLogs.unshift({
        id: 'act-' + Date.now() + '-' + Math.random().toString(36).substring(2, 6),
        task_id: newId,
        task_title: occurrence.title,
        user_id: 'SYSTEM',
        user_name: 'SYSTEM',
        action: 'RECURRING_OCCURRENCE_CREATED',
        field_name: 'recurrence',
        new_value: `Occurrence #${index + 1} (${pattern})`,
        created_at: new Date().toISOString(),
      });
    }
  } catch (err) {
    console.error('[recurrence] Spawn error:', err);
  } finally {
    spawnInFlight = false;
  }
  return created;
}
