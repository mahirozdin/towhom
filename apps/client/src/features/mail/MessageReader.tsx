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
// P22.04: the head says who, to whom and in which mailbox; warnings stand under it, before the text; a long conversation keeps
// its middle behind one button; text messages have the look of the app (reader/theme.ts), HTML mail stays on white.
// message's attachments from its metadata (Attachments.tsx): sandboxed preview and save on click, never auto-open.
// P22.35: each message of a conversation that the user opened is answered from its own menu, counts as read once its text is
// there and folds again; the conversation is read again when the mail changed.
import { type ReactNode, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { AccountDot, Avatar } from '../../design/controls/Avatar';
import { Dialog } from '../../design/controls/Dialog';
import { IconButton } from '../../design/controls/IconButton';
import { Menu } from '../../design/controls/Menu';
import { Notice } from '../../design/controls/Notice';
import { circleCheck, lock } from '../../design/icons/entry';
import { Icon } from '../../design/Icon';
import { chevronUp, ellipsis, image, imageOff, mailX, shieldAlert } from '../../design/icons/mail';
import { type Translate, useLocale, useT } from '../../i18n/I18nProvider';
import { ReaderFrame } from '../../reader/ReaderFrame';
import { splitQuoted } from '../../reader/quotes';
import type { MailSanitizer } from '../../reader/sanitize';
import {
  RemoteContentUnavailableError, type RemoteImageSource, loadRemoteImages, remoteImageIndices, unavailableRemoteImageSource,
} from '../../reader/remote';
import { parseMailbox, senderFacts } from '../../reader/sender';
import { useReaderTheme } from '../../reader/theme';
import {
  UnsubscribeUnavailableError, type UnsubscribeSource, unavailableUnsubscribeSource, unsubscribeOffer,
} from '../../reader/unsubscribe';
import type { MessageHeader } from '../../store/bodyCache';
import type { Participant, StoredMessage } from '../../store/localStore';
import {
  BodyOfflineError, BodyUnavailableError, type BodySource, type MailStoreCaller, type MessageBody, bodyText, cachedBody, fetchBody,
} from '../../store/mailbox';
import type { RemoteEnvelope } from './mailSearch';
import { messageDate, useToday } from './rowDate';
import type { ReplyMode } from '../../composer/reply';
import { answerItems, toolItems } from './MailActions';
import type { MessageTool, MessageTools, ReaderPanel } from './messageTools';
import { AttachmentList } from './Attachments';
import { useReachable } from './SyncHealth';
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

const REMOTE_TEXT = {
  blocked: 'mail.reader.remoteBlocked', loading: 'mail.reader.remoteLoading', offline: 'mail.reader.remoteOffline', unavailable: 'mail.reader.remoteUnavailable',
} as const;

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
function MessageMenu({ tools, onAnswer }: { tools: MessageTools | null; onAnswer?: ((mode: ReplyMode) => void) | undefined }) {
  const t = useT();
  const button = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const { unsubscribe, view } = tools ? toolItems(tools, t) : { unsubscribe: [], view: [] };
  const groups = [onAnswer ? answerItems(onAnswer, t) : [], unsubscribe, view].filter((g) => g.length > 0);
  return (
    <span className="menu-layer">
      <IconButton ref={button} icon={ellipsis} data-action="more" label={t('mail.actions.more')} tooltip="end" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)} />
      <Menu open={open} onClose={() => setOpen(false)} opener={button} label={t('mail.actions.more')} placement="end"
        entries={groups.flatMap((g, i) => (i === 0 ? g : ['separator' as const, ...g]))} />
    </span>
  );
}

function useDateText(iso: string) {
  const locale = useLocale();
  const t = useT();
  const today = useToday();
  return messageDate(iso, today, locale, t);
}

/** The mailbox that holds the message. */
export interface ReaderAccount {
  /** Its name, and its place among the mailboxes: its colour. */
  label: string;
  index: number;
  /** Its own address once known: only this one is called "you", never one that looks like it. */
  address?: string | undefined;
}

