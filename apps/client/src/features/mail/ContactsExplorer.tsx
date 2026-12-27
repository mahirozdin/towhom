// SPDX-License-Identifier: AGPL-3.0-only
// Contacts (P11.08, UX-11): correspondent history from the metadata on this device. The list holds everyone who sent
// or received a locally known message in an active mailbox, most recent contact first, searchable by words of the name
// or address (keyed-hash index, search folding). Choosing a contact shows their messages (newest first, with the role
// they had: from them / to them / Cc / Bcc; keyset-paged) and the files they sent (the attachment explorer scoped to
// them). Read-only: nothing changes at the provider (I-07) and nothing leaves the device.
import { type FormEvent, useCallback, useEffect, useMemo, useState } from 'react';
import { useT } from '../../i18n/I18nProvider';
import type { Contact, ContactQuery } from '../../store/attachments';
import type { ContactHistoryItem, StoredMessage } from '../../store/localStore';
import type { MailStoreCaller } from '../../store/mailbox';
import { AttachmentExplorer, useDay } from './AttachmentExplorer';
import type { AttachmentServices } from './attachmentFiles';

export const HISTORY_PAGE = 50;

export interface ContactsExplorerProps {
  store: MailStoreCaller;
  services?: AttachmentServices;
  labels?: ReadonlyMap<string, string>;
  refreshKey?: number;
  onOpenMessage?(message: StoredMessage): void;
}

type ListState =
  | { readonly step: 'loading' }
  | { readonly step: 'ready'; readonly contacts: readonly Contact[]; readonly truncated: boolean }
  | { readonly step: 'failed' };

interface HistoryState {
  readonly items: readonly ContactHistoryItem[];
  readonly hasMore: boolean;
  readonly loading: boolean;
  readonly failed: boolean;
}

function ContactHistory({ contact, store, services, labels, refreshKey, onOpenMessage, onBack }: {
  contact: Contact; onBack(): void;
} & Omit<ContactsExplorerProps, 'store'> & { store: MailStoreCaller }) {
  const t = useT();
  const day = useDay();
  const req = useMemo(() => ({ store, contactId: contact.contactId, refreshKey }), [store, contact.contactId, refreshKey]);
  const [loaded, setLoaded] = useState<{ req: unknown; state: HistoryState } | null>(null);
  const fetchPage = useCallback((after: readonly ContactHistoryItem[]) => {
    const last = after[after.length - 1]?.message;
    return store.call('contactHistory', contact.contactId,
      last ? { limit: HISTORY_PAGE, before: { receivedAt: last.receivedAt, messageId: last.messageId } } : { limit: HISTORY_PAGE }).then(
      (rows): HistoryState => ({ items: [...after, ...rows], hasMore: rows.length >= HISTORY_PAGE, loading: false, failed: false }),
      (): HistoryState => ({ items: after, hasMore: true, loading: false, failed: true }),
    );
  }, [store, contact.contactId]);
  useEffect(() => {
    let live = true;
    void fetchPage([]).then((s) => live && setLoaded({ req, state: s }));
    return () => {
      live = false;
    };
  }, [req, fetchPage]);
  const state: HistoryState = loaded?.req === req ? loaded.state : { items: [], hasMore: false, loading: true, failed: false };
  const more = () => {
    setLoaded({ req, state: { ...state, loading: true } });
    void fetchPage(state.items).then((s) => setLoaded((cur) => (cur?.req === req ? { req, state: s } : cur)));
  };
  const name = contact.name || t('mail.contacts.noName');
  return (
    <section className="explorer contact-history" aria-labelledby="contact-history-title" data-contact-id={contact.contactId}>
      <button type="button" className="btn btn-link" data-action="contact-back" onClick={onBack}>{t('mail.contacts.back')}</button>
      <h3 id="contact-history-title" dir="auto">{name}</h3>
      <p className="contact-address" dir="ltr">{contact.address}</p>
      <p className="explorer-note">{t('mail.contacts.counts', { sent: String(contact.sent), received: String(contact.received) })}</p>
      <h4>{t('mail.contacts.history')}</h4>
      <ol className="contact-items contact-messages" data-count={state.items.length}>
        {state.items.map(({ message: m, roles }) => (
          <li key={m.messageId} data-message-id={m.messageId} data-roles={roles.join(' ')}>
            <button type="button" className="contact-item" data-action="contact-open-message" onClick={() => onOpenMessage?.(m)} disabled={!onOpenMessage}>
              <span className="explorer-note contact-roles">{roles.map((r) => t(`mail.contacts.role.${r}`)).join(', ')}</span>
              <span className="contact-name" dir="auto">{m.envelope?.subject || t('mail.message.noSubject')}</span>
              <time dateTime={m.receivedAt}>{day(m.receivedAt)}</time>
              {labels && labels.size > 1 ? <span className="explorer-note">{labels.get(m.accountId) ?? m.accountId}</span> : null}
            </button>
          </li>
        ))}
      </ol>
      {state.loading ? <p role="status">{t('mail.attachments.loading')}</p> : null}
      {state.failed ? <p role="alert">{t('mail.contacts.failed')}</p> : null}
      {!state.loading && state.hasMore ? (
        <button type="button" className="btn btn-secondary" data-action="contact-more" onClick={more}>{t('mail.contacts.more')}</button>
      ) : null}
      <h4>{t('mail.contacts.files')}</h4>
      <AttachmentExplorer store={store} compact scope={{ contactId: contact.contactId }} {...(services ? { services } : {})}
        {...(refreshKey === undefined ? {} : { refreshKey })} />
    </section>
  );
}

