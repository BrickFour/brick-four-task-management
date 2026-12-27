/**
 * MongoDB Atlas Database Integration for BrickFour Task Management System
 * Connection URI: MONGODB_URI="mongodb+srv://adityasuryawanshisyncai_db_user:2fTW71yhC4N1Topv@cluster0.l5gdk5v.mongodb.net/?retryWrites=true&w=majority"
 * Database: brickfour_task_management
 */

import { MongoClient, Db, Collection } from 'mongodb';
import { dbStore, RefreshTokenRecord } from './prisma';
import {
  tasksStore,
  ActivityLogItem,
  NotificationItem,
  ReminderItem,
  PushSubscriptionRecord,
} from './tasksStore';
import { todosStore } from './todosStore';
import { projectsStore } from './projectsStore';
import { calendarStore, EventInviteeRecord } from './calendarStore';
import { AttachmentRecord } from './attachmentsStore';
import { Task, TaskChecklistItem, User, TodoItem, TodoList, TodoStep, CalendarEventModel, Project } from '../types';

export const MONGODB_DEFAULT_URI =
  'mongodb+srv://adityasuryawanshisyncai_db_user:2fTW71yhC4N1Topv@cluster0.l5gdk5v.mongodb.net/?retryWrites=true&w=majority';

export const DB_NAME = 'brickfour_task_management';

let client: MongoClient | null = null;
let db: Db | null = null;
let isConnected = false;

// Collections
export let usersCol: Collection<User> | null = null;
export let tasksCol: Collection<Task> | null = null;
export let checklistCol: Collection<TaskChecklistItem> | null = null;
export let activityLogsCol: Collection<ActivityLogItem> | null = null;
export let notificationsCol: Collection<NotificationItem> | null = null;
export let remindersCol: Collection<ReminderItem> | null = null;
export let todosCol: Collection<TodoItem> | null = null;
export let todoListsCol: Collection<TodoList> | null = null;
export let todoStepsCol: Collection<TodoStep> | null = null;
export let eventsCol: Collection<CalendarEventModel> | null = null;
export let inviteesCol: Collection<EventInviteeRecord> | null = null;
export let conversationsCol: Collection<any> | null = null;
export let messagesCol: Collection<any> | null = null;
export let refreshTokensCol: Collection<RefreshTokenRecord> | null = null;
export let resetTokensCol: Collection<any> | null = null;
export let commentsCol: Collection<any> | null = null;
export let pushSubscriptionsCol: Collection<PushSubscriptionRecord> | null = null;
export let attachmentsCol: Collection<any> | null = null;
export let projectsCol: Collection<Project> | null = null;

export function getMongoDb(): Db | null {
  return db;
}

export function isMongoConnected(): boolean {
  return isConnected;
}

/**
 * Initialize MongoDB connection, ensure collections, create indexes, and synchronize data
 */
export async function initMongoDB(): Promise<void> {
  const uri = process.env.MONGODB_URI || MONGODB_DEFAULT_URI;
  console.log(`[MongoDB] Connecting to MongoDB Atlas cluster at: ${uri.replace(/:[^:@]+@/, ':****@')}`);

  // Shared-tier Atlas clusters briefly reject connections (including with transient
  // "bad auth : authentication failed") during failovers, maintenance, or when near their
  // connection cap. A single attempt turned one of those blips into a cold instance stuck in
  // degraded/in-memory mode until it recycled. Retry a few times with backoff, and verify the
  // connection with a ping before trusting it, so a momentary hiccup self-heals.
  const MAX_ATTEMPTS = 4;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      client = new MongoClient(uri, {
        connectTimeoutMS: 10000,
        serverSelectionTimeoutMS: 10000,
        retryWrites: true,
        retryReads: true,
        maxPoolSize: 10,
      });

      await client.connect();
      // Confirms auth + reachability before we mark the DB as connected — a bare connect() can
      // resolve before the first real command reveals an auth/failover problem.
      await client.db(DB_NAME).command({ ping: 1 });
      db = client.db(DB_NAME);
      isConnected = true;
      console.log(`[MongoDB] Connected successfully to database: '${DB_NAME}' (attempt ${attempt}/${MAX_ATTEMPTS})`);

      // Assign collections
      usersCol = db.collection<User>('users');
      tasksCol = db.collection<Task>('tasks');
      checklistCol = db.collection<TaskChecklistItem>('checklist_items');
      activityLogsCol = db.collection<ActivityLogItem>('activity_logs');
      notificationsCol = db.collection<NotificationItem>('notifications');
      remindersCol = db.collection<ReminderItem>('reminders');
      todosCol = db.collection<TodoItem>('todos');
      todoListsCol = db.collection<TodoList>('todo_lists');
      todoStepsCol = db.collection<TodoStep>('todo_steps');
      eventsCol = db.collection<CalendarEventModel>('calendar_events');
      inviteesCol = db.collection<EventInviteeRecord>('calendar_invitees');
      conversationsCol = db.collection<any>('conversations');
      messagesCol = db.collection<any>('messages');
      refreshTokensCol = db.collection<RefreshTokenRecord>('refresh_tokens');
      resetTokensCol = db.collection<any>('reset_tokens');
      commentsCol = db.collection<any>('task_comments');
      pushSubscriptionsCol = db.collection<PushSubscriptionRecord>('push_subscriptions');
      attachmentsCol = db.collection<any>('attachments');
      projectsCol = db.collection<Project>('projects');

      // Create Indexes for high performance
      await createCollectionIndexes();

      // Sync seed and existing data between MongoDB and Stores
      await syncInitialData();

      console.log(`[MongoDB] All collections initialized and synchronized with MongoDB Atlas.`);
      return; // success — stop retrying
    } catch (error: any) {
      isConnected = false;
      try {
        await client?.close();
      } catch {
        /* ignore close errors */
      }
      client = null;
      console.error(
        `[MongoDB] Connection attempt ${attempt}/${MAX_ATTEMPTS} failed:`,
        error?.message || error
      );
      if (attempt === MAX_ATTEMPTS) {
        console.warn('[MongoDB] All connection attempts failed — falling back to in-memory store.');
        return;
      }
      // Exponential-ish backoff before the next attempt (1.5s, 3s, 4.5s).
      await new Promise((resolve) => setTimeout(resolve, attempt * 1500));
    }
  }
}

