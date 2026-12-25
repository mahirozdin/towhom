// SPDX-License-Identifier: AGPL-3.0-only
// Message reader (P6.07 basics, P11.03 UX-03): opens from the local cache; when the body is not cached a skeleton shows
// at once and the body is fetched through the backend. P11.03 adds the thread view (the messages of the same thread in
// the same account, oldest first; the opened one expanded, the others collapsed until clicked), the real sender address
// and Reply-To with spoofing notices (reader/sender.ts), the message details, and the quoted history
// collapsed in its own frame (reader/quotes.ts). Mail content renders only in the sandboxed ReaderFrame (ADR-0003);
// header values, addresses and snippets are React text, never markup. P11.04 adds remote images on action (blocked by
// default; "Load images" fetches each placeholder through the backend image proxy, reader/remote.ts) and RFC 8058
// one-click unsubscribe (offered only for the full header pair, never for suspected spam/phishing, after a confirm
// step; reader/unsubscribe.ts). Links already open only on click, in the system browser (ReaderFrame). P21.12: Details lists who,
// when, the reported checks and every header field as text, and asks for the source only on a click. P11.08 lists the
// P22.02: behind another screen the reader keeps its state while its effects end: images that were loading are offered
// again, a source that was loading is asked for again, and an unsubscribe on its way still gets its answer.
// message's attachments from its metadata (Attachments.tsx): sandboxed preview and save on click, never auto-open.
import { type ReactNode, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { Dialog } from '../../design/controls/Dialog';
import { IconButton } from '../../design/controls/IconButton';
import { Menu } from '../../design/controls/Menu';
import { Notice } from '../../design/controls/Notice';
import { circleCheck } from '../../design/icons/entry';
import { ellipsis, mailX } from '../../design/icons/mail';
import { useLocale, useT } from '../../i18n/I18nProvider';
import { ReaderFrame } from '../../reader/ReaderFrame';
import { splitQuoted } from '../../reader/quotes';
import type { MailSanitizer } from '../../reader/sanitize';
import {
  RemoteContentUnavailableError, type RemoteImageSource, loadRemoteImages, remoteImageIndices, unavailableRemoteImageSource,
} from '../../reader/remote';
import { parseMailbox, senderFacts } from '../../reader/sender';
import {
  UnsubscribeUnavailableError, type UnsubscribeSource, unavailableUnsubscribeSource, unsubscribeOffer,
} from '../../reader/unsubscribe';
import type { MessageHeader } from '../../store/bodyCache';
import type { Participant, StoredMessage } from '../../store/localStore';
import {
  BodyOfflineError, BodyUnavailableError, type BodySource, type MailStoreCaller, type MessageBody, cachedBody, fetchBody,
} from '../../store/mailbox';
import type { RemoteEnvelope } from './mailSearch';
import { toolItems } from './MailActions';
import type { MessageTool, MessageTools, ReaderPanel } from './messageTools';
import { AttachmentList } from './Attachments';
import type { AttachmentServices } from './attachmentFiles';

export type ReaderState =
  | { readonly step: 'skeleton' }
  /** `simplified`: only the text of an HTML message is here, and the message itself could not be fetched (P21.08). */
  | { readonly step: 'ready'; readonly body: MessageBody; readonly simplified?: boolean }
  | { readonly step: 'error'; readonly reason: 'unavailable' | 'offline' | 'failed' };

/** Backend services behind remote content (P11.04); production: TODO P8.20, until then both report unavailable. */
export interface RemoteContentSources {
  images: RemoteImageSource;
  unsubscribe: UnsubscribeSource;
}

export const unavailableRemoteContent: RemoteContentSources = {
  images: unavailableRemoteImageSource,
  unsubscribe: unavailableUnsubscribeSource,
};

type RemoteStep =
  | { readonly step: 'blocked' }
  | { readonly step: 'loading'; readonly images: Readonly<Record<number, string>> }
  | { readonly step: 'loaded'; readonly images: Readonly<Record<number, string>>; readonly failed: number }
  | { readonly step: 'offline'; readonly images: Readonly<Record<number, string>> }
  | { readonly step: 'unavailable' };

type UnsubscribeStep = 'idle' | 'confirm' | 'sending' | 'done' | 'failed' | 'unavailable';
const UNSUBSCRIBE_TEXT = {
  sending: 'mail.reader.unsubscribeSending', done: 'mail.reader.unsubscribeDone', failed: 'mail.reader.unsubscribeFailed', unavailable: 'mail.reader.unsubscribeUnavailable',
} as const;

/** Bounds of the headers view: header values are untrusted and may be huge. */
export const MAX_SHOWN_HEADERS = 200;
export const MAX_HEADER_VALUE = 8 * 1024;

/** Header fields as shown: unfolded, control characters made visible as spaces, bounded in count and length. */
export function shownHeaders(headers: readonly MessageHeader[]): MessageHeader[] {
  return headers.slice(0, MAX_SHOWN_HEADERS).map((h) => ({
    name: h.name.replace(/[\p{Cc}]/gu, ' ').slice(0, 256),
    value: h.value.replace(/\r?\n[ \t]+/g, ' ').replace(/[\p{Cc}]/gu, ' ').slice(0, MAX_HEADER_VALUE),
  }));
}

/** What the message offers itself, in its own head: the other open messages of a conversation, and readers without a bar. */
function MessageMenu({ tools }: { tools: MessageTools }) {
  const t = useT();
  const button = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const { unsubscribe, view } = toolItems(tools, t);
  return (
    <span className="menu-layer">
      <IconButton ref={button} icon={ellipsis} data-action="more" label={t('mail.actions.more')} tooltip="end" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)} />
      <Menu open={open} onClose={() => setOpen(false)} opener={button} label={t('mail.actions.more')} placement="end"
        entries={[...unsubscribe, ...(unsubscribe.length > 0 ? ['separator' as const] : []), ...view]} />
    </span>
  );
}

