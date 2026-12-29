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
// "Send later" (P22.05: a menu beside Send): the start of working hours when now is outside them, tomorrow and next week at the start of the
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
// P22.05: every finished recipient is a chip; the fields stay strings, and `Name <address>` is stored as the address alone.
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
// P22.05 (docs/development/live-mvp/p22-design.md): a head with the title, the save state and the size buttons; rows with one
// label column; the text, which grows with the window; notices and one action bar at the lower end. The composer stands
// beside the message: the workspace decides its frame (`window`), the composer asks for room when the review or its rows need
// it. Minimized it stays mounted, inert behind a bar with its subject. The undo delay is chosen in Settings.
// P20.14: a send is of the draft as it was when Send was pressed, which is what the review lists: the fields are
// read-only from then on, and a change that still arrives (a file that was being read, an AI apply or undo) stops the
// send and leaves the composer in editing. So a save for another tab never changes who a reviewed send goes to.
// P22.15: an answer opens at once, with `rest` still being read: who it goes to, the quoted text and a forward's files join
// what was typed meanwhile, and Send waits for them. Closed before that, its draft gets them all the same, unless it was opened,
// changed or deleted since. Enter in a field never sends; in the subject it goes on to the text.
// P22.16: storing a large file takes seconds: Send says that it works, and the time to undo starts after that.
// P22.18: the draft keeps how it answers (`answers`), so an answer that is undone or opened again has its form; its quoted text is part
// of its text then. The addresses the mailbox sends from are the user's own too: Reply all leaves them out.
// P22.36: a mailbox without a name for its recipients asks for one under From, once: a name, "Not now" and a sent message are
// answers. Send in a message nobody changed is checked before it is saved, so it leaves no empty draft.
// P22.44: Send pressed while the original is read is remembered (`waiting`): the fields are read-only from then on, and the
// message goes the usual way once the original is in it, minimized too; without the files of a forward the user is asked first (P22
// review r1). The bar of a minimized one says that it was not sent.
import { type ClipboardEvent, type FormEvent, type KeyboardEvent, type MutableRefObject, type ReactNode, type RefObject, useContext, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { DateTimeFields, type DateTimeValue } from '../../design/controls/DateTimeFields';
import { Dialog } from '../../design/controls/Dialog';
import { IconButton } from '../../design/controls/IconButton';
import { Menu } from '../../design/controls/Menu';
import { Notice } from '../../design/controls/Notice';
import { Icon } from '../../design/Icon';
import { check, x as cross } from '../../design/icons/entry';
import { bold, calendar, calendarClock, chevronDown, clock, ellipsis, fileText, italic, list as listIcon, maximize2, minus, paperclip, send as sendIcon, sun, trash2, wifiOff } from '../../design/icons/mail';
import { type EditorState, type LexicalModule, type PendingFormat, RICH_LABEL, type RichEditorHandle, type RichEditorProps, type RichFormat, RichTextArea } from './RichEditor';
import { composeHtml, htmlToText, splitComposed, textToHtml } from '../../composer/richText';
import { AiPanel } from '../ai/AiPanel';
import type { AiApply, AiSource } from '../ai/aiPanel';
import { type OriginalAddresses, type SendReview, replyAllRecipients, sendReview } from '../../composer/guards';
import { type PasteResult, inlineForSend, outgoingHtml, sanitizePlainPaste } from '../../composer/paste';
import { AUTOSAVE_DELAY_MS, type AutosaveApi, type AutosaveOutcome, type AutosaveResult, autosaveProviderDraft, providerState, retrySoon } from '../../composer/autosave';
import {
  type ReplyContext, composeBody, normalizeSignature, quotedHistory, replyFieldsSubject, replyRecipients, signatureSetting,
} from '../../composer/reply';
import { type SuggestedSendTime, sendTimeSuggestions } from '../../composer/schedule';
import { formatSize } from './formatSize';
import { estimateMessageBytes, megabytes, sizeState, type SizeState } from '../../composer/size';
import { attachFile, attachmentSizes } from '../../composer/attachments';
import { customTime, localFields, shortTime } from '../reminders/reminderTime';
import { useOffline } from './SyncHealth';
import { sendFailure } from './unsent';
import type { WorkingHoursView } from '../../sync/reminders';
import type { SenderAddress } from '../../generated/api';
import { MAX_SENDER_NAME, type SenderChoices, type SenderProblem, fromChoices, mayNotSend, nameProblem } from '../settings/senderAliases';
import { type RecipientIndex, bareRecipients, indexRecipients } from '../../composer/recipients';
import { RecipientField } from './RecipientField';
import { FromField, type FromFieldProps } from './FromField';
import { UNDO_SEND_DEFAULT_S, UNDO_SEND_SETTING, secondsLeft, undoSendSeconds } from '../../composer/undoSend';
import { newDraftId } from '../../composer/draftId';
import { type OpenDrafts, OpenDraftsContext } from '../../composer/openDrafts';
import { useLocale, useT } from '../../i18n/I18nProvider';
import type { MessageKey } from '../../i18n';
import {
  type DraftAttachment, type DraftProblem, type LocalDraft, DraftError, checkAttachments, checkDraft, checkSendable, holdRunning, parseRecipients, typedRecipients,
} from '../../store/drafts';
import { nameAskedSetting } from '../../store/mailboxes';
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
  /** P22.44: Send was pressed before the original was here: it goes on by itself then. Nothing is queued yet. */
  | { readonly step: 'waiting' }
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
  /** P22.05: where the composer stands and the buttons that change it; omitted = it stands alone. */
  window?: ComposerWindow | null;
  /** P22.05: the send this draft was before, when it did not go through. */
  failure?: FailedSend | null;
  /** P13.06: the AI panel, under the text. */
  extra?: ReactNode;
  /** P12.01: what the composer answers (title). */
  mode?: ReplyContext['mode'] | 'new';
  /** P12.01: quoted history, read-only and outside the editable text. */
  quote?: string;
  /** P12.01: the mailbox signature and its change; omitted = no signature part. */
  signature?: { value: string; onChange(value: string): void; onCommit?(): void };
  /** P12.01: last autosave result. */
  autosave?: AutosaveNote | null;
  /** P22.05: the composer saves by itself; false = it offers "Save draft". */
  autosaves?: boolean;
  /** P12.10: Send later — the suggested times, the chosen one (null = send now) and its change. */
  schedule?: ComposerSchedule;
  /** P12.19: the draft's attachments and their changes; omitted = no attachment controls. */
  attachments?: ComposerAttachments;
  /** P12.20: rich text (the format switch and the editor); omitted = plain text only. */
  rich?: ComposerRich;
  /** P21.07: the mailboxes and addresses From offers; omitted = no From (nothing is known about the sender). */
  from?: Pick<FromFieldProps, 'mailboxes' | 'accountId' | 'pinned' | 'onChoose'>;
  /** P22.36: recipients see no name and nobody was asked for one yet; omitted = no question. */
  senderName?: SenderNameQuestion;
  /** P21.12: the people To, Cc and Bcc suggest; omitted = none. */
  people?: readonly RecipientIndex[];
  /** A recipient field took the focus: `people` is needed. */
  onPeopleNeeded?(): void;
  /** P21.05: a public computer: drafts are not kept here. */
  temporary?: boolean;
  /** P22.15: the original is still being read: Send waits for it. */
  waiting?: boolean;
}

const NOBODY: readonly RecipientIndex[] = [];

export interface SenderNameQuestion {
  value: string;
  busy: boolean;
  problem: SenderProblem | 'bad_name' | null;
  onChange(name: string): void;
  onSave(): void;
  onLater(): void;
}

type NameTry = Pick<SenderNameQuestion, 'value' | 'busy' | 'problem'>;
const NO_NAME: NameTry = { value: '', busy: false, problem: null };

/** The name recipients see, asked for in a row under From (P22.36). */
function SenderNameRow({ q, locked }: { q: SenderNameQuestion; locked: boolean }) {
  const t = useT();
  const off = locked || q.busy;
  return (
    <div className="composer-row" data-field="sender-name">
      <label htmlFor="composer-sender-name">{t('settings.senders.name')}</label>
      <input id="composer-sender-name" type="text" autoComplete="name" dir="auto" maxLength={MAX_SENDER_NAME} value={q.value} readOnly={off}
        {...(q.problem ? { 'aria-describedby': 'composer-sender-name-problem' } : {})}
        onChange={(e) => q.onChange(e.currentTarget.value)}
        onKeyDown={(e) => {
          if (e.key !== 'Enter' || e.ctrlKey || e.metaKey || e.nativeEvent.isComposing) return;
          e.preventDefault();
          if (!off && q.value.trim() !== '') q.onSave();
        }} />
      <button type="button" className="btn btn-link" data-action="sender-name" disabled={off || q.value.trim() === ''} onClick={q.onSave}>{t('settings.senders.name.save')}</button>
      <button type="button" className="btn btn-link" data-action="sender-name-later" disabled={off} onClick={q.onLater}>{t('mail.compose.senderName.later')}</button>
      {q.problem ? <p id="composer-sender-name-problem" role="alert" className="field-hint">{t(`settings.senders.problem.${q.problem}`)}</p> : null}
    </div>
  );
}