/**
 * Create indexes on collections
 */
async function createCollectionIndexes() {
  if (!db) return;
  // Every one of these is an independent round-trip to Atlas; running them one at a time
  // added 2-3+ seconds to EVERY cold start on Vercel (the exact "first click after idle is
  // slow" delay) before a single real request was even served. They don't depend on each
  // other, so firing them all at once and waiting for the whole batch is the same end
  // state in a fraction of the time.
  const indexJobs: Promise<any>[] = [
    usersCol?.createIndex({ id: 1 }, { unique: true }),
    usersCol?.createIndex({ email: 1 }, { unique: true }),
    usersCol?.createIndex({ department: 1 }),
    usersCol?.createIndex({ manager_id: 1 }),

    tasksCol?.createIndex({ id: 1 }, { unique: true }),
    tasksCol?.createIndex({ assigned_to_id: 1 }),
    tasksCol?.createIndex({ created_by_id: 1 }),
    tasksCol?.createIndex({ status: 1 }),
    tasksCol?.createIndex({ parent_task_id: 1 }),

    checklistCol?.createIndex({ id: 1 }, { unique: true }),
    checklistCol?.createIndex({ task_id: 1 }),

    activityLogsCol?.createIndex({ id: 1 }, { unique: true }),
    activityLogsCol?.createIndex({ task_id: 1 }),
    activityLogsCol?.createIndex({ created_at: -1 }),

    notificationsCol?.createIndex({ id: 1 }, { unique: true }),
    notificationsCol?.createIndex({ user_id: 1, is_read: 1 }),

    todosCol?.createIndex({ id: 1 }, { unique: true }),
    todosCol?.createIndex({ owner_id: 1 }),

    todoStepsCol?.createIndex({ id: 1 }, { unique: true }),
    todoStepsCol?.createIndex({ todo_id: 1 }),

    eventsCol?.createIndex({ id: 1 }, { unique: true }),
    eventsCol?.createIndex({ created_by: 1 }),

    inviteesCol?.createIndex({ id: 1 }, { unique: true }),
    inviteesCol?.createIndex({ event_id: 1 }),

    conversationsCol?.createIndex({ id: 1 }, { unique: true }),
    messagesCol?.createIndex({ id: 1 }, { unique: true }),
    messagesCol?.createIndex({ conversationId: 1, created_at: 1 }),

    refreshTokensCol?.createIndex({ token: 1 }, { unique: true }),

    resetTokensCol?.createIndex({ token: 1 }, { unique: true }),
    // TTL index: Mongo auto-removes a reset token once its expiresAt has passed (within ~60s).
    resetTokensCol?.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),

    commentsCol?.createIndex({ id: 1 }, { unique: true }),
    commentsCol?.createIndex({ task_id: 1 }),

    pushSubscriptionsCol?.createIndex({ endpoint: 1 }, { unique: true }),
    pushSubscriptionsCol?.createIndex({ user_id: 1 }),

    attachmentsCol?.createIndex({ id: 1 }, { unique: true }),
    attachmentsCol?.createIndex({ task_id: 1 }),

    projectsCol?.createIndex({ id: 1 }, { unique: true }),
    tasksCol?.createIndex({ project_id: 1 }),
  ].filter(Boolean) as Promise<any>[];

  const results = await Promise.allSettled(indexJobs);
  const failed = results.filter((r) => r.status === 'rejected');
  if (failed.length > 0) {
    console.warn('[MongoDB] Index creation notice:', failed.map((r: any) => r.reason?.message || r.reason));
  }
}

