// SPDX-License-Identifier: AGPL-3.0-only
// Settings › Signature (P22.07c): one per mailbox, kept on this device where the composer reads it (`signatureSetting`).
import { useEffect, useState } from 'react';
import { MAX_SIGNATURE_CHARS, normalizeSignature, signatureSetting } from '../../composer/reply';
import { Field } from '../../design/controls/Field';
import { useT } from '../../i18n/I18nProvider';
import type { MailboxAccount } from '../../store/importance';
import type { MailStoreCaller } from '../../store/mailbox';
import { waits } from './parts';

/** What was typed and not saved yet, by account. */
export type TypedSignatures = Readonly<Record<string, string>>;

export function SignatureSettings({ store, accounts, label, typed, onTyped }: {
  store: MailStoreCaller;
  accounts: readonly MailboxAccount[];
  label(id: string): string;
  /** Kept by the host: it stays while another account or another page is looked at (P22.19). */
  typed: TypedSignatures;
  onTyped(change: (s: TypedSignatures) => TypedSignatures): void;
}) {
  const t = useT();
  const [chosen, setChosen] = useState<string | null>(null);
  const accountId = accounts.some((a) => a.accountId === chosen) ? chosen : accounts[0]?.accountId ?? null;
  /** What is stored, by account. */
  const [stored, setStored] = useState<Readonly<Record<string, string>>>({});
  const [outcome, setOutcome] = useState<'saving' | 'saved' | 'failed' | null>(null);
  useEffect(() => {
    if (accountId === null) return undefined;
    let live = true;
    store.call('getSetting', signatureSetting(accountId)).then((v) => live && setStored((s) => ({ ...s, [accountId]: normalizeSignature(v) })), () => undefined);
    return () => {
      live = false;
    };
  }, [store, accountId]);
  if (accountId === null) return <p data-section="signature">{t('settings.mailboxes.none')}</p>;
  const saved = stored[accountId];
  const text = typed[accountId] ?? saved ?? '';
  const clean = normalizeSignature(text);
  const nothing = saved === undefined || clean === saved || outcome === 'saving';
  return (
    <form className="settings-page-body settings-signature" data-section="signature" onSubmit={(e) => {
      e.preventDefault();
      if (nothing) return;
      setOutcome('saving');
      store.call('setSetting', signatureSetting(accountId), clean).then(() => {
        setStored((s) => ({ ...s, [accountId]: clean }));
        onTyped((s) => Object.fromEntries(Object.entries(s).filter(([id, v]) => id !== accountId || v !== text)));
        setOutcome('saved');
      }, () => setOutcome('failed'));
    }}>
      <Field label={t('mail.search.chip.account')} id="settings-signature-account">
        {(input) => (
          <select {...input} className="input" value={accountId} disabled={outcome === 'saving'} onChange={(e) => {
            setChosen(e.currentTarget.value);
            setOutcome(null);
          }}>
            {accounts.map((a) => <option key={a.accountId} value={a.accountId}>{label(a.accountId)}</option>)}
          </select>
        )}
      </Field>
      <Field label={t('mail.compose.signature.label')} id="settings-signature" hint={t('mail.compose.signature.hint')} error={outcome === 'failed' ? t('settings.notSaved') : null}>
        {(input) => (
          <textarea {...input} className="input" rows={5} dir="auto" maxLength={MAX_SIGNATURE_CHARS} value={text} readOnly={saved === undefined || outcome === 'saving'}
            onChange={(e) => {
              const v = e.currentTarget.value;
              onTyped((s) => ({ ...s, [accountId]: v }));
              setOutcome(null);
            }} />
        )}
      </Field>
      <div className="settings-next">
        <button type="submit" className="btn btn-primary" data-action="save-signature" {...waits(nothing)}>{t('settings.signature.save')}</button>
        <p role="status">{outcome === 'saved' ? t('settings.signature.saved') : ''}</p>
      </div>
    </form>
  );
}
