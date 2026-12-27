import './src/loadEnv';
import express from 'express';
import http from 'http';
import path from 'path';
import fs from 'fs';
import cors from 'cors';
import helmet from 'helmet';
import multer from 'multer';

import authRoutes from './src/modules/auth/auth.routes';
import userRoutes from './src/modules/users/users.routes';
import todosRoutes from './src/modules/todos/todos.routes';
import calendarRoutes from './src/modules/calendar/calendar.routes';
import assistantRoutes from './src/modules/assistant/assistant.routes';
import kpiRoutes from './src/modules/kpi/kpi.routes';
import projectsRoutes, { canSeeProject } from './src/modules/projects/projects.routes';
import departmentsRoutes from './src/modules/departments/departments.routes';
import speechRoutes from './src/modules/speech/speech.routes';
import { projectsStore } from './src/db/projectsStore';
import { setRecurrenceActive, findSeriesRoot } from './src/jobs/recurrence';
import { calendarStore } from './src/db/calendarStore';
import { errorHandler } from './src/middleware/errorHandler';
import { rateLimit } from './src/middleware/rateLimit';
import { initializeCronJobs, runScheduledJobsIfDue } from './src/jobs';
import { initializeSockets, getIO } from './src/sockets';
import { sendSuccess } from './src/utils/envelope';
import { authenticate } from './src/middleware/auth';
import { tasksStore, NotificationItem } from './src/db/tasksStore';
import { todosStore } from './src/db/todosStore';
import { attachmentsStore, AttachmentRecord, UPLOADS_DIR } from './src/db/attachmentsStore';
import { getAncestorIds, isFilePassedDown } from './src/utils/attachmentSharing';
import { dbStore } from './src/db/prisma';
import {
  canViewTask,
  canDeleteTask,
  canAssignTask,
  canEditTask,
  getSubordinateIds,
  canChangeStatus,
  canEditPriority,
  getTaskActorRole,
} from './src/permissions';
import { validateTransition } from './src/taskStateMachine';
import { sanitizeRichText } from './src/utils/sanitizer';
import { evaluateCompletion } from './src/overdueEngine';
import { Task, TaskChecklistItem, User } from './src/types';
import {
  computeTaskProgressAndInfo,
  canMarkCompleted,
  getBlockingChildren,
  propagateProgressUpward,
  backfillAllTasksProgress,
} from './src/progressRollup';
import {
  validateAttachment,
  generateSignedAttachmentUrl,
  verifySignedAttachmentUrl,
} from './src/utils/attachments';
import { AppError } from './src/utils/errors';
import {
  initMongoDB,
  persistConversation,
  persistMessage,
  loadConversationsFromMongo,
  loadMessagesFromMongo,
  resyncIfStale,
  persistComment,
  fetchCommentsForTaskFromMongo,
  persistNotification,
  fetchUserByIdFromMongo,
  persistAttachment,
  fetchAttachmentsByTaskFromMongo,
  fetchAttachmentsByTasksFromMongo,
  fetchAttachmentByIdFromMongo,
  persistDeleteAttachment,
  persistAttachmentHidden,
} from './src/db/mongodb';
import { sendPushToUser } from './src/utils/push';

