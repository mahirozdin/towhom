// SPDX-License-Identifier: AGPL-3.0-only
// Important + Unified Inbox (P11.01, UX-01; docs/product/ux.md, docs/product/smart-boxes.md):
//   - Important mail from every active mailbox in one list, newest first, with the mailbox of each row;
//   - an account filter (all mailboxes or one);
//   - a review surface next to Important: mail the model is unsure about (`needs_review`) and mail it has not read yet
//     (`pending`) — pending classification is always visible, never silently hidden;
//   - an unread counter on Important and the size of the review surface;
//   - "Why important?" on every item: the model's short reason codes in plain words, never presented as certain.
// The views are read-only queries of the local store (importance.ts); nothing here changes provider state (I-07)
// and no inference runs on the client (I-02).
import { type KeyboardEvent, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { StateView } from '../../design/controls/StateView';
import { inbox, mail } from '../../design/icons/mail';
import { type Translate, useT } from '../../i18n/I18nProvider';
import type { MessageKey } from '../../i18n';
import { type InboxCounts, type InboxView, type MailboxAccount, isKnownReason } from '../../store/importance';
import type { StoredMessage } from '../../store/localStore';
import { type BodySource, type MailStoreCaller, MessagePager } from '../../store/mailbox';
import { Composer } from './Composer';
import { InboxList } from './InboxList';
import { MessageReader } from './MessageReader';
import { rowAccounts } from './rowAccount';

const NO_ADDRESSES: ReadonlyMap<string, string> = new Map();

/** Mailbox labels: the mailbox's own address (P21.12), its provider preset while that is not known; numbered when two are the same. */
export function mailboxLabels(accounts: readonly MailboxAccount[], t: Translate, addresses = NO_ADDRESSES): Map<string, string> {
  const named = accounts.map((a) => ({ id: a.accountId, name: addresses.get(a.accountId) ?? a.providerPreset }));
  const per = new Map<string, number>();
  for (const { name } of named) per.set(name, (per.get(name) ?? 0) + 1);
  const seen = new Map<string, number>();
  const out = new Map<string, string>();
  for (const { id, name } of named) {
    const n = (seen.get(name) ?? 0) + 1;
    seen.set(name, n);
    out.set(id, (per.get(name) ?? 0) > 1 ? t('mail.unified.account', { preset: name, n }) : name);
  }
  return out;
}

export interface UnifiedInboxHeaderProps {
  view: InboxView;
  counts: InboxCounts;
  accounts: readonly MailboxAccount[];
  labels: ReadonlyMap<string, string>;
  accountFilter: string | null;
  onView(view: InboxView): void;
  onFilter(accountId: string | null): void;
  /** Without it there is no compose button (no mailbox to send from). */
  onCompose?(): void;
}

export function UnifiedInboxHeader({ view, counts, accounts, labels, accountFilter, onView, onFilter, onCompose }: UnifiedInboxHeaderProps) {
  const t = useT();
  return (
    <nav className="page-actions unified-toolbar">
      <div className="page-actions" role="group" aria-label={t('mail.unified.viewsLabel')}>
        <button type="button" className="btn btn-secondary" data-view="important" aria-pressed={view === 'important'} onClick={() => onView('important')}>
          {t('mail.unified.important')}
          {counts.importantUnread > 0 ? (
            <span className="badge inbox-count" data-count="important-unread" aria-label={t('mail.unified.unread', { count: counts.importantUnread })}>
              {counts.importantUnread}
            </span>
          ) : null}
        </button>
        <button type="button" className="btn btn-secondary" data-view="review" aria-pressed={view === 'review'} onClick={() => onView('review')}>
          {t('mail.unified.review')}
          {counts.review > 0 ? (
            <span className="badge inbox-count" data-count="review" aria-label={t('mail.unified.reviewCount', { count: counts.review })}>
              {counts.review}
            </span>
          ) : null}
        </button>
      </div>
      <label className="field">
        <span>{t('mail.unified.accountFilter')}</span>
        <select className="input" id="unified-account-filter" value={accountFilter ?? ''} onChange={(e) => onFilter(e.currentTarget.value === '' ? null : e.currentTarget.value)}>
          <option value="">{t('mail.unified.allAccounts')}</option>
          {accounts.map((a) => <option key={a.accountId} value={a.accountId}>{labels.get(a.accountId) ?? a.providerPreset}</option>)}
        </select>
      </label>
      {onCompose ? <button type="button" className="btn btn-primary" onClick={onCompose}>{t('mail.compose.new')}</button> : null}
    </nav>
  );
}

export interface WhyImportantProps {
  message: StoredMessage;
  view: InboxView;
  onClose(): void;
}

/** The explanation of one row: reason codes in plain words, or why the message waits for review. */
export function WhyImportant({ message, view, onClose }: WhyImportantProps) {
  const t = useT();
  const { decision, reasons } = message.importance;
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape') onClose();
  };
  // Focus moves into the explanation so the keyboard (Escape, Tab) reaches it at once.
  const close = useRef<HTMLButtonElement>(null);
  useEffect(() => close.current?.focus(), [message.messageId]);
  const title = view === 'important' ? t('mail.why.title') : t('mail.why.titleReview');
  return (
    <section className="reader-panel why-panel" role="region" aria-labelledby="why-title" data-why={message.messageId} onKeyDown={onKey}>
      <h3 id="why-title">{title}</h3>
      <p>{message.envelope?.subject || t('mail.message.noSubject')}</p>
      {decision === 'important' && reasons.length > 0 ? (
        <ul className="why-reasons">
          {reasons.map((r) => (
            <li key={r} data-reason={r}>{isKnownReason(r) ? t(`mail.why.reason.${r}` as MessageKey) : t('mail.why.reason.other')}</li>
          ))}
        </ul>
      ) : null}
      {decision === 'important' && reasons.length === 0 ? <p>{t('mail.why.noReason')}</p> : null}
      {decision === 'needs_review' ? (
        <>
          <p>{t('mail.why.needs_review')}</p>
          {reasons.length > 0 ? (
            <ul className="why-reasons">
              {reasons.map((r) => (
                <li key={r} data-reason={r}>{isKnownReason(r) ? t(`mail.why.reason.${r}` as MessageKey) : t('mail.why.reason.other')}</li>
              ))}
            </ul>
          ) : null}
        </>
      ) : null}
      {decision === 'pending' ? <p>{t('mail.why.pending')}</p> : null}
      <p className="muted">{t('mail.why.caveat')}</p>
      <button type="button" className="btn btn-secondary" ref={close} data-action="why-close" onClick={onClose}>{t('mail.why.close')}</button>
    </section>
  );
}

