// Non-blocking notification system to replace blocking alert() calls
// Prevents main thread blocking that causes dropped frames and input unresponsiveness

export type NotificationType = 'info' | 'success' | 'warning' | 'error';

export interface Notification {
  id: string;
  type: NotificationType;
  title: string;
  message: string;
  timestamp: number;
}

const PRIVACY_TITLES: Record<NotificationType, string> = {
  error: 'Error',
  warning: 'Warning',
  success: 'Notification',
  info: 'Notification',
};

const PRIVACY_MESSAGE = 'Details hidden by privacy mode';

/**
 * Split a potentially long error/traceback string into a concise 1–2 sentence
 * headline (`summary`) and optional full raw `details` for expandable viewing.
 */
export function splitNotificationMessage(raw: string): { summary: string; details: string | null } {
  const cleaned = raw
    .replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/i, '')
    .replace(/^VapourSynth Error:\s*/i, '')
    .trim();

  if (!cleaned) return { summary: 'An unexpected error occurred.', details: null };

  const lines = cleaned.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const firstParagraph = cleaned.split(/\r?\n\s*\r?\n/)[0].trim();

  // Prefer the real Python/VapourSynth exception line when buried in a multi-line dump
  const excMatch = cleaned.match(/(?:Python exception|RuntimeError|ValueError|vapoursynth\.Error):\s*(.+)/i);
  const isLongMultiLine = lines.length > 2 || cleaned.length > 220;

  let summary = firstParagraph;
  if (
    excMatch &&
    excMatch[1] &&
    (firstParagraph.length > 220 ||
      firstParagraph.includes('\n') ||
      /^(?:Critical:\s*Failed to load|Script evaluation failed)/i.test(firstParagraph))
  ) {
    summary = excMatch[1].trim();
  } else if (summary.includes('\n')) {
    const firstLines = summary
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(line => line && !/^Traceback \(most recent call last\):/i.test(line));
    summary = firstLines.slice(0, 2).join(' — ');
  }
  // Never let the headline summary exceed ~220 chars
  if (summary.length > 220) {
    summary = summary.slice(0, 217).trimEnd() + '…';
  }

  const hasExtraDetails = (isLongMultiLine || cleaned.includes('\n')) && cleaned !== summary;
  return { summary, details: hasExtraDetails ? cleaned : null };
}

class NotificationManager {
  private listeners: Set<(notification: Notification) => void> = new Set();
  private notificationCounter = 0;
  private privacyMode = false;
  private lastKey = '';
  private lastTimestamp = 0;

  setPrivacyMode(enabled: boolean): void {
    this.privacyMode = enabled;
  }

  /**
   * Show a non-blocking notification.
   * Deduplicates identical notifications emitted within 2 seconds so rapid
   * retries do not flood the screen.
   */
  show(type: NotificationType, title: string, message: string): void {
    const now = Date.now();
    const dedupeKey = `${type}::${title}::${message}`;
    if (dedupeKey === this.lastKey && now - this.lastTimestamp < 2000) return;
    this.lastKey = dedupeKey;
    this.lastTimestamp = now;

    const notification: Notification = {
      id: `notification-${++this.notificationCounter}`,
      type,
      title: this.privacyMode ? PRIVACY_TITLES[type] : title,
      message: this.privacyMode ? PRIVACY_MESSAGE : message,
      timestamp: now,
    };

    this.listeners.forEach(listener => listener(notification));
  }

  subscribe(listener: (notification: Notification) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  error(title: string, message: string): void {
    this.show('error', title, message);
  }

  warning(title: string, message: string): void {
    this.show('warning', title, message);
  }

  success(title: string, message: string): void {
    this.show('success', title, message);
  }

  info(title: string, message: string): void {
    this.show('info', title, message);
  }
}

export const notify = new NotificationManager();
