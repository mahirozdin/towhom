// SPDX-License-Identifier: AGPL-3.0-only
// Message reader (P6.07, UX-03 basics): opens from the local cache; when the body is not cached a skeleton shows at
// once and the body is fetched through the backend. The body renders only in the sandboxed ReaderFrame (ADR-0003).
import { useEffect, useState } from 'react';
import { useT } from '../../i18n/I18nProvider';
import { ReaderFrame } from '../../reader/ReaderFrame';
import type { MailSanitizer } from '../../reader/sanitize';
import type { StoredMessage } from '../../store/localStore';
import { BodyUnavailableError, type BodySource, type MailStoreCaller, type MessageBody, cachedBody, fetchBody } from '../../store/mailbox';

export type ReaderState =
  | { readonly step: 'skeleton' }
  | { readonly step: 'ready'; readonly body: MessageBody }
  | { readonly step: 'error'; readonly reason: 'unavailable' | 'failed' };

export interface MessageReaderViewProps {
  message: StoredMessage;
  state: ReaderState;
  sanitizer?: MailSanitizer;
  onRetry?(): void;
  /** P6.10: archive this message (shown only when given). */
  onArchive?(): void;
}

export function MessageReaderView({ message, state, sanitizer, onRetry, onArchive }: MessageReaderViewProps) {
  const t = useT();
  const subject = message.envelope?.subject || t('mail.message.noSubject');
  return (
    <article className="reader" aria-labelledby="reader-subject" data-reader={state.step}>
      <h2 id="reader-subject">{subject}</h2>
      {onArchive ? (
        <div className="reader-actions">
          <button type="button" data-action="archive" onClick={onArchive}>{t('mail.reader.archive')}</button>
        </div>
      ) : null}
      <p className="reader-from">{t('mail.reader.from', { sender: message.envelope?.sender || t('mail.message.noSender') })}</p>
      {state.step === 'skeleton' && (
        <div className="reader-skeleton" role="status" aria-label={t('mail.reader.loading')}>
          <span className="skeleton-line" />
          <span className="skeleton-line" />
          <span className="skeleton-line" />
        </div>
      )}
      {state.step === 'ready' && <ReaderFrame body={state.body} title={t('mail.reader.frameTitle')} {...(sanitizer ? { sanitizer } : {})} />}
      {state.step === 'error' && (
        <div role="alert">
          <p>{t(state.reason === 'unavailable' ? 'mail.reader.unavailable' : 'mail.reader.failed')}</p>
          {onRetry ? <button type="button" onClick={onRetry}>{t('mail.reader.retry')}</button> : null}
        </div>
      )}
    </article>
  );
}

export interface MessageReaderProps {
  message: StoredMessage;
  store: MailStoreCaller;
  bodySource: BodySource;
  sanitizer?: MailSanitizer;
  onArchive?(): void;
}

export function MessageReader({ message, store, bodySource, sanitizer, onArchive }: MessageReaderProps) {
  const [state, setState] = useState<ReaderState>({ step: 'skeleton' });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const ctrl = new AbortController();
    void (async () => {
      try {
        const body = (await cachedBody(store, message.messageId)) ?? (await fetchBody(store, bodySource, message, ctrl.signal));
        if (!ctrl.signal.aborted) setState({ step: 'ready', body });
      } catch (e) {
        if (!ctrl.signal.aborted) setState({ step: 'error', reason: e instanceof BodyUnavailableError ? 'unavailable' : 'failed' });
      }
    })();
    return () => ctrl.abort();
  }, [store, bodySource, message, attempt]);
  return <MessageReaderView message={message} state={state} onRetry={() => {
    setState({ step: 'skeleton' });
    setAttempt((n) => n + 1);
  }} {...(sanitizer ? { sanitizer } : {})} {...(onArchive ? { onArchive } : {})} />;
}