const sameAddress = (a: string, b: string | undefined) => b !== undefined && a !== '' && a.toLowerCase() === b.toLowerCase();

/** How a sender or recipient is called: "you" for the mailbox itself, else the name, else the address. */
function calledBy(raw: string, account: ReaderAccount | undefined, you: string): string {
  const { name, address } = parseMailbox(raw);
  return sameAddress(address, account?.address) ? you : name || address;
}

/** Up to three recipients by name; of more, the first two and the number of the others. */
function recipientText(participants: readonly Participant[], account: ReaderAccount | undefined, t: Translate, locale: string): string | null {
  const you = t('mail.reader.you');
  const names = participants.filter((p) => p.role === 'to').map((p) => calledBy(p.address, account, you)).filter((n) => n !== '');
  if (names.length === 0) return null;
  const sorted = [...names.filter((n) => n === you).slice(0, 1), ...names.filter((n) => n !== you)];
  return t('mail.reader.to', { recipients: sorted.length <= 3 ? new Intl.ListFormat(locale, { type: 'conjunction' }).format(sorted)
    : t('mail.reader.others', { names: sorted.slice(0, 2).join(', '), count: sorted.length - 2 }) });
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
  /** P22.04: the mailbox of the message; omitted = neither named nor called "you". */
  account?: ReaderAccount | undefined;
  /** One more message of a conversation: the subject in the head of the reader is not its own (P22.34). */
  nested?: boolean;
  /** P22.04: a bar shows what the message offers; null = nothing (now). Omitted = the head of the message has the menu. */
  onTools?(tools: MessageTools | null): void;
  /** P22.35: the answers to this message, in the menu of its head. */
  onAnswer?: ((mode: ReplyMode) => void) | undefined;
  /** P22.35: folds this message again. */
  onCollapse?: (() => void) | undefined;
  /** P22.35: takes a clicked mail address; omitted = the system's mail program. */
  onMailto?: ((url: string) => void) | undefined;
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
  const theme = useReaderTheme();
  const text = source.step === 'ready' ? source.text : null;
  const frame = useMemo(() => (text === null ? null : { kind: 'text' as const, content: text }), [text]);
  if (frame) {
    return (
      <div className="reader-source" data-source="ready">
        {source.step === 'ready' && source.cut ? <p className="reader-note" role="note">{t('mail.reader.sourceCut')}</p> : null}
        <ReaderFrame body={frame} title={t('mail.reader.sourceTitle')} theme={theme} links={false} {...(sanitizer ? { sanitizer } : {})} />
      </div>
    );
  }
  const step = source.step as Exclude<SourceStep['step'], 'ready'>;
  return (
    <div data-source={step}>
      <p className="reader-panel-empty" role={step === 'loading' ? 'status' : 'alert'} {...(step === 'unavailable' ? { 'data-panel-empty': 'source' } : {})}>{t(SOURCE_NOTE[step])}</p>
      {step === 'offline' || step === 'failed' ? (
        <button type="button" className="btn btn-link" data-action="source-retry" onClick={onRetry}>{t('mail.reader.retry')}</button>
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
  headersLoading = false, onHeadersNeeded, readSource, onTools, account, nested = false, onAnswer, onCollapse, onMailto,
}: MessageCardProps) {
  const t = useT();
  const locale = useLocale();
  const when = useDateText(message.receivedAt);
  const theme = useReaderTheme();
  const facts = senderFacts(message.envelope?.sender ?? '', participants);
  const shownName = facts.name || facts.address || t('mail.message.noSender');
  const body = state.step === 'ready' ? state.body : null;
  const sealed = useMemo(() => (body ? sealedBy(message, body) : null), [message, body]);
  const split = useMemo(() => (body ? splitQuoted(body, parser ?? new DOMParser()) : null), [body, parser]);
  const indices = useMemo(() => (body ? remoteImageIndices(body, parser ?? new DOMParser()) : []), [body, parser]);
  const { remote, load } = useRemoteImages(message, indices, remoteContent.images);
  const offer = riskKnown
    ? unsubscribeOffer(body?.headers, { inJunk, reasons: message.importance.reasons, spoofedName: facts.nameLooksLikeOtherAddress })
    : { kind: 'none' as const };
  const unsub = useUnsubscribe(message, remoteContent.unsubscribe);
  const remoteBox = useRef<HTMLDivElement>(null);
  const card = useRef<HTMLElement>(null);
  /** "Try again" while it has the focus: it leaves with the next try, and the focus stays with the message (P22.34). */
  const retryButton = useRef<Element | null>(null);
  useEffect(() => {
    const had = retryButton.current;
    if (!had || had.isConnected) return;
    retryButton.current = null;
    if (document.activeElement !== null && document.activeElement !== document.body) return;
    (nested ? card.current : document.getElementById('reader-subject'))?.focus();
  }, [state, nested]);
  const loaded = 'images' in remote ? { remoteImages: remote.images } : {};
  const san = { ...(sanitizer ? { sanitizer } : {}), ...loaded, onMailto };
  const { source, load: loadSource } = useSource(message, body?.source, readSource);
  const goToPanel = useRef(false);
  const panelBox = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!goToPanel.current) return;
    goToPanel.current = false;
    panelBox.current?.focus();
  }, [panel]);
  const to = recipientText(participants, account, t, locale);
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
    <section ref={card} className="reader-message" {...(nested ? { tabIndex: -1, 'aria-label': shownName } : {})} data-message-id={message.messageId} data-reader={state.step}>
      <header className="reader-head">
        <Avatar name={shownName} />
        <div className="reader-who">
          <p className="reader-from">
            <b dir="auto">{shownName}</b>
            {facts.name && facts.address ? <> <span className="reader-address" data-sender-address={facts.address}>{facts.address}</span></> : null}
          </p>
          {to !== null || account ? (
            <p className="reader-to">
              {to === null ? null : <span dir="auto">{to}</span>}
              {account ? <span className="reader-account"><AccountDot index={account.index} />{account.label}</span> : null}
            </p>
          ) : null}
        </div>
        {when ? <time className="reader-date" dateTime={message.receivedAt} title={when.full}>{when.short}</time> : null}
        {onCollapse || onAnswer || (tools && !onTools) ? (
          <span className="reader-own">
            {onCollapse ? <IconButton icon={chevronUp} data-action="collapse" label={t('mail.reader.collapse', { sender: shownName })} tooltip="end" aria-expanded onClick={onCollapse} /> : null}
            {onAnswer || (tools && !onTools) ? <MessageMenu tools={onTools ? null : tools} onAnswer={onAnswer} /> : null}
          </span>
        ) : null}
      </header>
      {facts.nameLooksLikeOtherAddress || facts.replyTo.length > 0 ? (
        // a different address for replies alone is common (newsletters): it is said, but it is no warning
        <Notice role="note" {...(facts.nameLooksLikeOtherAddress ? { tone: 'warning' as const } : {})}>
          {facts.nameLooksLikeOtherAddress ? (
            <>
              <p><b>{t('mail.reader.spoofTitle')}</b></p>
              <p data-warning="name-address">{t('mail.reader.nameMismatch', { address: facts.address })}</p>
            </>
          ) : null}
          {facts.replyTo.length > 0 ? <p data-warning="reply-to">{t('mail.reader.replyTo', { addresses: facts.replyTo.join(', ') })}</p> : null}
        </Notice>
      ) : null}
      {state.step === 'skeleton' && (
        <div className="reader-skeleton skeleton" role="status" aria-label={t('mail.reader.loading')}>
          <span className="skeleton-line" />
          <span className="skeleton-line" />
          <span className="skeleton-line" />
        </div>
      )}
      {body && offer.kind === 'withheld' ? (
        <div data-unsubscribe="withheld"><Notice role="note" icon={shieldAlert}>{t('mail.reader.unsubscribeWithheld')}</Notice></div>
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
        <div data-simplified="true"><Notice role="note">{t('mail.reader.simplified')}</Notice></div>
      ) : null}
      {body && indices.length > 0 ? (
        <div className="reader-remote" ref={remoteBox} tabIndex={-1} data-remote={remote.step} data-remote-count={indices.length}>
          <Notice icon={remote.step === 'loaded' ? image : imageOff} role={remote.step === 'blocked' ? 'note' : remote.step === 'offline' || remote.step === 'unavailable' ? 'alert' : 'status'}
            {...(remote.step === 'blocked' || remote.step === 'offline' ? { action: (
              <button type="button" className="btn btn-link" data-action="load-remote" onClick={() => {
                // The button leaves: the focus stays with the notice that replaces it.
                remoteBox.current?.focus();
                load();
              }}>{t('mail.reader.loadRemote')}</button>
            ) } : {})}>
            {t(remote.step === 'loaded' ? (remote.failed > 0 ? 'mail.reader.remotePartial' : 'mail.reader.remoteLoaded') : REMOTE_TEXT[remote.step])}
          </Notice>
        </div>
      ) : null}
      {body && split ? (
        <>
          {panel !== 'none' ? (
            <div className="reader-panel" ref={panelBox} tabIndex={-1} role="group" aria-label={t(panel === 'headers' ? 'mail.reader.details' : 'mail.reader.sourceTitle')} data-panel={panel}>
              {panel === 'headers' ? <MessageDetails message={message} participants={participants} when={when?.full ?? ''} body={body} loading={headersLoading} />
                : <SourceView source={source} onRetry={loadSource} {...(sanitizer ? { sanitizer } : {})} />}
            </div>
          ) : null}
          {sealed ? <div data-encrypted={sealed}><Notice role="note" icon={lock}>{t(`mail.reader.encrypted.${sealed}`)}</Notice></div> : null}
          <div className="reader-body" data-kind={split.main.kind}><ReaderFrame body={split.main} title={t('mail.reader.frameTitle')} theme={theme} {...san} /></div>
          {split.quoted ? (
            <div className="reader-quoted" data-quoted={quotedOpen ? 'open' : 'collapsed'}>
              <button type="button" className="btn btn-secondary" data-action="quoted" aria-expanded={quotedOpen} onClick={onToggleQuoted}>
                <Icon of={ellipsis} />{t(quotedOpen ? 'mail.reader.hideQuoted' : 'mail.reader.showQuoted')}
              </button>
              {quotedOpen ? <div className="reader-body" data-kind={split.quoted.kind}><ReaderFrame body={split.quoted} title={t('mail.reader.quotedTitle')} theme={theme} {...san} /></div> : null}
            </div>
          ) : null}
        </>
      ) : null}
      {state.step === 'error' && (
        <Notice tone="danger" {...(onRetry ? { action: <button type="button" className="btn btn-link" data-action="body-retry" onFocus={(e) => { retryButton.current = e.currentTarget; }}
          onBlur={(e) => { if (e.currentTarget.isConnected) retryButton.current = null; }} onClick={onRetry}>{t('mail.reader.retry')}</button> } : {})}>
          {t(`mail.reader.${state.reason}`)}
        </Notice>
      )}
      {message.envelope?.attachments?.length ? (
        <AttachmentList attachments={message.envelope.attachments} at={{ accountId: message.accountId, messageId: message.messageId }}
          {...(attachmentFiles ? { services: attachmentFiles } : {})} />
      ) : null}
    </section>
  );
}

