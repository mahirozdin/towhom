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
import { type ClipboardEvent, type FormEvent, useEffect, useRef, useState } from 'react';
import { AiPanel } from '../ai/AiPanel';
import type { AiApply, AiSource } from '../ai/aiPanel';
import { type OriginalAddresses, type SendReview, replyAllRecipients, sendReview } from '../../composer/guards';
import { sanitizePlainPaste } from '../../composer/paste';
import { estimateMessageBytes, megabytes, sizeState, type SizeState } from '../../composer/size';
import {
  UNDO_SEND_CHOICES, UNDO_SEND_DEFAULT_S, UNDO_SEND_SETTING, secondsLeft, undoSendSeconds,
} from '../../composer/undoSend';
import { useT } from '../../i18n/I18nProvider';
import type { MessageKey } from '../../i18n';
import { type DraftProblem, type LocalDraft, holdRunning, parseRecipients } from '../../store/drafts';
import { type MailStoreCaller, cancelSend, draftProblem, queueSend, saveDraft } from '../../store/mailbox';

export interface ComposerFields {
  to: string;
  cc: string;
  subject: string;
  body: string;
}

export type ComposerStatus =
  | { readonly step: 'editing' }
  | { readonly step: 'saving' }
  | { readonly step: 'saved' }
  | { readonly step: 'review'; readonly review: SendReview }
  | { readonly step: 'holding'; readonly until: number }
  | { readonly step: 'undone' }
  | { readonly step: 'queued' }
  | { readonly step: 'error'; readonly problem: DraftProblem | 'failed' };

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
}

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
  undoSeconds, onUndoSecondsChange,
}: ComposerViewProps) {
  const t = useT();
  const queued = status.step === 'queued';
  const holding = status.step === 'holding';
  const reviewing = status.step === 'review';
  const locked = queued || holding || reviewing;
  const busy = status.step === 'saving';
  const over = size?.state === 'over';
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!locked && !busy && !over) onSend();
  };
  const field = (k: keyof ComposerFields) => ({
    value: fields[k],
    readOnly: locked,
    onChange: (e: { currentTarget: { value: string } }) => onChange({ ...fields, [k]: e.currentTarget.value }),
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
      <h2 id="composer-title">{t('mail.compose.title')}</h2>
      <label htmlFor="composer-to">{t('mail.compose.to')}</label>
      <input id="composer-to" type="email" multiple autoComplete="email" {...field('to')} />
      <label htmlFor="composer-cc">{t('mail.compose.cc')}</label>
      <input id="composer-cc" type="email" multiple autoComplete="email" {...field('cc')} />
      <label htmlFor="composer-subject">{t('mail.compose.subject')}</label>
      <input id="composer-subject" type="text" {...field('subject')} />
      <label htmlFor="composer-body">{t('mail.compose.body')}</label>
      <textarea id="composer-body" rows={12} {...field('body')} onPaste={pasteBody} />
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
            <button type="submit" disabled={busy || over}>{t('mail.compose.send')}</button>
            {undoSeconds !== undefined && onUndoSecondsChange ? (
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
        {holding && <p role="status">{t('mail.compose.holdingNote')}</p>}
        {status.step === 'undone' && <p role="status">{t('mail.compose.undone')}</p>}
        {queued && <p role="status">{t('mail.compose.queued')}</p>}
        {size?.state === 'near' && sizeParams && <p role="status" data-size="near">{t('mail.compose.size.near', sizeParams)}</p>}
        {status.step === 'error' && <p role="alert">{t(problemMessage(status.problem))}</p>}
      </div>
      {over && sizeParams ? <p role="alert" data-size="over">{t('mail.compose.size.over', sizeParams)}</p> : null}
    </form>
  );
}

export interface ComposerProps {
  store: MailStoreCaller;
  accountId: string;
  /** Re-open an existing draft or pending send. */
  draft?: LocalDraft;
  /** Fields of a new draft (an applied AI reply draft: subject and body; never recipients). */
  initial?: Partial<ComposerFields>;
  /** P13.06: the AI panel over the draft; omitted = no AI. */
  ai?: AiSource;
  newId?: () => string;
  /** The send left the Undo Send hold (the runtime may dispatch it now). */
  onQueued?(draft: LocalDraft): void;
  /** P12.02: the mailbox's own addresses; omitted = the store's `ownAddresses` (From of cached sent mail). */
  own?: readonly string[];
  /** P12.02: the original of a Reply all (recipients prefilled from it, previewed before sending). */
  replyAllOf?: OriginalAddresses;
  /** P12.02: the mailbox's message size limit in bytes, when known. */
  messageLimitBytes?: number;
  /** P12.02: Undo Send window in seconds; omitted = the device setting (default 10 s). */
  undoSendSeconds?: number;
}

const fieldsOf = (d?: LocalDraft): ComposerFields =>
  d ? { to: d.to.join(', '), cc: d.cc.join(', '), subject: d.subject, body: d.body } : { to: '', cc: '', subject: '', body: '' };

function replyFields(original: OriginalAddresses, own: readonly string[]): Pick<ComposerFields, 'to' | 'cc'> {
  const r = replyAllRecipients(original, own);
  return { to: r.to.join(', '), cc: r.cc.join(', ') };
}

function startStatus(draft?: LocalDraft): ComposerStatus {
  if (draft?.status !== 'pending_send') return { step: 'editing' };
  if (draft.sendAfter && holdRunning(draft, new Date().toISOString())) return { step: 'holding', until: Date.parse(draft.sendAfter) };
  return { step: 'queued' };
}

export function Composer({
  store, accountId, draft, initial, ai, newId = () => crypto.randomUUID(), onQueued, own: ownProp, replyAllOf, messageLimitBytes,
  undoSendSeconds: undoProp,
}: ComposerProps) {
  const t = useT();
  const [draftId] = useState(() => draft?.draftId ?? newId());
  const [own, setOwn] = useState<readonly string[]>(() => ownProp ?? []);
  const [fields, setFields] = useState<ComposerFields>(() => {
    if (draft) return fieldsOf(draft);
    const base = { ...fieldsOf(), ...initial };
    return replyAllOf ? { ...base, ...replyFields(replyAllOf, ownProp ?? []) } : base;
  });
  const prefill = useRef<Pick<ComposerFields, 'to' | 'cc'> | null>(replyAllOf && !draft ? { to: fields.to, cc: fields.cc } : null);
  const [aiOpen, setAiOpen] = useState(false);
  const [undoBody, setUndoBody] = useState<string | null>(null);
  const [undoS, setUndoS] = useState(() => (undoProp === undefined ? UNDO_SEND_DEFAULT_S : undoSendSeconds(undoProp)));
  const [now, setNow] = useState(() => Date.now());
  const queuedDraft = useRef<LocalDraft | null>(draft?.status === 'pending_send' ? draft : null);
  const [status, setStatus] = useState<ComposerStatus>(() => startStatus(draft));

  useEffect(() => {
    if (ownProp) return;
    let live = true;
    store.call('ownAddresses', accountId).then((a) => {
      if (!live || !a.length) return;
      setOwn(a);
      // A Reply all prefilled before the own addresses were known drops them, unless the user already edited it.
      if (replyAllOf && prefill.current) {
        const before = prefill.current;
        const next = replyFields(replyAllOf, a);
        prefill.current = next;
        setFields((f) => (f.to === before.to && f.cc === before.cc ? { ...f, ...next } : f));
      }
    }, () => undefined);
    return () => {
      live = false;
    };
  }, [store, accountId, ownProp, replyAllOf]);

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

  const applyAi = (a: AiApply) => {
    if (a.kind !== 'replace_draft') return;
    setUndoBody(a.previous);
    setFields((f) => ({ ...f, body: a.body }));
    setStatus({ step: 'editing' });
  };
  const fail = (e: unknown) => setStatus({ step: 'error', problem: draftProblem(e) ?? 'failed' });
  const save = () => saveDraft(store, {
    draftId, accountId, to: parseRecipients(fields.to), cc: parseRecipients(fields.cc), subject: fields.subject, body: fields.body,
  });
  const size: ComposerSize | null = messageLimitBytes
    ? (() => {
      const bytes = estimateMessageBytes({ subject: fields.subject, text: fields.body });
      return { state: sizeState(bytes, messageLimitBytes), bytes, limit: messageLimitBytes };
    })()
    : null;
  const hold = () => {
    setStatus({ step: 'saving' });
    queueSend(store, draftId, undoS * 1000).then((d) => {
      queuedDraft.current = d;
      const end = d.sendAfter ? Date.parse(d.sendAfter) : NaN;
      if (Number.isFinite(end) && end > Date.now()) {
        setStatus({ step: 'holding', until: end });
      } else {
        setStatus({ step: 'queued' });
        onQueued?.(d);
      }
    }, fail);
  };
  const queued = status.step === 'queued' || status.step === 'holding';
  return (
    <>
    <ComposerView
      fields={fields}
      status={status}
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
        setFields(f);
        setStatus({ step: 'editing' });
      }}
      onSave={() => {
        setStatus({ step: 'saving' });
        save().then(() => setStatus({ step: 'saved' }), fail);
      }}
      onSend={() => {
        if (size?.state === 'over') return;
        setStatus({ step: 'saving' });
        save().then(() => {
          const review = sendReview({ to: parseRecipients(fields.to), cc: parseRecipients(fields.cc) }, {
            own, ...(replyAllOf ? { replyAllOf } : {}),
          });
          if (review) setStatus({ step: 'review', review });
          else hold();
        }, fail);
      }}
      onConfirmSend={hold}
      onBackToEdit={() => setStatus({ step: 'editing' })}
      onUndoSend={() => {
        cancelSend(store, draftId).then(() => {
          queuedDraft.current = null;
          setStatus({ step: 'undone' });
        }, fail);
      }}
      onCancelSend={() => {
        cancelSend(store, draftId).then(() => {
          queuedDraft.current = null;
          setStatus({ step: 'editing' });
        }, fail);
      }}
    />
    {ai && !queued ? (
      <div className="composer-ai">
        <button type="button" data-action="ai-toggle" aria-expanded={aiOpen} onClick={() => setAiOpen((o) => !o)}>{t('ai.open')}</button>
        {undoBody !== null ? (
          <button type="button" data-action="ai-undo" onClick={() => {
            setFields((f) => ({ ...f, body: undoBody }));
            setUndoBody(null);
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