export interface ImportantInboxProps {
  store: MailStoreCaller;
  bodySource: BodySource;
  /** Archives one message (the mail runtime's archive); without it the reader shows no Archive button. */
  onArchive?(message: StoredMessage): Promise<void>;
  /** A new value reloads the list, the counters and the mailboxes (the store changed underneath). */
  refreshKey?: number;
}

const NO_COUNTS: InboxCounts = { importantUnread: 0, review: 0 };

export function ImportantInbox({ store, bodySource, onArchive, refreshKey }: ImportantInboxProps) {
  const t = useT();
  const [view, setView] = useState<InboxView>('important');
  const [filter, setFilter] = useState<string | null>(null);
  const [accounts, setAccounts] = useState<MailboxAccount[] | null>(null);
  const [counts, setCounts] = useState<InboxCounts>(NO_COUNTS);
  const [open, setOpen] = useState<StoredMessage | null>(null);
  const [why, setWhy] = useState<StoredMessage | null>(null);
  const [composing, setComposing] = useState(false);
  const [metaKey, setMetaKey] = useState(0);
  // A filtered mailbox that is no longer active (disabled, removed) falls back to all mailboxes.
  const active = filter !== null && accounts !== null && !accounts.some((a) => a.accountId === filter) ? null : filter;
  const pager = useMemo(
    () => new MessagePager(store, { inbox: active === null ? { view } : { view, accountId: active } }),
    [store, view, active],
  );
  const state = useSyncExternalStore(pager.subscribe, pager.snapshot);
  const loadMore = useCallback(() => void pager.loadMore(), [pager]);

  useEffect(() => {
    let live = true;
    store.call('listAccounts').then((list) => {
      if (live) setAccounts(list);
    }, () => undefined);
    return () => {
      live = false;
    };
  }, [store, refreshKey, metaKey]);

  useEffect(() => {
    let live = true;
    (active === null ? store.call('inboxCounts') : store.call('inboxCounts', active)).then((c) => {
      if (live) setCounts(c);
    }, () => undefined);
    return () => {
      live = false;
    };
  }, [store, active, refreshKey, metaKey]);

  const shownKey = useRef(refreshKey);
  useEffect(() => {
    if (shownKey.current === refreshKey) return;
    shownKey.current = refreshKey;
    void pager.refresh();
  }, [pager, refreshKey]);

  const labels = useMemo(() => mailboxLabels(accounts ?? [], t), [accounts, t]);
  const named = useMemo(() => rowAccounts(accounts ?? [], labels), [accounts, labels]);
  const account = useCallback((id: string) => named.get(id), [named]);
  const sendFrom = active ?? accounts?.[0]?.accountId ?? null;
  const archive = onArchive && open ? () => {
    const m = open;
    setOpen(null);
    setWhy(null);
    void onArchive(m).then(() => {
      setMetaKey((n) => n + 1);
      return pager.refresh();
    });
  } : undefined;

  if (accounts !== null && accounts.length === 0) {
    return <StateView icon={mail} title={t('mail.empty.accounts')} data={{ 'data-unified': 'no-accounts' }}>{t('mail.empty.accounts.body')}</StateView>;
  }
  return (
    <div className="mail unified" data-mail="ready" data-active-view={view} data-filter={active ?? 'all'}>
      <UnifiedInboxHeader view={view} counts={counts} accounts={accounts ?? []} labels={labels} accountFilter={active}
        onView={(v) => {
          setView(v);
          setWhy(null);
        }}
        onFilter={(f) => {
          setFilter(f);
          setWhy(null);
        }}
        {...(sendFrom ? { onCompose: () => setComposing(true) } : {})} />
      <section className="mail-list" aria-label={view === 'important' ? t('mail.unified.important') : t('mail.unified.review')}>
        {why ? <WhyImportant message={why} view={view} onClose={() => setWhy(null)} /> : null}
        <InboxList state={state} selectedId={open?.messageId ?? null} onLoadMore={loadMore}
          onOpen={(m) => {
            setOpen(m);
            setComposing(false);
          }}
          {...(active === null && (accounts?.length ?? 0) > 1 ? { account } : {})}
          showImportance={view === 'review'}
          onRetry={() => void pager.refresh()}
          empty={<StateView icon={inbox} title={view === 'important' ? t('mail.unified.importantEmpty') : t('mail.unified.reviewEmpty')} className="inbox-empty" data={{ 'data-inbox': 'empty' }} />}
          rowAside={(m) => (
            <button type="button" className="btn btn-link inbox-why" data-action="why" data-message-id={m.messageId}
              aria-expanded={why?.messageId === m.messageId} onClick={() => setWhy(why?.messageId === m.messageId ? null : m)}>
              {view === 'important' ? t('mail.why.open') : t('mail.why.openReview')}
            </button>
          )} />
      </section>
      <section className="mail-detail">
        {composing && sendFrom ? (
          <Composer store={store} accountId={sendFrom} />
        ) : open ? (
          <MessageReader key={open.messageId} message={open} store={store} bodySource={bodySource} {...(archive ? { onArchive: archive } : {})} />
        ) : (
          <p>{t('mail.reader.none')}</p>
        )}
      </section>
    </div>
  );
}
