// SPDX-License-Identifier: AGPL-3.0-only
// Action views and the safety net (P10.07, UX-08; docs/product/smart-boxes.md "Action views", ADR-0024):
//   - Action Required / Awaiting Reply list the mail whose classification carries `action_required` / `reply_expected`
//     (uncertain `needs_review` results are shown and marked), with a date filter (any time, last 7 / 30 days);
//   - a false positive is corrected in one action ("Doesn't need action" / "No reply needed"): the backend stores a
//     `task_correction` override and the message leaves only that view, keeping its importance (synced to the user's
//     other devices through the change feed);
//   - Possibly missed lists mail scored just below the Important cut-off in the last 3 / 7 / 14 days.
// Nothing here moves, deletes or flags mail at the provider (I-07); no inference runs on the client (I-02).
import { useT } from '../../i18n/I18nProvider';
import { ACTION_VIEWS, ACTION_WINDOWS, type ActionView, POSSIBLY_MISSED_WINDOWS } from '../../store/importance';
import type { StoredMessage } from '../../store/localStore';

/** The list's date filter: `null` = any time (the action views only). */
export function ActionWindowFilter({ view, days, onChange }: { view: ActionView | 'possibly_missed'; days: number | null; onChange(days: number | null): void }) {
  const t = useT();
  const options: readonly (number | null)[] = view === 'possibly_missed' ? POSSIBLY_MISSED_WINDOWS : [null, ...ACTION_WINDOWS];
  return (
    <label className="action-window">
      <span className="visually-hidden">{t('mail.action.window')}</span>
      <select id="action-window" className="input" value={days === null ? '' : String(days)}
        onChange={(e) => onChange(e.currentTarget.value === '' ? null : Number(e.currentTarget.value))}>
        {options.map((d) => (
          <option key={d ?? 'any'} value={d === null ? '' : String(d)}>
            {d === null ? t('mail.action.anyTime') : t('mail.action.lastDays', { count: d })}
          </option>
        ))}
      </select>
    </label>
  );
}

export interface TaskCorrectionButtonProps {
  view: ActionView;
  message: StoredMessage;
  busy: boolean;
  onCorrect(message: StoredMessage, view: ActionView): void;
}

/** The one-action correction of a row (UX-08). */
export function TaskCorrectionButton({ view, message, busy, onCorrect }: TaskCorrectionButtonProps) {
  const t = useT();
  return (
    <button type="button" className="btn btn-link inbox-why" data-action="task-correction" data-task={ACTION_VIEWS[view]}
      data-message-id={message.messageId} disabled={busy} onClick={() => onCorrect(message, view)}>
      {view === 'action_required' ? t('mail.action.notNeeded') : t('mail.action.noReply')}
    </button>
  );
}

export interface TaskCorrectionNotice {
  kind: 'corrected' | 'failed';
  view: ActionView;
}

export function TaskCorrectionNoticeBar({ notice, onDismiss }: { notice: TaskCorrectionNotice; onDismiss(): void }) {
  const t = useT();
  const text = notice.kind === 'failed' ? t('mail.action.failed')
    : notice.view === 'action_required' ? t('mail.action.correctedAction') : t('mail.action.correctedReply');
  return (
    <div className="notice list-notice" data-task-notice={notice.kind}>
      <div><p role="status" className="mail-notice-text">{text}</p></div>
      <button type="button" className="btn btn-quiet" data-action="dismiss-task-notice" onClick={onDismiss}>{t('mail.screener.dismiss')}</button>
    </div>
  );
}
