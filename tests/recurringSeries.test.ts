/**
 * Lists show a recurring series once (its latest repeat), not once per repeat.
 */

import { describe, it, expect } from 'vitest';
import { collapseRecurring } from '../src/utils/recurringSeries';
import { Task } from '../src/types';

const base = (over: Partial<Task>): Task =>
  ({
    title: 'Weekly report',
    created_by_id: 'boss',
    assigned_to_id: 'emp',
    depth: 0,
    status: 'TODO',
    priority: 'MEDIUM',
    is_recurring: true,
    recurrence_pattern: 'WEEKLY',
    submission_count: 0,
    last_submitted_at: null,
    first_submitted_at: null,
    is_overdue: false,
    overdue_since: null,
    completed_on_time: null,
    is_deleted: false,
    ...over,
  }) as Task;

describe('collapseRecurring', () => {
  const now = new Date('2026-12-28T10:00:00Z');

  it('shows a weekly series once, as its latest repeat, with this month’s count', () => {
    const tasks = [
      base({ id: 's1', recurrence_index: 0, start_date: '2026-12-01T09:00:00Z', status: 'COMPLETED' }),
      base({ id: 's1-r1', recurrence_series_id: 's1', recurrence_index: 1, start_date: '2026-12-08T09:00:00Z', status: 'COMPLETED' }),
      base({ id: 's1-r2', recurrence_series_id: 's1', recurrence_index: 2, start_date: '2026-12-15T09:00:00Z', status: 'IN_PROGRESS' }),
      base({ id: 's1-r3', recurrence_series_id: 's1', recurrence_index: 3, start_date: '2026-12-22T09:00:00Z' }),
      base({ id: 'other', is_recurring: false, title: 'One-off' }),
    ];
    const out = collapseRecurring(tasks, now);
    expect(out.map((t) => t.id)).toEqual(['s1-r3', 'other']);
    expect(out[0].series_count).toBe(4);
    expect(out[0].series_this_month).toBe(4);
    expect(out[0].series_open_earlier).toBe(1); // s1-r2 still in progress
  });

  it('keeps each assignee’s copy of a recurring group task as its own entry', () => {
    const tasks = [
      base({ id: 'g', task_type: 'PROJECT', assigned_to_id: 'boss', recurrence_index: 0 }),
      base({ id: 'g-a', parent_task_id: 'g', depth: 1, assigned_to_id: 'a', recurrence_index: 0 }),
      base({ id: 'g-b', parent_task_id: 'g', depth: 1, assigned_to_id: 'b', recurrence_index: 0 }),
      base({ id: 'g-r1', task_type: 'PROJECT', assigned_to_id: 'boss', recurrence_series_id: 'g', recurrence_index: 1 }),
      base({ id: 'g-r1-c0', parent_task_id: 'g-r1', depth: 1, assigned_to_id: 'a', recurrence_series_id: 'g', recurrence_index: 1 }),
      base({ id: 'g-r1-c1', parent_task_id: 'g-r1', depth: 1, assigned_to_id: 'b', recurrence_series_id: 'g', recurrence_index: 1 }),
    ];
    const ids = collapseRecurring(tasks, now).map((t) => t.id);
    expect(ids).toEqual(['g-r1', 'g-r1-c0', 'g-r1-c1']);
  });
});
