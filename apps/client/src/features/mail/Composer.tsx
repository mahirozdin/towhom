// SPDX-License-Identifier: AGPL-3.0-only
// Plain composer (P6.07): To / Cc / Subject / plain-text body, saved as a sealed local draft. Send is the user's own
// action (I-08); it queues the draft as a pending send that survives being offline and restarts and is sent once
// (one send key). The rich editor, reply/forward, attachments and provider draft autosave are P12.01 (ADR-0004).
// P13.06: with an AiSource the composer offers the AI panel over the draft (rewrite, translate); an applied candidate
// replaces the body only on the user's action and can be undone; recipients are never set by AI.
// P12.02 compose safety (src/composer/): on Send the guards run once (never per keystroke): a Reply all is always
// previewed, outside-organization recipients, a visible mass recipient list (suggest Bcc) and a Reply all to a
// message received as Bcc are shown in a review the user confirms or leaves. Then Undo Send: the queued send is held
// on the device for the user's window (5–30 s, device setting) and Undo takes it back; the hold is stored with the
// draft, so closing the composer does not lose it. A known message size limit warns near it and blocks over it.
// Pasted text loses control characters.
// P12.01 (UX-04, ADR-0004, ADR-0025 slice 1): Reply / Reply all / Forward open with their recipients and subject
// prefilled (src/composer/reply.ts) and the quoted history shown read-only outside the editable text; the mailbox's
// signature (a sealed device setting, editable here) follows the "-- " separator; both are appended to the plain-text
// body only when the draft is saved. After the user stops typing the composer saves the local draft and, with the
// backend's draft endpoints and a connection, the provider draft (src/composer/autosave.ts); offline the local draft
// and the pending send cover it. Bcc (P12.01): an "Add Bcc" control opens the Bcc field (open from the start when
// the draft already has blind recipients); its addresses go to the backend draft as `bcc` and count in the send
// review's external check. P12.18: a reply or forward names its original (`originalMessageId`, kept with the draft)
// so the backend writes `In-Reply-To` / `References`. Rich text, attachments and From aliases (owner decision KR39)
// are P12.19–P12.21 (docs/todo/open-detail.md).
// P12.10 schedule send (UX-09, docs/architecture/sync.md "Scheduled send"): with `schedule` the composer offers
// "Send later": the start of working hours when now is outside them, tomorrow and next week at the start of the
// working day (src/composer/schedule.ts), or a custom future time. The chosen time goes with the queued draft as
// `send_at`; a scheduled send has no Undo Send hold, it waits for its time and stays cancellable (here until the
// backend took it, then in the Scheduled view). Until the backend has it the send waits on this device: the
// composer and the Scheduled view say it is waiting for sync (`waiting_for_sync`).
// P12.19 attachments (src/composer/attachments.ts): "Attach files" adds files (each at most 25 MiB, sealed with the
// local draft until it is sent, so offline drafts keep them); each can be removed while editing. A forward lists the
// original's attachments, all kept at first; the user chooses which to keep (the backend copies those from the
// original). Their sizes count in the message size estimate against the mailbox limit.
// P12.21 From aliases (owner decision KR39, ADR-0027): with `senders` the composer loads the account's sender
// addresses and, when there is more than its own, shows a From picker with the usable ones only (the own address
// first; a JMAP identity or an IMAP/SMTP alias verified once in Settings). The pick is kept with the draft as `from`;
// the own address is the default and is sent as no `from` at all.
// P12.20 rich text (ADR-0004, src/composer/{lexicalEditor,richText,content}.ts): a "Rich text / Plain text" switch per
// draft (plain by default; a reopened rich draft opens rich). Rich text is the Lexical editor (its own chunk, loaded on
// first use) behind the paste policy; pasted raster images become `cid:` inline parts kept with the draft. The draft
// saves the composed HTML (the document, then the signature and quoted history in their own blocks outside the
// editable document) as `html`, its plain-text alternative as `body` and the referenced images as `inline`; the
// backend writes `multipart/alternative`. Switching to plain text keeps the text and drops the formatting.
// P20.03: the composer registers with the app (src/composer/openDrafts.ts), which saves it before another tab takes the
// store over; every change is numbered, so a change made while a save is on its way is known to be unsaved.
// P21.12: To, Cc and Bcc suggest the people of this device's mail (RecipientField.tsx).
// P21.05: nothing typed is lost. The composer saves its draft at once when it goes away (another message, another section,
// a closed or hidden page), also with an unfinished address; one nobody edited leaves no draft. What is known about the
// provider's copy is kept with the draft, so a reopened draft that was changed elsewhere is a conflict. While it is open
// the composer owns its draft; afterwards the mail runtime saves what is still missing at the provider.
// P21.06: once a send is queued the outgoing bar (OutgoingBar.tsx) says what becomes of it; the workspace closes the composer.
// A draft in conflict is sent under a new ID (store `queueSend`), which the composer takes over.
// P21.07: From (FromField.tsx) is always shown, with the addresses of every mailbox the workspace names (`mailboxes`).
// Another mailbox moves the draft: it goes on under a new ID there, and the first save of it deletes the one before with
// its provider copy (store `moveDraft`), so there is never a moment without the text. The new mailbox's signature takes
// the place of one the user did not edit. A forward that keeps files of its original stays in its mailbox.
// P20.14: a send is of the draft as it was when Send was pressed, which is what the review lists: the fields are
// read-only from then on, and a change that still arrives (a file that was being read, an AI apply or undo) stops the
// send and leaves the composer in editing. So a save for another tab never changes who a reviewed send goes to.
import { type ClipboardEvent, type FormEvent, type MutableRefObject, type RefObject, useContext, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState } from 'react';
import { type LexicalModule, type RichEditorHandle, type RichEditorProps, RichTextArea } from './RichEditor';
import { composeHtml, htmlToText, splitComposed, textToHtml } from '../../composer/richText';
import { AiPanel } from '../ai/AiPanel';
import type { AiApply, AiSource } from '../ai/aiPanel';
import { type OriginalAddresses, type SendReview, replyAllRecipients, sendReview } from '../../composer/guards';
import { type PasteResult, inlineForSend, outgoingHtml, sanitizePlainPaste } from '../../composer/paste';
import { AUTOSAVE_DELAY_MS, type AutosaveApi, type AutosaveOutcome, type AutosaveResult, autosaveProviderDraft, providerState } from '../../composer/autosave';
import {
  type ReplyContext, composeBody, normalizeSignature, quotedHistory, replyFieldsSubject, replyRecipients, signatureSetting,
} from '../../composer/reply';
import { type SuggestedSendTime, sendTimeSuggestions } from '../../composer/schedule';
import { estimateMessageBytes, megabytes, sizeState, type SizeState } from '../../composer/size';
import { attachFile, attachmentSizes } from '../../composer/attachments';
import { customTime } from '../reminders/reminderTime';
import type { WorkingHoursView } from '../../sync/reminders';
import type { SenderAddress } from '../../generated/api';
import { type SenderChoices, fromChoices, mayNotSend } from '../settings/senderAliases';
import { type RecipientIndex, indexRecipients } from '../../composer/recipients';
import { RecipientField } from './RecipientField';
import { FromField, type FromFieldProps } from './FromField';
import {
  UNDO_SEND_CHOICES, UNDO_SEND_DEFAULT_S, UNDO_SEND_SETTING, secondsLeft, undoSendSeconds,
} from '../../composer/undoSend';
import { newDraftId } from '../../composer/draftId';
import { OpenDraftsContext } from '../../composer/openDrafts';
import { useLocale, useT } from '../../i18n/I18nProvider';
import type { MessageKey } from '../../i18n';
import {
  type DraftAttachment, type DraftProblem, type LocalDraft, DraftError, checkAttachments, checkDraft, checkSendable, holdRunning, parseRecipients, typedRecipients,
} from '../../store/drafts';
import { type MailStoreCaller, cancelSend, draftProblem, moveDraft, queueSend, saveDraft } from '../../store/mailbox';

export interface ComposerFields {
  to: string;
  cc: string;
  /** P12.01: blind recipients (optional so callers that predate Bcc keep working; absent = none). */
  bcc?: string;
  subject: string;
  body: string;
  /** P12.20: the rich editor's document (outgoing HTML, without signature and quote); absent = plain text. */
  html?: string;
  /** P12.21: the From address picked (absent = the account's own address). */
  from?: string;
}

