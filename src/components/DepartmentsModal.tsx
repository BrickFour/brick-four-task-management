import React, { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Building2, Plus, Trash2, X } from 'lucide-react';
import { apiClient } from '../api/client';
import { showToast } from '../store/toastStore';
import { useDepartments } from '../hooks/useDepartments';

/** Admin pop-up to create and remove departments. */
export function DepartmentsModal({ onClose }: { onClose: () => void }) {
  const queryClient = useQueryClient();
  const { data: departments = [], isLoading } = useDepartments();
  const [name, setName] = useState('');

  const errorText = (err: any, fallback: string) =>
    err?.response?.data?.error?.message || err?.response?.data?.message || err?.message || fallback;

  const createMutation = useMutation({
    mutationFn: async (deptName: string) => apiClient.post('/departments', { name: deptName }),
    onSuccess: () => {
      showToast({ type: 'success', title: 'Department Created', message: `"${name.trim()}" was added.` });
      setName('');
      queryClient.invalidateQueries({ queryKey: ['departments'] });
    },
    onError: (err: any) =>
      showToast({ type: 'error', title: 'Could not create', message: errorText(err, 'Failed to create department') }),
  });

  const deleteMutation = useMutation({
    mutationFn: async (id: string) => apiClient.delete(`/departments/${id}`),
    onSuccess: () => {
      showToast({ type: 'success', title: 'Department Removed', message: 'The department was removed.' });
      queryClient.invalidateQueries({ queryKey: ['departments'] });
    },
    onError: (err: any) =>
      showToast({ type: 'error', title: 'Could not remove', message: errorText(err, 'Failed to remove department') }),
  });

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (name.trim()) createMutation.mutate(name.trim());
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 backdrop-blur-xs p-4">
      <div className="bg-white rounded-3xl max-w-md w-full border border-slate-200 shadow-2xl flex flex-col max-h-[85vh]">
        <div className="flex items-center justify-between p-5 border-b border-slate-100">
          <div className="flex items-center gap-2.5">
            <div className="p-2 bg-indigo-50 rounded-xl text-indigo-600">
              <Building2 size={18} />
            </div>
            <div>
              <h3 className="text-sm font-bold text-slate-900">Departments</h3>
              <p className="text-[11px] text-slate-500">Create the departments employees can be placed in</p>
            </div>
          </div>
          <button onClick={onClose} className="p-1.5 rounded-lg text-slate-400 hover:bg-slate-100" aria-label="Close">
            <X size={18} />
          </button>
        </div>

        <form onSubmit={submit} className="p-5 pb-3 flex gap-2">
          <input
            autoFocus
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={60}
            placeholder="New department name, e.g. Legal"
            className="flex-1 px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs focus:bg-white focus:border-indigo-600 focus:outline-none"
          />
          <button
            type="submit"
            disabled={!name.trim() || createMutation.isPending}
            className="px-3.5 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl text-xs font-bold flex items-center gap-1.5 disabled:opacity-50"
          >
            <Plus size={14} />
            {createMutation.isPending ? 'Adding...' : 'Add'}
          </button>
        </form>

        <div className="px-5 pb-5 overflow-y-auto overscroll-y-contain dashboard-scroll space-y-1.5">
          {isLoading ? (
            <p className="text-xs text-slate-400 py-4 text-center">Loading departments...</p>
          ) : departments.length === 0 ? (
            <p className="text-xs text-slate-400 py-4 text-center">No departments yet.</p>
          ) : (
            departments.map((d) => (
              <div
                key={d.name}
                className="flex items-center justify-between gap-2 p-2.5 bg-slate-50 rounded-xl border border-slate-100"
              >
                <div className="min-w-0">
                  <p className="text-xs font-bold text-slate-800 truncate">{d.name}</p>
                  <p className="text-[10px] text-slate-500">
                    {d.employee_count} employee{d.employee_count === 1 ? '' : 's'}
                  </p>
                </div>
                {d.id && d.employee_count === 0 && (
                  <button
                    onClick={() => deleteMutation.mutate(d.id!)}
                    disabled={deleteMutation.isPending}
                    className="p-1.5 rounded-lg text-slate-400 hover:text-red-600 hover:bg-red-50 disabled:opacity-50"
                    title="Remove department"
                  >
                    <Trash2 size={14} />
                  </button>
                )}
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
