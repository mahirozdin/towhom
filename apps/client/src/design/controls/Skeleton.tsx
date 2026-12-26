// SPDX-License-Identifier: AGPL-3.0-only
import { useEffect, useState } from 'react';

/** A shorter wait shows nothing: lines that flash up and go are worse than none. */
const DELAY_MS = 200;

/** Grey lines where content is on its way; `label` says what is awaited. */
export function Skeleton({ label, lines = 3 }: { label: string; lines?: number }) {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setShown(true), DELAY_MS);
    return () => clearTimeout(timer);
  }, []);
  return (
    <div className="skeleton" aria-busy="true">
      <p className="visually-hidden" role="status">{shown ? label : null}</p>
      {shown ? Array.from({ length: lines }, (_, i) => <span key={i} className="skeleton-line" />) : null}
    </div>
  );
}