// A record created on THIS instance moments ago may not have reached Mongo yet (persistence is
// fire-and-forget), so it must not be pruned just because the read below didn't see it.
const PRUNE_GRACE_MS = 2 * 60 * 1000;

function isOlderThanGrace(record: any): boolean {
  const created = record?.created_at ? new Date(record.created_at).getTime() : NaN;
  // No/invalid created_at: treat as old (it can't be a write still in flight from this request).
  return Number.isNaN(created) || Date.now() - created > PRUNE_GRACE_MS;
}

/**
 * Drops in-memory records whose id is no longer in Mongo. Without this, a warm serverless
 * instance kept serving records that were deleted straight from the database (e.g. the
 * November task cleanup) until it happened to cold-start, and could even write them back to
 * Mongo the next time it touched them. Uses Map.prototype.delete to bypass persistence hooks.
 */
function pruneMissing<V>(map: Map<string, V>, presentIds: Set<string>) {
  for (const [id, record] of Array.from(map.entries())) {
    if (!presentIds.has(id) && isOlderThanGrace(record)) {
      Map.prototype.delete.call(map, id);
    }
  }
}

/**
 * Loads tasks/checklist/activity/notifications/todos/calendar from MongoDB into the
 * in-memory stores. Used both at cold start and periodically (see resyncIfStale below) to
 * pull in data written by OTHER warm serverless instances — each Vercel lambda instance
 * hydrates its own in-memory copy once at cold start and otherwise never sees writes made
 * by a sibling instance, which is what caused tasks/notifications/calendar events created
 * on one instance to be invisible on requests routed to another.
 *
 * Uses the base Map/Array methods (bypassing the PersistedMap/PersistedArray write-through
 * hooks) since this data was just read from Mongo and re-persisting it would be a redundant
 * write; the array instances are mutated in place (not reassigned) so their persistence
 * hooks stay intact for later live writes from this same instance.
 */
