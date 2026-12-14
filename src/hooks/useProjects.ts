import { useQuery } from '@tanstack/react-query';
import { apiClient } from '../api/client';
import { ProjectWithStats } from '../types';

interface ProjectsResponse {
  projects: ProjectWithStats[];
  can_create: boolean;
}

/** Projects the current user can see (admins: all), with task stats. */
export function useProjects(enabled = true) {
  const { data, isLoading, isError } = useQuery<ProjectsResponse>({
    queryKey: ['projects'],
    queryFn: async () => {
      const res: any = await apiClient.get('/projects');
      return res.data || { projects: [], can_create: false };
    },
    enabled,
  });
  return {
    projects: data?.projects || [],
    canCreate: Boolean(data?.can_create),
    isLoading,
    isError,
  };
}

export const PROJECT_STATUS_LABELS: Record<string, string> = {
  ACTIVE: 'Active',
  ON_HOLD: 'On Hold',
  COMPLETED: 'Completed',
};

export const PROJECT_STATUS_STYLES: Record<string, string> = {
  ACTIVE: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  ON_HOLD: 'bg-amber-50 text-amber-700 border-amber-200',
  COMPLETED: 'bg-slate-100 text-slate-600 border-slate-200',
};