/** An encrypted message without a text shows an empty page: what sealed it, so that the reader says why (P22.47). S/MIME has one type for encrypted and signed. */
function sealedBy(message: StoredMessage, body: MessageBody): 'pgp' | 'smime' | null {
  const files = message.envelope?.attachments ?? [];
  const has = (type: RegExp) => files.some((f) => type.test(f.mimeType));
  const kind = has(/^application\/pgp-encrypted\b/i) ? 'pgp' : has(/^application\/(x-)?pkcs7-mime\b/i) || files.some((f) => /\.p7m$/i.test(f.filename)) ? 'smime' : null;
  return kind !== null && bodyText(body).trim() === '' ? kind : null;
}

function CollapsedMessage({ message, account, onExpand }: { message: StoredMessage; account?: ReaderAccount | undefined; onExpand?(): void }) {
  const t = useT();
  const locale = useLocale();
  const when = useDateText(message.receivedAt);
  const you = t('mail.reader.you');
  const name = calledBy(message.envelope?.sender ?? '', account, `${you.slice(0, 1).toLocaleUpperCase(locale)}${you.slice(1)}`) || t('mail.message.noSender');
  const { name: real, address } = parseMailbox(message.envelope?.sender ?? '');
  const unread = !message.flags.seen;
  const hint = useId();
  // P12.08 (WCAG 2.5.3 label in name): the accessible name is the visible sender/date/snippet, so voice control can
  // say what is seen; the action ("show the message from …") is the description.
  return (
    <>
      <button type="button" className="reader-collapsed" data-action="expand" data-message-id={message.messageId} data-unread={unread} aria-expanded={false}
        aria-describedby={hint} onClick={onExpand}>
        {/* the picture of the open message: "you" is only the word for it (P22.35) */}
        <Avatar name={real || address || name} small />
        {unread ? <><span className="reader-unread"><span className="visually-hidden">{t('mail.message.unread')}</span></span>{' '}</> : null}
        <span className="reader-collapsed-sender" dir="auto">{name}</span>{' '}
        <span className="reader-collapsed-snippet" dir="auto">{message.envelope?.snippet ?? ''}</span>{' '}
        {when ? <time dateTime={message.receivedAt} title={when.full}>{when.short}</time> : null}
      </button>
      <span id={hint} className="visually-hidden">{t('mail.reader.expand', { sender: name })}</span>
    </>
  );
}

