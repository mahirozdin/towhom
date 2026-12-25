// SPDX-License-Identifier: AGPL-3.0-only
// Snoozed, Scheduled and Follow-ups (P12.04, UX-09: "capability-aware; state and cancel visible"; docs/product/ux.md).
//   - `useReminders`: the workspace's reminder state over a `RemindersSource` (sync/reminders.ts): the caller's
//     reminders, scheduled sends and working hours; which list rows a live snooze hides (the row returns by itself at
//     its time, also offline); the picker for Snooze / Follow up on the open message or the selection.
//   - `RemindersPanel`: three tabs, each item with its state and a Cancel button where cancelling is possible. The
//     Scheduled tab says what this server can do: sends are held by the server and go out with all devices off once the
//     draft reached the provider; a send whose draft changed is paused, never sent; a read-only mailbox lists without
//     Cancel. Snoozed says whether the server can notify this device (push) or the item only reappears in the list.
//   - P12.10: a send scheduled in the composer waits on this device until the backend takes it (offline, or the
//     backend answered `waiting_for_sync`): the Scheduled tab lists it first as waiting for sync, cancellable here
//     (the local queue) until the dispatcher pinned it; the workspace's composer gets the working hours (`hours`).
//   - P21.06: a scheduled send the backend took stays in the store as `sending`. Until its time this list owns it: what the
//     list says about it (the user cancelled it, the server did) is taken over, so its text is a draft again or a failed send.
//   - P21.18 (reminderLoads.ts): the three lists are asked for once, then after the user's own change here and after a hint
//     (sync/hints.ts) that concerns them: a send that moved, a mailbox that came or went, the connection being back, new
//     mail while a follow-up waits. Any other `refreshKey` asks at most once per five minutes; it always reads the sends
//     that wait on this device, which costs no request.
//   - `WorkingHoursEditor`: days and a daily window in a time zone (UX-12 setting; the backend pushes due reminders
//     only inside them, and the presets start at the next working start).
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
import {
  type SnoozePreset, clockToMinutes, customTime, deviceTimeZone, followupStatus, hiddenBySnooze, isTimeZone,
  minutesToClock, nextSnoozeEnd, presetTime, reasonKey, scheduledStatus,
} from './reminderTime';

export interface WorkspaceReminders {
  source: RemindersSource;
  /** The server can push to this device (capabilities.push and a registered subscription). */
  pushAvailable: boolean;
  /** P21.18: what the mail runtimes noticed; omitted = only the user's own changes and the pause below reload. */
  hints?: MailHints;
  /** Clock (tests); default `new Date()`. */
  now?: () => Date;
}

type Tab = 'snoozed' | 'scheduled' | 'followups';
type Load = 'loading' | 'ready' | 'failed';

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
  panel: ReactNode;
  picker: ReactNode;
  /** Snooze / Follow up buttons for the open message. */
  buttons(message: StoredMessage): ReactNode;
  /** P12.10: the user's working hours (null until loaded or without reminders), for the composer's send times. */
  hours: WorkingHoursView | null;
  /** P12.10: reload (a send was scheduled). */
  refresh(): void;
}

/** A scheduled send still on this device (not yet taken by the backend). */
export interface WaitingSend {
  draftId: string;
  sendAt: string;
}