export type ComposerStatus =
  | { readonly step: 'editing' }
  /** `send`: the local save before a send (or its queueing), not the Save button's. */
  | { readonly step: 'saving'; readonly send?: true }
  | { readonly step: 'saved' }
  | { readonly step: 'review'; readonly review: SendReview }
  | { readonly step: 'holding'; readonly until: number }
  | { readonly step: 'undone' }
  | { readonly step: 'queued' }
  /** P12.10: queued with a send time; waits on this device until the backend takes it, then at the backend. */
  | { readonly step: 'scheduled'; readonly at: number }
  | { readonly step: 'error'; readonly problem: DraftProblem | 'failed' };

/** The message is on its way out: from Send until it is queued, sent back to editing, undone or refused. */
function isSending(s: ComposerStatus): boolean {
  return (s.step === 'saving' && s.send === true) || s.step === 'review' || s.step === 'holding' || isQueued(s);
}

/** Queued: from here the send dispatcher brings the provider draft up to date itself. */
function isQueued(s: ComposerStatus): boolean {
  return s.step === 'queued' || s.step === 'scheduled';
}

export function problemMessage(p: DraftProblem | 'failed'): MessageKey {
  return `mail.compose.error.${p}`;
}

export interface ComposerSize {
  state: SizeState;
  bytes: number;
  limit: number;
}

export interface ComposerViewProps {
  fields: ComposerFields;
  status: ComposerStatus;
  onChange(fields: ComposerFields): void;
  onSave(): void;
  onSend(): void;
  onCancelSend(): void;
  /** Send review: send anyway / back to editing. */
  onConfirmSend?(): void;
  onBackToEdit?(): void;
  /** Undo Send while the hold runs. */
  onUndoSend?(): void;
  /** Now (ms) for the hold countdown. */
  now?: number;
  /** Size against the mailbox's message limit, when one is known. */
  size?: ComposerSize | null;
  /** Undo Send window (s) and its change. */
  undoSeconds?: number;
  onUndoSecondsChange?(seconds: number): void;
  /** P12.01: what the composer answers (title). */
  mode?: ReplyContext['mode'] | 'new';
  /** P12.01: quoted history, read-only and outside the editable text. */
  quote?: string;
  /** P12.01: the mailbox signature and its change; omitted = no signature part. */
  signature?: { value: string; onChange(value: string): void; onCommit?(): void };
  /** P12.01: last autosave result. */
  autosave?: AutosaveNote | null;
  /** P12.10: Send later — the suggested times, the chosen one (null = send now) and its change. */
  schedule?: ComposerSchedule;
  /** P12.19: the draft's attachments and their changes; omitted = no attachment controls. */
  attachments?: ComposerAttachments;
  /** P12.20: rich text (the format switch and the editor); omitted = plain text only. */
  rich?: ComposerRich;
  /** P21.07: the mailboxes and addresses From offers; omitted = no From (nothing is known about the sender). */
  from?: Pick<FromFieldProps, 'mailboxes' | 'accountId' | 'pinned' | 'onChoose'>;
  /** P21.12: the people To, Cc and Bcc suggest; omitted = none. */
  people?: readonly RecipientIndex[];
  /** A recipient field took the focus: `people` is needed. */
  onPeopleNeeded?(): void;
  /** P21.05: a public computer: drafts are not kept here. */
  temporary?: boolean;
}

const NOBODY: readonly RecipientIndex[] = [];

export type RichNotice = 'remoteDropped' | 'imageRefused' | 'missingImage';

export interface ComposerRich {
  /** Whether the draft is rich text. */
  on: boolean;
  /** The document the editor shows (a new version replaces it). */
  doc: { html: string; version: number };
  inline: Readonly<Record<string, string>>;
  notice: RichNotice | null;
  onToggle(on: boolean): void;
  onHtml(html: string): void;
  onInline(parts: Record<string, string>, report: PasteResult): void;
  handle?: MutableRefObject<RichEditorHandle | null>;
  load?: () => Promise<LexicalModule>;
  options?: RichEditorProps['options'];
}

/** "Rich text" / "Plain text" for the draft (P12.20). */
function FormatSwitch({ on, disabled, onToggle }: { on: boolean; disabled: boolean; onToggle(on: boolean): void }) {
  const t = useT();
  return (
    <div role="group" aria-label={t('mail.compose.format')} className="composer-format" data-part="format">
      <button type="button" data-action="format-plain" aria-pressed={!on} disabled={disabled} onClick={() => on && onToggle(false)}>
        {t('mail.compose.format.plain')}
      </button>
      <button type="button" data-action="format-rich" aria-pressed={on} disabled={disabled} onClick={() => !on && onToggle(true)}>
        {t('mail.compose.format.rich')}
      </button>
    </div>
  );
}

export interface ComposerAttachments {
  list: readonly DraftAttachment[];
  /** A forward's original attachments the user may keep (by section number). */
  original?: readonly { partId: string; filename: string; mimeType: string; size: number }[];
  /** The original's attachments could not be listed: the forward goes without them, and says so. */
  originalUnknown?: boolean;
  onAdd(files: readonly File[]): void;
  onRemove(key: string): void;
  onKeepOriginal(partId: string, keep: boolean): void;
  /** P21.07: the draft moved to another mailbox: the original's files cannot be kept any more. */
  originalAway?: boolean;
}

/**
 * Attach files, the attached ones (removable) and a forward's original attachments to keep (P12.19). A reopened
 * forward draft has no offer list, so the original parts it still keeps are listed with the files, each removable
 * (P12.26): nothing the draft carries is hidden.
 */