/** Up to this many messages a conversation shows a row for each; of more, the first and the last two. */
const ALL_ROWS = 4;

/** The messages behind one button: not the first, the last two, an unread one (P22.47), the opened one or one the user expanded. */
export function foldedMessages(thread: readonly StoredMessage[], openedId: string, expanded?: ReadonlySet<string>): ReadonlySet<string> {
  if (thread.length <= ALL_ROWS) return new Set();
  return new Set(thread.slice(1, -2).filter((m) => m.flags.seen).map((m) => m.messageId).filter((id) => id !== openedId && !expanded?.has(id)));
}

export interface MessageReaderViewProps extends Omit<MessageCardProps, 'message' | 'onCollapse'> {
  message: StoredMessage;
  /** P6.10: archive this message (shown only when given). */
  onArchive?(): void;
  /** P11.03: the thread's messages, oldest first (the opened message among them); one message shows no thread list. */
  thread?: readonly StoredMessage[];
  /** Other thread messages the user expanded. */
  expanded?: ReadonlySet<string>;
  onExpand?(messageId: string): void;
  /** Folds one of them again (P22.35). */
  onCollapse?(messageId: string): void;
  /** Renders an expanded thread message other than the opened one (it loads its own body). */
  renderExpanded?(message: StoredMessage, onCollapse: () => void): ReactNode;
}

