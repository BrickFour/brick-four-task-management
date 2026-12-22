import React, { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  FolderKanban,
  Plus,
  Search,
  X,
  Users,
  Pencil,
  Trash2,
  AlertTriangle,
  CheckCircle2,
  ArrowRight,
  AlertCircle,
} from 'lucide-react';

import { apiClient } from '../api/client';
import { VoiceInputButton, appendSpoken } from '../components/VoiceInputButton';
import { ProjectStatus, ProjectWithStats, User } from '../types';
import { useProjects, PROJECT_STATUS_LABELS, PROJECT_STATUS_STYLES } from '../hooks/useProjects';
import { showToast } from '../store/toastStore';
import { useAuthStore } from '../store/authStore';

const STATUS_OPTIONS: ProjectStatus[] = ['ACTIVE', 'ON_HOLD', 'COMPLETED'];

function initials(name: string) {
  return name
    .split(' ')
    .filter(Boolean)
    .slice(0, 2)
    .map((p) => p[0]?.toUpperCase())
    .join('');
}

export function ProjectsPage() {
  const queryClient = useQueryClient();
  const { projects, canCreate, isLoading, isError } = useProjects();
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<'ALL' | ProjectStatus>('ALL');
  const [editing, setEditing] = useState<ProjectWithStats | 'new' | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<ProjectWithStats | null>(null);

  const deleteMutation = useMutation({
    mutationFn: async (id: string) => apiClient.delete(`/projects/${id}`),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['projects'] });
      queryClient.invalidateQueries({ queryKey: ['tasks'] });
      queryClient.invalidateQueries({ queryKey: ['dashboard-kpis'] });
      showToast({ type: 'success', title: 'Project deleted', message: 'Its tasks were kept, without a project.' });
      setConfirmDelete(null);
    },
    onError: (err: any) => {
      showToast({
        type: 'error',
        title: 'Could not delete project',
        message: err?.response?.data?.error?.message || err?.message || 'Please try again.',
      });
    },
  });

  const filtered = projects.filter((p) => {
    if (statusFilter !== 'ALL' && p.status !== statusFilter) return false;
    if (!search.trim()) return true;
    const q = search.toLowerCase();
    return (
      p.name.toLowerCase().includes(q) ||
      (p.description || '').toLowerCase().includes(q) ||
      p.members.some((m) => m.name.toLowerCase().includes(q))
    );
  });

  return (
    <div className="space-y-5 pb-12">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 bg-white p-5 sm:p-6 rounded-3xl border border-slate-200/80 shadow-xs">
        <div>
          <div className="flex items-center gap-2 mb-1">
            <span className="p-2 rounded-xl bg-indigo-50 text-indigo-600 border border-indigo-100">
              <FolderKanban size={20} />
            </span>
            <h1 className="text-xl font-bold text-slate-900 tracking-tight">Projects</h1>
          </div>
          <p className="text-xs text-slate-500">
            Group tasks by project and manage who works on each one.
          </p>
        </div>
        {canCreate && (
          <button
            onClick={() => setEditing('new')}
            className="w-full sm:w-auto justify-center px-4 py-2.5 bg-indigo-600 hover:bg-indigo-700 text-white font-semibold text-xs rounded-xl shadow-md shadow-indigo-600/30 inline-flex items-center gap-2 transition-all"
          >
            <Plus size={16} />
            <span>New Project</span>
          </button>
        )}
      </div>

      {/* Filters */}
      <div className="bg-white p-3 sm:p-4 rounded-2xl border border-slate-200/80 shadow-xs flex flex-col sm:flex-row gap-3">
        <div className="relative flex-1">
          <Search size={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search projects or team members..."
            className="w-full pl-9 pr-4 py-2 text-sm sm:text-xs bg-slate-50 border border-slate-200 rounded-xl focus:bg-white focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500"
          />
        </div>
        <div className="flex items-center gap-1 bg-slate-100 p-1 rounded-xl overflow-x-auto">
          {(['ALL', ...STATUS_OPTIONS] as const).map((s) => (
            <button
              key={s}
              onClick={() => setStatusFilter(s)}
              className={`px-3 py-1.5 text-xs font-semibold rounded-lg whitespace-nowrap transition-all ${
                statusFilter === s ? 'bg-white text-indigo-700 shadow-xs font-bold' : 'text-slate-500 hover:text-slate-800'
              }`}
            >
              {s === 'ALL' ? 'All' : PROJECT_STATUS_LABELS[s]}
            </button>
          ))}
        </div>
      </div>

      {/* Project cards */}
      {isLoading ? (
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
          {[1, 2, 3].map((i) => (
            <div key={i} className="h-48 bg-slate-100 animate-pulse rounded-2xl" />
          ))}
        </div>
      ) : isError ? (
        <div className="p-6 bg-red-50 border border-red-200 rounded-2xl text-xs text-red-700 font-medium">
          Could not load projects. Please refresh the page.
        </div>
      ) : filtered.length === 0 ? (
        <div className="text-center py-16 px-4 bg-white rounded-2xl border border-slate-200/80">
          <FolderKanban size={40} className="mx-auto text-slate-300 mb-3" />
          <h3 className="text-sm font-bold text-slate-800">
            {projects.length === 0 ? 'No projects yet' : 'No projects match your filters'}
          </h3>
          <p className="text-xs text-slate-500 mt-1 max-w-sm mx-auto">
            {projects.length === 0
              ? canCreate
                ? 'Create a project, add the employees working on it, then assign tasks to it.'
                : 'You will see projects here once you are added to one.'
              : 'Try a different search or status.'}
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
          {filtered.map((p) => (
            <div
              key={p.id}
              className="bg-white rounded-2xl border border-slate-200/80 shadow-xs p-5 flex flex-col gap-4"
            >
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <h3 className="text-sm font-bold text-slate-900 break-words">{p.name}</h3>
                  <p className="text-[11px] text-slate-400 mt-0.5">Created by {p.created_by_name}</p>
                </div>
                <span
                  className={`shrink-0 px-2 py-0.5 rounded-md text-[10px] font-bold border ${PROJECT_STATUS_STYLES[p.status]}`}
                >
                  {PROJECT_STATUS_LABELS[p.status]}
                </span>
              </div>

              {p.description && <p className="text-xs text-slate-600 line-clamp-3">{p.description}</p>}

              {/* Progress */}
              <div className="space-y-1">
                <div className="flex justify-between text-[11px] text-slate-600 font-semibold">
                  <span>Progress</span>
                  <span>{p.stats.progress_percent}%</span>
                </div>
                <div className="w-full bg-slate-100 h-2 rounded-full overflow-hidden">
                  <div className="bg-indigo-600 h-full rounded-full" style={{ width: `${p.stats.progress_percent}%` }} />
                </div>
              </div>

              {/* Stats */}
              <div className="grid grid-cols-3 gap-2 text-center">
                <div className="p-2 rounded-xl bg-slate-50 border border-slate-100">
                  <p className="text-base font-black text-slate-900">{p.stats.open}</p>
                  <p className="text-[10px] text-slate-500 font-medium">Open</p>
                </div>
                <div className="p-2 rounded-xl bg-emerald-50 border border-emerald-100">
                  <p className="text-base font-black text-emerald-800 flex items-center justify-center gap-1">
                    <CheckCircle2 size={13} /> {p.stats.completed}
                  </p>
                  <p className="text-[10px] text-emerald-700 font-medium">Done</p>
                </div>
                <div className="p-2 rounded-xl bg-red-50 border border-red-100">
                  <p className="text-base font-black text-red-800 flex items-center justify-center gap-1">
                    <AlertTriangle size={13} /> {p.stats.overdue}
                  </p>
                  <p className="text-[10px] text-red-700 font-medium">Overdue</p>
                </div>
              </div>

              {/* Team — count + avatars only; full member list is shown inside the project */}
              <div className="flex items-center gap-2 text-slate-500">
                <Users size={13} className="shrink-0" />
                {p.members.length === 0 ? (
                  <span className="text-xs text-slate-400">No employees added yet.</span>
                ) : (
                  <>
                    <div className="flex -space-x-1.5">
                      {p.members.slice(0, 5).map((m) => (
                        <span
                          key={m.id}
                          className="w-6 h-6 rounded-full bg-indigo-100 text-indigo-700 text-[9px] font-bold flex items-center justify-center ring-2 ring-white"
                        >
                          {initials(m.name)}
                        </span>
                      ))}
                    </div>
                    <span className="text-[11px] font-semibold text-slate-600">
                      {p.members.length} member{p.members.length === 1 ? '' : 's'}
                    </span>
                  </>
                )}
              </div>

              {/* Actions */}
              <div className="flex items-center gap-2 pt-3 border-t border-slate-100 mt-auto">
                <Link
                  to={`/tasks?project=${encodeURIComponent(p.id)}`}
                  className="flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-2 bg-indigo-50 hover:bg-indigo-100 text-indigo-700 rounded-xl text-xs font-bold border border-indigo-100"
                >
                  View {p.stats.total} task{p.stats.total === 1 ? '' : 's'} <ArrowRight size={13} />
                </Link>
                {p.can_manage && (
                  <>
                    <button
                      onClick={() => setEditing(p)}
                      title="Edit project & team"
                      className="p-2 rounded-xl bg-slate-50 hover:bg-slate-100 border border-slate-200 text-slate-600"
                    >
                      <Pencil size={15} />
                    </button>
                    <button
                      onClick={() => setConfirmDelete(p)}
                      title="Delete project"
                      className="p-2 rounded-xl bg-red-50 hover:bg-red-100 border border-red-100 text-red-600"
                    >
                      <Trash2 size={15} />
                    </button>
                  </>
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      {editing && (
        <ProjectFormModal
          project={editing === 'new' ? null : editing}
          onClose={() => setEditing(null)}
        />
      )}

      {confirmDelete && (
        <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-slate-900/60 backdrop-blur-xs p-0 sm:p-4">
          <div className="bg-white rounded-t-3xl sm:rounded-3xl max-w-md w-full p-6 space-y-4 border border-slate-200 shadow-2xl">
            <h3 className="text-sm font-bold text-slate-900">Delete "{confirmDelete.name}"?</h3>
            <p className="text-xs text-slate-600 leading-relaxed">
              The project and its team list will be removed. Its {confirmDelete.stats.total} task
              {confirmDelete.stats.total === 1 ? '' : 's'} will be kept but will no longer belong to a project.
            </p>
            <div className="flex justify-end gap-2">
              <button
                onClick={() => setConfirmDelete(null)}
                className="px-4 py-2.5 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-xl text-xs font-semibold"
              >
                Cancel
              </button>
              <button
                onClick={() => deleteMutation.mutate(confirmDelete.id)}
                disabled={deleteMutation.isPending}
                className="px-4 py-2.5 bg-red-600 hover:bg-red-700 text-white rounded-xl text-xs font-bold disabled:opacity-50"
              >
                {deleteMutation.isPending ? 'Deleting...' : 'Delete project'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function ProjectFormModal({ project, onClose }: { project: ProjectWithStats | null; onClose: () => void }) {
  const queryClient = useQueryClient();
  const currentUser = useAuthStore((s) => s.user);
  const [name, setName] = useState(project?.name || '');
  const [description, setDescription] = useState(project?.description || '');
  const [status, setStatus] = useState<ProjectStatus>(project?.status || 'ACTIVE');
  const [memberIds, setMemberIds] = useState<string[]>(
    project ? project.member_ids : currentUser ? [currentUser.id] : []
  );
  const [memberSearch, setMemberSearch] = useState('');
  const [error, setError] = useState<string | null>(null);

  const { data: usersData, isLoading: loadingUsers } = useQuery<{ users: User[] }>({
    queryKey: ['users-list', 'all'],
    queryFn: async () => {
      const res: any = await apiClient.get('/users?scope=all');
      return res.data || { users: [] };
    },
  });
  const employees = useMemo(
    () => [...(usersData?.users || [])].sort((a, b) => a.name.localeCompare(b.name)),
    [usersData]
  );
  const visibleEmployees = employees.filter((u) => {
    if (!memberSearch.trim()) return true;
    const q = memberSearch.toLowerCase();
    return (
      u.name.toLowerCase().includes(q) ||
      u.department.toLowerCase().includes(q) ||
      u.designation.toLowerCase().includes(q)
    );
  });

  const saveMutation = useMutation({
    mutationFn: async () => {
      const payload = { name: name.trim(), description, status, member_ids: memberIds };
      return project ? apiClient.patch(`/projects/${project.id}`, payload) : apiClient.post('/projects', payload);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['projects'] });
      queryClient.invalidateQueries({ queryKey: ['dashboard-kpis'] });
      showToast({
        type: 'success',
        title: project ? 'Project updated' : 'Project created',
        message: `${name.trim()} — ${memberIds.length} team member${memberIds.length === 1 ? '' : 's'}`,
      });
      onClose();
    },
    onError: (err: any) => {
      setError(err?.response?.data?.error?.message || err?.message || 'Could not save the project');
    },
  });

  const toggle = (id: string) =>
    setMemberIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));

  return (
    <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-end sm:items-center justify-center p-0 sm:p-4">
      <div className="bg-white rounded-t-3xl sm:rounded-3xl max-w-xl w-full max-h-[92vh] flex flex-col border border-slate-200 shadow-2xl overflow-hidden">
        <div className="flex items-center justify-between px-5 sm:px-6 py-4 border-b border-slate-100 bg-slate-50/70 shrink-0">
          <h2 className="text-base font-bold text-slate-900">{project ? 'Edit Project' : 'New Project'}</h2>
          <button onClick={onClose} className="text-slate-400 hover:text-slate-600 p-2 rounded-xl hover:bg-slate-100">
            <X size={20} />
          </button>
        </div>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            setError(null);
            if (!name.trim()) {
              setError('Project name is required');
              return;
            }
            saveMutation.mutate();
          }}
          className="flex flex-col flex-1 min-h-0"
        >
          <div className="p-5 sm:p-6 space-y-4 overflow-y-auto flex-1">
            {error && (
              <div className="p-3 bg-red-50 border border-red-200 rounded-2xl flex items-center gap-2 text-xs text-red-700 font-medium">
                <AlertCircle size={16} className="shrink-0" />
                <span>{error}</span>
              </div>
            )}

            <div className="space-y-1.5">
              <label className="text-xs font-bold text-slate-700">
                Project Name <span className="text-red-500">*</span>
              </label>
              <div className="relative">
                <input
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="e.g., Satara Site Development"
                  className="w-full pl-4 pr-32 py-2.5 bg-slate-50 border border-slate-200 rounded-xl text-sm sm:text-xs font-semibold text-slate-900 focus:bg-white focus:outline-none focus:border-indigo-500"
                />
                <VoiceInputButton
                  className="absolute right-1.5 top-1/2 -translate-y-1/2"
                  onText={(spoken) => setName((prev) => appendSpoken(prev, spoken))}
                />
              </div>
            </div>

            <div className="space-y-1.5">
              <label className="text-xs font-bold text-slate-700">Description</label>
              <div className="relative">
                <textarea
                  rows={3}
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder="What is this project about?"
                  className="w-full pl-4 pr-32 py-2.5 bg-slate-50 border border-slate-200 rounded-xl text-sm sm:text-xs text-slate-800 focus:bg-white focus:outline-none focus:border-indigo-500 resize-none"
                />
                <VoiceInputButton
                  className="absolute right-1.5 top-1.5"
                  onText={(spoken) => setDescription((prev) => appendSpoken(prev, spoken))}
                />
              </div>
            </div>

            <div className="space-y-1.5">
              <label className="text-xs font-bold text-slate-700">Status</label>
              <div className="grid grid-cols-3 gap-1.5 p-1 bg-slate-100 rounded-xl border border-slate-200">
                {STATUS_OPTIONS.map((s) => (
                  <button
                    key={s}
                    type="button"
                    onClick={() => setStatus(s)}
                    className={`py-2 text-xs font-bold rounded-lg transition-all ${
                      status === s ? 'bg-white text-indigo-600 shadow-xs' : 'text-slate-500 hover:text-slate-700'
                    }`}
                  >
                    {PROJECT_STATUS_LABELS[s]}
                  </button>
                ))}
              </div>
            </div>

            <div className="space-y-1.5">
              <label className="text-xs font-bold text-slate-700 flex items-center gap-1">
                <Users size={14} className="text-slate-400" />
                Employees on this project ({memberIds.length} selected)
              </label>
              <div className="relative">
                <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
                <input
                  value={memberSearch}
                  onChange={(e) => setMemberSearch(e.target.value)}
                  placeholder="Search by name, department or role..."
                  className="w-full pl-8 pr-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-sm sm:text-xs focus:bg-white focus:outline-none focus:border-indigo-500"
                />
              </div>
              <div className="max-h-64 overflow-y-auto bg-slate-50 border border-slate-200 rounded-xl divide-y divide-slate-100">
                {loadingUsers ? (
                  <div className="px-3 py-2.5 text-xs text-slate-400">Loading employees...</div>
                ) : visibleEmployees.length === 0 ? (
                  <div className="px-3 py-2.5 text-xs text-slate-400">No employees match.</div>
                ) : (
                  visibleEmployees.map((u) => (
                    <label
                      key={u.id}
                      className="flex items-center gap-3 px-3 py-2.5 text-xs cursor-pointer hover:bg-white"
                    >
                      <input
                        type="checkbox"
                        checked={memberIds.includes(u.id)}
                        onChange={() => toggle(u.id)}
                        className="w-4 h-4 text-indigo-600 rounded"
                      />
                      <span className="min-w-0">
                        <span className="block font-semibold text-slate-800 truncate">{u.name}</span>
                        <span className="block text-[11px] text-slate-500 truncate">
                          {u.designation} • {u.department}
                        </span>
                      </span>
                    </label>
                  ))
                )}
              </div>
            </div>
          </div>

          <div className="flex items-center justify-end gap-3 px-5 sm:px-6 py-3.5 bg-slate-50 border-t border-slate-100 shrink-0">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2.5 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-xl text-xs font-semibold"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={saveMutation.isPending}
              className="px-5 py-2.5 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl text-xs font-bold shadow-md shadow-indigo-600/30 disabled:opacity-50"
            >
              {saveMutation.isPending ? 'Saving...' : project ? 'Save Changes' : 'Create Project'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