function useDateText(iso: string): string {
  const locale = useLocale();
  return useMemo(() => {
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? '' : new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(d);
  }, [iso, locale]);
}

export interface MessageCardProps {
  message: StoredMessage;
  state: ReaderState;
  participants?: readonly Participant[];
  sanitizer?: MailSanitizer;
  onRetry?(): void;
  quotedOpen?: boolean;
  onToggleQuoted?(): void;
  panel?: ReaderPanel;
  onPanel?(panel: ReaderPanel): void;
  /** Parser for the quote split (tests pass a jsdom one); defaults to the window's. */
  parser?: DOMParser;
  /** Image proxy and unsubscribe services (P11.04); default: unavailable. */
  remoteContent?: RemoteContentSources;
  /** The message is in a junk/spam folder of its account (no unsubscribe is offered). */
  inJunk?: boolean;
  /** False while the account's folders are still loading: nothing is offered before junk is known. */
  riskKnown?: boolean;
  /** Attachment bytes and saving (P11.08); default: unavailable source, browser download. */
  attachmentFiles?: AttachmentServices;
  /** P21.12: the header fields of a copy kept without them are asked for. */
  headersLoading?: boolean;
  /** P21.12: Details was opened and the body has no header fields. */
  onHeadersNeeded?(): void;
  /** P21.12: the message source from the backend; omitted = unavailable. */
  readSource?: BodySource['source'];
  /** P22.04: a bar shows what the message offers; null = nothing (now). Omitted = the head of the message has the menu. */
  onTools?(tools: MessageTools | null): void;
}

type SourceStep =
  | { readonly step: 'loading' | 'offline' | 'failed' | 'unavailable' }
  | { readonly step: 'ready'; readonly text: string; readonly cut: boolean };

/** The message source: asked for on the click and kept while the card is there. */
function useSource(message: StoredMessage, given: string | undefined, read: BodySource['source']) {
  const [state, setState] = useState<{ id: string; source: SourceStep } | null>(null);
  const ctrl = useRef<AbortController | null>(null);
  const cut = useRef(false);
  const id = message.messageId;
  const source: SourceStep = given !== undefined ? { step: 'ready', text: given, cut: false }
    : state?.id === id ? state.source : { step: read ? 'loading' : 'unavailable' };
  const load = () => {
    if (!read || given !== undefined || (state?.id === id && state.source.step === 'loading')) return;
    ctrl.current?.abort();
    const c = (ctrl.current = new AbortController());
    const set = (next: SourceStep) => !c.signal.aborted && setState({ id, source: next });
    set({ step: 'loading' });
    read(message.accountId, id, c.signal).then(
      (s) => set({ step: 'ready', ...s }),
      (e: unknown) => set({ step: e instanceof BodyUnavailableError ? 'unavailable' : e instanceof BodyOfflineError ? 'offline' : 'failed' }),
    );
  };
  const latest = useRef({ loading: false, load });
  useEffect(() => {
    latest.current = { loading: state?.id === id && state.source.step === 'loading', load };
  });
  useEffect(() => {
    if (cut.current) latest.current.load();
    cut.current = false;
    return () => {
      ctrl.current?.abort();
      if (!latest.current.loading) return;
      cut.current = true;
      setState(null);
    };
  }, []);
  return { source, load };
}