/** `window`: at the lower end of the reader pane; `reply`: its lower half; `full`: all of it; `min`: a bar with the subject. */
export type ComposerFrame = 'window' | 'reply' | 'full' | 'min';

/** Why a message is back in the composer: it was not sent, or nobody knows. */
export type FailedSend = Pick<LocalDraft, 'resultCode'> & { status: 'failed' | 'unknown' };

export interface ComposerWindow {
  frame: ComposerFrame;
  /** One pane: Send stands beside Close in the head and the send times in the bar, so that no keyboard of a phone hides them. */
  phone?: boolean;
  /** Absent = there is nothing beside it to look at (one pane). */
  onMinimize?: (() => void) | undefined;
  onOpen(): void;
  /** Makes it cover the pane, or gives it its size back; absent = it has no other size. */
  onResize?: (() => void) | undefined;
  /** Saves and closes. */
  onClose(): void;
  /** Closes and deletes the draft. */
  onDelete(): void;
  /** The review is open, or the rows leave too little room for the text: a reply then gets more. */
  onRoom(needed: boolean): void;
}

/** A reply is written in this part of the pane (composer.ts). */
const REPLY_SHARE = 0.52;
/** Less room for the text than this, and a reply gets the size of a window. */
const MIN_TEXT_PX = 128;

/** Whether what stands above and below the text leaves too little of a reply for it. Its answer does not depend on the size now. */
function useCramped(form: RefObject<HTMLFormElement | null>): boolean {
  const [cramped, setCramped] = useState(false);
  useEffect(() => {
    const el = form.current;
    const pane = el?.parentElement;
    if (!el || !pane || typeof ResizeObserver === 'undefined') return undefined;
    const fixed = [...el.querySelectorAll<HTMLElement>('.composer-head, .composer-rows, .composer-foot')];
    const watch = new ResizeObserver(() => {
      if (pane.clientHeight === 0 || el.offsetHeight === 0) return; // minimized: nothing to measure
      setCramped(pane.clientHeight * REPLY_SHARE - fixed.reduce((sum, x) => sum + x.offsetHeight, 0) < MIN_TEXT_PX);
    });
    for (const x of [pane, ...fixed]) watch.observe(x);
    return () => watch.disconnect();
  }, [form]);
  return cramped;
}

const NO_FORMAT: ReadonlySet<RichFormat> = new Set();

export type RichNotice = 'remoteDropped' | 'imageRefused' | 'missingImage';

export interface ComposerRich {
  /** Whether the draft is rich text. */
  on: boolean;
  /** The document the editor shows (a new version replaces it). */
  doc: { html: string; version: number };
  inline: Readonly<Record<string, string>>;
  notice: RichNotice | null;
  /** Whether the editor is there. */
  state: EditorState;
  onState(state: EditorState): void;
  /** What the first formatting command asked for before the editor was there. */
  pending: MutableRefObject<PendingFormat | null>;
  /** Makes the text rich and applies `first` to it. */
  onFormat(first: PendingFormat): void;
  /** The formats of the selection. */
  active: ReadonlySet<RichFormat>;
  onActive(on: ReadonlySet<RichFormat>): void;
  onToggle(on: boolean): void;
  onHtml(html: string): void;
  onInline(parts: Record<string, string>, report: PasteResult): void;
  handle?: MutableRefObject<RichEditorHandle | null>;
  load?: () => Promise<LexicalModule>;
  options?: RichEditorProps['options'];
}

const FORMAT_KEYS: Readonly<Record<string, RichFormat>> = { b: 'bold', i: 'italic', u: 'underline' };

/** Ctrl or Cmd with B, I or U in a plain text: the command of the button. The rich editor knows these keys itself. */
function formatKey(e: KeyboardEvent<HTMLTextAreaElement>, rich: ComposerRich | undefined, locked: boolean) {
  const format = FORMAT_KEYS[e.key.toLowerCase()];
  if (!format || !rich || locked || e.ctrlKey === e.metaKey || e.altKey || e.shiftKey || e.nativeEvent.isComposing) return;
  e.preventDefault();
  rich.onFormat({ format, start: e.currentTarget.selectionStart, end: e.currentTarget.selectionEnd });
}

/** Bold, italic and lists beside Send; the rest and the switch to plain text in a menu. */
function FormatTools({ rich, disabled, body }: { rich: ComposerRich; disabled: boolean; body: RefObject<HTMLTextAreaElement | null> }) {
  const t = useT();
  const more = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const off = disabled || (rich.on && rich.state === 'failed');
  const on = (format: RichFormat) => rich.on && rich.active.has(format);
  const run = (format: RichFormat) => {
    if (rich.on) {
      rich.handle?.current?.run(format);
      return;
    }
    // the first command makes the text rich, and applies to what is selected
    const at = body.current;
    rich.onFormat({ format, start: at?.selectionStart ?? 0, end: at?.selectionEnd ?? 0 });
  };
  const tool = (format: RichFormat, icon: typeof bold) => (
    <IconButton icon={icon} tooltip="up" data-rich={format} label={t(RICH_LABEL[format])} pressed={on(format)} disabled={off} onMouseDown={(e) => e.preventDefault()} onClick={() => run(format)} />
  );
  const entry = (format: RichFormat) => ({ key: format, label: t(RICH_LABEL[format]), toggled: on(format), disabled: off, data: { 'data-rich': format }, onSelect: () => run(format) });
  const kind = (to: boolean) => ({
    key: to ? 'rich' : 'plain', label: t(to ? 'mail.compose.format.rich' : 'mail.compose.format.plain'), checked: rich.on === to, disabled,
    data: { 'data-action': to ? 'format-rich' : 'format-plain' }, onSelect: () => {
      if (rich.on !== to) rich.onToggle(to);
    },
  });
  return (
    <span className="composer-format" role="group" aria-label={t('mail.compose.rich.toolbar')} data-part="format">
      {tool('bold', bold)}
      {tool('italic', italic)}
      {tool('bullets', listIcon)}
      <span className="menu-layer">
        <IconButton ref={more} icon={ellipsis} tooltip="up" data-action="format-more" label={t('mail.compose.formatMore')} disabled={disabled} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)} />
        <Menu open={open} onClose={() => setOpen(false)} opener={more} placement="up" label={t('mail.compose.formatMore')}
          entries={[entry('underline'), entry('numbers'), entry('quote'), 'separator', kind(true), kind(false)]} />
      </span>
    </span>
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
 * The attached files (removable) and a forward's original attachments to keep (P12.19). A reopened
 * forward draft has no offer list, so the original parts it still keeps are listed with the files, each removable
 * (P12.26): nothing the draft carries is hidden.
 */
function AttachmentCards({ a, locked }: { a: ComposerAttachments; locked: boolean }) {
  const t = useT();
  const locale = useLocale();
  const kept = new Set(a.list.flatMap((x) => (x.original !== undefined ? [x.original] : [])));
  const offered = new Set((a.original ?? []).map((o) => o.partId));
  const files = a.list.filter((x) => x.original === undefined || !offered.has(x.original));
  // Under a long text a new file is out of sight: it is shown, and the focus stays where it is (P22.18).
  const last = useRef<HTMLLIElement>(null);
  const added = files.filter((f) => f.original === undefined).length;
  const before = useRef(added);
  useEffect(() => {
    if (added > before.current) last.current?.scrollIntoView?.({ block: 'nearest' });
    before.current = added;
  }, [added]);
  if (!a.originalUnknown && !a.original?.length && !files.length) return null;
  const about = (name: string, size: number) => (
    <span className="attachment-text">
      <span className="attachment-name" dir="auto" title={name}>{name}</span>
      <span className="attachment-meta">{formatSize(size, locale)}</span>
    </span>
  );
  return (
    <fieldset className="composer-attachments" data-part="attachments">
      <legend className="visually-hidden">{t('mail.compose.attachments')}</legend>
      {a.originalUnknown ? <Notice tone="warning" role="alert">{t('mail.compose.attachments.originalUnknown')}</Notice> : null}
      {a.original?.length ? (
        <ul className="attachment-list composer-attachments-original" aria-label={t('mail.compose.attachments.original')}>
          {a.original.map((o) => (
            <li key={o.partId} className="attachment">
              <label className="attachment-open">
                <input type="checkbox" className="checkbox" data-original-part={o.partId} checked={kept.has(o.partId)} disabled={locked || a.originalAway === true}
                  onChange={(e) => a.onKeepOriginal(o.partId, e.currentTarget.checked)} />
                {about(o.filename, o.size)}
              </label>
            </li>
          ))}
        </ul>
      ) : null}
      {files.length ? (
        <ul className="attachment-list composer-attachments-files">
          {files.map((f, i) => (
            <li key={f.key} ref={i === files.length - 1 ? last : undefined} className="attachment" data-attachment={f.key}>
              <span className="attachment-open"><Icon of={fileText} />{about(f.name, f.size)}</span>
              <IconButton icon={cross} data-action="remove-attachment" disabled={locked} tooltip="end" onClick={() => a.onRemove(f.key)} label={t('mail.compose.attachments.remove', { name: f.name })} />
            </li>
          ))}
        </ul>
      ) : null}
    </fieldset>
  );
}