async function loadVolatileCollectionsFromMongo() {
  // Each of these loads a different collection into a different in-memory store, so none
  // of them depend on each other — running them one after another (the original shape of
  // this function) serialized ~9 collection scans into a single request's latency. Firing
  // them together cuts that down to however long the SLOWEST one takes, instead of the sum.
  await Promise.all([
    // USERS — an edit (department, reporting manager, role, deactivation, subordinate
    // reassignment) made on one serverless instance must be visible to every other
    // instance, not just the one that handled the request; previously users were only
    // ever loaded once at cold start.
    (async () => {
      if (!usersCol) return;
      const userCount = await usersCol.countDocuments();
      if (userCount > 0) {
        const mongoUsers = await usersCol.find({}).toArray();
        for (const u of mongoUsers) {
          const { _id, ...cleanUser } = u as any;
          dbStore.users.set(cleanUser.id, cleanUser);
        }
      }
    })(),

    // TASKS
    (async () => {
      if (!tasksCol) return;
      const mongoTasks = await tasksCol.find({}).toArray();
      const ids = new Set<string>();
      for (const t of mongoTasks) {
        const { _id, ...cleanTask } = t as any;
        ids.add(cleanTask.id);
        Map.prototype.set.call(tasksStore.tasks, cleanTask.id, cleanTask);
      }
      pruneMissing(tasksStore.tasks, ids);
    })(),

    // CHECKLIST ITEMS
    (async () => {
      if (!checklistCol) return;
      const items = await checklistCol.find({}).toArray();
      const ids = new Set<string>();
      for (const item of items) {
        const { _id, ...cleanItem } = item as any;
        ids.add(cleanItem.id);
        Map.prototype.set.call(tasksStore.checklistItems, cleanItem.id, cleanItem);
      }
      pruneMissing(tasksStore.checklistItems, ids);
    })(),

    // ACTIVITY LOGS
    (async () => {
      if (!activityLogsCol) return;
      const count = await activityLogsCol.countDocuments();
      if (count > 0) {
        const logs = await activityLogsCol.find({}).sort({ created_at: -1 }).limit(500).toArray();
        const clean = logs.map((l: any) => {
          const { _id, ...rest } = l;
          return rest;
        });
        tasksStore.activityLogs.length = 0;
        Array.prototype.push.apply(tasksStore.activityLogs, clean);
      }
    })(),

    // NOTIFICATIONS
    (async () => {
      if (!notificationsCol) return;
      const count = await notificationsCol.countDocuments();
      if (count > 0) {
        const notifs = await notificationsCol.find({}).sort({ created_at: -1 }).limit(200).toArray();
        const clean = notifs.map((n: any) => {
          const { _id, ...rest } = n;
          return rest;
        });
        tasksStore.notifications.length = 0;
        Array.prototype.push.apply(tasksStore.notifications, clean);
      }
    })(),

    // REMINDERS
    (async () => {
      if (!remindersCol) return;
      const count = await remindersCol.countDocuments();
      if (count > 0) {
        const rems = await remindersCol.find({}).toArray();
        const clean = rems.map((r: any) => {
          const { _id, ...rest } = r;
          return rest;
        });
        tasksStore.reminders.length = 0;
        Array.prototype.push.apply(tasksStore.reminders, clean);
      }
    })(),

    // TODOS, TODO LISTS & STEPS
    (async () => {
      if (todosCol) {
        const todos = await todosCol.find({}).toArray();
        const ids = new Set<string>();
        for (const todo of todos) {
          const { _id, ...clean } = todo as any;
          ids.add(clean.id);
          todosStore.todos.set(clean.id, clean);
        }
        pruneMissing(todosStore.todos, ids);
      }
      if (todoListsCol) {
        const lists = await todoListsCol.find({}).toArray();
        for (const l of lists) {
          const { _id, ...clean } = l as any;
          todosStore.todoLists.set(clean.id, clean);
        }
      }
      if (todoStepsCol) {
        const steps = await todoStepsCol.find({}).toArray();
        for (const s of steps) {
          const { _id, ...clean } = s as any;
          todosStore.todoSteps.set(clean.id, clean);
        }
      }
    })(),

    // CALENDAR EVENTS & INVITEES
    (async () => {
      if (eventsCol) {
        const count = await eventsCol.countDocuments();
        if (count > 0) {
          const evts = await eventsCol.find({}).toArray();
          for (const evt of evts) {
            const { _id, ...clean } = evt as any;
            calendarStore.events.set(clean.id, clean);
          }
        }
      }
      if (inviteesCol) {
        const invs = await inviteesCol.find({}).toArray();
        for (const inv of invs) {
          const { _id, ...clean } = inv as any;
          calendarStore.invitees.set(clean.id, clean);
        }
      }
    })(),

    // PROJECTS
    (async () => {
      if (!projectsCol) return;
      const projects = await projectsCol.find({}).toArray();
      const ids = new Set<string>();
      for (const p of projects) {
        const { _id, ...clean } = p as any;
        ids.add(clean.id);
        Map.prototype.set.call(projectsStore.projects, clean.id, clean);
      }
      pruneMissing(projectsStore.projects, ids);
    })(),

    // PUSH SUBSCRIPTIONS — a device that subscribed via a request handled by one serverless
    // instance must still be reachable when the overdue-sweep/reminder cron fires on another.
    (async () => {
      if (!pushSubscriptionsCol) return;
      const subs = await pushSubscriptionsCol.find({}).toArray();
      for (const s of subs) {
        const { _id, ...clean } = s as any;
        Map.prototype.set.call(tasksStore.pushSubscriptions, clean.endpoint, clean);
      }
    })(),
  ]);
}

/**
 * Sync initial seed data to MongoDB, or hydrate in-memory stores from MongoDB
 */
async function syncInitialData() {
  if (!isConnected || !usersCol) return;

  try {
    // USERS COLLECTION
    const userCount = await usersCol.countDocuments();
    if (userCount === 0) {
      console.log(`[MongoDB] Seeding 27 BrickFour employee records to collection 'users'...`);
      const initialUsers = Array.from(dbStore.users.values());
      if (initialUsers.length > 0) {
        await usersCol.insertMany(initialUsers as any);
        console.log(`[MongoDB] Successfully seeded ${initialUsers.length} employees to MongoDB.`);
      }
    } else {
      console.log(`[MongoDB] Loading ${userCount} users from MongoDB Atlas into memory...`);
      const mongoUsers = await usersCol.find({}).toArray();
      for (const u of mongoUsers) {
        const { _id, ...cleanUser } = u as any;
        dbStore.users.set(cleanUser.id, cleanUser);
      }
    }

    await loadVolatileCollectionsFromMongo();
    if (tasksStore.tasks.size > 0) {
      console.log(`[MongoDB] Loaded ${tasksStore.tasks.size} tasks from MongoDB.`);
    }
  } catch (err) {
    console.error('[MongoDB] Error during initial data sync:', err);
  }
}

let lastResyncAt = Date.now();

