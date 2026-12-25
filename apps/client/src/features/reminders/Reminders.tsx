// SPDX-License-Identifier: AGPL-3.0-only
// Snoozed, Scheduled and Follow-ups (P12.04, UX-09: "capability-aware; state and cancel visible"; docs/product/ux.md).
//   - `useReminders`: the workspace's reminder state over a `RemindersSource` (sync/reminders.ts): the caller's
//     reminders, scheduled sends and working hours; which list rows a live snooze hides (the row returns by itself at
//     its time, also offline); the menu for Snooze / Follow up in the bar of the open message or
//     of the selection, and the dialog for a time of the user's own (P22.04).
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
import { type ReactNode, type RefObject, useCallback, useContext, useEffect, useId, useMemo, useRef, useState } from 'react';
import { DateTimeFields, type DateTimeValue } from '../../design/controls/DateTimeFields';
import { Dialog } from '../../design/controls/Dialog';
import { Menu } from '../../design/controls/Menu';
import { calendar, calendarClock, clock, sun } from '../../design/icons/mail';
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
import { type SnoozePreset, clockToMinutes, customTime, deviceTimeZone, hiddenBySnooze, isTimeZone, localFields, minutesToClock, nextSnoozeEnd, presetTime, shortTime } from './reminderTime';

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
  /** The bar whose menu it is. */
  at: ReminderBar;
  /** The menu was left for the dialog with a date and a time. */
  custom: boolean;
  from: Date;
}

/** The bar over the list (ticked messages) or over the open message. */
export type ReminderBar = 'list' | 'reader';

const PRESETS: readonly SnoozePreset[] = ['laterToday', 'tomorrow', 'nextWeek'];

function useNow(now?: () => Date): () => Date {
  return useCallback(() => (now ? now() : new Date()), [now]);
}

export interface RemindersState {
  /** Leaves out what a live snooze hides. */
  visible(items: readonly StoredMessage[]): StoredMessage[];
  /** Opens the menu for `messages` in one of the bars. */
  start(kind: ReminderKind, messages: readonly StoredMessage[], at: ReminderBar): void;
  /** One of the lists, for the list pane. */
  list(name: ReminderListName, props: Pick<ReminderListProps, 'account' | 'currentId' | 'onOpen'>): ReactNode;
  /** The entries of each list; null without reminders. */
  counts: Record<ReminderListName, number> | null;
  /** A change that did not go through, whatever list shows. */
  problem: ReactNode;
  /** Snooze and Follow up in a bar over `messages`; undefined without reminders. */
  menu(at: ReminderBar, messages: readonly StoredMessage[]): ReminderMenuControl | undefined;
  /** The dialog for a time of the user's own. */
  dialog: ReactNode;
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

  const start = (kind: ReminderKind, messages: readonly StoredMessage[], at: ReminderBar) => {
    if (config && messages.length > 0) setPicking({ kind, messages, at, custom: false, from: now() });
  };

  return {
    visible,
    hours,
    refresh: () => void reload(),
    start,
    list: (name, props) => (lists ? <ReminderList name={name} {...lists} {...props} /> : null),
    counts: lists && reminderCounts(lists),
    problem: failed ? <ReminderProblem /> : null,
    menu: (at, messages) => {
      if (!config) return undefined;
      const mine = picking?.at === at && !picking.custom ? picking : null;
      return {
        kind: mine?.kind ?? null, count: (mine?.messages ?? messages).length, hours, from: mine?.from ?? now(),
        start: (kind) => start(kind, messages, at), onPick: pick, onClose: () => setPicking(null), onCustom: () => setPicking(mine && { ...mine, custom: true }),
      };
    },
    dialog: config && picking?.custom ? (
      <ReminderDialog kind={picking.kind} hours={hours} from={picking.from} now={now()} onPick={pick} onClose={() => setPicking(null)} />
    ) : null,
  };
}