function AttachButton({ a, locked }: { a: ComposerAttachments; locked: boolean }) {
  const t = useT();
  const input = useRef<HTMLInputElement>(null);
  return (
    <>
      <input ref={input} id="composer-attach" type="file" multiple hidden disabled={locked}
        onChange={(e) => {
          const picked = Array.from(e.currentTarget.files ?? []);
          e.currentTarget.value = '';
          if (picked.length) a.onAdd(picked);
        }} />
      <IconButton icon={paperclip} tooltip="up" data-action="attach" label={t('mail.compose.attachments.add')} disabled={locked} onClick={() => input.current?.click()} />
    </>
  );
}

export interface ComposerSchedule {
  suggestions: readonly SuggestedSendTime[];
  sendAt: Date | null;
  now: Date;
  onChoose(at: Date | null): void;
}

function useTimeText(dateStyle: 'medium' | 'full' = 'medium') {
  const locale = useLocale();
  return (at: Date | number) => new Intl.DateTimeFormat(locale, { dateStyle, timeStyle: 'short' }).format(at);
}

const SEND_TIME_ICON = { workStart: clock, tomorrow: sun, nextWeek: calendar } as const;

/** The arrow beside Send, on a phone a button of the bar: suggested times, each with its real time on this device, and the way to any other (P22.05). A choice sends nothing. */
function SendLater({ schedule, disabled, alone, onPick }: { schedule: ComposerSchedule; disabled: boolean; alone: boolean; onPick(): void }) {
  const t = useT();
  const locale = useLocale();
  const opener = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  return (
    <span className="menu-layer">
      {alone ? <IconButton ref={opener} icon={calendarClock} tooltip="up" data-action="schedule-open" disabled={disabled} label={t('mail.compose.schedule.open')} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)} />
        : <button ref={opener} type="button" className="btn btn-primary" data-action="schedule-open" disabled={disabled} aria-label={t('mail.compose.schedule.open')} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}><Icon of={chevronDown} small /></button>}
      <Menu open={open} onClose={() => setOpen(false)} opener={opener} placement="up" label={t('mail.compose.schedule.open')} entries={[
        ...schedule.suggestions.map((s) => ({
          key: s.kind, label: t(`mail.compose.schedule.${s.kind}`), detail: shortTime(s.at, schedule.now, locale), icon: SEND_TIME_ICON[s.kind], data: { 'data-send-time': s.kind }, onSelect: () => schedule.onChoose(s.at),
        })),
        'separator',
        { key: 'custom', label: t('reminders.picker.custom'), icon: calendarClock, data: { 'data-action': 'schedule-pick' }, onSelect: onPick },
      ]} />
    </span>
  );
}

/** Any other time, in the device's time zone. The sentence says the time that counts: a clock change can move it. */
function SendTimeDialog({ schedule, onClose }: { schedule: ComposerSchedule; onClose(): void }) {
  const t = useT();
  const time = useTimeText('full');
  const first = schedule.sendAt ?? schedule.suggestions[0]?.at ?? schedule.now;
  const [value, setValue] = useState<DateTimeValue>(() => localFields(first));
  const at = customTime(`${value.date}T${value.clock}`, schedule.now);
  const past = at === null && value.date !== '' && value.clock !== '';
  return (
    <Dialog className="reminder-dialog" title={t('time.sendTitle')} onClose={onClose} actions={(
      <>
        <button type="button" className="btn btn-secondary" data-action="schedule-cancel" onClick={onClose}>{t('mail.attachments.cancel')}</button>
        <button type="button" className="btn btn-primary" data-action="send-at-custom" disabled={at === null} onClick={() => {
          if (!at) return;
          onClose();
          schedule.onChoose(at);
        }}>{t('mail.compose.schedule.set')}</button>
      </>
    )}>
      <DateTimeFields id="composer-send" value={value} onChange={setValue} min={localFields(schedule.now).date} {...(past ? { error: t('reminders.picker.pastTime') } : {})} />
      <p role="status">{at ? t('time.sends', { time: time(at) }) : null}</p>
    </Dialog>
  );
}

/** What the last autosave did: the local draft only, or the provider draft too, or why not. */
export type AutosaveNote = 'local' | 'tooLarge' | AutosaveOutcome;

const TITLE: Record<NonNullable<ComposerViewProps['mode']>, MessageKey> = {
  new: 'mail.compose.new', reply: 'mail.compose.title.reply', replyAll: 'mail.compose.title.replyAll', forward: 'mail.compose.title.forward',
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

function Review({ review, sendAt, onConfirm, onBack }: { review: SendReview; sendAt: Date | null; onConfirm: (() => void) | undefined; onBack: (() => void) | undefined }) {
  const t = useT();
  const time = useTimeText('full');
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => heading.current?.focus(), []);
  return (
    <section className="composer-review" data-part="review" aria-labelledby="composer-review-title">
      <h3 id="composer-review-title" tabIndex={-1} ref={heading}>{t('mail.compose.review.title')}</h3>
      <div className="composer-review-body">
      {review.replyAll ? (
        <div data-review="reply-all">
          <p>{t('mail.compose.review.replyAll')}</p>
          <ReviewList label={t('mail.compose.to')} items={review.replyAll.to} />
          <ReviewList label={t('mail.compose.cc')} items={review.replyAll.cc} />
          <ReviewList label={t('mail.compose.bcc')} items={review.replyAll.bcc ?? []} />
        </div>
      ) : null}
      {review.revealsBcc ? <p data-review="reveals-bcc" role="alert">{t('mail.compose.review.revealsBcc')}</p> : null}
      {review.external.length ? (
        <div data-review="external">
          <Notice tone="warning" role="note"><ReviewList label={t('mail.compose.review.external')} items={review.external} /></Notice>
        </div>
      ) : null}
      {review.missingFiles ? <div data-review="missing-files"><Notice tone="warning" role="note">{t('mail.compose.attachments.originalUnknown')}</Notice></div> : null}
      {review.bccLeak ? <p data-review="bcc-leak">{t('mail.compose.review.bccLeak')}</p> : null}
      {sendAt ? <div data-review="send-time"><Notice icon={calendarClock} role="note">{t('mail.compose.schedule.notYet', { time: time(sendAt) })}</Notice></div> : null}
      </div>
      <div className="dialog-actions">
        <button type="button" className="btn btn-secondary" data-action="review-back" onClick={onBack}>{t('mail.compose.review.back')}</button>
        <button type="button" className="btn btn-primary" data-action="confirm-send" onClick={onConfirm}>
          <Icon of={sendAt ? calendarClock : sendIcon} />{t(sendAt ? 'mail.compose.schedule.send' : 'mail.compose.send')}
        </button>
      </div>
    </section>
  );
}

/** The save state in a few words; the others are a notice with the whole sentence. */
const SHORT_STATE: Partial<Record<AutosaveNote, MessageKey>> = {
  saved: 'mail.compose.short.saved', local: 'mail.compose.short.device', offline: 'mail.compose.short.device',
};

/** How long Send waits for the original, or for the message to be stored, before it says so. */
const LATE_NOTE_MS = 500;

function LateNote({ part, message, action }: { part: string; message: MessageKey; action?: ReactNode }) {
  const t = useT();
  const [late, setLate] = useState(false);
  useEffect(() => {
    const h = setTimeout(() => setLate(true), LATE_NOTE_MS);
    return () => clearTimeout(h);
  }, []);
  return late ? <div data-part={part}><Notice role="note" action={action}>{t(message)}</Notice></div> : null;
}