export function ContactsExplorer({ store, services, labels, refreshKey, onOpenMessage }: ContactsExplorerProps) {
  const t = useT();
  const day = useDay();
  const [text, setText] = useState('');
  const [query, setQuery] = useState<ContactQuery>({});
  const [chosen, setChosen] = useState<Contact | null>(null);
  const req = useMemo(() => ({ store, query, refreshKey }), [store, query, refreshKey]);
  const [loaded, setLoaded] = useState<{ req: unknown; state: ListState } | null>(null);
  useEffect(() => {
    let live = true;
    store.call('listContacts', query).then(
      (r) => live && setLoaded({ req, state: { step: 'ready', contacts: r.contacts, truncated: r.truncated } }),
      () => live && setLoaded({ req, state: { step: 'failed' } }),
    );
    return () => {
      live = false;
    };
  }, [req, store, query]);
  const state: ListState = loaded?.req === req ? loaded.state : { step: 'loading' };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    setChosen(null);
    setQuery(text.trim() === '' ? {} : { text: text.trim() });
  };
  const extra = { ...(services ? { services } : {}), ...(labels ? { labels } : {}), ...(refreshKey === undefined ? {} : { refreshKey }),
    ...(onOpenMessage ? { onOpenMessage } : {}) };
  return (
    <section className="explorer contacts-explorer" aria-labelledby="contacts-title" data-state={state.step}>
      <h2 id="contacts-title">{t('mail.contacts.title')}</h2>
      <p className="explorer-note">{t('mail.contacts.note')}</p>
      <form className="explorer-form" role="search" aria-label={t('mail.contacts.label')} onSubmit={submit}>
        <input type="search" className="input" name="contact-text" aria-label={t('mail.contacts.search')} placeholder={t('mail.contacts.placeholder')}
          value={text} dir="auto" onChange={(e) => setText(e.currentTarget.value)} />
        <button type="submit" className="btn btn-secondary" data-action="contact-search">{t('mail.contacts.submit')}</button>
      </form>
      {chosen ? <ContactHistory contact={chosen} store={store} onBack={() => setChosen(null)} {...extra} /> : (
        <>
          {state.step === 'failed' ? <p role="alert">{t('mail.contacts.failed')}</p> : null}
          {state.step === 'ready' && state.contacts.length === 0 ? <p className="explorer-note explorer-empty" role="status">{t('mail.contacts.empty')}</p> : null}
          {state.step === 'ready' && state.contacts.length > 0 ? (
            <ul className="contact-items contact-list" data-count={state.contacts.length}>
              {state.contacts.map((c) => (
                <li key={c.contactId} data-contact-id={c.contactId} data-address={c.address}>
                  <button type="button" className="contact-item" data-action="contact-open" onClick={() => setChosen(c)}>
                    <span className="contact-name" dir="auto">{c.name || t('mail.contacts.noName')}</span>
                    <span className="contact-address" dir="ltr">{c.address}</span>
                    <span className="explorer-note contact-summary">{t('mail.contacts.summary', { messages: t('mail.tree.entries', { count: c.messages }), last: day(c.lastAt) })}</span>
                  </button>
                </li>
              ))}
            </ul>
          ) : null}
          {state.step === 'ready' && state.truncated ? (
            <p className="explorer-note">{t('mail.contacts.truncated', { count: String(state.contacts.length) })}</p>
          ) : null}
        </>
      )}
    </section>
  );
}