const SOURCE_NOTE = {
  loading: 'mail.reader.sourceLoading', offline: 'mail.reader.sourceOffline', failed: 'mail.reader.sourceFailed', unavailable: 'mail.reader.sourceUnavailable',
} as const;

/** The source as escaped text in the sandboxed frame, or why it is not there. */
function SourceView({ source, onRetry, sanitizer }: { source: SourceStep; onRetry(): void; sanitizer?: MailSanitizer }) {
  const t = useT();
  const text = source.step === 'ready' ? source.text : null;
  const frame = useMemo(() => (text === null ? null : { kind: 'text' as const, content: text }), [text]);
  if (frame) {
    return (
      <div className="reader-source" data-source="ready">
        {source.step === 'ready' && source.cut ? <p className="reader-note" role="note">{t('mail.reader.sourceCut')}</p> : null}
        <ReaderFrame body={frame} title={t('mail.reader.sourceTitle')} {...(sanitizer ? { sanitizer } : {})} />
      </div>
    );
  }
  const step = source.step as Exclude<SourceStep['step'], 'ready'>;
  return (
    <div data-source={step}>
      <p className="reader-panel-empty" role={step === 'loading' ? 'status' : 'alert'} {...(step === 'unavailable' ? { 'data-panel-empty': 'source' } : {})}>{t(SOURCE_NOTE[step])}</p>
      {step === 'offline' || step === 'failed' ? (
        <button type="button" data-action="source-retry" onClick={onRetry}>{t('mail.reader.retry')}</button>
      ) : null}
    </div>
  );
}

/** Who, when and the reported checks, then every header field, all as text (P21.12). */
function MessageDetails({ message, participants, when, body, loading }: {
  message: StoredMessage; participants: readonly Participant[]; when: string; body: MessageBody; loading: boolean;
}) {
  const t = useT();
  const person = (raw: string) => {
    const { name, address } = parseMailbox(raw);
    return name && address ? `${name} <${address}>` : address || name;
  };
  const people = (role: Participant['role']) => participants.filter((p) => p.role === role).map((p) => person(p.address)).join(', ');
  // only what the backend vouches for (P21.14): an `Authentication-Results` among the headers may be the sender's own
  const checks = body.checks ?? '';
  const rows = ([
    ['mail.compose.from', people('from') || person(message.envelope?.sender ?? '')],
    ['mail.compose.to', people('to')],
    ['mail.compose.cc', people('cc')],
    ['mail.compose.bcc', people('bcc')],
    ['mail.reader.details.replyTo', people('reply_to')],
    ['mail.reader.details.date', when],
    ['mail.reader.details.checks', shownHeaders([{ name: '', value: checks }])[0]?.value ?? ''],
  ] as const).filter(([, value]) => value !== '');
  return (
    <>
      <dl className="reader-details" aria-label={t('mail.reader.details')}>
        {rows.map(([label, value]) => (
          <div key={label} className="reader-header">
            <dt>{t(label)}</dt>
            <dd dir="auto">{value}</dd>
          </div>
        ))}
      </dl>
      {body.headers?.length ? (
        <>
          <h3 className="reader-headers-title">{t('mail.reader.headers')}</h3>
          <dl className="reader-headers" aria-label={t('mail.reader.headers')} tabIndex={0}>
            {shownHeaders(body.headers).map((h, i) => (
              <div key={i} className="reader-header">
                <dt>{h.name}</dt>
                <dd>{h.value}</dd>
              </div>
            ))}
          </dl>
          {body.headersCut ? <p className="reader-note" role="note" data-headers-cut="true">{t('mail.reader.headersCut')}</p> : null}
        </>
      ) : loading ? <p role="status">{t('mail.reader.headersLoading')}</p>
        : <p className="reader-panel-empty" data-panel-empty="headers">{t('mail.reader.headersUnavailable')}</p>}
    </>
  );
}

