// Non-blocking notification toast component with concise summaries,
// hover-pause, and expandable scrollable details so long tracebacks never overflow.
import { useEffect, useState } from 'react';
import { X, AlertCircle, CheckCircle, Info, AlertTriangle, Copy, ChevronDown, ChevronUp } from 'lucide-react';
import { useNotifications } from '../hooks/useNotifications';
import { Notification, NotificationType, splitNotificationMessage } from '../utils/notifications';

const notificationStyles: Record<NotificationType, { bg: string; border: string; icon: JSX.Element; durationMs: number }> = {
  error: {
    bg: 'bg-ink-900/95',
    border: 'border-bad-500/80',
    icon: <AlertCircle className="w-4 h-4 text-bad-400 flex-shrink-0 mt-0.5" />,
    durationMs: 12000,
  },
  warning: {
    bg: 'bg-ink-900/95',
    border: 'border-warn-500/75',
    icon: <AlertTriangle className="w-4 h-4 text-warn-400 flex-shrink-0 mt-0.5" />,
    durationMs: 8000,
  },
  success: {
    bg: 'bg-ink-900/95',
    border: 'border-ok-500/70',
    icon: <CheckCircle className="w-4 h-4 text-ok-400 flex-shrink-0 mt-0.5" />,
    durationMs: 5000,
  },
  info: {
    bg: 'bg-ink-900/95',
    border: 'border-accent-500/70',
    icon: <Info className="w-4 h-4 text-accent-400 flex-shrink-0 mt-0.5" />,
    durationMs: 5000,
  },
};

export function NotificationContainer() {
  const { notifications, dismissNotification } = useNotifications();

  if (notifications.length === 0) return null;

  return (
    <div className="fixed top-4 right-4 z-[9999] flex flex-col gap-2 w-[min(420px,calc(100vw-32px))] max-h-[calc(100vh-32px)] overflow-y-auto pointer-events-none">
      {notifications.map((notification) => (
        <NotificationToast
          key={notification.id}
          notification={notification}
          onDismiss={dismissNotification}
        />
      ))}
    </div>
  );
}

function NotificationToast({ notification, onDismiss }: { notification: Notification; onDismiss: (id: string) => void }) {
  const style = notificationStyles[notification.type];
  const [copied, setCopied] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [hovered, setHovered] = useState(false);

  const { summary, details } = splitNotificationMessage(notification.message);

  // Auto-dismiss pauses while hovered or while full details are expanded.
  useEffect(() => {
    if (hovered || expanded) return;
    const timer = window.setTimeout(() => onDismiss(notification.id), style.durationMs);
    return () => window.clearTimeout(timer);
  }, [hovered, expanded, onDismiss, notification.id, style.durationMs]);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(`${notification.title}\n\n${notification.message}`);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch (err) {
      console.error('Failed to copy:', err);
    }
  };

  return (
    <div
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      className={`${style.bg} ${style.border} border rounded-lg shadow-2xl px-3.5 py-3 flex flex-col gap-2 animate-slide-in pointer-events-auto backdrop-blur-md`}
      role="alert"
    >
      <div className="flex gap-2.5 items-start">
        {style.icon}
        <div className="flex-1 min-w-0">
          <h4 className="font-semibold text-ink-100 text-[12.5px] leading-snug">{notification.title}</h4>
          <p className="text-ink-300 text-[12px] leading-snug mt-0.5 break-words">{summary}</p>
          {details && (
            <button
              type="button"
              onClick={() => setExpanded(open => !open)}
              className="mt-1.5 inline-flex items-center gap-1 text-[11px] font-medium text-accent-400 hover:text-accent-300 transition-colors"
            >
              {expanded ? <ChevronUp className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
              {expanded ? 'Hide details' : 'Show details'}
            </button>
          )}
        </div>
        <div className="flex gap-0.5 flex-shrink-0">
          {(notification.type === 'error' || notification.type === 'warning') && (
            <button
              type="button"
              onClick={handleCopy}
              className="text-ink-400 hover:text-ink-100 transition-colors p-1 rounded"
              aria-label="Copy full error message"
              title={copied ? 'Copied full error!' : 'Copy full error to clipboard'}
            >
              {copied ? <CheckCircle className="w-3.5 h-3.5 text-ok-400" /> : <Copy className="w-3.5 h-3.5" />}
            </button>
          )}
          <button
            type="button"
            onClick={() => onDismiss(notification.id)}
            className="text-ink-400 hover:text-ink-100 transition-colors p-1 rounded"
            aria-label="Dismiss notification"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {details && expanded && (
        <pre className="max-h-48 overflow-y-auto rounded bg-ink-950 border border-ink-800 p-2 font-mono text-[10.5px] leading-relaxed text-ink-400 whitespace-pre-wrap break-all select-text">
          {details}
        </pre>
      )}
    </div>
  );
}
