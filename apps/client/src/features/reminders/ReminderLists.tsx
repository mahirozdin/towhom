// SPDX-License-Identifier: AGPL-3.0-only
// Snoozed, Scheduled and Follow-ups as lists in the list pane (P22.03, UX-09 "capability-aware; state and cancel visible"):
// rows like those of the mail, each with its state and, where it can be undone, the button that does it.
//   - A snoozed or followed message shows its sender and subject from this device and opens in the reader.
//   - A scheduled send shows its recipients and subject from the draft of this device; one made elsewhere has none here and
//     says "Scheduled message" with its time. The list says what this server can do: sends are held by the server and go out
//     with all devices off once the draft reached the provider; a send whose draft changed is paused, never sent; a read-only
//     mailbox lists without Cancel. A send that waits on this device (P12.10) comes first and is cancelled here.
//   - Snoozed says whether the server can notify this device (push) or the item only reappears in the list.
import { type ReactNode, useCallback, useEffect, useState } from 'react';
import { StateView } from '../../design/controls/StateView';
import { alarmClock, calendarClock, clock } from '../../design/icons/mail';
import { useLocale, useT } from '../../i18n/I18nProvider';
import { parseMailbox } from '../../reader/sender';
import type { LocalDraft } from '../../store/drafts';
import type { StoredMessage } from '../../store/localStore';
import type { MailStoreCaller } from '../../store/mailbox';
import type { ReminderView, ScheduledSendView } from '../../sync/reminders';
import { draftRecipients } from '../mail/DraftsView';
import { EntryList } from '../mail/EntryList';
import { EntryRow } from '../mail/EntryRow';
import { ListError } from '../mail/listStates';
import { ListSkeleton } from '../mail/ListSkeleton';
import type { RowAccount } from '../mail/rowAccount';
import { followupStatus, reasonKey, scheduledStatus } from './reminderTime';

export const REMINDER_LISTS = ['snoozed', 'scheduled', 'followups'] as const;
export type ReminderListName = (typeof REMINDER_LISTS)[number];
export type ReminderLoad = 'loading' | 'ready' | 'failed';

/** A scheduled send still on this device (not yet taken by the backend). */
export interface WaitingSend {
  draftId: string;
  accountId: string;
  sendAt: string;
}

export interface ReminderListsData {
  load: ReminderLoad;
  reminders: readonly ReminderView[];
  sends: readonly ScheduledSendView[];
  waiting: readonly WaitingSend[];
  pushAvailable: boolean;
  store: MailStoreCaller;
  now: Date;
  onCancel(reminderId: string): void;
  onCancelSend(operationId: string): void;
  /** Takes a waiting scheduled send back to an editable draft on this device. */
  onCancelWaiting(draftId: string): void;
  /** Asks the server again after the lists could not be loaded. */
  onRetry(): void;
}

export interface ReminderListProps extends ReminderListsData {
  name: ReminderListName;
  /** The mailbox of a row; omitted = there is only one. */
  account?: ((accountId: string) => RowAccount | undefined) | undefined;
  /** The message in the reader. */
  currentId: string | null;
  onOpen(message: StoredMessage): void;
}

/** What each list holds; a cancelled snooze or follow-up is in none. */
export const remindersOf = (reminders: readonly ReminderView[], kind: ReminderView['kind']) => reminders.filter((r) => r.kind === kind && r.state !== 'cancelled');

export function reminderCounts(d: Pick<ReminderListsData, 'reminders' | 'sends' | 'waiting'>): Record<ReminderListName, number> {
  return {
    snoozed: remindersOf(d.reminders, 'snooze').length,
    scheduled: d.waiting.length + d.sends.filter((s) => scheduledStatus(s) !== 'cancelled').length,
    followups: remindersOf(d.reminders, 'followup').length,
  };
}

/** The name of a button that stands in several rows: its text first, then which one. */
const named = (text: string, which: string) => `${text}: ${which}`;