/** The notices over the action bar: what the user has to know before the message leaves. */
function Notices({ status, failure, autosave, size, schedule, rich, temporary, waiting, locked, busy, onBackToEdit }: {
  status: ComposerStatus; failure: FailedSend | null; autosave: AutosaveNote | null; size: ComposerSize | null; schedule: ComposerSchedule | undefined; rich: ComposerRich | undefined; temporary: boolean; waiting: boolean; locked: boolean; busy: boolean; onBackToEdit: (() => void) | undefined;
}) {
  const t = useT();
  const time = useTimeText();
  const sendTime = useTimeText('full');
  const offline = useOffline();
  const locale = useLocale();
  const sizeParams = size ? { size: megabytes(size.bytes, locale), limit: megabytes(size.limit, locale) } : null;
  return (
    <div className="composer-notices" aria-live="polite">
      {temporary ? <div data-part="temporary"><Notice role="note">{t('mail.compose.temporary')}</Notice></div> : null}
      {offline && !locked ? <div data-part="offline"><Notice icon={wifiOff}>{t(schedule?.sendAt ? 'mail.compose.offlineScheduled' : 'mail.compose.offline')}</Notice></div> : null}
      {status.step === 'waiting' || (waiting && !locked) ? (
        <LateNote part="waiting" message={status.step !== 'waiting' ? 'mail.compose.waiting' : schedule?.sendAt ? 'mail.compose.schedule.waitingSend' : 'mail.compose.waitingSend'}
          action={status.step === 'waiting' ? <button type="button" className="btn btn-link" data-action="send-stop" onClick={onBackToEdit}>{t('mail.compose.review.back')}</button> : null} />
      ) : null}
      {status.step === 'saving' && status.send ? <LateNote part="sending" message={schedule?.sendAt ? 'mail.compose.schedule.storing' : 'mail.compose.storing'} /> : null}
      {status.step === 'saved' ? <Notice icon={check}>{t('mail.compose.saved')}</Notice> : null}
      {status.step === 'editing' && autosave && !SHORT_STATE[autosave] ? <div data-autosave={autosave}><Notice tone="warning">{t(`mail.compose.autosave.${autosave as LongState}`)}</Notice></div> : null}
      {status.step === 'holding' ? <Notice>{t('mail.compose.holdingNote')}</Notice> : null}
      {status.step === 'undone' ? <Notice icon={check}>{t('mail.compose.undone')}</Notice> : null}
      {status.step === 'queued' ? <Notice>{t('mail.compose.queued')}</Notice> : null}
      {status.step === 'scheduled' ? <div data-send-state="waiting_for_sync"><Notice>{t('mail.compose.scheduled', { time: time(status.at) })}</Notice></div> : null}
      {rich?.notice ? <div data-rich-notice={rich.notice}><Notice tone="warning">{t(`mail.compose.rich.${rich.notice}`)}</Notice></div> : null}
      {size?.state === 'near' && sizeParams ? <div data-size="near"><Notice>{t('mail.compose.size.near', sizeParams)}</Notice></div> : null}
      {size?.state === 'over' && sizeParams ? <div data-size="over"><Notice tone="danger">{t('mail.compose.size.over', sizeParams)}</Notice></div> : null}
      {status.step === 'error' ? <Notice tone="danger">{t(problemMessage(status.problem))}</Notice> : null}
      {failure && !locked ? (
        <div data-part="failure" data-send={failure.status}>
          <Notice tone={failure.status === 'failed' ? 'danger' : 'warning'}>{failure.status === 'failed' ? `${t('mail.outgoing.failed')} ${t(sendFailure(failure.resultCode))}` : t('mail.outgoing.unknown')}</Notice>
        </div>
      ) : null}
      {schedule?.sendAt && !locked ? (
        <div data-part="schedule" data-send-at={schedule.sendAt.toISOString()}>
          <Notice icon={calendarClock} action={<button type="button" className="btn btn-link" data-action="send-now-instead" disabled={busy} onClick={() => schedule.onChoose(null)}>{t('mail.compose.schedule.clear')}</button>}>
            {t('mail.compose.schedule.notYet', { time: sendTime(schedule.sendAt) })}
          </Notice>
        </div>
      ) : null}
    </div>
  );
}
type LongState = Exclude<AutosaveNote, 'saved' | 'local' | 'offline'>;

const IS_FIELD = 'input, textarea, select, [contenteditable]';

