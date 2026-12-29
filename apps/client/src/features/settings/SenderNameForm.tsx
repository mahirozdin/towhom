// SPDX-License-Identifier: AGPL-3.0-only
// The name recipients see with a mailbox's address (P21.07), with a preview of it: in Settings and on the last step of
// onboarding (P22.36).
import { useId } from 'react';
import { useT } from '../../i18n/I18nProvider';
import { waits } from './parts';
import { MAX_SENDER_NAME, senderText } from './senderAliases';

export interface SenderNameFormProps {
  address: string;
  /** The name the server has; empty = none. */
  saved: string;
  value: string;
  onChange(name: string): void;
  busy: boolean;
  onSave(name: string): void;
}

export function SenderNameForm({ address, saved, value, onChange, busy, onSave }: SenderNameFormProps) {
  const t = useT();
  const ids = useId();
  const clean = value.trim();
  const nothing = busy || clean === saved;
  return (
    <form className="settings-senders-name field" onSubmit={(e) => {
      e.preventDefault();
      if (!nothing) onSave(clean);
    }}>
      <label htmlFor={`${ids}-name`}>{t('settings.senders.name')}</label>
      <div className="input-with-button">
        <input id={`${ids}-name`} className="input" name="sender-name" type="text" autoComplete="name" dir="auto" maxLength={MAX_SENDER_NAME}
          aria-describedby={`${ids}-preview`} value={value} onChange={(e) => onChange(e.target.value)} />
        <button type="submit" className="btn btn-secondary" data-action="sender-name" {...waits(nothing)}>{t('settings.senders.name.save')}</button>
      </div>
      <p id={`${ids}-preview`} className="field-hint" data-part="sender-preview">{t('settings.senders.name.preview', { sender: senderText({ address, ...(clean ? { name: clean } : {}) }) })}</p>
    </form>
  );
}