function useTime() {
  const locale = useLocale();
  return useCallback((iso: string) => {
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? '' : new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(d);
  }, [locale]);
}

/** A time in a sentence stays on one line. */
const unbroken = (time: string) => time.replace(/\s/g, '\u00a0');

/** What this device knows of `ids`; null until it was read once. */
function useStored<T>(ids: readonly (string | null)[], read: (id: string) => Promise<T | null>): ReadonlyMap<string, T | null> | null {
  const key = ids.filter((id) => id !== null).join('\n');
  const [known, setKnown] = useState<ReadonlyMap<string, T | null> | null>(null);
  useEffect(() => {
    let live = true;
    const all = key === '' ? [] : key.split('\n');
    void Promise.all(all.map((id) => read(id).then((v) => [id, v] as const, () => [id, null] as const))).then((entries) => live && setKnown(new Map(entries)));
    return () => {
      live = false;
    };
  }, [key, read]);
  return known;
}

export function ReminderList(p: ReminderListProps) {
  const t = useT();
  const { name } = p;
  const count = reminderCounts(p)[name];
  return (
    <section className="reminders" aria-labelledby="workspace-list-title" data-reminders={p.load} data-list={name}>
      {name === 'followups' ? null : (
        <p className="reminder-hint" data-capability={name === 'snoozed' ? 'push' : 'scheduled'}>
          {name === 'scheduled' ? t('reminders.scheduled.capability') : p.pushAvailable ? t('reminders.snoozed.push') : t('reminders.snoozed.noPush')}
        </p>
      )}
      {p.load === 'failed' && count > 0 ? (
        <p role="alert" className="reminder-error">
          {t(LOAD_FAILED[name])}{name === 'scheduled' && p.waiting.length > 0 ? ` ${t('reminders.scheduled.waitingShown')}` : null}
        </p>
      ) : null}
      {name === 'scheduled' ? <ScheduledRows {...p} /> : <ReminderRows key={name} {...p} items={remindersOf(p.reminders, name === 'snoozed' ? 'snooze' : 'followup')} />}
    </section>
  );
}

const LOAD_FAILED = { snoozed: 'reminders.loadFailed', scheduled: 'reminders.scheduled.loadFailed', followups: 'reminders.loadFailed' } as const;

const ICON = { snoozed: alarmClock, scheduled: calendarClock, followups: clock } as const;

/** Nothing is said to be empty before it was read. */
function Rows({ name, load, count, empty, onRetry, children }: { name: ReminderListName; load: ReminderLoad; count: number; empty: string; onRetry(): void; children: ReactNode }) {
  const t = useT();
  if (count > 0) return <EntryList list={name}>{children}</EntryList>;
  if (load === 'failed') return <ListError text={t(LOAD_FAILED[name])} onRetry={onRetry} />;
  return load === 'ready' ? <StateView icon={ICON[name]} title={empty} className="inbox-empty">{name === 'followups' ? t('reminders.followups.emptyBody') : null}</StateView> : <ListSkeleton />;
}

