import React, { useEffect, useState, useRef } from 'react';
import { useParams, useNavigate, Link, useLocation } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  ArrowLeft,
  ChevronRight,
  GitBranch,
  Paperclip,
  Upload,
  Download,
  MessageSquare,
  Activity,
  CheckCircle2,
  Clock,
  User as UserIcon,
  AlertTriangle,
  Send,
  FileText,
  Calendar,
  Sparkles,
  ShieldAlert,
  Edit3,
  Eye,
  Check,
  Zap,
  Play,
  XCircle,
  RotateCcw,
  AlertCircle,
  X,
  Bell,
  UserPlus,
  UserX,
} from 'lucide-react';

import { apiClient } from '../api/client';
import { useAuthStore } from '../store/authStore';
import { AttachmentRecord, Task, TaskPriority, TaskStatus, User } from '../types';
import { AssigneeTag } from '../components/AssigneeTag';
import { Trash2, FileCheck, Layers, File, Image as ImageIcon, Repeat, FolderKanban, StopCircle, PlayCircle } from 'lucide-react';
import { useProjects } from '../hooks/useProjects';
import { TaskProgressBar } from '../components/TaskProgressBar';
import { RichTextEditor } from '../components/RichTextEditor';
import { TaskChecklistSection } from '../components/TaskChecklistSection';
import { DelegateTaskModal } from '../components/DelegateTaskModal';
import { useCapabilities } from '../hooks/useCapabilities';
import { getTaskActorRole, canEditPriority } from '../permissions';
import { getAllowedNextStatuses, validateTransition } from '../taskStateMachine';
import { showToast } from '../store/toastStore';
import { uploadTaskAttachments, fetchAttachmentObjectUrl, downloadAttachment } from '../api/attachments';
import { AttachmentPicker, SelectedFileChips } from '../components/AttachmentPicker';
import { roleLabel } from '../utils/labels';

interface TaskComment {
  id: string;
  task_id: string;
  user_id: string;
  user_name: string;
  user_designation: string;
  content: string;
  attachments?: AttachmentRecord[];
  created_at: string;
}

interface ActivityLog {
  id: string;
  task_id: string;
  task_title: string;
  user_id: string;
  user_name: string;
  action: string;
  field_name?: string;
  new_value?: string;
  created_at: string;
}

interface AttachmentItem {
  fileKey: string;
  filename: string;
  size: number;
  downloadUrl: string;
  expiresAt: string;
}

const getStatusBadge = (status: string) => {
  switch (status) {
    case 'COMPLETED':
      return 'bg-emerald-50 text-emerald-700 border-emerald-200';
    case 'IN_PROGRESS':
      return 'bg-blue-50 text-blue-700 border-blue-200';
    case 'SUBMITTED':
    case 'UNDER_REVIEW':
      return 'bg-amber-50 text-amber-700 border-amber-200';
    case 'BLOCKED':
      return 'bg-rose-50 text-rose-700 border-rose-200';
    case 'OVERDUE':
      return 'bg-red-50 text-red-700 border-red-200 font-bold';
    case 'CANCELLED':
      return 'bg-slate-100 text-slate-500 border-slate-200 line-through';
    default:
      return 'bg-slate-100 text-slate-700 border-slate-200';
  }
};

const getPriorityBadge = (priority: TaskPriority) => {
  switch (priority) {
    case 'CRITICAL':
      return 'bg-red-50 text-red-700 border-red-200';
    case 'HIGH':
      return 'bg-amber-50 text-amber-700 border-amber-200';
    case 'MEDIUM':
      return 'bg-blue-50 text-blue-700 border-blue-200';
    default:
      return 'bg-slate-50 text-slate-600 border-slate-200';
  }
};

