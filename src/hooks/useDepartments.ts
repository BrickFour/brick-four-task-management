import { useQuery } from '@tanstack/react-query';
import { apiClient } from '../api/client';

export interface DepartmentItem {
  /** Set for departments an admin created; null for ones that only exist on employees. */
  id: string | null;
  name: string;
  employee_count: number;
  created: boolean;
}

/**
 * Every department: the ones an admin created plus the ones employees already belong to.
 * Used by every department dropdown, so it is re-read each time one of them appears and when
 * the browser tab regains focus — a department added by an admin shows up everywhere at once.
 */
export function useDepartments() {
  return useQuery<DepartmentItem[]>({
    queryKey: ['departments'],
    queryFn: async () => {
      const res: any = await apiClient.get('/departments');
      return Array.isArray(res.data) ? res.data : [];
    },
    staleTime: 0,
    refetchOnMount: 'always',
    refetchOnWindowFocus: true,
  });
}