export function ComposerView({
  fields, status, onChange, onSave, onSend, onCancelSend, onConfirmSend, onBackToEdit, onUndoSend, now, size = null,
  mode = 'new', quote, signature, autosave = null, autosaves = false, schedule, attachments, rich, from, senderName, people = NOBODY, onPeopleNeeded, temporary = false, waiting = false, window: frame, extra, failure = null,
}: ComposerViewProps) {
  const t = useT();
  const form = useRef<HTMLFormElement>(null);
  const body = useRef<HTMLTextAreaElement>(null);
  const reopen = useRef<HTMLButtonElement>(null);
  // A row stays open once it was: also when its last recipient is removed.
  const [ccOpen, setCcOpen] = useState(false);
  const [bccOpen, setBccOpen] = useState(false);
  if (fields.cc && !ccOpen) setCcOpen(true);
  if (fields.bcc && !bccOpen) setBccOpen(true);
  // The names typed with an address: shown on its chip, never stored (the draft holds addresses only).
  const [names, setNames] = useState<ReadonlyMap<string, string>>(new Map());
  const keepName = (address: string, name: string) => setNames((all) => new Map(all).set(address.toLowerCase(), name));
  const answers = mode === 'reply' || mode === 'replyAll';
  const [subjectOpen, setSubjectOpen] = useState(!answers);
  const min = frame?.frame === 'min';
  const [picking, setPicking] = useState(false);
  const scheduled = status.step === 'scheduled';
  const queued = status.step === 'queued' || scheduled;
  const holding = status.step === 'holding';
  const reviewing = status.step === 'review';
  const waits = status.step === 'waiting';
  const leaving = waits || (status.step === 'saving' && status.send === true);
  const locked = queued || holding || reviewing || leaving;
  const busy = waits || status.step === 'saving';
  const over = size?.state === 'over';

  const cramped = useCramped(form);
  const room = reviewing || cramped;
  const onRoom = frame?.onRoom;
  useLayoutEffect(() => onRoom?.(room), [onRoom, room]);

  /** The field that had the focus last, and one that takes it once it is there. */
  const lastField = useRef<string | null>(null);
  const nextField = useRef<string | null>(null);
  const goBackToField = () => {
    const id = lastField.current ?? (answers ? 'composer-body' : 'composer-to');
    if (id === 'composer-body' && rich?.on) rich.handle?.current?.focus();
    else form.current?.querySelector<HTMLElement>(`#${id}`)?.focus();
  };
  useLayoutEffect(() => {
    const id = nextField.current;
    nextField.current = null;
    if (id !== null) form.current?.querySelector<HTMLElement>(`#${id}`)?.focus();
  });
  const wasMin = useRef(min);
  const wasReviewing = useRef(reviewing || waits);
  useLayoutEffect(() => {
    const [hidden, reviewed] = [wasMin.current, wasReviewing.current];
    wasMin.current = min;
    wasReviewing.current = reviewing || waits;
    if (min && !hidden && form.current?.contains(document.activeElement)) reopen.current?.focus();
    if ((hidden && !min) || (reviewed && !reviewing && !waits && !min && (document.activeElement === null || document.activeElement === document.body))) goBackToField();
  });
  const show = (id: string, open: (on: true) => void) => {
    nextField.current = id;
    open(true);
  };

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
    names, onName: keepName, field: k, id: `composer-${k}`, label: t(`mail.compose.${k}`), value: fields[k] ?? '', readOnly: locked, people, onNeeded: onPeopleNeeded, onChange: (v: string) => onChange({ ...fields, [k]: v }),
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
  const shortState = status.step === 'editing' && autosave ? SHORT_STATE[autosave] : undefined;
  const title = t(TITLE[mode]);
  const full = frame?.frame === 'full';
  const phone = frame?.phone === true;
  const close = frame ? <IconButton icon={cross} data-action="composer-close" label={t('mail.compose.saveClose')} tooltip={phone ? 'start' : 'end'} onClick={frame.onClose} /> : null;
  const sendText: MessageKey = schedule?.sendAt ? (leaving ? 'mail.compose.schedule.sending' : 'mail.compose.schedule.send') : leaving ? 'mail.compose.sending' : 'mail.compose.send';
  const send = (
    <button type="submit" className="btn btn-primary" data-action={schedule?.sendAt ? 'schedule-send' : 'send'} disabled={over} {...(busy ? { 'aria-disabled': true } : {})}>
      <Icon of={schedule?.sendAt ? calendarClock : sendIcon} />{t(sendText)}
    </button>
  );
  const later = schedule ? <SendLater schedule={schedule} disabled={busy} alone={phone} onPick={() => setPicking(true)} /> : null;
  return (
    <>
    {min ? (
      <div className="composer-min" role="group" aria-label={title}>
        <span className="composer-min-state" role="status">
          {leaving ? t(sendText) : reviewing ? t('mail.compose.notSentYet') : status.step === 'error' ? t(problemMessage(status.problem)) : null}
        </span>
        <button ref={reopen} type="button" className="btn btn-quiet" data-action="composer-open" title={t('mail.compose.open')} onClick={frame.onOpen}>
          <span className="visually-hidden">{t('mail.compose.open')}</span>{' '}<span className="composer-min-subject" dir="auto">{fields.subject || title}</span>
        </button>
        <IconButton icon={cross} data-action="composer-close" label={t('mail.compose.saveClose')} tooltip="end" onClick={frame.onClose} />
      </div>
    ) : null}
    <form ref={form} className="composer" aria-labelledby="composer-title" data-composer={status.step} data-mode={answers ? 'reply' : 'new'} data-frame={frame?.frame} inert={min}
      onSubmit={submit} noValidate
      onFocus={(e) => {
        if (e.target.id !== '' && e.target.matches(IS_FIELD)) lastField.current = e.target.id;
      }}
      onKeyDown={(e) => {
        // The browser takes Enter in a field for Send (P22.15). An input method that ends its word with it keeps the focus.
        if (e.key === 'Enter' && e.target instanceof HTMLInputElement && !e.defaultPrevented && !e.ctrlKey && !e.metaKey && !e.nativeEvent.isComposing) {
          e.preventDefault();
          if (e.target.id !== 'composer-subject' || e.keyCode === 229) return;
          if (rich?.on) rich.handle?.current?.focus();
          else body.current?.focus();
          return;
        }
        // menus and the suggestion list take their Escape themselves
        if (e.key !== 'Escape' || e.defaultPrevented || e.nativeEvent.isComposing || !frame) return;
        e.preventDefault();
        frame.onClose();
      }}>
      <header className="composer-head">
        {phone ? close : null}
        <h2 id="composer-title" title={title}>{title}</h2>
        {subjectOpen ? null : (
          <span className="composer-about">
            <span className="composer-about-subject" dir="auto" title={fields.subject}>{fields.subject || t('mail.message.noSubject')}</span>
            <button type="button" className="btn btn-link" data-action="change-subject" disabled={locked} onClick={() => show('composer-subject', setSubjectOpen)}>{t('mail.compose.changeSubject')}</button>
          </span>
        )}
        {shortState ? <span className="composer-hint" role="status" data-autosave={autosave ?? undefined} title={t(shortState)}><Icon of={check} small />{t(shortState)}</span> : null}
        <span className="spacer" />
        {frame?.onMinimize ? <IconButton icon={minus} data-action="composer-minimize" label={t('mail.compose.minimize')} tooltip="end" onClick={frame.onMinimize} /> : null}
        {frame?.onResize ? (
          <IconButton icon={maximize2} data-action={full ? 'composer-shrink' : 'composer-expand'} label={t(full ? 'mail.compose.shrink' : 'mail.compose.expand')} tooltip="end" onClick={frame.onResize} />
        ) : null}
        {phone ? (queued || holding || reviewing ? null : send) : close}
      </header>
      <div className="composer-scroll">
        <div className="composer-rows">
          {from ? <FromField {...from} from={fields.from} disabled={locked || waiting} /> : null}
          {senderName ? <SenderNameRow q={senderName} locked={locked} /> : null}
          <RecipientField {...recipients('to')}>
            {ccOpen ? null : <button type="button" className="btn btn-link" data-action="show-cc" disabled={locked} onClick={() => show('composer-cc', setCcOpen)}>{t('mail.compose.cc')}</button>}
            {bccOpen ? null : <button type="button" className="btn btn-link" data-action="show-bcc" disabled={locked} onClick={() => show('composer-bcc', setBccOpen)}>{t('mail.compose.bcc')}</button>}
          </RecipientField>
          {ccOpen ? <RecipientField {...recipients('cc')} /> : null}
          {bccOpen ? <RecipientField {...recipients('bcc')} /> : null}
          <div className="composer-row" data-field="subject" hidden={!subjectOpen}>
            <label htmlFor="composer-subject">{t('mail.compose.subject')}</label>
            <input id="composer-subject" type="text" dir="auto" {...field('subject')} />
          </div>
        </div>
        <label id="composer-body-label" className="visually-hidden" htmlFor="composer-body">{t('mail.compose.body')}</label>
        {rich?.on ? (
          <RichTextArea doc={rich.doc} inline={rich.inline} readOnly={locked} labelledBy="composer-body-label"
            onChange={rich.onHtml} onInline={rich.onInline} onState={rich.onState} onActive={rich.onActive} pending={rich.pending}
            {...(rich.handle ? { handleRef: rich.handle } : {})} {...(rich.load ? { load: rich.load } : {})}
            {...(rich.options ? { options: rich.options } : {})} />
        ) : (
          <textarea ref={body} id="composer-body" className="composer-body" dir="auto" {...field('body')} onPaste={pasteBody} onKeyDown={(e) => formatKey(e, rich, locked)} />
        )}
        {signature ? (
          <div className="composer-signature">
            {signature.value.trim() ? <p className="composer-signature-text" dir="auto">{signature.value}</p> : null}
            <details data-part="signature">
              <summary>{t('mail.compose.signature')}</summary>
              <div className="field">
                <label htmlFor="composer-signature">{t('mail.compose.signature.label')}</label>
                <textarea id="composer-signature" className="input" rows={3} value={signature.value} readOnly={locked} dir="auto"
                  onChange={(e) => signature.onChange(e.currentTarget.value)} onBlur={() => signature.onCommit?.()} />
                <p className="field-hint">{t('mail.compose.signature.hint')}</p>
              </div>
            </details>
          </div>
        ) : null}
        {quote ? (
          <details className="composer-quote" data-part="quote">
            <summary>{t(mode === 'forward' ? 'mail.compose.quote.forwarded' : 'mail.compose.quote.history')}</summary>
            <pre dir="auto" aria-label={t('mail.compose.quote.history')}>{quote}</pre>
          </details>
        ) : null}
        {attachments ? <AttachmentCards a={attachments} locked={locked} /> : null}
        {extra}
      </div>
      <div className="composer-foot">
        <Notices {...{ status, failure, autosave, size, schedule, rich, temporary, waiting, locked, busy, onBackToEdit }} />
        {status.step === 'review' ? <Review review={status.review} sendAt={schedule?.sendAt ?? null} onConfirm={onConfirmSend} onBack={onBackToEdit} /> : (
          <div className="composer-actions">
            {queued ? (
              <button type="button" className="btn btn-secondary" data-action="cancel-send" onClick={onCancelSend}>{t('mail.compose.cancelSend')}</button>
            ) : holding ? (
              <>
                <span data-part="countdown">{t('mail.compose.holding', { seconds: String(secondsLeft(status.until, now ?? status.until)) })}</span>
                <button type="button" className="btn btn-secondary" data-action="undo-send" onClick={onUndoSend}>{t('mail.actions.undo')}</button>
              </>
            ) : (
              <>
                {phone ? null : <span className={schedule ? 'btn-split' : 'btn-single'}>{send}{later}</span>}
                {autosaves ? null : <button type="button" className="btn btn-quiet" data-action="save-draft" onClick={onSave} disabled={busy}>{t('mail.compose.save')}</button>}
                {rich ? <FormatTools rich={rich} disabled={busy} body={body} /> : null}
                {attachments ? <AttachButton a={attachments} locked={busy} /> : null}
                {phone ? later : null}
                <span className="spacer" />
                {frame ? <IconButton icon={trash2} data-action="composer-delete" label={t('mail.compose.delete')} tooltip="up-end" onClick={frame.onDelete} /> : null}
              </>
            )}
          </div>
        )}
      </div>
    </form>
    {/* outside the form: Enter in its fields would send */}
    {picking && schedule && !locked ? <SendTimeDialog schedule={schedule} onClose={() => setPicking(false)} /> : null}
    </>
  );
}