export function MessageReaderView({ message, onArchive, thread, expanded, onExpand, onCollapse, renderExpanded, ...card }: MessageReaderViewProps) {
  const t = useT();
  const subject = message.envelope?.subject || t('mail.message.noSubject');
  const opened = <MessageCard message={message} {...card} />;
  const list = thread && thread.length > 1 ? thread : null;
  /** The messages that had a row: none goes behind a button later, when a new message comes or one is folded (P22.35). */
  const [seen, setSeen] = useState<ReadonlySet<string>>(new Set());
  const rows = useRef<HTMLOListElement>(null);
  const folded = list ? foldedMessages(list, message.messageId, new Set([...seen, ...(expanded ?? [])])) : new Set<string>();
  const appeared = (list ?? []).map((m) => m.messageId).filter((id) => !folded.has(id) && !seen.has(id));
  if (appeared.length > 0) setSeen(new Set([...seen, ...appeared]));
  /** Each run of folded messages by its first one: a button stands where they are (P22.35). */
  const runs = new Map<string, string[]>();
  let run: string[] | null = null;
  for (const { messageId: id } of list ?? []) {
    if (!folded.has(id)) run = null;
    else if (run) run.push(id);
    else runs.set(id, (run = [id]));
  }
  // what had the focus is gone: what came for it has it, at the same place
  const [focusOn, setFocusOn] = useState<{ selector: string; id: string } | null>(null);
  useEffect(() => {
    if (!focusOn) return;
    [...(rows.current?.querySelectorAll<HTMLElement>(focusOn.selector) ?? [])].find((x) => x.dataset['messageId'] === focusOn.id)?.focus({ preventScroll: true });
  }, [focusOn]);
  const unfold = (ids: readonly string[]) => {
    setSeen((s) => new Set([...s, ...ids]));
    setFocusOn({ selector: '.reader-collapsed', id: ids[0] ?? '' });
  };
  const expand = (id: string) => {
    onExpand?.(id);
    setFocusOn({ selector: '.reader-message', id });
  };
  const collapse = (id: string) => {
    onCollapse?.(id);
    setFocusOn({ selector: '.reader-collapsed', id });
  };
  return (
    <article className="reader" aria-labelledby="reader-subject" data-reader={card.state.step}>
      <h2 id="reader-subject" tabIndex={-1} dir="auto">{subject}</h2>
      {onArchive ? (
        <div className="reader-actions">
          <button type="button" className="btn btn-secondary" data-action="archive" onClick={onArchive}>{t('mail.reader.archive')}</button>
        </div>
      ) : null}
      {list ? (
        <ol ref={rows} className="reader-thread" aria-label={t('mail.reader.thread', { count: String(list.length) })} data-thread-size={list.length}>
          {list.map((m) => {
            if (folded.has(m.messageId)) {
              const ids = runs.get(m.messageId);
              return ids ? (
                <li key={`more-${m.messageId}`}>
                  <button type="button" className="reader-more-messages" data-action="more-messages" onClick={() => unfold(ids)}>{t('mail.reader.moreMessages', { count: ids.length })}</button>
                </li>
              ) : null;
            }
            return (
              <li key={m.messageId} data-message-id={m.messageId}
                data-expanded={m.messageId === message.messageId || expanded?.has(m.messageId) ? 'true' : 'false'}>
                {m.messageId === message.messageId
                  ? opened
                  : expanded?.has(m.messageId) && renderExpanded
                    ? renderExpanded(m, () => collapse(m.messageId))
                    : <CollapsedMessage message={m} account={card.account} {...(onExpand ? { onExpand: () => expand(m.messageId) } : {})} />}
              </li>
            );
          })}
        </ol>
      ) : opened}
    </article>
  );
}

