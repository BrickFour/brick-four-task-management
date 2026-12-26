import { Router, Request } from 'express';
import { authenticate } from '../../middleware/auth';
import { getMongoDb, isMongoConnected } from '../../db/mongodb';
import { dbStore } from '../../db/prisma';
import { sendSuccess } from '../../utils/envelope';
import { AppError } from '../../utils/errors';
import { User } from '../../types';

/**
 * Departments that an admin has created. Read and written straight to MongoDB (the list is
 * tiny), so every Vercel instance sees a new department at once. Departments that are already
 * used by employees are merged into the list, so nothing existing disappears.
 */

export interface DepartmentRecord {
  id: string;
  name: string;
  created_by_id: string;
  created_at: string;
}

const router = Router();
router.use(authenticate);

// Used only when MongoDB is not connected (local dev without a database).
const memory = new Map<string, DepartmentRecord>();

function col() {
  const db = getMongoDb();
  return db && isMongoConnected() ? db.collection<DepartmentRecord>('departments') : null;
}

async function listCreated(): Promise<DepartmentRecord[]> {
  const c = col();
  if (!c) return Array.from(memory.values());
  const docs = await c.find({}, { projection: { _id: 0 } }).toArray();
  return docs as DepartmentRecord[];
}

function currentUserOf(req: Request): User {
  const user = req.fullUser || dbStore.users.get(req.user?.id || '');
  if (!user) throw AppError.unauthorized('Authentication required');
  return user;
}

const norm = (s: string) => s.trim().replace(/\s+/g, ' ');

// GET /api/v1/departments → [{ name, id?, employee_count, created }]
router.get('/', async (_req, res, next) => {
  try {
    const created = await listCreated();
    const counts = new Map<string, number>();
    for (const u of dbStore.users.values()) {
      if (!u.is_active || !u.department) continue;
      const name = norm(u.department);
      counts.set(name, (counts.get(name) || 0) + 1);
    }
    const byKey = new Map<string, { id: string | null; name: string; employee_count: number; created: boolean }>();
    for (const d of created) {
      byKey.set(d.name.toLowerCase(), { id: d.id, name: d.name, employee_count: 0, created: true });
    }
    for (const [name, count] of counts) {
      const existing = byKey.get(name.toLowerCase());
      if (existing) existing.employee_count += count;
      else byKey.set(name.toLowerCase(), { id: null, name, employee_count: count, created: false });
    }
    const list = Array.from(byKey.values()).sort((a, b) => a.name.localeCompare(b.name));
    res.json(sendSuccess(list));
  } catch (err) {
    next(err);
  }
});

// POST /api/v1/departments { name } — admin only
router.post('/', async (req, res, next) => {
  try {
    const user = currentUserOf(req);
    if (user.role !== 'ADMIN') throw AppError.forbidden('Only an admin can create departments');
    const name = norm(String(req.body?.name || ''));
    if (!name) throw AppError.badRequest('Department name is required');
    if (name.length > 60) throw AppError.badRequest('Department name is too long (max 60 characters)');

    const created = await listCreated();
    const inUse = Array.from(dbStore.users.values()).some(
      (u) => u.department && norm(u.department).toLowerCase() === name.toLowerCase()
    );
    if (inUse || created.some((d) => d.name.toLowerCase() === name.toLowerCase())) {
      throw AppError.badRequest(`The department "${name}" already exists`);
    }

    const record: DepartmentRecord = {
      id: 'dept-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6),
      name,
      created_by_id: user.id,
      created_at: new Date().toISOString(),
    };
    const c = col();
    if (c) await c.insertOne({ ...record });
    else memory.set(record.id, record);
    res.status(201).json(sendSuccess(record));
  } catch (err) {
    next(err);
  }
});

// DELETE /api/v1/departments/:id — admin only, and only while no employee is in it
router.delete('/:id', async (req, res, next) => {
  try {
    const user = currentUserOf(req);
    if (user.role !== 'ADMIN') throw AppError.forbidden('Only an admin can delete departments');
    const created = await listCreated();
    const dept = created.find((d) => d.id === req.params.id);
    if (!dept) throw AppError.notFound('Department not found');
    const members = Array.from(dbStore.users.values()).filter(
      (u) => u.is_active && u.department && norm(u.department).toLowerCase() === dept.name.toLowerCase()
    ).length;
    if (members > 0) {
      throw AppError.badRequest(
        `"${dept.name}" still has ${members} employee(s). Move them to another department first.`
      );
    }
    const c = col();
    if (c) await c.deleteOne({ id: dept.id });
    else memory.delete(dept.id);
    res.json(sendSuccess({ id: dept.id }));
  } catch (err) {
    next(err);
  }
});

export default router;