function ReminderRows({ items, name, load, store, now, account, currentId, onOpen, onCancel, onRetry }: ReminderListProps & { items: readonly ReminderView[] }) {
  const t = useT();
  const time = useTime();
  const read = useCallback((id: string) => store.call('getMessage', id), [store]);
  const messages = useStored(items.map((r) => r.messageId), read);
  if (messages === null) return null;
  return (
    <Rows name={name} load={load} onRetry={onRetry} count={items.length} empty={name === 'snoozed' ? t('reminders.snoozed.empty') : t('reminders.followups.empty')}>
      {items.map((r) => {
        const m = r.messageId === null ? null : messages.get(r.messageId) ?? null;
        const from = parseMailbox(m?.envelope?.sender.trim() ?? '');
        const subject = r.threadId ? t('reminders.item.thread') : m?.envelope?.subject || t('reminders.item.noSubject');
        const status = r.kind === 'followup' ? followupStatus(r, now) : r.state === 'due' || Date.parse(r.dueAt) <= now.getTime() ? 'back' : 'until';
        const undo = r.kind === 'snooze' ? t('reminders.item.unsnooze') : t('reminders.item.stop');
        return (
          <EntryRow key={r.id} below itemClassName="reminder-item" data={{ 'data-reminder-id': r.id, 'data-state': r.state, 'data-status': status }}
            name={from.name || from.address || t('mail.message.noSender')} subject={subject} state line={<span className="reminder-state">{t(`reminders.status.${status}`, { time: unbroken(time(r.dueAt)) })}</span>}
            account={account?.(r.accountId)} current={m !== null && m.messageId === currentId} onOpen={m ? () => onOpen(m) : undefined}>
            {r.state === 'pending' || r.state === 'due' ? (
              <button type="button" className="btn btn-quiet" data-action="cancel-reminder" aria-label={named(undo, subject)} onClick={() => onCancel(r.id)}>
                {undo}
              </button>
            ) : null}
          </EntryRow>
        );
      })}
    </Rows>
  );
}

function ScheduledRows({ sends, waiting, load, store, account, onCancelSend, onCancelWaiting, onRetry }: ReminderListProps) {
  const t = useT();
  const time = useTime();
  const read = useCallback((id: string) => store.call('getDraft', id), [store]);
  const drafts = useStored<LocalDraft>([...waiting, ...sends].map((s) => s.draftId), read);
  if (drafts === null) return null;
  /** Who and what, when this device has the draft. */
  const about = (draftId: string) => {
    const d = drafts.get(draftId);
    if (!d) return { name: t('reminders.scheduled.message'), nobody: true };
    const to = draftRecipients(d);
    return { name: to || t('mail.drafts.noRecipient'), nobody: to === '', subject: d.subject || t('mail.message.noSubject') };
  };
  return (
    <Rows name="scheduled" load={load} onRetry={onRetry} count={sends.length + waiting.length} empty={t('reminders.scheduled.empty')}>
      {waiting.map((w) => (
        <EntryRow key={`local-${w.draftId}`} below itemClassName="reminder-item" data={{ 'data-draft-id': w.draftId, 'data-status': 'waiting_for_sync' }} {...about(w.draftId)}
          state line={<span className="reminder-state">{t('reminders.scheduled.waiting', { time: time(w.sendAt) })}</span>} account={account?.(w.accountId)}>
          <button type="button" className="btn btn-quiet" data-action="cancel-waiting-send" aria-label={named(t('reminders.scheduled.cancel'), time(w.sendAt))}
            onClick={() => onCancelWaiting(w.draftId)}>{t('reminders.scheduled.cancel')}</button>
        </EntryRow>
      ))}
      {sends.map((s) => {
        const status = scheduledStatus(s);
        const reason = reasonKey(s.resultCode);
        return (
          <EntryRow key={s.operationId} below itemClassName="reminder-item" data={{ 'data-operation-id': s.operationId, 'data-status': status }} {...about(s.draftId)} account={account?.(s.accountId)} state
            line={(
              <>
                <span className="reminder-state">{t(`reminders.scheduled.${status}`, { time: time(s.sendAt) })}</span>
                {reason ? <span className="reminder-reason inbox-reason">{t(`reminders.reason.${reason}`)}</span> : null}
                {s.canCancel || status === 'cancelled' ? null : <span className="inbox-reason">{t('reminders.scheduled.readOnly')}</span>}
              </>
            )}>
            {s.canCancel ? (
              <button type="button" className="btn btn-quiet" data-action="cancel-send" aria-label={named(t('reminders.scheduled.cancel'), time(s.sendAt))}
                onClick={() => onCancelSend(s.operationId)}>{t('reminders.scheduled.cancel')}</button>
            ) : null}
          </EntryRow>
        );
      })}
    </Rows>
  );
}
