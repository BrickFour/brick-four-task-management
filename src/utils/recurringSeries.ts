import { Task } from '../types';

/**
 * A recurring task creates a new task for every repeat (a weekly task gives 4-5 tasks a month).
 * Lists show each series only once: the latest repeat, with how many repeats there were.
 */

export type SeriesTask = Task & {
  /** Repeats of this series in the list (1 for a normal task). */
  series_count?: number;
  /** Repeats of this series that started in the current month. */
  series_this_month?: number;
  /** Earlier repeats that are still not completed or cancelled. */
  series_open_earlier?: number;
};

/**
 * Identifies the series a task belongs to; null for a non-recurring task.
 * Group tasks: the container and each assignee's copy form separate series, so every
 * assignee still sees their own copy once.
 */
export function seriesKeyOf(t: Task): string | null {
  if (!t.is_recurring) return null;
  // First repeat: the series id is the task's own id (or, for an assignee's copy of a group
  // task, its container's id). Later repeats carry recurrence_series_id.
  const seriesId = t.recurrence_series_id || (t.parent_task_id ? t.parent_task_id : t.id);
  return t.parent_task_id ? `${seriesId}|${t.assigned_to_id}` : `${seriesId}|root`;
}

function startOf(t: Task): Date | null {
  const v = t.start_date || t.created_at;
  if (!v) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Keeps one entry per recurring series (in the position of its first member in `tasks`). */
export function collapseRecurring<T extends Task>(tasks: T[], now: Date = new Date()): Array<T & SeriesTask> {
  const groups = new Map<string, T[]>();
  for (const t of tasks) {
    const key = seriesKeyOf(t);
    if (key) (groups.get(key) || groups.set(key, []).get(key)!).push(t);
  }

  const emitted = new Set<string>();
  const out: Array<T & SeriesTask> = [];
  for (const t of tasks) {
    const key = seriesKeyOf(t);
    if (!key) {
      out.push(t);
      continue;
    }
    if (emitted.has(key)) continue;
    emitted.add(key);
    const members = groups.get(key)!;
    const latest = members.reduce((a, b) => ((b.recurrence_index || 0) > (a.recurrence_index || 0) ? b : a));
    const thisMonth = members.filter((m) => {
      const d = startOf(m);
      return d && d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth();
    }).length;
    const openEarlier = members.filter(
      (m) => m !== latest && m.status !== 'COMPLETED' && m.status !== 'CANCELLED'
    ).length;
    out.push({ ...latest, series_count: members.length, series_this_month: thisMonth, series_open_earlier: openEarlier });
  }
  return out;
}
