// SPDX-License-Identifier: AGPL-3.0-only
// Rows without their text while a list is read for the first time (P22.08): as high as the rows that come, so nothing moves.
import { useEffect, useState } from 'react';
import { rowHeight } from '../../design/appearance';
import { useT } from '../../i18n/I18nProvider';

/** A shorter wait shows nothing. */
const DELAY_MS = 200;
const ROWS = 10;

export function ListSkeleton() {
  const t = useT();
  const [shown, setShown] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setShown(true), DELAY_MS);
    return () => clearTimeout(timer);
  }, []);
  return (
    <div className="inbox-loading">
      <p className="visually-hidden" role="status">{shown ? t('mail.inbox.loading') : null}</p>
      {shown ? Array.from({ length: ROWS }, (_, i) => (
        <span key={i} className="inbox-skeleton" style={{ height: rowHeight() }}><span /><span className="skeleton-line" /><span className="skeleton-line" /><span className="skeleton-line" /></span>
      )) : null}
    </div>
  );
}
