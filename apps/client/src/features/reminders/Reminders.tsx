// SPDX-License-Identifier: AGPL-3.0-only
// Snoozed, Scheduled and Follow-ups (P12.04, UX-09: "capability-aware; state and cancel visible"; docs/product/ux.md).
//   - `useReminders`: the workspace's reminder state over a `RemindersSource` (sync/reminders.ts): the caller's
//     reminders, scheduled sends and working hours; which list rows a live snooze hides (the row returns by itself at
//     its time, also offline); the picker for Snooze / Follow up on the open message or the selection.
//   - `list`: the three lists of the list pane (ReminderLists.tsx, P22.03), `counts` for their entries in the mailbox tree.
//   - P12.10: a send scheduled in the composer waits on this device until the backend takes it (offline, or the
//     backend answered `waiting_for_sync`): Scheduled lists it first as waiting for sync, cancellable here
//     (the local queue) until the dispatcher pinned it; the workspace's composer gets the working hours (`hours`).
//   - P21.06: a scheduled send the backend took stays in the store as `sending`. Until its time this list owns it: what the
//     list says about it (the user cancelled it, the server did) is taken over, so its text is a draft again or a failed send.
//   - P21.18 (reminderLoads.ts): the three lists are asked for once, then after the user's own change here and after a hint
//     (sync/hints.ts) that concerns them: a send that moved, a mailbox that came or went, the connection being back, new
//     mail while a follow-up waits. Any other `refreshKey` asks at most once per five minutes; it always reads the sends
//     that wait on this device, which costs no request.
//   - `WorkingHoursEditor`: days and a daily window in a time zone (UX-12 setting; the backend pushes due reminders
//     only inside them, and the presets start at the next working start); in Settings since P22.03.
// Snooze and follow-up are view state on the backend: nothing here moves, flags or deletes mail at the provider (I-07).
import { type ReactNode, useCallback, useContext, useEffect, useId, useMemo, useRef, useState } from 'react';
import { trapTab } from '../../design/focusTrap';
import { useLocale, useT } from '../../i18n/I18nProvider';
import type { StoredMessage } from '../../store/localStore';
import { OpenDraftsContext } from '../../composer/openDrafts';
import type { LocalDraft } from '../../store/drafts';
import { type MailStoreCaller, cancelSend as cancelLocalSend } from '../../store/mailbox';
import type {
  ReminderKind, ReminderView, RemindersSource, ScheduledSendView, WorkingHoursInput, WorkingHoursView,
} from '../../sync/reminders';
import type { MailHints } from '../../sync/hints';
import { ReminderLoads } from './reminderLoads';
import { ReminderList, type ReminderListName, type ReminderListProps, type ReminderListsData, type ReminderLoad, type WaitingSend, reminderCounts } from './ReminderLists';
import { type SnoozePreset, clockToMinutes, customTime, deviceTimeZone, hiddenBySnooze, isTimeZone, minutesToClock, nextSnoozeEnd, presetTime } from './reminderTime';

export interface WorkspaceReminders {
  source: RemindersSource;
  /** The server can push to this device (capabilities.push and a registered subscription). */
  pushAvailable: boolean;
  /** P21.18: what the mail runtimes noticed; omitted = only the user's own changes and the pause below reload. */
  hints?: MailHints;
  /** Clock (tests); default `new Date()`. */
  now?: () => Date;
}

interface Picking {
  kind: ReminderKind;
  messages: readonly StoredMessage[];
}

const PRESETS: readonly SnoozePreset[] = ['laterToday', 'tomorrow', 'nextWeek'];

function useNow(now?: () => Date): () => Date {
  return useCallback(() => (now ? now() : new Date()), [now]);
}

function useTime() {
  const locale = useLocale();
  return useCallback((iso: string | Date) => {
    const d = typeof iso === 'string' ? new Date(iso) : iso;
    return Number.isNaN(d.getTime()) ? '' : new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(d);
  }, [locale]);
}

export interface RemindersState {
  /** Leaves out what a live snooze hides. */
  visible(items: readonly StoredMessage[]): StoredMessage[];
  /** Opens the picker for `messages`. */
  start(kind: ReminderKind, messages: readonly StoredMessage[]): void;
  /** One of the lists, for the list pane. */
  list(name: ReminderListName, props: Pick<ReminderListProps, 'account' | 'currentId' | 'onOpen'>): ReactNode;
  /** The entries of each list; null without reminders. */
  counts: Record<ReminderListName, number> | null;
  /** A change that did not go through, whatever list shows. */
  problem: ReactNode;
  picker: ReactNode;
  /** Snooze / Follow up buttons for the open message. */
  buttons(message: StoredMessage): ReactNode;
  /** P12.10: the user's working hours (null until loaded or without reminders), for the composer's send times. */
  hours: WorkingHoursView | null;
  /** P12.10: reload (a send was scheduled). */
  refresh(): void;
}

