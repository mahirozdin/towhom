// SPDX-License-Identifier: AGPL-3.0-only
// How many agent requests wait for the member (P22.07, UX-16), for the way to Settings and its menu: read when the session
// starts and when the window gets the focus again after a while; the queue itself reports what it reads and what is decided. A
// list that cannot be read leaves the last number.
import { useCallback, useEffect, useRef, useState } from 'react';
import { type ApprovalsSource, waitingCount } from './approvalQueue';

/** How old the number may be when the window gets the focus. */
const STALE_MS = 5 * 60_000;

export function useWaitingApprovals(source: ApprovalsSource | undefined, now: () => number = Date.now): readonly [number | null, (count: number) => void] {
  const [waiting, setWaiting] = useState<number | null>(null);
  const readAt = useRef(0);
  useEffect(() => {
    if (!source) return undefined;
    const ctl = new AbortController();
    const read = () => {
      readAt.current = now();
      source.list(ctl.signal).then((list) => !ctl.signal.aborted && setWaiting(waitingCount(list, now())), () => undefined);
    };
    const onFocus = () => {
      if (now() - readAt.current >= STALE_MS) read();
    };
    read();
    window.addEventListener('focus', onFocus);
    return () => {
      ctl.abort();
      window.removeEventListener('focus', onFocus);
    };
  }, [source, now]);
  const report = useCallback((count: number) => {
    readAt.current = now();
    setWaiting(count);
  }, [now]);
  return [waiting, report];
}