function ReminderProblem() {
  return <p role="alert" className="reminder-error list-notice">{useT()('reminders.actionFailed')}</p>;
}

const PRESET_ICON = { laterToday: clock, tomorrow: sun, nextWeek: calendar } as const;

/** What a bar needs to offer Snooze and Follow up: who opens the menu, and what a choice does. */
export interface ReminderMenuControl {
  /** The menu that is open in this bar. */
  kind: ReminderKind | null;
  count: number;
  hours: WorkingHoursView | null;
  /** The moment the menu opened: the presets count from it. */
  from: Date;
  start(kind: ReminderKind): void;
  onPick(at: Date): void;
  onCustom(): void;
  onClose(): void;
}

/** Snooze / Follow up: three presets, each with its real time on this device, and the way to any other time (P22.04). */
export function ReminderMenu({ control, opener }: { control: ReminderMenuControl; opener: RefObject<HTMLElement | null> }) {
  const t = useT();
  const locale = useLocale();
  const { kind, count, hours, from, onPick, onCustom, onClose } = control;
  if (kind === null) return null;
  const title = kind === 'snooze' ? t('reminders.picker.snoozeTitle', { count }) : t('reminders.picker.followupTitle', { count });
  return (
    <Menu open onClose={onClose} opener={opener} label={title} data={{ 'data-reminder-picker': kind }} {...(kind === 'followup' ? { caption: title } : {})}
      entries={[
        ...PRESETS.map((p) => {
          const when = presetTime(p, from, hours);
          return { key: p, label: t(`reminders.preset.${p}`), detail: shortTime(when, from, locale), icon: PRESET_ICON[p], data: { 'data-preset': p }, onSelect: () => onPick(when) };
        }),
        'separator' as const,
        { key: 'custom', label: t('reminders.picker.custom'), icon: calendarClock, data: { 'data-action': 'reminder-pick' }, onSelect: onCustom },
      ]} />
  );
}

export interface ReminderDialogProps {
  kind: ReminderKind;
  hours: WorkingHoursView | null;
  /** The moment Snooze or Follow up was chosen. */
  from: Date;
  now: Date;
  onPick(at: Date): void;
  onClose(): void;
}

/** Any other time, in the device's time zone. The sentence says the time that counts: a clock change can move it. */
export function ReminderDialog({ kind, hours, from, now, onPick, onClose }: ReminderDialogProps) {
  const t = useT();
  const locale = useLocale();
  const [value, setValue] = useState<DateTimeValue>(() => localFields(presetTime('tomorrow', from, hours)));
  const at = customTime(`${value.date}T${value.clock}`, now);
  const past = at === null && value.date !== '' && value.clock !== '';
  const time = at && new Intl.DateTimeFormat(locale, { dateStyle: 'full', timeStyle: 'short' }).format(at);
  return (
    <Dialog className="reminder-dialog" title={kind === 'snooze' ? t('time.snoozeTitle') : t('reminders.action.followup')} onClose={onClose} actions={(
      <>
        <button type="button" className="btn btn-secondary" data-action="reminder-close" onClick={onClose}>{t('reminders.picker.cancel')}</button>
        <button type="button" className="btn btn-primary" data-action="reminder-custom" disabled={at === null} onClick={() => at && onPick(at)}>
          {kind === 'snooze' ? t('reminders.action.snooze') : t('reminders.action.followup')}
        </button>
      </>
    )}>
      <DateTimeFields id="reminder-custom" value={value} onChange={setValue} min={localFields(now).date} {...(past ? { error: t('reminders.picker.pastTime') } : {})} />
      <p role="status" data-reminder-result="">{time === null ? null : kind === 'snooze' ? t('time.returns', { time }) : t('reminders.status.waiting', { time })}</p>
      {kind === 'followup' ? <p className="field-hint">{t('reminders.picker.followupHint')}</p> : null}
    </Dialog>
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
