// SPDX-License-Identifier: AGPL-3.0-only
// Basic mail screen (P6.07): inbox list, reader and plain composer for one account, over the query/state layer.
import { useCallback, useMemo, useState, useSyncExternalStore } from 'react';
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
}

export function MailScreen({ store, accountId, folderId, bodySource }: MailScreenProps) {
  const t = useT();
  const pager = useMemo(() => new MessagePager(store, folderId === undefined ? { accountId } : { accountId, folderId }), [store, accountId, folderId]);
  const state = useSyncExternalStore(pager.subscribe, pager.snapshot);
  const [open, setOpen] = useState<StoredMessage | null>(null);
  const [composing, setComposing] = useState(false);
  const loadMore = useCallback(() => void pager.loadMore(), [pager]);
  return (
    <div className="mail" data-mail="ready">
      <nav className="mail-toolbar">
        <button type="button" onClick={() => setComposing(true)}>{t('mail.compose.new')}</button>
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
          <MessageReader key={open.messageId} message={open} store={store} bodySource={bodySource} />
        ) : (
          <p>{t('mail.reader.none')}</p>
        )}
      </section>
    </div>
  );
}