/** One expanded message: who sent it, where replies go, its body, quoted history, headers and source. */
/** Remote images: blocked notice and the "Load images" action; loaded images go to the frames by placeholder index. */
function useRemoteImages(message: StoredMessage, indices: readonly number[], source: RemoteImageSource) {
  // The state belongs to one message: another message opened in the same card starts blocked again.
  const [state, setState] = useState<{ id: string; step: RemoteStep } | null>(null);
  const ctrl = useRef<AbortController | null>(null);
  useEffect(() => () => {
    ctrl.current?.abort();
    setState((s) => {
      if (s?.step.step !== 'loading') return s;
      const { images } = s.step;
      return { ...s, step: Object.keys(images).length > 0 ? { step: 'offline', images } : { step: 'blocked' } };
    });
  }, []);
  const id = message.messageId;
  const remote: RemoteStep = state?.id === id ? state.step : { step: 'blocked' };
  const load = () => {
    ctrl.current?.abort();
    const c = (ctrl.current = new AbortController());
    const set = (step: RemoteStep) => !c.signal.aborted && setState({ id, step });
    // After a lost connection only the images still missing are asked for.
    const have = 'images' in remote ? remote.images : {};
    const missing = indices.filter((i) => !(i in have));
    set({ step: 'loading', images: have });
    void loadRemoteImages(source, message.accountId, id, missing, c.signal).then(
      (r) => {
        const images = { ...have, ...r.images };
        set(r.unavailable ? { step: 'unavailable' } : r.offline ? { step: 'offline', images } : { step: 'loaded', images, failed: r.failed });
      },
      (e: unknown) => set(e instanceof RemoteContentUnavailableError ? { step: 'unavailable' } : { step: 'loaded', images: have, failed: missing.length }),
    );
  };
  return { remote, load };
}

/** Never aborted when the card goes: the request may have reached the server, so its answer counts. */
function useUnsubscribe(message: StoredMessage, source: UnsubscribeSource) {
  const [step, setStep] = useState<UnsubscribeStep>('idle');
  const ctrl = useRef<AbortController | null>(null);
  const send = () => {
    ctrl.current?.abort();
    const c = (ctrl.current = new AbortController());
    setStep('sending');
    source(message.accountId, message.messageId, c.signal).then(
      () => !c.signal.aborted && setStep('done'),
      (e: unknown) => !c.signal.aborted && setStep(e instanceof UnsubscribeUnavailableError ? 'unavailable' : 'failed'),
    );
  };
  return { step, setStep, send };
}

/** The menu may be in the bar over the reader: it gets values and one function that stays, so only a change reaches it. */
function useMessageTools(messageId: string | null, unsubscribe: boolean, panel: ReaderPanel, onTool: (tool: MessageTool) => void): MessageTools | null {
  const latest = useRef(onTool);
  useEffect(() => {
    latest.current = onTool;
  });
  const run = useCallback((tool: MessageTool) => latest.current(tool), []);
  return useMemo(() => (messageId === null ? null : { messageId, unsubscribe, panel, run }), [messageId, unsubscribe, panel, run]);
}