/** What the workspace asks a composer before it closes it for another screen (P22.02). */
export interface ComposerHandle {
  /** The user changed something: then it is a draft, unless that one is gone. */
  changed(): boolean;
  /** The chosen time of "Send later"; it is not part of the draft. */
  sendAt(): Date | null;
  /** Its message is queued (scheduled): there is nothing left to write. */
  queued(): boolean;
  /** Its draft, when Send was pressed and the message still waits for its last check or its original (P22.44). */
  notSent(): string | null;
  /** The focus goes to the text once the rich editor is there. */
  focusText(): void;
}

export interface ComposerProps {
  /** P22.05: the send that did not go through, for a draft made from it. */
  failure?: FailedSend | undefined;
  /** P22.05: where the composer stands, decided by the workspace. */
  window?: ComposerWindow | null;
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
  /**
   * P22.15: the whole of `reply`, which then holds only what was known at once; it never rejects. With a `draft`: that
   * draft still lacks it (P22.22).
   */
  rest?: Promise<ReplyContext> | undefined;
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
  /** Pause before a save that did not get through is tried again (tests). */
  autosaveRetryMs?: number;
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

type OriginalFiles = NonNullable<ReplyContext['original']['attachments']>;

/** The files of the original that a new forward offers. */
const forwardedFiles = (reply: ReplyContext | undefined): OriginalFiles => (reply?.mode === 'forward' ? reply.original.attachments ?? [] : []);

/** All of them kept, as a forward starts. */
const keptFiles = (files: OriginalFiles): DraftAttachment[] =>
  files.map((o) => ({ key: `original-${o.partId}`, name: o.filename, type: o.mimeType, size: o.size, original: o.partId }));

/** Send waits this long for a typed name to be saved. [PROPOSED] */
const NAME_WAIT_MS = 3000;

function startStatus(draft?: LocalDraft): ComposerStatus {
  if (draft?.status !== 'pending_send') return { step: 'editing' };
  if (draft.sendAt) return { step: 'scheduled', at: Date.parse(draft.sendAt) };
  if (draft.sendAfter && holdRunning(draft, new Date().toISOString())) return { step: 'holding', until: Date.parse(draft.sendAfter) };
  return { step: 'queued' };
}

export function Composer({
  store, accountId: givenAccount, draft, draftId: givenId, initial, ai, newId = newDraftId, onQueued, onHeld, own: ownProp, replyAllOf, messageLimitBytes,
  undoSendSeconds: undoProp, reply: givenReply, rest, signature: signatureProp, autosave, autosaveDelayMs = AUTOSAVE_DELAY_MS, autosaveRetryMs, schedule,
  richEditor, senders, mailboxes, onMoved, onDiscarded, handle, sendAt: startSendAt = null, window: frame, failure,
}: ComposerProps) {
  const t = useT();
  const locale = useLocale();
  const [reply, setReply] = useState(givenReply);
  /** The rest of the original is on its way. */
  const [waiting, setWaiting] = useState(rest !== undefined);
  // A Reply all through `reply` is previewed like one through `replyAllOf` (P12.02 guards).
  const replyAllBase = replyAllOf ?? (reply?.mode === 'replyAll' ? reply.original : undefined);
  const [draftId, setDraftId] = useState(() => draft?.draftId ?? givenId ?? newId());
  const [startAccount] = useState(givenAccount);
  const [accountId, setAccountId] = useState(startAccount);
  /** The draft this composer writes now, known before the next render: what an earlier save reached is not this one's. */
  const writing = useRef(draftId);
  /** P21.07: the drafts this one was moved from; the next save that succeeds deletes them. */
  const movedFrom = useRef(new Set<string>());
  /** The addresses its Sent mail came from, as far as this device knows. */
  const [sentFrom, setSentFrom] = useState<readonly string[]>(() => ownProp ?? []);
  // P12.21, P21.07: the usable addresses of every mailbox; null = the member may not send from it.
  const [fromLists, setFromLists] = useState<ReadonlyMap<string, readonly SenderAddress[] | null>>(new Map());
  const senderList = fromLists.get(accountId);
  /** The mailbox's own addresses: those, and the ones it may send from (P22.18). */
  const own = useMemo(() => [...sentFrom, ...(senderList ?? []).map((s) => s.address)], [sentFrom, senderList]);
  const [fields, setFields] = useState<ComposerFields>(() => {
    if (draft) return fieldsOf(draft);
    const base = { ...fieldsOf(), ...(reply ? { subject: replyFieldsSubject(reply) } : {}), ...initial };
    const pre = prefillFields(reply, replyAllOf, ownProp ?? []);
    return pre ? { ...base, ...pre } : base;
  });
  const prefill = useRef<Pick<ComposerFields, 'to' | 'cc'> | null>(
    draft ? (rest && reply?.mode !== 'forward' ? { to: '', cc: '' } : null)
      : replyAllOf || (reply && reply.mode !== 'forward') ? { to: fields.to, cc: fields.cc } : null);
  // The quoted history of a new reply or forward (a reopened draft already holds it in its text).
  const quoteOf = (ctx: ReplyContext) => {
    const o = ctx.original;
    const at = Date.parse(o.receivedAt);
    const date = Number.isFinite(at)
      ? new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(at) : o.receivedAt;
    return quotedHistory(ctx, {
      attribution: t('mail.compose.quote.attribution', { date, sender: o.sender }),
      forwarded: t('mail.compose.quote.forwardedHeader'),
      from: t('mail.compose.from'), date: t('time.date'), subject: t('mail.compose.subject'),
      to: t('mail.compose.to'), cc: t('mail.compose.cc'), when: date,
    });
  };
  const [quote, setQuote] = useState(() => (!reply || draft || waiting ? '' : quoteOf(reply)));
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
  /** Ends the wait for another try of a save that did not get through (P23.19). */
  const providerRetry = useRef<() => void>(() => undefined);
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
  /** The content number the store gave that save. */
  const savedEdit = useRef<number | undefined>(draft?.edit);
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
    saving.then((saved: LocalDraft | null | undefined) => {
      savedChange.current = change;
      savedEdit.current = saved?.edit;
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
  const dispatchedNow = isQueued(status);
  const pendingFormat = useRef<PendingFormat | null>(null);
  const { step } = status;
  useImperativeHandle(handle, () => ({
    changed: () => changes.current > 0, sendAt: () => sendAt, queued: () => dispatchedNow,
    // without a letter in it there is no draft yet while it waits for the original
    notSent: () => (step === 'review' || (step === 'waiting' && (draft !== undefined || changes.current > 0)) ? draftId : null),
    focusText: () => (pendingFormat.current ??= { start: 0, end: 0 }),
  }), [sendAt, dispatchedNow, step, draft, draftId]);
  const clock = schedule?.now ?? (() => new Date());
  // P12.19: a reopened draft keeps its attachments; a new forward starts with every original attachment kept.
  const originalFiles = draft ? [] : forwardedFiles(reply);
  const [attachments, setAttachments] = useState<DraftAttachment[] | undefined>(() => {
    if (draft) return draft.attachments;
    return originalFiles.length ? keptFiles(originalFiles) : undefined;
  });
  const [offered, setOffered] = useState(originalFiles);
  // P12.20 rich text: what a reopened rich draft saved after its document (signature, quoted history), the inline
  // images by Content-ID, the document the editor shows, and the editor handle (flushed before a save or send).
  const [richTail, setRichTail] = useState(() => (draft?.html !== undefined ? splitComposed(draft.html).tail : ''));
  const [inline, setInline] = useState<Record<string, string>>(() => ({ ...(draft?.inline ?? {}) }));
  const [richDoc, setRichDoc] = useState(() => ({ html: fields.html ?? '', version: 0 }));
  const [richNotice, setRichNotice] = useState<RichNotice | null>(null);
  const richHandle = useRef<RichEditorHandle | null>(null);
  const [editorState, setEditorState] = useState<EditorState>('loading');
  const [active, setActive] = useState<ReadonlySet<RichFormat>>(NO_FORMAT);

  useEffect(() => {
    if (ownProp) return;
    let live = true;
    store.call('ownAddresses', accountId).then((a) => {
      if (live && a.length) setSentFrom(a);
    }, () => undefined);
    return () => {
      live = false;
    };
  }, [store, accountId, ownProp]);
  // A reply prefilled before the own addresses were known drops them, unless the user already edited it or it is on its way out.
  const leavingNow = isSending(status);
  useEffect(() => {
    const before = prefill.current;
    const next = before && !leavingNow ? prefillFields(reply, replyAllOf, own) : null;
    if (!before || !next || (next.to === before.to && next.cc === before.cc)) return;
    prefill.current = next;
    if (fields.to !== before.to || fields.cc !== before.cc) return;
    if (changes.current > 0) edited(); // it is a draft already
    setFields((cur) => ({ ...cur, ...next }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [own, reply, replyAllOf, leavingNow]);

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
        // the draft was saved without it: closed now, it would stay so (P22.47)
        if (n && changes.current > 0) changed();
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
  const editing = status.step === 'editing' || status.step === 'waiting';
  const autosaveOn = autosave !== undefined;
  const latest = useRef({ accountId, fields, signature, editing, status, attachments, inline, richTail, own });
  useEffect(() => {
    latest.current = { accountId, fields, signature, editing, status, attachments, inline, richTail, own };
  });
  // The saved body: the user's text, then (new messages) the signature, then the quoted history. A reopened rich draft
  // keeps what it saved after its document (P12.20).
  const bodyOf = (f: ComposerFields, quoted = quote, tail = richTail) => {
    if (f.html !== undefined && tail) return composeBody({ text: f.body, quote: htmlToText(tail) });
    return signatureOn || quoted ? composeBody({ text: f.body, ...(signatureOn ? { signature } : {}), quote: quoted }) : f.body;
  };
  // P12.20: the composed HTML of a rich draft (document, then signature and quoted history outside it).
  // Event handlers and the autosave timer pass the latest tail and images (latest.current), a render its state.
  const htmlOf = (f: ComposerFields, tail: string, quoted = quote): string | undefined => {
    if (f.html === undefined) return undefined;
    return tail ? outgoingHtml(f.html + tail) : composeHtml({ html: f.html, ...(signatureOn ? { signature } : {}), quote: quoted });
  };
  const richOf = (
    f: ComposerFields, tail: string, images: Readonly<Record<string, string>>, quoted = quote,
  ): { html?: string; inline?: Record<string, string> } => {
    const html = htmlOf(f, tail, quoted);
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
  const answersAs = reply?.mode ?? draft?.answers;
  const inputOf = (f: ComposerFields, quoted = quote, tail = latest.current.richTail) => ({
    draftId, accountId, ...(f.from ? { from: f.from } : {}), ...typedRecipients({ to: bareRecipients(f.to), cc: bareRecipients(f.cc), bcc: bareRecipients(f.bcc ?? '') }),
    subject: f.subject, body: bodyOf(f, quoted, tail), ...richOf(f, tail, latest.current.inline, quoted), ...(originalMessageId ? { originalMessageId } : {}), ...(answersAs ? { answers: answersAs } : {}),
    ...(latest.current.attachments !== undefined ? { attachments: latest.current.attachments } : {}),
  });
  /** The draft with the whole original: whom it goes to, before anyone typed meanwhile, its subject and a forward's files. */
  const withOriginal = (full: ReplyContext, f: ComposerFields, files: DraftAttachment[] | undefined, tail = '') => {
    const pre = prefillFields(full, undefined, latest.current.own);
    const both = (known: string | undefined, typed: string) => [known ?? '', typed].filter((x) => x.trim() !== '').join(', ');
    const originals = keptFiles(forwardedFiles(full));
    return {
      pre,
      fields: {
        ...f, to: both(pre?.to, f.to), cc: both(pre?.cc, f.cc),
        subject: givenReply && f.subject === replyFieldsSubject(givenReply) ? replyFieldsSubject(full) : f.subject,
      },
      files: originals.length ? [...originals, ...(files ?? [])] : files,
      // a reopened rich draft has its signature in the tail, and the quoted text follows it there (P22.22)
      tail: tail && tail + composeHtml({ html: '', quote: quoteOf(full) }),
    };
  };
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
  /** What the composer held when it closed. */
  const closedWith = useRef(fields);
  /** Set once it closed with a draft that lacks its original. */
  const lacks = useRef<ReturnType<OpenDrafts['lacks']> | null>(null);
  const open = useRef({ save: async (): Promise<void> => undefined, leave: async (): Promise<void> => undefined, complete: async (): Promise<void> => undefined, unsaved });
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
      closedWith.current = current();
      try {
        if (!unsaved()) return;
        const input = inputOf(closedWith.current);
        persistSignature();
        await saveLocal(input);
        await reading.current;
        const { attachments: files } = latest.current;
        if (files !== undefined && files !== input.attachments) await saveLocal({ ...input, attachments: files });
      } finally {
        // before anyone can read the draft again: whoever opens it now waits for the original too (P22.22)
        if (rest && waiting && givenReply && savedEdit.current !== undefined) {
          lacks.current = openDrafts.lacks(draftId, savedEdit.current, { reply: givenReply, rest });
        }
      }
    };
    // P22.15: closed before its original was read: the stored draft gets the rest, unless someone went on with it.
    const complete = async () => {
      const mine = lacks.current;
      if (!rest || !mine) return;
      try {
        const full = await rest;
        const d = await store.call('getDraft', draftId);
        if (!mine.current() || d?.status !== 'draft' || d.edit !== savedEdit.current || openDrafts.owned(draftId)) return;
        const next = withOriginal(full, closedWith.current, latest.current.attachments, latest.current.richTail);
        await saveDraft(store, { ...inputOf(next.fields, quoteOf(full), next.tail), ...(next.files ? { attachments: next.files } : {}) });
        openDrafts.changed();
      } finally {
        mine.end();
      }
    };
    open.current = { save: saveOpen, leave, complete, unsaved };
  });
  // P22.05: a minimized draft is out of sight, so it is saved as if it were closed.
  const minimized = frame?.frame === 'min';
  useEffect(() => {
    if (minimized) void open.current.save().catch(() => undefined);
  }, [minimized, change]);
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
      providerRetry.current();
      if (writing.current !== draftId) { // it goes on under another ID, which has its text
        void providerTurn.current.then(release, release);
        return;
      }
      void openDrafts.track(open.current.leave()).then(() => providerTurn.current).then(release, release)
        .then(() => open.current.complete()).catch(() => undefined);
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
  // P22.36: the name recipients see, asked for in the first messages of a mailbox that has none.
  const offline = useOffline();
  const ownSender = senderList?.find((s) => s.source === 'account');
  const sendsAs = fields.from ? senderList?.find((s) => s.address.toLowerCase() === fields.from?.toLowerCase()) : ownSender;
  const nameless = senders?.setName !== undefined && !offline && ownSender !== undefined && !ownSender.name && !sendsAs?.name;
  /** Per mailbox, whether the user was asked before; not read yet = no question. */
  const [nameAsked, setNameAsked] = useState<ReadonlyMap<string, boolean>>(new Map());
  const asksName = nameless && nameAsked.get(accountId) === false;
  /** What was typed, per mailbox: a name typed for one is never saved for another (P22.42). */
  const [nameTries, setNameTries] = useState<ReadonlyMap<string, NameTry>>(new Map());
  const nameTry = nameTries.get(accountId) ?? NO_NAME;
  const tryName = (change: Partial<NameTry>) => setNameTries((all) => new Map(all).set(accountId, { ...(all.get(accountId) ?? NO_NAME), ...change }));
  useEffect(() => {
    if (!nameless) return undefined;
    let live = true;
    store.call('getSetting', nameAskedSetting(accountId)).then((v) => {
      if (live) setNameAsked((all) => (all.has(accountId) ? all : new Map(all).set(accountId, v === true)));
    }, () => undefined);
    return () => {
      live = false;
    };
  }, [store, accountId, nameless]);
  const nameAnswered = () => {
    setNameAsked((all) => new Map(all).set(accountId, true));
    void store.call('setSetting', nameAskedSetting(accountId), true).catch(() => undefined);
  };
  /** A focus in the row goes to another field: its buttons are off while the name is saved, and then the row is gone. */
  const leaveNameRow = (to = 'composer-from') => {
    if (document.activeElement?.closest('[data-field="sender-name"]')) document.getElementById(to)?.focus();
  };
  /** Never rejects; whether the mailbox has the name now. */
  const saveName = async (): Promise<boolean> => {
    const name = nameTry.value.trim();
    if (!senders?.setName || name === '') return false;
    leaveNameRow('composer-sender-name');
    tryName({ busy: true, problem: null });
    try {
      const set = await senders.setName(accountId, name);
      if (latest.current.accountId === accountId) leaveNameRow(); // else the row is another mailbox's by now
      // every address without a name of its own has this one now
      setFromLists((all) => new Map(all).set(accountId, (all.get(accountId) ?? []).map((s) => (s.name ? s : { ...s, name: set.name ?? name }))));
      nameAnswered();
      tryName(NO_NAME);
      return true;
    } catch (e) {
      tryName({ busy: false, problem: nameProblem(e) });
      return false;
    }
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
      setSentFrom([]);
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
      // sent without a name: that is an answer too, but a name that could not be saved is asked for again
      if (asksName && nameTry.value.trim() === '') nameAnswered();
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
        openDrafts.held(d);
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
        providerRetry.current();
        let tries = 0;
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
              note: (n) => store.call('noteDraftSave', draftId, providerState(n, local?.edit ?? 0, before), n.attachments ?? []),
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
          setAutosaveNote(r.tooLarge ? 'tooLarge' : r.outcome);
          if ((r.outcome === 'failed' || r.outcome === 'offline') && !r.tooLarge && !gone.current && turn === providerNewest.current) {
            providerRetry.current = retrySoon(() => {
              providerTurn.current = providerTurn.current.then(run).catch(() => undefined);
            }, tries++, autosaveRetryMs);
          }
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

  // P22.05: a composer that opens with recipients shows their names, as far as this device knows them
  const [named] = useState(() => [fields.to, fields.cc, fields.bcc ?? ''].some((x) => x.trim() !== ''));
  useEffect(() => {
    if (named) readPeople();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [named]);

  // P22.15: the rest of the original arrives.
  const arrive = useRef<(full: ReplyContext) => void>(() => undefined);
  useEffect(() => {
    arrive.current = (full) => {
      const { pre, tail } = withOriginal(full, fields, undefined, richTail);
      if (prefill.current && pre) prefill.current = pre;
      setReply(full);
      if (tail) setRichTail(tail);
      else setQuote(quoteOf(full));
      setOffered(forwardedFiles(full));
      setAttachments((cur) => withOriginal(full, fields, cur).files);
      setFields((f) => withOriginal(full, f, undefined).fields);
      setWaiting(false);
      if (pre?.to || pre?.cc) readPeople();
      if (changes.current === 0 && !draft) return; // nobody typed: still no draft
      edited();
      setStatus((s) => (s.step === 'saved' ? { step: 'editing' } : s));
    };
  });
  useEffect(() => {
    if (!rest || !waiting) return undefined;
    let live = true;
    void rest.then((full) => {
      if (live) arrive.current(full);
    });
    return () => {
      live = false;
    };
  }, [rest, waiting]);

  const sending = isSending(status);
  const dispatched = isQueued(status);
  useEffect(() => {
    if (dispatched) providerHeld.current = null;
    const held = providerHeld.current;
    if (sending || !held) return;
    providerHeld.current = null;
    providerTurn.current = providerTurn.current.then(held).catch(() => undefined);
  }, [sending, dispatched]);

  const toggleRich = (on: boolean) => {
    edited();
    setRichNotice(null);
    setStatus({ step: 'editing' });
    setEditorState('loading');
    setActive(NO_FORMAT);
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
  };

  /** A forward whose files the server could not list: they are not in it. */
  const filesUnknown = reply?.mode === 'forward' && (!draft || rest !== undefined) && reply.original.attachmentsUnknown === true;
  /** Send was pressed; `before` the original was there, so nobody has read yet what is missing from it. */
  const send = (before = false) => {
    if (waiting) { // P22.44: nothing leaves without the people and the text it answers
      setStatus({ step: 'waiting' });
      return;
    }
    if (size?.state === 'over') {
      setStatus((s) => (s.step === 'waiting' ? { step: 'editing' } : s));
      return;
    }
    const f = current();
    const html = htmlOf(f, richTail);
    // An image the document shows but the draft does not hold is refused before anything is queued.
    if (html !== undefined && inlineForSend(html, inline).missing.length) {
      setRichNotice('missingImage');
      setStatus({ step: 'error', problem: 'bad_attachment' });
      return;
    }
    // A change can reopen the composer while this save runs. Once Send is pressed again, only that send counts.
    const press = { change: changes.current };
    // Nobody wrote anything: what is missing is said before there is a draft (P22.36).
    if (press.change === 0 && draft === undefined && movedFrom.current.size === 0) {
      try {
        checkSendable(inputOf(f));
      } catch (e) {
        fail(e);
        return;
      }
    }
    lastSend.current = press;
    setStatus({ step: 'saving', send: true });
    // a name that is typed but not saved goes first; it holds the message back for a moment only
    const named = asksName && nameTry.value.trim() !== '' ? Promise.race([saveName(), new Promise((r) => setTimeout(r, NAME_WAIT_MS))]) : undefined;
    Promise.all([save(f), named]).then(() => {
      if (lastSend.current !== press || stoppedByChange()) return;
      try {
        checkSendable(inputOf(f)); // an unfinished address is kept with the draft, never sent to
      } catch (e) {
        fail(e);
        return;
      }
      const review = sendReview({
        to: parseRecipients(bareRecipients(f.to)), cc: parseRecipients(bareRecipients(f.cc)), bcc: parseRecipients(bareRecipients(f.bcc ?? '')),
      }, {
        own, ...(replyAllBase ? { replyAllOf: replyAllBase } : {}), missingFiles: before && filesUnknown,
      });
      if (review) setStatus({ step: 'review', review });
      else hold();
    }, (e: unknown) => {
      if (lastSend.current === press) fail(e);
    });
  };
  // The original is there, and every field shows it: the press of before goes on.
  const sendNow = useRef(send);
  useEffect(() => {
    sendNow.current = send;
  });
  const here = !waiting && status.step === 'waiting';
  useEffect(() => {
    if (here) sendNow.current(true);
  }, [here]);

  const queued = status.step === 'queued' || status.step === 'holding' || status.step === 'scheduled';
  const schedNow = clock();
  const offers = mailboxes?.some((m) => m.accountId === accountId) ? mailboxes : [{ accountId, label: sentFrom[0] ?? '' }, ...(mailboxes ?? [])];
  const fromMailboxes = offers.flatMap((m) => {
    const list = fromLists.get(m.accountId);
    return list === null && m.accountId !== accountId ? [] : [{ ...m, senders: list ?? [] }];
  });
  const senderKnown = fromMailboxes.some((m) => m.accountId === accountId && (m.senders.length > 0 || m.label !== ''));
  return (
    <ComposerView
      fields={fields}
      status={status}
      people={people}
      onPeopleNeeded={readPeople}
      {...(senderKnown ? {
        from: { mailboxes: fromMailboxes, accountId, pinned: attachments?.some((a) => a.original !== undefined) === true, onChoose: sendAs },
      } : {})}
      {...(asksName && senderKnown ? {
        senderName: {
          ...nameTry,
          onChange: (value: string) => tryName({ value, problem: null }),
          onSave: () => void saveName(),
          onLater: () => {
            leaveNameRow();
            nameAnswered();
          },
        },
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
      mode={answersAs ?? 'new'}
      quote={richTail ? htmlToText(richTail) : quote}
      rich={{
        on: fields.html !== undefined,
        doc: richDoc,
        inline,
        notice: richNotice,
        handle: richHandle,
        state: editorState,
        onState: setEditorState,
        pending: pendingFormat,
        active,
        onActive: setActive,
        ...(richEditor?.load ? { load: richEditor.load } : {}),
        ...(richEditor?.options ? { options: richEditor.options } : {}),
        onFormat: (first) => {
          pendingFormat.current = first;
          toggleRich(true);
        },
        onToggle: toggleRich,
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
        ...(filesUnknown ? { originalUnknown: true } : {}),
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
      autosaves={autosaveOn}
      window={frame ?? null}
      failure={failure ?? null}
      temporary={autosave?.temporary === true}
      waiting={waiting}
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
      onChange={(f) => {
        if (f.body !== fields.body) setUndoBody(null);
        edited();
        // Only what this change is about: the original of an answer may have filled the others since this was drawn (P22.18).
        const change = Object.fromEntries(Object.entries(f).filter(([k, v]) => v !== fields[k as keyof ComposerFields]));
        setFields((cur) => ({ ...cur, ...change }));
        setStatus({ step: 'editing' });
      }}
      onSave={() => {
        setStatus({ step: 'saving' });
        save().then(() => setStatus({ step: 'saved' }), fail);
      }}
      onSend={() => send()}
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
      {...(ai && !queued ? { extra: (
        <div className="composer-ai">
          <button type="button" className="btn btn-link" data-action="ai-toggle" aria-expanded={aiOpen} onClick={() => setAiOpen((o) => !o)}>{t('ai.open')}</button>
          {undoBody !== null ? (
            <button type="button" className="btn btn-link" data-action="ai-undo" onClick={() => {
              setBody(undoBody);
              setUndoBody(null);
              setStatus({ step: 'editing' });
            }}>{t('ai.undo')}</button>
          ) : null}
          {aiOpen ? (
            <AiPanel source={ai} subject={{ kind: 'draft', accountId, draftText: fields.body }} currentDraft={fields.body} onApply={applyAi} />
          ) : null}
        </div>
      ) } : {})}
    />
  );
}