export function TaskDetailPage() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const location = useLocation();
  const queryClient = useQueryClient();
  const currentUser = useAuthStore((state) => state.user);
  const { is_leaf_node } = useCapabilities();

  const [activeCenterTab, setActiveCenterTab] = useState<'comments' | 'activity'>('comments');
  const [commentInput, setCommentInput] = useState('');
  const [commentFiles, setCommentFiles] = useState<File[]>([]);
  const [requestChangesFiles, setRequestChangesFiles] = useState<File[]>([]);
  const [isDelegateModalOpen, setIsDelegateModalOpen] = useState(false);
  const [isReminderModalOpen, setIsReminderModalOpen] = useState(false);
  const [reminderMinutesBefore, setReminderMinutesBefore] = useState(30);

  // Edit description state
  const [isEditingDesc, setIsEditingDesc] = useState(false);
  const [editedDescription, setEditedDescription] = useState('');
  const [isEditingTitle, setIsEditingTitle] = useState(false);
  const [editedTitle, setEditedTitle] = useState('');

  // Attachment upload state & preview state
  const [isUploading, setIsUploading] = useState(false);
  const [uploadProgress, setUploadProgress] = useState(0);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [previewAttachment, setPreviewAttachment] = useState<AttachmentRecord | null>(null);

  // Modals state
  const [isSubmitConfirmOpen, setIsSubmitConfirmOpen] = useState(false);
  const [isDeleteConfirmOpen, setIsDeleteConfirmOpen] = useState(false);
  // Set once this task is deleted, so the page stops loading it while it navigates away.
  const [deletedId, setDeletedId] = useState<string | null>(null);
  const isDeleted = !!id && deletedId === id;
  const [isRequestChangesOpen, setIsRequestChangesOpen] = useState(false);
  const [changesFeedback, setChangesFeedback] = useState('');
  const [isCancelConfirmOpen, setIsCancelConfirmOpen] = useState(false);
  const [showPreviousSubmissions, setShowPreviousSubmissions] = useState(false);
  const [confirmStopRecurrence, setConfirmStopRecurrence] = useState(false);
  const { projects } = useProjects();

  // Fetch attachments from server
  // Fetch single task details first — every other query below depends on this one having
  // succeeded, so none of them should even fire (and spam their own error toast) once this
  // has already come back forbidden/not-found; the page shows one clean access-denied card.
  const {
    data: task,
    isLoading: isLoadingTask,
    error: taskError,
  } = useQuery<Task>({
    queryKey: ['task', id],
    queryFn: async () => {
      const res: any = await apiClient.get(`/tasks/${id}`);
      return res.data;
    },
    enabled: !!id && !isDeleted,
    retry: false,
  });

  const canLoadSubResources = !!id && !taskError && !isDeleted;

  const { data: attachments = [], refetch: refetchAttachments } = useQuery<AttachmentRecord[]>({
    queryKey: ['attachments', id],
    queryFn: async () => {
      const res: any = await apiClient.get(`/tasks/${id}/attachments`);
      if (Array.isArray(res)) return res;
      if (Array.isArray(res?.data)) return res.data;
      return [];
    },
    enabled: canLoadSubResources,
  });

  // Files passed down from the tasks above this one
  const { data: parentAttachments = [] } = useQuery<AttachmentRecord[]>({
    queryKey: ['parent-attachments', id],
    queryFn: async () => {
      const res: any = await apiClient.get(`/tasks/${id}/parent-attachments`);
      return Array.isArray(res?.data) ? res.data : [];
    },
    enabled: canLoadSubResources && !!task?.parent_task_id,
    staleTime: 0, // someone above may have added or removed a file
  });

  // Files uploaded in this task's subtasks (e.g. each assignee's copy of a group task)
  const { data: subtaskAttachments = [] } = useQuery<
    Array<AttachmentRecord & { source_task_title: string; source_assignee_name: string }>
  >({
    queryKey: ['subtask-attachments', id],
    queryFn: async () => {
      const res: any = await apiClient.get(`/tasks/${id}/subtask-attachments`);
      return Array.isArray(res?.data) ? res.data : [];
    },
    enabled: canLoadSubResources,
  });

  // Fetch child subtasks for this task
  const { data: subtasks = [] } = useQuery<Task[]>({
    queryKey: ['subtasks', id],
    queryFn: async () => {
      const res: any = await apiClient.get(`/tasks?parent_task_id=${id}`);
      if (res.data?.tasks) return res.data.tasks;
      if (Array.isArray(res.data)) return res.data;
      return [];
    },
    enabled: canLoadSubResources,
  });

  // Recurring task: every occurrence of the series with all its subtasks
  const { data: series = [] } = useQuery<
    Array<{
      id: string;
      title: string;
      recurrence_index: number;
      start_date: string | null;
      due_date: string | null;
      status: string;
      progress_percent: number;
      assigned_to_name: string | null;
      is_current: boolean;
      can_open: boolean;
      subtasks: Array<{
        id: string;
        title: string;
        status: string;
        progress_percent: number;
        assigned_to_id: string;
        assigned_to_name: string;
        due_date: string | null;
        depth: number;
      }>;
    }>
  >({
    queryKey: ['task-series', id],
    queryFn: async () => {
      const res: any = await apiClient.get(`/tasks/${id}/series`);
      return Array.isArray(res.data) ? res.data : [];
    },
    enabled: canLoadSubResources && Boolean(task?.is_recurring),
  });

  // Fetch lineage / delegation breadcrumb chain
  const { data: lineage } = useQuery<Array<{ id: string; title: string; depth: number; status: string }>>({
    queryKey: ['task-lineage', id],
    queryFn: async () => {
      const res: any = await apiClient.get(`/tasks/${id}/lineage`);
      if (Array.isArray(res)) return res;
      if (Array.isArray(res?.data)) return res.data;
      return [];
    },
    enabled: canLoadSubResources,
  });

  // Fetch comments
  const { data: comments = [] } = useQuery<TaskComment[]>({
    queryKey: ['task-comments', id],
    queryFn: async () => {
      const res: any = await apiClient.get(`/tasks/${id}/comments`);
      if (Array.isArray(res)) return res;
      if (Array.isArray(res?.data)) return res.data;
      return [];
    },
    enabled: canLoadSubResources,
  });

  // Fetch activity logs
  const { data: activityLogs = [] } = useQuery<ActivityLog[]>({
    queryKey: ['task-activity', id],
    queryFn: async () => {
      const res: any = await apiClient.get(`/tasks/${id}/activity`);
      if (Array.isArray(res)) return res;
      if (Array.isArray(res?.data)) return res.data;
      return [];
    },
    enabled: canLoadSubResources,
  });

  // Fetch assigned user details
  const { data: assigneeUser } = useQuery<User>({
    queryKey: ['user-detail', task?.assigned_to_id],
    queryFn: async () => {
      if (!task?.assigned_to_id) return null as any;
      const res: any = await apiClient.get(`/users/${task.assigned_to_id}`);
      return res.data?.user || res.data;
    },
    enabled: !!task?.assigned_to_id,
  });

  const [blockingTasksModal, setBlockingTasksModal] = useState<{
    isOpen: boolean;
    message: string;
    tasks: Array<{ id: string; title: string; status: string; assigned_to_name?: string }>;
  }>({ isOpen: false, message: '', tasks: [] });

  // Modals for Assigner Review Actions
  const [requestChangesRemarks, setRequestChangesRemarks] = useState('');

  // Task Update Mutation (Status, Progress, Priority, Description)
  const updateTaskMutation = useMutation({
    mutationFn: async (payload: Partial<Task>) => {
      const res: any = await apiClient.patch(`/tasks/${id}`, payload);
      return res.data;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['task', id] });
      queryClient.invalidateQueries({ queryKey: ['tasks'] });
      queryClient.invalidateQueries({ queryKey: ['task-activity', id] });
      queryClient.invalidateQueries({ queryKey: ['dashboard-kpis'] });
    },
    onError: (err: any) => {
      const errCode = err?.response?.data?.error?.code;
      const errMsg = err?.response?.data?.error?.message || err?.message || 'Failed to update task.';

      if (
        err?.response?.status === 409 &&
        errCode === 'PARENT_HAS_INCOMPLETE_CHILDREN'
      ) {
        const details = err.response.data.error.details;
        setBlockingTasksModal({
          isOpen: true,
          message:
            errMsg || 'Parent task cannot be completed until subtasks are resolved.',
          tasks: details?.blocking_tasks || [],
        });
      } else {
        showToast({
          type: 'error',
          title: 'Action Not Allowed',
          message: errMsg,
        });
      }
    },
  });

  // Delete the task (soft delete on the server; its delegated subtasks go with it)
  const deleteTaskMutation = useMutation({
    mutationFn: async () => {
      const res: any = await apiClient.delete(`/tasks/${id}`);
      return res.data;
    },
    onSuccess: (data: any) => {
      setIsDeleteConfirmOpen(false);
      setDeletedId(id || null);
      // Refresh every list and count, but not this task's own data: it no longer exists.
      const isOwnQuery = (q: { queryKey: readonly unknown[] }) => q.queryKey[1] === id;
      queryClient.invalidateQueries({ predicate: (q) => !isOwnQuery(q) });
      queryClient.removeQueries({ predicate: isOwnQuery });
      const extra = data?.deleted_count > 1 ? ` along with ${data.deleted_count - 1} subtask(s)` : '';
      showToast({ type: 'success', title: 'Task Deleted', message: `The task was deleted${extra}.` });
      // Don't return to a subtask page: it was deleted together with this task.
      const from: string = location.state?.from || '/tasks';
      const isOtherTaskPage = from.startsWith('/tasks/') && from.split('?')[0] !== `/tasks/${task?.parent_task_id}`;
      navigate(isOtherTaskPage ? '/tasks' : from, { replace: true });
    },
    onError: (err: any) => {
      showToast({
        type: 'error',
        title: 'Delete Failed',
        message: err?.response?.data?.error?.message || 'Could not delete this task',
      });
    },
  });

  // Stop / resume a recurring task series (no new occurrences are created once stopped)
  const recurrenceMutation = useMutation({
    mutationFn: async (active: boolean) => {
      const res: any = await apiClient.patch(`/tasks/${id}/recurrence`, { active });
      return res.data;
    },
    onSuccess: (_data, active) => {
      setConfirmStopRecurrence(false);
      queryClient.invalidateQueries({ queryKey: ['task', id] });
      queryClient.invalidateQueries({ queryKey: ['tasks'] });
      queryClient.invalidateQueries({ queryKey: ['task-activity', id] });
      showToast({
        type: 'success',
        title: active ? 'Recurrence resumed' : 'Recurrence stopped',
        message: active
          ? 'New occurrences will be created again on schedule.'
          : 'No further occurrences of this task will be created.',
      });
    },
    onError: (err: any) => {
      setConfirmStopRecurrence(false);
      showToast({
        type: 'error',
        title: 'Action Not Allowed',
        message: err?.response?.data?.error?.message || err?.message || 'Could not update the recurrence.',
      });
    },
  });

  // Post Comment Mutation (uploads any attached documents first, then links them to the reply)
  const postCommentMutation = useMutation({
    mutationFn: async ({ content, files = [] }: { content: string; files?: File[] }) => {
      const uploaded = files.length > 0 && id ? await uploadTaskAttachments(id, files, 'REFERENCE') : [];
      const res: any = await apiClient.post(`/tasks/${id}/comments`, {
        content,
        attachment_ids: uploaded.map((a) => a.id),
      });
      return res.data;
    },
    onSuccess: (_data, variables) => {
      if (variables.files && variables.files.length > 0) {
        queryClient.invalidateQueries({ queryKey: ['attachments', id] });
        queryClient.invalidateQueries({ queryKey: ['task', id] });
      }
      queryClient.invalidateQueries({ queryKey: ['task-comments', id] });
      queryClient.invalidateQueries({ queryKey: ['task-activity', id] });
    },
  });

  // Set a reminder for this task — fires a notification to BOTH the assignee and the
  // assigner, whichever of them set it.
  const setReminderMutation = useMutation({
    mutationFn: async (relativeMinutes: number) => {
      const res: any = await apiClient.post(`/tasks/${id}/reminders`, {
        type: 'RELATIVE',
        relativeMinutes,
      });
      return res.data;
    },
    onSuccess: () => {
      showToast({ type: 'success', message: 'Reminder set — it will notify the assignee and assigner.' });
      queryClient.invalidateQueries({ queryKey: ['reminders'] });
      setIsReminderModalOpen(false);
    },
    onError: (err: any) => {
      showToast({
        type: 'error',
        message: err?.response?.data?.error?.message || 'Failed to set reminder',
      });
    },
  });

  // Handle Comment Submission
  const handleCommentSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!commentInput.trim() && commentFiles.length === 0) return;
    try {
      await postCommentMutation.mutateAsync({ content: commentInput.trim(), files: commentFiles });
      setCommentInput('');
      setCommentFiles([]);
    } catch {
      // Error toast is shown by the API client interceptor
    }
  };

  // Real Multipart File Upload Handler
  const handleFileUpload = async (
    filesToUpload: FileList | File[] | null,
    context: 'SUBMISSION' | 'REFERENCE' = 'REFERENCE'
  ): Promise<boolean> => {
    if (!filesToUpload || filesToUpload.length === 0) return false;
    setIsUploading(true);
    setUploadError(null);
    setUploadProgress(10);

    try {
      const formData = new FormData();
      Array.from(filesToUpload).forEach((f) => formData.append('files', f));
      formData.append('context', context);

      await apiClient.post(`/tasks/${id}/attachments`, formData, {
        headers: { 'Content-Type': 'multipart/form-data' },
        onUploadProgress: (e) => {
          if (e.total) {
            setUploadProgress(Math.round((e.loaded * 100) / e.total));
          }
        },
      });

      queryClient.invalidateQueries({ queryKey: ['attachments', id] });
      queryClient.invalidateQueries({ queryKey: ['task', id] });
      queryClient.invalidateQueries({ queryKey: ['tasks'] });
      showToast({
        type: 'success',
        title: 'Attachment Uploaded',
        message: 'File(s) attached successfully.',
      });
      return true;
    } catch (err: any) {
      const msg = err?.response?.data?.error?.message || 'Failed to upload attachment.';
      setUploadError(msg);
      showToast({
        type: 'error',
        title: 'Upload Failed',
        message: msg,
      });
      return false;
    } finally {
      setIsUploading(false);
      setUploadProgress(0);
    }
  };

  // Lets the assignee attach a deliverable straight from the Submit dialog, then submits — so
  // they no longer have to scroll to the bottom of the page to upload and scroll back up.
  const submitFileInputRef = useRef<HTMLInputElement>(null);
  const handleUploadThenSubmit = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    const ok = await handleFileUpload(files, 'SUBMISSION');
    if (ok) {
      setIsSubmitConfirmOpen(false);
      updateTaskMutation.mutate({ status: 'SUBMITTED' });
    }
  };

  // Handle Download
  const handleDownloadAttachment = async (att: AttachmentRecord) => {
    try {
      await downloadAttachment(att);
    } catch {
      // Error toast is shown by the API client interceptor
    }
  };

  // Load the previewed file through the authenticated client (img/iframe can't send the Bearer token)
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [previewError, setPreviewError] = useState(false);
  useEffect(() => {
    if (!previewAttachment) return;
    let objectUrl: string | null = null;
    let cancelled = false;
    setPreviewUrl(null);
    setPreviewError(false);
    fetchAttachmentObjectUrl(previewAttachment)
      .then((url) => {
        if (cancelled) {
          URL.revokeObjectURL(url);
          return;
        }
        objectUrl = url;
        setPreviewUrl(url);
      })
      .catch(() => {
        if (!cancelled) setPreviewError(true);
      });
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [previewAttachment]);

  // Remove a file for the people below this task (or give it back); the file is not deleted
  const handleSubtaskVisibility = async (att: AttachmentRecord, hidden: boolean) => {
    try {
      await apiClient.post(`/attachments/${att.id}/subtask-visibility`, { task_id: id, hidden });
      queryClient.invalidateQueries({ queryKey: ['attachments', id] });
      queryClient.invalidateQueries({ queryKey: ['parent-attachments'] });
      queryClient.invalidateQueries({ queryKey: ['task-activity', id] });
      showToast({
        type: 'success',
        title: hidden ? 'File removed for delegated people' : 'File shared with delegated people',
        message: att.file_name,
      });
    } catch (err: any) {
      showToast({
        type: 'error',
        title: 'Could not update file',
        message: err?.response?.data?.error?.message || 'Please try again.',
      });
    }
  };

  // Handle Delete Attachment
  const handleDeleteAttachment = async (attId: string) => {
    try {
      await apiClient.delete(`/attachments/${attId}`);
      queryClient.invalidateQueries({ queryKey: ['attachments', id] });
      queryClient.invalidateQueries({ queryKey: ['task', id] });
      queryClient.invalidateQueries({ queryKey: ['tasks'] });
      showToast({
        type: 'success',
        title: 'Attachment Deleted',
        message: 'File removed successfully.',
      });
    } catch (err: any) {
      const msg = err?.response?.data?.error?.message || 'Failed to delete attachment';
      showToast({
        type: 'error',
        title: 'Delete Failed',
        message: msg,
      });
    }
  };

  // Handle Submit for Review button click (checks for zero submission files)
  const handleSubmitForReviewClick = () => {
    const nextRound = (task?.submission_count || 0) + 1;
    const currentSubmissionFiles = attachments.filter(
      (a) => a.context === 'SUBMISSION' && a.submission_round === nextRound
    );

    if (currentSubmissionFiles.length === 0) {
      setIsSubmitConfirmOpen(true);
    } else {
      updateTaskMutation.mutate({ status: 'SUBMITTED' });
    }
  };

  if (isLoadingTask || isDeleted) {
    return (
      <div className="flex items-center justify-center min-h-[60vh]">
        <div className="flex flex-col items-center gap-3 text-slate-500">
          <div className="w-8 h-8 border-3 border-indigo-600 border-t-transparent rounded-full animate-spin" />
          <span className="text-xs font-semibold">Loading task details...</span>
        </div>
      </div>
    );
  }

  if (taskError || !task) {
    return (
      <div className="p-8 max-w-xl mx-auto my-12 bg-red-50 border border-red-200 rounded-3xl text-center space-y-4">
        <ShieldAlert size={36} className="text-red-500 mx-auto" />
        <h2 className="text-base font-bold text-slate-900">Task Not Found or Access Denied</h2>
        <p className="text-xs text-slate-600">
          You may not have the required permissions in the organizational hierarchy to view this task.
        </p>
        <button
          onClick={() => navigate('/tasks')}
          className="px-4 py-2 bg-slate-900 text-white rounded-xl text-xs font-bold"
        >
          Back to Tasks
        </button>
      </div>
    );
  }

  // Who may stop a file from reaching the people below this task (only useful if it has, or can have, subtasks)
  const canManageSharing =
    !!currentUser &&
    (currentUser.role === 'ADMIN' || currentUser.id === task.assigned_to_id || currentUser.id === task.created_by_id) &&
    (!is_leaf_node || subtasks.length > 0);

  return (
    <div className="space-y-6 pb-12">
      {/* Top Navigation Bar */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-4 border-b border-slate-200">
        <div className="flex items-center gap-3">
          <button
            onClick={() => navigate(location.state?.from || '/tasks')}
            className="px-3.5 py-2 bg-white border border-slate-200 rounded-2xl hover:bg-slate-50 text-slate-700 hover:text-slate-900 transition-all shadow-2xs flex items-center gap-2 text-xs font-bold shrink-0"
            title="Back to previous list (preserving active filters)"
          >
            <ArrowLeft size={16} />
            <span>Back</span>
          </button>
          <div>
            <div className="flex items-center gap-2 flex-wrap">
              {task.status === 'COMPLETED' && (
                task.completed_on_time === true ? (
                  <span className="px-2 py-0.5 bg-emerald-100 text-emerald-800 border border-emerald-200 font-bold text-[10px] rounded-md flex items-center gap-1">
                    <CheckCircle2 size={10} className="text-emerald-600" /> Completed on time
                  </span>
                ) : (
                  <span className="px-2 py-0.5 bg-amber-100 text-amber-800 border border-amber-200 font-bold text-[10px] rounded-md flex items-center gap-1">
                    <AlertTriangle size={10} className="text-amber-600" /> Completed late
                  </span>
                )
              )}
              {task.status !== 'COMPLETED' && task.submitted_late && (
                <span className="px-2 py-0.5 bg-red-100 text-red-700 border border-red-200 font-bold text-[10px] rounded-md flex items-center gap-1">
                  <AlertTriangle size={10} className="text-red-600" /> Submitted Late
                </span>
              )}
            </div>
            {isEditingTitle ? (
              <div className="flex items-center gap-2 mt-0.5">
                <input
                  autoFocus
                  type="text"
                  value={editedTitle}
                  onChange={(e) => setEditedTitle(e.target.value)}
                  className="text-lg font-bold text-slate-900 tracking-tight bg-slate-50 border border-indigo-300 rounded-lg px-2 py-0.5 focus:outline-none focus:border-indigo-500 w-full max-w-md"
                />
                <button
                  onClick={() => {
                    if (editedTitle.trim()) {
                      updateTaskMutation.mutate({ title: editedTitle.trim() });
                    }
                    setIsEditingTitle(false);
                  }}
                  className="p-1.5 rounded-lg bg-indigo-600 text-white hover:bg-indigo-700"
                  title="Save title"
                >
                  <Check size={14} />
                </button>
                <button
                  onClick={() => setIsEditingTitle(false)}
                  className="p-1.5 rounded-lg bg-slate-100 text-slate-600 hover:bg-slate-200"
                  title="Cancel"
                >
                  <X size={14} />
                </button>
              </div>
            ) : (
              <h1 className="text-lg font-bold text-slate-900 tracking-tight flex items-center gap-2 group">
                {task.task_type === 'PROJECT' && (
                  <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[10px] font-bold uppercase bg-purple-100 text-purple-700 rounded shrink-0">
                    <Layers size={11} /> Group
                  </span>
                )}
                <span>{task.title}</span>
                <AssigneeTag name={task.assigned_to_name} />
                {currentUser && getTaskActorRole(currentUser, task) === 'ASSIGNER' && (
                  <button
                    onClick={() => {
                      setEditedTitle(task.title);
                      setIsEditingTitle(true);
                    }}
                    className="text-slate-300 hover:text-indigo-600 opacity-0 group-hover:opacity-100 transition-opacity"
                    title="Edit title"
                  >
                    <Edit3 size={14} />
                  </button>
                )}
              </h1>
            )}
          </div>
        </div>

        {/* Action button */}
        <div className="flex flex-wrap items-center gap-2">
          {currentUser && getTaskActorRole(currentUser, task) !== 'OTHER' && (
            <button
              onClick={() => setIsReminderModalOpen(true)}
              className="px-4 py-2 bg-amber-50 hover:bg-amber-100 text-amber-700 border border-amber-200 rounded-xl text-xs font-bold flex items-center gap-2 transition-all"
            >
              <Bell size={16} />
              <span>Set Reminder</span>
            </button>
          )}
          {!is_leaf_node && (
            <button
              onClick={() => setIsDelegateModalOpen(true)}
              className="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl text-xs font-bold shadow-md shadow-indigo-600/20 flex items-center gap-2 transition-all"
            >
              <GitBranch size={16} />
              <span>Delegate Subtask</span>
            </button>
          )}
          {task.can_delete && (
            <button
              onClick={() => setIsDeleteConfirmOpen(true)}
              className="px-4 py-2 bg-white hover:bg-red-50 text-red-600 border border-red-200 rounded-xl text-xs font-bold flex items-center gap-2 transition-all"
              title="Delete this task"
            >
              <Trash2 size={16} />
              <span>Delete</span>
            </button>
          )}
        </div>
      </div>

      {/* MONITORING BANNER: viewer is upstream in the delegation chain, not assigner/assignee */}
      {currentUser && currentUser.role !== 'ADMIN' && getTaskActorRole(currentUser, task) === 'OTHER' && (
        <div className="bg-sky-50 border border-sky-200 rounded-3xl p-4 flex items-center gap-3 text-sky-900 shadow-xs">
          <div className="p-2 bg-sky-100 rounded-2xl shrink-0 text-sky-700">
            <Eye size={20} />
          </div>
          <div>
            <p className="text-xs font-bold">You are monitoring this task</p>
            <p className="text-[11px] text-sky-700">
              It was delegated from a task you assigned or own. You can follow progress, view files and reply; status changes stay with{' '}
              {task.created_by_name || 'the assigner'} and {task.assigned_to_name || 'the assignee'}.
            </p>
          </div>
        </div>
      )}

      {/* OVERDUE RED BANNER */}
      {task.is_overdue && (
        <div className="bg-red-50 border border-red-200 rounded-3xl p-4 flex items-center gap-3 text-red-800 shadow-xs">
          <div className="p-2 bg-red-100 rounded-2xl shrink-0 text-red-600">
            <AlertTriangle size={20} />
          </div>
          <div>
            <p className="text-xs font-bold text-red-900">
              Overdue since {task.overdue_since ? new Date(task.overdue_since).toLocaleString() : (task.due_date ? new Date(task.due_date).toLocaleString() : 'deadline')}.
            </p>
            <p className="text-[11px] text-red-700">
              Completion after the deadline will be recorded as late.
            </p>
          </div>
        </div>
      )}

      {/* 3-COLUMN MAIN GRID LAYOUT */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* ========================================== */}
        {/* LEFT COLUMN: Lineage, Description, Attachments */}
        {/* ========================================== */}
        <div className="lg:col-span-4 space-y-6">
          {/* Delegation Chain Breadcrumb */}
          <div className="bg-white rounded-3xl p-5 border border-slate-200 shadow-xs space-y-3">
            <div className="flex items-center justify-between">
              <span className="text-xs font-bold text-slate-900 flex items-center gap-2">
                <GitBranch size={16} className="text-indigo-600" />
                Delegation Hierarchy Chain
              </span>
            </div>

            <div className="p-3 bg-slate-50 rounded-2xl border border-slate-100 space-y-2">
              {lineage && lineage.length > 0 ? (
                <div className="space-y-2">
                  {lineage.map((item, index) => {
                    const isCurrent = item.id === task.id;
                    return (
                      <div key={item.id} className="flex items-center gap-2 text-xs">
                        {index > 0 && <ChevronRight size={14} className="text-slate-300 shrink-0" />}
                        <Link
                          to={`/tasks/${item.id}`}
                          state={{ from: location.state?.from || location.pathname + location.search }}
                          className={`flex-1 truncate font-semibold transition-colors ${
                            isCurrent
                              ? 'text-indigo-600 font-bold bg-indigo-50 px-2 py-1 rounded-lg border border-indigo-100'
                              : 'text-slate-600 hover:text-slate-900'
                          }`}
                        >
                          {item.title}
                        </Link>
                      </div>
                    );
                  })}
                </div>
              ) : (
                <p className="text-xs text-slate-400">This is a top-level task (not delegated from another task).</p>
              )}
            </div>
          </div>

          {/* Subtask Tree Section */}
          <div className="bg-white rounded-3xl p-5 border border-slate-200 shadow-xs space-y-3">
            <div className="flex items-center justify-between">
              <span className="text-xs font-bold text-slate-900 flex items-center gap-2">
                <GitBranch size={16} className="text-indigo-600" />
                <span>Delegated Subtasks ({subtasks.length})</span>
              </span>
              {!is_leaf_node && (
                <button
                  onClick={() => setIsDelegateModalOpen(true)}
                  className="text-[11px] font-bold text-indigo-600 hover:text-indigo-700"
                >
                  + Delegate
                </button>
              )}
            </div>

            {subtasks.length === 0 ? (
              <p className="text-xs text-slate-400 italic bg-slate-50 p-3 rounded-2xl border border-slate-100">
                No child subtasks delegated yet under this task.
              </p>
            ) : (
              <div className="space-y-2 max-h-56 overflow-y-auto">
                {[...subtasks]
                  .sort((a, b) => (a.status === 'SUBMITTED' ? -1 : 0) - (b.status === 'SUBMITTED' ? -1 : 0))
                  .map((st) => {
                  const needsReview = st.status === 'SUBMITTED';
                  return (
                  <Link
                    key={st.id}
                    to={`/tasks/${st.id}`}
                    state={{ from: location.state?.from || location.pathname + location.search }}
                    className={`p-3 border rounded-2xl transition-all cursor-pointer flex items-center justify-between gap-3 block text-inherit group ${
                      needsReview
                        ? 'bg-amber-50 hover:bg-amber-100 border-amber-300 ring-1 ring-amber-300'
                        : 'bg-slate-50 hover:bg-slate-100 border-slate-200/80'
                    }`}
                  >
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex items-center gap-2">
                        <span className="text-[10px] font-mono font-bold text-slate-400">#{st.id}</span>
                        <h5 className="text-xs font-bold text-slate-800 group-hover:text-indigo-600 transition-colors truncate">
                          {st.title}
                        </h5>
                      </div>
                      <div className="flex items-center gap-2 text-[10px] text-slate-500 font-medium">
                        <span>Assignee: {st.assigned_to_name || st.assigned_to_id}</span>
                        <span>•</span>
                        <span className="font-bold text-slate-700">{st.progress_percent}%</span>
                      </div>
                    </div>
                    {needsReview ? (
                      <span className="px-2 py-1 rounded-md text-[9px] font-extrabold border border-amber-400 bg-amber-100 text-amber-800 shrink-0 flex items-center gap-1 animate-pulse">
                        Review →
                      </span>
                    ) : (
                      <span className={`px-2 py-0.5 rounded-md text-[9px] font-bold border shrink-0 ${getStatusBadge(st.status)}`}>
                        {st.status.replace('_', ' ')}
                      </span>
                    )}
                  </Link>
                  );
                })}
              </div>
            )}
          </div>

          {/* Recurring task: all occurrences with all their subtasks */}
          {task.is_recurring && series.length > 0 && (
            <div className="bg-white rounded-3xl p-5 border border-slate-200 shadow-xs space-y-3">
              <span className="text-xs font-bold text-slate-900 flex items-center gap-2">
                <Repeat size={16} className="text-teal-600" />
                <span>
                  All Occurrences &amp; Subtasks ({series.length} occurrence{series.length === 1 ? '' : 's'},{' '}
                  {series.reduce((n, o) => n + o.subtasks.length, 0)} subtasks)
                </span>
              </span>
              <div className="space-y-3 max-h-[480px] overflow-y-auto overscroll-y-contain pr-1 dashboard-scroll">
                {series.map((occ) => (
                  <div
                    key={occ.id}
                    className={`rounded-2xl border p-3 space-y-2 ${
                      occ.is_current ? 'border-teal-300 bg-teal-50/40' : 'border-slate-200 bg-slate-50/60'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      {occ.can_open ? (
                        <Link
                          to={`/tasks/${occ.id}`}
                          state={{ from: location.state?.from || location.pathname + location.search }}
                          className="text-xs font-bold text-slate-800 hover:text-indigo-600 truncate"
                        >
                          #{occ.recurrence_index + 1} ·{' '}
                          {occ.start_date ? new Date(occ.start_date).toLocaleDateString([], { day: '2-digit', month: 'short', year: 'numeric' }) : occ.title}
                          {occ.is_current && <span className="ml-1.5 text-[10px] font-bold text-teal-700">(this one)</span>}
                        </Link>
                      ) : (
                        <span className="text-xs font-bold text-slate-800 truncate">
                          #{occ.recurrence_index + 1} ·{' '}
                          {occ.start_date ? new Date(occ.start_date).toLocaleDateString([], { day: '2-digit', month: 'short', year: 'numeric' }) : occ.title}
                        </span>
                      )}
                      <span className={`px-2 py-0.5 rounded-md text-[9px] font-bold border shrink-0 ${getStatusBadge(occ.status as TaskStatus)}`}>
                        {occ.status.replace('_', ' ')}
                      </span>
                    </div>
                    {occ.subtasks.length === 0 ? (
                      <p className="text-[11px] text-slate-400 italic">No subtasks</p>
                    ) : (
                      <div className="space-y-1.5">
                        {occ.subtasks.map((st) => (
                          <Link
                            key={st.id}
                            to={`/tasks/${st.id}`}
                            state={{ from: location.state?.from || location.pathname + location.search }}
                            style={{ marginLeft: `${(st.depth - 1) * 14}px` }}
                            className="flex items-center justify-between gap-2 p-2 bg-white hover:bg-indigo-50 border border-slate-200 rounded-xl"
                          >
                            <div className="min-w-0">
                              <p className="text-[11px] font-bold text-slate-800 truncate">{st.title}</p>
                              <p className="text-[10px] text-slate-500 truncate">
                                {st.assigned_to_name} · {st.progress_percent}%
                              </p>
                            </div>
                            <span className={`px-1.5 py-0.5 rounded-md text-[9px] font-bold border shrink-0 ${getStatusBadge(st.status as TaskStatus)}`}>
                              {st.status.replace('_', ' ')}
                            </span>
                          </Link>
                        ))}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Description Card */}
          <div className="bg-white rounded-3xl p-5 border border-slate-200 shadow-xs space-y-3">
            <div className="flex items-center justify-between">
              <span className="text-xs font-bold text-slate-900 flex items-center gap-2">
                <FileText size={16} className="text-indigo-600" />
                Task Description & Instructions
              </span>
              {currentUser && getTaskActorRole(currentUser, task) === 'ASSIGNER' && (
              <button
                onClick={() => {
                  if (isEditingDesc) {
                    updateTaskMutation.mutate({ description: editedDescription });
                    setIsEditingDesc(false);
                  } else {
                    setEditedDescription(task.description || '');
                    setIsEditingDesc(true);
                  }
                }}
                className="text-xs text-indigo-600 font-bold hover:underline flex items-center gap-1"
              >
                {isEditingDesc ? <Check size={14} /> : <Edit3 size={14} />}
                <span>{isEditingDesc ? 'Save' : 'Edit'}</span>
              </button>
              )}
            </div>

            {isEditingDesc ? (
              <RichTextEditor
                value={editedDescription}
                onChange={setEditedDescription}
                placeholder="Describe the task. Select text and use the toolbar to format."
                minHeight={120}
                voice
              />
            ) : (
              <div className="p-3.5 bg-slate-50 rounded-2xl border border-slate-100 text-xs text-slate-700 leading-relaxed min-h-[100px]">
                {task.description ? (
                  <div
                    className="prose prose-xs max-w-none text-slate-800"
                    dangerouslySetInnerHTML={{ __html: task.description }}
                  />
                ) : (
                  <p className="text-slate-400 italic">No description provided for this task.</p>
                )}
              </div>
            )}
          </div>

          {/* Checklist Section (Tier 1 Preferred Basis) */}
          <TaskChecklistSection
            taskId={task.id}
            checklist={task.checklist}
            onChecklistUpdated={() => queryClient.invalidateQueries({ queryKey: ['task', id] })}
          />

          {/* Attachments Upload & Storage */}
          <div className="bg-white rounded-3xl p-5 border border-slate-200 shadow-xs space-y-4">
            <div className="flex items-center justify-between">
              <span className="text-xs font-bold text-slate-900 flex items-center gap-2">
                <Paperclip size={16} className="text-indigo-600" />
                Attachments & Deliverables
              </span>
              <span className="text-[10px] text-slate-400 font-semibold">
                {attachments.length + parentAttachments.length + subtaskAttachments.length} files
              </span>
            </div>

            {/* Upload Zone */}
            <div className="space-y-2">
              <div className="relative border-2 border-dashed border-slate-200 hover:border-indigo-400 rounded-2xl p-4 text-center transition-all bg-slate-50/50 hover:bg-indigo-50/20 group">
                <input
                  type="file"
                  multiple
                  onChange={(e) => {
                    const isAssignee = task && currentUser?.id === task.assigned_to_id;
                    const context = isAssignee && task?.status === 'IN_PROGRESS' ? 'SUBMISSION' : 'REFERENCE';
                    handleFileUpload(e.target.files, context);
                  }}
                  disabled={isUploading}
                  className="absolute inset-0 w-full h-full opacity-0 cursor-pointer z-10"
                />
                <div className="flex flex-col items-center gap-1.5 pointer-events-none">
                  <Upload size={20} className="text-indigo-600 group-hover:scale-110 transition-transform" />
                  <span className="text-xs font-bold text-slate-700">
                    {isUploading ? `Uploading... (${uploadProgress}%)` : 'Click or Drag files to attach'}
                  </span>
                  <span className="text-[10px] text-slate-400">PDF, PNG, JPG, ZIP, DOCX (Max 10MB)</span>
                </div>
              </div>

              {/* Upload Context Indicator */}
              {task && currentUser?.id === task.assigned_to_id && task.status === 'IN_PROGRESS' && (
                <div className="flex items-center justify-between px-2 py-1 bg-indigo-50/60 rounded-xl border border-indigo-100 text-[10px] text-indigo-700 font-medium">
                  <span>Uploading as: <strong className="font-bold">Submission Deliverable (Round {(task.submission_count || 0) + 1})</strong></span>
                  <span className="text-slate-400">Will be bundled for review</span>
                </div>
              )}
            </div>

            {uploadError && (
              <p className="text-[11px] font-semibold text-red-600 bg-red-50 p-2.5 rounded-xl border border-red-200">
                {uploadError}
              </p>
            )}

            {/* Files passed down from the tasks above */}
            {parentAttachments.length > 0 && (
              <div className="space-y-2 pt-2 border-t border-slate-100">
                <p className="text-[10px] font-extrabold uppercase text-slate-400 tracking-wider">
                  Files from main task ({parentAttachments.length})
                </p>
                <div className="space-y-2 max-h-72 overflow-y-auto overscroll-y-contain pr-1 dashboard-scroll">
                  {parentAttachments.map((att) => (
                    <div
                      key={att.id}
                      className="p-3 bg-sky-50/50 border border-sky-100 rounded-2xl flex items-center justify-between gap-2.5"
                    >
                      <div className="min-w-0 flex-1 space-y-0.5">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <p className="text-xs font-bold text-slate-800 truncate">{att.file_name}</p>
                          {att.hidden_for_task_ids?.includes(task.id) && (
                            <span className="px-1.5 py-0.2 bg-amber-100 text-amber-800 text-[9px] font-bold rounded border border-amber-200">
                              Not shown to delegated people
                            </span>
                          )}
                        </div>
                        <p className="text-[10px] text-slate-500 truncate">
                          {(att.size_bytes / 1024).toFixed(1)} KB · {att.uploaded_by_name}
                        </p>
                      </div>
                      <div className="flex items-center gap-1 shrink-0">
                        {(att.mime_type?.startsWith('image/') || att.mime_type?.includes('pdf')) && (
                          <button
                            onClick={() => setPreviewAttachment(att)}
                            className="p-1.5 text-slate-600 hover:text-indigo-600 hover:bg-white rounded-lg transition-colors"
                            title="Preview file"
                          >
                            <Eye size={14} />
                          </button>
                        )}
                        <button
                          onClick={() => handleDownloadAttachment(att)}
                          className="p-1.5 text-indigo-600 hover:bg-indigo-50 rounded-lg transition-colors"
                          title="Download file"
                        >
                          <Download size={14} />
                        </button>
                        {canManageSharing && (
                          <button
                            onClick={() => handleSubtaskVisibility(att, !att.hidden_for_task_ids?.includes(task.id))}
                            className="p-1.5 text-amber-600 hover:bg-amber-50 rounded-lg transition-colors"
                            title={
                              att.hidden_for_task_ids?.includes(task.id)
                                ? 'Show this file to delegated people again'
                                : 'Remove this file for delegated people'
                            }
                          >
                            {att.hidden_for_task_ids?.includes(task.id) ? <UserPlus size={14} /> : <UserX size={14} />}
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Files uploaded by assignees in subtasks (group task copies, delegated subtasks) */}
            {subtaskAttachments.length > 0 && (
              <div className="space-y-2 pt-2 border-t border-slate-100">
                <p className="text-[10px] font-extrabold uppercase text-slate-400 tracking-wider">
                  Files from subtasks ({subtaskAttachments.length})
                </p>
                <div className="space-y-2 max-h-72 overflow-y-auto overscroll-y-contain pr-1 dashboard-scroll">
                  {subtaskAttachments.map((att) => {
                    const isImage = att.mime_type?.startsWith('image/');
                    const isPdf = att.mime_type?.includes('pdf');
                    return (
                      <div
                        key={att.id}
                        className="p-3 bg-indigo-50/40 border border-indigo-100 rounded-2xl flex items-center justify-between gap-2.5"
                      >
                        <div className="flex items-center gap-2.5 min-w-0 flex-1">
                          <div className="w-8 h-8 rounded-xl bg-white border border-slate-200 flex items-center justify-center shrink-0">
                            {isImage ? (
                              <ImageIcon size={16} className="text-indigo-600" />
                            ) : isPdf ? (
                              <FileText size={16} className="text-rose-600" />
                            ) : (
                              <File size={16} className="text-emerald-600" />
                            )}
                          </div>
                          <div className="min-w-0 flex-1 space-y-0.5">
                            <div className="flex items-center gap-1.5 flex-wrap">
                              <p className="text-xs font-bold text-slate-800 truncate">{att.file_name}</p>
                              {att.context === 'SUBMISSION' && (
                                <span className="px-1.5 py-0.2 bg-purple-100 text-purple-800 text-[9px] font-bold rounded border border-purple-200">
                                  Submission
                                </span>
                              )}
                            </div>
                            <p className="text-[10px] text-slate-500 truncate">
                              {att.uploaded_by_name} · {(att.size_bytes / 1024).toFixed(1)} KB ·{' '}
                              <Link to={`/tasks/${att.task_id}`} className="text-indigo-600 hover:underline">
                                {att.source_assignee_name}'s copy
                              </Link>
                            </p>
                          </div>
                        </div>
                        <div className="flex items-center gap-1 shrink-0">
                          {(isImage || isPdf) && (
                            <button
                              onClick={() => setPreviewAttachment(att)}
                              className="p-1.5 text-slate-600 hover:text-indigo-600 hover:bg-white rounded-lg transition-colors"
                              title="Preview file"
                            >
                              <Eye size={14} />
                            </button>
                          )}
                          <button
                            onClick={() => handleDownloadAttachment(att)}
                            className="p-1.5 text-indigo-600 hover:bg-indigo-50 rounded-lg transition-colors"
                            title="Download file"
                          >
                            <Download size={14} />
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {/* Attachments List */}
            {attachments.length > 0 && (
              <div className="space-y-2 pt-1 max-h-72 overflow-y-auto overscroll-y-contain pr-1 dashboard-scroll">
                {attachments.map((att) => {
                  const isImage = att.mime_type?.startsWith('image/');
                  const isPdf = att.mime_type?.includes('pdf');
                  const canDelete = (currentUser?.id === att.uploaded_by_id || currentUser?.role === 'ADMIN') && task?.status !== 'COMPLETED';

                  return (
                    <div
                      key={att.id}
                      className="p-3 bg-slate-50/80 border border-slate-200/90 rounded-2xl flex items-center justify-between gap-2.5 hover:bg-slate-100/60 transition-colors"
                    >
                      <div className="flex items-center gap-2.5 min-w-0 flex-1">
                        <div className="w-8 h-8 rounded-xl bg-white border border-slate-200 flex items-center justify-center text-slate-600 shrink-0">
                          {isImage ? (
                            <ImageIcon size={16} className="text-indigo-600" />
                          ) : isPdf ? (
                            <FileText size={16} className="text-rose-600" />
                          ) : (
                            <File size={16} className="text-slate-500" />
                          )}
                        </div>
                        <div className="truncate space-y-0.5 min-w-0 flex-1">
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <p className="text-xs font-bold text-slate-800 truncate">{att.file_name}</p>
                            {att.context === 'SUBMISSION' ? (
                              <span className="px-1.5 py-0.2 bg-purple-100 text-purple-800 text-[9px] font-bold rounded border border-purple-200">
                                Sub R{att.submission_round}
                              </span>
                            ) : (
                              <span className="px-1.5 py-0.2 bg-slate-200 text-slate-600 text-[9px] font-semibold rounded">
                                Ref
                              </span>
                            )}
                            {att.hidden_for_task_ids?.includes(task.id) && (
                              <span className="px-1.5 py-0.2 bg-amber-100 text-amber-800 text-[9px] font-bold rounded border border-amber-200">
                                Not shown to delegated people
                              </span>
                            )}
                          </div>
                          <p className="text-[10px] text-slate-400 font-mono">
                            {(att.size_bytes / 1024).toFixed(1)} KB • {att.uploaded_by_name}
                          </p>
                        </div>
                      </div>

                      <div className="flex items-center gap-1 shrink-0">
                        {(isImage || isPdf) && (
                          <button
                            onClick={() => setPreviewAttachment(att)}
                            className="p-1.5 text-slate-600 hover:text-indigo-600 hover:bg-white rounded-lg transition-colors"
                            title="Preview file"
                          >
                            <Eye size={14} />
                          </button>
                        )}
                        <button
                          onClick={() => handleDownloadAttachment(att)}
                          className="p-1.5 text-indigo-600 hover:bg-indigo-50 rounded-lg transition-colors"
                          title="Download file"
                        >
                          <Download size={14} />
                        </button>
                        {canManageSharing && (
                          <button
                            onClick={() => handleSubtaskVisibility(att, !att.hidden_for_task_ids?.includes(task.id))}
                            className="p-1.5 text-amber-600 hover:bg-amber-50 rounded-lg transition-colors"
                            title={
                              att.hidden_for_task_ids?.includes(task.id)
                                ? 'Show this file to delegated people again'
                                : 'Remove this file for delegated people'
                            }
                          >
                            {att.hidden_for_task_ids?.includes(task.id) ? <UserPlus size={14} /> : <UserX size={14} />}
                          </button>
                        )}
                        {canDelete && (
                          <button
                            onClick={() => handleDeleteAttachment(att.id)}
                            className="p-1.5 text-rose-500 hover:bg-rose-50 rounded-lg transition-colors"
                            title="Delete attachment"
                          >
                            <Trash2 size={14} />
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

        </div>

        {/* ========================================== */}
        {/* CENTER COLUMN: Comments & Activity Tabs    */}
        {/* ========================================== */}
        <div className="lg:col-span-5 bg-white rounded-3xl border border-slate-200 shadow-xs overflow-hidden flex flex-col min-h-[520px]">
          {/* ASSIGNER SUBMISSION REVIEW PANEL */}
          {task && getTaskActorRole(currentUser, task) === 'ASSIGNER' && task.status === 'SUBMITTED' && (
            <div className="bg-amber-50/60 border-b border-amber-200/80 p-5 space-y-4">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <div className="w-8 h-8 rounded-xl bg-purple-100 text-purple-700 flex items-center justify-center">
                    <Sparkles size={18} />
                  </div>
                  <div>
                    <h3 className="text-sm font-extrabold text-slate-900">
                      Submission Review — Round {task.submission_count || 1}
                    </h3>
                    {task.last_submitted_at && (
                      <p className="text-[11px] text-slate-500">
                        Submitted {new Date(task.last_submitted_at).toLocaleString()}
                      </p>
                    )}
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  {task.submitted_late && (
                    <span className="px-2.5 py-1 bg-red-100 text-red-700 text-[11px] font-bold rounded-full border border-red-200">
                      Submitted Late
                    </span>
                  )}
                  <span className="px-2.5 py-1 bg-amber-100 text-amber-800 text-[11px] font-bold rounded-full border border-amber-200">
                    Awaiting Review
                  </span>
                </div>
              </div>

              {/* Current Round Deliverable Files */}
              {(() => {
                const currentRound = task.submission_count || 1;
                const currentSubmissionFiles = attachments.filter(
                  (a) => a.context === 'SUBMISSION' && a.submission_round === currentRound
                );

                if (currentSubmissionFiles.length === 0) {
                  return (
                    <div className="p-3 bg-amber-100/50 border border-amber-200 rounded-xl text-center">
                      <AlertCircle size={20} className="mx-auto text-amber-600 mb-1" />
                      <p className="text-xs font-bold text-amber-900">No files were attached to this submission</p>
                      <p className="text-[10px] text-amber-700">The assignee submitted this round without uploading files.</p>
                    </div>
                  );
                }

                return (
                  <div className="space-y-2">
                    <p className="text-xs font-bold text-slate-700 flex items-center gap-1.5">
                      <Paperclip size={14} className="text-indigo-600" />
                      Submitted Deliverables ({currentSubmissionFiles.length})
                    </p>
                    <div className="grid grid-cols-1 gap-2 max-h-72 overflow-y-auto overscroll-y-contain pr-1 dashboard-scroll">
                      {currentSubmissionFiles.map((att) => (
                        <div
                          key={att.id}
                          className="p-3 bg-white border border-amber-200/90 rounded-2xl flex items-center justify-between gap-3 shadow-2xs"
                        >
                          <div className="flex items-center gap-3 min-w-0 flex-1">
                            <div className="w-9 h-9 rounded-xl bg-slate-100 flex items-center justify-center text-slate-600 shrink-0">
                              {att.mime_type.startsWith('image/') ? (
                                <ImageIcon size={18} className="text-indigo-600" />
                              ) : att.mime_type.includes('pdf') ? (
                                <FileText size={18} className="text-rose-600" />
                              ) : (
                                <File size={18} />
                              )}
                            </div>
                            <div className="min-w-0 flex-1 space-y-0.5">
                              <p className="text-xs font-bold text-slate-800 truncate">{att.file_name}</p>
                              <p className="text-[10px] text-slate-400 font-medium">
                                {(att.size_bytes / 1024).toFixed(1)} KB • Uploaded by {att.uploaded_by_name}
                              </p>
                            </div>
                          </div>

                          <div className="flex items-center gap-1.5 shrink-0">
                            <button
                              onClick={() => setPreviewAttachment(att)}
                              className="p-2 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-xl transition-colors text-xs font-semibold flex items-center gap-1"
                              title="Preview file"
                            >
                              <Eye size={14} />
                              <span className="hidden sm:inline">Preview</span>
                            </button>
                            <button
                              onClick={() => handleDownloadAttachment(att)}
                              className="p-2 bg-indigo-50 hover:bg-indigo-100 text-indigo-600 rounded-xl transition-colors text-xs font-semibold flex items-center gap-1"
                              title="Download file"
                            >
                              <Download size={14} />
                              <span className="hidden sm:inline">Download</span>
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                );
              })()}

              {/* Previous Submissions Accordion */}
              {(() => {
                const currentRound = task.submission_count || 1;
                const earlierFiles = attachments.filter(
                  (a) => a.context === 'SUBMISSION' && a.submission_round < currentRound
                );

                if (earlierFiles.length === 0) return null;

                return (
                  <div className="pt-2 border-t border-amber-200/60">
                    <button
                      onClick={() => setShowPreviousSubmissions(!showPreviousSubmissions)}
                      className="text-xs font-bold text-slate-700 hover:text-indigo-600 flex items-center justify-between w-full py-1"
                    >
                      <span className="flex items-center gap-1.5">
                        <Layers size={14} className="text-purple-600" />
                        Previous Submission History ({earlierFiles.length} file{earlierFiles.length === 1 ? '' : 's'})
                      </span>
                      <span className="text-[10px] text-indigo-600 font-semibold">
                        {showPreviousSubmissions ? 'Hide' : 'Show'}
                      </span>
                    </button>

                    {showPreviousSubmissions && (
                      <div className="mt-2 space-y-2 pl-2 border-l-2 border-amber-200 max-h-64 overflow-y-auto overscroll-y-contain pr-1 dashboard-scroll">
                        {earlierFiles.map((att) => (
                          <div key={att.id} className="p-2.5 bg-white/80 border border-slate-200 rounded-xl flex items-center justify-between gap-2 text-xs">
                            <div className="truncate">
                              <p className="font-semibold text-slate-800 truncate">{att.file_name}</p>
                              <p className="text-[10px] text-slate-400">Round {att.submission_round} • {(att.size_bytes / 1024).toFixed(1)} KB</p>
                            </div>
                            <button
                              onClick={() => handleDownloadAttachment(att)}
                              className="p-1.5 text-indigo-600 hover:bg-indigo-50 rounded-lg"
                            >
                              <Download size={14} />
                            </button>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                );
              })()}

              {/* Quick Review Action Controls */}
              <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-amber-200/80">
                <button
                  onClick={() => updateTaskMutation.mutate({ status: 'COMPLETED' })}
                  disabled={updateTaskMutation.isPending}
                  className="flex-1 py-2 px-3 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl text-xs font-bold flex items-center justify-center gap-1.5 shadow-xs transition-all"
                >
                  <CheckCircle2 size={14} />
                  <span>Approve & Complete</span>
                </button>
                <button
                  onClick={() => setIsRequestChangesOpen(true)}
                  disabled={updateTaskMutation.isPending}
                  className="flex-1 py-2 px-3 bg-amber-600 hover:bg-amber-700 text-white rounded-xl text-xs font-bold flex items-center justify-center gap-1.5 shadow-xs transition-all"
                >
                  <RotateCcw size={14} />
                  <span>Request Changes</span>
                </button>
                <button
                  onClick={() => setIsCancelConfirmOpen(true)}
                  disabled={updateTaskMutation.isPending}
                  className="px-3 py-2 bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 rounded-xl text-xs font-bold flex items-center justify-center gap-1.5 transition-all"
                >
                  <XCircle size={14} />
                  <span>Cancel</span>
                </button>
              </div>
            </div>
          )}

          {/* Tab Header */}
          <div className="flex items-center border-b border-slate-200 bg-slate-50/70 p-2 gap-1">
            <button
              onClick={() => setActiveCenterTab('comments')}
              className={`flex-1 py-2 px-3 text-xs font-bold rounded-2xl flex items-center justify-center gap-2 transition-all ${
                activeCenterTab === 'comments'
                  ? 'bg-white text-indigo-600 shadow-2xs border border-slate-200/60'
                  : 'text-slate-500 hover:text-slate-800'
              }`}
            >
              <MessageSquare size={15} />
              <span>Comments ({comments.length})</span>
            </button>
            <button
              onClick={() => setActiveCenterTab('activity')}
              className={`flex-1 py-2 px-3 text-xs font-bold rounded-2xl flex items-center justify-center gap-2 transition-all ${
                activeCenterTab === 'activity'
                  ? 'bg-white text-indigo-600 shadow-2xs border border-slate-200/60'
                  : 'text-slate-500 hover:text-slate-800'
              }`}
            >
              <Activity size={15} />
              <span>Activity Log ({activityLogs.length})</span>
            </button>
          </div>

          {/* Tab Content Body */}
          <div className="p-5 flex-1 flex flex-col justify-between space-y-4">
            {activeCenterTab === 'comments' ? (
              <div className="flex-1 flex flex-col justify-between space-y-4">
                {/* Comments Stream */}
                <div className="space-y-3.5 max-h-[380px] overflow-y-auto pr-1">
                  {comments.length > 0 ? (
                    comments.map((cmt) => (
                      <div key={cmt.id} className="p-3.5 bg-slate-50 border border-slate-100 rounded-2xl space-y-1.5">
                        <div className="flex items-center justify-between">
                          <div className="flex items-center gap-2">
                            <span className="text-xs font-bold text-slate-900">{cmt.user_name}</span>
                            <span className="text-[10px] px-2 py-0.5 bg-slate-200/70 text-slate-600 rounded-md font-semibold">
                              {cmt.user_designation}
                            </span>
                          </div>
                          <span className="text-[10px] text-slate-400">
                            {new Date(cmt.created_at).toLocaleString([], { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })}
                          </span>
                        </div>
                        {cmt.content && <p className="text-xs text-slate-700 leading-relaxed">{cmt.content}</p>}
                        {cmt.attachments && cmt.attachments.length > 0 && (
                          <div className="flex flex-wrap gap-1.5 pt-1">
                            {cmt.attachments.map((att) => (
                              <button
                                key={att.id}
                                type="button"
                                onClick={() =>
                                  att.mime_type?.startsWith('image/') || att.mime_type?.includes('pdf')
                                    ? setPreviewAttachment(att)
                                    : handleDownloadAttachment(att)
                                }
                                className="flex items-center gap-1 px-2 py-1 bg-white hover:bg-indigo-50 border border-slate-200 hover:border-indigo-200 rounded-lg text-[10px] font-semibold text-slate-700 max-w-[220px]"
                                title={`Open ${att.file_name}`}
                              >
                                <Paperclip size={11} className="text-indigo-600 shrink-0" />
                                <span className="truncate">{att.file_name}</span>
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    ))
                  ) : (
                    <div className="text-center py-12 space-y-2">
                      <MessageSquare size={28} className="text-slate-300 mx-auto" />
                      <p className="text-xs text-slate-400 font-medium">No comments posted yet.</p>
                    </div>
                  )}
                </div>

                {/* Post Comment Input */}
                <form onSubmit={handleCommentSubmit} className="pt-3 border-t border-slate-100 space-y-2">
                  <SelectedFileChips
                    files={commentFiles}
                    onRemove={(idx) => setCommentFiles((prev) => prev.filter((_, i) => i !== idx))}
                  />
                  <div className="flex items-center gap-2">
                    <AttachmentPicker
                      compact
                      files={commentFiles}
                      onChange={setCommentFiles}
                      disabled={postCommentMutation.isPending}
                    />
                    <input
                      type="text"
                      value={commentInput}
                      onChange={(e) => setCommentInput(e.target.value)}
                      placeholder="Reply, give an update, or attach documents..."
                      className="flex-1 min-w-0 px-3.5 py-2.5 bg-slate-50 border border-slate-200 rounded-xl text-xs font-medium text-slate-900 focus:bg-white focus:outline-none focus:border-indigo-500"
                    />
                    <button
                      type="submit"
                      disabled={postCommentMutation.isPending || (!commentInput.trim() && commentFiles.length === 0)}
                      className="p-2.5 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl shadow-xs disabled:opacity-40 transition-all shrink-0"
                      title="Send reply"
                    >
                      {postCommentMutation.isPending ? (
                        <span className="block w-[15px] h-[15px] border-2 border-white/30 border-t-white rounded-full animate-spin" />
                      ) : (
                        <Send size={15} />
                      )}
                    </button>
                  </div>
                </form>
              </div>
            ) : (
              /* Activity Log Stream */
              <div className="space-y-3 max-h-[440px] overflow-y-auto pr-1">
                {activityLogs.length > 0 ? (
                  activityLogs.map((log) => (
                    <div key={log.id} className="p-3 bg-slate-50 border border-slate-100 rounded-2xl flex items-start gap-3">
                      <span className="p-2 bg-indigo-100 text-indigo-600 rounded-xl mt-0.5">
                        <Activity size={14} />
                      </span>
                      <div className="space-y-0.5 text-xs">
                        <div className="flex items-center gap-1.5">
                          <span className="font-bold text-slate-900">{log.user_name}</span>
                          <span className="text-[10px] text-slate-400 font-mono">
                            {new Date(log.created_at).toLocaleString([], { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })}
                          </span>
                        </div>
                        <p className="text-slate-600">
                          Action: <span className="font-bold text-indigo-700">{log.action}</span>
                          {log.new_value && (
                            <span className="text-slate-500 ml-1">({log.new_value})</span>
                          )}
                        </p>
                      </div>
                    </div>
                  ))
                ) : (
                  <div className="text-center py-12 space-y-2">
                    <Activity size={28} className="text-slate-300 mx-auto" />
                    <p className="text-xs text-slate-400 font-medium">No activity recorded for this task yet.</p>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>

        {/* ========================================== */}
        {/* RIGHT COLUMN: Controls, Assignee & Progress */}
        {/* ========================================== */}
        <div className="lg:col-span-3 space-y-6">
          {/* Controls Box */}
          <div className="bg-white rounded-3xl p-5 border border-slate-200 shadow-xs space-y-5">
            <h3 className="text-xs font-bold text-slate-900 uppercase tracking-wider text-slate-400">
              Task Settings & Workflow
            </h3>

            {/* INTENT-NAMED WORKFLOW ACTION BUTTONS */}
            {(() => {
              const actorRole = currentUser ? getTaskActorRole(currentUser, task) : 'OTHER';
              if (actorRole === 'OTHER') return null;

              const allowedNext = getAllowedNextStatuses(task.status, actorRole);

              if (actorRole === 'ASSIGNEE') {
                return (
                  <div className="space-y-2 pb-2 border-b border-slate-100">
                    <span className="text-[10px] font-extrabold uppercase text-slate-400 tracking-wider">
                      Assignee Actions
                    </span>
                    {task.status === 'TODO' && allowedNext.includes('IN_PROGRESS') && (
                      <button
                        onClick={() => updateTaskMutation.mutate({ status: 'IN_PROGRESS' })}
                        disabled={updateTaskMutation.isPending}
                        className="w-full py-2.5 px-3 bg-blue-600 hover:bg-blue-700 text-white rounded-xl text-xs font-bold flex items-center justify-center gap-2 transition-all shadow-xs"
                      >
                        <Play size={15} />
                        <span>Start Work</span>
                      </button>
                    )}
                    {(task.status === 'IN_PROGRESS' || task.status === 'OVERDUE') &&
                      allowedNext.includes('SUBMITTED') && (
                      <button
                        onClick={handleSubmitForReviewClick}
                        disabled={updateTaskMutation.isPending}
                        className="w-full py-2.5 px-3 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl text-xs font-bold flex items-center justify-center gap-2 transition-all shadow-xs"
                      >
                        <CheckCircle2 size={15} />
                        <span>{task.status === 'OVERDUE' ? 'Submit Late' : 'Submit for Review'}</span>
                      </button>
                    )}
                    {task.status === 'SUBMITTED' && allowedNext.includes('IN_PROGRESS') && (
                      <button
                        onClick={() => updateTaskMutation.mutate({ status: 'IN_PROGRESS' })}
                        disabled={updateTaskMutation.isPending}
                        className="w-full py-2.5 px-3 bg-amber-600 hover:bg-amber-700 text-white rounded-xl text-xs font-bold flex items-center justify-center gap-2 transition-all shadow-xs"
                      >
                        <RotateCcw size={15} />
                        <span>Withdraw</span>
                      </button>
                    )}
                  </div>
                );
              }

              if (actorRole === 'ASSIGNER') {
                return (
                  <div className="space-y-2 pb-2 border-b border-slate-100">
                    <span className="text-[10px] font-extrabold uppercase text-slate-400 tracking-wider">
                      Assigner Actions
                    </span>
                    {task.status === 'SUBMITTED' && (
                      <div className="p-3 bg-purple-50/80 border border-purple-200 rounded-2xl space-y-2.5">
                        <div className="flex items-center gap-1.5 text-purple-900 font-bold text-xs">
                          <Sparkles size={14} className="text-purple-600" />
                          <span>Review Submitted Work</span>
                        </div>
                        <div className="flex flex-col gap-1.5">
                          <button
                            onClick={() => updateTaskMutation.mutate({ status: 'COMPLETED' })}
                            disabled={updateTaskMutation.isPending}
                            className="w-full py-2 px-3 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl text-xs font-bold flex items-center justify-center gap-1.5 transition-all shadow-xs"
                          >
                            <CheckCircle2 size={14} />
                            <span>Approve & Complete</span>
                          </button>
                          <button
                            onClick={() => setIsRequestChangesOpen(true)}
                            disabled={updateTaskMutation.isPending}
                            className="w-full py-2 px-3 bg-amber-600 hover:bg-amber-700 text-white rounded-xl text-xs font-bold flex items-center justify-center gap-1.5 transition-all shadow-xs"
                          >
                            <RotateCcw size={14} />
                            <span>Request Changes</span>
                          </button>
                          <button
                            onClick={() => setIsCancelConfirmOpen(true)}
                            disabled={updateTaskMutation.isPending}
                            className="w-full py-2 px-3 bg-rose-600 hover:bg-rose-700 text-white rounded-xl text-xs font-bold flex items-center justify-center gap-1.5 transition-all shadow-xs"
                          >
                            <XCircle size={14} />
                            <span>Cancel Task</span>
                          </button>
                        </div>
                      </div>
                    )}
                    {(task.status === 'TODO' || task.status === 'IN_PROGRESS') && allowedNext.includes('CANCELLED') && (
                      <button
                        onClick={() => setIsCancelConfirmOpen(true)}
                        disabled={updateTaskMutation.isPending}
                        className="w-full py-2 px-3 bg-rose-50 hover:bg-rose-100 border border-rose-200 text-rose-700 rounded-xl text-xs font-bold flex items-center justify-center gap-1.5 transition-all"
                      >
                        <XCircle size={14} />
                        <span>Cancel Task</span>
                      </button>
                    )}
                  </div>
                );
              }

              return null;
            })()}

            {/* Status Dropdown */}
            <div className="space-y-1.5">
              <label className="text-xs font-bold text-slate-700">Status</label>
              {(() => {
                const actorRole = currentUser ? getTaskActorRole(currentUser, task) : 'OTHER';

                if (task.status === 'OVERDUE') {
                  return (
                    <div className="p-3 bg-red-50 border border-red-200 rounded-2xl flex items-center justify-between">
                      <span className="text-xs font-bold text-red-700 flex items-center gap-1.5 uppercase">
                        <AlertTriangle size={14} /> OVERDUE
                      </span>
                      <span className="text-[10px] font-bold text-red-600 bg-red-100/80 px-2 py-0.5 rounded-md">
                        Auto-set by system
                      </span>
                    </div>
                  );
                }

                if (actorRole === 'OTHER') {
                  return (
                    <div className="p-3 bg-slate-50 border border-slate-200 rounded-2xl flex items-center justify-between">
                      <span className={`px-2.5 py-1 rounded-xl text-xs font-bold border ${getStatusBadge(task.status)}`}>
                        {task.status.replace('_', ' ')}
                      </span>
                      <span className="text-[10px] text-slate-400 font-semibold">Read Only</span>
                    </div>
                  );
                }

                const allowedNext = getAllowedNextStatuses(task.status, actorRole as 'ASSIGNEE' | 'ASSIGNER');
                const dropdownOptions = Array.from(
                  new Set([task.status, ...allowedNext.filter((s) => s !== 'OVERDUE')])
                );

                return (
                  <select
                    value={task.status}
                    onChange={(e) => updateTaskMutation.mutate({ status: e.target.value as TaskStatus })}
                    className="w-full px-3 py-2.5 bg-slate-50 border border-slate-200 rounded-xl text-xs font-bold text-slate-900 focus:bg-white focus:outline-none focus:border-indigo-500"
                  >
                    {dropdownOptions.map((opt) => (
                      <option key={opt} value={opt}>
                        {opt === 'SUBMITTED' ? 'SUBMITTED (Awaiting Approval)' : opt.replace('_', ' ')}
                      </option>
                    ))}
                  </select>
                );
              })()}
            </div>

            {/* Priority Selector */}
            <div className="space-y-1.5">
              <label className="text-xs font-bold text-slate-700">Priority</label>
              {(() => {
                const canChangePriority = currentUser ? canEditPriority(currentUser, task) : false;

                if (!canChangePriority) {
                  return (
                    <div className="p-2.5 bg-slate-50 border border-slate-200 rounded-xl flex items-center justify-between" title="Only the task assigner can change priority.">
                      <span className={`px-2.5 py-1 rounded-lg text-xs font-bold border ${getPriorityBadge(task.priority)}`}>
                        {task.priority}
                      </span>
                      <span className="text-[10px] text-slate-400 font-medium">Assigner editable only</span>
                    </div>
                  );
                }

                return (
                  <div className="grid grid-cols-2 gap-1.5">
                    {(['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'] as TaskPriority[]).map((p) => (
                      <button
                        key={p}
                        type="button"
                        onClick={() => updateTaskMutation.mutate({ priority: p })}
                        className={`py-1.5 text-[11px] font-bold rounded-xl transition-all border ${
                          task.priority === p
                            ? p === 'CRITICAL'
                              ? 'bg-red-600 text-white border-red-600 shadow-xs'
                              : p === 'HIGH'
                              ? 'bg-amber-600 text-white border-amber-600 shadow-xs'
                              : p === 'MEDIUM'
                              ? 'bg-indigo-600 text-white border-indigo-600 shadow-xs'
                              : 'bg-slate-700 text-white border-slate-700 shadow-xs'
                            : 'bg-slate-50 text-slate-600 border-slate-200 hover:bg-slate-100'
                        }`}
                      >
                        {p}
                      </button>
                    ))}
                  </div>
                );
              })()}
            </div>

            {/* Project — changeable by the assigner */}
            <div className="space-y-1.5">
              <label className="text-xs font-bold text-slate-700 flex items-center gap-1">
                <FolderKanban size={13} className="text-indigo-500" /> Project
              </label>
              {currentUser && getTaskActorRole(currentUser, task) === 'ASSIGNER' ? (
                <select
                  value={task.project_id || ''}
                  onChange={(e) => updateTaskMutation.mutate({ project_id: e.target.value || null })}
                  className="w-full px-3 py-2.5 bg-slate-50 border border-slate-200 rounded-xl text-xs font-bold text-slate-900 focus:bg-white focus:outline-none focus:border-indigo-500"
                >
                  <option value="">No project</option>
                  {task.project_id && !projects.some((p) => p.id === task.project_id) && (
                    <option value={task.project_id}>{task.project_name || 'Current project'}</option>
                  )}
                  {projects.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
              ) : (
                <div className="p-2.5 bg-slate-50 border border-slate-200 rounded-xl flex items-center justify-between gap-2">
                  {task.project_id ? (
                    <Link
                      to={`/tasks?project=${encodeURIComponent(task.project_id)}`}
                      className="text-xs font-bold text-indigo-700 hover:underline truncate"
                    >
                      {task.project_name || 'View project tasks'}
                    </Link>
                  ) : (
                    <span className="text-xs font-bold text-slate-500">No project</span>
                  )}
                  <span className="text-[10px] text-slate-400 font-medium shrink-0">Assigner editable only</span>
                </div>
              )}
            </div>

            {/* Recurrence — the assigner (or an admin) can stop / resume future occurrences */}
            {task.is_recurring && (
              <div
                className={`p-3 rounded-2xl border space-y-2 ${
                  task.recurrence_active === false ? 'bg-slate-50 border-slate-200' : 'bg-teal-50/60 border-teal-100'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-bold text-slate-800 flex items-center gap-1.5">
                    <Repeat size={14} className={task.recurrence_active === false ? 'text-slate-400' : 'text-teal-600'} />
                    Repeats {(task.recurrence_pattern || 'daily').toLowerCase()}
                  </span>
                  <span
                    className={`px-2 py-0.5 rounded-md text-[10px] font-bold border ${
                      task.recurrence_active === false
                        ? 'bg-slate-100 text-slate-600 border-slate-200'
                        : 'bg-teal-100 text-teal-800 border-teal-200'
                    }`}
                  >
                    {task.recurrence_active === false ? 'Stopped' : 'Active'}
                  </span>
                </div>
                <p className="text-[11px] text-slate-500 leading-relaxed">
                  {task.recurrence_active === false
                    ? `No new occurrences will be created${
                        task.recurrence_stopped_at ? ` (stopped ${new Date(task.recurrence_stopped_at).toLocaleDateString()})` : ''
                      }.`
                    : `This is occurrence #${(task.recurrence_index || 0) + 1}. A new copy is created automatically each ${
                        task.recurrence_pattern === 'MONTHLY' ? 'month' : task.recurrence_pattern === 'WEEKLY' ? 'week' : 'day'
                      }.`}
                </p>
                {/* Dates this task repeated in the current month — each opens that repeat */}
                {(() => {
                  const now = new Date();
                  const monthLabel = now.toLocaleDateString([], { month: 'long', year: 'numeric' });
                  const inMonth = series
                    .filter((occ) => {
                      if (!occ.start_date) return false;
                      const d = new Date(occ.start_date);
                      return d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth();
                    })
                    .map((occ) => {
                      // An assignee's copy of a group task: open their own copy in that repeat.
                      const own = task.parent_task_id
                        ? occ.subtasks.find((s) => s.depth === 1 && s.assigned_to_id === task.assigned_to_id)
                        : undefined;
                      const targetId = own ? own.id : occ.can_open ? occ.id : null;
                      const status = own ? own.status : occ.status;
                      const isThis = targetId === task.id;
                      return { occ, targetId, status, isThis };
                    })
                    .sort((a, b) => new Date(a.occ.start_date!).getTime() - new Date(b.occ.start_date!).getTime());
                  if (inMonth.length === 0) return null;
                  return (
                    <div className="space-y-1.5">
                      <p className="text-[10px] font-extrabold uppercase text-teal-800/70 tracking-wider">
                        {monthLabel} · {inMonth.length} time{inMonth.length === 1 ? '' : 's'}
                      </p>
                      <div className="flex flex-wrap gap-1.5">
                        {inMonth.map(({ occ, targetId, status, isThis }) => {
                          const label = new Date(occ.start_date!).toLocaleDateString([], {
                            weekday: 'short',
                            day: '2-digit',
                            month: 'short',
                          });
                          const done = status === 'COMPLETED';
                          const cls = `px-2 py-1 rounded-lg text-[10px] font-bold border flex items-center gap-1 ${
                            isThis
                              ? 'bg-teal-600 text-white border-teal-600'
                              : done
                                ? 'bg-emerald-50 text-emerald-700 border-emerald-200 hover:bg-emerald-100'
                                : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
                          }`;
                          const content = (
                            <>
                              {done && <CheckCircle2 size={10} />}
                              {label}
                            </>
                          );
                          return targetId && !isThis ? (
                            <Link
                              key={occ.id}
                              to={`/tasks/${targetId}`}
                              state={{ from: location.state?.from || location.pathname + location.search }}
                              className={cls}
                              title={`Open the ${label} repeat (${status.replace('_', ' ')})`}
                            >
                              {content}
                            </Link>
                          ) : (
                            <span key={occ.id} className={cls} title={isThis ? 'You are viewing this one' : status.replace('_', ' ')}>
                              {content}
                            </span>
                          );
                        })}
                      </div>
                    </div>
                  );
                })()}
                {currentUser && (currentUser.role === 'ADMIN' || task.created_by_id === currentUser.id) && (
                  task.recurrence_active === false ? (
                    <button
                      type="button"
                      disabled={recurrenceMutation.isPending}
                      onClick={() => recurrenceMutation.mutate(true)}
                      className="w-full py-2 rounded-xl text-xs font-bold bg-white border border-teal-200 text-teal-700 hover:bg-teal-50 flex items-center justify-center gap-1.5 disabled:opacity-50"
                    >
                      <PlayCircle size={14} /> Resume recurrence
                    </button>
                  ) : confirmStopRecurrence ? (
                    <div className="space-y-1.5">
                      <p className="text-[11px] font-semibold text-red-700">
                        Stop all future occurrences? Tasks already created are kept.
                      </p>
                      <div className="grid grid-cols-2 gap-1.5">
                        <button
                          type="button"
                          onClick={() => setConfirmStopRecurrence(false)}
                          className="py-2 rounded-xl text-xs font-bold bg-white border border-slate-200 text-slate-600 hover:bg-slate-50"
                        >
                          Keep it
                        </button>
                        <button
                          type="button"
                          disabled={recurrenceMutation.isPending}
                          onClick={() => recurrenceMutation.mutate(false)}
                          className="py-2 rounded-xl text-xs font-bold bg-red-600 text-white hover:bg-red-700 disabled:opacity-50"
                        >
                          {recurrenceMutation.isPending ? 'Stopping...' : 'Yes, stop'}
                        </button>
                      </div>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setConfirmStopRecurrence(true)}
                      className="w-full py-2 rounded-xl text-xs font-bold bg-white border border-red-200 text-red-600 hover:bg-red-50 flex items-center justify-center gap-1.5"
                    >
                      <StopCircle size={14} /> Stop recurrence
                    </button>
                  )
                )}
              </div>
            )}

            {/* Due Date — editable by the assigner, or users granted date-edit access */}
            <div className="space-y-1.5">
              <label className="text-xs font-bold text-slate-700">Due Date</label>
              {(() => {
                const actorRole = currentUser ? getTaskActorRole(currentUser, task) : 'OTHER';
                const mayEditDates =
                  actorRole === 'ASSIGNER' || Boolean((currentUser as any)?.can_edit_task_dates);
                if (!mayEditDates) {
                  return (
                    <div className="p-2.5 bg-slate-50 border border-slate-200 rounded-xl flex items-center justify-between">
                      <span className="text-xs font-bold text-slate-700">
                        {task.due_date ? new Date(task.due_date).toLocaleDateString() : 'No due date'}
                      </span>
                      <span className="text-[10px] text-slate-400 font-medium">Assigner editable only</span>
                    </div>
                  );
                }
                const inputValue = task.due_date
                  ? (() => {
                      const d = new Date(task.due_date);
                      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(
                        d.getDate()
                      ).padStart(2, '0')}`;
                    })()
                  : '';
                return (
                  <>
                    <input
                      type="date"
                      value={inputValue}
                      onChange={(e) => {
                        const v = e.target.value;
                        if (!v) {
                          updateTaskMutation.mutate({ due_date: null });
                          return;
                        }
                        const [y, m, d] = v.split('-').map(Number);
                        const prev = task.due_date ? new Date(task.due_date) : null;
                        const hh = prev ? prev.getHours() : 18;
                        const mm = prev ? prev.getMinutes() : 0;
                        const dt = new Date(y, m - 1, d, hh, mm, 0, 0);
                        updateTaskMutation.mutate({ due_date: dt.toISOString() });
                      }}
                      className="w-full px-3 py-2.5 bg-slate-50 border border-slate-200 rounded-xl text-xs font-bold text-slate-900 focus:bg-white focus:outline-none focus:border-indigo-500"
                    />
                    {task.is_recurring && task.recurrence_active !== false && (
                      <p className="text-[10px] text-amber-600 font-medium flex items-center gap-1 mt-1">
                        <Repeat size={11} /> Changing the date stops this recurring task — no further copies will be created.
                      </p>
                    )}
                  </>
                );
              })()}
            </div>

            {/* Three-Tier Progress Engine Component */}
            <TaskProgressBar
              progress={task.progress_percent || 0}
              status={task.status}
              progressInfo={task.progress_info}
              onSliderChange={(val) => updateTaskMutation.mutate({ progress_percent: val })}
              isUpdating={updateTaskMutation.isPending}
            />
          </div>

          {/* Assignee Card */}
          <div className="bg-white rounded-3xl p-5 border border-slate-200 shadow-xs space-y-3">
            <span className="text-[10px] font-extrabold uppercase text-slate-400 tracking-wider">
              Assigned Ownership
            </span>

            {task.task_type === 'PROJECT' && task.group_assignees && task.group_assignees.length > 0 ? (
              <div className="space-y-1.5 max-h-64 overflow-y-auto overscroll-y-contain pr-1 dashboard-scroll">
                <p className="text-[10px] font-bold text-slate-500">
                  Assigned to {task.group_assignees.length} people
                </p>
                {task.group_assignees.map((g) => (
                  <Link
                    key={g.task_id}
                    to={`/tasks/${g.task_id}`}
                    className="flex items-center gap-2.5 p-2 bg-slate-50 hover:bg-indigo-50 rounded-xl border border-slate-100"
                  >
                    <div className="w-7 h-7 rounded-lg bg-indigo-600 text-white font-bold text-[10px] flex items-center justify-center shrink-0">
                      {(g.user_name || 'U').slice(0, 2).toUpperCase()}
                    </div>
                    <div className="min-w-0 flex-1">
                      <p className="text-xs font-bold text-slate-900 truncate">{g.user_name}</p>
                      {g.department && <p className="text-[10px] text-slate-500 truncate">{g.department}</p>}
                    </div>
                    <span className="text-[9px] font-bold text-slate-500 shrink-0">{g.status.replace('_', ' ')}</span>
                  </Link>
                ))}
              </div>
            ) : assigneeUser && assigneeUser.name ? (
              <div className="p-3 bg-slate-50 rounded-2xl border border-slate-100 space-y-2">
                <div className="flex items-center gap-2.5">
                  <div className="w-9 h-9 rounded-xl bg-indigo-600 text-white font-bold text-xs flex items-center justify-center shrink-0">
                    {(assigneeUser.name || 'U').slice(0, 2).toUpperCase()}
                  </div>
                  <div className="truncate">
                    <p className="text-xs font-bold text-slate-900 truncate">{assigneeUser.name}</p>
                    <p className="text-[10px] text-slate-500 truncate">{assigneeUser.designation}</p>
                  </div>
                </div>
                <div className="text-[10px] text-slate-400 pt-1 border-t border-slate-200/60 flex justify-between">
                  <span>Dept: {assigneeUser.department}</span>
                  <span>{roleLabel(assigneeUser.role)}</span>
                </div>
              </div>
            ) : (
              <div className="p-3 bg-slate-50 rounded-2xl border border-slate-100">
                <p className="text-xs font-semibold text-slate-700">Assignee ID: {task?.assigned_to_id || 'Unassigned'}</p>
              </div>
            )}

            {task.task_type !== 'PROJECT' && task.group_assignees && task.group_assignees.length > 1 && (
              <p className="text-[10px] text-slate-500">
                Group task, also assigned to{' '}
                <span className="font-bold text-slate-700">
                  {task.group_assignees
                    .filter((g) => g.task_id !== task.id)
                    .map((g) => g.user_name)
                    .join(', ')}
                </span>
              </p>
            )}
            <p className="text-[10px] text-slate-500">
              Assigned by <span className="font-bold text-slate-700">{task.created_by_name || task.created_by_id}</span>
            </p>
            {task.created_at && (
              <p className="text-[10px] text-slate-500 flex items-center gap-1">
                <Clock size={11} className="text-slate-400" />
                Created on{' '}
                <span className="font-bold text-slate-700">
                  {new Date(task.created_at).toLocaleString([], {
                    day: '2-digit',
                    month: 'short',
                    year: 'numeric',
                    hour: '2-digit',
                    minute: '2-digit',
                  })}
                </span>
              </p>
            )}

            {/* Downstream delegation: who is actually working on this */}
            {task.delegated_to && task.delegated_to.length > 0 && (
              <div className="pt-2 border-t border-slate-100 space-y-2">
                <span className="text-[10px] font-extrabold uppercase text-slate-400 tracking-wider">
                  Currently Being Worked On By
                </span>
                <div className="space-y-1.5 max-h-64 overflow-y-auto overscroll-y-contain pr-1 dashboard-scroll">
                  {task.delegated_to.map((d) => (
                    <Link
                      key={d.task_id}
                      to={`/tasks/${d.task_id}`}
                      state={{ from: location.state?.from || location.pathname + location.search }}
                      className="block p-2.5 bg-indigo-50/50 hover:bg-indigo-50 border border-indigo-100 rounded-xl transition-colors"
                      style={{ marginLeft: `${Math.max(0, d.depth - (task.depth || 0) - 1) * 10}px` }}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-bold text-slate-900 truncate">{d.user_name}</span>
                        <span className={`px-1.5 py-0.5 rounded text-[9px] font-bold border shrink-0 ${getStatusBadge(d.status)}`}>
                          {String(d.status).replace('_', ' ')}
                        </span>
                      </div>
                      <p className="text-[10px] text-slate-500 truncate">
                        {d.department ? `${d.department} • ` : ''}delegated by {d.delegated_by_name}
                      </p>
                    </Link>
                  ))}
                </div>
              </div>
            )}
          </div>

          {/* Delegate Subtask Card */}
          <div className="p-5 bg-gradient-to-br from-indigo-600 to-indigo-800 rounded-3xl text-white shadow-md shadow-indigo-600/20 space-y-3">
            <div className="flex items-center gap-2">
              <Zap size={18} className="text-amber-300" />
              <h4 className="text-xs font-bold">Hierarchy Delegation</h4>
            </div>
            <p className="text-[11px] text-indigo-100 leading-relaxed">
              Break this task down into subtasks and delegate to direct/indirect subordinates in your chain.
            </p>
            <button
              onClick={() => setIsDelegateModalOpen(true)}
              className="w-full py-2.5 bg-white hover:bg-slate-100 text-indigo-900 rounded-xl text-xs font-bold transition-all shadow-xs flex items-center justify-center gap-2"
            >
              <GitBranch size={16} />
              <span>Delegate to Subordinate</span>
            </button>
          </div>
        </div>
      </div>

      {/* Blocking Subtasks 409 Modal */}
      {blockingTasksModal.isOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 backdrop-blur-xs p-4 animate-in fade-in duration-150">
          <div className="bg-white rounded-3xl max-w-md w-full p-6 space-y-4 border border-slate-200 shadow-2xl">
            <div className="flex items-center gap-3 text-red-600">
              <div className="p-2.5 bg-red-50 rounded-2xl border border-red-100 shrink-0">
                <ShieldAlert size={24} />
              </div>
              <div>
                <h3 className="text-sm font-bold text-slate-900">Cannot Complete Parent Task</h3>
                <p className="text-xs text-slate-500 font-medium">409 Conflict: Incomplete Subtasks Exist</p>
              </div>
            </div>

            <p className="text-xs text-slate-700 leading-relaxed bg-slate-50 p-3 rounded-2xl border border-slate-100">
              {blockingTasksModal.message}
            </p>

            <div className="space-y-2">
              <span className="text-[11px] font-bold text-slate-500 uppercase tracking-wider">
                Blocking Subtasks ({blockingTasksModal.tasks.length}):
              </span>
              <div className="max-h-40 overflow-y-auto space-y-1.5">
                {blockingTasksModal.tasks.map((bt) => (
                  <Link
                    key={bt.id}
                    to={`/tasks/${bt.id}`}
                    state={{ from: location.state?.from || location.pathname + location.search }}
                    onClick={() =>
                      setBlockingTasksModal({ isOpen: false, message: '', tasks: [] })
                    }
                    className="flex items-center justify-between p-2.5 bg-slate-50 hover:bg-slate-100 border border-slate-200 rounded-xl text-xs cursor-pointer transition-colors block text-inherit group"
                  >
                    <span className="font-semibold text-slate-800 group-hover:text-indigo-600 truncate pr-2">{bt.title}</span>
                    <span className="flex items-center gap-2 shrink-0">
                      <AssigneeTag name={bt.assigned_to_name} />
                      <span className="text-[10px] font-bold font-mono px-2 py-0.5 bg-amber-50 text-amber-700 border border-amber-200 rounded-md shrink-0">
                        {bt.status}
                      </span>
                    </span>
                  </Link>
                ))}
              </div>
            </div>

            <div className="pt-2 flex justify-end">
              <button
                type="button"
                onClick={() =>
                  setBlockingTasksModal({ isOpen: false, message: '', tasks: [] })
                }
                className="px-4 py-2 bg-slate-900 hover:bg-slate-800 text-white font-bold text-xs rounded-xl shadow-2xs transition-all"
              >
                Got It
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Request Changes Modal */}
      {isRequestChangesOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 backdrop-blur-xs p-4 animate-in fade-in duration-150">
          <div className="bg-white rounded-3xl max-w-md w-full p-6 space-y-4 border border-slate-200 shadow-2xl">
            <div className="flex items-center justify-between pb-3 border-b border-slate-100">
              <div className="flex items-center gap-2 text-amber-700">
                <RotateCcw size={18} />
                <h3 className="text-sm font-bold text-slate-900">Request Changes from Assignee</h3>
              </div>
              <button
                onClick={() => setIsRequestChangesOpen(false)}
                className="text-slate-400 hover:text-slate-600 p-1"
              >
                <X size={16} />
              </button>
            </div>

            <p className="text-xs text-slate-600">
              Provide feedback or instructions. The task status will revert to <strong>IN_PROGRESS</strong> and your remarks will be posted as a task comment.
            </p>

            <form
              onSubmit={async (e) => {
                e.preventDefault();
                if (!requestChangesRemarks.trim()) return;
                try {
                  await updateTaskMutation.mutateAsync({ status: 'IN_PROGRESS' });
                  await postCommentMutation.mutateAsync({
                    content: `[Request Changes]: ${requestChangesRemarks.trim()}`,
                    files: requestChangesFiles,
                  });
                  setIsRequestChangesOpen(false);
                  setRequestChangesRemarks('');
                  setRequestChangesFiles([]);
                  showToast({
                    type: 'info',
                    title: 'Changes Requested',
                    message: 'Task returned to IN_PROGRESS with feedback comment.',
                  });
                } catch (err) {
                  // Handled by mutation onError
                }
              }}
              className="space-y-4"
            >
              <textarea
                required
                rows={4}
                value={requestChangesRemarks}
                onChange={(e) => setRequestChangesRemarks(e.target.value)}
                placeholder="Enter feedback or changes required..."
                className="w-full p-3 bg-slate-50 border border-slate-200 rounded-2xl text-xs text-slate-800 focus:outline-none focus:border-indigo-500 font-sans"
              />

              <AttachmentPicker
                files={requestChangesFiles}
                onChange={setRequestChangesFiles}
                label="Attach marked-up or reference documents (optional)"
                disabled={updateTaskMutation.isPending || postCommentMutation.isPending}
              />

              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setIsRequestChangesOpen(false)}
                  className="px-4 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold text-xs rounded-xl"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={!requestChangesRemarks.trim() || updateTaskMutation.isPending || postCommentMutation.isPending}
                  className="px-4 py-2 bg-amber-600 hover:bg-amber-700 text-white font-bold text-xs rounded-xl shadow-xs disabled:opacity-50"
                >
                  Submit Feedback & Reopen
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Cancel Task Confirm Dialog */}
      {isCancelConfirmOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 backdrop-blur-xs p-4 animate-in fade-in duration-150">
          <div className="bg-white rounded-3xl max-w-sm w-full p-6 space-y-4 border border-slate-200 shadow-2xl">
            <div className="flex items-center gap-3 text-rose-600">
              <div className="p-2.5 bg-rose-50 rounded-2xl border border-rose-100 shrink-0">
                <XCircle size={22} />
              </div>
              <div>
                <h3 className="text-sm font-bold text-slate-900">Cancel Task?</h3>
                <p className="text-xs text-slate-500">Confirm task cancellation</p>
              </div>
            </div>

            <p className="text-xs text-slate-600 leading-relaxed bg-slate-50 p-3 rounded-2xl border border-slate-100">
              Are you sure you want to cancel this task? The status will be set to <strong>CANCELLED</strong>.
            </p>

            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setIsCancelConfirmOpen(false)}
                className="px-4 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold text-xs rounded-xl"
              >
                Go Back
              </button>
              <button
                type="button"
                onClick={async () => {
                  try {
                    await updateTaskMutation.mutateAsync({ status: 'CANCELLED' });
                    setIsCancelConfirmOpen(false);
                    showToast({
                      type: 'info',
                      title: 'Task Cancelled',
                      message: 'Task status updated to CANCELLED.',
                    });
                  } catch (err) {
                    // Handled by mutation onError
                  }
                }}
                disabled={updateTaskMutation.isPending}
                className="px-4 py-2 bg-rose-600 hover:bg-rose-700 text-white font-bold text-xs rounded-xl shadow-xs"
              >
                Confirm Cancel
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Delete Task Confirm Modal */}
      {isDeleteConfirmOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 backdrop-blur-xs p-4 animate-in fade-in duration-150">
          <div className="bg-white rounded-3xl max-w-sm w-full p-6 space-y-4 border border-slate-200 shadow-2xl">
            <div className="flex items-center gap-3 text-red-600">
              <div className="p-2.5 bg-red-50 rounded-2xl border border-red-100 shrink-0">
                <Trash2 size={22} />
              </div>
              <div>
                <h3 className="text-sm font-bold text-slate-900">Delete this task?</h3>
                <p className="text-xs text-slate-500 line-clamp-1">{task.title}</p>
              </div>
            </div>
            <p className="text-xs text-slate-600 leading-relaxed bg-slate-50 p-3 rounded-2xl border border-slate-100">
              The task will be removed for everyone, together with any subtasks delegated from it.
              {task.is_recurring ? ' Its recurrence will also stop.' : ''} The assigner and assignee will be notified.
            </p>
            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setIsDeleteConfirmOpen(false)}
                disabled={deleteTaskMutation.isPending}
                className="px-4 py-2 rounded-xl text-xs font-bold bg-white border border-slate-200 text-slate-600 hover:bg-slate-50"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => deleteTaskMutation.mutate()}
                disabled={deleteTaskMutation.isPending}
                className="px-4 py-2 rounded-xl text-xs font-bold bg-red-600 text-white hover:bg-red-700 disabled:opacity-60"
              >
                {deleteTaskMutation.isPending ? 'Deleting...' : 'Yes, delete'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Submit Without Files Confirm Modal */}
      {isSubmitConfirmOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 backdrop-blur-xs p-4 animate-in fade-in duration-150">
          <div className="bg-white rounded-3xl max-w-sm w-full p-6 space-y-4 border border-slate-200 shadow-2xl">
            <div className="flex items-center gap-3 text-amber-600">
              <div className="p-2.5 bg-amber-50 rounded-2xl border border-amber-100 shrink-0">
                <AlertCircle size={22} />
              </div>
              <div>
                <h3 className="text-sm font-bold text-slate-900">Submit Without Deliverables?</h3>
                <p className="text-xs text-slate-500">No submission files attached for this round</p>
              </div>
            </div>

            <p className="text-xs text-slate-600 leading-relaxed bg-slate-50 p-3 rounded-2xl border border-slate-100">
              You haven't uploaded any <strong>Submission Deliverables</strong> for Round {(task?.submission_count || 0) + 1}. Attach your file here, or submit without one.
            </p>

            {/* Direct upload — no need to scroll down the page to the attachments section */}
            <input
              ref={submitFileInputRef}
              type="file"
              multiple
              className="hidden"
              onChange={(e) => handleUploadThenSubmit(e.target.files)}
            />
            <button
              type="button"
              onClick={() => submitFileInputRef.current?.click()}
              disabled={isUploading || updateTaskMutation.isPending}
              className="w-full py-2.5 px-3 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl text-xs font-bold flex items-center justify-center gap-2 shadow-xs disabled:opacity-60"
            >
              <Upload size={15} />
              <span>{isUploading ? `Uploading... (${uploadProgress}%)` : 'Upload File & Submit'}</span>
            </button>

            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setIsSubmitConfirmOpen(false)}
                className="px-4 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold text-xs rounded-xl"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => {
                  setIsSubmitConfirmOpen(false);
                  updateTaskMutation.mutate({ status: 'SUBMITTED' });
                }}
                disabled={updateTaskMutation.isPending || isUploading}
                className="px-4 py-2 bg-slate-700 hover:bg-slate-800 text-white font-bold text-xs rounded-xl shadow-xs disabled:opacity-60"
              >
                Submit Without File
              </button>
            </div>
          </div>
        </div>
      )}

      {/* File Preview Modal */}
      {previewAttachment && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/80 backdrop-blur-sm p-4 animate-in fade-in duration-150">
          <div className="bg-white rounded-3xl max-w-3xl w-full p-5 space-y-4 border border-slate-200 shadow-2xl overflow-hidden max-h-[90vh] flex flex-col">
            <div className="flex items-center justify-between pb-3 border-b border-slate-100">
              <div className="flex items-center gap-2 min-w-0">
                <FileText size={18} className="text-indigo-600 shrink-0" />
                <div className="min-w-0">
                  <h3 className="text-sm font-bold text-slate-900 truncate">{previewAttachment.file_name}</h3>
                  <p className="text-[10px] text-slate-400">
                    {(previewAttachment.size_bytes / 1024).toFixed(1)} KB • Uploaded by {previewAttachment.uploaded_by_name}
                  </p>
                </div>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  onClick={() => handleDownloadAttachment(previewAttachment)}
                  className="p-2 bg-indigo-50 text-indigo-600 hover:bg-indigo-100 rounded-xl text-xs font-bold flex items-center gap-1"
                >
                  <Download size={14} />
                  <span>Download</span>
                </button>
                <button
                  onClick={() => setPreviewAttachment(null)}
                  className="p-2 text-slate-400 hover:text-slate-600 rounded-xl hover:bg-slate-100"
                >
                  <X size={18} />
                </button>
              </div>
            </div>

            {/* Preview Content */}
            <div className="flex-1 overflow-auto min-h-[300px] flex items-center justify-center bg-slate-900/5 rounded-2xl p-2">
              {(previewAttachment.mime_type.startsWith('image/') || previewAttachment.mime_type.includes('pdf')) &&
              !previewUrl ? (
                <div className="text-center p-8 space-y-2">
                  {previewError ? (
                    <>
                      <AlertCircle size={32} className="text-red-400 mx-auto" />
                      <p className="text-xs font-bold text-slate-700">Could not load this file for preview.</p>
                      <p className="text-[11px] text-slate-500">It may have been removed from storage. Try downloading it instead.</p>
                    </>
                  ) : (
                    <>
                      <div className="w-8 h-8 border-3 border-indigo-600 border-t-transparent rounded-full animate-spin mx-auto" />
                      <p className="text-xs font-semibold text-slate-500">Loading preview...</p>
                    </>
                  )}
                </div>
              ) : previewAttachment.mime_type.startsWith('image/') ? (
                <img
                  src={previewUrl!}
                  alt={previewAttachment.file_name}
                  className="max-h-[60vh] object-contain rounded-xl shadow-md"
                />
              ) : previewAttachment.mime_type.includes('pdf') ? (
                <iframe
                  src={previewUrl!}
                  title={previewAttachment.file_name}
                  className="w-full h-[60vh] rounded-xl border border-slate-200"
                />
              ) : (
                <div className="text-center p-8 space-y-2">
                  <File size={40} className="text-slate-400 mx-auto" />
                  <p className="text-xs font-bold text-slate-700">Preview not available for this file type</p>
                  <button
                    onClick={() => handleDownloadAttachment(previewAttachment)}
                    className="px-4 py-2 bg-indigo-600 text-white rounded-xl text-xs font-bold shadow-xs inline-flex items-center gap-2"
                  >
                    <Download size={14} />
                    <span>Download File</span>
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Delegate Task Modal */}
      {task && (
        <DelegateTaskModal
          isOpen={isDelegateModalOpen}
          onClose={() => setIsDelegateModalOpen(false)}
          parentTask={task}
        />
      )}

      {/* Set Reminder Modal */}
      {isReminderModalOpen && task && (
        <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-3xl max-w-sm w-full border border-slate-200 shadow-2xl animate-in fade-in zoom-in-95 duration-200">
            <div className="flex items-center justify-between px-5 py-4 border-b border-slate-100">
              <div className="flex items-center gap-2.5">
                <span className="p-2 rounded-xl bg-amber-100 text-amber-600">
                  <Bell size={18} />
                </span>
                <h2 className="text-sm font-bold text-slate-900">Set Reminder</h2>
              </div>
              <button
                onClick={() => setIsReminderModalOpen(false)}
                className="text-slate-400 hover:text-slate-600 p-1.5 rounded-lg hover:bg-slate-100"
              >
                <X size={18} />
              </button>
            </div>
            <div className="p-5 space-y-4">
              <p className="text-xs text-slate-500">
                Both the assignee and the assigner will get a notification when the reminder fires.
              </p>
              {!task.due_date ? (
                <p className="text-xs text-red-600 font-medium">
                  This task has no due date, so a reminder can&apos;t be scheduled relative to it.
                </p>
              ) : (
                <div className="space-y-1.5">
                  <label className="text-xs font-bold text-slate-700">Remind me before the due date</label>
                  <select
                    value={reminderMinutesBefore}
                    onChange={(e) => setReminderMinutesBefore(Number(e.target.value))}
                    className="w-full px-3 py-2.5 bg-slate-50 border border-slate-200 rounded-xl text-xs font-semibold text-slate-800 focus:outline-none focus:border-indigo-500"
                  >
                    <option value={15}>15 minutes before</option>
                    <option value={30}>30 minutes before</option>
                    <option value={60}>1 hour before</option>
                    <option value={180}>3 hours before</option>
                    <option value={1440}>1 day before</option>
                  </select>
                </div>
              )}
            </div>
            <div className="flex items-center justify-end gap-3 px-5 py-3.5 bg-slate-50 border-t border-slate-100 rounded-b-3xl">
              <button
                type="button"
                onClick={() => setIsReminderModalOpen(false)}
                className="px-4 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-xl text-xs font-semibold"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={!task.due_date || setReminderMutation.isPending}
                onClick={() => setReminderMutation.mutate(reminderMinutesBefore)}
                className="px-4 py-2 bg-amber-600 hover:bg-amber-700 text-white rounded-xl text-xs font-bold disabled:opacity-50"
              >
                {setReminderMutation.isPending ? 'Setting...' : 'Set Reminder'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