export function MessageCard({
  message, state, participants = [], sanitizer, onRetry, quotedOpen = false, onToggleQuoted, panel = 'none', onPanel, parser,
  remoteContent = unavailableRemoteContent, inJunk = false, riskKnown = true, attachmentFiles,
  headersLoading = false, onHeadersNeeded, readSource, onTools,
}: MessageCardProps) {
  const t = useT();
  const when = useDateText(message.receivedAt);
  const facts = senderFacts(message.envelope?.sender ?? '', participants);
  const shownName = facts.name || facts.address || t('mail.message.noSender');
  const body = state.step === 'ready' ? state.body : null;
  const split = useMemo(() => (body ? splitQuoted(body, parser ?? new DOMParser()) : null), [body, parser]);
  const indices = useMemo(() => (body ? remoteImageIndices(body, parser ?? new DOMParser()) : []), [body, parser]);
  const { remote, load } = useRemoteImages(message, indices, remoteContent.images);
  const offer = riskKnown
    ? unsubscribeOffer(body?.headers, { inJunk, reasons: message.importance.reasons, spoofedName: facts.nameLooksLikeOtherAddress })
    : { kind: 'none' as const };
  const unsub = useUnsubscribe(message, remoteContent.unsubscribe);
  const remoteBox = useRef<HTMLDivElement>(null);
  const loaded = 'images' in remote ? { remoteImages: remote.images } : {};
  const san = sanitizer ? { sanitizer, ...loaded } : loaded;
  const { source, load: loadSource } = useSource(message, body?.source, readSource);
  const goToPanel = useRef(false);
  const panelBox = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!goToPanel.current) return;
    goToPanel.current = false;
    panelBox.current?.focus();
  }, [panel]);
  const canLeave = offer.kind === 'one-click' && (unsub.step === 'idle' || unsub.step === 'confirm' || unsub.step === 'failed');
  const tools = useMessageTools(body === null ? null : message.messageId, canLeave, panel, (tool) => {
    if (tool === 'unsubscribe') {
      unsub.setStep('confirm');
      return;
    }
    goToPanel.current = panel !== tool;
    if (tool === 'headers' && panel !== tool && (!body?.headers || body.checks === undefined)) onHeadersNeeded?.();
    if (tool === 'source' && panel !== tool && source.step !== 'ready') loadSource();
    onPanel?.(panel === tool ? 'none' : tool);
  });
  useEffect(() => onTools?.(tools), [onTools, tools]);
  return (
    <section className="reader-message" data-message-id={message.messageId} data-reader={state.step}>
      <header className="reader-head">
        <p className="reader-from">
          {t('mail.reader.from', { sender: shownName })}
          {facts.name && facts.address ? <> <span className="reader-address" data-sender-address={facts.address}>{facts.address}</span></> : null}
        </p>
        {when ? <time className="reader-date" dateTime={message.receivedAt}>{when}</time> : null}
        {facts.nameLooksLikeOtherAddress ? (
          <p className="reader-warning" role="note" data-warning="name-address">{t('mail.reader.nameMismatch', { address: facts.address })}</p>
        ) : null}
        {facts.replyTo.length > 0 ? (
          <p className="reader-warning" role="note" data-warning="reply-to">{t('mail.reader.replyTo', { addresses: facts.replyTo.join(', ') })}</p>
        ) : null}
        {tools && !onTools ? <MessageMenu tools={tools} /> : null}
      </header>
      {message.envelope?.attachments?.length ? (
        <AttachmentList attachments={message.envelope.attachments} at={{ accountId: message.accountId, messageId: message.messageId }}
          {...(attachmentFiles ? { services: attachmentFiles } : {})} />
      ) : null}
      {state.step === 'skeleton' && (
        <div className="reader-skeleton" role="status" aria-label={t('mail.reader.loading')}>
          <span className="skeleton-line" />
          <span className="skeleton-line" />
          <span className="skeleton-line" />
        </div>
      )}
      {body && offer.kind === 'withheld' ? (
        <p className="reader-note" role="note" data-unsubscribe="withheld">{t('mail.reader.unsubscribeWithheld')}</p>
      ) : null}
      {body && offer.kind === 'one-click' && unsub.step === 'confirm' ? (
        <Dialog title={t('mail.reader.unsubscribeTitle', { sender: shownName })} onClose={() => unsub.setStep('idle')} actions={(
          <>
            <button type="button" className="btn btn-secondary" data-autofocus="" data-action="unsubscribe-cancel" onClick={() => unsub.setStep('idle')}>{t('mail.reader.unsubscribeCancel')}</button>
            <button type="button" className="btn btn-primary" data-action="unsubscribe-confirm" onClick={unsub.send}>{t('mail.reader.unsubscribe')}</button>
          </>
        )}>
          <p data-unsubscribe="confirm">{t('mail.reader.unsubscribeConfirm', { host: offer.host })}</p>
        </Dialog>
      ) : null}
      {body && offer.kind === 'one-click' && unsub.step !== 'idle' && unsub.step !== 'confirm' ? (
        <div className="reader-unsubscribe" data-unsubscribe={unsub.step}>
          <Notice {...(unsub.step === 'failed' || unsub.step === 'unavailable' ? { tone: 'danger' as const } : { icon: unsub.step === 'done' ? circleCheck : mailX })}
            {...(unsub.step === 'failed' ? { action: (
              <button type="button" className="btn btn-link" data-action="unsubscribe-retry" onClick={() => {
                unsub.send();
                document.getElementById('reader-subject')?.focus(); // the button leaves
              }}>{t('mail.reader.retry')}</button>
            ) } : {})}>
            {t(UNSUBSCRIBE_TEXT[unsub.step])}
          </Notice>
        </div>
      ) : null}
      {state.step === 'ready' && state.simplified ? (
        <p className="reader-note" role="note" data-simplified="true">{t('mail.reader.simplified')}</p>
      ) : null}
      {body && indices.length > 0 ? (
        <div className="reader-remote" ref={remoteBox} tabIndex={-1} data-remote={remote.step} data-remote-count={indices.length}>
          {remote.step === 'blocked' ? <p role="note">{t('mail.reader.remoteBlocked')}</p> : null}
          {remote.step === 'offline' ? <p role="alert">{t('mail.reader.remoteOffline')}</p> : null}
          {remote.step === 'blocked' || remote.step === 'offline' ? (
            <button type="button" data-action="load-remote" onClick={() => {
              // The button leaves: the focus stays with the notice that replaces it.
              remoteBox.current?.focus();
              load();
            }}>{t('mail.reader.loadRemote')}</button>
          ) : null}
          {remote.step === 'loading' ? <p role="status">{t('mail.reader.remoteLoading')}</p> : null}
          {remote.step === 'loaded' ? (
            <p role="status">{t(remote.failed > 0 ? 'mail.reader.remotePartial' : 'mail.reader.remoteLoaded')}</p>
          ) : null}
          {remote.step === 'unavailable' ? <p role="alert">{t('mail.reader.remoteUnavailable')}</p> : null}
        </div>
      ) : null}
      {body && split ? (
        <>
          {panel !== 'none' ? (
            <div className="reader-panel" ref={panelBox} tabIndex={-1} role="group" aria-label={t(panel === 'headers' ? 'mail.reader.details' : 'mail.reader.sourceTitle')} data-panel={panel}>
              {panel === 'headers' ? <MessageDetails message={message} participants={participants} when={when} body={body} loading={headersLoading} />
                : <SourceView source={source} onRetry={loadSource} {...(sanitizer ? { sanitizer } : {})} />}
            </div>
          ) : null}
          <ReaderFrame body={split.main} title={t('mail.reader.frameTitle')} {...san} />
          {split.quoted ? (
            <div className="reader-quoted" data-quoted={quotedOpen ? 'open' : 'collapsed'}>
              <button type="button" data-action="quoted" aria-expanded={quotedOpen} onClick={onToggleQuoted}>
                {t(quotedOpen ? 'mail.reader.hideQuoted' : 'mail.reader.showQuoted')}
              </button>
              {quotedOpen ? <ReaderFrame body={split.quoted} title={t('mail.reader.quotedTitle')} {...san} /> : null}
            </div>
          ) : null}
        </>
      ) : null}
      {state.step === 'error' && (
        <div role="alert">
          <p>{t(`mail.reader.${state.reason}`)}</p>
          {onRetry ? <button type="button" onClick={onRetry}>{t('mail.reader.retry')}</button> : null}
        </div>
      )}
    </section>
  );
}