/**
 * Re-pulls the volatile collections (tasks, notifications, activity, calendar, todos) from
 * MongoDB if it's been more than `thresholdMs` since the last resync on this warm instance.
 * Cheap no-op on most requests; call at the top of any read path whose data can be created
 * by a request that lands on a different instance (see loadVolatileCollectionsFromMongo).
 */
export async function resyncIfStale(thresholdMs = 8000): Promise<void> {
  if (!isConnected) return;
  const now = Date.now();
  if (now - lastResyncAt < thresholdMs) return;
  lastResyncAt = now;
  try {
    await loadVolatileCollectionsFromMongo();
  } catch (err) {
    console.error('[MongoDB] Error during periodic resync:', err);
  }
}

// ======================================================================
// PERSISTENCE HELPERS
// ======================================================================

export async function persistUser(user: User): Promise<void> {
  if (!isConnected || !usersCol) return;
  try {
    await usersCol.updateOne({ id: user.id }, { $set: user as any }, { upsert: true });
  } catch (err) {
    console.error('[MongoDB] Failed to persist user:', err);
  }
}

export async function persistDeleteUser(userId: string): Promise<void> {
  if (!isConnected || !usersCol) return;
  try {
    await usersCol.deleteOne({ id: userId });
  } catch (err) {
    console.error('[MongoDB] Failed to delete user:', err);
  }
}

// A brand-new employee created on one Vercel instance can be invisible to another instance
// for up to resyncIfStale's threshold — long enough to hit "Recipient user not found" if
// someone starts messaging them right away. Self-heals that specific miss on demand instead
// of making every lookup wait for the next periodic resync.
export async function fetchUserByIdFromMongo(userId: string): Promise<User | null> {
  if (!isConnected || !usersCol) return null;
  try {
    const doc = await usersCol.findOne({ id: userId });
    if (!doc) return null;
    const { _id, ...user } = doc as any;
    dbStore.users.set(user.id, user);
    return user as User;
  } catch (err) {
    console.error('[MongoDB] Failed to fetch user by id:', err);
    return null;
  }
}

// Refresh tokens are rotated on every /auth/refresh call. Vercel runs several warm
// serverless instances behind the same URL, so a token rotated/issued on instance A was
// invisible to instance B — any user whose next refresh (or logout) landed on a different
// instance than the one that issued their current refresh token got "invalid or revoked"
// and was force-logged-out, essentially at random. Persisted + hydrated-on-miss below.
export async function persistRefreshToken(record: RefreshTokenRecord): Promise<void> {
  if (!isConnected || !refreshTokensCol) return;
  try {
    await refreshTokensCol.updateOne({ token: record.token }, { $set: record as any }, { upsert: true });
  } catch (err) {
    console.error('[MongoDB] Failed to persist refresh token:', err);
  }
}

export async function fetchRefreshTokenFromMongo(token: string): Promise<RefreshTokenRecord | null> {
  if (!isConnected || !refreshTokensCol) return null;
  try {
    const doc = await refreshTokensCol.findOne({ token });
    if (!doc) return null;
    const { _id, ...record } = doc as any;
    return record as RefreshTokenRecord;
  } catch (err) {
    console.error('[MongoDB] Failed to fetch refresh token:', err);
    return null;
  }
}

export async function persistDeleteRefreshToken(token: string): Promise<void> {
  if (!isConnected || !refreshTokensCol) return;
  try {
    await refreshTokensCol.deleteOne({ token });
  } catch (err) {
    console.error('[MongoDB] Failed to delete refresh token:', err);
  }
}

export async function persistRevokeAllUserRefreshTokens(userId: string): Promise<void> {
  if (!isConnected || !refreshTokensCol) return;
  try {
    await refreshTokensCol.updateMany({ userId }, { $set: { isRevoked: true } });
  } catch (err) {
    console.error('[MongoDB] Failed to revoke user refresh tokens:', err);
  }
}

// Password-reset tokens were previously kept ONLY in each instance's in-memory dbStore, so a
// token created by /forgot-password on one warm Vercel instance was invisible to the sibling
// instance that later handled the emailed reset link — the link failed with "invalid or
// expired" at random. Persist here and read-through on a miss (mirrors refresh tokens).
export async function persistResetToken(token: string, userId: string, expiresAt: Date): Promise<void> {
  if (!isConnected || !resetTokensCol) return;
  try {
    await resetTokensCol.updateOne({ token }, { $set: { token, userId, expiresAt } }, { upsert: true });
  } catch (err) {
    console.error('[MongoDB] Failed to persist reset token:', err);
  }
}

export async function fetchResetTokenFromMongo(
  token: string
): Promise<{ userId: string; expiresAt: Date } | null> {
  if (!isConnected || !resetTokensCol) return null;
  try {
    const doc = await resetTokensCol.findOne({ token });
    if (!doc) return null;
    return { userId: (doc as any).userId, expiresAt: new Date((doc as any).expiresAt) };
  } catch (err) {
    console.error('[MongoDB] Failed to fetch reset token:', err);
    return null;
  }
}