async function localScheduled(store: MailStoreCaller): Promise<WaitingSend[]> {
  try {
    const drafts: LocalDraft[] = await store.call('listDrafts');
    return drafts.filter((d) => d.status === 'pending_send' && d.sendAt).map((d) => ({ draftId: d.draftId, accountId: d.accountId, sendAt: d.sendAt as string }));
  } catch {
    return [];
  }
}

export function useReminders(config: WorkspaceReminders | undefined, store: MailStoreCaller, refreshKey?: number,
  onChanged?: () => void, onSnoozed?: (messageIds: readonly string[]) => void): RemindersState {
  const now = useNow(config?.now);
  const [reminders, setReminders] = useState<ReminderView[]>([]);
  const [sends, setSends] = useState<ScheduledSendView[]>([]);
  const [waiting, setWaiting] = useState<WaitingSend[]>([]);
  const [hours, setHours] = useState<WorkingHoursView | null>(null);
  const [load, setLoad] = useState<ReminderLoad>('loading');
  const [picking, setPicking] = useState<Picking | null>(null);
  const [tick, setTick] = useState(0);
  const [failed, setFailed] = useState(false);

  const openDrafts = useContext(OpenDraftsContext);
  const showWaiting = useCallback((local: WaitingSend[]) => setWaiting((was) => (was.length + local.length === 0 ? was : local)), []);
  const read = useCallback(async (): Promise<boolean> => {
    if (!config) return true;
    const local = localScheduled(store).then(showWaiting);
    return Promise.all([config.source.list(), config.source.scheduledSends(), config.source.workingHours()]).then(async ([r, s, h]) => {
      await local;
      setReminders(r);
      setSends(s);
      setHours(h);
      setLoad('ready');
      const settled = await Promise.all(s.filter((x) => x.state === 'cancelled' || x.state === 'provider_draft')
        .map((x) => store.call('settleSend', x.draftId, { operationId: x.operationId, state: x.state, resultCode: x.resultCode }).catch(() => null)));
      if (settled.some((x) => x !== null)) openDrafts.changed();
      return true;
    }, async () => {
      await local;
      setLoad('failed');
      return false;
    });
  }, [config, store, openDrafts, showWaiting]);
  const loads = useMemo(() => new ReminderLoads(read, now), [read, now]);
  const reload = useCallback(() => loads.load(), [loads]);
  useEffect(() => {
    if (!config) return;
    void localScheduled(store).then(showWaiting);
    loads.refresh();
  }, [config, store, loads, showWaiting, refreshKey]);
  const followed = useRef(false);
  useEffect(() => {
    followed.current = reminders.some((r) => r.kind === 'followup' && (r.state === 'pending' || r.state === 'due'));
  }, [reminders]);
  const hints = config?.hints;
  useEffect(() => hints?.subscribe((hint) => {
    if (hint !== 'arrived' || followed.current) void loads.load();
  }), [hints, loads]);

  // A hidden row comes back by itself when its snooze ends.
  useEffect(() => {
    const end = nextSnoozeEnd(reminders, now());
    if (end === null) return undefined;
    const h = setTimeout(() => setTick((n) => n + 1), Math.min(Math.max(end - now().getTime(), 0) + 50, 2 ** 31 - 1));
    return () => clearTimeout(h);
  }, [reminders, now, tick]);

  // Recomputed on every render (cheap); `tick` re-renders when the soonest snooze ends.
  const hidden = hiddenBySnooze(reminders, now());
  const visible = (items: readonly StoredMessage[]) => (
    hidden.messages.size === 0 && hidden.threads.size === 0
      ? [...items]
      : items.filter((m) => !hidden.messages.has(m.messageId) && !hidden.threads.has(m.threadId))
  );

  const pick = useCallback((at: Date) => {
    if (!config || !picking) return;
    const { kind, messages } = picking;
    setPicking(null);
    setFailed(false);
    void Promise.all(messages.map((m) => config.source.create(kind, m.accountId, { messageId: m.messageId }, at)))
      .then(() => {
        // before the rows leave the list, so the workspace still knows what comes next (P21.02)
        if (kind === 'snooze') onSnoozed?.(messages.map((m) => m.messageId));
        return reload();
      }, () => setFailed(true))
      .then(() => onChanged?.());
  }, [config, picking, reload, onChanged, onSnoozed]);

  const cancel = useCallback((id: string) => {
    if (!config) return;
    setFailed(false);
    void config.source.cancel(id).then(() => reload(), () => setFailed(true)).then(() => onChanged?.());
  }, [config, reload, onChanged]);
  const cancelSend = useCallback((operationId: string) => {
    if (!config) return;
    setFailed(false);
    void config.source.cancelSend(operationId).then(() => reload(), () => setFailed(true));
  }, [config, reload]);
  const cancelWaiting = useCallback((draftId: string) => {
    setFailed(false);
    void cancelLocalSend(store, draftId).then(() => reload(), () => setFailed(true));
  }, [store, reload]);
  const lists: ReminderListsData | null = config ? {
    load, reminders, sends, waiting: waiting.filter((w) => !sends.some((s) => s.draftId === w.draftId)), pushAvailable: config.pushAvailable, store, now: now(),
    onCancel: cancel, onCancelSend: cancelSend, onCancelWaiting: cancelWaiting,
  } : null;

  return {
    visible,
    hours,
    refresh: () => void reload(),
    start: (kind, messages) => {
      if (config && messages.length > 0) setPicking({ kind, messages });
    },
    list: (name, props) => (lists ? <ReminderList name={name} {...lists} {...props} /> : null),
    counts: lists && reminderCounts(lists),
    problem: failed ? <ReminderProblem /> : null,
    picker: config && picking ? (
      <ReminderPicker kind={picking.kind} count={picking.messages.length} hours={hours} now={now()} onPick={pick}
        onClose={() => setPicking(null)} />
    ) : null,
    buttons: (m) => (config ? (
      <span className="reminder-buttons" role="group">
        <button type="button" data-action="snooze" onClick={() => setPicking({ kind: 'snooze', messages: [m] })}><ButtonLabel kind="snooze" /></button>
        <button type="button" data-action="follow-up" onClick={() => setPicking({ kind: 'followup', messages: [m] })}><ButtonLabel kind="followup" /></button>
      </span>
    ) : null),
  };
}