function CollapsedMessage({ message, onExpand }: { message: StoredMessage; onExpand?(): void }) {
  const t = useT();
  const when = useDateText(message.receivedAt);
  const facts = senderFacts(message.envelope?.sender ?? '');
  const name = facts.name || facts.address || t('mail.message.noSender');
  const hint = useId();
  // P12.08 (WCAG 2.5.3 label in name): the accessible name is the visible sender/date/snippet, so voice control can
  // say what is seen; the action ("show the message from …") is the description.
  return (
    <>
      <button type="button" className="reader-collapsed" data-action="expand" data-message-id={message.messageId} aria-expanded={false}
        aria-describedby={hint} onClick={onExpand}>
        <span className="reader-collapsed-sender">{name}</span>
        {when ? <time dateTime={message.receivedAt}>{when}</time> : null}
        <span className="reader-collapsed-snippet">{message.envelope?.snippet ?? ''}</span>
      </button>
      <span id={hint} className="visually-hidden">{t('mail.reader.expand', { sender: name })}</span>
    </>
  );
}

export interface MessageReaderViewProps extends Omit<MessageCardProps, 'message'> {
  message: StoredMessage;
  /** P6.10: archive this message (shown only when given). */
  onArchive?(): void;
  /** P11.03: the thread's messages, oldest first (the opened message among them); one message shows no thread list. */
  thread?: readonly StoredMessage[];
  /** Other thread messages the user expanded. */
  expanded?: ReadonlySet<string>;
  onExpand?(messageId: string): void;
  /** Renders an expanded thread message other than the opened one (it loads its own body). */
  renderExpanded?(message: StoredMessage): ReactNode;
}

export function MessageReaderView({ message, onArchive, thread, expanded, onExpand, renderExpanded, ...card }: MessageReaderViewProps) {
  const t = useT();
  const subject = message.envelope?.subject || t('mail.message.noSubject');
  const opened = <MessageCard message={message} {...card} />;
  const list = thread && thread.length > 1 ? thread : null;
  return (
    <article className="reader" aria-labelledby="reader-subject" data-reader={card.state.step}>
      <h2 id="reader-subject" tabIndex={-1}>{subject}</h2>
      {onArchive ? (
        <div className="reader-actions">
          <button type="button" className="btn btn-secondary" data-action="archive" onClick={onArchive}>{t('mail.reader.archive')}</button>
        </div>
      ) : null}
      {list ? (
        <ol className="reader-thread" aria-label={t('mail.reader.thread', { count: String(list.length) })} data-thread-size={list.length}>
          {list.map((m) => (
            <li key={m.messageId} data-message-id={m.messageId}
              data-expanded={m.messageId === message.messageId || expanded?.has(m.messageId) ? 'true' : 'false'}>
              {m.messageId === message.messageId
                ? opened
                : expanded?.has(m.messageId) && renderExpanded
                  ? renderExpanded(m)
                  : <CollapsedMessage message={m} {...(onExpand ? { onExpand: () => onExpand(m.messageId) } : {})} />}
            </li>
          ))}
        </ol>
      ) : opened}
    </article>
  );
}