export async function persistDeleteResetToken(token: string): Promise<void> {
  if (!isConnected || !resetTokensCol) return;
  try {
    await resetTokensCol.deleteOne({ token });
  } catch (err) {
    console.error('[MongoDB] Failed to delete reset token:', err);
  }
}

export async function persistTask(task: Task): Promise<void> {
  if (!isConnected || !tasksCol) return;
  try {
    await tasksCol.updateOne({ id: task.id }, { $set: task as any }, { upsert: true });
  } catch (err) {
    console.error('[MongoDB] Failed to persist task:', err);
  }
}

export async function persistDeleteTask(taskId: string): Promise<void> {
  if (!isConnected || !tasksCol) return;
  try {
    await tasksCol.updateOne({ id: taskId }, { $set: { is_deleted: true, updated_at: new Date().toISOString() } });
  } catch (err) {
    console.error('[MongoDB] Failed to soft-delete task:', err);
  }
}

// On Vercel, concurrent requests can land on separate warm serverless instances whose
// in-memory tasksStore was hydrated at a different (earlier) cold start, so a task created
// on one instance can briefly 404 on another. Used to self-heal that in-memory cache on a miss.
export async function fetchTaskByIdFromMongo(taskId: string): Promise<Task | null> {
  if (!isConnected || !tasksCol) return null;
  try {
    const doc = await tasksCol.findOne({ id: taskId });
    if (!doc) return null;
    const { _id, ...task } = doc as any;
    return task as Task;
  } catch (err) {
    console.error('[MongoDB] Failed to fetch task by id:', err);
    return null;
  }
}

// Task comments previously lived only in an in-memory Map inside server.ts with zero
// MongoDB backing, so every comment was lost on a cold start and never visible to a
// sibling serverless instance. Read-through directly from Mongo (small per-task volume,
// no caching needed) instead of trusting any in-memory copy.
export async function persistComment(comment: any): Promise<void> {
  if (!isConnected || !commentsCol) return;
  try {
    await commentsCol.updateOne({ id: comment.id }, { $set: comment }, { upsert: true });
  } catch (err) {
    console.error('[MongoDB] Failed to persist comment:', err);
  }
}

export async function fetchCommentsForTaskFromMongo(taskId: string): Promise<any[] | null> {
  if (!isConnected || !commentsCol) return null;
  try {
    const docs = await commentsCol.find({ task_id: taskId }).sort({ created_at: 1 }).toArray();
    return docs.map((d: any) => {
      const { _id, ...rest } = d;
      return rest;
    });
  } catch (err) {
    console.error('[MongoDB] Failed to fetch comments for task:', err);
    return null;
  }
}

// Attachments were written only to local disk (os.tmpdir() on Vercel) with metadata kept
// only in an in-memory Map — on a serverless deploy, neither the bytes nor the record exist
// on any instance other than the one that happened to handle the upload, so an assignee
// whose request lands on a different warm instance sees no attachment at all. The actual
// file content is stored here (base64, well under Mongo's 16MB document limit given the
// app's own 10MB per-file cap) so any instance can serve it, same as every other collection.
export async function persistAttachment(record: AttachmentRecord, fileBuffer: Buffer): Promise<void> {
  if (!isConnected || !attachmentsCol) return;
  try {
    await attachmentsCol.updateOne(
      { id: record.id },
      { $set: { ...record, data_base64: fileBuffer.toString('base64') } },
      { upsert: true }
    );
  } catch (err) {
    console.error('[MongoDB] Failed to persist attachment:', err);
  }
}

// Metadata-only listing (excludes the base64 payload) — read straight from Mongo every
// time, same as fetchCommentsForTaskFromMongo: attachments are low-volume per task, and a
// sibling warm instance may have created attachments this instance never saw.
export async function fetchAttachmentsByTaskFromMongo(taskId: string): Promise<AttachmentRecord[] | null> {
  if (!isConnected || !attachmentsCol) return null;
  try {
    const docs = await attachmentsCol
      .find({ task_id: taskId }, { projection: { data_base64: 0 } })
      .sort({ created_at: -1 })
      .toArray();
    return docs.map((d: any) => {
      const { _id, ...rest } = d;
      return rest as AttachmentRecord;
    });
  } catch (err) {
    console.error('[MongoDB] Failed to fetch attachments for task:', err);
    return null;
  }
}