/** Builds the Express app with every API route. Shared by the long-running server and the Vercel function. */
export function createApp() {
  const app = express();

  // Both Vercel and the long-running server sit behind a reverse proxy, so without this
  // Express's req.ip resolves to the proxy's own socket address — the SAME value for every
  // request from every client — collapsing the per-IP rate limiter below into one shared
  // bucket for the entire user base instead of one per real client.
  app.set('trust proxy', 1);

  // Security Hardening: Helmet Security Headers (configured for AI Studio preview iframe compatibility)
  app.use(
    helmet({
      crossOriginResourcePolicy: { policy: 'cross-origin' },
      crossOriginOpenerPolicy: false,
      crossOriginEmbedderPolicy: false,
      frameguard: false, // Disables X-Frame-Options: SAMEORIGIN so AI Studio iframe can render
      contentSecurityPolicy: false, // Disabled for Vite HMR & preview iframe compatibility
    })
  );

  // Ensure iframe header permits embedding in AI Studio preview
  app.use((req, res, next) => {
    res.removeHeader('X-Frame-Options');
    next();
  });

  // Security Hardening: CORS Allowlist
  const corsAllowlist = process.env.CORS_ALLOWLIST
    ? process.env.CORS_ALLOWLIST.split(',').map((s) => s.trim())
    : undefined;

  // Same-origin requests are always allowed: browsers attach an Origin header even when a page
  // loads its own module scripts (Vite's /src/*.tsx, /@vite/client), so without this a
  // CORS_ALLOWLIST that lists only the deployed URL made every script 500 on localhost →
  // blank page. Same-origin traffic isn't cross-origin, so the allowlist still guards the rest.
  const isSameOrigin = (origin: string, host?: string) => {
    try {
      return !!host && new URL(origin).host === host;
    } catch {
      return false;
    }
  };

  app.use(
    cors((req, callback) => {
      const origin = req.headers.origin;
      const allowed =
        !origin || !corsAllowlist || corsAllowlist.includes(origin) || isSameOrigin(origin, req.headers.host);
      if (!allowed) {
        return callback(new Error(`CORS origin '${origin}' not allowed by allowlist policy`));
      }
      callback(null, {
        origin: true,
        credentials: true,
        methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
        allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With'],
      });
    })
  );

  app.use(express.json({ limit: '10mb' }));
  app.use(express.urlencoded({ extended: true, limit: '10mb' }));

  app.use('/api/v1/auth', authRoutes);

  // Global API Rate Limiting. The frontend polls several endpoints every 3-5s per active
  // user (notifications, conversations, messages) — with many users active at once, and
  // especially if several of them share one office/NAT IP, that adds up fast. Sized to
  // comfortably absorb dozens of concurrently active real users while still catching actual
  // abuse (a sustained ~22 req/sec from one IP for the full window).
  app.use('/api', rateLimit(15 * 60 * 1000, 20000));

  app.use('/api/v1/users', userRoutes);
  app.use('/api/v1', todosRoutes);
  app.use('/api/v1', calendarRoutes);
  app.use('/api/v1/assistant', rateLimit(15 * 60 * 1000, 60), assistantRoutes);
  app.use('/api/v1/kpi', kpiRoutes);
  app.use('/api/v1/projects', projectsRoutes);
  app.use('/api/v1/departments', departmentsRoutes);
  app.use('/api/v1/speech', rateLimit(15 * 60 * 1000, 300), speechRoutes);

  // Router for Dashboard, Tasks, Notifications, Conversations & Reports
  const apiRouter = express.Router();
  apiRouter.use(authenticate);
  // On Vercel, a sibling warm instance may have created data this instance's in-memory
  // stores don't know about yet (tasks, notifications, activity, calendar, todos). Cheaply
  // re-pulls from MongoDB if it's been a while since this instance last checked.
  apiRouter.use(async (req, res, next) => {
    await resyncIfStale();
    await resyncConversationsIfStale();
    // node-cron's schedules never fire on Vercel (no persistent process), so overdue-sweep
    // and reminder dispatch piggyback on normal request traffic instead.
    runScheduledJobsIfDue();
    next();
  });

  // Task lookup used by canViewTask to resolve the upstream delegation chain
  const getTask = (id: string) => tasksStore.tasks.get(id);

  // Store an in-app notification and push it to the recipient's socket room
  function notifyUser(userId: string, title: string, message: string, type: string, taskId?: string) {
    const notif = {
      id: 'notif-' + Date.now() + '-' + Math.random().toString(36).substring(2, 6),
      user_id: userId,
      title,
      message,
      type,
      task_id: taskId,
      is_read: false,
      created_at: new Date().toISOString(),
    };
    tasksStore.notifications.unshift(notif);
    try {
      getIO()?.to(`user:${userId}`).emit('notification:new', notif);
    } catch (e) {
      console.error('Failed to emit notification event:', e);
    }
    // Rings on any device the user has subscribed from (phone or laptop), independent of
    // the socket above — sockets only reach an open, foregrounded tab, and are disabled
    // entirely on Vercel, whereas push works even when the tab/browser isn't open.
    sendPushToUser(userId, title, message, { taskId, type }).catch((e) =>
      console.error('Failed to send push notification:', e)
    );
  }

  // DASHBOARD KPIS (supports both /dashboard/kpis and /reports/dashboard)
  const getDashboardKPIs = (req: express.Request, res: express.Response) => {
    const userId = req.user?.id || '';
    const allTasks = Array.from(tasksStore.tasks.values()).filter((t) => !t.is_deleted);
    const allUsers = Array.from(dbStore.users.values());
    const currentUser = req.fullUser || {
      id: req.user?.id || '',
      role: req.user?.role || 'EXECUTIVE',
      hierarchy_level: req.user?.hierarchy_level ?? 3,
    } as any;

    const scopedTasks = currentUser.role === 'ADMIN'
      ? allTasks
      : allTasks.filter((t) => canViewTask(currentUser, t, { allUsers, getTask }));

    const now = new Date();
    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const todayEnd = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59);
    const weekAgo = new Date(now.getTime() - 7 * 86400000);

    // My Open Tasks (assigned to me, not completed/cancelled)
    const myOpen = scopedTasks.filter(
      (t) => t.assigned_to_id === userId && t.status !== 'COMPLETED' && t.status !== 'CANCELLED'
    ).length;

    // Due Today (assigned to me, due today, not completed/cancelled)
    const dueToday = scopedTasks.filter((t) => {
      if (t.assigned_to_id !== userId || t.status === 'COMPLETED' || t.status === 'CANCELLED') return false;
      if (!t.due_date) return false;
      const d = new Date(t.due_date);
      return d >= todayStart && d <= todayEnd;
    }).length;

    // Overdue (assigned to me or created by me, is_overdue === true and status != COMPLETED or CANCELLED)
    const overdue = scopedTasks.filter((t) => {
      if (t.status === 'COMPLETED' || t.status === 'CANCELLED') return false;
      if (currentUser.role !== 'ADMIN' && t.assigned_to_id !== userId && t.created_by_id !== userId) return false;
      return Boolean(t.is_overdue);
    }).length;

    // Awaiting My Approval (status SUBMITTED or UNDER_REVIEW and created_by_id === userId)
    const awaitingApproval = scopedTasks.filter(
      (t) => (t.created_by_id === userId || currentUser.role === 'ADMIN') && (t.status === 'SUBMITTED' || t.status === 'UNDER_REVIEW')
    ).length;

    // Completed This Week (assigned to me or created by me)
    const completedThisWeek = scopedTasks.filter((t) => {
      if (t.status !== 'COMPLETED' || !t.completed_at) return false;
      if (currentUser.role !== 'ADMIN' && t.assigned_to_id !== userId && t.created_by_id !== userId) return false;
      return new Date(t.completed_at) >= weekAgo;
    }).length;

    // Projects visible to this user (admins: every project in the company).
    const visibleProjects = projectsStore.all().filter((p) => canSeeProject(currentUser, p));
    const projectsTotal = visibleProjects.length;
    const projectsActive = visibleProjects.filter((p) => p.status === 'ACTIVE').length;

    res.json(
      sendSuccess({
        myOpen,
        dueToday,
        overdue,
        awaitingApproval,
        completedThisWeek,
        projectsTotal,
        projectsActive,
      })
    );
  };

  apiRouter.get('/dashboard/kpis', getDashboardKPIs);
  apiRouter.get('/reports/dashboard', getDashboardKPIs);

  // On Vercel, concurrent requests can land on different warm serverless instances whose
  // in-memory tasksStore was hydrated at a different (earlier) cold start, so a task created
  // moments ago on one instance can 404 on another's sub-resource routes (comments, activity,
  // lineage, attachments, checklist) even though the main task fetch succeeds. Self-heal by
  // pulling the task straight from MongoDB into this instance's cache before those handlers run.
  apiRouter.use('/tasks/:taskParam', async (req, res, next) => {
    const taskParam = req.params.taskParam;
    if (taskParam && taskParam.startsWith('tsk-') && !tasksStore.tasks.has(taskParam)) {
      await tasksStore.getTaskOrHydrate(taskParam);
    }
    next();
  });

  // MY TASKS
  apiRouter.get('/tasks/my-tasks', (req, res) => {
    const userId = req.user?.id || '';
    const myTasks = Array.from(tasksStore.tasks.values()).filter(
      (t) => t.assigned_to_id === userId && !t.is_deleted
    );
    res.json(sendSuccess(myTasks));
  });

  // DELEGATED BY ME TASKS
  apiRouter.get('/tasks/delegated', (req, res) => {
    const userId = req.user?.id || '';
    const delegatedTasks = Array.from(tasksStore.tasks.values()).filter(
      (t) => t.created_by_id === userId && t.assigned_to_id !== userId && !t.is_deleted
    );
    res.json(sendSuccess(delegatedTasks));
  });

  // Helper to enrich a task with 3-tier progress_info, checklist & attachment counts
  function enrichTaskWithProgressAndChecklist(task: Task): Task {
    const allTasks = Array.from(tasksStore.tasks.values()).filter((t) => !t.is_deleted);
    const checklistItems = Array.from(tasksStore.checklistItems.values());
    const taskChecklist = checklistItems
      .filter((c) => c.task_id === task.id)
      .sort((a, b) => a.position - b.position);

    const result = computeTaskProgressAndInfo(task, allTasks, checklistItems);

    const taskAtts = attachmentsStore.getByTask(task.id);
    const attachment_count = taskAtts.length;
    const currentRound = task.submission_count || 1;
    const submitted_attachment_count = taskAtts.filter(
      (a) => a.context === 'SUBMISSION' && a.submission_round === currentRound
    ).length;

    const assigneeUser = dbStore.users.get(task.assigned_to_id);
    const creatorUser = dbStore.users.get(task.created_by_id);

    // Everyone the work has been delegated to beneath this task (all depths)
    const delegated_to: Array<{
      task_id: string;
      task_title: string;
      user_id: string;
      user_name: string;
      department: string;
      delegated_by_name: string;
      status: string;
      depth: number;
    }> = [];
    const queue = [task.id];
    const seen = new Set<string>(queue);
    while (queue.length > 0) {
      const parentId = queue.shift()!;
      for (const child of allTasks) {
        if (child.parent_task_id !== parentId || seen.has(child.id)) continue;
        seen.add(child.id);
        queue.push(child.id);
        const childAssignee = dbStore.users.get(child.assigned_to_id);
        const childDelegator = dbStore.users.get(child.created_by_id);
        delegated_to.push({
          task_id: child.id,
          task_title: child.title,
          user_id: child.assigned_to_id,
          user_name: childAssignee?.name || child.assigned_to_id,
          department: childAssignee?.department || '',
          delegated_by_name: childDelegator?.name || child.created_by_id,
          status: child.status,
          depth: child.depth || 0,
        });
      }
    }

    // A group task (several assignees) is "assigned" to its creator as a container; the real
    // assignees are its direct subtasks. Show their names instead of the creator's. Each
    // assignee's own copy carries the same list, so they can see who else has the task.
    const parentTask = task.parent_task_id ? tasksStore.tasks.get(task.parent_task_id) : undefined;
    const groupId =
      task.task_type === 'PROJECT' ? task.id : parentTask && parentTask.task_type === 'PROJECT' ? parentTask.id : null;
    const group_assignees = groupId
        ? allTasks
            .filter((c) => c.parent_task_id === groupId)
            .map((c) => {
              const u = dbStore.users.get(c.assigned_to_id);
              return {
                user_id: c.assigned_to_id,
                user_name: u?.name || c.assigned_to_name || c.assigned_to_id,
                department: u?.department || '',
                task_id: c.id,
                status: c.status,
              };
            })
        : undefined;

    return {
      ...task,
      delegated_to,
      group_assignees,
      project_name: projectsStore.get(task.project_id)?.name || null,
      assigned_to_department: assigneeUser?.department || null,
      assigned_to_name:
        task.task_type === 'PROJECT' && group_assignees && group_assignees.length > 0
          ? group_assignees.map((g) => g.user_name).join(', ')
          : assigneeUser
            ? assigneeUser.name
            : (task as any).assigned_to_name || task.assigned_to_id,
      created_by_name: creatorUser ? creatorUser.name : (task as any).created_by_name || task.created_by_id,
      submission_count: task.submission_count || 0,
      last_submitted_at: task.last_submitted_at || null,
      attachment_count,
      submitted_attachment_count,
      progress_percent: result.progress,
      progress_info: result.info,
      checklist: taskChecklist,
    };
  }

  // Initial Backfill of Progress for all seeded tasks
  backfillAllTasksProgress(
    Array.from(tasksStore.tasks.values()),
    Array.from(tasksStore.checklistItems.values())
  );

  // ALL TASKS WITH PERMISSION SCOPING AND FILTERS
  apiRouter.get('/tasks', (req, res) => {
    let all = Array.from(tasksStore.tasks.values()).filter((t) => !t.is_deleted);
    const allUsers = Array.from(dbStore.users.values());
    const currentUser = req.fullUser || {
      id: req.user?.id || '',
      role: req.user?.role || 'EXECUTIVE',
      hierarchy_level: req.user?.hierarchy_level ?? 3,
    } as any;

    // SECURITY: Scope tasks by permission layer
    all = all.filter((t) => canViewTask(currentUser, t, { allUsers, getTask }));

    const { status, priority, assignee_id, search, view, is_overdue, parent_task_id, project_id } = req.query;

    if (project_id === 'none') {
      all = all.filter((t) => !t.project_id);
    } else if (project_id) {
      all = all.filter((t) => t.project_id === String(project_id));
    }

    if (parent_task_id) {
      all = all.filter((t) => t.parent_task_id === String(parent_task_id));
    }

    if (view === 'my') {
      all = all.filter((t) => t.assigned_to_id === currentUser.id);
    } else if (view === 'assigned_by_me' || view === 'delegated') {
      all = all.filter((t) => t.created_by_id === currentUser.id && t.assigned_to_id !== currentUser.id);
    }

    if (String(is_overdue) === 'true') {
      all = all.filter((t) => t.is_overdue);
    } else if (status && status !== 'ALL') {
      if (status === 'OVERDUE') {
        all = all.filter((t) => t.is_overdue);
      } else {
        all = all.filter((t) => t.status === status);
      }
    }
    if (priority && priority !== 'ALL') {
      all = all.filter((t) => t.priority === priority);
    }
    if (assignee_id) {
      all = all.filter((t) => t.assigned_to_id === assignee_id);
    }
    if (search) {
      const q = String(search).toLowerCase();
      all = all.filter((t) => t.title.toLowerCase().includes(q) || t.description?.toLowerCase().includes(q));
    }

    const enrichedTasks = all.map((t) => enrichTaskWithProgressAndChecklist(t));

    res.json(sendSuccess({ tasks: enrichedTasks, total: enrichedTasks.length }));
  });

  // GET SINGLE TASK BY ID WITH STRICT PERMISSION CHECKING
  apiRouter.get('/tasks/:id', async (req, res, next) => {
    const task = tasksStore.tasks.get(req.params.id);
    if (!task || task.is_deleted) {
      return next(AppError.notFound(`Task with ID ${req.params.id} not found`));
    }
    try {
      await hydrateAncestors(task);
    } catch (err) {
      return next(err);
    }

    const allUsers = Array.from(dbStore.users.values());
    const currentUser = req.fullUser || {
      id: req.user?.id || '',
      role: req.user?.role || 'EXECUTIVE',
      hierarchy_level: req.user?.hierarchy_level ?? 3,
    } as any;

    // SECURITY: Scope check - verify user can view this task
    if (!canViewTask(currentUser, task, { allUsers, getTask })) {
      return next(AppError.forbidden('You do not have permission to view or access this task'));
    }

    const enriched = enrichTaskWithProgressAndChecklist(task);
    res.json(sendSuccess({ ...enriched, can_delete: canDeleteTask(currentUser, task, getTask) }));
  });

  // CREATE TASK WITH SERVER-SIDE HTML SANITIZATION & ASSIGNMENT CHECK
  // Schedules RELATIVE/ABSOLUTE reminders for a newly created task (assignee + assigner).
  // Shared by both single-assignee tasks and each per-employee subtask of a Project.
  function createReminders(taskId: string, task: Task, reminders: unknown) {
    if (!Array.isArray(reminders)) return;
    reminders.forEach((r: any, idx: number) => {
      const rType = r.type || 'RELATIVE';
      const relativeMinutes = Number(r.relativeMinutes ?? r.relative_minutes_before ?? 15);
      let scheduledAt: string | null = null;

      if (rType === 'RELATIVE') {
        if (!task.due_date) return; // Skip relative reminder if task has no due_date
        const dueDateMs = new Date(task.due_date).getTime();
        scheduledAt = new Date(dueDateMs - relativeMinutes * 60 * 1000).toISOString();
      } else if (rType === 'ABSOLUTE') {
        const rawScheduled = r.scheduledAt || r.scheduled_at;
        if (rawScheduled) {
          scheduledAt = new Date(rawScheduled).toISOString();
        }
      }

      if (!scheduledAt) return;

      // Create reminder for ASSIGNEE and ASSIGNER (if different)
      const targetUserIds = [task.assigned_to_id];
      if (task.created_by_id && task.created_by_id !== task.assigned_to_id) {
        targetUserIds.push(task.created_by_id);
      }

      targetUserIds.forEach((uid) => {
        tasksStore.reminders.push({
          id: `rem-${taskId}-${uid}-${idx}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          task_id: taskId,
          task_title: task.title,
          user_id: uid,
          type: rType,
          relative_minutes_before: relativeMinutes,
          scheduled_at: scheduledAt!,
          remind_at: scheduledAt!,
          message: `Reminder for task "${task.title}".`,
          is_sent: false,
        });
      });
    });
  }

  // Every assigned task should also show up in the assignee's own To-Do list (both as a
  // regular to-do and, once due/overdue, in the My Day "Suggestions" panel), not just on the
  // Tasks page — this creates that linked to-do automatically at assignment time.
  function createLinkedTodo(task: Task) {
    try {
      todosStore.createTodo(task.assigned_to_id, {
        title: task.title,
        due_date: task.due_date,
        linked_task_id: task.id,
      });
    } catch (e) {
      console.error('Failed to create linked to-do for task:', task.id, e);
    }
  }

  // Recomputes progress up the parent chain, then auto-completes any PROJECT container task
  // once every one of its per-employee subtasks has reached COMPLETED/CANCELLED (confirmed
  // behavior: a Project should close itself out rather than needing a manual status change).
  function propagateAndAutoComplete(startTaskId: string, allTasksArg: Task[], checklistArg: TaskChecklistItem[]) {
    const updated = propagateProgressUpward(startTaskId, allTasksArg, checklistArg);
    // propagateProgressUpward mutates progress_percent/progress_info in place but never
    // persists them — without this, a periodic Mongo resync on another instance would revert
    // a parent/Project's rolled-up progress back to stale data.
    for (const id of updated.keys()) {
      const t = tasksStore.tasks.get(id);
      if (t) tasksStore.tasks.set(id, t);
    }

    let cur = tasksStore.tasks.get(startTaskId);
    while (cur && cur.parent_task_id) {
      const parent = tasksStore.tasks.get(cur.parent_task_id);
      if (!parent) break;
      if (
        parent.task_type === 'PROJECT' &&
        parent.status !== 'COMPLETED' &&
        parent.status !== 'CANCELLED' &&
        canMarkCompleted(parent, allTasksArg)
      ) {
        parent.status = 'COMPLETED';
        parent.progress_percent = 100;
        parent.completed_at = new Date().toISOString();
        parent.updated_at = new Date().toISOString();
        tasksStore.tasks.set(parent.id, parent);

        tasksStore.activityLogs.unshift({
          id: 'act-' + Date.now() + '-' + Math.random().toString(36).substring(2, 6),
          task_id: parent.id,
          task_title: parent.title,
          user_id: 'SYSTEM',
          user_name: 'SYSTEM',
          action: 'PROJECT_AUTO_COMPLETED',
          field_name: 'status',
          new_value: 'COMPLETED',
          created_at: new Date().toISOString(),
        });

        notifyUser(
          parent.created_by_id,
          'Project Completed',
          `Every assignee has finished their part of "${parent.title}" — the project is now complete.`,
          'STATUS_CHANGED',
          parent.id
        );
      }
      cur = parent;
    }
  }

  apiRouter.post('/tasks', (req, res, next) => {
    const {
      title,
      description,
      assigned_to_id,
      assignee_ids,
      task_type,
      priority,
      start_date,
      due_date,
      is_recurring,
      recurrence_pattern,
      reminders,
      project_id,
    } = req.body;

    if (!title) {
      return next(AppError.badRequest('Task title is required'));
    }

    // A brand-new task created with a deadline already in the past would be marked OVERDUE
    // the instant it's saved — the UI's date pickers already block this, this is the
    // server-side backstop for anyone bypassing them (direct API call, devtools, etc).
    // Small grace window so a date picked a minute ago (while the form sat open) isn't
    // rejected by the time the request actually arrives.
    const BACKDATE_GRACE_MS = 5 * 60 * 1000;
    if (due_date && new Date(due_date).getTime() < Date.now() - BACKDATE_GRACE_MS) {
      return next(AppError.badRequest('Due date cannot be in the past'));
    }
    if (start_date && new Date(start_date).getTime() < Date.now() - BACKDATE_GRACE_MS) {
      return next(AppError.badRequest('Start date cannot be in the past'));
    }

    const currentUser = req.fullUser || {
      id: req.user?.id || '',
      role: req.user?.role || 'EXECUTIVE',
      hierarchy_level: req.user?.hierarchy_level ?? 3,
    } as any;

    // Org-wide rule: self, any peer at the same hierarchy level, or anyone at a lower level
    // — in any department, not just the assigner's own reporting subtree (see canAssignTask).
    const checkAssignable = (assignee: User): string | null => {
      if (!canAssignTask(currentUser, assignee)) {
        return `Cannot assign tasks to ${assignee.name} due to hierarchy rules`;
      }
      return null;
    };

    // Optional Project link: must exist and be visible to the creator.
    const project = project_id ? projectsStore.get(String(project_id)) : undefined;
    if (project_id && (!project || !canSeeProject(currentUser, project))) {
      return next(AppError.badRequest('Selected project was not found'));
    }
    // Anyone given work in a project becomes part of that project's team.
    const addProjectMembers = (userIds: string[]) => {
      if (!project) return;
      const missing = userIds.filter((id) => id && !project.member_ids.includes(id));
      if (missing.length === 0) return;
      project.member_ids = [...project.member_ids, ...missing];
      project.updated_at = new Date().toISOString();
      projectsStore.save(project);
    };

    const RECURRENCE_PATTERNS = ['DAILY', 'WEEKLY', 'MONTHLY'];
    const cleanRecurrencePattern = is_recurring
      ? RECURRENCE_PATTERNS.includes(recurrence_pattern) ? recurrence_pattern : 'DAILY'
      : null;

    // SECURITY: Sanitize rich-text description before storing
    const cleanDescription = sanitizeRichText(description || '');
    const nowIso = new Date().toISOString();

    // ---- PROJECT: one container task + one real subtask per selected employee ----
    if (task_type === 'PROJECT') {
      const ids: string[] = Array.isArray(assignee_ids) ? Array.from(new Set(assignee_ids)) : [];
      if (ids.length === 0) {
        return next(AppError.badRequest('Select at least one employee to assign the project to'));
      }

      const assignees: User[] = [];
      for (const id of ids) {
        const u = dbStore.users.get(id);
        if (!u) {
          return next(AppError.notFound(`Assignee user ${id} not found`));
        }
        const err = checkAssignable(u);
        if (err) {
          return next(AppError.forbidden(`${u.name}: ${err}`));
        }
        assignees.push(u);
      }

      const projectId = 'tsk-' + Date.now();
      const projectTask: Task = {
        id: projectId,
        title: title.trim(),
        description: cleanDescription,
        task_type: 'PROJECT',
        created_by_id: currentUser.id,
        assigned_to_id: currentUser.id,
        parent_task_id: null,
        root_task_id: projectId,
        depth: 0,
        status: 'TODO',
        priority: (priority || 'CRITICAL') as any,
        start_date: start_date ? new Date(start_date).toISOString() : nowIso,
        due_date: due_date ? new Date(due_date).toISOString() : null,
        progress_percent: 0,
        is_recurring: Boolean(is_recurring),
        recurrence_pattern: cleanRecurrencePattern,
        recurrence_index: is_recurring ? 0 : undefined,
        recurrence_active: is_recurring ? true : undefined,
        project_id: project ? project.id : null,
        submission_count: 0,
        last_submitted_at: null,
        first_submitted_at: null,
        is_overdue: false,
        overdue_since: null,
        completed_on_time: null,
        is_deleted: false,
        created_at: nowIso,
        updated_at: nowIso,
      } as Task;

      tasksStore.tasks.set(projectId, projectTask);
      calendarStore.syncTaskDeadlineEvent(projectTask);
      addProjectMembers([currentUser.id, ...assignees.map((a) => a.id)]);

      assignees.forEach((assignee, idx) => {
        const childId = `tsk-${Date.now()}-${idx}-${Math.random().toString(36).slice(2, 6)}`;
        const childTask: Task = {
          ...projectTask,
          id: childId,
          task_type: 'TASK',
          assigned_to_id: assignee.id,
          parent_task_id: projectId,
          root_task_id: projectId,
          depth: 1,
        };
        tasksStore.tasks.set(childId, childTask);
        calendarStore.syncTaskDeadlineEvent(childTask);
        createReminders(childId, childTask, reminders);
        createLinkedTodo(childTask);

        if (assignee.id !== currentUser.id) {
          notifyUser(
            assignee.id,
            'New Project Assigned',
            `${currentUser.name || 'A manager'} assigned you to project: "${childTask.title}"`,
            'TASK_ASSIGNED',
            childId
          );
        }
      });

      const allTasksNow = Array.from(tasksStore.tasks.values()).filter((t) => !t.is_deleted);
      const allChecklistNow = Array.from(tasksStore.checklistItems.values());
      propagateAndAutoComplete(projectId, allTasksNow, allChecklistNow);

      return res.status(201).json(sendSuccess(enrichTaskWithProgressAndChecklist(projectTask)));
    }

    // ---- Regular single-assignee TASK (unchanged behavior) ----
    const assignee = assigned_to_id ? dbStore.users.get(assigned_to_id) : currentUser;
    if (assigned_to_id && !assignee) {
      return next(AppError.notFound(`Assignee user ${assigned_to_id} not found`));
    }
    if (assignee) {
      const err = checkAssignable(assignee);
      if (err) return next(AppError.forbidden(err));
    }

    const taskId = 'tsk-' + Date.now();
    const newTask: Task = {
      id: taskId,
      title: title.trim(),
      description: cleanDescription,
      task_type: 'TASK',
      created_by_id: currentUser.id,
      assigned_to_id: assignee ? assignee.id : currentUser.id,
      parent_task_id: null,
      root_task_id: taskId,
      depth: 0,
      status: 'TODO',
      priority: (priority || 'CRITICAL') as any,
      start_date: start_date ? new Date(start_date).toISOString() : nowIso,
      due_date: due_date ? new Date(due_date).toISOString() : null,
      progress_percent: 0,
      is_recurring: Boolean(is_recurring),
      recurrence_pattern: cleanRecurrencePattern,
      recurrence_index: is_recurring ? 0 : undefined,
      recurrence_active: is_recurring ? true : undefined,
      project_id: project ? project.id : null,
      submission_count: 0,
      last_submitted_at: null,
      first_submitted_at: null,
      is_overdue: false,
      overdue_since: null,
      completed_on_time: null,
      is_deleted: false,
      created_at: nowIso,
      updated_at: nowIso,
    } as Task;

    tasksStore.tasks.set(taskId, newTask);
    calendarStore.syncTaskDeadlineEvent(newTask);
    addProjectMembers([newTask.assigned_to_id]);
    createReminders(taskId, newTask, reminders);
    createLinkedTodo(newTask);

    // Push real-time notification to assignee
    if (newTask.assigned_to_id !== currentUser.id) {
      notifyUser(
        newTask.assigned_to_id,
        'New Task Assigned',
        `${currentUser.name || 'A manager'} assigned you task: "${newTask.title}"`,
        'TASK_ASSIGNED',
        newTask.id
      );
    }

    res.status(201).json(sendSuccess(newTask));
  });

  // SET A REMINDER ON AN EXISTING TASK — either the assignee or the assigner can set one;
  // createReminders() always schedules it for BOTH sides of the task, so whichever of them
  // sets it, the reminder notification goes to assignee AND assigner when it fires.
  apiRouter.post('/tasks/:id/reminders', async (req, res, next) => {
    const task = await tasksStore.getTaskOrHydrate(req.params.id);
    if (!task || task.is_deleted) {
      return next(AppError.notFound(`Task with ID ${req.params.id} not found`));
    }

    const currentUser: User | undefined = req.fullUser || dbStore.users.get(req.user?.id || '');
    const allUsers = Array.from(dbStore.users.values());
    if (!currentUser || !canViewTask(currentUser, task, { allUsers, getTask })) {
      return next(AppError.forbidden('You do not have permission to set a reminder on this task'));
    }

    const { type, relativeMinutes, scheduledAt } = req.body;
    const rType = type === 'ABSOLUTE' ? 'ABSOLUTE' : 'RELATIVE';
    if (rType === 'ABSOLUTE' && !scheduledAt) {
      return next(AppError.badRequest('scheduledAt is required for an ABSOLUTE reminder'));
    }
    if (rType === 'RELATIVE' && !task.due_date) {
      return next(AppError.badRequest('This task has no due date to base a relative reminder on'));
    }

    const before = tasksStore.reminders.length;
    createReminders(task.id, task, [{ type: rType, relativeMinutes, scheduledAt }]);
    const created = tasksStore.reminders.slice(before);
    if (created.length === 0) {
      return next(AppError.badRequest('Could not schedule that reminder'));
    }
    res.status(201).json(sendSuccess(created));
  });

  // UPDATE TASK (PATCH /tasks/:id)
  apiRouter.patch('/tasks/:id', (req, res, next) => {
    const task = tasksStore.tasks.get(req.params.id);
    if (!task || task.is_deleted) {
      return next(AppError.notFound(`Task with ID ${req.params.id} not found`));
    }

    const currentUserId = req.user?.id || 'usr-admin-001';
    const currentUser: User = (req as any).fullUser || dbStore.users.get(currentUserId) || {
      id: currentUserId,
      name: (req.user as any)?.name || 'Admin',
      email: (req.user as any)?.email || 'admin@company.com',
      role: req.user?.role || 'ADMIN',
      hierarchy_level: req.user?.hierarchy_level ?? 0,
      department: 'Executive',
      designation: 'Administrator',
      manager_id: null,
      is_active: true,
      created_at: new Date(),
      updated_at: new Date(),
    };

    const { status, priority, progress_percent, assigned_to_id, title, description, due_date, project_id } = req.body;
    const allTasks = Array.from(tasksStore.tasks.values()).filter((t) => !t.is_deleted);
    const allUsers = Array.from(dbStore.users.values());

    if (!canViewTask(currentUser, task, { allUsers, getTask })) {
      return next(AppError.forbidden('You do not have permission to update this task'));
    }

    // Upstream monitors (e.g. the requesting head) can view & comment; only the assignee can
    // update their own progress; only the assigner can edit title/description/due date/assignee.
    const editorRole = getTaskActorRole(currentUser, task);
    // Individually granted (see can_edit_task_dates): may change the due date of ANY task and
    // may set it in the past. It does NOT grant editing title/description/assignee of others' tasks.
    const canEditDates = Boolean((currentUser as any).can_edit_task_dates);
    if (editorRole === 'OTHER' && progress_percent !== undefined) {
      return next(AppError.forbidden('Only the assigner or assignee can edit this task'));
    }
    const editsAssignerOnlyFields =
      title !== undefined ||
      project_id !== undefined ||
      assigned_to_id !== undefined ||
      description !== undefined ||
      (due_date !== undefined && !canEditDates);
    if (editorRole !== 'ASSIGNER' && editsAssignerOnlyFields) {
      return next(AppError.forbidden('Only the task assigner can change the title, description, due date, project or assignee'));
    }
    let nextProject: ReturnType<typeof projectsStore.get> = undefined;
    if (project_id !== undefined && project_id !== null && project_id !== '') {
      nextProject = projectsStore.get(String(project_id));
      if (!nextProject || !canSeeProject(currentUser, nextProject)) {
        return next(AppError.badRequest('Selected project was not found'));
      }
    }
    // Same backstop as task creation: a deadline can't be moved into the past. Only a CHANGED
    // date is checked, so re-saving an already-overdue task with its existing due date still
    // works; null clears the deadline.
    let normalizedDueDate: string | null | undefined = due_date;
    if (due_date !== undefined && due_date !== null && due_date !== '') {
      const dueMs = new Date(due_date).getTime();
      if (Number.isNaN(dueMs)) {
        return next(AppError.badRequest('Due date is not a valid date'));
      }
      normalizedDueDate = new Date(dueMs).toISOString();
      const currentMs = task.due_date ? new Date(task.due_date).getTime() : NaN;
      const BACKDATE_GRACE_MS = 5 * 60 * 1000;
      // Users granted can_edit_task_dates are allowed to backdate; everyone else is not.
      if (!canEditDates && dueMs !== currentMs && dueMs < Date.now() - BACKDATE_GRACE_MS) {
        return next(AppError.badRequest('Due date cannot be in the past'));
      }
    } else if (due_date === '') {
      normalizedDueDate = null;
    }
    if (assigned_to_id !== undefined && assigned_to_id !== task.assigned_to_id) {
      const newAssignee = dbStore.users.get(assigned_to_id);
      if (!newAssignee || !canAssignTask(currentUser, newAssignee, allUsers)) {
        return next(AppError.forbidden('Cannot reassign this task to the selected user due to hierarchy rules'));
      }
    }

    // c) PRIORITY: if priority is present in body and changed, verify permissions
    if (priority !== undefined && priority !== task.priority) {
      if (!canEditPriority(currentUser, task)) {
        return res.status(403).json({
          success: false,
          error: {
            code: 'PRIORITY_EDIT_FORBIDDEN',
            message: 'Only the task assigner can change priority.',
          },
        });
      }
    }

    // b) Explicitly reject client-supplied 'OVERDUE' & a) STATUS transition checks
    if (status !== undefined && status !== task.status) {
      if (status === 'OVERDUE') {
        return res.status(403).json({
          success: false,
          error: {
            code: 'OVERDUE_IS_SYSTEM_MANAGED',
            message: 'Only system triggers can mark a task as OVERDUE.',
          },
        });
      }

      const actorRole = getTaskActorRole(currentUser, task);
      if (actorRole === 'OTHER') {
        return res.status(403).json({
          success: false,
          error: {
            code: 'STATUS_TRANSITION_FORBIDDEN',
            message: 'You do not have permission to change the status of this task.',
          },
        });
      }

      try {
        validateTransition(task.status, status, actorRole, {
          completed_at: task.completed_at,
          userRole: currentUser.role,
          isAdmin: currentUser.role === 'ADMIN',
        });
      } catch (err: any) {
        return res.status(403).json({
          success: false,
          error: {
            code: 'STATUS_TRANSITION_FORBIDDEN',
            message: err.reason || err.message || 'Status transition forbidden',
          },
        });
      }

      // d) Completion Constraint Check: A parent cannot be set COMPLETED while any child is not COMPLETED or CANCELLED
      if (status === 'COMPLETED') {
        const blockingChildren = getBlockingChildren(task, allTasks);
        if (blockingChildren.length > 0) {
          return res.status(409).json({
            status: 'error',
            error: {
              message: 'Parent task cannot be marked COMPLETED while subtasks are incomplete.',
              code: 'PARENT_HAS_INCOMPLETE_CHILDREN',
              details: {
                blocking_tasks: blockingChildren.map((c) => ({
                  id: c.id,
                  title: c.title,
                  assigned_to_name: dbStore.users.get(c.assigned_to_id)?.name || c.assigned_to_id,
                  status: c.status,
                })),
              },
            },
          });
        }
      }
    }

    // Apply status change
    if (status !== undefined && status !== task.status) {
      const isTransitionToSubmitted = status === 'SUBMITTED' && task.status !== 'SUBMITTED';

      task.status = status;
      task.is_manual_progress = false;

      const nowIso = new Date().toISOString();

      // When a task is CANCELLED, cascade the cancellation to every delegated subtask beneath
      // it (all depths). Previously the children stayed active, so a sub-delegatee kept working
      // on — and could keep re-delegating — a task the assigner had already called off. Already
      // COMPLETED subtasks are left as-is to preserve the record of finished work.
      if (status === 'CANCELLED') {
        const toCancel: Task[] = [];
        const queue = allTasks.filter((c) => c.parent_task_id === task.id);
        const seenCancel = new Set<string>();
        while (queue.length) {
          const child = queue.shift()!;
          if (seenCancel.has(child.id)) continue;
          seenCancel.add(child.id);
          toCancel.push(child);
          for (const gc of allTasks.filter((c) => c.parent_task_id === child.id)) {
            if (!seenCancel.has(gc.id)) queue.push(gc);
          }
        }
        for (const child of toCancel) {
          if (child.status === 'CANCELLED' || child.status === 'COMPLETED') continue;
          child.status = 'CANCELLED';
          child.is_manual_progress = false;
          child.completed_at = null;
          child.completed_on_time = null;
          child.updated_at = nowIso;
          tasksStore.tasks.set(child.id, child); // self-persists to Mongo
          calendarStore.syncTaskDeadlineEvent(child);
          tasksStore.activityLogs.unshift({
            id: 'act-' + Date.now() + '-' + Math.random().toString(36).substring(2, 6),
            task_id: child.id,
            task_title: child.title,
            user_id: currentUser.id,
            user_name: (currentUser as any).name || 'System User',
            action: 'STATUS_CHANGED_TO_CANCELLED',
            field_name: 'status',
            new_value: 'CANCELLED (cascaded from parent)',
            created_at: nowIso,
          });
          if (child.assigned_to_id && child.assigned_to_id !== currentUser.id) {
            notifyUser(
              child.assigned_to_id,
              'Task Cancelled',
              `A task you were working on was cancelled: "${child.title}"`,
              'TASK_CANCELLED',
              child.id
            );
          }
        }
      }

      if (status === 'COMPLETED') {
        task.completed_at = nowIso;
        const compEval = evaluateCompletion(task, nowIso);
        task.completed_on_time = compEval.completed_on_time;
      } else {
        task.completed_at = null;
        task.completed_on_time = null;
      }

      if (isTransitionToSubmitted) {
        task.submission_count = (task.submission_count || 0) + 1;
        task.last_submitted_at = nowIso;
        if (!task.first_submitted_at) {
          task.first_submitted_at = nowIso;
        }
        // Flags a submission made after the deadline as late (distinct from completed_on_time,
        // which the assigner only settles once they approve it) — covers both the normal case
        // (the overdue sweep already flipped is_overdue) and a deadline that just passed in the
        // last few minutes before the sweep next runs.
        task.submitted_late = Boolean(
          task.is_overdue || (task.due_date && new Date(nowIso) > new Date(task.due_date))
        );

        tasksStore.activityLogs.unshift({
          id: 'act-' + Date.now() + '-' + Math.random().toString(36).substring(2, 6),
          task_id: task.id,
          task_title: task.title,
          user_id: currentUser.id,
          user_name: (currentUser as any).name || 'System User',
          action: task.submitted_late ? 'TASK_SUBMITTED_LATE' : 'TASK_SUBMITTED',
          field_name: 'submission_round',
          new_value: String(task.submission_count),
          created_at: nowIso,
        });

        // Notify the assigner (the person who created/delegated this task) that it's been
        // submitted and is waiting for their approval. Without this, a delegator never learned
        // a sub-delegatee had submitted — they only found out by opening the subtask by hand.
        if (task.created_by_id && task.created_by_id !== currentUser.id) {
          notifyUser(
            task.created_by_id,
            'Task Submitted for Review',
            `${(currentUser as any).name || 'An assignee'} submitted "${task.title}" for your approval.`,
            'TASK_SUBMITTED',
            task.id
          );
        }
      }
    }

    // Manual slider update (allowed between 1-99% only for Tier 2 leaf tasks in IN_PROGRESS)
    if (progress_percent !== undefined) {
      const activeChildren = allTasks.filter((c) => c.parent_task_id === task.id);
      const taskChecklist = Array.from(tasksStore.checklistItems.values()).filter((c) => c.task_id === task.id);

      if (activeChildren.length === 0 && taskChecklist.length === 0 && task.status === 'IN_PROGRESS') {
        const val = Number(progress_percent);
        task.progress_percent = Math.min(99, Math.max(1, val));
        task.is_manual_progress = true;
      }
    }

    if (priority !== undefined) task.priority = priority;
    if (assigned_to_id !== undefined) task.assigned_to_id = assigned_to_id;
    if (title !== undefined) task.title = title;
    if (description !== undefined) task.description = sanitizeRichText(description);

    const prevDueDate = task.due_date || null;
    if (normalizedDueDate !== undefined) task.due_date = normalizedDueDate;
    const dueDateChanged = normalizedDueDate !== undefined && (normalizedDueDate || null) !== prevDueDate;

    // When the deadline is pushed out (or cleared), the task is no longer past due, so the
    // sticky overdue flag must be released — otherwise extending the due date left the task
    // showing as OVERDUE forever. Only clears when the new deadline is in the future (or gone)
    // and the task is still open.
    if (dueDateChanged && task.status !== 'COMPLETED' && task.status !== 'CANCELLED') {
      const stillLate = task.due_date ? new Date(task.due_date).getTime() <= Date.now() : false;
      if (!stillLate && task.is_overdue) {
        task.is_overdue = false;
        task.overdue_since = null;
        if (task.status === 'OVERDUE') {
          task.status = (task.progress_percent || 0) > 0 ? 'IN_PROGRESS' : 'TODO';
        }
      }
    }

    // Editing the date of a recurring task takes it off its schedule: the person is tailoring
    // this specific occurrence, so no further automatic copies should be spawned. Stops the
    // whole series (idempotent if already stopped).
    if (dueDateChanged && task.is_recurring) {
      const seriesRoot = findSeriesRoot(task);
      if (seriesRoot && seriesRoot.is_recurring && seriesRoot.recurrence_active !== false) {
        setRecurrenceActive(seriesRoot, false, currentUser);
        tasksStore.activityLogs.unshift({
          id: 'act-' + Date.now() + '-' + Math.random().toString(36).substring(2, 6),
          task_id: task.id,
          task_title: task.title,
          user_id: currentUser.id,
          user_name: (currentUser as any).name || 'System User',
          action: 'RECURRENCE_STOPPED',
          field_name: 'recurrence',
          new_value: 'Stopped — due date was edited, no further occurrences',
          created_at: new Date().toISOString(),
        });
      }
    }

    if (project_id !== undefined) {
      task.project_id = nextProject ? nextProject.id : null;
      if (nextProject && !nextProject.member_ids.includes(task.assigned_to_id)) {
        nextProject.member_ids = [...nextProject.member_ids, task.assigned_to_id];
        nextProject.updated_at = new Date().toISOString();
        projectsStore.save(nextProject);
      }
    }

    task.updated_at = new Date().toISOString();
    tasksStore.tasks.set(task.id, task);
    calendarStore.syncTaskDeadlineEvent(task);

    // Recalculate & Propagate progress upward via root_task_id
    const checklistItems = Array.from(tasksStore.checklistItems.values());
    propagateAndAutoComplete(task.id, allTasks, checklistItems);

    // f) Log update in activity feed
    const actorRole = getTaskActorRole(currentUser, task);
    const roleLabel = actorRole === 'ASSIGNER' ? 'assigner' : actorRole === 'ASSIGNEE' ? 'assignee' : 'user';

    tasksStore.activityLogs.unshift({
      id: 'act-' + Date.now(),
      task_id: task.id,
      task_title: task.title,
      user_id: currentUser.id,
      user_name: (currentUser as any).name || 'System User',
      action: status ? `STATUS_CHANGED_TO_${status}` : 'TASK_UPDATED',
      field_name: status ? 'status' : 'task',
      new_value: status ? `${status} (by ${roleLabel})` : String(task.progress_percent),
      created_at: new Date().toISOString(),
    });

    const enriched = enrichTaskWithProgressAndChecklist(task);
    res.json(sendSuccess(enriched));
  });

  // DELETE A TASK — soft delete (is_deleted + deleted_at), so the record stays in MongoDB for
  // audit. Its delegated subtasks go with it. Only an assigner (of this task or
  // of one above it in the delegation chain) or an admin; see canDeleteTask.
  apiRouter.delete('/tasks/:id', async (req, res, next) => {
    const task = tasksStore.tasks.get(req.params.id);
    if (!task || task.is_deleted) {
      return next(AppError.notFound(`Task with ID ${req.params.id} not found`));
    }
    const currentUser: User | undefined = req.fullUser || dbStore.users.get(req.user?.id || '');
    if (!currentUser) return next(AppError.unauthorized('Authentication required'));
    try {
      await hydrateAncestors(task);
    } catch (err) {
      return next(err);
    }
    if (!canDeleteTask(currentUser, task, getTask)) {
      return next(AppError.forbidden('Only the person who assigned this task or an admin can delete it'));
    }

    // A recurring series would otherwise just create the next copy again.
    if (task.is_recurring) {
      const root = findSeriesRoot(task);
      if (root && root.recurrence_active !== false) setRecurrenceActive(root, false, currentUser);
    }

    const all = Array.from(tasksStore.tasks.values());
    const toDelete: Task[] = [task];
    for (let i = 0; i < toDelete.length; i++) {
      for (const child of all) {
        if (child.parent_task_id === toDelete[i].id && !child.is_deleted && !toDelete.includes(child)) {
          toDelete.push(child);
        }
      }
    }

    const nowIso = new Date().toISOString();
    for (const t of toDelete) {
      t.is_deleted = true;
      t.deleted_at = nowIso;
      t.updated_at = nowIso;
      tasksStore.tasks.set(t.id, t);
      calendarStore.syncTaskDeadlineEvent(t);
    }

    tasksStore.activityLogs.unshift({
      id: 'act-' + Date.now() + '-' + Math.random().toString(36).substring(2, 6),
      task_id: task.id,
      task_title: task.title,
      user_id: currentUser.id,
      user_name: currentUser.name,
      action: 'TASK_DELETED',
      field_name: 'task',
      new_value: toDelete.length > 1 ? `Deleted with ${toDelete.length - 1} subtask(s)` : 'Deleted',
      created_at: nowIso,
    });

    const notified = new Set<string>([currentUser.id]);
    // When someone else (higher up the chain, or an admin) deletes it, the assigner should hear about it.
    if (!notified.has(task.created_by_id)) {
      notified.add(task.created_by_id);
      notifyUser(task.created_by_id, 'Task Deleted', `${currentUser.name} deleted the task "${task.title}".`, 'STATUS_CHANGED');
    }
    for (const t of toDelete) {
      if (notified.has(t.assigned_to_id)) continue;
      notified.add(t.assigned_to_id);
      notifyUser(t.assigned_to_id, 'Task Deleted', `${currentUser.name} deleted the task "${t.title}".`, 'STATUS_CHANGED');
    }

    // The parent (if any) loses a child, so its rolled-up progress changes.
    if (task.parent_task_id) {
      const remaining = Array.from(tasksStore.tasks.values()).filter((t) => !t.is_deleted);
      if (remaining.some((t) => t.id === task.parent_task_id)) {
        propagateAndAutoComplete(task.parent_task_id, remaining, Array.from(tasksStore.checklistItems.values()));
      }
    }

    res.json(sendSuccess({ id: task.id, deleted_count: toDelete.length }));
  });

  // EVERY OCCURRENCE OF A RECURRING TASK, each with all its subtasks (any depth). Each repeat
  // is a separate task, so without this a repeat only showed its own subtasks.
  apiRouter.get('/tasks/:id/series', (req, res, next) => {
    const task = tasksStore.tasks.get(req.params.id);
    if (!task || task.is_deleted) {
      return next(AppError.notFound(`Task with ID ${req.params.id} not found`));
    }
    const allUsers = Array.from(dbStore.users.values());
    const currentUser = req.fullUser || dbStore.users.get(req.user?.id || '');
    if (!currentUser) return next(AppError.unauthorized('Authentication required'));
    if (!canViewTask(currentUser, task, { allUsers, getTask })) {
      return next(AppError.forbidden('You do not have permission to view this task'));
    }
    if (!task.is_recurring) return res.json(sendSuccess([]));

    const root = findSeriesRoot(task) || task;
    const seriesId = root.recurrence_series_id || root.id;
    const all = Array.from(tasksStore.tasks.values()).filter((t) => !t.is_deleted);
    const nameOf = (id: string, fallback?: string) => dbStore.users.get(id)?.name || fallback || id;

    const occurrences = all
      .filter((t) => !t.parent_task_id && (t.id === seriesId || t.recurrence_series_id === seriesId))
      .sort((a, b) => (b.recurrence_index || 0) - (a.recurrence_index || 0))
      .map((occ) => {
        // Someone who can't open the occurrence itself (e.g. one assignee of a group task)
        // still sees the subtasks they are allowed to open.
        const canSeeOcc = canViewTask(currentUser, occ, { allUsers, getTask });
        const subtasks: Array<Record<string, unknown>> = [];
        const queue: Array<{ id: string; depth: number }> = [{ id: occ.id, depth: 0 }];
        while (queue.length > 0) {
          const { id, depth } = queue.shift()!;
          for (const child of all) {
            if (child.parent_task_id !== id) continue;
            queue.push({ id: child.id, depth: depth + 1 });
            if (!canSeeOcc && !canViewTask(currentUser, child, { allUsers, getTask })) continue;
            subtasks.push({
              id: child.id,
              title: child.title,
              status: child.status,
              progress_percent: child.progress_percent || 0,
              assigned_to_id: child.assigned_to_id,
              assigned_to_name: nameOf(child.assigned_to_id, child.assigned_to_name),
              due_date: child.due_date || null,
              depth: depth + 1,
            });
          }
        }
        if (!canSeeOcc && subtasks.length === 0) return null;
        return {
          can_open: canSeeOcc,
          id: occ.id,
          title: occ.title,
          recurrence_index: occ.recurrence_index || 0,
          start_date: occ.start_date || occ.created_at || null,
          due_date: occ.due_date || null,
          status: occ.status,
          progress_percent: occ.progress_percent || 0,
          assigned_to_name:
            occ.task_type === 'PROJECT' ? null : nameOf(occ.assigned_to_id, occ.assigned_to_name),
          is_current: occ.id === task.id || subtasks.some((s) => s.id === task.id),
          subtasks,
        };
      })
      .filter(Boolean);

    res.json(sendSuccess(occurrences));
  });

  // STOP / RESUME A RECURRING TASK SERIES — stopping means no further occurrences are
  // created; tasks already created are left exactly as they are.
  apiRouter.patch('/tasks/:id/recurrence', (req, res, next) => {
    const task = tasksStore.tasks.get(req.params.id);
    if (!task || task.is_deleted) {
      return next(AppError.notFound(`Task with ID ${req.params.id} not found`));
    }
    const currentUser: User | undefined = req.fullUser || dbStore.users.get(req.user?.id || '');
    if (!currentUser) return next(AppError.unauthorized('Authentication required'));

    const root = findSeriesRoot(task);
    if (!root || !root.is_recurring) {
      return next(AppError.badRequest('This task is not a recurring task'));
    }
    // The person who set up the recurrence (the assigner) or an admin may stop/resume it.
    if (currentUser.role !== 'ADMIN' && root.created_by_id !== currentUser.id) {
      return next(AppError.forbidden('Only the task assigner or an admin can stop or resume this recurrence'));
    }
    const active = Boolean(req.body?.active);
    const changed = setRecurrenceActive(root, active, currentUser);

    tasksStore.activityLogs.unshift({
      id: 'act-' + Date.now() + '-' + Math.random().toString(36).substring(2, 6),
      task_id: task.id,
      task_title: task.title,
      user_id: currentUser.id,
      user_name: currentUser.name,
      action: active ? 'RECURRENCE_RESUMED' : 'RECURRENCE_STOPPED',
      field_name: 'recurrence',
      new_value: active ? `Resumed (${root.recurrence_pattern || 'DAILY'})` : 'Stopped — no further occurrences',
      created_at: new Date().toISOString(),
    });
    if (task.assigned_to_id !== currentUser.id) {
      notifyUser(
        task.assigned_to_id,
        active ? 'Recurring Task Resumed' : 'Recurring Task Stopped',
        active
          ? `${currentUser.name} resumed the recurring task "${task.title}".`
          : `${currentUser.name} stopped the recurring task "${task.title}". No new occurrences will be created.`,
        'STATUS_CHANGED',
        task.id
      );
    }

    res.json(sendSuccess({ ...enrichTaskWithProgressAndChecklist(tasksStore.tasks.get(task.id)!), updated_count: changed }));
  });

  // TASK CHECKLIST ENDPOINTS
  apiRouter.get('/tasks/:taskId/checklist', (req, res, next) => {
    const task = tasksStore.tasks.get(req.params.taskId);
    if (!task || task.is_deleted) {
      return next(AppError.notFound('Task not found'));
    }
    const allUsers = Array.from(dbStore.users.values());
    const currentUser = req.fullUser || {
      id: req.user?.id || '',
      role: req.user?.role || 'EXECUTIVE',
      hierarchy_level: req.user?.hierarchy_level ?? 3,
    } as any;

    if (!canViewTask(currentUser, task, { allUsers, getTask })) {
      return next(AppError.forbidden('You do not have permission to view this task checklist'));
    }

    const items = Array.from(tasksStore.checklistItems.values())
      .filter((i) => i.task_id === req.params.taskId)
      .sort((a, b) => a.position - b.position);

    res.json(sendSuccess(items));
  });

  apiRouter.post('/tasks/:taskId/checklist', (req, res, next) => {
    const task = tasksStore.tasks.get(req.params.taskId);
    if (!task || task.is_deleted) {
      return next(AppError.notFound('Task not found'));
    }
    const allUsers = Array.from(dbStore.users.values());
    const currentUser = req.fullUser || {
      id: req.user?.id || '',
      role: req.user?.role || 'EXECUTIVE',
      hierarchy_level: req.user?.hierarchy_level ?? 3,
    } as any;

    if (!canViewTask(currentUser, task, { allUsers, getTask })) {
      return next(AppError.forbidden('You do not have permission to modify this task checklist'));
    }

    const { title, position } = req.body;
    if (!title || !String(title).trim()) {
      return next(AppError.badRequest('Checklist item title is required'));
    }

    const existingItems = Array.from(tasksStore.checklistItems.values()).filter(
      (i) => i.task_id === req.params.taskId
    );
    const nextPos = position !== undefined ? Number(position) : existingItems.length + 1;

    const newItem: TaskChecklistItem = {
      id: 'chk-' + Date.now() + '-' + Math.floor(Math.random() * 1000),
      task_id: req.params.taskId,
      title: String(title).trim(),
      is_done: false,
      position: nextPos,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };

    tasksStore.checklistItems.set(newItem.id, newItem);

    // Recalculate task progress and propagate upward
    const allTasks = Array.from(tasksStore.tasks.values()).filter((t) => !t.is_deleted);
    const allChecklist = Array.from(tasksStore.checklistItems.values());
    propagateAndAutoComplete(task.id, allTasks, allChecklist);

    const updatedTask = enrichTaskWithProgressAndChecklist(task);

    res.status(201).json(
      sendSuccess({
        item: newItem,
        task: updatedTask,
      })
    );
  });

  apiRouter.patch('/tasks/:taskId/checklist/:itemId', (req, res, next) => {
    const item = tasksStore.checklistItems.get(req.params.itemId);
    if (!item || item.task_id !== req.params.taskId) {
      return next(AppError.notFound('Checklist item not found'));
    }

    const task = tasksStore.tasks.get(req.params.taskId);
    if (!task || task.is_deleted) {
      return next(AppError.notFound('Task not found'));
    }

    const allUsers = Array.from(dbStore.users.values());
    const currentUser = req.fullUser || {
      id: req.user?.id || '',
      role: req.user?.role || 'EXECUTIVE',
      hierarchy_level: req.user?.hierarchy_level ?? 3,
    } as any;

    if (!canViewTask(currentUser, task, { allUsers, getTask })) {
      return next(AppError.forbidden('You do not have permission to modify this task checklist'));
    }

    const { title, is_done, position } = req.body;
    if (title !== undefined) item.title = String(title).trim();
    if (is_done !== undefined) item.is_done = Boolean(is_done);
    if (position !== undefined) item.position = Number(position);
    item.updated_at = new Date().toISOString();

    tasksStore.checklistItems.set(item.id, item);

    if (task) {
      const allTasks = Array.from(tasksStore.tasks.values()).filter((t) => !t.is_deleted);
      const allChecklist = Array.from(tasksStore.checklistItems.values());
      propagateAndAutoComplete(task.id, allTasks, allChecklist);
    }

    const updatedTask = task ? enrichTaskWithProgressAndChecklist(task) : null;

    res.json(
      sendSuccess({
        item,
        task: updatedTask,
      })
    );
  });

  apiRouter.delete('/tasks/:taskId/checklist/:itemId', (req, res, next) => {
    const item = tasksStore.checklistItems.get(req.params.itemId);
    if (!item || item.task_id !== req.params.taskId) {
      return next(AppError.notFound('Checklist item not found'));
    }

    const task = tasksStore.tasks.get(req.params.taskId);
    if (!task || task.is_deleted) {
      return next(AppError.notFound('Task not found'));
    }

    const allUsers = Array.from(dbStore.users.values());
    const currentUser = req.fullUser || {
      id: req.user?.id || '',
      role: req.user?.role || 'EXECUTIVE',
      hierarchy_level: req.user?.hierarchy_level ?? 3,
    } as any;

    if (!canViewTask(currentUser, task, { allUsers, getTask })) {
      return next(AppError.forbidden('You do not have permission to delete items from this checklist'));
    }

    tasksStore.checklistItems.delete(req.params.itemId);

    if (task) {
      const allTasks = Array.from(tasksStore.tasks.values()).filter((t) => !t.is_deleted);
      const allChecklist = Array.from(tasksStore.checklistItems.values());
      propagateAndAutoComplete(task.id, allTasks, allChecklist);
    }

    const updatedTask = task ? enrichTaskWithProgressAndChecklist(task) : null;

    res.json(
      sendSuccess({
        deleted_id: req.params.itemId,
        task: updatedTask,
      })
    );
  });

  apiRouter.put('/tasks/:taskId/checklist/reorder', (req, res, next) => {
    const task = tasksStore.tasks.get(req.params.taskId);
    if (!task || task.is_deleted) {
      return next(AppError.notFound('Task not found'));
    }

    const allUsers = Array.from(dbStore.users.values());
    const currentUser = req.fullUser || {
      id: req.user?.id || '',
      role: req.user?.role || 'EXECUTIVE',
      hierarchy_level: req.user?.hierarchy_level ?? 3,
    } as any;

    if (!canViewTask(currentUser, task, { allUsers, getTask })) {
      return next(AppError.forbidden('You do not have permission to reorder this task checklist'));
    }

    const { items } = req.body;
    if (Array.isArray(items)) {
      for (const re of items) {
        const existing = tasksStore.checklistItems.get(re.id);
        if (existing && existing.task_id === req.params.taskId) {
          existing.position = Number(re.position);
          tasksStore.checklistItems.set(existing.id, existing);
        }
      }
    }

    if (task) {
      const allTasks = Array.from(tasksStore.tasks.values()).filter((t) => !t.is_deleted);
      const allChecklist = Array.from(tasksStore.checklistItems.values());
      propagateAndAutoComplete(task.id, allTasks, allChecklist);
    }

    const updatedTask = task ? enrichTaskWithProgressAndChecklist(task) : null;
    const checklist = Array.from(tasksStore.checklistItems.values())
      .filter((i) => i.task_id === req.params.taskId)
      .sort((a, b) => a.position - b.position);

    res.json(sendSuccess({ checklist, task: updatedTask }));
  });

  // TASK DELEGATION CHAIN / LINEAGE BREADCRUMB
  apiRouter.get('/tasks/:id/lineage', (req, res, next) => {
    const currentTask = tasksStore.tasks.get(req.params.id);
    if (!currentTask || currentTask.is_deleted) {
      return next(AppError.notFound(`Task with ID ${req.params.id} not found`));
    }

    const allUsers = Array.from(dbStore.users.values());
    const currentUser = req.fullUser || {
      id: req.user?.id || '',
      role: req.user?.role || 'EXECUTIVE',
      hierarchy_level: req.user?.hierarchy_level ?? 3,
    } as any;

    if (!canViewTask(currentUser, currentTask, { allUsers, getTask })) {
      return next(AppError.forbidden('You do not have permission to view this task lineage'));
    }

    const lineage: Array<{ id: string; title: string; depth: number; status: string }> = [];
    let curr: Task | null | undefined = currentTask;
    let guard = 0;

    while (curr && guard < 10) {
      lineage.unshift({
        id: curr.id,
        title: curr.title,
        depth: curr.depth || 0,
        status: curr.status,
      });
      if (curr.parent_task_id) {
        curr = tasksStore.tasks.get(curr.parent_task_id);
      } else {
        curr = null;
      }
      guard++;
    }

    res.json(sendSuccess(lineage));
  });

  // DELEGATE TASK TO SUBORDINATE
  apiRouter.post('/tasks/:id/delegate', (req, res, next) => {
    const parentTask = tasksStore.tasks.get(req.params.id);
    if (!parentTask || parentTask.is_deleted) {
      return next(AppError.notFound(`Task with ID ${req.params.id} not found`));
    }

    // A cancelled (or already completed) task cannot be delegated further — otherwise the
    // assignee could keep handing out subtasks for work the assigner has already called off.
    if (parentTask.status === 'CANCELLED') {
      return next(AppError.badRequest('This task has been cancelled and can no longer be delegated.'));
    }
    if (parentTask.status === 'COMPLETED') {
      return next(AppError.badRequest('This task is already completed and can no longer be delegated.'));
    }

    const { subordinate_id, title, description, due_date, priority } = req.body;
    if (!subordinate_id) {
      return next(AppError.badRequest('Subordinate ID is required for task delegation'));
    }
    // Only validated when explicitly supplied — falling back to the parent task's own
    // (possibly already-overdue) due_date below is normal cascading, not user backdating.
    if (due_date && new Date(due_date).getTime() < Date.now() - 5 * 60 * 1000) {
      return next(AppError.badRequest('Due date cannot be in the past'));
    }

    const allUsers = Array.from(dbStore.users.values());
    const currentUser = req.fullUser || {
      id: req.user?.id || '',
      role: req.user?.role || 'EXECUTIVE',
      hierarchy_level: req.user?.hierarchy_level ?? 3,
    } as any;

    if (!canViewTask(currentUser, parentTask, { allUsers, getTask })) {
      return next(AppError.forbidden('You do not have permission to delegate this task'));
    }

    const subordinate = dbStore.users.get(subordinate_id);
    if (!subordinate) {
      return next(AppError.notFound(`Subordinate user ${subordinate_id} not found`));
    }

    // Org-wide rule: self, any peer at the same hierarchy level, or anyone at a lower level
    // — in any department, not just the assigner's own reporting subtree (see canAssignTask).
    if (!canAssignTask(currentUser, subordinate)) {
      return next(AppError.forbidden(`Cannot delegate task to ${subordinate.name} due to hierarchy rules`));
    }

    const newTaskId = 'tsk-del-' + Date.now();
    const subtask: Task = {
      id: newTaskId,
      title: title || `[Delegated] ${parentTask.title}`,
      description: sanitizeRichText(description || parentTask.description || ''),
      created_by_id: currentUser.id,
      assigned_to_id: subordinate.id,
      parent_task_id: parentTask.id,
      root_task_id: parentTask.root_task_id || parentTask.id,
      depth: (parentTask.depth || 0) + 1,
      status: 'TODO',
      priority: priority || 'CRITICAL',
      start_date: new Date().toISOString(),
      due_date: due_date || parentTask.due_date,
      progress_percent: 0,
      is_recurring: false,
      project_id: parentTask.project_id || null,
      submission_count: 0,
      last_submitted_at: null,
      first_submitted_at: null,
      is_overdue: false,
      overdue_since: null,
      completed_on_time: null,
      is_deleted: false,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };

    tasksStore.tasks.set(newTaskId, subtask);
    calendarStore.syncTaskDeadlineEvent(subtask);
    const parentProject = projectsStore.get(subtask.project_id);
    if (parentProject && !parentProject.member_ids.includes(subordinate.id)) {
      parentProject.member_ids = [...parentProject.member_ids, subordinate.id];
      parentProject.updated_at = new Date().toISOString();
      projectsStore.save(parentProject);
    }

    // Recalculate & propagate progress upward since parentTask now has subtasks (Tier 3)
    const allTasks = Array.from(tasksStore.tasks.values()).filter((t) => !t.is_deleted);
    const allChecklist = Array.from(tasksStore.checklistItems.values());
    propagateAndAutoComplete(newTaskId, allTasks, allChecklist);

    // Activity Log
    tasksStore.activityLogs.unshift({
      id: 'act-' + Date.now(),
      task_id: parentTask.id,
      task_title: parentTask.title,
      user_id: currentUser.id,
      user_name: currentUser.name || 'Manager',
      action: 'DELEGATED_SUBTASK',
      field_name: 'assigned_to',
      new_value: `${subordinate.name} (${newTaskId})`,
      created_at: new Date().toISOString(),
    });

    // Notify only the new assignee — this is their notification, not a broadcast to every
    // manager upstream in the chain (that was showing people names/tasks unrelated to them).
    notifyUser(
      subordinate.id,
      'Task Delegated To You',
      `${currentUser.name || 'Your manager'} delegated: "${subtask.title}"`,
      'TASK_DELEGATED',
      newTaskId
    );

    const enrichedSubtask = enrichTaskWithProgressAndChecklist(subtask);
    res.status(201).json(sendSuccess(enrichedSubtask));
  });

  // COMMENTS FOR TASK
  const taskCommentsStore = new Map<string, Array<{
    id: string;
    task_id: string;
    user_id: string;
    user_name: string;
    user_designation: string;
    content: string;
    attachment_ids?: string[];
    created_at: string;
  }>>();

  // Resolve a comment's attachment ids to the attachment records that still exist
  // `known` = the task's attachments as read from MongoDB. On Vercel a file uploaded through
  // another warm instance is not in this instance's memory, so without it other people saw the
  // comment but not the file attached to it.
  const withCommentAttachments = <T extends { attachment_ids?: string[] }>(comment: T, known?: AttachmentRecord[] | null) => ({
    ...comment,
    attachments: (comment.attachment_ids || [])
      .map((attId) => attachmentsStore.getById(attId) || known?.find((a) => a.id === attId))
      .filter((a): a is AttachmentRecord => Boolean(a)),
  });

  // Seed sample comment for tsk-001 / tsk-002
  taskCommentsStore.set('tsk-001', [
    {
      id: 'cmt-1',
      task_id: 'tsk-001',
      user_id: 'usr-dept-eng',
      user_name: 'Employee',
      user_designation: 'VP of Engineering',
      content: 'Phase 1 architecture blueprint approved. Proceeding with frontend component suite optimizations.',
      created_at: new Date(Date.now() - 3600000 * 5).toISOString(),
    },
  ]);

  apiRouter.get('/tasks/:id/comments', async (req, res, next) => {
    const task = tasksStore.tasks.get(req.params.id);
    if (!task || task.is_deleted) {
      return next(AppError.notFound(`Task with ID ${req.params.id} not found`));
    }
    const allUsers = Array.from(dbStore.users.values());
    const currentUser = req.fullUser || {
      id: req.user?.id || '',
      role: req.user?.role || 'EXECUTIVE',
      hierarchy_level: req.user?.hierarchy_level ?? 3,
    } as any;
    if (!canViewTask(currentUser, task, { allUsers, getTask })) {
      return next(AppError.forbidden('You do not have permission to view this task comments'));
    }

    // Read straight from MongoDB: comments are low-volume per task, and a sibling warm
    // instance may have persisted comments this instance's in-memory map never saw.
    const fromMongo = await fetchCommentsForTaskFromMongo(req.params.id);
    const comments = fromMongo ?? taskCommentsStore.get(req.params.id) ?? [];
    const needsLookup = comments.some((c: any) =>
      (c.attachment_ids || []).some((attId: string) => !attachmentsStore.getById(attId))
    );
    const knownAttachments = needsLookup ? await fetchAttachmentsByTaskFromMongo(req.params.id) : null;
    res.json(sendSuccess(comments.map((c: any) => withCommentAttachments(c, knownAttachments))));
  });

  apiRouter.post('/tasks/:id/comments', async (req, res, next) => {
    const task = tasksStore.tasks.get(req.params.id);
    if (!task || task.is_deleted) {
      return next(AppError.notFound(`Task with ID ${req.params.id} not found`));
    }
    const allUsers = Array.from(dbStore.users.values());
    const currentUser = req.fullUser || req.user || {
      id: 'usr-admin-001',
      name: 'Admin',
      designation: 'Administrator',
      role: 'ADMIN',
      hierarchy_level: 0,
    };
    if (!canViewTask(currentUser as any, task, { allUsers, getTask })) {
      return next(AppError.forbidden('You do not have permission to comment on this task'));
    }

    const { content, attachment_ids } = req.body;

    // Only link attachments that were uploaded to this same task. The upload may have gone
    // through another warm instance, so fall back to MongoDB before dropping an id.
    const requestedIds: string[] = Array.isArray(attachment_ids)
      ? attachment_ids.filter((attId: unknown): attId is string => typeof attId === 'string')
      : [];
    const knownAttachments = requestedIds.some((attId) => !attachmentsStore.getById(attId))
      ? await fetchAttachmentsByTaskFromMongo(task.id)
      : null;
    const linkedAttachmentIds: string[] = requestedIds.filter((attId) => {
      const att = attachmentsStore.getById(attId) || knownAttachments?.find((a) => a.id === attId);
      return Boolean(att && att.task_id === task.id);
    });

    const text = typeof content === 'string' ? content.trim() : '';
    if (!text && linkedAttachmentIds.length === 0) {
      return next(AppError.badRequest('Comment content cannot be empty'));
    }

    const cleanContent = sanitizeRichText(text);
    const newComment = {
      id: 'cmt-' + Date.now(),
      task_id: req.params.id,
      user_id: currentUser.id,
      user_name: (currentUser as any).name || 'User',
      user_designation: (currentUser as any).designation || 'Team Member',
      content: cleanContent,
      attachment_ids: linkedAttachmentIds,
      created_at: new Date().toISOString(),
    };

    const existing = taskCommentsStore.get(req.params.id) || [];
    existing.push(newComment);
    taskCommentsStore.set(req.params.id, existing);
    await persistComment(newComment);

    // Let the other side of the task know a reply came in
    new Set([task.created_by_id, task.assigned_to_id]).forEach((uid) => {
      if (uid && uid !== currentUser.id) {
        const fileNote = linkedAttachmentIds.length > 0 ? ` with ${linkedAttachmentIds.length} document(s)` : '';
        notifyUser(
          uid,
          'New Reply on Task',
          `${newComment.user_name} replied on "${task.title}"${fileNote}`,
          'COMMENT_ADDED',
          task.id
        );
      }
    });

    res.status(201).json(sendSuccess(withCommentAttachments(newComment, knownAttachments)));
  });

  // TASK ACTIVITY LOGS
  apiRouter.get('/tasks/:id/activity', (req, res, next) => {
    const task = tasksStore.tasks.get(req.params.id);
    if (!task || task.is_deleted) {
      return next(AppError.notFound(`Task with ID ${req.params.id} not found`));
    }
    const allUsers = Array.from(dbStore.users.values());
    const currentUser = req.fullUser || {
      id: req.user?.id || '',
      role: req.user?.role || 'EXECUTIVE',
      hierarchy_level: req.user?.hierarchy_level ?? 3,
    } as any;
    if (!canViewTask(currentUser, task, { allUsers, getTask })) {
      return next(AppError.forbidden('You do not have permission to view activity for this task'));
    }

    const logs = tasksStore.activityLogs.filter((log) => log.task_id === req.params.id);
    res.json(sendSuccess(logs));
  });

  // MULTER CONFIGURATION FOR ATTACHMENT UPLOADS
  // Buffered in memory (not written straight to disk): the bytes need to go to MongoDB
  // anyway so every serverless instance can serve them (see persistAttachment below), and
  // disk here is only a same-instance speed cache.
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: {
      fileSize: 10 * 1024 * 1024, // 10MB
      files: 5,
    },
    fileFilter: (_req, file, cb) => {
      const val = validateAttachment(file.mimetype, 0);
      if (!val.valid) {
        cb(new Error(val.error || 'Invalid attachment type'));
        return;
      }
      cb(null, true);
    },
  });

  // REAL ATTACHMENTS PIPELINE ENDPOINTS

  // POST /api/v1/tasks/:taskId/attachments
  apiRouter.post('/tasks/:taskId/attachments', (req, res, next) => {
    const taskId = req.params.taskId;
    const task = tasksStore.tasks.get(taskId);
    if (!task || task.is_deleted) {
      return next(AppError.notFound(`Task with ID ${taskId} not found`));
    }

    const allUsers = Array.from(dbStore.users.values());
    const currentUser = req.fullUser || {
      id: req.user?.id || '',
      role: req.user?.role || 'EXECUTIVE',
      hierarchy_level: req.user?.hierarchy_level ?? 3,
      name: (req.user as any)?.name || 'User',
    } as any;

    // Enforce canViewTask check FIRST
    if (!canViewTask(currentUser, task, { allUsers, getTask })) {
      return next(AppError.forbidden('You do not have permission to access or view this task'));
    }

    upload.array('files', 5)(req, res, async (err: any) => {
      if (err) {
        return next(AppError.badRequest(err.message || 'File upload failed'));
      }

      const files = (req.files as Express.Multer.File[]) || [];
      if (files.length === 0) {
        return next(AppError.badRequest('No files provided in request'));
      }

      const context = req.body.context === 'SUBMISSION' ? 'SUBMISSION' : 'REFERENCE';

      // Only assignee may upload with context 'SUBMISSION'
      if (context === 'SUBMISSION') {
        const actorRole = getTaskActorRole(currentUser, task);
        if (currentUser.id !== task.assigned_to_id && actorRole !== 'ASSIGNEE') {
          return next(AppError.forbidden('Only the assigned user can upload submission attachments'));
        }
      }

      // Calculate submission_round from task's current submission counter
      const submission_round = task.status === 'SUBMITTED' ? (task.submission_count || 1) : (task.submission_count || 0) + 1;

      const createdRecords: AttachmentRecord[] = [];
      for (const file of files) {
        const random = Math.random().toString(36).substring(2, 8);
        const sanitizedName = file.originalname.replace(/[^a-zA-Z0-9.-]/g, '_');
        const fileKey = `${Date.now()}-${random}-${sanitizedName}`;

        const record: AttachmentRecord = {
          id: `att-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
          task_id: task.id,
          uploaded_by_id: currentUser.id,
          uploaded_by_name: currentUser.name || (currentUser as any).user_name || 'User',
          file_key: fileKey,
          file_name: file.originalname,
          mime_type: file.mimetype,
          size_bytes: file.size,
          context,
          submission_round,
          created_at: new Date().toISOString(),
        };
        attachmentsStore.create(record);
        createdRecords.push(record);

        // Same-instance fast path (served straight off disk without a Mongo round trip);
        // persistAttachment below is what actually makes the file reachable from every
        // instance, which is the part this used to be missing entirely.
        try {
          fs.writeFileSync(path.join(UPLOADS_DIR, fileKey), file.buffer);
        } catch (writeErr) {
          console.error('[attachments] Failed to cache file to local disk:', writeErr);
        }
        await persistAttachment(record, file.buffer);
      }

      // Write ActivityLog entry
      tasksStore.activityLogs.unshift({
        id: 'act-' + Date.now() + '-' + Math.random().toString(36).substring(2, 6),
        task_id: task.id,
        task_title: task.title,
        user_id: currentUser.id,
        user_name: currentUser.name || 'User',
        action: 'ATTACHMENT_UPLOADED',
        field_name: 'attachments',
        new_value: `${createdRecords.length} file(s) attached (${context})`,
        created_at: new Date().toISOString(),
      });

      res.status(201).json(sendSuccess(createdRecords));
    });
  });

  // GET /api/v1/tasks/:taskId/attachments
  apiRouter.get('/tasks/:taskId/attachments', async (req, res, next) => {
    const taskId = req.params.taskId;
    const task = tasksStore.tasks.get(taskId);
    if (!task || task.is_deleted) {
      return next(AppError.notFound(`Task with ID ${taskId} not found`));
    }

    const allUsers = Array.from(dbStore.users.values());
    const currentUser = req.fullUser || {
      id: req.user?.id || '',
      role: req.user?.role || 'EXECUTIVE',
      hierarchy_level: req.user?.hierarchy_level ?? 3,
    } as any;

    if (!canViewTask(currentUser, task, { allUsers, getTask })) {
      return next(AppError.forbidden('You do not have permission to view attachments for this task'));
    }

    // Read straight from MongoDB: attachments are low-volume per task, and a sibling warm
    // instance may have accepted an upload this instance's in-memory map never saw.
    const fromMongo = await fetchAttachmentsByTaskFromMongo(taskId);
    const attachments = fromMongo ?? attachmentsStore.getByTask(taskId);
    res.json(sendSuccess(attachments));
  });

  // Loads the tasks above this one into memory when this instance doesn't have them yet.
  const hydrateAncestors = async (task: Task) => {
    const seen = new Set<string>();
    let parentId = task.parent_task_id;
    while (parentId && !seen.has(parentId)) {
      seen.add(parentId);
      const parent: Task | null | undefined = await tasksStore.getTaskOrHydrate(parentId);
      parentId = parent?.parent_task_id;
    }
  };

  // Current records (MongoDB first: another instance may have changed or deleted a file).
  const loadAttachments = async (taskIds: string[]): Promise<AttachmentRecord[]> =>
    (await fetchAttachmentsByTasksFromMongo(taskIds)) ?? taskIds.flatMap((tid) => attachmentsStore.getByTask(tid));

  // GET /api/v1/tasks/:taskId/parent-attachments — files from the tasks above this one, so a
  // delegated person gets every document unless someone in the chain removed it for them.
  apiRouter.get('/tasks/:taskId/parent-attachments', async (req, res, next) => {
    try {
      const task = tasksStore.tasks.get(req.params.taskId);
      if (!task || task.is_deleted) {
        return next(AppError.notFound(`Task with ID ${req.params.taskId} not found`));
      }
      const currentUser = req.fullUser || dbStore.users.get(req.user?.id || '');
      if (!currentUser) return next(AppError.unauthorized('Authentication required'));
      await hydrateAncestors(task);
      if (!canViewTask(currentUser, task, { allUsers: Array.from(dbStore.users.values()), getTask })) {
        return next(AppError.forbidden('You do not have permission to view this task'));
      }
      const records = await loadAttachments(getAncestorIds(task, getTask));
      res.json(
        sendSuccess(
          records.filter((a) => isFilePassedDown(a, task, getTask)).map((a) => ({ ...a, via_task_id: task.id }))
        )
      );
    } catch (err) {
      next(err);
    }
  });

  // POST /api/v1/attachments/:id/subtask-visibility { task_id, hidden } — remove a file for
  // everyone below task_id, or give it back. The file itself is not deleted.
  apiRouter.post('/attachments/:id/subtask-visibility', async (req, res, next) => {
    try {
      const { task_id, hidden } = req.body || {};
      if (typeof task_id !== 'string' || typeof hidden !== 'boolean') {
        return next(AppError.badRequest('task_id and hidden are required'));
      }
      const task = await tasksStore.getTaskOrHydrate(task_id);
      if (!task || task.is_deleted) return next(AppError.notFound('Task not found'));
      const currentUser = req.fullUser || dbStore.users.get(req.user?.id || '');
      if (!currentUser) return next(AppError.unauthorized('Authentication required'));
      if (
        currentUser.role !== 'ADMIN' &&
        currentUser.id !== task.assigned_to_id &&
        currentUser.id !== task.created_by_id
      ) {
        return next(AppError.forbidden('Only the assigner or assignee can change who gets this file'));
      }
      await hydrateAncestors(task);
      const att = (await loadAttachments([task.id, ...getAncestorIds(task, getTask)])).find(
        (a) => a.id === req.params.id
      );
      if (!att || (att.task_id !== task.id && !isFilePassedDown(att, task, getTask))) {
        return next(AppError.notFound('Attachment not found on this task'));
      }

      await persistAttachmentHidden(att.id, task.id, hidden);
      const others = (att.hidden_for_task_ids || []).filter((tid) => tid !== task.id);
      const hidden_for_task_ids = hidden ? [...others, task.id] : others;
      const cached = attachmentsStore.getById(att.id);
      if (cached) cached.hidden_for_task_ids = hidden_for_task_ids;

      tasksStore.activityLogs.unshift({
        id: 'act-' + Date.now() + '-' + Math.random().toString(36).substring(2, 6),
        task_id: task.id,
        task_title: task.title,
        user_id: currentUser.id,
        user_name: currentUser.name || 'User',
        action: hidden ? 'ATTACHMENT_REMOVED_FROM_SUBTASKS' : 'ATTACHMENT_SHARED_WITH_SUBTASKS',
        field_name: 'attachments',
        new_value: att.file_name,
        created_at: new Date().toISOString(),
      });
      res.json(sendSuccess({ id: att.id, hidden_for_task_ids }));
    } catch (err) {
      next(err);
    }
  });

  // GET /api/v1/tasks/:taskId/subtask-attachments — files uploaded in this task's subtasks
  // (any depth). A group task's assignees each work in their own copy, so the person who
  // assigned it would otherwise never see the files they upload.
  apiRouter.get('/tasks/:taskId/subtask-attachments', async (req, res, next) => {
    const task = tasksStore.tasks.get(req.params.taskId);
    if (!task || task.is_deleted) {
      return next(AppError.notFound(`Task with ID ${req.params.taskId} not found`));
    }
    const allUsers = Array.from(dbStore.users.values());
    const currentUser = req.fullUser || dbStore.users.get(req.user?.id || '');
    if (!currentUser) return next(AppError.unauthorized('Authentication required'));
    if (!canViewTask(currentUser, task, { allUsers, getTask })) {
      return next(AppError.forbidden('You do not have permission to view this task'));
    }

    const all = Array.from(tasksStore.tasks.values()).filter((t) => !t.is_deleted);
    const descendants: Task[] = [];
    const queue = [task.id];
    while (queue.length > 0) {
      const parentId = queue.shift()!;
      for (const child of all) {
        if (child.parent_task_id === parentId && !descendants.includes(child)) {
          descendants.push(child);
          queue.push(child.id);
        }
      }
    }
    if (descendants.length === 0) return res.json(sendSuccess([]));

    const byId = new Map(descendants.map((t) => [t.id, t]));
    const ids = descendants.map((t) => t.id);
    const fromMongo = await fetchAttachmentsByTasksFromMongo(ids);
    const records = fromMongo ?? ids.flatMap((tid) => attachmentsStore.getByTask(tid));
    res.json(
      sendSuccess(
        records.map((a) => {
          const t = byId.get(a.task_id);
          return {
            ...a,
            source_task_title: t?.title || '',
            source_assignee_name: t ? dbStore.users.get(t.assigned_to_id)?.name || t.assigned_to_id : '',
          };
        })
      )
    );
  });

  // GET /api/v1/attachments/:id/download
  apiRouter.get('/attachments/:id/download', async (req, res, next) => {
    const attId = req.params.id;
    let att = attachmentsStore.getById(attId);
    if (!att) {
      att = attachmentsStore.getByFileKey(attId);
    }

    // Self-heal from Mongo (the source of truth across instances) whenever the local
    // in-memory record is missing — a sibling instance may have accepted this upload.
    let mongoBuffer: Buffer | null = null;
    if (!att) {
      const fromMongo = await fetchAttachmentByIdFromMongo(attId);
      if (fromMongo) {
        att = fromMongo.record;
        mongoBuffer = fromMongo.buffer;
        attachmentsStore.create(att);
      }
    }

    if (!att) {
      return next(AppError.notFound('Attachment record not found'));
    }

    const task = tasksStore.tasks.get(att.task_id);
    if (!task || task.is_deleted) {
      return next(AppError.notFound('Parent task not found'));
    }

    const allUsers = Array.from(dbStore.users.values());
    const currentUser = req.fullUser || {
      id: req.user?.id || '',
      role: req.user?.role || 'EXECUTIVE',
      hierarchy_level: req.user?.hierarchy_level ?? 3,
    } as any;

    if (!canViewTask(currentUser, task, { allUsers, getTask })) {
      // Not their task, but the file may be passed down to a subtask they can see. Checked
      // against the current record, so a removed or deleted file stops opening immediately.
      const via = typeof req.query.via === 'string' ? await tasksStore.getTaskOrHydrate(req.query.via) : undefined;
      if (via && !via.is_deleted) await hydrateAncestors(via);
      const current = via ? (await loadAttachments([att.task_id])).find((a) => a.id === att!.id) : undefined;
      const allowed =
        via &&
        !via.is_deleted &&
        current &&
        canViewTask(currentUser, via, { allUsers, getTask }) &&
        isFilePassedDown(current, via, getTask);
      if (!allowed) {
        return next(AppError.forbidden('You do not have permission to view or download attachments for this task'));
      }
    }

    const filePath = path.join(UPLOADS_DIR, att.file_key);
    if (!fs.existsSync(filePath)) {
      // Local disk cache miss (different instance, or this one cold-started since upload)
      // — the record existed locally but its bytes didn't; fetch them from Mongo instead.
      if (!mongoBuffer) {
        const fromMongo = await fetchAttachmentByIdFromMongo(att.id);
        mongoBuffer = fromMongo?.buffer || null;
      }
      if (!mongoBuffer) {
        return next(AppError.notFound('File content not found'));
      }
      try {
        fs.writeFileSync(filePath, mongoBuffer);
      } catch (writeErr) {
        console.error('[attachments] Failed to cache downloaded file to local disk:', writeErr);
      }
    }

    res.setHeader('Content-Type', att.mime_type);
    res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(att.file_name)}"`);
    res.sendFile(filePath);
  });

  // GET /api/v1/attachments/download (query parameter fallback)
  apiRouter.get('/attachments/download', (req, res, next) => {
    const fileKey = req.query.key as string;
    const expires = Number(req.query.expires);
    const sig = req.query.sig as string;

    if (!fileKey) {
      return next(AppError.badRequest('Missing key query parameter'));
    }

    if (expires && sig) {
      const isValid = verifySignedAttachmentUrl(fileKey, expires, sig);
      if (!isValid) {
        return next(AppError.forbidden('Attachment signature is invalid or link has expired'));
      }
    }

    const att = attachmentsStore.getByFileKey(fileKey);
    const filePath = path.join(UPLOADS_DIR, fileKey);
    if (!fs.existsSync(filePath)) {
      return next(AppError.notFound('File missing from disk storage'));
    }

    if (att) {
      const task = tasksStore.tasks.get(att.task_id);
      if (task) {
        const allUsers = Array.from(dbStore.users.values());
        const currentUser = req.fullUser || {
          id: req.user?.id || '',
          role: req.user?.role || 'EXECUTIVE',
          hierarchy_level: req.user?.hierarchy_level ?? 3,
        } as any;
        if (!canViewTask(currentUser, task, { allUsers, getTask })) {
          return next(AppError.forbidden('Access denied to file'));
        }
      }
      res.setHeader('Content-Type', att.mime_type);
      return res.sendFile(filePath);
    }

    res.sendFile(filePath);
  });

  // DELETE /api/v1/attachments/:id
  apiRouter.delete('/attachments/:id', async (req, res, next) => {
    const attId = req.params.id;
    let att = attachmentsStore.getById(attId);
    if (!att) {
      const fromMongo = await fetchAttachmentByIdFromMongo(attId);
      if (fromMongo) {
        att = fromMongo.record;
        attachmentsStore.create(att);
      }
    }
    if (!att) {
      return next(AppError.notFound('Attachment not found'));
    }

    const task = tasksStore.tasks.get(att.task_id);
    if (!task || task.is_deleted) {
      return next(AppError.notFound('Parent task not found'));
    }

    const allUsers = Array.from(dbStore.users.values());
    const currentUser = req.fullUser || {
      id: req.user?.id || '',
      role: req.user?.role || 'EXECUTIVE',
      hierarchy_level: req.user?.hierarchy_level ?? 3,
    } as any;

    if (!canViewTask(currentUser, task, { allUsers, getTask })) {
      return next(AppError.forbidden('Access denied'));
    }

    // Only uploader or ADMIN
    if (currentUser.id !== att.uploaded_by_id && currentUser.role !== 'ADMIN') {
      return next(AppError.forbidden('Only the uploader or an admin can delete this attachment'));
    }

    // Blocked once the task is COMPLETED
    if (task.status === 'COMPLETED') {
      return next(AppError.forbidden('Cannot delete attachments from a completed task'));
    }

    const deleted = attachmentsStore.deleteById(att.id);
    await persistDeleteAttachment(att.id);
    if (!deleted) {
      return next(AppError.notFound('Attachment could not be deleted'));
    }

    tasksStore.activityLogs.unshift({
      id: 'act-' + Date.now() + '-' + Math.random().toString(36).substring(2, 6),
      task_id: task.id,
      task_title: task.title,
      user_id: currentUser.id,
      user_name: currentUser.name || 'User',
      action: 'ATTACHMENT_DELETED',
      field_name: 'attachments',
      new_value: att.file_name,
      created_at: new Date().toISOString(),
    });

    res.json(sendSuccess({ id: att.id, deleted: true }));
  });

  // Legacy POST /attachments/upload compatibility endpoint
  apiRouter.post('/attachments/upload', (req, res, next) => {
    const { filename, mimetype, size } = req.body;
    if (!filename || !mimetype || typeof size !== 'number') {
      return next(AppError.badRequest('Filename, mimetype, and size in bytes are required'));
    }

    const val = validateAttachment(mimetype, size);
    if (!val.valid) {
      return next(AppError.badRequest(val.error || 'Invalid attachment'));
    }

    const fileKey = `att-${Date.now()}-${filename.replace(/[^a-zA-Z0-9.-]/g, '_')}`;
    const signedData = generateSignedAttachmentUrl(fileKey, 3600);

    res.status(201).json(
      sendSuccess({
        fileKey,
        mimetype,
        size,
        downloadUrl: signedData.url,
        expiresAt: signedData.expiresAt,
        message: 'Attachment validated successfully.',
      })
    );
  });

  // HIERARCHY-SCOOPED TEAM WORKLOAD REPORT
  apiRouter.get('/reports/team-load', (req, res, next) => {
    try {
      const requester = req.user!;
      const allActiveUsers = Array.from(dbStore.users.values()).filter((u) => u.is_active);
      const allTasks = Array.from(tasksStore.tasks.values()).filter((t) => !t.is_deleted);

      const isReqAdmin = requester.role === 'ADMIN';
      const requestedUserId = req.query.user_id ? String(req.query.user_id) : null;

      // Allow ADMIN to view from any user's perspective downward using ?user_id=
      let targetUserId = requester.id;
      if (isReqAdmin && requestedUserId) {
        targetUserId = requestedUserId;
      }

      const targetUser = dbStore.users.get(targetUserId);
      if (!targetUser) {
        return next(AppError.notFound('Target user not found'));
      }

      // 1. Get full descendant tree for target user
      const descendantIds = getSubordinateIds(targetUserId, allActiveUsers);

      // Leaf user check: if target user has no subordinates, return 403
      if (descendantIds.length === 0) {
        return next(AppError.forbidden('You do not have access to team workload data. Leaf employees do not have subordinates.'));
      }

      // SECURITY: Subordinate verification
      // Verify that for non-admin requesters, any returned user is strictly in requester's subordinate list
      // and has a hierarchy_level strictly lower (numerically greater) than requester's level.
      const requesterSubordinateSet = isReqAdmin
        ? new Set(allActiveUsers.map((u) => u.id))
        : new Set(getSubordinateIds(requester.id, allActiveUsers));

      const depthParam = req.query.depth === '1' ? '1' : 'all';

      // 2. Helper to compute stats for a single user
      const computeUserStats = (u: any) => {
        const assigned = allTasks.filter((t) => t.assigned_to_id === u.id);
        const openTasks = assigned.filter((t) => t.status !== 'COMPLETED' && t.status !== 'CANCELLED');
        const overdueTasks = assigned.filter(
          (t) =>
            t.status === 'OVERDUE' ||
            (t.status !== 'COMPLETED' && t.status !== 'CANCELLED' && t.due_date && new Date(t.due_date) < new Date())
        );

        const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
        const completedThisWeek = assigned.filter((t) => {
          if (t.status !== 'COMPLETED') return false;
          const compDate = t.completed_at ? new Date(t.completed_at) : t.updated_at ? new Date(t.updated_at) : null;
          return compDate && new Date(compDate) >= sevenDaysAgo;
        });

        return {
          open_tasks: openTasks.length,
          overdue_tasks: overdueTasks.length,
          completed_this_week: completedThisWeek.length,
        };
      };

      // 3. Helper to recursively build tree nodes
      const buildUserNode = (u: any): any => {
        // Direct reports of u
        let directReports = allActiveUsers.filter((report) => report.manager_id === u.id);

        // Security filter: must be in requesterSubordinateSet AND hierarchy_level > requester.hierarchy_level (if not admin)
        directReports = directReports.filter((report) => {
          if (!isReqAdmin) {
            if (!requesterSubordinateSet.has(report.id)) return false;
            if (report.hierarchy_level <= requester.hierarchy_level) return false;
          }
          return true;
        });

        let directReportNodes: any[] = [];
        if (depthParam === 'all') {
          directReportNodes = directReports.map((dr) => buildUserNode(dr));
        }

        return {
          user: {
            id: u.id,
            name: u.name,
            avatar_url: u.avatar_url || null,
            designation: u.designation || '',
            hierarchy_level: u.hierarchy_level,
          },
          stats: computeUserStats(u),
          direct_reports: directReportNodes,
        };
      };

      // Direct reports of targetUserId
      let directReportsOfTarget = allActiveUsers.filter((u) => u.manager_id === targetUserId);

      // Apply security filter
      directReportsOfTarget = directReportsOfTarget.filter((u) => {
        if (!isReqAdmin) {
          if (!requesterSubordinateSet.has(u.id)) return false;
          if (u.hierarchy_level <= requester.hierarchy_level) return false;
        }
        return true;
      });

      const responseTree = directReportsOfTarget.map((u) => buildUserNode(u));

      res.json(sendSuccess(responseTree));
    } catch (err) {
      next(err);
    }
  });

  // GET OPEN TASKS FOR A SPECIFIC SUBORDINATE
  apiRouter.get('/reports/team-load/user/:userId/tasks', (req, res, next) => {
    try {
      const requester = req.user!;
      const targetUserId = req.params.userId;
      const allActiveUsers = Array.from(dbStore.users.values()).filter((u) => u.is_active);

      const targetUser = dbStore.users.get(targetUserId);
      if (!targetUser) {
        return next(AppError.notFound('User not found'));
      }

      // Authorization: :userId must be in requester's subordinate tree (or requester is ADMIN)
      if (requester.role !== 'ADMIN') {
        const subordinateIds = getSubordinateIds(requester.id, allActiveUsers);
        if (!subordinateIds.includes(targetUserId)) {
          return next(AppError.forbidden('Access denied: Specified user is not in your subordinate hierarchy tree.'));
        }
      }

      const assignedTasks = Array.from(tasksStore.tasks.values()).filter(
        (t) => !t.is_deleted && t.assigned_to_id === targetUserId
      );
      const openTasks = assignedTasks.filter((t) => t.status !== 'COMPLETED' && t.status !== 'CANCELLED');
      const enrichedOpenTasks = openTasks.map((t) => enrichTaskWithProgressAndChecklist(t));

      res.json(sendSuccess(enrichedOpenTasks));
    } catch (err) {
      next(err);
    }
  });

  // ACTIVITY FEED
  apiRouter.get('/activity', (req, res) => {
    const allUsers = Array.from(dbStore.users.values());
    const currentUser = req.fullUser || {
      id: req.user?.id || '',
      role: req.user?.role || 'EXECUTIVE',
      hierarchy_level: req.user?.hierarchy_level ?? 3,
    } as any;

    const filtered = tasksStore.activityLogs.filter((log) => {
      const task = tasksStore.tasks.get(log.task_id);
      if (!task || task.is_deleted) return false;
      return canViewTask(currentUser, task, { allUsers, getTask });
    });
    res.json(sendSuccess(filtered));
  });

  // REMINDERS
  apiRouter.get('/reminders', (req, res) => {
    // Scoped strictly to this logged-in user — a reminder is personal, same as a
    // notification, so no ADMIN "see everyone's" bypass here either.
    const userId = req.user?.id || '';
    const myReminders = tasksStore.reminders
      .filter((r) => r.user_id === userId && !r.is_sent)
      .sort((a, b) => new Date(a.remind_at || 0).getTime() - new Date(b.remind_at || 0).getTime());
    res.json(sendSuccess(myReminders));
  });

  // Notifications
  apiRouter.get('/notifications', (req, res) => {
    const userId = req.user?.id || '';
    // Scoped strictly to this logged-in user (plus broadcast 'ALL' notices), and only ever
    // shows UNREAD items — once marked read (clicked, or "mark all read"), a notification is
    // meant to disappear from the panel rather than pile up as old read clutter.
    const userNotifs = tasksStore.notifications.filter(
      (n) => (n.user_id === userId || n.user_id === 'ALL') && !n.is_read
    );
    res.json(sendSuccess(userNotifs));
  });
  apiRouter.patch('/notifications/read-all', async (req, res) => {
    const userId = req.user?.id || '';
    const toPersist: NotificationItem[] = [];
    tasksStore.notifications.forEach((n) => {
      if (n.user_id === userId || n.user_id === 'ALL') {
        if (!n.is_read) toPersist.push(n);
        n.is_read = true;
      }
    });
    // Mutating in place doesn't persist (only .set()/push() trigger the write-through hook)
    // — without this, a periodic Mongo resync reverts these back to unread.
    await Promise.all(toPersist.map((n) => persistNotification(n)));
    res.json(sendSuccess({ message: 'All notifications marked as read' }));
  });
  apiRouter.patch('/notifications/:id/read', async (req, res) => {
    const notif = tasksStore.notifications.find((n) => n.id === req.params.id);
    if (notif) {
      notif.is_read = true;
      await persistNotification(notif);
    }
    res.json(sendSuccess({ id: req.params.id, is_read: true }));
  });

  // WEB PUSH — lets a device (phone or laptop) register to receive real OS-level
  // notifications (with sound) for this user even while the tab/browser is closed.
  apiRouter.get('/push/vapid-public-key', (req, res) => {
    res.json(sendSuccess({ publicKey: process.env.VAPID_PUBLIC_KEY || '' }));
  });
  apiRouter.post('/push/subscribe', (req, res) => {
    const userId = req.user?.id || '';
    const { endpoint, keys } = req.body || {};
    if (!endpoint || !keys?.p256dh || !keys?.auth) {
      res.status(400).json({ success: false, error: { message: 'Invalid push subscription' } });
      return;
    }
    tasksStore.pushSubscriptions.set(endpoint, {
      endpoint,
      user_id: userId,
      keys: { p256dh: keys.p256dh, auth: keys.auth },
      created_at: new Date().toISOString(),
    });
    res.json(sendSuccess({ subscribed: true }));
  });
  apiRouter.post('/push/unsubscribe', (req, res) => {
    const { endpoint } = req.body || {};
    if (endpoint) tasksStore.pushSubscriptions.delete(endpoint);
    res.json(sendSuccess({ unsubscribed: true }));
  });

  // Conversations & Messages Stateful Store
  interface ConversationParticipantData {
    id: string;
    name: string;
    designation: string;
    department: string;
    role: string;
  }

  interface ConversationData {
    id: string;
    // DIRECT: one-to-one, GROUP: user-created group, HEADS: auto-managed department heads channel
    kind?: 'DIRECT' | 'GROUP' | 'HEADS';
    name?: string | null;
    created_by_id?: string;
    participantIds: string[];
    participants: ConversationParticipantData[];
    lastMessage: {
      text: string;
      senderId: string;
      created_at: string;
    } | null;
    unreadCounts: Record<string, number>;
    updated_at: string;
  }

  interface MessageData {
    id: string;
    conversationId: string;
    senderId: string;
    senderName: string;
    senderDesignation: string;
    content: string;
    created_at: string;
  }

  const conversationsList: ConversationData[] = [];
  const messagesMap = new Map<string, MessageData[]>();

  // Conversations/messages previously only loaded once per cold start via a fire-and-forget
  // promise, with no periodic refresh — so (a) a request landing before that promise
  // resolved saw an empty list ("Messages shows blank"), and (b) a message sent on a sibling
  // Vercel instance was invisible here until this instance happened to cold-start again
  // ("didn't see the previous message"). Resynced the same way tasks/notifications are:
  // once synchronously before the first request, then periodically while stale.
  let lastConvResyncAt = 0;
  async function resyncConversationsIfStale(thresholdMs = 8000) {
    const now = Date.now();
    if (conversationsList.length > 0 && now - lastConvResyncAt < thresholdMs) return;
    lastConvResyncAt = now;
    try {
      const loadedConvs = await loadConversationsFromMongo();
      for (const conv of loadedConvs) {
        const existingIdx = conversationsList.findIndex((c) => c.id === conv.id);
        if (existingIdx >= 0) conversationsList.splice(existingIdx, 1);
        conversationsList.push(conv);
        const msgs = await loadMessagesFromMongo(conv.id);
        messagesMap.set(conv.id, msgs);
      }
    } catch (err) {
      console.error('[MongoDB] Error during conversation resync:', err);
    }
  }

  const HEADS_CHANNEL_ID = 'conv-dept-heads';
  const LEGACY_ADMIN_ALIAS_ID = 'usr-admin-001';

  const toParticipant = (u: User): ConversationParticipantData => ({
    id: u.id,
    name: u.name,
    designation: u.designation,
    department: u.department,
    role: u.role,
  });

  // Keeps the Department Heads channel in sync with the current active heads (plus admins)
  function syncHeadsChannel(): ConversationData {
    const members = Array.from(dbStore.users.values()).filter(
      (u) => u.is_active && u.id !== LEGACY_ADMIN_ALIAS_ID && (u.role === 'DEPT_HEAD' || u.role === 'ADMIN')
    );
    let channel = conversationsList.find((c) => c.id === HEADS_CHANNEL_ID);
    if (!channel) {
      channel = {
        id: HEADS_CHANNEL_ID,
        kind: 'HEADS',
        name: 'Department Heads',
        participantIds: [],
        participants: [],
        lastMessage: null,
        unreadCounts: {},
        updated_at: new Date().toISOString(),
      };
      conversationsList.push(channel);
      messagesMap.set(channel.id, []);
    }

    const memberIds = members.map((m) => m.id).sort();
    const changed = memberIds.join(',') !== [...channel.participantIds].sort().join(',');
    if (changed) {
      channel.participantIds = memberIds;
      channel.participants = members.map(toParticipant);
      memberIds.forEach((id) => {
        if (channel!.unreadCounts[id] === undefined) channel!.unreadCounts[id] = 0;
      });
      persistConversation(channel);
    }
    return channel;
  }

  function serializeConversation(c: ConversationData, currentUserId: string) {
    const enrichedParticipants = c.participantIds.map((pid) => {
      const dbUser = dbStore.users.get(pid);
      if (dbUser) return toParticipant(dbUser);
      return c.participants.find((p) => p.id === pid) || { id: pid, name: 'Former member', designation: '', department: '', role: '' };
    });

    const kind = c.kind || 'DIRECT';
    const otherParticipant = enrichedParticipants.find((p) => p.id !== currentUserId) || enrichedParticipants[0];
    return {
      id: c.id,
      kind,
      isGroup: kind !== 'DIRECT',
      name: kind === 'DIRECT' ? otherParticipant?.name : c.name || 'Group',
      participant: otherParticipant,
      participants: enrichedParticipants,
      lastMessage: c.lastMessage,
      unreadCount: c.unreadCounts[currentUserId] || 0,
      updated_at: c.updated_at,
    };
  }

  // Initial hydration now happens via resyncConversationsIfStale() on the first request
  // (see the apiRouter resync middleware) instead of a fire-and-forget promise here, so a
  // request can no longer race past it and see an empty list.

  // GET /conversations
  apiRouter.get('/conversations', (req, res) => {
    const currentUserId = req.user?.id || '';
    syncHeadsChannel();

    // Scoped strictly to conversations this logged-in user is actually a participant in.
    const userConversations = conversationsList
      .filter((c) => c.participantIds.includes(currentUserId))
      .map((c) => serializeConversation(c, currentUserId))
      .sort((a, b) => new Date(b.updated_at).getTime() - new Date(a.updated_at).getTime());

    res.json(sendSuccess(userConversations));
  });

  // POST /conversations
  // - { recipient_id }                 -> create or get the 1:1 conversation
  // - { participant_ids[], name }      -> create a group conversation (anyone can chat with anyone)
  apiRouter.post('/conversations', async (req, res, next) => {
    const currentUserId = req.user?.id || '';
    const currentUserObj = dbStore.users.get(currentUserId);
    if (!currentUserObj) {
      return next(AppError.unauthorized('Current user not found'));
    }

    const { recipient_id, participant_ids, name } = req.body;

    if (Array.isArray(participant_ids)) {
      const groupName = typeof name === 'string' ? name.trim().slice(0, 80) : '';
      if (!groupName) {
        return next(AppError.badRequest('Group name is required'));
      }

      const memberIds = Array.from(new Set<string>([currentUserId, ...participant_ids.map(String)]));
      // A just-created employee may not be in this instance's in-memory users cache yet
      // (see fetchUserByIdFromMongo) — fall back to a direct Mongo lookup on a miss instead
      // of failing the whole group with "member not found".
      const members = (
        await Promise.all(
          memberIds.map(async (id) => dbStore.users.get(id) || (await fetchUserByIdFromMongo(id)))
        )
      ).filter((u): u is User => Boolean(u && u.is_active));
      if (members.length !== memberIds.length) {
        return next(AppError.badRequest('One or more selected members were not found'));
      }
      if (members.length < 3) {
        return next(AppError.badRequest('A group needs at least two other members'));
      }

      const group: ConversationData = {
        id: 'conv-grp-' + Date.now(),
        kind: 'GROUP',
        name: sanitizeRichText(groupName),
        created_by_id: currentUserId,
        participantIds: members.map((m) => m.id),
        participants: members.map(toParticipant),
        lastMessage: null,
        unreadCounts: Object.fromEntries(members.map((m) => [m.id, 0])),
        updated_at: new Date().toISOString(),
      };
      conversationsList.unshift(group);
      messagesMap.set(group.id, []);
      persistConversation(group);

      return res.status(201).json(sendSuccess(serializeConversation(group, currentUserId)));
    }

    if (!recipient_id) {
      return next(AppError.badRequest('Recipient ID is required'));
    }

    if (recipient_id === currentUserId) {
      return next(AppError.badRequest('Cannot start a conversation with yourself'));
    }

    const recipient = dbStore.users.get(recipient_id) || (await fetchUserByIdFromMongo(recipient_id));
    if (!recipient) {
      return next(AppError.notFound('Recipient user not found'));
    }

    // Check if a 1:1 conversation already exists (ignore groups that happen to contain both users)
    let existing = conversationsList.find(
      (c) =>
        (c.kind || 'DIRECT') === 'DIRECT' &&
        c.participantIds.length === 2 &&
        c.participantIds.includes(currentUserId) &&
        c.participantIds.includes(recipient_id)
    );

    if (!existing) {
      existing = {
        id: 'conv-' + Date.now(),
        kind: 'DIRECT',
        participantIds: [currentUserId, recipient_id],
        participants: [toParticipant(currentUserObj), toParticipant(recipient)],
        lastMessage: null,
        unreadCounts: { [currentUserId]: 0, [recipient_id]: 0 },
        updated_at: new Date().toISOString(),
      };
      conversationsList.unshift(existing);
      messagesMap.set(existing.id, []);
      persistConversation(existing);
    }

    res.status(201).json(sendSuccess(serializeConversation(existing, currentUserId)));
  });

  // Look up a conversation and make sure the requester is a participant
  function getParticipantConversation(req: express.Request): ConversationData | AppError {
    const currentUserId = req.user?.id || '';
    if (req.params.id === HEADS_CHANNEL_ID) syncHeadsChannel();
    const conversation = conversationsList.find((c) => c.id === req.params.id);
    if (!conversation) {
      return AppError.notFound('Conversation not found');
    }
    if (!conversation.participantIds.includes(currentUserId)) {
      return AppError.forbidden('You are not a participant in this conversation');
    }
    return conversation;
  }

  // GET /conversations/:id/messages
  apiRouter.get('/conversations/:id/messages', (req, res, next) => {
    const currentUserId = req.user?.id || '';
    const conversation = getParticipantConversation(req);
    if (conversation instanceof AppError) {
      return next(conversation);
    }

    // Reset unread count for current user. Mutating the object in place doesn't persist it
    // (only .set()/push() on the Persisted wrappers do) — without this, the periodic
    // cross-instance resync pulls the old non-zero count back from Mongo a few seconds
    // later and the "unread" badge reappears on a conversation you already opened.
    if (conversation.unreadCounts[currentUserId] !== 0) {
      conversation.unreadCounts[currentUserId] = 0;
      persistConversation(conversation);
    }

    const msgs = messagesMap.get(req.params.id) || [];
    const enrichedMsgs = msgs.map((m) => {
      const dbUser = dbStore.users.get(m.senderId);
      return {
        ...m,
        senderName: dbUser ? dbUser.name : m.senderName,
        senderDesignation: dbUser ? dbUser.designation : m.senderDesignation,
      };
    });
    res.json(sendSuccess(enrichedMsgs));
  });

  // POST /conversations/:id/messages
  apiRouter.post('/conversations/:id/messages', (req, res, next) => {
    const currentUserId = req.user?.id || '';
    const currentUserObj = dbStore.users.get(currentUserId);

    const { content } = req.body;
    if (!content || !content.trim()) {
      return next(AppError.badRequest('Message content cannot be empty'));
    }

    const conversation = getParticipantConversation(req);
    if (conversation instanceof AppError) {
      return next(conversation);
    }

    const cleanContent = sanitizeRichText(content.trim());
    const newMsg: MessageData = {
      id: 'msg-' + Date.now() + '-' + Math.random().toString(36).substring(2, 6),
      conversationId: conversation.id,
      senderId: currentUserId,
      senderName: currentUserObj?.name || 'User',
      senderDesignation: currentUserObj?.designation || 'Team Member',
      content: cleanContent,
      created_at: new Date().toISOString(),
    };

    const msgs = messagesMap.get(conversation.id) || [];
    msgs.push(newMsg);
    messagesMap.set(conversation.id, msgs);

    // Update conversation meta
    conversation.lastMessage = {
      text: cleanContent,
      senderId: currentUserId,
      created_at: newMsg.created_at,
    };
    conversation.updated_at = newMsg.created_at;

    // Increment unread count for other participants
    conversation.participantIds.forEach((pid) => {
      if (pid !== currentUserId) {
        conversation.unreadCounts[pid] = (conversation.unreadCounts[pid] || 0) + 1;
      }
    });

    // Persist to MongoDB
    persistMessage(newMsg);
    persistConversation(conversation);

    // Real-time delivery only to this conversation's participants
    try {
      const io = getIO();
      if (io) {
        conversation.participantIds.forEach((pid) => {
          io.to(`user:${pid}`).emit('conversation:message', {
            conversationId: conversation.id,
            message: newMsg,
          });
        });
      }
    } catch (e) {
      console.error('Failed to emit socket message event:', e);
    }

    res.status(201).json(sendSuccess(newMsg));
  });

  app.use('/api/v1', apiRouter);

  // Global Error Handler
  app.use(errorHandler);

  return app;
}