/**
 * Loads one message's body (cache first, else skeleton + backend fetch) and its participants. The body belongs to the
 * message's identity: a new object for the same message (flags flipped by star, read/unread) keeps the loaded body.
 * A cached body shows at once (P21.08): its `cid:` images are asked for again, and a copy that is only the text is
 * replaced by the fetched message; without a connection both stay as they are. The participants of a message this device
 * does not hold come through `readEnvelope` (P21.03), with every try.
 */
function useMessage(message: StoredMessage, store: MailStoreCaller, bodySource: BodySource, readEnvelope?: LoadedProps['readEnvelope']) {
  const [state, setState] = useState<ReaderState>({ step: 'skeleton' });
  const [participants, setParticipants] = useState<readonly Participant[]>([]);
  const [attempt, setAttempt] = useState(0);
  const [headersLoading, setHeadersLoading] = useState(false);
  const { accountId, messageId } = message;
  /** The run that shows this message, and whether its body came from the server now (nothing newer is there). */
  const run = useRef<{ signal: AbortSignal; fetched: boolean } | null>(null);
  useEffect(() => {
    const ctrl = new AbortController();
    const mine = { signal: ctrl.signal, fetched: false };
    run.current = mine;
    const fetched = async () => {
      const body = await fetchBody(store, bodySource, { accountId, messageId }, ctrl.signal);
      mine.fetched = true;
      return body;
    };
    void (async () => {
      try {
        const show = (body: MessageBody, simplified = false) => {
          if (!ctrl.signal.aborted) setState({ step: 'ready', body, ...(simplified ? { simplified } : {}) });
        };
        const cached = await cachedBody(store, messageId);
        if (ctrl.signal.aborted) return;
        if (!cached) {
          show(await fetched());
          return;
        }
        const { body, textOnly } = cached;
        show(body);
        if (textOnly) {
          await fetched().then((b) => show(b), () => show(body, textOnly === 'simplified'));
        } else if (body.parts?.length && bodySource.inline) {
          const inline = await bodySource.inline(accountId, messageId, body.parts, ctrl.signal).catch(() => ({}));
          if (Object.keys(inline).length > 0) show({ ...body, inline });
        }
      } catch (e) {
        if (!ctrl.signal.aborted) setState({ step: 'error', reason: e instanceof BodyUnavailableError ? 'unavailable' : e instanceof BodyOfflineError ? 'offline' : 'failed' });
      }
    })();
    return () => ctrl.abort();
  }, [store, bodySource, accountId, messageId, attempt]);
  const { remoteOnly } = message;
  const tries = remoteOnly ? attempt : 0;
  useEffect(() => {
    let live = true;
    const read = remoteOnly ? readEnvelope?.({ accountId, messageId }).then((e) => e?.participants ?? []) : store.call('getParticipants', messageId);
    // what the backend said stays until the store knows more
    read?.then((p) => live && p.length > 0 && setParticipants(p), () => undefined);
    return () => {
      live = false;
    };
  }, [store, readEnvelope, accountId, messageId, remoteOnly, tries]);
  const retry = () => {
    setState({ step: 'skeleton' });
    setAttempt((n) => n + 1);
  };
  // P21.12, P21.14: a copy kept before header fields (or the trusted result) were asks for them when Details opens, once per opening
  const needHeaders = () => {
    const now = run.current;
    if (!now || now.fetched || headersLoading) return;
    setHeadersLoading(true);
    fetchBody(store, bodySource, { accountId, messageId }, now.signal).then((b) => {
      now.fetched = true;
      if (now.signal.aborted || !b.headers) return;
      const headers = { headers: b.headers, ...(b.headersCut ? { headersCut: true } : {}), ...(b.checks === undefined ? {} : { checks: b.checks }) };
      setState((s) => (s.step === 'ready' ? { ...s, body: { ...s.body, ...headers } } : s));
    }).catch(() => undefined).finally(() => setHeadersLoading(false));
  };
  const details = { headersLoading, onHeadersNeeded: needHeaders, ...(bodySource.source ? { readSource: bodySource.source } : {}) };
  return { state, participants, retry, details };
}

