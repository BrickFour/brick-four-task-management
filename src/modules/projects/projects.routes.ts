import { Router, Request } from 'express';
import { authenticate } from '../../middleware/auth';
import { resyncIfStale } from '../../db/mongodb';
import { projectsStore } from '../../db/projectsStore';
import { tasksStore } from '../../db/tasksStore';
import { dbStore } from '../../db/prisma';
import { sendSuccess } from '../../utils/envelope';
import { AppError } from '../../utils/errors';
import { notifyUser } from '../../utils/notify';
import { Project, ProjectStatus, ProjectWithStats, Task, User } from '../../types';

const router = Router();

router.use(authenticate);
router.use(async (_req, _res, next) => {
  await resyncIfStale();
  next();
});

const STATUSES: ProjectStatus[] = ['ACTIVE', 'ON_HOLD', 'COMPLETED'];

function currentUserOf(req: Request): User {
  const user = req.fullUser || dbStore.users.get(req.user?.id || '');
  if (!user) throw AppError.unauthorized('Authentication required');
  return user;
}

/** Admins and department heads (hierarchy level 0-1) may create projects. */
export function canCreateProjects(user: Pick<User, 'role' | 'hierarchy_level'>): boolean {
  return user.role === 'ADMIN' || user.hierarchy_level <= 1;
}

/** Admins and the project's creator may edit it, change its team, or delete it. */
export function canManageProject(user: Pick<User, 'id' | 'role'>, project: Project): boolean {
  return user.role === 'ADMIN' || project.created_by_id === user.id;
}

/** Admins see every project; everyone else sees the ones they created or are a member of. */
export function canSeeProject(user: Pick<User, 'id' | 'role'>, project: Project): boolean {
  return user.role === 'ADMIN' || project.created_by_id === user.id || project.member_ids.includes(user.id);
}

function cleanMemberIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const ids = Array.from(new Set(raw.filter((v): v is string => typeof v === 'string')));
  for (const id of ids) {
    const u = dbStore.users.get(id);
    if (!u || !u.is_active) throw AppError.badRequest(`Employee ${id} not found or inactive`);
  }
  return ids;
}

export function computeProjectStats(projectId: string, tasks?: Task[]) {
  const all = (tasks || Array.from(tasksStore.tasks.values())).filter(
    (t) => !t.is_deleted && t.project_id === projectId && t.status !== 'CANCELLED'
  );
  // Count only top-level work items (not delegated sub-copies) so one piece of work isn't
  // counted once per person it was handed down to.
  const topLevel = all.filter((t) => !t.parent_task_id || !all.some((p) => p.id === t.parent_task_id));
  const completed = topLevel.filter((t) => t.status === 'COMPLETED').length;
  const overdue = topLevel.filter((t) => t.status !== 'COMPLETED' && t.is_overdue).length;
  const progressSum = topLevel.reduce((sum, t) => sum + (t.status === 'COMPLETED' ? 100 : t.progress_percent || 0), 0);
  return {
    total: topLevel.length,
    open: topLevel.length - completed,
    completed,
    overdue,
    progress_percent: topLevel.length ? Math.round(progressSum / topLevel.length) : 0,
  };
}

function withStats(project: Project, viewer: User, tasks: Task[]): ProjectWithStats {
  const members = project.member_ids
    .map((id) => dbStore.users.get(id))
    .filter((u): u is User => Boolean(u) && Boolean(u!.is_active))
    .map((u) => ({ id: u.id, name: u.name, designation: u.designation, department: u.department }));
  return {
    ...project,
    created_by_name: dbStore.users.get(project.created_by_id)?.name || project.created_by_id,
    members,
    stats: computeProjectStats(project.id, tasks),
    can_manage: canManageProject(viewer, project),
  };
}

// LIST projects visible to the current user (with task stats)
router.get('/', (req, res, next) => {
  try {
    const user = currentUserOf(req);
    const tasks = Array.from(tasksStore.tasks.values());
    const list = projectsStore
      .all()
      .filter((p) => canSeeProject(user, p))
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((p) => withStats(p, user, tasks));
    res.json(sendSuccess({ projects: list, can_create: canCreateProjects(user) }));
  } catch (err) {
    next(err);
  }
});

