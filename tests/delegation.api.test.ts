import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Server } from 'http';
import type { AddressInfo } from 'net';
import type { Task, User } from '../src/types';

/** Drives the real API in memory: nothing here connects to MongoDB. */
describe('delegation chain: files and deleting (API)', () => {
  let server: Server;
  let base = '';
  const tokens: Record<string, string> = {};

  beforeAll(async () => {
    vi.stubEnv('VERCEL', '1'); // import the app without starting the real server
    vi.stubEnv('MONGODB_URI', '');
    vi.stubEnv('NODE_ENV', 'test');
    const { createApp } = await import('../server');
    const { dbStore } = await import('../src/db/prisma');
    const { tasksStore } = await import('../src/db/tasksStore');
    const { signAccessToken } = await import('../src/utils/jwt');

    ['boss', 'head', 'worker', 'last', 'outsider'].forEach((id, level) => {
      const user = {
        id, name: id, email: `${id}@test.local`, role: 'EXECUTIVE', hierarchy_level: level + 1,
        manager_id: null, is_active: true, department: 'Test', designation: '',
      } as unknown as User;
      dbStore.users.set(id, user);
      tokens[id] = signAccessToken({ userId: id, email: user.email, role: user.role, hierarchy_level: level + 1 } as any);
    });
    const mk = (id: string, by: string, to: string, parent: string | null) =>
      tasksStore.tasks.set(id, {
        id, title: 'task', created_by_id: by, assigned_to_id: to, parent_task_id: parent, root_task_id: 'tsk-a',
        depth: 0, status: 'TODO', priority: 'HIGH', is_recurring: false, is_deleted: false, task_type: 'TASK',
      } as unknown as Task);
    mk('tsk-a', 'boss', 'head', null);
    mk('tsk-b', 'head', 'worker', 'tsk-a');
    mk('tsk-c', 'worker', 'last', 'tsk-b');

    server = createApp().listen(0);
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
  }, 60_000);

  afterAll(() => {
    server?.close();
    vi.unstubAllEnvs();
  });

  const call = (who: string, url: string, init: RequestInit = {}) =>
    fetch(base + url, { ...init, headers: { ...(init.headers || {}), Authorization: `Bearer ${tokens[who]}` } });
  const upload = async (who: string, taskId: string, name: string) => {
    const form = new FormData();
    form.append('files', new Blob([name], { type: 'text/plain' }), name);
    const res = await call(who, `/tasks/${taskId}/attachments`, { method: 'POST', body: form });
    expect(res.status).toBe(201);
    return (await res.json()).data[0].id as string;
  };
  const inherited = async (who: string, taskId: string) =>
    (await (await call(who, `/tasks/${taskId}/parent-attachments`)).json()).data.map((a: any) => a.file_name).sort();
  const setHidden = (who: string, attId: string, task_id: string, hidden: boolean) =>
    call(who, `/attachments/${attId}/subtask-visibility`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ task_id, hidden }),
    });

  it('shares, removes, gives back and deletes files down the chain', async () => {
    const bossFile = await upload('boss', 'tsk-a', 'boss.txt');
    const headFile = await upload('head', 'tsk-a', 'head.txt');

    // Every level below sees and opens both files
    expect(await inherited('worker', 'tsk-b')).toEqual(['boss.txt', 'head.txt']);
    expect(await inherited('last', 'tsk-c')).toEqual(['boss.txt', 'head.txt']);
    const opened = await call('worker', `/attachments/${bossFile}/download?via=tsk-b`);
    expect(opened.status).toBe(200);
    expect(await opened.text()).toBe('boss.txt');

    // Outsiders can neither list, open, nor borrow someone else's subtask
    expect((await call('outsider', '/tasks/tsk-b/parent-attachments')).status).toBe(403);
    expect((await call('outsider', `/attachments/${bossFile}/download?via=tsk-b`)).status).toBe(403);
    // The worker cannot change sharing on the task above
    expect((await setHidden('worker', bossFile, 'tsk-a', true)).status).toBe(403);

    // The middle person removes the boss's file: gone below, still there for boss and head
    expect((await setHidden('head', bossFile, 'tsk-a', true)).status).toBe(200);
    expect(await inherited('worker', 'tsk-b')).toEqual(['head.txt']);
    expect(await inherited('last', 'tsk-c')).toEqual(['head.txt']);
    expect((await call('worker', `/attachments/${bossFile}/download?via=tsk-b`)).status).toBe(403);
    expect((await call('boss', `/attachments/${bossFile}/download`)).status).toBe(200);

    // Given back; then the worker removes it only for the level below them
    await setHidden('head', bossFile, 'tsk-a', false);
    expect((await setHidden('worker', bossFile, 'tsk-b', true)).status).toBe(200);
    expect(await inherited('worker', 'tsk-b')).toEqual(['boss.txt', 'head.txt']);
    expect(await inherited('last', 'tsk-c')).toEqual(['head.txt']);

    // Deleting your own file removes it for everyone
    expect((await call('head', `/attachments/${headFile}`, { method: 'DELETE' })).status).toBe(200);
    expect(await inherited('worker', 'tsk-b')).toEqual(['boss.txt']);
    await call('boss', `/attachments/${bossFile}`, { method: 'DELETE' });
  });

  it('lets only assigners in the chain delete a task, never someone who is only the assignee', async () => {
    const canDelete = async (who: string, id: string) => (await (await call(who, `/tasks/${id}`)).json()).data.can_delete;
    // tsk-a: boss -> head, tsk-b: head -> worker
    expect(await canDelete('boss', 'tsk-a')).toBe(true);
    expect(await canDelete('head', 'tsk-a')).toBe(false);
    expect(await canDelete('boss', 'tsk-b')).toBe(true);
    expect(await canDelete('head', 'tsk-b')).toBe(true);
    expect(await canDelete('worker', 'tsk-b')).toBe(false);

    const del = async (who: string, id: string) => (await call(who, `/tasks/${id}`, { method: 'DELETE' })).status;
    expect(await del('head', 'tsk-a')).toBe(403);
    expect(await del('worker', 'tsk-b')).toBe(403);
    expect(await del('outsider', 'tsk-b')).toBe(403);
    expect(await del('head', 'tsk-b')).toBe(200); // takes tsk-c with it
    expect((await call('last', '/tasks/tsk-c')).status).toBe(404);
    expect(await del('boss', 'tsk-a')).toBe(200);
  });
});