function ReminderProblem() {
  return <p role="alert" className="reminder-error list-notice">{useT()('reminders.actionFailed')}</p>;
}

function ButtonLabel({ kind }: { kind: ReminderKind }) {
  const t = useT();
  return <>{kind === 'snooze' ? t('reminders.action.snooze') : t('reminders.action.followup')}</>;
}

export interface ReminderPickerProps {
  kind: ReminderKind;
  count: number;
  hours: WorkingHoursView | null;
  now: Date;
  onPick(at: Date): void;
  onClose(): void;
}

/** Snooze / Follow up time choice: three presets and a custom time; Escape or Close leaves without a change. */
export function ReminderPicker({ kind, count, hours, now, onPick, onClose }: ReminderPickerProps) {
  const t = useT();
  const time = useTime();
  const title = useId();
  const [custom, setCustom] = useState('');
  const at = customTime(custom, now);
  return (
    <div className="reminder-picker" role="dialog" aria-modal="true" aria-labelledby={title} data-reminder-picker={kind}
      onKeyDown={(e) => {
        if (trapTab(e, e.currentTarget)) return;
        if (e.key === 'Escape') onClose();
      }}>
      <h3 id={title}>{kind === 'snooze' ? t('reminders.picker.snoozeTitle', { count }) : t('reminders.picker.followupTitle', { count })}</h3>
      {kind === 'followup' ? <p className="reminder-hint">{t('reminders.picker.followupHint')}</p> : null}
      <ul className="reminder-presets">
        {PRESETS.map((p) => {
          const when = presetTime(p, now, hours);
          return (
            <li key={p}>
              <button type="button" data-preset={p} autoFocus={p === 'laterToday'} onClick={() => onPick(when)}>
                {t(`reminders.preset.${p}`)} <span className="reminder-when">{time(when)}</span>
              </button>
            </li>
          );
        })}
      </ul>
      <label className="reminder-custom">
        <span>{t('reminders.picker.custom')}</span>
        <input type="datetime-local" id="reminder-custom-time" value={custom} onChange={(e) => setCustom(e.currentTarget.value)} />
      </label>
      {custom !== '' && at === null ? <p role="alert" className="reminder-error">{t('reminders.picker.pastTime')}</p> : null}
      <div className="reminder-picker-actions">
        <button type="button" data-action="reminder-custom" disabled={at === null} onClick={() => at && onPick(at)}>{t('reminders.picker.set')}</button>
        <button type="button" data-action="reminder-close" onClick={onClose}>{t('reminders.picker.close')}</button>
      </div>
    </div>
  );
}