/** The pause before a body that got no answer is asked for once more [PROPOSED]. */
const SECOND_TRY_MS = 700;

/**
 * Loads one message's body (cache first, else skeleton + backend fetch) and its participants. The body belongs to the
 * message's identity: a new object for the same message (flags flipped by star, read/unread) keeps the loaded body.
 * A cached body shows at once (P21.08): its `cid:` images are asked for again, and a copy that is only the text is
 * replaced by the fetched message; without a connection both stay as they are. The participants of a message this device
 * does not hold come through `readEnvelope` (P21.03), with every try. A request that got no answer is made once more by itself
 * after a moment (P22.34: the network changed under it), and what still failed once more when the connection or the server is back.
 */
function useMessage(message: StoredMessage, store: MailStoreCaller, bodySource: BodySource, readEnvelope?: LoadedProps['readEnvelope']) {
  const reachable = useReachable();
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
      const load = () => fetchBody(store, bodySource, { accountId, messageId }, ctrl.signal);
      const body = await load().catch(async (e: unknown) => {
        if (!(e instanceof BodyOfflineError)) throw e;
        await new Promise((res) => setTimeout(res, SECOND_TRY_MS));
        if (ctrl.signal.aborted || globalThis.navigator?.onLine === false) throw e;
        return load();
      });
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
  // also when the header fields of a message that opened without them arrive: who it is to stands in its head (P22.04)
  const { remoteOnly, envelope } = message;
  const tries = remoteOnly ? attempt : 0;
  useEffect(() => {
    let live = true;
    const read = remoteOnly ? readEnvelope?.({ accountId, messageId }).then((e) => e?.participants ?? []) : store.call('getParticipants', messageId);
    // what the backend said stays until the store knows more
    read?.then((p) => live && p.length > 0 && setParticipants(p), () => undefined);
    return () => {
      live = false;
    };
  }, [store, readEnvelope, accountId, messageId, remoteOnly, tries, envelope]);
  const retry = () => {
    setState({ step: 'skeleton' });
    setAttempt((n) => n + 1);
  };
  // what was said stays until the new try ends
  const waits = state.step === 'error' && state.reason !== 'failed';
  const waiting = useRef(waits);
  useEffect(() => {
    waiting.current = waits;
  }, [waits]);
  const was = useRef(reachable);
  useEffect(() => {
    const back = reachable && !was.current;
    was.current = reachable;
    if (back && waiting.current) setAttempt((n) => n + 1);
  }, [reachable]);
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
  /** P22.04: the mailbox of the message. */
  account?: ReaderAccount | undefined;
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

/** What a conversation needs from the workspace for each of its messages (P22.35). The functions are stable: the reader is memoized. */
interface ConversationProps {
  /** Answers a message other than the opened one. */
  onAnswer?: ((message: StoredMessage, mode: ReplyMode) => void) | undefined;
  /** An unread message was opened in the conversation: called once, `readAfterMs` after its text is on the screen. */
  onRead?: ((message: StoredMessage) => void) | undefined;
  /** The delay of the mark-read preference; null = the user marks it. */
  readAfterMs?: number | null | undefined;
  onMailto?: ((url: string) => void) | undefined;
}

/** Junk facts of a message for its card: unknown (nothing offered) until the folders loaded, or while its folders are not here. */
const junkProps = (m: StoredMessage, junk: ReadonlySet<string> | null | undefined) =>
  junk && !m.remoteOnly ? { inJunk: m.folderIds.some((f) => junk.has(f)), riskKnown: true } : { inJunk: false, riskKnown: false };

/** An expanded thread message other than the opened one. */
function ThreadMessage({ message, store, bodySource, sanitizer, remoteContent, junkFolders, attachmentFiles, account, onAnswer, onRead, readAfterMs = null, onMailto, onCollapse }: LoadedProps & ConversationProps & { onCollapse(): void }) {
  const { state, participants, retry, details } = useMessage(message, store, bodySource);
  const [quotedOpen, setQuotedOpen] = useState(false);
  const [panel, setPanel] = useState<ReaderPanel>('none');
  const read = useRef<() => void>(() => undefined);
  useEffect(() => {
    read.current = () => onRead?.(message);
  });
  /** At most once: "Mark as unread" stays, as for the opened message. */
  const marked = useRef(false);
  const unread = state.step === 'ready' && !message.flags.seen;
  useEffect(() => {
    if (!unread || readAfterMs === null || marked.current) return undefined;
    const h = setTimeout(() => {
      marked.current = true;
      read.current();
    }, readAfterMs);
    return () => clearTimeout(h);
  }, [unread, readAfterMs]);
  return <MessageCard nested message={message} account={account} state={state} participants={participants} {...details} onRetry={retry} quotedOpen={quotedOpen}
    onToggleQuoted={() => setQuotedOpen((o) => !o)} panel={panel} onPanel={setPanel} {...(sanitizer ? { sanitizer } : {})} onMailto={onMailto} onCollapse={onCollapse}
    onAnswer={onAnswer ? (mode) => onAnswer(message, mode) : undefined}
    {...(remoteContent ? { remoteContent } : {})} {...junkProps(message, junkFolders)} {...(attachmentFiles ? { attachmentFiles } : {})} />;
}

export interface MessageReaderProps extends LoadedProps, ConversationProps {
  /** P22.35: another value = the mail of this device changed: the conversation is read again. */
  refreshKey?: string;
  onArchive?(): void;
  /** P22.04: the bar over the reader shows what the opened message offers; a stable function. */
  onTools?(tools: MessageTools | null): void;
  /** P22.34: the opened message whose text is on the screen, null once it is not; a stable function. */
  onShown?(messageId: string | null): void;
}

export function MessageReader({ message, store, bodySource, sanitizer, remoteContent, attachmentFiles, readEnvelope, onArchive, onTools, onShown, account, refreshKey, onAnswer, onRead, readAfterMs, onMailto }: MessageReaderProps) {
  const { state, participants, retry, details } = useMessage(message, store, bodySource, readEnvelope);
  const shownId = state.step === 'ready' ? message.messageId : null;
  useEffect(() => {
    if (shownId === null) return undefined;
    onShown?.(shownId);
    return () => onShown?.(null);
  }, [shownId, onShown]);
  const [quotedOpen, setQuotedOpen] = useState(false);
  const [panel, setPanel] = useState<ReaderPanel>('none');
  const [thread, setThread] = useState<readonly StoredMessage[]>([message]);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [junkFolders, setJunkFolders] = useState<{ account: string; ids: ReadonlySet<string>; drafts: ReadonlySet<string> } | null>(null);
  useEffect(() => {
    let live = true;
    store.call('listFolders', message.accountId).then(
      (rows) => {
        const of = (role: string) => new Set(rows.filter((f) => f.role === role).map((f) => f.folderId));
        if (live) setJunkFolders({ account: message.accountId, ids: of('junk'), drafts: of('drafts') });
      },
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
  }, [store, message, refreshKey]);
  const san = sanitizer ? { sanitizer } : {};
  const rc = { ...(remoteContent ? { remoteContent } : {}), ...(attachmentFiles ? { attachmentFiles } : {}) };
  const known = junkFolders?.account === message.accountId ? junkFolders : null;
  const junk = known?.ids ?? null;
  /** Nobody sent a draft: it has no answers. */
  const isDraft = (m: StoredMessage) => m.flags.draft || m.folderIds.some((f) => known?.drafts.has(f));
  return (
    <MessageReaderView message={message} account={account} state={state} participants={participants} {...details} onRetry={retry}
      quotedOpen={quotedOpen} onToggleQuoted={() => setQuotedOpen((o) => !o)} panel={panel} onPanel={setPanel}
      thread={thread} expanded={expanded} onExpand={(id) => setExpanded((s) => new Set(s).add(id))} onMailto={onMailto}
      onCollapse={(id) => setExpanded((s) => new Set([...s].filter((x) => x !== id)))}
      renderExpanded={(m, onCollapse) => <ThreadMessage message={m} onCollapse={onCollapse} onAnswer={isDraft(m) ? undefined : onAnswer} onRead={onRead} readAfterMs={readAfterMs} onMailto={onMailto} account={account} store={store} bodySource={bodySource} junkFolders={junk} {...san} {...rc} />}
      {...junkProps(message, junk)} {...san} {...rc} {...(onArchive ? { onArchive } : {})} {...(onTools ? { onTools } : {})} />
  );
}
