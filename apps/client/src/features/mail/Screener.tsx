// SPDX-License-Identifier: AGPL-3.0-only
// Screener controls (P10.06, UX-10; docs/product/ux.md, ADR-0019): the switch (default off), Allow / Deny on each row of
// the Screener views, and the decision notice. The decision itself is the workspace's (backend override, then the
// store); nothing here deletes, moves or flags mail (I-07).
import { useId } from 'react';
import { useT } from '../../i18n/I18nProvider';
import type { StoredMessage } from '../../store/localStore';
import type { ScreenerChoice } from '../../store/screener';

export function ScreenerSetting({ on, onChange }: { on: boolean; onChange(on: boolean): void }) {
  const t = useT();
  const hint = useId();
  return (
    <div className="screener-setting">
      <label>
        <input type="checkbox" id="screener-enabled" checked={on} aria-describedby={hint}
          onChange={(e) => onChange(e.currentTarget.checked)} />
        <span>{t('mail.screener.setting')}</span>
      </label>
      <p className="tree-hint" id={hint}>{t('mail.screener.settingHint')}</p>
    </div>
  );
}

export interface ScreenerRowActionsProps {
  message: StoredMessage;
  /** A screened-out row offers Allow only (it is denied already). */
  denied: boolean;
  /** A decision for this row is on its way. */
  busy: boolean;
  onDecide(message: StoredMessage, choice: ScreenerChoice): void;
}

export function ScreenerRowActions({ message, denied, busy, onDecide }: ScreenerRowActionsProps) {
  const t = useT();
  const sender = message.envelope?.sender ?? '';
  // New mail waits before its sender is known (envelope not synced yet): no choice until there is a sender to decide on.
  const off = busy || sender === '';
  return (
    <span className="screener-actions" role="group" aria-label={sender}>
      <button type="button" className="btn btn-secondary" data-action="screener-allow" data-message-id={message.messageId} disabled={off}
        onClick={() => onDecide(message, 'allow')}>{t('mail.screener.allow')}</button>
      {denied ? null : (
        <button type="button" className="btn btn-quiet" data-action="screener-deny" data-message-id={message.messageId} disabled={off}
          onClick={() => onDecide(message, 'deny')}>{t('mail.screener.deny')}</button>
      )}
    </span>
  );
}

export interface ScreenerNotice {
  kind: 'allowed' | 'denied' | 'failed';
}

export function ScreenerNoticeBar({ notice, onDismiss }: { notice: ScreenerNotice; onDismiss(): void }) {
  const t = useT();
  return (
    <div className="notice list-notice" data-screener-notice={notice.kind}>
      <div><p role="status" className="mail-notice-text">{t(`mail.screener.${notice.kind}`)}</p></div>
      <button type="button" className="btn btn-quiet" data-action="dismiss-screener-notice" onClick={onDismiss}>{t('mail.screener.dismiss')}</button>
    </div>
  );
}
