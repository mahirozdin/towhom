// SPDX-License-Identifier: AGPL-3.0-only
// Attachment explorer (P11.08, UX-11): every attachment of the mail on this device, newest first, searchable by
// file-name words (keyed-hash index, search folding) and narrowed by kind and mailbox. Metadata only: the list is
// read from the local store (LocalStore.listAttachments); bytes are fetched through the backend only when the user
// previews or saves one (Attachments.tsx). Nothing is copied to the server (I-06) and nothing changes at the provider.
import { type FormEvent, useEffect, useMemo, useState } from 'react';
import { useLocale, useT } from '../../i18n/I18nProvider';
import { ATTACHMENT_KINDS, type AttachmentEntry, type AttachmentKind, type AttachmentQuery } from '../../store/attachments';
import type { MailboxAccount } from '../../store/importance';
import type { MailStoreCaller } from '../../store/mailbox';
import { parseMailbox } from '../../reader/sender';
import { AttachmentItem } from './Attachments';
import type { AttachmentServices } from './attachmentFiles';

export interface AttachmentExplorerProps {
  store: MailStoreCaller;
  services?: AttachmentServices;
  /** Mailboxes for the mailbox filter (shown when more than one) and their labels. */
  accounts?: readonly MailboxAccount[];
  labels?: ReadonlyMap<string, string>;
  /** Fixed query parts (a contact's files): merged into every search. */
  scope?: Pick<AttachmentQuery, 'contactId'>;
  /** Hide the search form (a contact's files). */
  compact?: boolean;
  /** A new value reloads the list (the store changed underneath). */
  refreshKey?: number;
  onOpenMessage?(entry: AttachmentEntry): void;
}

type ListState =
  | { readonly step: 'loading' }
  | { readonly step: 'ready'; readonly items: readonly AttachmentEntry[]; readonly truncated: boolean }
  | { readonly step: 'failed' };

export function useDay(): (iso: string) => string {
  const locale = useLocale();
  return (iso) => {
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? '' : new Intl.DateTimeFormat(locale, { dateStyle: 'medium' }).format(d);
  };
}

export function AttachmentExplorer({
  store, services, accounts = [], labels = new Map(), scope, compact = false, refreshKey, onOpenMessage,
}: AttachmentExplorerProps) {
  const t = useT();
  const day = useDay();
  const [text, setText] = useState('');
  const [kind, setKind] = useState<AttachmentKind | ''>('');
  const [accountId, setAccountId] = useState('');
  const [query, setQuery] = useState<AttachmentQuery>({});
  const contactId = scope?.contactId;
  // The result belongs to one request: a newer request shows "loading" until its own answer arrives.
  const [loaded, setLoaded] = useState<{ req: unknown; state: ListState } | null>(null);
  const req = useMemo(() => ({ store, query, contactId, refreshKey }), [store, query, contactId, refreshKey]);
  useEffect(() => {
    let live = true;
    store.call('listAttachments', contactId === undefined ? query : { ...query, contactId }).then(
      (r) => live && setLoaded({ req, state: { step: 'ready', items: r.items, truncated: r.truncated } }),
      () => live && setLoaded({ req, state: { step: 'failed' } }),
    );
    return () => {
      live = false;
    };
  }, [req, store, query, contactId]);
  const state: ListState = loaded?.req === req ? loaded.state : { step: 'loading' };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const q: AttachmentQuery = {};
    if (text.trim() !== '') q.text = text.trim();
    if (kind !== '') q.kind = kind;
    if (accountId !== '') q.accountId = accountId;
    setQuery(q);
  };
  return (
    <section className="explorer attachment-explorer" aria-labelledby={compact ? undefined : 'attachment-explorer-title'}
      data-state={state.step}>
      {compact ? null : (
        <>
          <h2 id="attachment-explorer-title">{t('mail.attachments.explorer.title')}</h2>
          <p className="explorer-note">{t('mail.attachments.explorer.note')}</p>
          <form className="explorer-form" role="search" aria-label={t('mail.attachments.explorer.label')} onSubmit={submit}>
            <input type="search" className="input" name="attachment-text" aria-label={t('mail.attachments.explorer.search')}
              placeholder={t('mail.attachments.explorer.placeholder')} value={text} dir="auto" onChange={(e) => setText(e.currentTarget.value)} />
            <label className="field">
              <span>{t('mail.attachments.explorer.kind')}</span>
              <select className="input" name="attachment-kind" value={kind} onChange={(e) => setKind(e.currentTarget.value as AttachmentKind | '')}>
                <option value="">{t('mail.attachments.explorer.allKinds')}</option>
                {ATTACHMENT_KINDS.map((k) => <option key={k} value={k}>{t(`mail.attachments.kind.${k}`)}</option>)}
              </select>
            </label>
            {accounts.length > 1 ? (
              <label className="field">
                <span>{t('mail.attachments.explorer.mailbox')}</span>
                <select className="input" name="attachment-account" value={accountId} onChange={(e) => setAccountId(e.currentTarget.value)}>
                  <option value="">{t('mail.unified.allAccounts')}</option>
                  {accounts.map((a) => <option key={a.accountId} value={a.accountId}>{labels.get(a.accountId) ?? a.providerPreset}</option>)}
                </select>
              </label>
            ) : null}
            <button type="submit" className="btn btn-secondary" data-action="attachment-search">{t('mail.attachments.explorer.submit')}</button>
          </form>
        </>
      )}
      {state.step === 'failed' ? <p role="alert">{t('mail.attachments.explorer.failed')}</p> : null}
      {state.step === 'ready' && state.items.length === 0 ? (
        <p className="explorer-note explorer-empty" role="status">{t(compact ? 'mail.contacts.noFiles' : 'mail.attachments.explorer.empty')}</p>
      ) : null}
      {state.step === 'ready' && state.items.length > 0 ? (
        <ul className="attachment-list" data-count={state.items.length}>
          {state.items.map((e) => {
            const from = parseMailbox(e.sender);
            const sender = from.name || from.address || t('mail.message.noSender');
            const where = { sender, subject: e.subject || t('mail.message.noSubject'), date: day(e.receivedAt) };
            return (
              <AttachmentItem key={`${e.messageId}/${e.attachment.partId}`} meta={e.attachment} at={{ accountId: e.accountId, messageId: e.messageId }}
                {...(services ? { services } : {})} {...(onOpenMessage ? { onOpenMessage: () => onOpenMessage(e) } : {})}
                context={(
                  <span data-message-id={e.messageId} data-received-at={e.receivedAt} dir="auto">
                    {accounts.length > 1
                      ? t('mail.attachments.whereMailbox', { ...where, mailbox: labels.get(e.accountId) ?? e.accountId })
                      : t('mail.attachments.where', where)}
                  </span>
                )} />
            );
          })}
        </ul>
      ) : null}
      {state.step === 'ready' && state.truncated ? (
        <p className="explorer-note">{t('mail.attachments.explorer.truncated', { count: String(state.items.length) })}</p>
      ) : null}
    </section>
  );
}