interface LoadedProps {
  message: StoredMessage;
  store: MailStoreCaller;
  bodySource: BodySource;
  sanitizer?: MailSanitizer;
  /** Image proxy and unsubscribe services (P11.04); default: unavailable. */
  remoteContent?: RemoteContentSources;
  /** Junk/spam folder IDs of the message's account (loaded by MessageReader); null while loading. */
  junkFolders?: ReadonlySet<string> | null;
  /** Attachment bytes and saving (P11.08); default: unavailable source, browser download. */
  attachmentFiles?: AttachmentServices;
  /** P21.03: the headers of a message this device does not hold (`remoteOnly`); null = not readable now. */
  readEnvelope?(message: Pick<StoredMessage, 'accountId' | 'messageId'>): Promise<RemoteEnvelope | null>;
}

/** Junk facts of a message for its card: unknown (nothing offered) until the folders loaded, or while its folders are not here. */
const junkProps = (m: StoredMessage, junk: ReadonlySet<string> | null | undefined) =>
  junk && !m.remoteOnly ? { inJunk: m.folderIds.some((f) => junk.has(f)), riskKnown: true } : { inJunk: false, riskKnown: false };

/** An expanded thread message other than the opened one. */
function ThreadMessage({ message, store, bodySource, sanitizer, remoteContent, junkFolders, attachmentFiles }: LoadedProps) {
  const { state, participants, retry, details } = useMessage(message, store, bodySource);
  const [quotedOpen, setQuotedOpen] = useState(false);
  const [panel, setPanel] = useState<ReaderPanel>('none');
  return <MessageCard message={message} state={state} participants={participants} {...details} onRetry={retry} quotedOpen={quotedOpen}
    onToggleQuoted={() => setQuotedOpen((o) => !o)} panel={panel} onPanel={setPanel} {...(sanitizer ? { sanitizer } : {})}
    {...(remoteContent ? { remoteContent } : {})} {...junkProps(message, junkFolders)} {...(attachmentFiles ? { attachmentFiles } : {})} />;
}

export interface MessageReaderProps extends LoadedProps {
  onArchive?(): void;
  /** P22.04: the bar over the reader shows what the opened message offers; a stable function. */
  onTools?(tools: MessageTools | null): void;
}

export function MessageReader({ message, store, bodySource, sanitizer, remoteContent, attachmentFiles, readEnvelope, onArchive, onTools }: MessageReaderProps) {
  const { state, participants, retry, details } = useMessage(message, store, bodySource, readEnvelope);
  const [quotedOpen, setQuotedOpen] = useState(false);
  const [panel, setPanel] = useState<ReaderPanel>('none');
  const [thread, setThread] = useState<readonly StoredMessage[]>([message]);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [junkFolders, setJunkFolders] = useState<{ account: string; ids: ReadonlySet<string> } | null>(null);
  useEffect(() => {
    let live = true;
    store.call('listFolders', message.accountId).then(
      (rows) => live && setJunkFolders({ account: message.accountId, ids: new Set(rows.filter((f) => f.role === 'junk').map((f) => f.folderId)) }),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [store, message.accountId]);
  useEffect(() => {
    let live = true;
    store.call('listThread', message.accountId, message.threadId).then(
      (rows) => live && setThread(rows.some((r) => r.messageId === message.messageId) ? rows : [message]),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [store, message]);
  const san = sanitizer ? { sanitizer } : {};
  const rc = { ...(remoteContent ? { remoteContent } : {}), ...(attachmentFiles ? { attachmentFiles } : {}) };
  const junk = junkFolders?.account === message.accountId ? junkFolders.ids : null;
  return (
    <MessageReaderView message={message} state={state} participants={participants} {...details} onRetry={retry}
      quotedOpen={quotedOpen} onToggleQuoted={() => setQuotedOpen((o) => !o)} panel={panel} onPanel={setPanel}
      thread={thread} expanded={expanded} onExpand={(id) => setExpanded((s) => new Set(s).add(id))}
      renderExpanded={(m) => <ThreadMessage message={m} store={store} bodySource={bodySource} junkFolders={junk} {...san} {...rc} />}
      {...junkProps(message, junk)} {...san} {...rc} {...(onArchive ? { onArchive } : {})} {...(onTools ? { onTools } : {})} />
  );
}
