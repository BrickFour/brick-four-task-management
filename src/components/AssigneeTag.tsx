import { User as UserIcon } from 'lucide-react';

/** Shows whose task it is next to the title: a task and its subtasks often share one title. */
export function AssigneeTag({ name }: { name?: string | null }) {
  if (!name) return null;
  return (
    <span
      title={`Assigned to ${name}`}
      className="inline-flex items-center gap-1 px-1.5 py-0.5 max-w-[180px] text-[10px] font-bold bg-sky-50 text-sky-700 border border-sky-200 rounded-md shrink-0"
    >
      <UserIcon size={10} className="shrink-0" />
      <span className="truncate">{name}</span>
    </span>
  );
}
