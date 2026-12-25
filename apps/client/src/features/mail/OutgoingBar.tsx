// SPDX-License-Identifier: AGPL-3.0-only
// Outgoing messages (P21.06, UX-04; docs/product/ux.md "What becomes of a send"): what the user sent and no provider is
// known to have accepted yet, one of the notices of the shell (P22.02), so it is there without the composer and in Settings.
// It reads the local store, the only place that knows: held for Undo Send (with the countdown), on its way, waiting for
// the connection, not sent (why, Edit, Dismiss) or uncertain. Failed and uncertain messages stay until the user acts, over
// a reload too. A send scheduled for later belongs to the Scheduled view until its time. "Sent" says that the provider
// accepted the message, never that anybody received it.
import { useContext, useEffect, useId, useRef, useState } from 'react';
import { restFocus } from '../../design/controls/layer';
import { secondsLeft } from '../../composer/undoSend';
import { OpenDraftsContext } from '../../composer/openDrafts';
import { useT } from '../../i18n/I18nProvider';
import type { MessageKey } from '../../i18n';
import { holdRunning, isUnsent, type LocalDraft, scheduledLater } from '../../store/drafts';
import type { MailStoreCaller } from '../../store/mailbox';
import { useLeaveAfter } from '../shell/useLeaveAfter';
import { draftRecipients } from './DraftsView';

export interface OutgoingBarProps {
  store: MailStoreCaller;
  /** Bumped by the mail runtimes whenever a run changed something. */
  refreshKey?: number;
  /** Runs that mailbox now: the undo delay of a send is over. */
  kick?(accountId: string): void;
  /** Opens a draft in the composer (after Undo or Edit). */
  onOpen(draftId: string): void;
  /** P22.02: told whether it shows anything. */
  onShown?(shown: boolean): void;
}

type Phase = 'held' | 'sending' | 'waiting' | 'failed' | 'unknown';

function phaseOf(d: LocalDraft, now: number): Phase {
  if (d.status === 'failed' || d.status === 'unknown') return d.status;
  if (d.status !== 'pending_send') return 'sending';
  if (holdRunning(d, new Date(now).toISOString())) return 'held';
  return d.waiting ? 'waiting' : 'sending';
}

const REASONS: Readonly<Record<string, MessageKey>> = {
  draft_changed: 'mail.outgoing.reason.draftChanged',
  conflict: 'mail.outgoing.reason.draftChanged',
  plan_downgraded: 'mail.outgoing.reason.planDowngraded',
  credentials_revoked: 'mail.outgoing.reason.signIn',
  unauthorized: 'mail.outgoing.reason.signIn',
  account_disconnected: 'mail.outgoing.reason.disconnected',
  permission_denied: 'mail.outgoing.reason.notAllowed',
  scope_required: 'mail.outgoing.reason.notAllowed',
  message_too_large: 'mail.outgoing.reason.tooLarge',
  too_large: 'mail.outgoing.reason.tooLarge',
  transient: 'mail.outgoing.reason.unreachable',
  rate_limited: 'mail.outgoing.reason.unreachable',
  not_found: 'mail.outgoing.reason.notFound',
};

export function sendFailure(code: string | null | undefined): MessageKey {
  return REASONS[code ?? ''] ?? 'mail.outgoing.reason.refused';
}

/** Which message it is: its subject and recipients. */
function Message({ id, draft }: { id?: string; draft: LocalDraft }) {
  const t = useT();
  return (
    <span id={id} className="outgoing-about">
      <strong dir="auto">{draft.subject || t('mail.message.noSubject')}</strong>{' '}<span dir="auto">{draftRecipients(draft)}</span>
    </span>
  );
}

/** How long "Sent" stays while nobody is on it. */
const SENT_MS = 10_000;

function Sent({ draft, onEnd }: { draft: LocalDraft; onEnd(): void }) {
  const t = useT();
  const row = useRef<HTMLLIElement>(null);
  useLeaveAfter(row, SENT_MS, draft, onEnd);
  return (
    <li ref={row} data-send="sent" data-draft-id={draft.draftId}>
      <Message draft={draft} />{' '}
      <span role="status" className="outgoing-state">{t('mail.outgoing.sent')}</span>
    </li>
  );
}
const MAX_TIMEOUT_MS = 2 ** 31 - 1;

