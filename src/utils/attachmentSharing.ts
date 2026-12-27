import { Task } from '../types';

/**
 * Files on a task are also shown on every subtask delegated beneath it, so the person doing the
 * work gets all the documents. Anyone in the chain can stop a file from going further down:
 * their task's id is then stored in the file's `hidden_for_task_ids`.
 */
interface SharedFile {
  task_id: string;
  hidden_for_task_ids?: string[];
}

type GetTask = (id: string) => Task | undefined;

/** Ids of the tasks above this one, nearest first. Stops at a deleted or missing task. */
export function getAncestorIds(task: Task, getTask: GetTask): string[] {
  const ids: string[] = [];
  let parentId = task.parent_task_id;
  while (parentId && !ids.includes(parentId)) {
    const parent = getTask(parentId);
    if (!parent || parent.is_deleted) break;
    ids.push(parentId);
    parentId = parent.parent_task_id;
  }
  return ids;
}

/** True if a file uploaded on a task above `task` is passed down to it. */
export function isFilePassedDown(file: SharedFile, task: Task, getTask: GetTask): boolean {
  const ancestors = getAncestorIds(task, getTask);
  const sourceIndex = ancestors.indexOf(file.task_id);
  if (sourceIndex === -1) return false;
  // Hidden by the file's own task, or by any task between it and this one.
  return !ancestors.slice(0, sourceIndex + 1).some((id) => file.hidden_for_task_ids?.includes(id));
}
