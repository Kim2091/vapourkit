// Hook for displaying non-blocking notifications in the UI
import { useCallback, useEffect, useState } from 'react';
import { notify, Notification } from '../utils/notifications';

const MAX_VISIBLE = 4;

export function useNotifications() {
  const [notifications, setNotifications] = useState<Notification[]>([]);

  useEffect(() => {
    const unsubscribe = notify.subscribe((notification) => {
      setNotifications(prev => [...prev.slice(-(MAX_VISIBLE - 1)), notification]);
    });
    return unsubscribe;
  }, []);

  const dismissNotification = useCallback((id: string) => {
    setNotifications(prev => prev.filter(n => n.id !== id));
  }, []);

  return { notifications, dismissNotification };
}
