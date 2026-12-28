// SPDX-License-Identifier: AGPL-3.0-only
// Outgoing messages (P21.06, UX-04; docs/product/ux.md "What becomes of a send"): what the user sent and no provider is
// known to have accepted yet, one of the notices of the shell (P22.02), so it is there without the composer and in Settings.
// It reads the local store, the only place that knows: held for Undo Send (with the countdown), on its way, waiting for
// the connection, for a provider that is away (P23.06), or for a new sign-in to its mailbox (P22.34). Messages that were not sent, or that may have been, are one line that leads to the list "Not sent"
// (UnsentList.tsx, P22.03). A send scheduled for later belongs to the Scheduled view until its time. "Sent" says that the provider
// accepted the message, never that anybody received it.
import { useContext, useEffect, useId, useRef, useState } from 'react';
import { restFocus } from '../../design/controls/layer';
import { secondsLeft } from '../../composer/undoSend';
import { OpenDraftsContext } from '../../composer/openDrafts';
import { useT } from '../../i18n/I18nProvider';
import { holdRunning, isUnsent, type LocalDraft, scheduledLater, waitsForProvider } from '../../store/drafts';
import type { MailboxAccount } from '../../store/importance';
import type { MailStoreCaller } from '../../store/mailbox';
import { useLeaveAfter } from '../shell/useLeaveAfter';
import { draftRecipients } from './DraftsView';
import { isNotSent } from './unsent';

export interface OutgoingBarProps {
  store: MailStoreCaller;
  /** Bumped by the mail runtimes whenever a run changed something. */
  refreshKey?: number;
  /** Runs that mailbox now: the undo delay of a send is over. */
  kick?(accountId: string): void;
  /** Opens a draft in the composer (after Undo). */
  onOpen(draftId: string): void;
  /** Shows the list "Not sent". */
  onUnsent(): void;
  /** P22.02: told whether it shows anything. */
  onShown?(shown: boolean): void;
}

type Phase = 'held' | 'sending' | 'waiting' | 'provider' | 'signIn';
type States = ReadonlyMap<string, MailboxAccount['connectionState']>;

/**
 * `signIn`: the provider refused the sign-in of the mailbox; the server keeps its messages until it is renewed (P22.34).
 * `provider`: the server says that the provider is away (P23.06); a try that got no answer waits for the connection.
 */
function phaseOf(d: LocalDraft, now: number, states: States): Phase {
  if (d.status === 'pending_send' && holdRunning(d, new Date(now).toISOString())) return 'held';
  const state = states.get(d.accountId);
  if (state === 'auth_required') return 'signIn';
  const unanswered = d.status === 'pending_send' && d.waiting === true && !d.waitCode;
  if (waitsForProvider(d) || (state === 'degraded' && !unanswered)) return 'provider';
  if (d.status !== 'pending_send') return 'sending';
  return d.waiting ? 'waiting' : 'sending';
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

export function OutgoingBar({ store, refreshKey, kick, onOpen, onUnsent, onShown }: OutgoingBarProps) {
  const t = useT();
  const title = useId();
  const openDrafts = useContext(OpenDraftsContext);
  const [turn, setTurn] = useState(0);
  const [sends, setSends] = useState<readonly LocalDraft[]>([]);
  const [states, setStates] = useState<States>(new Map());
  const [now, setNow] = useState(() => Date.now());
  const [sent, setSent] = useState<readonly LocalDraft[]>([]);
  const [tooLate, setTooLate] = useState(false);

  useEffect(() => openDrafts.subscribe(() => setTurn((n) => n + 1)), [openDrafts]);
  useEffect(() => openDrafts.onHeld((d) => {
    setSends((all) => [d, ...all.filter((x) => x.draftId !== d.draftId)]);
    setNow(Date.now());
  }), [openDrafts]);
  useEffect(() => openDrafts.onSent((d) => {
    setSends((all) => all.filter((x) => x.draftId !== d.draftId));
    setSent((all) => [...all.filter((x) => x.draftId !== d.draftId), d]);
  }), [openDrafts]);
  useEffect(() => {
    let live = true;
    store.call('listDrafts').then((all) => {
      if (!live) return;
      setSends(all.filter(isUnsent));
      setNow(Date.now());
    }, () => undefined);
    store.call('listAccounts').then((all) => live && setStates(new Map(all.map((a) => [a.accountId, a.connectionState]))), () => undefined);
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
      if (phaseOf(d, now, states) === 'held') held.current.add(d.draftId);
      else if (held.current.delete(d.draftId) && d.status === 'pending_send') kick?.(d.accountId);
    }
  }, [sends, now, states, kick]);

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

  const undo = async (d: LocalDraft) => {
    setTooLate(false);
    const draft = await store.call('cancelSend', d.draftId).catch(() => null);
    openDrafts.changed();
    if (draft) onOpen(draft.draftId);
    else setTooLate(true);
  };

  // One row for each message: the store may still list one that was sent, until it is read again (P22.36).
  const gone = new Set(sent.map((d) => d.draftId));
  const open = sends.filter((d) => !gone.has(d.draftId));
  // what can still be undone comes first: a long list scrolls inside its card
  const unsent = open.filter(isNotSent).length;
  const all = open.filter((d) => !isNotSent(d) && !scheduledLater(d, now));
  const shown = [...all.filter((d) => phaseOf(d, now, states) === 'held'), ...all.filter((d) => phaseOf(d, now, states) !== 'held')];
  const any = shown.length > 0 || unsent > 0 || sent.length > 0 || tooLate;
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
      {unsent > 0 ? (
        <p role="alert" data-unsent-count={unsent}>
          <button type="button" className="btn btn-link" data-action="show-unsent" onClick={onUnsent}>{t('mail.health.failedSends', { count: unsent })}</button>
        </p>
      ) : null}
      <ul className="outgoing-list">
        {shown.map((d) => {
          const phase = phaseOf(d, now, states);
          const about = `${title}-${d.draftId}`;
          return (
            <li key={d.draftId} data-send={phase} data-draft-id={d.draftId}>
              <Message id={about} draft={d} />{' '}
              <span role="status" className="outgoing-state">{t(`mail.outgoing.${phase}`)}</span>{' '}
              {phase === 'held' ? (
                <span data-part="countdown">{t('mail.outgoing.countdown', { seconds: secondsLeft(Date.parse(d.sendAfter ?? ''), now) })}</span>
              ) : null}
              {phase !== 'sending' && d.status === 'pending_send' ? (
                <button type="button" className="btn btn-quiet" data-action="undo-send" aria-describedby={about} onClick={() => void undo(d)}>
                  {t('mail.actions.undo')}
                </button>
              ) : null}
            </li>
          );
        })}
        {sent.map((d) => <Sent key={d.draftId} draft={d} onEnd={() => setSent((all) => all.filter((x) => x !== d))} />)}
      </ul>
    </section>
  );
}