async function localScheduled(store: MailStoreCaller): Promise<WaitingSend[]> {
  try {
    const drafts: LocalDraft[] = await store.call('listDrafts');
    return drafts.filter((d) => d.status === 'pending_send' && d.sendAt).map((d) => ({ draftId: d.draftId, sendAt: d.sendAt as string }));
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
  const [load, setLoad] = useState<Load>('loading');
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
  const saveHours = useCallback((input: WorkingHoursInput) => {
    if (!config) return Promise.reject(new Error('no reminders'));
    return config.source.setWorkingHours(input).then((h) => setHours(h));
  }, [config]);

  return {
    visible,
    hours,
    refresh: () => void reload(),
    start: (kind, messages) => {
      if (config && messages.length > 0) setPicking({ kind, messages });
    },
    panel: config ? (
      <RemindersPanel load={load} reminders={reminders} sends={sends} waiting={waiting.filter((w) => !sends.some((s) => s.draftId === w.draftId))} hours={hours} pushAvailable={config.pushAvailable}
        failed={failed} store={store} now={now()} onCancel={cancel} onCancelSend={cancelSend} onCancelWaiting={cancelWaiting}
        onSaveHours={saveHours} />
    ) : null,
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

export interface RemindersPanelProps {
  load: Load;
  reminders: readonly ReminderView[];
  sends: readonly ScheduledSendView[];
  /** P12.10: scheduled sends still on this device (waiting for sync); omitted = none. */
  waiting?: readonly WaitingSend[];
  hours: WorkingHoursView | null;
  pushAvailable: boolean;
  failed: boolean;
  store: MailStoreCaller;
  now: Date;
  onCancel(reminderId: string): void;
  onCancelSend(operationId: string): void;
  /** P12.10: takes a waiting scheduled send back to an editable draft on this device. */
  onCancelWaiting?(draftId: string): void;
  onSaveHours(input: WorkingHoursInput): Promise<void>;
}

export function RemindersPanel(p: RemindersPanelProps) {
  const t = useT();
  const [tab, setTab] = useState<Tab>('snoozed');
  const snoozes = p.reminders.filter((r) => r.kind === 'snooze');
  const follows = p.reminders.filter((r) => r.kind === 'followup');
  const waiting = p.waiting ?? [];
  const counts: Record<Tab, number> = {
    snoozed: snoozes.length,
    scheduled: waiting.length + p.sends.filter((s) => scheduledStatus(s) !== 'cancelled').length,
    followups: follows.length,
  };
  return (
    <section className="reminders" aria-labelledby="reminders-title" data-reminders={p.load}>
      <h3 id="reminders-title">{t('reminders.title')}</h3>
      <div className="reminder-tabs" role="group" aria-label={t('reminders.title')}>
        {(['snoozed', 'scheduled', 'followups'] as const).map((k) => (
          <button key={k} type="button" data-tab={k} aria-pressed={tab === k} onClick={() => setTab(k)}>
            {t(`reminders.tab.${k}`, { count: counts[k] })}
          </button>
        ))}
      </div>
      {p.load === 'failed' ? <p role="alert" className="reminder-error">{t('reminders.loadFailed')}</p> : null}
      {p.failed ? <p role="alert" className="reminder-error">{t('reminders.actionFailed')}</p> : null}
      {tab === 'snoozed' ? (
        <>
          <p className="reminder-hint" data-capability="push">{p.pushAvailable ? t('reminders.snoozed.push') : t('reminders.snoozed.noPush')}</p>
          <ReminderList items={snoozes} empty={t('reminders.snoozed.empty')} store={p.store} now={p.now} onCancel={p.onCancel} />
        </>
      ) : tab === 'followups' ? (
        <ReminderList items={follows} empty={t('reminders.followups.empty')} store={p.store} now={p.now} onCancel={p.onCancel} />
      ) : (
        <>
          <p className="reminder-hint" data-capability="scheduled">{t('reminders.scheduled.capability')}</p>
          <ScheduledList sends={p.sends} waiting={waiting} onCancel={p.onCancelSend} {...(p.onCancelWaiting ? { onCancelWaiting: p.onCancelWaiting } : {})} />
        </>
      )}
      {/* a new stored value remounts the editor with it */}
      <WorkingHoursEditor key={p.hours ? `${p.hours.enabled}|${p.hours.timeZone}|${p.hours.days.join()}|${p.hours.startMinute}|${p.hours.endMinute}` : 'none'}
        value={p.hours} onSave={p.onSaveHours} />
    </section>
  );
}

function useSubject(store: MailStoreCaller, messageId: string | null): string | null {
  const [subject, setSubject] = useState<string | null>(null);
  useEffect(() => {
    if (!messageId) return undefined;
    let live = true;
    store.call('getMessage', messageId).then((m) => live && setSubject(m?.envelope?.subject ?? ''), () => undefined);
    return () => {
      live = false;
    };
  }, [store, messageId]);
  return subject;
}

function ReminderItem({ r, store, now, onCancel }: { r: ReminderView; store: MailStoreCaller; now: Date; onCancel(id: string): void }) {
  const t = useT();
  const time = useTime();
  const subject = useSubject(store, r.messageId);
  const label = r.threadId ? t('reminders.item.thread') : subject ? subject : t('reminders.item.noSubject');
  const status = r.kind === 'followup' ? followupStatus(r, now) : r.state === 'due' ? 'back' : 'until';
  return (
    <li className="reminder-item" data-reminder-id={r.id} data-state={r.state} data-status={status}>
      <span className="reminder-subject" dir="auto">{label}</span>
      <span className="reminder-state">{t(`reminders.status.${status}`, { time: time(r.dueAt) })}</span>
      {r.state === 'pending' || r.state === 'due' ? (
        <button type="button" data-action="cancel-reminder" aria-label={t('reminders.item.cancelLabel', { item: label })}
          onClick={() => onCancel(r.id)}>{r.kind === 'snooze' ? t('reminders.item.unsnooze') : t('reminders.item.stop')}</button>
      ) : null}
    </li>
  );
}

function ReminderList({ items, empty, store, now, onCancel }: {
  items: readonly ReminderView[]; empty: string; store: MailStoreCaller; now: Date; onCancel(id: string): void;
}) {
  if (items.length === 0) return <p className="reminder-empty">{empty}</p>;
  return <ul className="reminder-list">{items.map((r) => <ReminderItem key={r.id} r={r} store={store} now={now} onCancel={onCancel} />)}</ul>;
}

function ScheduledList({ sends, waiting, onCancel, onCancelWaiting }: {
  sends: readonly ScheduledSendView[]; waiting: readonly WaitingSend[]; onCancel(operationId: string): void; onCancelWaiting?(draftId: string): void;
}) {
  const t = useT();
  const time = useTime();
  if (sends.length === 0 && waiting.length === 0) return <p className="reminder-empty">{t('reminders.scheduled.empty')}</p>;
  return (
    <ul className="reminder-list">
      {waiting.map((w) => (
        <li key={`local-${w.draftId}`} className="reminder-item" data-draft-id={w.draftId} data-status="waiting_for_sync">
          <span className="reminder-state">{t('reminders.scheduled.waiting', { time: time(w.sendAt) })}</span>
          {onCancelWaiting ? (
            <button type="button" data-action="cancel-waiting-send" aria-label={t('reminders.scheduled.cancelLabel', { time: time(w.sendAt) })}
              onClick={() => onCancelWaiting(w.draftId)}>{t('reminders.scheduled.cancel')}</button>
          ) : null}
        </li>
      ))}
      {sends.map((s) => {
        const status = scheduledStatus(s);
        const reason = reasonKey(s.resultCode);
        return (
          <li key={s.operationId} className="reminder-item" data-operation-id={s.operationId} data-status={status}>
            <span className="reminder-state">{t(`reminders.scheduled.${status}`, { time: time(s.sendAt) })}</span>
            {reason ? <span className="reminder-reason">{t(`reminders.reason.${reason}`)}</span> : null}
            {s.canCancel ? (
              <button type="button" data-action="cancel-send" aria-label={t('reminders.scheduled.cancelLabel', { time: time(s.sendAt) })}
                onClick={() => onCancel(s.operationId)}>{t('reminders.scheduled.cancel')}</button>
            ) : status === 'cancelled' ? null : <span className="reminder-hint">{t('reminders.scheduled.readOnly')}</span>}
          </li>
        );
      })}
    </ul>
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