export function OutgoingBar({ store, refreshKey, kick, onOpen, onShown }: OutgoingBarProps) {
  const t = useT();
  const title = useId();
  const openDrafts = useContext(OpenDraftsContext);
  const [turn, setTurn] = useState(0);
  const [sends, setSends] = useState<readonly LocalDraft[]>([]);
  const [now, setNow] = useState(() => Date.now());
  const [sent, setSent] = useState<readonly LocalDraft[]>([]);
  const [asking, setAsking] = useState<string | null>(null);
  const [tooLate, setTooLate] = useState(false);

  useEffect(() => openDrafts.subscribe(() => setTurn((n) => n + 1)), [openDrafts]);
  useEffect(() => openDrafts.onSent((d) => setSent((all) => [...all.filter((x) => x.draftId !== d.draftId), d])), [openDrafts]);
  useEffect(() => {
    let live = true;
    store.call('listDrafts').then((all) => {
      if (!live) return;
      setSends(all.filter(isUnsent));
      setNow(Date.now());
    }, () => undefined);
    return () => {
      live = false;
    };
  }, [store, refreshKey, turn]);
  // The next moment something here changes by itself: a second of a countdown, or the time of a scheduled send.
  useEffect(() => {
    const until = (at: string | null | undefined, step: number) => {
      const left = Date.parse(at ?? '') - now;
      return left > 0 ? [Math.min(left, step === 0 ? left : left % step || step)] : [];
    };
    const waits = sends.flatMap((d) => [...(d.status === 'pending_send' ? until(d.sendAfter, 1000) : []), ...until(d.sendAt, 0)]);
    if (waits.length === 0) return undefined;
    const h = setTimeout(() => setNow(Date.now()), Math.min(...waits, MAX_TIMEOUT_MS));
    return () => clearTimeout(h);
  }, [sends, now]);
  const held = useRef(new Set<string>());
  useEffect(() => {
    for (const d of sends) {
      if (phaseOf(d, now) === 'held') held.current.add(d.draftId);
      else if (held.current.delete(d.draftId) && d.status === 'pending_send') kick?.(d.accountId);
    }
  }, [sends, now, kick]);

  // Focus stays in the page when the row or button that had it goes away.
  const section = useRef<HTMLElement>(null);
  const focused = useRef<Element | null>(null);
  useEffect(() => {
    const last = focused.current;
    if (!last || last.isConnected) return;
    focused.current = null;
    if (document.activeElement !== null && document.activeElement !== document.body) return;
    if (section.current) section.current.focus();
    else restFocus();
  });

  const reopen = async (method: 'cancelSend' | 'reopenSend', d: LocalDraft) => {
    setTooLate(false);
    const draft = await store.call(method, d.draftId).catch(() => null);
    openDrafts.changed();
    if (draft) onOpen(draft.draftId);
    else setTooLate(true);
  };
  const dismiss = async (d: LocalDraft) => {
    setAsking(null);
    await store.call('dismissSend', d.draftId).catch(() => undefined);
    openDrafts.changed();
  };

  // what can still be undone comes first: a long list scrolls inside its card
  const all = sends.filter((d) => !scheduledLater(d, now));
  const shown = [...all.filter((d) => phaseOf(d, now) === 'held'), ...all.filter((d) => phaseOf(d, now) !== 'held')];
  const any = shown.length > 0 || sent.length > 0 || tooLate;
  useEffect(() => {
    onShown?.(any);
  }, [any, onShown]);
  if (!any) return null;
  const leaving = shown.some((d) => d.status === 'pending_send');
  return (
    <section className="outgoing" ref={section} tabIndex={-1} aria-labelledby={title} data-outgoing={shown.length}
      onFocus={(e) => { focused.current = e.target; }}>
      <h2 id={title} className="visually-hidden">{t('mail.outgoing.title')}</h2>
      {leaving ? <p className="outgoing-hint" data-part="keep-open">{t('mail.outgoing.keepOpen')}</p> : null}
      {tooLate ? <p role="alert" data-part="too-late">{t('mail.outgoing.tooLate')}</p> : null}
      <ul className="outgoing-list">
        {shown.map((d) => {
          const phase = phaseOf(d, now);
          const about = `${title}-${d.draftId}`;
          const ended = phase === 'failed' || phase === 'unknown';
          return (
            <li key={d.draftId} data-send={phase} data-draft-id={d.draftId} data-code={d.resultCode ?? ''}>
              <Message id={about} draft={d} />{' '}
              <span role={ended ? 'alert' : 'status'} className="outgoing-state">
                {t(`mail.outgoing.${phase}`)}{phase === 'failed' ? ` ${t(sendFailure(d.resultCode))}` : ''}
              </span>{' '}
              {phase === 'held' ? (
                <span data-part="countdown">{t('mail.outgoing.countdown', { seconds: secondsLeft(Date.parse(d.sendAfter ?? ''), now) })}</span>
              ) : null}
              {phase === 'held' || phase === 'waiting' ? (
                <button type="button" className="btn btn-quiet" data-action="undo-send" aria-describedby={about} onClick={() => void reopen('cancelSend', d)}>
                  {t('mail.compose.undo')}
                </button>
              ) : null}
              {ended && asking !== d.draftId ? (
                <>
                  <button type="button" className="btn btn-quiet" data-action="edit-send" aria-describedby={about} onClick={() => void reopen('reopenSend', d)}>
                    {t('mail.outgoing.edit')}
                  </button>
                  <button type="button" className="btn btn-quiet" data-action="dismiss-send" aria-describedby={about} onClick={() => setAsking(d.draftId)}>
                    {t('mail.actions.dismiss')}
                  </button>
                </>
              ) : null}
              {ended && asking === d.draftId ? (
                <div role="alertdialog" aria-label={t('mail.outgoing.dismissTitle')} aria-describedby={`${about}-ask`}
                  onKeyDown={(e) => { if (e.key === 'Escape') setAsking(null); }}>
                  <p id={`${about}-ask`}>{t('mail.outgoing.dismissAsk')}</p>
                  <button type="button" className="btn btn-quiet" data-action="dismiss-send-cancel" autoFocus onClick={() => setAsking(null)}>{t('mail.outgoing.dismissNo')}</button>
                  <button type="button" className="btn btn-quiet" data-action="dismiss-send-confirm" onClick={() => void dismiss(d)}>{t('mail.outgoing.dismissYes')}</button>
                </div>
              ) : null}
            </li>
          );
        })}
        {sent.map((d) => <Sent key={d.draftId} draft={d} onEnd={() => setSent((all) => all.filter((x) => x !== d))} />)}
      </ul>
    </section>
  );
}
