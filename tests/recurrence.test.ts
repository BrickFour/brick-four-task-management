/**
 * Recurring tasks: next occurrence is created on schedule, missed periods are skipped,
 * and a stopped series creates nothing further.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { tasksStore } from '../src/db/tasksStore';
import { dbStore } from '../src/db/prisma';
import { spawnDueRecurringTasks, setRecurrenceActive, findSeriesRoot } from '../src/jobs/recurrence';
import { Task } from '../src/types';

const ASSIGNER = 'usr-hemant-001';
const ASSIGNEE = 'usr-akshay-003';

function recurringTask(id: string, start: Date, pattern: 'DAILY' | 'WEEKLY' | 'MONTHLY', extra: Partial<Task> = {}): Task {
  return {
    id,
    title: `Recurring ${id}`,
    created_by_id: ASSIGNER,
    assigned_to_id: ASSIGNEE,
    parent_task_id: null,
    root_task_id: id,
    depth: 0,
    status: 'IN_PROGRESS',
    priority: 'HIGH',
    start_date: start.toISOString(),
    due_date: new Date(start.getTime() + 4 * 3600 * 1000).toISOString(),
    is_recurring: true,
    recurrence_pattern: pattern,
    recurrence_index: 0,
    recurrence_active: true,
    project_id: 'prj-test',
    submission_count: 0,
    last_submitted_at: null,
    first_submitted_at: null,
    is_overdue: false,
    overdue_since: null,
    completed_on_time: null,
    is_deleted: false,
    created_at: start.toISOString(),
    updated_at: start.toISOString(),
    ...extra,
  };
}

const occurrencesOf = (seriesId: string) =>
  Array.from(tasksStore.tasks.values()).filter((t) => t.id === seriesId || t.recurrence_series_id === seriesId);

describe('Recurring task occurrences', () => {
  beforeEach(() => {
    for (const id of Array.from(tasksStore.tasks.keys())) tasksStore.tasks.delete(id);
  });

  it('creates the next daily occurrence once its start time has arrived', async () => {
    const start = new Date('2026-12-10T09:00:00.000Z');
    tasksStore.tasks.set('tsk-daily', recurringTask('tsk-daily', start, 'DAILY'));

    // Not due yet: 23h after the first start
    expect(await spawnDueRecurringTasks(new Date('2026-12-11T08:00:00.000Z'))).toBe(0);

    expect(await spawnDueRecurringTasks(new Date('2026-12-11T09:30:00.000Z'))).toBe(1);
    const next = tasksStore.tasks.get('tsk-daily-r1')!;
    expect(next).toBeDefined();
    expect(next.status).toBe('TODO');
    expect(next.progress_percent).toBe(0);
    expect(next.recurrence_series_id).toBe('tsk-daily');
    expect(next.recurrence_index).toBe(1);
    expect(next.start_date).toBe('2026-12-11T09:00:00.000Z');
    expect(next.due_date).toBe('2026-12-11T13:00:00.000Z'); // same 4h window as the original
    expect(next.assigned_to_id).toBe(ASSIGNEE);
    expect(next.project_id).toBe('prj-test');

    // Running again in the same period doesn't duplicate it
    expect(await spawnDueRecurringTasks(new Date('2026-12-11T10:00:00.000Z'))).toBe(0);
    expect(occurrencesOf('tsk-daily')).toHaveLength(2);
  });

  it('skips missed periods instead of creating a backlog of copies', async () => {
    const start = new Date('2026-12-01T09:00:00.000Z');
    tasksStore.tasks.set('tsk-week', recurringTask('tsk-week', start, 'WEEKLY'));

    // On Dec 16 both the Dec 8 (index 1) and Dec 15 (index 2) repeats are past: only the latest is created.
    expect(await spawnDueRecurringTasks(new Date('2026-12-16T00:00:00.000Z'))).toBe(1);
    expect(tasksStore.tasks.has('tsk-week-r1')).toBe(false);
    expect(tasksStore.tasks.get('tsk-week-r2')?.start_date).toBe('2026-12-15T09:00:00.000Z');
  });

  it('creates nothing further once the series is stopped, and resumes when restarted', async () => {
    const start = new Date('2026-12-10T09:00:00.000Z');
    tasksStore.tasks.set('tsk-stop', recurringTask('tsk-stop', start, 'DAILY'));
    await spawnDueRecurringTasks(new Date('2026-12-11T09:30:00.000Z'));
    expect(occurrencesOf('tsk-stop')).toHaveLength(2);

    const admin = dbStore.users.get(ASSIGNER)!;
    const latest = tasksStore.tasks.get('tsk-stop-r1')!;
    const updated = setRecurrenceActive(findSeriesRoot(latest)!, false, admin);
    expect(updated).toBe(2); // both occurrences flagged
    expect(tasksStore.tasks.get('tsk-stop')!.recurrence_active).toBe(false);
    expect(tasksStore.tasks.get('tsk-stop-r1')!.recurrence_stopped_by_id).toBe(ASSIGNER);

    expect(await spawnDueRecurringTasks(new Date('2026-12-14T09:30:00.000Z'))).toBe(0);
    expect(occurrencesOf('tsk-stop')).toHaveLength(2);

    setRecurrenceActive(latest, true, admin);
    expect(await spawnDueRecurringTasks(new Date('2026-12-14T09:30:00.000Z'))).toBe(1);
    expect(tasksStore.tasks.has('tsk-stop-r4')).toBe(true);
  });

  it('repeats a group task with a fresh subtask for every employee', async () => {
    const start = new Date('2026-12-01T09:00:00.000Z');
    tasksStore.tasks.set('tsk-group', recurringTask('tsk-group', start, 'MONTHLY', { task_type: 'PROJECT', assigned_to_id: ASSIGNER }));
    tasksStore.tasks.set(
      'tsk-group-a',
      recurringTask('tsk-group-a', start, 'MONTHLY', { parent_task_id: 'tsk-group', root_task_id: 'tsk-group', depth: 1 })
    );
    tasksStore.tasks.set(
      'tsk-group-b',
      recurringTask('tsk-group-b', start, 'MONTHLY', {
        parent_task_id: 'tsk-group',
        root_task_id: 'tsk-group',
        depth: 1,
        assigned_to_id: 'usr-prajeet-033',
      })
    );

    // A child resolves to the group as its series root (used by the Stop button)
    expect(findSeriesRoot(tasksStore.tasks.get('tsk-group-a')!)!.id).toBe('tsk-group');

    expect(await spawnDueRecurringTasks(new Date('2027-01-01T10:00:00.000Z'))).toBe(1);
    const children = Array.from(tasksStore.tasks.values()).filter((t) => t.parent_task_id === 'tsk-group-r1');
    expect(children.map((c) => c.assigned_to_id).sort()).toEqual([ASSIGNEE, 'usr-prajeet-033'].sort());
    expect(children.every((c) => c.status === 'TODO' && c.root_task_id === 'tsk-group-r1')).toBe(true);
  });

  it('ignores tasks that are not recurring or were deleted', async () => {
    const start = new Date('2026-12-01T09:00:00.000Z');
    tasksStore.tasks.set('tsk-once', recurringTask('tsk-once', start, 'DAILY', { is_recurring: false }));
    tasksStore.tasks.set('tsk-gone', recurringTask('tsk-gone', start, 'DAILY', { is_deleted: true }));
    expect(await spawnDueRecurringTasks(new Date('2026-12-20T00:00:00.000Z'))).toBe(0);
  });
});
