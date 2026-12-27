import { describe, expect, it } from 'vitest';
import { isFilePassedDown } from '../src/utils/attachmentSharing';
import { Task } from '../src/types';

const mk = (id: string, parent_task_id: string | null, extra: Partial<Task> = {}) =>
  ({ id, parent_task_id, is_deleted: false, ...extra }) as Task;

describe('files passed down to delegated subtasks', () => {
  // top -> mid -> low, plus a sibling of mid
  const tasks = new Map([mk('top', null), mk('mid', 'top'), mk('low', 'mid'), mk('sib', 'top')].map((t) => [t.id, t]));
  const getTask = (id: string) => tasks.get(id);
  const t = (id: string) => tasks.get(id)!;

  it('shows a file on every level below it', () => {
    expect(isFilePassedDown({ task_id: 'top' }, t('mid'), getTask)).toBe(true);
    expect(isFilePassedDown({ task_id: 'top' }, t('low'), getTask)).toBe(true);
  });

  it('never shows files upward, sideways, or as inherited on their own task', () => {
    expect(isFilePassedDown({ task_id: 'low' }, t('mid'), getTask)).toBe(false);
    expect(isFilePassedDown({ task_id: 'mid' }, t('sib'), getTask)).toBe(false);
    expect(isFilePassedDown({ task_id: 'top' }, t('top'), getTask)).toBe(false);
  });

  it('stops at the level where someone removed it, and only below that level', () => {
    const file = { task_id: 'top', hidden_for_task_ids: ['mid'] };
    expect(isFilePassedDown(file, t('mid'), getTask)).toBe(true);
    expect(isFilePassedDown(file, t('low'), getTask)).toBe(false);
    expect(isFilePassedDown(file, t('sib'), getTask)).toBe(true);
    expect(isFilePassedDown({ task_id: 'top', hidden_for_task_ids: ['top'] }, t('low'), getTask)).toBe(false);
  });

  it('does not pass files through a deleted task', () => {
    const m = new Map(tasks);
    m.set('mid', mk('mid', 'top', { is_deleted: true }));
    expect(isFilePassedDown({ task_id: 'top' }, t('low'), (id) => m.get(id))).toBe(false);
  });
});