const DAYS = [1, 2, 3, 4, 5, 6, 7] as const;

export interface WorkingHoursEditorProps {
  value: WorkingHoursView | null;
  onSave(input: WorkingHoursInput): Promise<void>;
}

/** Working hours: on/off, ISO weekdays, a daily window and a time zone (default the device's). Keyed by the stored
 *  value by its parent, so a newly loaded value starts a fresh form. */
export function WorkingHoursEditor({ value, onSave }: WorkingHoursEditorProps) {
  const t = useT();
  const hint = useId();
  const [enabled, setEnabled] = useState(value?.enabled ?? false);
  const [days, setDays] = useState<number[]>(value?.enabled ? value.days : [1, 2, 3, 4, 5]);
  const [start, setStart] = useState(minutesToClock(value?.startMinute ?? 9 * 60));
  const [end, setEnd] = useState(minutesToClock(value?.endMinute ?? 18 * 60));
  const [zone, setZone] = useState(value?.timeZone ?? deviceTimeZone());
  const [state, setState] = useState<'idle' | 'saving' | 'saved' | 'failed'>('idle');
  const startMin = clockToMinutes(start);
  const endMin = clockToMinutes(end, true);
  const problem = !enabled ? null
    : days.length === 0 ? 'noDays'
      : startMin === null || endMin === null || startMin >= endMin ? 'window'
        : !isTimeZone(zone) ? 'zone' : null;
  const save = () => {
    if (problem) return;
    setState('saving');
    const input: WorkingHoursInput = enabled
      ? { enabled: true, timeZone: zone, days: [...days].sort(), startMinute: startMin ?? 0, endMinute: endMin ?? 0 }
      : { enabled: false };
    onSave(input).then(() => setState('saved'), () => setState('failed'));
  };
  return (
    <fieldset className="working-hours" aria-describedby={hint}>
      <legend>{t('reminders.hours.title')}</legend>
      <p className="reminder-hint" id={hint}>{t('reminders.hours.hint')}</p>
      <label>
        <input type="checkbox" id="working-hours-enabled" checked={enabled} onChange={(e) => setEnabled(e.currentTarget.checked)} />
        <span>{t('reminders.hours.enabled')}</span>
      </label>
      {enabled ? (
        <>
          <div className="working-days" role="group" aria-label={t('reminders.hours.days')}>
            {DAYS.map((d) => (
              <label key={d}>
                <input type="checkbox" data-day={d} checked={days.includes(d)}
                  onChange={(e) => {
                    const on = e.currentTarget.checked;
                    setDays((prev) => (on ? [...prev, d] : prev.filter((x) => x !== d)));
                  }} />
                <span>{t(`reminders.day.${d}`)}</span>
              </label>
            ))}
          </div>
          <label>
            <span>{t('reminders.hours.start')}</span>
            <input type="time" id="working-hours-start" value={start} onChange={(e) => setStart(e.currentTarget.value)} />
          </label>
          <label>
            <span>{t('reminders.hours.end')}</span>
            <input type="time" id="working-hours-end" value={end} onChange={(e) => setEnd(e.currentTarget.value)} />
          </label>
          <label>
            <span>{t('reminders.hours.zone')}</span>
            <input type="text" id="working-hours-zone" value={zone} spellCheck={false} onChange={(e) => setZone(e.currentTarget.value)} />
          </label>
        </>
      ) : null}
      {problem ? <p role="alert" className="reminder-error">{t(`reminders.hours.problem.${problem}`)}</p> : null}
      <button type="button" data-action="save-hours" disabled={problem !== null || state === 'saving'} onClick={save}>{t('reminders.hours.save')}</button>
      {state === 'saved' ? <p role="status">{t('reminders.hours.saved')}</p> : null}
      {state === 'failed' ? <p role="alert" className="reminder-error">{t('reminders.hours.failed')}</p> : null}
    </fieldset>
  );
}