function AttachmentControls({ a, locked }: { a: ComposerAttachments; locked: boolean }) {
  const t = useT();
  const input = useRef<HTMLInputElement>(null);
  const kept = new Set(a.list.flatMap((x) => (x.original !== undefined ? [x.original] : [])));
  const offered = new Set((a.original ?? []).map((o) => o.partId));
  const files = a.list.filter((x) => x.original === undefined || !offered.has(x.original));
  return (
    <fieldset className="composer-attachments" data-part="attachments">
      <legend>{t('mail.compose.attachments')}</legend>
      {a.originalUnknown ? <p role="alert">{t('mail.compose.attachments.originalUnknown')}</p> : null}
      {a.original?.length ? (
        <ul className="composer-attachments-original" aria-label={t('mail.compose.attachments.original')}>
          {a.original.map((o) => (
            <li key={o.partId}>
              <label>
                <input type="checkbox" data-original-part={o.partId} checked={kept.has(o.partId)} disabled={locked || a.originalAway === true}
                  onChange={(e) => a.onKeepOriginal(o.partId, e.currentTarget.checked)} />
                <span dir="auto">{o.filename}</span> <span>{t('mail.compose.attachments.size', { size: megabytes(o.size) })}</span>
              </label>
            </li>
          ))}
        </ul>
      ) : null}
      {files.length ? (
        <ul className="composer-attachments-files">
          {files.map((f) => (
            <li key={f.key} data-attachment={f.key}>
              <span dir="auto">{f.name}</span> <span>{t('mail.compose.attachments.size', { size: megabytes(f.size) })}</span>
              <button type="button" data-action="remove-attachment" disabled={locked} onClick={() => a.onRemove(f.key)}
                aria-label={t('mail.compose.attachments.remove', { name: f.name })}>
                {t('mail.compose.attachments.removeShort')}
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      <input ref={input} id="composer-attach" type="file" multiple hidden disabled={locked}
        onChange={(e) => {
          const picked = Array.from(e.currentTarget.files ?? []);
          e.currentTarget.value = '';
          if (picked.length) a.onAdd(picked);
        }} />
      <button type="button" data-action="attach" disabled={locked} onClick={() => input.current?.click()}>
        {t('mail.compose.attachments.add')}
      </button>
    </fieldset>
  );
}

export interface ComposerSchedule {
  suggestions: readonly SuggestedSendTime[];
  sendAt: Date | null;
  now: Date;
  onChoose(at: Date | null): void;
}

function useTimeText() {
  const locale = useLocale();
  return (at: Date | number) => new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(at);
}

/** "Send later": suggested times and a custom future time (P12.10). */
function SendLater({ schedule, disabled }: { schedule: ComposerSchedule; disabled: boolean }) {
  const t = useT();
  const time = useTimeText();
  const [custom, setCustom] = useState('');
  const at = customTime(custom, schedule.now);
  if (schedule.sendAt) {
    return (
      <div className="composer-schedule" data-part="schedule" data-send-at={schedule.sendAt.toISOString()}>
        <p role="status">{t('mail.compose.schedule.chosen', { time: time(schedule.sendAt) })}</p>
        <button type="button" data-action="send-now-instead" disabled={disabled} onClick={() => schedule.onChoose(null)}>
          {t('mail.compose.schedule.clear')}
        </button>
      </div>
    );
  }
  return (
    <details className="composer-schedule" data-part="schedule">
      <summary>{t('mail.compose.schedule.open')}</summary>
      <ul className="composer-schedule-suggestions">
        {schedule.suggestions.map((s) => (
          <li key={s.kind}>
            <button type="button" data-send-time={s.kind} disabled={disabled} onClick={() => schedule.onChoose(s.at)}>
              {t(`mail.compose.schedule.${s.kind}`)} <span className="composer-schedule-when">{time(s.at)}</span>
            </button>
          </li>
        ))}
      </ul>
      <label htmlFor="composer-send-at">{t('mail.compose.schedule.custom')}</label>
      <input id="composer-send-at" type="datetime-local" value={custom} disabled={disabled} onChange={(e) => setCustom(e.currentTarget.value)} />
      {custom !== '' && at === null ? <p role="alert">{t('mail.compose.schedule.pastTime')}</p> : null}
      <button type="button" data-action="send-at-custom" disabled={disabled || at === null} onClick={() => at && schedule.onChoose(at)}>
        {t('mail.compose.schedule.set')}
      </button>
    </details>
  );
}

/** What the last autosave did: the local draft only, or the provider draft too, or why not. */
export type AutosaveNote = 'local' | AutosaveOutcome;

const TITLE: Record<NonNullable<ComposerViewProps['mode']>, MessageKey> = {
  new: 'mail.compose.title', reply: 'mail.compose.title.reply', replyAll: 'mail.compose.title.replyAll', forward: 'mail.compose.title.forward',
};

function ReviewList({ label, items }: { label: string; items: readonly string[] }) {
  if (!items.length) return null;
  return (
    <div className="composer-review-list">
      <span>{label}</span>
      <ul>{items.map((a) => <li key={a} dir="auto">{a}</li>)}</ul>
    </div>
  );
}

function Review({ review, onConfirm, onBack }: { review: SendReview; onConfirm: (() => void) | undefined; onBack: (() => void) | undefined }) {
  const t = useT();
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => heading.current?.focus(), []);
  return (
    <section className="composer-review" data-part="review" aria-labelledby="composer-review-title">
      <h3 id="composer-review-title" tabIndex={-1} ref={heading}>{t('mail.compose.review.title')}</h3>
      {review.replyAll ? (
        <div data-review="reply-all">
          <p>{t('mail.compose.review.replyAll')}</p>
          <ReviewList label={t('mail.compose.to')} items={review.replyAll.to} />
          <ReviewList label={t('mail.compose.cc')} items={review.replyAll.cc} />
          <ReviewList label={t('mail.compose.review.bcc')} items={review.replyAll.bcc ?? []} />
        </div>
      ) : null}
      {review.revealsBcc ? <p data-review="reveals-bcc" role="alert">{t('mail.compose.review.revealsBcc')}</p> : null}
      {review.external.length ? (
        <div data-review="external">
          <ReviewList label={t('mail.compose.review.external')} items={review.external} />
        </div>
      ) : null}
      {review.bccLeak ? <p data-review="bcc-leak">{t('mail.compose.review.bccLeak')}</p> : null}
      <div className="composer-actions">
        <button type="button" data-action="review-back" onClick={onBack}>{t('mail.compose.review.back')}</button>
        <button type="button" data-action="confirm-send" onClick={onConfirm}>{t('mail.compose.review.confirm')}</button>
      </div>
    </section>
  );
}

export function ComposerView({
  fields, status, onChange, onSave, onSend, onCancelSend, onConfirmSend, onBackToEdit, onUndoSend, now, size = null,
  undoSeconds, onUndoSecondsChange, mode = 'new', quote, signature, autosave = null, schedule, attachments, rich, from, people = NOBODY, onPeopleNeeded, temporary = false,
}: ComposerViewProps) {
  const t = useT();
  const time = useTimeText();
  const [bccOpen, setBccOpen] = useState(() => Boolean(fields.bcc));
  const scheduled = status.step === 'scheduled';
  const queued = status.step === 'queued' || scheduled;
  const holding = status.step === 'holding';
  const reviewing = status.step === 'review';
  const locked = queued || holding || reviewing || (status.step === 'saving' && status.send === true);
  const busy = status.step === 'saving';
  const over = size?.state === 'over';
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!locked && !busy && !over) onSend();
  };
  const field = (k: keyof ComposerFields) => ({
    value: fields[k] ?? '',
    readOnly: locked,
    onChange: (e: { currentTarget: { value: string } }) => onChange({ ...fields, [k]: e.currentTarget.value }),
  });
  const recipients = (k: 'to' | 'cc' | 'bcc') => ({
    value: fields[k] ?? '', readOnly: locked, people, onNeeded: onPeopleNeeded, onChange: (v: string) => onChange({ ...fields, [k]: v }),
  });
  // Pasted text keeps its characters but loses control characters (the clipboard is untrusted input).
  const pasteBody = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    if (locked) return;
    const raw = e.clipboardData.getData('text/plain');
    const clean = sanitizePlainPaste(raw);
    if (clean === raw) return;
    e.preventDefault();
    const el = e.currentTarget;
    const v = el.value;
    onChange({ ...fields, body: v.slice(0, el.selectionStart) + clean + v.slice(el.selectionEnd) });
  };
  const sizeParams = size ? { size: megabytes(size.bytes), limit: megabytes(size.limit) } : null;
  return (
    <form className="composer" aria-labelledby="composer-title" data-composer={status.step} onSubmit={submit} noValidate>
      <h2 id="composer-title">{t(TITLE[mode])}</h2>
      {temporary ? <p className="composer-hint" data-part="temporary">{t('mail.compose.temporary')}</p> : null}
      {from ? <FromField {...from} from={fields.from} disabled={locked} /> : null}
      <RecipientField id="composer-to" label={t('mail.compose.to')} {...recipients('to')} />
      <RecipientField id="composer-cc" label={t('mail.compose.cc')} {...recipients('cc')} />
      {bccOpen || fields.bcc ? <RecipientField id="composer-bcc" label={t('mail.compose.bcc')} {...recipients('bcc')} /> : (
        <button type="button" data-action="show-bcc" disabled={locked} onClick={() => setBccOpen(true)}>
          {t('mail.compose.bcc.show')}
        </button>
      )}
      <label htmlFor="composer-subject">{t('mail.compose.subject')}</label>
      <input id="composer-subject" type="text" {...field('subject')} />
      <label id="composer-body-label" htmlFor="composer-body">{t('mail.compose.body')}</label>
      {rich ? <FormatSwitch on={rich.on} disabled={locked || busy} onToggle={rich.onToggle} /> : null}
      {rich?.on ? (
        <RichTextArea doc={rich.doc} inline={rich.inline} readOnly={locked} labelledBy="composer-body-label"
          onChange={rich.onHtml} onInline={rich.onInline}
          {...(rich.handle ? { handleRef: rich.handle } : {})} {...(rich.load ? { load: rich.load } : {})}
          {...(rich.options ? { options: rich.options } : {})} />
      ) : (
        <textarea id="composer-body" rows={12} {...field('body')} onPaste={pasteBody} />
      )}
      {rich?.notice ? <p role="status" data-rich-notice={rich.notice}>{t(`mail.compose.rich.${rich.notice}`)}</p> : null}
      {attachments ? <AttachmentControls a={attachments} locked={locked} /> : null}
      {signature ? (
        <details className="composer-signature" data-part="signature">
          <summary>{t('mail.compose.signature')}</summary>
          <label htmlFor="composer-signature">{t('mail.compose.signature.label')}</label>
          <textarea id="composer-signature" rows={3} value={signature.value} readOnly={locked} dir="auto"
            onChange={(e) => signature.onChange(e.currentTarget.value)} onBlur={() => signature.onCommit?.()} />
          <p className="composer-hint">{t('mail.compose.signature.hint')}</p>
        </details>
      ) : null}
      {quote ? (
        <details className="composer-quote" data-part="quote">
          <summary>{t(mode === 'forward' ? 'mail.compose.quote.forwarded' : 'mail.compose.quote.history')}</summary>
          <pre dir="auto" aria-label={t('mail.compose.quote.history')}>{quote}</pre>
        </details>
      ) : null}
      {status.step === 'review' ? <Review review={status.review} onConfirm={onConfirmSend} onBack={onBackToEdit} /> : null}
      <div className="composer-actions">
        {queued ? (
          <button type="button" onClick={onCancelSend}>{t('mail.compose.cancelSend')}</button>
        ) : holding ? (
          <>
            <span data-part="countdown">{t('mail.compose.holding', { seconds: String(secondsLeft(status.until, now ?? status.until)) })}</span>
            <button type="button" data-action="undo-send" onClick={onUndoSend}>{t('mail.compose.undo')}</button>
          </>
        ) : reviewing ? null : (
          <>
            <button type="button" onClick={onSave} disabled={busy}>{t('mail.compose.save')}</button>
            <button type="submit" data-action={schedule?.sendAt ? 'schedule-send' : 'send'} disabled={busy || over}>
              {schedule?.sendAt ? t('mail.compose.schedule.send') : t('mail.compose.send')}
            </button>
            {schedule ? <SendLater schedule={schedule} disabled={busy} /> : null}
            {undoSeconds !== undefined && onUndoSecondsChange && !schedule?.sendAt ? (
              <>
                <label htmlFor="composer-undo">{t('mail.compose.undoWindow')}</label>
                <select id="composer-undo" value={undoSeconds} onChange={(e) => onUndoSecondsChange(Number(e.currentTarget.value))}>
                  {UNDO_SEND_CHOICES.map((s) => (
                    <option key={s} value={s}>{t('mail.compose.undoWindowOption', { seconds: String(s) })}</option>
                  ))}
                </select>
              </>
            ) : null}
          </>
        )}
      </div>
      <div aria-live="polite">
        {status.step === 'saved' && <p role="status">{t('mail.compose.saved')}</p>}
        {status.step === 'editing' && autosave ? <p role="status" data-autosave={autosave}>{t(`mail.compose.autosave.${autosave}`)}</p> : null}
        {holding && <p role="status">{t('mail.compose.holdingNote')}</p>}
        {status.step === 'undone' && <p role="status">{t('mail.compose.undone')}</p>}
        {status.step === 'queued' && <p role="status">{t('mail.compose.queued')}</p>}
        {status.step === 'scheduled' && (
          <p role="status" data-send-state="waiting_for_sync">{t('mail.compose.scheduled', { time: time(status.at) })}</p>
        )}
        {size?.state === 'near' && sizeParams && <p role="status" data-size="near">{t('mail.compose.size.near', sizeParams)}</p>}
        {status.step === 'error' && <p role="alert">{t(problemMessage(status.problem))}</p>}
      </div>
      {over && sizeParams ? <p role="alert" data-size="over">{t('mail.compose.size.over', sizeParams)}</p> : null}
    </form>
  );
}

/** What the workspace asks a composer before it closes it for another screen (P22.02). */
export interface ComposerHandle {
  /** The user changed something: then it is a draft, unless that one is gone. */
  changed(): boolean;
  /** The chosen time of "Send later"; it is not part of the draft. */
  sendAt(): Date | null;
}

export interface ComposerProps {
  handle?: RefObject<ComposerHandle | null>;
  /** The send time chosen before the composer was closed for another screen (P22.02). */
  sendAt?: Date | null;
  store: MailStoreCaller;
  accountId: string;
  /** Re-open an existing draft or pending send. */
  draft?: LocalDraft;
  /** P21.05: the ID of a new draft, when the caller wants to know it; omitted = `newId`. */
  draftId?: string;
  /** Fields of a new draft (an applied AI reply draft: subject and body; never recipients). */
  initial?: Partial<ComposerFields>;
  /** P13.06: the AI panel over the draft; omitted = no AI. */
  ai?: AiSource;
  /** ID source for a new draft and its attachments; default a UUIDv7 (backend IDs are UUIDv7, P16.04). */
  newId?: () => string;
  /** The send left the Undo Send hold (the runtime may dispatch it now). */
  onQueued?(draft: LocalDraft): void;
  /** The send is queued but held for the undo delay (P20.05): the runtime then sends it on time without this composer. */
  onHeld?(draft: LocalDraft): void;
  /** P12.02: the mailbox's own addresses; omitted = the store's `ownAddresses` (From of cached sent mail). */
  own?: readonly string[];
  /** P12.02: the original of a Reply all (recipients prefilled from it, previewed before sending). */
  replyAllOf?: OriginalAddresses;
  /** P12.02: the mailbox's message size limit in bytes, when known. */
  messageLimitBytes?: number;
  /** P12.02: Undo Send window in seconds; omitted = the device setting (default 10 s). */
  undoSendSeconds?: number;
  /** P12.01: Reply / Reply all / Forward of an original (recipients, subject and quoted history from it). */
  reply?: ReplyContext;
  /** P12.01: the mailbox signature; omitted = the device setting for this mailbox. */
  signature?: string;
  /**
   * P12.01: autosave after the user stops typing: the local draft, and with `api` (the backend's draft endpoints)
   * the provider draft too. Omitted = no autosave (Save draft only).
   */
  autosave?: {
    api?: AutosaveApi;
    organizationId?: string;
    online?: () => boolean;
    /** P21.05: this device keeps nothing after the page closes (a public computer): the composer says so. */
    temporary?: boolean;
  };
  /** P12.01: idle time before autosave (default 2 s). */
  autosaveDelayMs?: number;
  /**
   * P12.10: Send later, with the user's working hours for the suggestions (null = not set or not loaded); omitted =
   * no send-time choice. `now` is the clock (tests).
   */
  schedule?: { hours: WorkingHoursView | null; now?: () => Date };
  /** P12.20: the rich editor's loader and options (tests); omitted = the Lexical chunk with its defaults. */
  richEditor?: { load?: () => Promise<LexicalModule>; options?: RichEditorProps['options'] };
  /** P12.21: the sender addresses of a mailbox (`createAccountIdentities`); omitted = From is the own address. */
  senders?: SenderChoices;
  /** P21.07: the active mailboxes From offers, with the label the app shows for each; omitted = `accountId` only. */
  mailboxes?: readonly { accountId: string; label: string }[];
  /** P21.07: another mailbox was chosen: the draft goes on under this ID there. */
  onMoved?(to: { draftId: string; accountId: string }): void;
  /** P21.07: a moved draft is saved, and the one before it waits to be deleted at its provider. */
  onDiscarded?(): void;
}

const fieldsOf = (d?: LocalDraft): ComposerFields => {
  if (!d) return { to: '', cc: '', bcc: '', subject: '', body: '' };
  const base = {
    ...(d.raw ?? { to: d.to.join(', '), cc: d.cc.join(', '), bcc: (d.bcc ?? []).join(', ') }), subject: d.subject, body: d.body,
    ...(d.from ? { from: d.from } : {}),
  };
  if (d.html === undefined) return base;
  // A reopened rich draft: the editable document only; its signature and quoted history stay outside it.
  const html = splitComposed(d.html).html;
  return { ...base, html, body: htmlToText(html) };
};

function replyFields(original: OriginalAddresses, own: readonly string[]): Pick<ComposerFields, 'to' | 'cc'> {
  const r = replyAllRecipients(original, own);
  return { to: r.to.join(', '), cc: r.cc.join(', ') };
}

function prefillFields(reply: ReplyContext | undefined, replyAllOf: OriginalAddresses | undefined, own: readonly string[]) {
  if (reply) {
    const r = replyRecipients(reply, own);
    return { to: r.to.join(', '), cc: r.cc.join(', ') };
  }
  return replyAllOf ? replyFields(replyAllOf, own) : null;
}

function startStatus(draft?: LocalDraft): ComposerStatus {
  if (draft?.status !== 'pending_send') return { step: 'editing' };
  if (draft.sendAt) return { step: 'scheduled', at: Date.parse(draft.sendAt) };
  if (draft.sendAfter && holdRunning(draft, new Date().toISOString())) return { step: 'holding', until: Date.parse(draft.sendAfter) };
  return { step: 'queued' };
}

export function Composer({
  store, accountId: givenAccount, draft, draftId: givenId, initial, ai, newId = newDraftId, onQueued, onHeld, own: ownProp, replyAllOf, messageLimitBytes,
  undoSendSeconds: undoProp, reply, signature: signatureProp, autosave, autosaveDelayMs = AUTOSAVE_DELAY_MS, schedule,
  richEditor, senders, mailboxes, onMoved, onDiscarded, handle, sendAt: startSendAt = null,
}: ComposerProps) {
  const t = useT();
  const locale = useLocale();
  // A Reply all through `reply` is previewed like one through `replyAllOf` (P12.02 guards).
  const replyAllBase = replyAllOf ?? (reply?.mode === 'replyAll' ? reply.original : undefined);
  const [draftId, setDraftId] = useState(() => draft?.draftId ?? givenId ?? newId());
  const [startAccount] = useState(givenAccount);
  const [accountId, setAccountId] = useState(startAccount);
  /** The draft this composer writes now, known before the next render: what an earlier save reached is not this one's. */
  const writing = useRef(draftId);
  /** P21.07: the drafts this one was moved from; the next save that succeeds deletes them. */
  const movedFrom = useRef(new Set<string>());
  const [own, setOwn] = useState<readonly string[]>(() => ownProp ?? []);
  const [fields, setFields] = useState<ComposerFields>(() => {
    if (draft) return fieldsOf(draft);
    const base = { ...fieldsOf(), ...(reply ? { subject: replyFieldsSubject(reply) } : {}), ...initial };
    const pre = prefillFields(reply, replyAllOf, ownProp ?? []);
    return pre ? { ...base, ...pre } : base;
  });
  const prefill = useRef<Pick<ComposerFields, 'to' | 'cc'> | null>(
    (replyAllOf || (reply && reply.mode !== 'forward')) && !draft ? { to: fields.to, cc: fields.cc } : null);
  // The quoted history of a new reply or forward (a reopened draft already holds it in its text).
  const [quote] = useState<string>(() => {
    if (!reply || draft) return '';
    const o = reply.original;
    const at = Date.parse(o.receivedAt);
    const date = Number.isFinite(at)
      ? new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(at) : o.receivedAt;
    return quotedHistory(reply, {
      attribution: t('mail.compose.quote.attribution', { date, sender: o.sender }),
      forwarded: t('mail.compose.quote.forwardedHeader'),
      from: t('mail.compose.quote.from'), date: t('mail.compose.quote.date'), subject: t('mail.compose.subject'),
      to: t('mail.compose.to'), cc: t('mail.compose.cc'),
    });
  });
  // The signature part: a new message carries the mailbox signature; a reopened draft already holds its own.
  const [signature, setSignature] = useState(() => normalizeSignature(signatureProp ?? ''));
  const signatureOn = !draft;
  const [autosaveNote, setAutosaveNote] = useState<AutosaveNote | null>(() => (draft?.provider?.conflict ? 'conflict' : null));
  // P21.05: what the local draft keeps about the provider's copy; every provider save writes it back.
  const providerRevision = useRef<number | null>(draft?.provider?.revision ?? null);
  // P12.32: a lost upload the last autosave could not settle; the next autosave reads the draft first.
  const providerUnresolved = useRef(draft?.provider?.unresolved === true);
  // P12.36: that upload's file, kept here too because the user may remove it from the draft before it is settled.
  const providerLost = useRef<AutosaveResult['lost']>(draft?.provider?.lost);
  // P21.15: updates without an answer, settled before the next autosave writes.
  const providerLostSaves = useRef<AutosaveResult['lostSaves']>(draft?.provider?.lostSaves);
  const providerStopped = useRef(draft?.provider?.conflict === true);
  // P12 review r1: provider saves run one at a time (each starts from the revision and parts the one before it
  // reached); of the saves waiting for their turn only the newest runs.
  const providerTurn = useRef<Promise<void>>(Promise.resolve());
  const providerNewest = useRef(0);
  const providerSaved = useRef(draft?.provider);
  const providerParts = useRef(new Map<string, DraftAttachment['part']>());
  // P12 review r2: the save whose turn came during a send; it runs if the message comes back instead of being queued.
  const providerHeld = useRef<(() => Promise<void>) | null>(null);
  const dirty = useRef(false);
  // The user's changes, numbered as they happen; the state is the number of the last one this render shows.
  const changes = useRef(0);
  const [change, setChange] = useState(0);
  const changed = () => setChange(++changes.current);
  const edited = () => {
    dirty.current = true;
    changed();
  };
  /** The change the last finished local save has; null while one is on its way and after one failed. */
  const savedChange = useRef<number | null>(0);
  const openDrafts = useContext(OpenDraftsContext);
  /** The local save started last (a Save, a Send or an autosave), which may still fail. */
  const lastSave = useRef<Promise<unknown>>(Promise.resolve());
  const saveLocal = (input: Parameters<typeof saveDraft>[1]) => {
    const old = [...movedFrom.current];
    const saving = old.length ? moveDraft(store, old, input) : saveDraft(store, input);
    if (old.length) {
      saving.then(() => {
        old.forEach((id) => movedFrom.current.delete(id));
        onDiscarded?.();
      }, () => undefined);
    }
    lastSave.current = saving;
    savedChange.current = null;
    saving.then(() => {
      savedChange.current = change;
      openDrafts.changed();
    }, () => {
      savedChange.current = null;
    });
    return saving;
  };
  /** The files being read to be attached. */
  const reading = useRef<Promise<unknown>>(Promise.resolve());
  const savedSignature = useRef<string | null>(signatureProp === undefined ? null : normalizeSignature(signatureProp));
  /** P21.07: the user wrote this signature: it stays when the mailbox changes. */
  const signatureEdited = useRef(false);
  const [aiOpen, setAiOpen] = useState(false);
  const [undoBody, setUndoBody] = useState<string | null>(null);
  const [undoS, setUndoS] = useState(() => (undoProp === undefined ? UNDO_SEND_DEFAULT_S : undoSendSeconds(undoProp)));
  const [now, setNow] = useState(() => Date.now());
  const queuedDraft = useRef<LocalDraft | null>(draft?.status === 'pending_send' ? draft : null);
  const [status, setStatus] = useState<ComposerStatus>(() => startStatus(draft));
  const [sendAt, setSendAt] = useState<Date | null>(startSendAt);
  useImperativeHandle(handle, () => ({ changed: () => changes.current > 0, sendAt: () => sendAt }), [sendAt]);
  const clock = schedule?.now ?? (() => new Date());
  // P12.19: a reopened draft keeps its attachments; a new forward starts with every original attachment kept.
  const originalFiles = reply?.mode === 'forward' && !draft ? reply.original.attachments ?? [] : [];
  const [attachments, setAttachments] = useState<DraftAttachment[] | undefined>(() => {
    if (draft) return draft.attachments;
    if (!originalFiles.length) return undefined;
    return originalFiles.map((o) => ({ key: `original-${o.partId}`, name: o.filename, type: o.mimeType, size: o.size, original: o.partId }));
  });
  const [offered] = useState(originalFiles);
  // P12.20 rich text: what a reopened rich draft saved after its document (signature, quoted history), the inline
  // images by Content-ID, the document the editor shows, and the editor handle (flushed before a save or send).
  const [richTail, setRichTail] = useState(() => (draft?.html !== undefined ? splitComposed(draft.html).tail : ''));
  const [inline, setInline] = useState<Record<string, string>>(() => ({ ...(draft?.inline ?? {}) }));
  const [richDoc, setRichDoc] = useState(() => ({ html: fields.html ?? '', version: 0 }));
  const [richNotice, setRichNotice] = useState<RichNotice | null>(null);
  const richHandle = useRef<RichEditorHandle | null>(null);

  useEffect(() => {
    if (ownProp) return;
    let live = true;
    store.call('ownAddresses', accountId).then((a) => {
      if (!live || !a.length) return;
      setOwn(a);
      // A reply prefilled before the own addresses were known drops them, unless the user already edited it.
      const next = prefill.current ? prefillFields(reply, replyAllOf, a) : null;
      if (next && prefill.current) {
        const before = prefill.current;
        prefill.current = next;
        setFields((f) => (f.to === before.to && f.cc === before.cc ? { ...f, ...next } : f));
      }
    }, () => undefined);
    return () => {
      live = false;
    };
  }, [store, accountId, ownProp, replyAllOf, reply]);

  // P12.21, P21.07: the usable addresses of every mailbox; null = the member may not send from it.
  const [fromLists, setFromLists] = useState<ReadonlyMap<string, readonly SenderAddress[] | null>>(new Map());
  const asked = [...new Set([...(mailboxes ?? []).map((m) => m.accountId), startAccount])].join(' ');
  useEffect(() => {
    if (!senders) return;
    const ctl = new AbortController();
    for (const id of asked.split(' ')) {
      const put = (list: readonly SenderAddress[] | null) => {
        if (!ctl.signal.aborted) setFromLists((all) => new Map(all).set(id, list));
      };
      senders.list(id, ctl.signal).then((l) => put(fromChoices(l.addresses)), (e: unknown) => {
        if (mayNotSend(e)) put(null);
      });
    }
    return () => ctl.abort();
  }, [senders, asked]);

  useEffect(() => {
    if (signatureProp !== undefined || !signatureOn) return;
    let live = true;
    store.call('getSetting', signatureSetting(accountId))
      .then((v) => {
        if (!live) return;
        if (signatureEdited.current) return;
        const n = normalizeSignature(v);
        savedSignature.current = n;
        setSignature((s) => s || n);
      }, () => undefined);
    return () => {
      live = false;
    };
  }, [store, accountId, signatureProp, signatureOn]);

  useEffect(() => {
    if (undoProp !== undefined) return;
    let live = true;
    store.call('getSetting', UNDO_SEND_SETTING).then((v) => live && setUndoS(undoSendSeconds(v)), () => undefined);
    return () => {
      live = false;
    };
  }, [store, undoProp]);

  // The hold countdown; when it ends the send is the dispatcher's (onQueued kicks the runtime).
  const until = status.step === 'holding' ? status.until : null;
  const onQueuedRef = useRef(onQueued);
  useEffect(() => {
    onQueuedRef.current = onQueued;
  }, [onQueued]);
  useEffect(() => {
    if (until === null) return;
    const tick = () => {
      const n = Date.now();
      setNow(n);
      if (n >= until) {
        setStatus((s) => (s.step === 'holding' && s.until === until ? { step: 'queued' } : s));
        const d = queuedDraft.current;
        if (d) onQueuedRef.current?.(d);
      }
    };
    tick();
    const h = setInterval(tick, 250);
    return () => clearInterval(h);
  }, [until]);

  // A new document for the rich editor (switch to rich, AI apply or undo): the editor shows it, the fields follow it.
  const showRich = (html: string) => setRichDoc((d) => ({ html, version: d.version + 1 }));
  const setBody = (body: string) => {
    edited();
    setFields((f) => {
      if (f.html === undefined) return { ...f, body };
      const html = textToHtml(body);
      showRich(html);
      return { ...f, body, html };
    });
  };
  const applyAi = (a: AiApply) => {
    if (a.kind !== 'replace_draft') return;
    setUndoBody(a.previous);
    setBody(a.body);
    setStatus({ step: 'editing' });
  };
  const fail = (e: unknown) => setStatus({ step: 'error', problem: draftProblem(e) ?? 'failed' });
  const editing = status.step === 'editing';
  const autosaveOn = autosave !== undefined;
  const latest = useRef({ fields, signature, editing, status, attachments, inline, richTail });
  useEffect(() => {
    latest.current = { fields, signature, editing, status, attachments, inline, richTail };
  });
  // The saved body: the user's text, then (new messages) the signature, then the quoted history. A reopened rich draft
  // keeps what it saved after its document (P12.20).
  const bodyOf = (f: ComposerFields) => {
    if (f.html !== undefined && richTail) return composeBody({ text: f.body, quote: htmlToText(richTail) });
    return signatureOn || quote ? composeBody({ text: f.body, ...(signatureOn ? { signature } : {}), quote }) : f.body;
  };
  // P12.20: the composed HTML of a rich draft (document, then signature and quoted history outside it).
  // Event handlers and the autosave timer pass the latest tail and images (latest.current), a render its state.
  const htmlOf = (f: ComposerFields, tail: string): string | undefined => {
    if (f.html === undefined) return undefined;
    return tail ? outgoingHtml(f.html + tail) : composeHtml({ html: f.html, ...(signatureOn ? { signature } : {}), quote });
  };
  const richOf = (
    f: ComposerFields, tail: string, images: Readonly<Record<string, string>>,
  ): { html?: string; inline?: Record<string, string> } => {
    const html = htmlOf(f, tail);
    if (html === undefined) return {};
    const { parts } = inlineForSend(html, images);
    return { html, ...(Object.keys(parts).length ? { inline: parts } : {}) };
  };
  // The fields with the rich editor's pending change applied (before a save or send).
  const current = (): ComposerFields => {
    if (fields.html === undefined) return fields;
    const html = richHandle.current?.flush();
    return html == null ? fields : { ...fields, html, body: htmlToText(html) };
  };
  // P12.18: a reply or forward names its original (a reopened draft keeps the one it was saved with).
  const originalMessageId = reply?.original.messageId ?? draft?.originalMessageId;
  const inputOf = (f: ComposerFields) => ({
    draftId, accountId, ...(f.from ? { from: f.from } : {}), ...typedRecipients({ to: f.to, cc: f.cc, bcc: f.bcc ?? '' }),
    subject: f.subject, body: bodyOf(f), ...richOf(f, latest.current.richTail, latest.current.inline), ...(originalMessageId ? { originalMessageId } : {}),
    ...(latest.current.attachments !== undefined ? { attachments: latest.current.attachments } : {}),
  });
  // The signature setting is written on leaving its field, on save and with the autosave, never per keystroke.
  const persistSignature = () => {
    const clean = normalizeSignature(latest.current.signature);
    if (!signatureOn || clean === savedSignature.current) return;
    savedSignature.current = clean;
    void store.call('setSetting', signatureSetting(accountId), clean).catch(() => undefined);
  };
  const save = (f: ComposerFields = current()) => {
    persistSignature();
    return saveLocal(inputOf(f));
  };
  // P20.03: another tab takes the store over: what was typed becomes a plain local draft, an address still being typed
  // too (P21.05). It rejects when the text could not be saved, and the composer then
  // says so: nobody may close it (P20 review r1).
  const unsaved = () => {
    richHandle.current?.flush(); // a change the rich editor has not reported yet
    if (savedChange.current === null) return true;
    const { status: at } = latest.current;
    return savedChange.current !== changes.current && (at.step === 'review' || !isSending(at));
  };
  const open = useRef({ save: async (): Promise<void> => undefined, leave: async (): Promise<void> => undefined, unsaved });
  useEffect(() => {
    const saveOpen = async () => {
      if (!unsaved()) return;
      try {
        await save();
      } catch (e) {
        fail(e);
        throw e;
      }
    };
    // The composer goes away: posted in this turn, from what the editor holds now; a file picked just before is saved
    // in a second step, once it is read.
    const leave = async () => {
      if (!unsaved()) return;
      const input = inputOf(current());
      persistSignature();
      await saveLocal(input);
      await reading.current;
      const { attachments: files } = latest.current;
      if (files !== undefined && files !== input.attachments) await saveLocal({ ...input, attachments: files });
    };
    open.current = { save: saveOpen, leave, unsaved };
  });
  // P21.07: a moved draft is saved at once, so the one it came from is not in the way.
  useEffect(() => {
    if (autosaveOn && movedFrom.current.size > 0) save().catch(fail);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draftId]);
  useEffect(() => openDrafts.register({
    save: async () => {
      await reading.current;
      await lastSave.current.catch(() => undefined);
      await open.current.save();
    },
    unsaved: () => open.current.unsaved(),
  }), [openDrafts]);
  // P21.05: the last save. A layout effect: its cleanup runs while the editor below still holds its text, and posts the
  // save before anything can close the store. The draft is given back once every save of this composer has ended.
  const gone = useRef(false);
  useLayoutEffect(() => {
    gone.current = false;
    const release = openDrafts.own(draftId);
    const now = () => void open.current.save().catch(() => undefined);
    const hidden = () => {
      if (document.visibilityState === 'hidden') now();
    };
    document.addEventListener('visibilitychange', hidden);
    window.addEventListener('pagehide', now);
    return () => {
      document.removeEventListener('visibilitychange', hidden);
      window.removeEventListener('pagehide', now);
      gone.current = true;
      if (writing.current !== draftId) { // it goes on under another ID, which has its text
        void providerTurn.current.then(release, release);
        return;
      }
      void openDrafts.track(open.current.leave()).then(() => providerTurn.current).then(release, release);
    };
  }, [openDrafts, draftId]);
  // The runtime may be saving this draft since before it was opened: go on from what that save reached.
  useEffect(() => {
    const busy = openDrafts.busy(draftId);
    if (!busy) return;
    providerTurn.current = busy.then(() => store.call('getDraft', draftId)).then((d) => {
      if (!d?.provider) return;
      providerRevision.current = d.provider.revision;
      providerUnresolved.current = d.provider.unresolved === true;
      providerLost.current = d.provider.lost;
      providerLostSaves.current = d.provider.lostSaves;
      providerSaved.current = d.provider;
      providerParts.current = new Map(d.attachments?.map((a) => [a.key, a.part] as const));
      if (d.provider.conflict) {
        providerStopped.current = true;
        setAutosaveNote('conflict');
      }
    }).catch(() => undefined);
  }, [openDrafts, store, draftId]);
  const size: ComposerSize | null = messageLimitBytes
    ? (() => {
      const r = richOf(fields, richTail, inline);
      const bytes = estimateMessageBytes({
        subject: fields.subject, text: bodyOf(fields), ...(r.html !== undefined ? { html: r.html } : {}),
        ...(r.inline ? { inline: r.inline } : {}), attachments: attachmentSizes(attachments),
      });
      return { state: sizeState(bytes, messageLimitBytes), bytes, limit: messageLimitBytes };
    })()
    : null;
  /** The last press of Send and the change it was pressed at: what its save holds and its review lists. */
  const lastSend = useRef({ change: 0 });
  /** Stops a send whose draft changed after Send was pressed: nothing is queued, the user sends again. */
  const stoppedByChange = () => {
    if (changes.current === lastSend.current.change) return false;
    setStatus({ step: 'editing' });
    return true;
  };
  /** The draft goes on under another ID: the provider has none of it yet. */
  const writeAs = (id: string) => {
    writing.current = id;
    setDraftId(id);
    providerNewest.current++; // a save still waiting is of the draft before
    providerHeld.current = null;
    providerRevision.current = null;
    providerUnresolved.current = false;
    providerLost.current = undefined;
    providerLostSaves.current = undefined;
    providerSaved.current = undefined;
    providerParts.current = new Map();
    providerStopped.current = false;
    setAutosaveNote(null);
  };
  /** P21.07: From was changed; another mailbox takes the draft over under a new ID. */
  const sendAs = (to: string, from?: string) => {
    const { from: _drop, ...rest } = current();
    void _drop;
    const touched = draft !== undefined || changes.current > 0 || to === accountId;
    if (to !== accountId) {
      persistSignature();
      const id = newId();
      if (touched) movedFrom.current.add(draftId);
      writeAs(id);
      setAccountId(to);
      setOwn([]);
      prefill.current = null; // the recipients stay as they are
      setAttachments((cur) => cur?.map((a) => {
        const { part: _drop, ...file } = a;
        void _drop;
        return file;
      }));
      if (signatureProp === undefined && signatureOn) {
        savedSignature.current = signatureEdited.current ? normalizeSignature(signature) : '';
        if (!signatureEdited.current) setSignature('');
      }
      onMoved?.({ draftId: id, accountId: to });
    }
    setFields(from ? { ...rest, from } : rest);
    if (touched) edited();
    setStatus({ step: 'editing' });
  };
  const hold = () => {
    if (stoppedByChange()) return;
    if (sendAt && sendAt.getTime() <= clock().getTime()) {
      setStatus({ step: 'error', problem: 'bad_send_time' });
      return;
    }
    setStatus({ step: 'saving', send: true });
    queueSend(store, draftId, undoS * 1000, sendAt ?? undefined).then((d) => {
      queuedDraft.current = d;
      if (d.draftId !== draftId) {
        // This device's version of a draft in conflict went on as a draft of its own: the provider has none of it yet.
        writeAs(d.draftId);
      }
      openDrafts.changed();
      if (d.sendAt) {
        setStatus({ step: 'scheduled', at: Date.parse(d.sendAt) });
        onQueued?.(d);
        return;
      }
      const end = d.sendAfter ? Date.parse(d.sendAfter) : NaN;
      if (Number.isFinite(end) && end > Date.now()) {
        setStatus({ step: 'holding', until: end });
        onHeld?.(d);
      } else {
        setStatus({ step: 'queued' });
        onQueued?.(d);
      }
    }, fail);
  };
  // Autosave: once the user has stopped typing for the delay, the local draft and (when possible) the provider draft.
  const autosaveRef = useRef(autosave);
  useEffect(() => {
    autosaveRef.current = autosave;
  });
  useEffect(() => {
    if (!autosaveOn || !dirty.current || !editing) return;
    const h = setTimeout(() => {
      const { fields: f, editing: still } = latest.current;
      if (!still) return;
      persistSignature();
      let input;
      try {
        input = checkDraft(inputOf(f));
      } catch (e) {
        fail(e); // e.g. too large: said now, not once the text is gone
        return;
      }
      dirty.current = false;
      saveLocal(input).then((local) => {
        if (writing.current !== draftId) return; // moved to another mailbox meanwhile
        const turn = ++providerNewest.current;
        const stopped = providerStopped.current;
        const run = async () => {
          if (turn !== providerNewest.current) return; // a newer save is waiting and holds the later content
          if (providerStopped.current && !stopped) return; // stopped while this one waited: keep that note shown
          const src = autosaveRef.current;
          // P21.05: closed meanwhile, or an address is not finished: the draft waits on this device.
          if (gone.current) return;
          if (input.raw) {
            setAutosaveNote('local');
            return;
          }
          // Only a send holds a save back: after Save (or a failed one) this content is still due at the provider.
          const { status: at } = latest.current;
          if (!src?.api || providerStopped.current || isSending(at)) {
            if (src?.api && !providerStopped.current && !isQueued(at)) providerHeld.current = run;
            setAutosaveNote('local');
            return;
          }
          // The parts the save before this one placed, which the input was read too early to name.
          const files = input.attachments?.map((a) => {
            const part = providerParts.current.get(a.key);
            return part ? { ...a, part } : a;
          });
          const { api } = src;
          const before = providerSaved.current;
          const r = await openDrafts.exclusive(draftId, async () => {
            const done = await autosaveProviderDraft(api, { ...input, ...(files ? { attachments: files } : {}) }, providerRevision.current, {
              ...(src.organizationId === undefined ? {} : { organizationId: src.organizationId }),
              ...(src.online ? { online: src.online() } : {}),
              unresolved: providerUnresolved.current,
              lost: providerLost.current,
              lostSaves: providerLostSaves.current,
            });
            const reached = providerState(done, local?.edit ?? 0, before);
            if (writing.current === draftId) providerSaved.current = reached;
            await store.call('recordDraftProvider', draftId, reached, done.attachments ?? []).catch(() => undefined);
            openDrafts.changed();
            return done;
          });
          if (writing.current !== draftId) return; // the copy of the draft before; it goes with it
          providerRevision.current = r.revision;
          providerUnresolved.current = r.unresolved === true;
          providerLost.current = r.lost;
          providerLostSaves.current = r.lostSaves;
          // Where the provider draft now holds each file (kept for the next save, so it is not uploaded again).
          const placed = r.attachments;
          if (placed) {
            const at = new Map(placed.map((a) => [a.key, a.part] as const));
            providerParts.current = at;
            setAttachments((cur) => cur?.map((a) => {
              const part = at.get(a.key);
              return part ? { ...a, part } : a;
            }));
          }
          if (r.outcome === 'conflict' || r.outcome === 'held') providerStopped.current = true;
          setAutosaveNote(r.outcome);
        };
        providerTurn.current = providerTurn.current.then(run).catch(() => undefined);
      }, () => {
        dirty.current = true;
      });
    }, autosaveDelayMs);
    return () => clearTimeout(h);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fields, signature, editing, autosaveOn, autosaveDelayMs, store, attachments, inline]);

  // P21.12: who can be suggested as a recipient, read once per composer, when a recipient field takes the focus
  const [people, setPeople] = useState(NOBODY);
  const peopleRead = useRef(false);
  const readPeople = () => {
    if (peopleRead.current) return;
    peopleRead.current = true;
    store.call('recipientBook').then((book) => setPeople(indexRecipients(book)), () => {
      peopleRead.current = false;
    });
  };

  const sending = isSending(status);
  const dispatched = isQueued(status);
  useEffect(() => {
    if (dispatched) providerHeld.current = null;
    const held = providerHeld.current;
    if (sending || !held) return;
    providerHeld.current = null;
    providerTurn.current = providerTurn.current.then(held).catch(() => undefined);
  }, [sending, dispatched]);

  const queued = status.step === 'queued' || status.step === 'holding' || status.step === 'scheduled';
  const schedNow = clock();
  const offers = mailboxes?.some((m) => m.accountId === accountId) ? mailboxes : [{ accountId, label: own[0] ?? '' }, ...(mailboxes ?? [])];
  const fromMailboxes = offers.flatMap((m) => {
    const list = fromLists.get(m.accountId);
    return list === null && m.accountId !== accountId ? [] : [{ ...m, senders: list ?? [] }];
  });
  const senderKnown = fromMailboxes.some((m) => m.accountId === accountId && (m.senders.length > 0 || m.label !== ''));
  return (
    <>
    <ComposerView
      fields={fields}
      status={status}
      people={people}
      onPeopleNeeded={readPeople}
      {...(senderKnown ? {
        from: { mailboxes: fromMailboxes, accountId, pinned: attachments?.some((a) => a.original !== undefined) === true, onChoose: sendAs },
      } : {})}
      {...(schedule ? {
        schedule: {
          suggestions: sendTimeSuggestions(schedNow, schedule.hours),
          sendAt,
          now: schedNow,
          onChoose: (at: Date | null) => {
            setSendAt(at);
            setStatus({ step: 'editing' });
          },
        },
      } : {})}
      mode={reply?.mode ?? 'new'}
      quote={richTail ? htmlToText(richTail) : quote}
      rich={{
        on: fields.html !== undefined,
        doc: richDoc,
        inline,
        notice: richNotice,
        handle: richHandle,
        ...(richEditor?.load ? { load: richEditor.load } : {}),
        ...(richEditor?.options ? { options: richEditor.options } : {}),
        onToggle: (on) => {
          edited();
          setRichNotice(null);
          setStatus({ step: 'editing' });
          if (on) {
            const html = textToHtml(fields.body);
            showRich(html);
            setFields((f) => ({ ...f, html }));
            return;
          }
          // Back to plain text: the text stays (a reopened draft's signature and quote become part of it).
          const html = richHandle.current?.flush() ?? fields.html ?? '';
          const text = htmlToText(html);
          const body = richTail ? composeBody({ text, quote: htmlToText(richTail) }) : text;
          setRichTail('');
          setFields((f) => {
            const { html: _drop, ...rest } = f;
            void _drop;
            return { ...rest, body };
          });
        },
        onHtml: (html) => {
          edited();
          setUndoBody(null);
          setFields((f) => (f.html === undefined ? f : { ...f, html, body: htmlToText(html) }));
          setStatus((s) => (s.step === 'saved' || s.step === 'undone' || s.step === 'error' ? { step: 'editing' } : s));
        },
        onInline: (parts, report) => {
          if (Object.keys(parts).length) {
            edited();
            setInline((cur) => ({ ...cur, ...parts }));
          }
          setRichNotice(report.remoteDropped ? 'remoteDropped' : report.imagesRefused ? 'imageRefused' : null);
        },
      }}
      attachments={{
        list: attachments ?? [],
        ...(offered.length ? { original: offered, originalAway: accountId !== startAccount } : {}),
        ...(reply?.mode === 'forward' && !draft && reply.original.attachmentsUnknown ? { originalUnknown: true } : {}),
        onAdd: (files) => {
          changed(); // picked: unsaved from here on, not only once the files are read
          const added = Promise.all(files.map((f) => attachFile(f, newId()))).then((read) => {
            const next = checkAttachments([...(latest.current.attachments ?? []), ...read]);
            latest.current = { ...latest.current, attachments: next }; // also for the last save of a closed composer
            edited();
            setAttachments(next);
            setStatus({ step: 'editing' });
          }).catch((e: unknown) => {
            setStatus({ step: 'error', problem: e instanceof DraftError ? e.problem : 'bad_attachment' });
          });
          reading.current = Promise.all([reading.current, added]);
        },
        onRemove: (key) => {
          edited();
          setAttachments((cur) => cur?.filter((a) => a.key !== key));
          setStatus({ step: 'editing' });
        },
        onKeepOriginal: (partId, keep) => {
          const o = offered.find((x) => x.partId === partId);
          if (!o) return;
          edited();
          setAttachments((cur) => {
            const rest = (cur ?? []).filter((a) => a.original !== partId);
            return keep
              ? [...rest, { key: `original-${partId}`, name: o.filename, type: o.mimeType, size: o.size, original: partId }]
              : rest;
          });
          setStatus({ step: 'editing' });
        },
      }}
      autosave={autosaveNote}
      temporary={autosave?.temporary === true}
      {...(signatureOn ? {
        signature: {
          value: signature,
          onChange: (v: string) => {
            signatureEdited.current = true;
            setSignature(v);
            edited();
          },
          onCommit: persistSignature,
        },
      } : {})}
      now={now}
      size={size}
      undoSeconds={undoS}
      onUndoSecondsChange={(s) => {
        const v = undoSendSeconds(s);
        setUndoS(v);
        void store.call('setSetting', UNDO_SEND_SETTING, v).catch(() => undefined);
      }}
      onChange={(f) => {
        if (f.body !== fields.body) setUndoBody(null);
        edited();
        setFields(f);
        setStatus({ step: 'editing' });
      }}
      onSave={() => {
        setStatus({ step: 'saving' });
        save().then(() => setStatus({ step: 'saved' }), fail);
      }}
      onSend={() => {
        if (size?.state === 'over') return;
        const f = current();
        const html = htmlOf(f, richTail);
        // An image the document shows but the draft does not hold is refused before anything is queued.
        if (html !== undefined && inlineForSend(html, inline).missing.length) {
          setRichNotice('missingImage');
          setStatus({ step: 'error', problem: 'bad_attachment' });
          return;
        }
        // A change can reopen the composer while this save runs. Once Send is pressed again, only that send counts.
        const send = { change: changes.current };
        lastSend.current = send;
        setStatus({ step: 'saving', send: true });
        save(f).then(() => {
          if (lastSend.current !== send || stoppedByChange()) return;
          try {
            checkSendable(inputOf(f)); // an unfinished address is kept with the draft, never sent to
          } catch (e) {
            fail(e);
            return;
          }
          const review = sendReview({
            to: parseRecipients(fields.to), cc: parseRecipients(fields.cc), bcc: parseRecipients(fields.bcc ?? ''),
          }, {
            own, ...(replyAllBase ? { replyAllOf: replyAllBase } : {}),
          });
          if (review) setStatus({ step: 'review', review });
          else hold();
        }, (e: unknown) => {
          if (lastSend.current === send) fail(e);
        });
      }}
      onConfirmSend={hold}
      onBackToEdit={() => setStatus({ step: 'editing' })}
      onUndoSend={() => {
        cancelSend(store, draftId).then(() => {
          queuedDraft.current = null;
          openDrafts.changed();
          setStatus({ step: 'undone' });
        }, fail);
      }}
      onCancelSend={() => {
        cancelSend(store, draftId).then(() => {
          queuedDraft.current = null;
          openDrafts.changed();
          setStatus({ step: 'editing' });
        }, fail);
      }}
    />
    {ai && !queued ? (
      <div className="composer-ai">
        <button type="button" data-action="ai-toggle" aria-expanded={aiOpen} onClick={() => setAiOpen((o) => !o)}>{t('ai.open')}</button>
        {undoBody !== null ? (
          <button type="button" data-action="ai-undo" onClick={() => {
            setBody(undoBody);
            setUndoBody(null);
            setStatus({ step: 'editing' });
          }}>{t('ai.undo')}</button>
        ) : null}
        {aiOpen ? (
          <AiPanel source={ai} subject={{ kind: 'draft', accountId, draftText: fields.body }} currentDraft={fields.body} onApply={applyAi} />
        ) : null}
      </div>
    ) : null}
    </>
  );
}
