// SPDX-License-Identifier: AGPL-3.0-only
// Plain composer (P6.07): To / Cc / Subject / plain-text body, saved as a sealed local draft. Send is the user's own
// action (I-08); it queues the draft as a pending send that survives being offline and restarts and is sent once
// (one send key). The rich editor, reply/forward, attachments and provider draft autosave are P12.01 (ADR-0004).
import { type FormEvent, useState } from 'react';
import { useT } from '../../i18n/I18nProvider';
import type { MessageKey } from '../../i18n';
import { type DraftProblem, type LocalDraft, parseRecipients } from '../../store/drafts';
import { type MailStoreCaller, cancelSend, draftProblem, queueSend, saveDraft } from '../../store/mailbox';

export interface ComposerFields {
  to: string;
  cc: string;
  subject: string;
  body: string;
}

export type ComposerStatus =
  | { readonly step: 'editing' }
  | { readonly step: 'saving' }
  | { readonly step: 'saved' }
  | { readonly step: 'queued' }
  | { readonly step: 'error'; readonly problem: DraftProblem | 'failed' };

export function problemMessage(p: DraftProblem | 'failed'): MessageKey {
  return `mail.compose.error.${p}`;
}

export interface ComposerViewProps {
  fields: ComposerFields;
  status: ComposerStatus;
  onChange(fields: ComposerFields): void;
  onSave(): void;
  onSend(): void;
  onCancelSend(): void;
}

export function ComposerView({ fields, status, onChange, onSave, onSend, onCancelSend }: ComposerViewProps) {
  const t = useT();
  const queued = status.step === 'queued';
  const busy = status.step === 'saving';
  const submit = (e: FormEvent) => {
    e.preventDefault();
    onSend();
  };
  const field = (k: keyof ComposerFields) => ({
    value: fields[k],
    readOnly: queued,
    onChange: (e: { currentTarget: { value: string } }) => onChange({ ...fields, [k]: e.currentTarget.value }),
  });
  return (
    <form className="composer" aria-labelledby="composer-title" data-composer={status.step} onSubmit={submit} noValidate>
      <h2 id="composer-title">{t('mail.compose.title')}</h2>
      <label htmlFor="composer-to">{t('mail.compose.to')}</label>
      <input id="composer-to" type="email" multiple autoComplete="email" {...field('to')} />
      <label htmlFor="composer-cc">{t('mail.compose.cc')}</label>
      <input id="composer-cc" type="email" multiple autoComplete="email" {...field('cc')} />
      <label htmlFor="composer-subject">{t('mail.compose.subject')}</label>
      <input id="composer-subject" type="text" {...field('subject')} />
      <label htmlFor="composer-body">{t('mail.compose.body')}</label>
      <textarea id="composer-body" rows={12} {...field('body')} />
      <div className="composer-actions">
        {queued ? (
          <button type="button" onClick={onCancelSend}>{t('mail.compose.cancelSend')}</button>
        ) : (
          <>
            <button type="button" onClick={onSave} disabled={busy}>{t('mail.compose.save')}</button>
            <button type="submit" disabled={busy}>{t('mail.compose.send')}</button>
          </>
        )}
      </div>
      <div aria-live="polite">
        {status.step === 'saved' && <p role="status">{t('mail.compose.saved')}</p>}
        {queued && <p role="status">{t('mail.compose.queued')}</p>}
        {status.step === 'error' && <p role="alert">{t(problemMessage(status.problem))}</p>}
      </div>
    </form>
  );
}

export interface ComposerProps {
  store: MailStoreCaller;
  accountId: string;
  /** Re-open an existing draft or pending send. */
  draft?: LocalDraft;
  newId?: () => string;
  onQueued?(draft: LocalDraft): void;
}

const fieldsOf = (d?: LocalDraft): ComposerFields =>
  d ? { to: d.to.join(', '), cc: d.cc.join(', '), subject: d.subject, body: d.body } : { to: '', cc: '', subject: '', body: '' };

export function Composer({ store, accountId, draft, newId = () => crypto.randomUUID(), onQueued }: ComposerProps) {
  const [draftId] = useState(() => draft?.draftId ?? newId());
  const [fields, setFields] = useState<ComposerFields>(() => fieldsOf(draft));
  const [status, setStatus] = useState<ComposerStatus>(draft?.status === 'pending_send' ? { step: 'queued' } : { step: 'editing' });
  const fail = (e: unknown) => setStatus({ step: 'error', problem: draftProblem(e) ?? 'failed' });
  const save = () => saveDraft(store, {
    draftId, accountId, to: parseRecipients(fields.to), cc: parseRecipients(fields.cc), subject: fields.subject, body: fields.body,
  });
  return (
    <ComposerView
      fields={fields}
      status={status}
      onChange={(f) => {
        setFields(f);
        setStatus({ step: 'editing' });
      }}
      onSave={() => {
        setStatus({ step: 'saving' });
        save().then(() => setStatus({ step: 'saved' }), fail);
      }}
      onSend={() => {
        setStatus({ step: 'saving' });
        save().then(() => queueSend(store, draftId)).then((d) => {
          setStatus({ step: 'queued' });
          onQueued?.(d);
        }, fail);
      }}
      onCancelSend={() => {
        cancelSend(store, draftId).then(() => setStatus({ step: 'editing' }), fail);
      }}
    />
  );
}