// Metadata for the attachments of several tasks at once (e.g. all subtasks of a group task).
export async function fetchAttachmentsByTasksFromMongo(taskIds: string[]): Promise<AttachmentRecord[] | null> {
  if (!isConnected || !attachmentsCol) return null;
  if (taskIds.length === 0) return [];
  try {
    const docs = await attachmentsCol
      .find({ task_id: { $in: taskIds } }, { projection: { data_base64: 0 } })
      .sort({ created_at: -1 })
      .toArray();
    return docs.map((doc: any) => {
      const { _id, ...rest } = doc;
      return rest as AttachmentRecord;
    });
  } catch (err) {
    console.error('[MongoDB] Failed to fetch attachments for tasks:', err);
    return null;
  }
}

// Fetches one attachment's full record INCLUDING its file bytes — used to self-heal a
// download request that lands on an instance whose local disk never received this file.
export async function fetchAttachmentByIdFromMongo(
  attachmentId: string
): Promise<{ record: AttachmentRecord; buffer: Buffer } | null> {
  if (!isConnected || !attachmentsCol) return null;
  try {
    const doc = await attachmentsCol.findOne({ id: attachmentId });
    if (!doc || !doc.data_base64) return null;
    const { _id, data_base64, ...rest } = doc as any;
    return { record: rest as AttachmentRecord, buffer: Buffer.from(data_base64, 'base64') };
  } catch (err) {
    console.error('[MongoDB] Failed to fetch attachment by id:', err);
    return null;
  }
}

// Atomic per-task add/remove, so two people changing the same file don't undo each other.
export async function persistAttachmentHidden(attachmentId: string, taskId: string, hidden: boolean): Promise<void> {
  if (!isConnected || !attachmentsCol) return;
  await attachmentsCol.updateOne(
    { id: attachmentId },
    hidden ? { $addToSet: { hidden_for_task_ids: taskId } } : { $pull: { hidden_for_task_ids: taskId } as any }
  );
}

export async function persistDeleteAttachment(attachmentId: string): Promise<void> {
  if (!isConnected || !attachmentsCol) return;
  try {
    await attachmentsCol.deleteOne({ id: attachmentId });
  } catch (err) {
    console.error('[MongoDB] Failed to delete attachment:', err);
  }
}

export async function persistProject(project: Project): Promise<void> {
  if (!isConnected || !projectsCol) return;
  try {
    await projectsCol.updateOne({ id: project.id }, { $set: project as any }, { upsert: true });
  } catch (err) {
    console.error('[MongoDB] Failed to persist project:', err);
  }
}

export async function persistDeleteProject(projectId: string): Promise<void> {
  if (!isConnected || !projectsCol) return;
  try {
    await projectsCol.deleteOne({ id: projectId });
  } catch (err) {
    console.error('[MongoDB] Failed to delete project:', err);
  }
}

export async function persistChecklistItem(item: TaskChecklistItem): Promise<void> {
  if (!isConnected || !checklistCol) return;
  try {
    await checklistCol.updateOne({ id: item.id }, { $set: item as any }, { upsert: true });
  } catch (err) {
    console.error('[MongoDB] Failed to persist checklist item:', err);
  }
}

export async function persistDeleteChecklistItem(itemId: string): Promise<void> {
  if (!isConnected || !checklistCol) return;
  try {
    await checklistCol.deleteOne({ id: itemId });
  } catch (err) {
    console.error('[MongoDB] Failed to delete checklist item:', err);
  }
}

export async function persistActivityLog(log: ActivityLogItem): Promise<void> {
  if (!isConnected || !activityLogsCol) return;
  try {
    await activityLogsCol.insertOne(log as any);
  } catch (err) {
    console.error('[MongoDB] Failed to persist activity log:', err);
  }
}

export async function persistNotification(notif: NotificationItem): Promise<void> {
  if (!isConnected || !notificationsCol) return;
  try {
    await notificationsCol.updateOne({ id: notif.id }, { $set: notif as any }, { upsert: true });
  } catch (err) {
    console.error('[MongoDB] Failed to persist notification:', err);
  }
}

export async function persistReminder(reminder: ReminderItem): Promise<void> {
  if (!isConnected || !remindersCol) return;
  try {
    await remindersCol.updateOne({ id: reminder.id }, { $set: reminder as any }, { upsert: true });
  } catch (err) {
    console.error('[MongoDB] Failed to persist reminder:', err);
  }
}

export async function persistPushSubscription(sub: PushSubscriptionRecord): Promise<void> {
  if (!isConnected || !pushSubscriptionsCol) return;
  try {
    await pushSubscriptionsCol.updateOne(
      { endpoint: sub.endpoint },
      { $set: sub as any },
      { upsert: true }
    );
  } catch (err) {
    console.error('[MongoDB] Failed to persist push subscription:', err);
  }
}