// CREATE
router.post('/', (req, res, next) => {
  try {
    const user = currentUserOf(req);
    if (!canCreateProjects(user)) {
      throw AppError.forbidden('Only admins and department heads can create projects');
    }
    const name = String(req.body?.name || '').trim();
    if (!name) throw AppError.badRequest('Project name is required');
    if (projectsStore.all().some((p) => p.name.toLowerCase() === name.toLowerCase())) {
      throw AppError.badRequest(`A project named "${name}" already exists`);
    }
    const status: ProjectStatus = STATUSES.includes(req.body?.status) ? req.body.status : 'ACTIVE';
    const memberIds = cleanMemberIds(req.body?.member_ids);
    const now = new Date().toISOString();
    const project: Project = {
      id: 'prj-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6),
      name,
      description: String(req.body?.description || '').trim() || null,
      status,
      member_ids: memberIds,
      created_by_id: user.id,
      created_at: now,
      updated_at: now,
    };
    projectsStore.save(project);

    for (const id of memberIds) {
      if (id === user.id) continue;
      notifyUser(id, 'Added to Project', `${user.name} added you to the project "${project.name}"`, 'PROJECT_MEMBER_ADDED');
    }

    res.status(201).json(sendSuccess(withStats(project, user, Array.from(tasksStore.tasks.values()))));
  } catch (err) {
    next(err);
  }
});

// UPDATE name / description / status / team
router.patch('/:id', (req, res, next) => {
  try {
    const user = currentUserOf(req);
    const project = projectsStore.get(req.params.id);
    if (!project || !canSeeProject(user, project)) throw AppError.notFound('Project not found');
    if (!canManageProject(user, project)) {
      throw AppError.forbidden('Only an admin or the project creator can edit this project');
    }

    const { name, description, status, member_ids } = req.body || {};
    if (name !== undefined) {
      const trimmed = String(name).trim();
      if (!trimmed) throw AppError.badRequest('Project name is required');
      const clash = projectsStore
        .all()
        .some((p) => p.id !== project.id && p.name.toLowerCase() === trimmed.toLowerCase());
      if (clash) throw AppError.badRequest(`A project named "${trimmed}" already exists`);
      project.name = trimmed;
    }
    if (description !== undefined) project.description = String(description || '').trim() || null;
    if (status !== undefined) {
      if (!STATUSES.includes(status)) throw AppError.badRequest('Invalid project status');
      project.status = status;
    }
    if (member_ids !== undefined) {
      const next = cleanMemberIds(member_ids);
      const added = next.filter((id) => !project.member_ids.includes(id));
      project.member_ids = next;
      for (const id of added) {
        if (id === user.id) continue;
        notifyUser(id, 'Added to Project', `${user.name} added you to the project "${project.name}"`, 'PROJECT_MEMBER_ADDED');
      }
    }
    project.updated_at = new Date().toISOString();
    projectsStore.save(project);
    res.json(sendSuccess(withStats(project, user, Array.from(tasksStore.tasks.values()))));
  } catch (err) {
    next(err);
  }
});

// DELETE — tasks are kept, they just stop belonging to the project.
router.delete('/:id', (req, res, next) => {
  try {
    const user = currentUserOf(req);
    const project = projectsStore.get(req.params.id);
    if (!project || !canSeeProject(user, project)) throw AppError.notFound('Project not found');
    if (!canManageProject(user, project)) {
      throw AppError.forbidden('Only an admin or the project creator can delete this project');
    }
    let unlinked = 0;
    for (const task of tasksStore.tasks.values()) {
      if (task.project_id === project.id) {
        task.project_id = null;
        task.updated_at = new Date().toISOString();
        tasksStore.tasks.set(task.id, task); // persists
        unlinked++;
      }
    }
    projectsStore.remove(project.id);
    res.json(sendSuccess({ id: project.id, unlinked_tasks: unlinked }));
  } catch (err) {
    next(err);
  }
});

export default router;
