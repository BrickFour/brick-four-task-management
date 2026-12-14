/**
 * One-off data changes requested in Dec 2026:
 *   1. Delete all November 2026 tasks — soft-delete any task created in November that still
 *      exists, and remove what was left behind by November tasks already deleted from the
 *      database (their auto-created to-dos + steps, reminders, checklist items, deadline
 *      calendar events and November notifications that point at a task that no longer exists).
 *   2. Org chart — deactivate Bhagyashree Patil, move Jyotsana Nikum directly under Hemant Sir,
 *      move Darshana Ghodake under Rahul Gaikwad.
 *
 * Dry run by default (prints what would change). Pass --apply to write.
 * Every document that is changed or removed is first saved to backups/<timestamp>.json.
 *
 *   node scripts/data-cleanup-2026-12.mjs          # dry run
 *   node scripts/data-cleanup-2026-12.mjs --apply  # make the changes
 *   add --only=org or --only=november to apply just one part
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { MongoClient } from 'mongodb';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
dotenv.config({ path: [path.join(root, '.env.local'), path.join(root, '.env')], quiet: true });

const APPLY = process.argv.includes('--apply');
const ONLY = (process.argv.find((a) => a.startsWith('--only=')) || '').slice('--only='.length);
if (ONLY && !['org', 'november'].includes(ONLY)) {
  console.error('--only must be "org" or "november"');
  process.exit(1);
}
const DO_NOVEMBER = !ONLY || ONLY === 'november';
const DO_ORG = !ONLY || ONLY === 'org';
const DB_NAME = 'brickfour_task_management';
const NOV_START = new Date('2026-11-01T00:00:00+05:30');
const NOV_END = new Date('2026-12-01T00:00:00+05:30');

const BHAGYASHREE = 'usr-bhagyashree-074';
const JYOTSANA = 'usr-jyotsana-012';
const DARSHANA = 'usr-darshana-073';
const HEMANT = 'usr-hemant-001';
const RAHUL = 'usr-rahul-072';

const inNovember = (d) => {
  if (!d) return false;
  const t = new Date(d).getTime();
  return t >= NOV_START.getTime() && t < NOV_END.getTime();
};

const uri = process.env.MONGODB_URI;
if (!uri) {
  console.error('MONGODB_URI is not set (.env / .env.local).');
  process.exit(1);
}

const client = new MongoClient(uri);
await client.connect();
const db = client.db(DB_NAME);
const col = (n) => db.collection(n);
const strip = (docs) => docs.map(({ _id, ...rest }) => rest);
const backup = {};
const remember = (key, docs) => {
  if (docs.length) backup[key] = (backup[key] || []).concat(strip(docs));
};

console.log(`${APPLY ? 'APPLYING' : 'DRY RUN'}${ONLY ? ` (only: ${ONLY})` : ''} against ${uri.replace(/\/\/[^@]*@/, '//****@')}\n`);

// ---------- 1. November tasks ----------
const allTasks = await col('tasks').find({}).toArray();
const novTasks = allTasks.filter((t) => !t.is_deleted && inNovember(t.created_at));
const novIds = new Set(novTasks.map((t) => t.id));
const liveTaskIds = new Set(allTasks.filter((t) => !t.is_deleted && !novIds.has(t.id)).map((t) => t.id));
const isGone = (taskId) => Boolean(taskId) && !liveTaskIds.has(taskId);

const todos = (await col('todos').find({ linked_task_id: { $nin: [null, ''] } }).toArray()).filter((t) =>
  isGone(t.linked_task_id)
);
const todoIds = todos.map((t) => t.id);
const steps = todoIds.length ? await col('todo_steps').find({ todo_id: { $in: todoIds } }).toArray() : [];
const reminders = (await col('reminders').find({}).toArray()).filter((r) => isGone(r.task_id));
const checklist = (await col('checklist_items').find({}).toArray()).filter((c) => isGone(c.task_id));
const events = (await col('calendar_events').find({ linked_task_id: { $nin: [null, ''] } }).toArray()).filter(
  (e) => isGone(e.linked_task_id) && e.event_type === 'DEADLINE'
);
const notifications = (await col('notifications').find({ task_id: { $nin: [null, ''] } }).toArray()).filter(
  (n) => isGone(n.task_id) && inNovember(n.created_at)
);

console.log('1. November tasks');
console.log(`   tasks created in November still present ...... ${novTasks.length} (soft-delete)`);
for (const t of novTasks) console.log(`      - ${t.title} [${t.status}]`);
console.log(`   to-dos linked to deleted tasks ............... ${todos.length} (+${steps.length} steps) (delete)`);
console.log(`   reminders for deleted tasks .................. ${reminders.length} (delete)`);
console.log(`   checklist items of deleted tasks ............. ${checklist.length} (delete)`);
console.log(`   deadline calendar events of deleted tasks .... ${events.length} (delete)`);
console.log(`   November notifications about deleted tasks ... ${notifications.length} (delete)`);

// ---------- 2. Org chart ----------
const users = await col('users').find({ id: { $in: [BHAGYASHREE, JYOTSANA, DARSHANA, HEMANT, RAHUL] } }).toArray();
const byId = new Map(users.map((u) => [u.id, u]));
for (const id of [JYOTSANA, DARSHANA, HEMANT, RAHUL]) {
  if (!byId.get(id)) throw new Error(`User ${id} not found — aborting`);
}
const bhagyashree = byId.get(BHAGYASHREE);
const bhagyashreeReports = await col('users').find({ manager_id: BHAGYASHREE, is_active: true }).toArray();
const bhagyashreeOpenTasks = allTasks.filter(
  (t) => !t.is_deleted && t.assigned_to_id === BHAGYASHREE && !['COMPLETED', 'CANCELLED'].includes(t.status)
);
if (bhagyashreeReports.length) {
  throw new Error(`Bhagyashree has ${bhagyashreeReports.length} active report(s) — reassign them first`);
}

console.log('\n2. Org chart');
console.log(
  `   Bhagyashree Patil: ${bhagyashree ? (bhagyashree.is_active ? 'active → deactivate' : 'already inactive') : 'not found'}`
);
if (bhagyashreeOpenTasks.length) {
  console.log(`      note: ${bhagyashreeOpenTasks.length} open task(s) still assigned to her:`);
  for (const t of bhagyashreeOpenTasks) console.log(`      - ${t.title} [${t.status}]`);
}
console.log(`   Jyotsana Nikum: manager ${byId.get(JYOTSANA).manager_id} → ${HEMANT}`);
console.log(`   Darshana Ghodake: manager ${byId.get(DARSHANA).manager_id} → ${RAHUL}`);

if (!APPLY) {
  console.log('\nDry run only. Re-run with --apply to make these changes.');
  await client.close();
  process.exit(0);
}

// ---------- backup ----------
if (DO_NOVEMBER) {
  remember('tasks', novTasks);
  remember('todos', todos);
  remember('todo_steps', steps);
  remember('reminders', reminders);
  remember('checklist_items', checklist);
  remember('calendar_events', events);
  remember('notifications', notifications);
}
if (DO_ORG) remember('users', users.filter((u) => [BHAGYASHREE, JYOTSANA, DARSHANA].includes(u.id)));
const backupDir = path.join(root, 'backups');
fs.mkdirSync(backupDir, { recursive: true });
const backupFile = path.join(backupDir, `data-cleanup-2026-12-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
fs.writeFileSync(backupFile, JSON.stringify(backup, null, 2));
console.log(`\nBackup written: ${backupFile}`);

// ---------- writes ----------
const now = new Date().toISOString();
const ids = (docs) => docs.map((d) => d.id);
const results = {};
if (DO_NOVEMBER) {
if (novTasks.length) {
  results.tasks = (await col('tasks').updateMany({ id: { $in: ids(novTasks) } }, { $set: { is_deleted: true, deleted_at: now, updated_at: now } })).modifiedCount;
}
if (todos.length) results.todos = (await col('todos').deleteMany({ id: { $in: todoIds } })).deletedCount;
if (steps.length) results.todo_steps = (await col('todo_steps').deleteMany({ id: { $in: ids(steps) } })).deletedCount;
if (reminders.length) results.reminders = (await col('reminders').deleteMany({ id: { $in: ids(reminders) } })).deletedCount;
if (checklist.length) results.checklist_items = (await col('checklist_items').deleteMany({ id: { $in: ids(checklist) } })).deletedCount;
if (events.length) {
  results.calendar_events = (await col('calendar_events').deleteMany({ id: { $in: ids(events) } })).deletedCount;
  await col('calendar_invitees').deleteMany({ event_id: { $in: ids(events) } });
}
if (notifications.length) results.notifications = (await col('notifications').deleteMany({ id: { $in: ids(notifications) } })).deletedCount;
}

if (DO_ORG) {
if (bhagyashree?.is_active) {
  await col('users').updateOne({ id: BHAGYASHREE }, { $set: { is_active: false, updated_at: new Date() } });
  await col('refresh_tokens').updateMany({ userId: BHAGYASHREE }, { $set: { isRevoked: true } });
  results.bhagyashree = 'deactivated';
}
await col('users').updateOne({ id: JYOTSANA }, { $set: { manager_id: HEMANT, updated_at: new Date() } });
await col('users').updateOne({ id: DARSHANA }, { $set: { manager_id: RAHUL, updated_at: new Date() } });
results.org = 'Jyotsana → Hemant Sir, Darshana → Rahul';
}

console.log('\nDone:', results);
await client.close();
