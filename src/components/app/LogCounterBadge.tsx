import { useEffect, useState } from 'react';
import { appLogger } from '../../lib/appLogger';

interface LogCounterBadgeProps {
  className: string;
}

/**
 * Isolated subscriber for process log count so periodic logger events
 * never trigger re-renders of the root application shell or active tabs.
 */
export function LogCounterBadge({ className }: LogCounterBadgeProps) {
  const [logEventCount, setLogEventCount] = useState<number>(() => appLogger.getTimeline().length);

  useEffect(() => {
    let throttleTimer: ReturnType<typeof setTimeout> | null = null;
    const unsub = appLogger.subscribe('all', () => {
      if (throttleTimer) return;
      throttleTimer = setTimeout(() => {
        throttleTimer = null;
        setLogEventCount(appLogger.getTimeline().length);
      }, 1000);
    });
    return () => {
      unsub();
      if (throttleTimer) clearTimeout(throttleTimer);
    };
  }, []);

  return <span className={className}>{logEventCount}</span>;
}