export async function persistDeletePushSubscription(endpoint: string): Promise<void> {
  if (!isConnected || !pushSubscriptionsCol) return;
  try {
    await pushSubscriptionsCol.deleteOne({ endpoint });
  } catch (err) {
    console.error('[MongoDB] Failed to delete push subscription:', err);
  }
}

export async function persistTodo(todo: TodoItem): Promise<void> {
  if (!isConnected || !todosCol) return;
  try {
    await todosCol.updateOne({ id: todo.id }, { $set: todo as any }, { upsert: true });
  } catch (err) {
    console.error('[MongoDB] Failed to persist todo:', err);
  }
}

export async function persistDeleteTodo(todoId: string): Promise<void> {
  if (!isConnected || !todosCol) return;
  try {
    await todosCol.deleteOne({ id: todoId });
    if (todoStepsCol) {
      await todoStepsCol.deleteMany({ todo_id: todoId });
    }
  } catch (err) {
    console.error('[MongoDB] Failed to delete todo:', err);
  }
}

export async function persistTodoList(list: TodoList): Promise<void> {
  if (!isConnected || !todoListsCol) return;
  try {
    await todoListsCol.updateOne({ id: list.id }, { $set: list as any }, { upsert: true });
  } catch (err) {
    console.error('[MongoDB] Failed to persist todo list:', err);
  }
}

export async function persistDeleteTodoList(listId: string): Promise<void> {
  if (!isConnected || !todoListsCol) return;
  try {
    await todoListsCol.deleteOne({ id: listId });
  } catch (err) {
    console.error('[MongoDB] Failed to delete todo list:', err);
  }
}

export async function persistTodoStep(step: TodoStep): Promise<void> {
  if (!isConnected || !todoStepsCol) return;
  try {
    await todoStepsCol.updateOne({ id: step.id }, { $set: step as any }, { upsert: true });
  } catch (err) {
    console.error('[MongoDB] Failed to persist todo step:', err);
  }
}

export async function persistDeleteTodoStep(stepId: string): Promise<void> {
  if (!isConnected || !todoStepsCol) return;
  try {
    await todoStepsCol.deleteOne({ id: stepId });
  } catch (err) {
    console.error('[MongoDB] Failed to delete todo step:', err);
  }
}

export async function persistCalendarEvent(event: CalendarEventModel): Promise<void> {
  if (!isConnected || !eventsCol) return;
  try {
    await eventsCol.updateOne({ id: event.id }, { $set: event as any }, { upsert: true });
  } catch (err) {
    console.error('[MongoDB] Failed to persist calendar event:', err);
  }
}

export async function persistDeleteCalendarEvent(eventId: string): Promise<void> {
  if (!isConnected || !eventsCol) return;
  try {
    await eventsCol.deleteOne({ id: eventId });
    if (inviteesCol) {
      await inviteesCol.deleteMany({ event_id: eventId });
    }
  } catch (err) {
    console.error('[MongoDB] Failed to delete calendar event:', err);
  }
}

export async function persistCalendarInvitee(invitee: EventInviteeRecord): Promise<void> {
  if (!isConnected || !inviteesCol) return;
  try {
    await inviteesCol.updateOne({ id: invitee.id }, { $set: invitee as any }, { upsert: true });
  } catch (err) {
    console.error('[MongoDB] Failed to persist invitee:', err);
  }
}

export async function persistConversation(conversation: any): Promise<void> {
  if (!isConnected || !conversationsCol) return;
  try {
    await conversationsCol.updateOne({ id: conversation.id }, { $set: conversation }, { upsert: true });
  } catch (err) {
    console.error('[MongoDB] Failed to persist conversation:', err);
  }
}

export async function persistMessage(message: any): Promise<void> {
  if (!isConnected || !messagesCol) return;
  try {
    await messagesCol.updateOne({ id: message.id }, { $set: message }, { upsert: true });
  } catch (err) {
    console.error('[MongoDB] Failed to persist message:', err);
  }
}

export async function loadConversationsFromMongo(): Promise<any[]> {
  if (!isConnected || !conversationsCol) return [];
  try {
    const list = await conversationsCol.find({}).sort({ updated_at: -1 }).toArray();
    return list.map((item: any) => {
      const { _id, ...clean } = item;
      return clean;
    });
  } catch (err) {
    console.error('[MongoDB] Failed to load conversations:', err);
    return [];
  }
}

export async function loadMessagesFromMongo(conversationId: string): Promise<any[]> {
  if (!isConnected || !messagesCol) return [];
  try {
    const list = await messagesCol.find({ conversationId }).sort({ created_at: 1 }).toArray();
    return list.map((item: any) => {
      const { _id, ...clean } = item;
      return clean;
    });
  } catch (err) {
    console.error('[MongoDB] Failed to load messages:', err);
    return [];
  }
}
