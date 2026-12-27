import React, { useEffect, useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { X, Calendar, Clock, MapPin, AlignLeft, Users, Check, Tag, Link2 } from 'lucide-react';
import { apiClient } from '../api/client';
import { VoiceInputButton, appendSpoken } from './VoiceInputButton';
import { showToast } from '../store/toastStore';
import { EventType, User, Task } from '../types';
import { COLOR_SWATCHES, EVENT_CATEGORIES, getCategoryColor } from '../utils/calendarConfig';

// Events are scheduled by half-day instead of exact clock times.
type DayHalf = 'FIRST' | 'SECOND';
const DAY_HALVES: Record<DayHalf, { label: string; hint: string; start: [number, number]; end: [number, number] }> = {
  FIRST: { label: '1st Half', hint: '9:00 AM – 1:00 PM', start: [9, 0], end: [13, 0] },
  SECOND: { label: '2nd Half', hint: '1:00 PM – 6:00 PM', start: [13, 0], end: [18, 0] },
};

const toDateInput = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

// Date-only strings ("2026-12-04", what the month view hands over) are read as LOCAL dates —
// new Date("2026-12-04") would be UTC midnight and can land on the previous day.
const parseDefault = (value?: string): Date | null => {
  if (!value) return null;
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(value);
  const d = dateOnly ? new Date(`${value}T00:00:00`) : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
};

const atLocal = (dateStr: string, [h, m]: [number, number]): Date | null => {
  const [y, mo, d] = dateStr.split('-').map(Number);
  if (!y || !mo || !d) return null;
  return new Date(y, mo - 1, d, h, m, 0, 0);
};

// Start/end dates + halves to pre-fill from wherever the calendar was clicked.
function defaultsFrom(defaultStart?: string, defaultEnd?: string) {
  const start = parseDefault(defaultStart) || new Date();
  const isMidnight = (d: Date) => d.getHours() === 0 && d.getMinutes() === 0;
  const startHalf: DayHalf = !isMidnight(start) && start.getHours() >= 13 ? 'SECOND' : 'FIRST';

  let end = parseDefault(defaultEnd);
  // A day selection ends at midnight of the day AFTER the last selected day (exclusive end)
  if (end && end > start && isMidnight(end)) end = new Date(end.getTime() - 1);
  if (!end || end < start) end = start;

  const sameDay = toDateInput(start) === toDateInput(end);
  const endHalf: DayHalf = sameDay ? startHalf : 'SECOND';
  return { startDate: toDateInput(start), startHalf, endDate: toDateInput(end), endHalf };
}

function HalfPicker({ value, onChange }: { value: DayHalf; onChange: (h: DayHalf) => void }) {
  return (
    <div className="grid grid-cols-2 gap-2 mt-2">
      {(Object.keys(DAY_HALVES) as DayHalf[]).map((key) => {
        const active = value === key;
        return (
          <button
            key={key}
            type="button"
            onClick={() => onChange(key)}
            className={`px-3 py-1.5 rounded-xl border text-xs font-bold transition-colors ${
              active
                ? 'bg-indigo-600 border-indigo-600 text-white'
                : 'bg-white border-slate-300 text-slate-700 hover:border-indigo-400'
            }`}
          >
            {DAY_HALVES[key].label}
            <span className={`block text-[10px] font-medium ${active ? 'text-indigo-100' : 'text-slate-400'}`}>
              {DAY_HALVES[key].hint}
            </span>
          </button>
        );
      })}
    </div>
  );
}

interface CreateCalendarEventModalProps {
  isOpen: boolean;
  onClose: () => void;
  defaultStart?: string;
  defaultEnd?: string;
}

export const CreateCalendarEventModal: React.FC<CreateCalendarEventModalProps> = ({
  isOpen,
  onClose,
  defaultStart,
  defaultEnd,
}) => {
  const queryClient = useQueryClient();

  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [eventType, setEventType] = useState<EventType>('MEETING');
  const [isAllDay, setIsAllDay] = useState(false);

  const [startDate, setStartDate] = useState(() => defaultsFrom(defaultStart, defaultEnd).startDate);
  const [startHalf, setStartHalf] = useState<DayHalf>(() => defaultsFrom(defaultStart, defaultEnd).startHalf);
  const [endDate, setEndDate] = useState(() => defaultsFrom(defaultStart, defaultEnd).endDate);
  const [endHalf, setEndHalf] = useState<DayHalf>(() => defaultsFrom(defaultStart, defaultEnd).endHalf);

  // The modal stays mounted between openings, so re-apply the clicked date every time it opens
  useEffect(() => {
    if (!isOpen) return;
    const d = defaultsFrom(defaultStart, defaultEnd);
    setStartDate(d.startDate);
    setStartHalf(d.startHalf);
    setEndDate(d.endDate);
    setEndHalf(d.endHalf);
  }, [isOpen, defaultStart, defaultEnd]);
  const [location, setLocation] = useState('');
  const [color, setColor] = useState(() => getCategoryColor('MEETING'));
  const [selectedInviteeIds, setSelectedInviteeIds] = useState<string[]>([]);
  const [linkedTaskId, setLinkedTaskId] = useState<string>('');
  const [inviteeSearch, setInviteeSearch] = useState('');

  // Auto update color whenever eventType changes
  const handleCategoryChange = (newType: EventType) => {
    setEventType(newType);
    const autoColor = getCategoryColor(newType);
    setColor(autoColor);
  };

  // Query users for invitees
  const { data: usersData = [] } = useQuery<User[]>({
    queryKey: ['users-list'],
    queryFn: async () => {
      const res: any = await apiClient.get('/users?scope=all');
      const list = res.data?.users || res.users || res.data || res;
      return Array.isArray(list) ? list : [];
    },
    enabled: isOpen,
  });

  // Query user tasks for linked task
  const { data: tasksData = [] } = useQuery<Task[]>({
    queryKey: ['my-tasks-list'],
    queryFn: async () => {
      const res: any = await apiClient.get('/tasks');
      const list = res.data?.tasks || res.tasks || res.data || res;
      return Array.isArray(list) ? list : [];
    },
    enabled: isOpen,
  });

  const createMutation = useMutation({
    mutationFn: async (payload: any) => {
      const res: any = await apiClient.post('/calendar/events', payload);
      return res.data;
    },
    onSuccess: () => {
      showToast({ type: 'success', title: 'Event Created', message: 'Calendar event created successfully.' });
      queryClient.invalidateQueries({ queryKey: ['calendar-events'] });
      resetForm();
      onClose();
    },
    onError: (err: any) => {
      const msg = err.response?.data?.error?.message || err.message || 'Failed to create event';
      showToast({ type: 'error', title: 'Error', message: msg });
    },
  });

  const resetForm = () => {
    setTitle('');
    setDescription('');
    setEventType('MEETING');
    setIsAllDay(false);
    setLocation('');
    setColor(getCategoryColor('MEETING'));
    setSelectedInviteeIds([]);
    setLinkedTaskId('');
  };

  if (!isOpen) return null;

  const safeUsersData = Array.isArray(usersData) ? usersData : [];
  const safeTasksData = Array.isArray(tasksData) ? tasksData : [];

  const filteredUsers = safeUsersData.filter(
    (u) =>
      (u.name || '').toLowerCase().includes(inviteeSearch.toLowerCase()) ||
      (u.designation || '').toLowerCase().includes(inviteeSearch.toLowerCase())
  );

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim()) {
      showToast({ type: 'error', message: 'Event title is required' });
      return;
    }

    // All-day events cover the whole working day; otherwise use the chosen halves
    const startAt = atLocal(startDate, isAllDay ? DAY_HALVES.FIRST.start : DAY_HALVES[startHalf].start);
    const endAt = atLocal(endDate || startDate, isAllDay ? DAY_HALVES.SECOND.end : DAY_HALVES[endHalf].end);
    if (!startAt || !endAt) {
      showToast({ type: 'error', message: 'Please choose valid start and end dates' });
      return;
    }
    if (endAt <= startAt) {
      showToast({ type: 'error', message: 'End must be after the start — check the dates and halves' });
      return;
    }

    createMutation.mutate({
      title: title.trim(),
      description: description.trim() || undefined,
      event_type: eventType,
      is_all_day: isAllDay,
      start_at: startAt.toISOString(),
      end_at: endAt.toISOString(),
      location: location.trim() || undefined,
      color,
      invitee_ids: selectedInviteeIds,
      linked_task_id: linkedTaskId || undefined,
    });
  };

  const toggleInvitee = (userId: string) => {
    setSelectedInviteeIds((prev) =>
      prev.includes(userId) ? prev.filter((id) => id !== userId) : [...prev, userId]
    );
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 backdrop-blur-sm p-4 overflow-y-auto">
      <div className="bg-white rounded-2xl shadow-2xl border border-slate-200 w-full max-w-xl my-8 overflow-hidden animate-in fade-in zoom-in-95 duration-200">
        {/* Header */}
        <div className="flex items-center justify-between px-6 py-4 bg-slate-900 text-white">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-lg bg-indigo-600 flex items-center justify-center text-white">
              <Calendar size={18} />
            </div>
            <h2 className="font-semibold text-lg">Schedule New Event</h2>
          </div>
          <button
            onClick={onClose}
            className="p-1.5 text-slate-400 hover:text-white hover:bg-slate-800 rounded-lg transition-colors"
          >
            <X size={20} />
          </button>
        </div>

        {/* Form Body */}
        <form onSubmit={handleSubmit} className="p-6 space-y-5 max-h-[80vh] overflow-y-auto">
          {/* Title */}
          <div>
            <label className="block text-xs font-semibold text-slate-700 uppercase tracking-wider mb-1.5">
              Event Title <span className="text-rose-500">*</span>
            </label>
            <div className="relative">
            <input
              type="text"
              required
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="e.g. Q3 Architecture Strategy Sync"
              className="w-full pl-3.5 pr-32 py-2.5 rounded-xl border border-slate-300 focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500 text-sm font-medium text-slate-900 placeholder:text-slate-400"
            />
            <VoiceInputButton
              className="absolute right-1.5 top-1/2 -translate-y-1/2"
              onText={(spoken) => setTitle((prev) => appendSpoken(prev, spoken))}
            />
            </div>
          </div>

          {/* Event Type & All Day */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-semibold text-slate-700 uppercase tracking-wider mb-1.5">
                Event Category
              </label>
              <select
                value={eventType}
                onChange={(e) => handleCategoryChange(e.target.value as EventType)}
                className="w-full px-3.5 py-2.5 rounded-xl border border-slate-300 focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500 text-sm font-medium text-slate-800 bg-white"
              >
                <option value="MEETING">Team Meeting (Blue)</option>
                <option value="CLIENT_MEETING">Client Meeting (Green)</option>
                <option value="REMINDER">Reminder (Yellow)</option>
                <option value="HOLIDAY">Holiday / Rest (Grey)</option>
                <option value="DEADLINE">Task Deadline (Red)</option>
                <option value="OTHER">Other Event</option>
              </select>
            </div>

            <div className="flex items-center pt-6">
              <label className="flex items-center gap-2.5 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={isAllDay}
                  onChange={(e) => setIsAllDay(e.target.checked)}
                  className="w-4 h-4 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
                />
                <span className="text-sm font-medium text-slate-700">All Day Event</span>
              </label>
            </div>
          </div>

          {/* Dates & Half-day */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-semibold text-slate-700 uppercase tracking-wider mb-1.5">
                Start Date
              </label>
              <input
                type="date"
                value={startDate}
                onChange={(e) => {
                  const val = e.target.value;
                  setStartDate(val);
                  // Keep the end from falling before the start
                  if (val && (!endDate || endDate < val)) setEndDate(val);
                }}
                className="w-full px-3.5 py-2.5 rounded-xl border border-slate-300 focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500 text-sm font-medium text-slate-800"
              />
              {!isAllDay && <HalfPicker value={startHalf} onChange={setStartHalf} />}
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-700 uppercase tracking-wider mb-1.5">
                End Date
              </label>
              <input
                type="date"
                value={endDate}
                min={startDate || undefined}
                onChange={(e) => setEndDate(e.target.value)}
                className="w-full px-3.5 py-2.5 rounded-xl border border-slate-300 focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500 text-sm font-medium text-slate-800"
              />
              {!isAllDay && <HalfPicker value={endHalf} onChange={setEndHalf} />}
            </div>
          </div>

          {/* Location */}
          <div>
            <label className="block text-xs font-semibold text-slate-700 uppercase tracking-wider mb-1.5">
              Location / Video Link
            </label>
            <div className="relative">
              <MapPin size={16} className="absolute left-3.5 top-3 text-slate-400" />
              <input
                type="text"
                value={location}
                onChange={(e) => setLocation(e.target.value)}
                placeholder="e.g. Boardroom B or meet.google.com/xyz"
                className="w-full pl-10 pr-3.5 py-2.5 rounded-xl border border-slate-300 focus:outline-none focus:ring-2 focus:ring-indigo-500 text-sm font-medium text-slate-800"
              />
            </div>
          </div>

          {/* Color Selection */}
          <div>
            <label className="block text-xs font-semibold text-slate-700 uppercase tracking-wider mb-2">
              Color Marker
            </label>
            <div className="flex items-center gap-3">
              {COLOR_SWATCHES.map((swatch) => (
                <button
                  type="button"
                  key={swatch.value}
                  onClick={() => setColor(swatch.value)}
                  className={`w-7 h-7 rounded-full ${swatch.bg} transition-all flex items-center justify-center text-white ${
                    color === swatch.value ? 'ring-2 ring-offset-2 ring-indigo-600 scale-110' : 'opacity-80 hover:opacity-100'
                  }`}
                  title={swatch.label}
                >
                  {color === swatch.value && <Check size={14} />}
                </button>
              ))}
            </div>
          </div>

          {/* Invitees */}
          <div>
            <label className="block text-xs font-semibold text-slate-700 uppercase tracking-wider mb-1.5">
              Invite Attendees
            </label>
            <input
              type="text"
              placeholder="Search team members..."
              value={inviteeSearch}
              onChange={(e) => setInviteeSearch(e.target.value)}
              className="w-full px-3 py-1.5 text-xs rounded-lg border border-slate-200 mb-2 focus:outline-none focus:ring-1 focus:ring-indigo-500"
            />
            <div className="max-h-36 overflow-y-auto border border-slate-200 rounded-xl p-2 space-y-1">
              {filteredUsers.length === 0 ? (
                <p className="text-xs text-slate-400 p-2 text-center">No team members found</p>
              ) : (
                filteredUsers.map((u) => {
                  const isSelected = selectedInviteeIds.includes(u.id);
                  return (
                    <div
                      key={u.id}
                      onClick={() => toggleInvitee(u.id)}
                      className={`flex items-center justify-between p-2 rounded-lg cursor-pointer text-xs transition-colors ${
                        isSelected ? 'bg-indigo-50 border border-indigo-200' : 'hover:bg-slate-50'
                      }`}
                    >
                      <div className="flex items-center gap-2">
                        <div className="w-6 h-6 rounded-full bg-slate-700 text-white flex items-center justify-center font-medium text-[10px]">
                          {u.name.charAt(0)}
                        </div>
                        <div>
                          <p className="font-medium text-slate-900">{u.name}</p>
                          <p className="text-[10px] text-slate-500">{u.designation}</p>
                        </div>
                      </div>
                      {isSelected && <Check size={14} className="text-indigo-600" />}
                    </div>
                  );
                })
              )}
            </div>
          </div>

          {/* Linked Task */}
          <div>
            <label className="block text-xs font-semibold text-slate-700 uppercase tracking-wider mb-1.5">
              Link to Task (Optional)
            </label>
            <select
              value={linkedTaskId}
              onChange={(e) => setLinkedTaskId(e.target.value)}
              className="w-full px-3.5 py-2.5 rounded-xl border border-slate-300 focus:outline-none focus:ring-2 focus:ring-indigo-500 text-sm font-medium text-slate-800 bg-white"
            >
              <option value="">-- No linked task --</option>
              {safeTasksData.map((t) => (
                <option key={t.id} value={t.id}>
                  [{t.status}] {t.title}{t.assigned_to_name ? ` — ${t.assigned_to_name}` : ''}
                </option>
              ))}
            </select>
          </div>

          {/* Description */}
          <div>
            <label className="block text-xs font-semibold text-slate-700 uppercase tracking-wider mb-1.5">
              Description / Notes
            </label>
            <div className="relative">
              <textarea
                rows={3}
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder="Add agenda, meeting link notes, or objectives..."
                className="w-full pl-3.5 pr-32 py-2.5 rounded-xl border border-slate-300 focus:outline-none focus:ring-2 focus:ring-indigo-500 text-sm font-medium text-slate-800 placeholder:text-slate-400"
              />
              <VoiceInputButton
                className="absolute right-1.5 top-1.5"
                onText={(spoken) => setDescription((prev) => appendSpoken(prev, spoken))}
              />
            </div>
          </div>

          {/* Action Buttons */}
          <div className="flex items-center justify-end gap-3 pt-3 border-t border-slate-100">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2.5 rounded-xl text-sm font-semibold text-slate-600 hover:bg-slate-100 transition-colors"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={createMutation.isPending}
              className="px-5 py-2.5 rounded-xl text-sm font-semibold text-white bg-indigo-600 hover:bg-indigo-700 shadow-md shadow-indigo-600/20 disabled:opacity-50 transition-all flex items-center gap-2"
            >
              {createMutation.isPending ? 'Scheduling...' : 'Create Event'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
