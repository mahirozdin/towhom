// SPDX-License-Identifier: AGPL-3.0-only
// The AI panel beside the reader (P13.06, UX-14): its subject is the open message's thread in that one account (the
// newest 20 messages, as the server allows; never another account), labelled for the sources line from the local
// envelopes. Applying a reply draft opens the composer with the candidate as the body; recipients stay the user's.
import { useEffect, useMemo, useState } from 'react';
import { useLocale, useT } from '../../i18n/I18nProvider';
import type { StoredMessage } from '../../store/localStore';
import type { MailStoreCaller } from '../../store/mailbox';
import { AiPanel } from './AiPanel';
import { type AiSource, MAX_CONTEXT_MESSAGES } from './aiPanel';

export interface MessageAiProps {
  source: AiSource;
  store: MailStoreCaller;
  message: StoredMessage;
  /** The user applied a reply draft (body only). */
  onReplyDraft(body: string): void;
}

export function MessageAi({ source, store, message, onReplyDraft }: MessageAiProps) {
  const t = useT();
  const locale = useLocale();
  const [open, setOpen] = useState(false);
  const [thread, setThread] = useState<readonly StoredMessage[]>([message]);
  useEffect(() => {
    let live = true;
    store.call('listThread', message.accountId, message.threadId).then(
      (rows) => live && setThread(rows.some((r) => r.messageId === message.messageId) ? rows.filter((r) => r.accountId === message.accountId) : [message]),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [store, message]);
  const ids = useMemo(() => thread.map((m) => m.messageId).slice(-MAX_CONTEXT_MESSAGES), [thread]);
  const labels = useMemo(() => new Map(thread.map((m) => [m.messageId, `${m.envelope?.sender ?? ''} · ${m.envelope?.subject ?? ''}`])), [thread]);
  const subject = useMemo(() => ({ kind: 'messages' as const, accountId: message.accountId, messageIds: ids }), [message.accountId, ids]);
  return (
    <div className="reader-ai">
      <button type="button" className="btn btn-link" data-action="ai-toggle" aria-expanded={open} onClick={() => setOpen((o) => !o)}>{t('ai.open')}</button>
      {open ? (
        <AiPanel source={source} subject={subject} sourceLabels={labels} defaultLanguage={locale}
          onApply={(a) => a.kind === 'reply' && onReplyDraft(a.body)} />
      ) : null}
    </div>
  );
}
