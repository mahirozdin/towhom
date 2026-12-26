// SPDX-License-Identifier: AGPL-3.0-only
// Basic mail screen (P6.07): inbox list, reader and plain composer for one account, over the query/state layer.
// P6.10: the reader's Archive (a human action, committed locally first) and `refreshKey`, bumped by the mail runtime
// whenever a sync or an outbox result changed what the list shows.
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useT } from '../../i18n/I18nProvider';
import type { StoredMessage } from '../../store/localStore';
import { type BodySource, type MailStoreCaller, MessagePager } from '../../store/mailbox';
import { Composer } from './Composer';
import { InboxList } from './InboxList';
import { MessageReader } from './MessageReader';

export interface MailScreenProps {
  store: MailStoreCaller;
  accountId: string;
  folderId?: string;
  bodySource: BodySource;
  /** Archives one message (the mail runtime's archive); without it the reader shows no Archive button. */
  onArchive?(message: StoredMessage): Promise<void>;
  /** A new value reloads the list from the newest message (the store changed underneath). */
  refreshKey?: number;
}

export function MailScreen({ store, accountId, folderId, bodySource, onArchive, refreshKey }: MailScreenProps) {
  const t = useT();
  const pager = useMemo(() => new MessagePager(store, folderId === undefined ? { accountId } : { accountId, folderId }), [store, accountId, folderId]);
  const state = useSyncExternalStore(pager.subscribe, pager.snapshot);
  const [open, setOpen] = useState<StoredMessage | null>(null);
  const [composing, setComposing] = useState(false);
  const loadMore = useCallback(() => void pager.loadMore(), [pager]);
  const shownKey = useRef(refreshKey);
  useEffect(() => {
    if (shownKey.current === refreshKey) return;
    shownKey.current = refreshKey;
    void pager.refresh();
  }, [pager, refreshKey]);
  const archive = onArchive && open ? () => {
    const m = open;
    setOpen(null);
    void onArchive(m).then(() => pager.refresh());
  } : undefined;
  return (
    <div className="mail" data-mail="ready">
      <nav className="page-actions">
        <button type="button" className="btn btn-primary" onClick={() => setComposing(true)}>{t('mail.compose.new')}</button>
      </nav>
      <section className="mail-list" aria-label={t('mail.inbox.label')}>
        <InboxList state={state} selectedId={open?.messageId ?? null} onOpen={(m) => {
          setOpen(m);
          setComposing(false);
        }} onLoadMore={loadMore} />
      </section>
      <section className="mail-detail">
        {composing ? (
          <Composer store={store} accountId={accountId} />
        ) : open ? (
          <MessageReader key={open.messageId} message={open} store={store} bodySource={bodySource} {...(archive ? { onArchive: archive } : {})} />
        ) : (
          <p>{t('mail.reader.none')}</p>
        )}
      </section>
    </div>
  );
}
