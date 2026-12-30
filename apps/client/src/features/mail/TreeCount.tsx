// SPDX-License-Identifier: AGPL-3.0-only
import { useT } from '../../i18n/I18nProvider';
import type { MessageKey } from '../../i18n';

/** Above it a count is "99+"; its text for screen readers keeps the number. */
export const MOST_SHOWN = 99;

/** A number of the sidebar for the eye, and what it counts for screen readers. */
export function TreeCount({ n, kind, text = 'mail.unified.unread' }: { n: number; kind: string; text?: MessageKey | undefined }) {
  const t = useT();
  return n > 0 ? (
    <>
      <span className="tree-count" data-count={kind} aria-hidden="true">{n > MOST_SHOWN ? `${MOST_SHOWN}+` : n}</span>
      <span className="visually-hidden">{t(text, { count: n })}</span>
    </>
  ) : null;
}
