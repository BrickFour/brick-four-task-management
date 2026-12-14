import { tasksStore, NotificationItem } from '../db/tasksStore';
import { getIO } from '../sockets';
import { sendPushToUser } from './push';

/**
 * Stores an in-app notification, emits it to the user's socket room and rings their
 * subscribed devices. Same behaviour as notifyUser() in server.ts, usable from modules/jobs.
 */
export function notifyUser(userId: string, title: string, message: string, type: string, taskId?: string) {
  const notif: NotificationItem = {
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
  sendPushToUser(userId, title, message, { taskId, type }).catch((e) =>
    console.error('Failed to send push notification:', e)
  );
}