async function startServer() {
  const app = createApp();
  const PORT = Number(process.env.PORT) || 3000;

  // Create HTTP server for Socket.IO
  const httpServer = http.createServer(app);
  initializeSockets(httpServer);
  initializeCronJobs();

  // Vite Middleware in Dev Mode with fallback
  const distPath = path.join(process.cwd(), 'dist');
  // `npm run dev` passes --dev: always serve the live Vite app, even if .env says
  // NODE_ENV=production and an old dist/ build is lying around (that combination served a
  // stale dist/index.html whose JS bundle no longer existed -> blank page).
  const forceDev = process.argv.includes('--dev');
  if (!forceDev && process.env.NODE_ENV === 'production' && fs.existsSync(path.join(distPath, 'index.html'))) {
    app.use(express.static(distPath));
    app.get('*', (req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  } else {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);

    // SPA fallback: transform and serve index.html for client-side routing
    app.use('*', async (req, res, next) => {
      try {
        const url = req.originalUrl;
        const indexPath = path.resolve(process.cwd(), 'index.html');
        if (fs.existsSync(indexPath)) {
          let template = fs.readFileSync(indexPath, 'utf-8');
          template = await vite.transformIndexHtml(url, template);
          res.status(200).set({ 'Content-Type': 'text/html' }).end(template);
        } else {
          next();
        }
      } catch (e) {
        next(e);
      }
    });
  }

  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(`Server running on http://0.0.0.0:${PORT}`);
  });

  // Connect to MongoDB Atlas in background without delaying port 3000 readiness
  initMongoDB().catch((err) => {
    console.warn('[MongoDB] Background connection error:', err?.message || err);
  });
}

// On Vercel the app is served by api/index.ts instead of a long-running server
if (!process.env.VERCEL) {
  startServer();
}
