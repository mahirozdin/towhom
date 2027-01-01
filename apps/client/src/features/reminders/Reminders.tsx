// SPDX-License-Identifier: AGPL-3.0-only
// Snoozed, Scheduled and Follow-ups (P12.04, UX-09: "capability-aware; state and cancel visible"; docs/product/ux.md).
//   - `useReminders`: the workspace's reminder state over a `RemindersSource` (sync/reminders.ts): the caller's
//     reminders, scheduled sends and working hours; which list rows a live snooze hides (the row returns by itself at
//     its time, also offline); the menu for Snooze / Follow up in the bar of the open message or
//     of the selection, and the dialog for a time of the user's own (P22.04).
//   - P22.17: a snooze or a follow-up is told in the notices of the shell once the server took it; its Undo and `Z` end it, or
//     bring back the time it replaced. Changes of the same message go out one after the other, so the last one is the last word.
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
//   - P22.34: what did not go through is told in those notices too. The live reminders of the last answer stay in the store.
//   - P22.37: what the server answered to a snooze or a follow-up is shown at once, before the lists are read again; when a
//     snooze ends the lists are asked for; a send that is cancelled takes the notice "Scheduled for …" with it.
//   - P22.41: that answer is also in the store at once, for an app that ends before the lists are read again; the answer to an
//     Undo, "Unsnooze" or "Stop waiting" is taken over the same way.
//   - The working hours are set in Settings (features/settings/WorkingHours.tsx).
// Snooze and follow-up are view state on the backend: nothing here moves, flags or deletes mail at the provider (I-07).
import { type ReactNode, type RefObject, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { DateTimeFields, type DateTimeValue } from '../../design/controls/DateTimeFields';
import { Dialog } from '../../design/controls/Dialog';
import { Menu } from '../../design/controls/Menu';
import { calendar, calendarClock, clock, sun } from '../../design/icons/mail';
import { useLocale, useT } from '../../i18n/I18nProvider';
import type { StoredMessage } from '../../store/localStore';
import { OpenDraftsContext } from '../../composer/openDrafts';
import type { LocalDraft } from '../../store/drafts';
import { type MailStoreCaller, UnansweredError, cancelSend as cancelLocalSend } from '../../store/mailbox';
import type {
  ReminderKind, ReminderView, RemindersSource, ScheduledSendView, WorkingHoursView,
} from '../../sync/reminders';
import type { MailNotices, ReminderFailure } from '../shell/useMailNotices';
import type { MailHints } from '../../sync/hints';
import { KeptReminders, ReminderLoads } from './reminderLoads';
import { ReminderList, type ReminderListName, type ReminderListProps, type ReminderListsData, type ReminderLoad, type WaitingSend, reminderCounts } from './ReminderLists';
import { type SnoozePreset, customTime, hiddenBySnooze, localFields, nextSnoozeEnd, presetTime, shortTime } from './reminderTime';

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

/** Why these requests failed: without a connection when none of them got an answer. */
const failure = (what: ReminderFailure['what'], total: number, reasons: readonly unknown[]): ReminderFailure =>
  ({ what, total, count: reasons.length, offline: reasons.every((e) => e instanceof UnansweredError) });

const PRESETS: readonly SnoozePreset[] = ['laterToday', 'tomorrow', 'nextWeek'];

function useNow(now?: () => Date): () => Date {
  return useCallback(() => (now ? now() : new Date()), [now]);
}

export interface RemindersState {
  /** Leaves out what a live snooze hides. */
  visible(items: readonly StoredMessage[]): StoredMessage[];
  /** What the live snoozes hide now, for a list and a number that the store makes (P25.07). */
  hidden: { messages: ReadonlySet<string>; threads: ReadonlySet<string> };
  /** Opens the menu for `messages` in one of the bars. */
  start(kind: ReminderKind, messages: readonly StoredMessage[], at: ReminderBar): void;
  /** One of the lists, for the list pane. */
  list(name: ReminderListName, props: Pick<ReminderListProps, 'account' | 'currentId' | 'onOpen'>): ReactNode;
  /** The entries of each list; null without reminders. */
  counts: Record<ReminderListName, number> | null;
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
  onChanged?: () => void, onSnoozed?: (messageIds: readonly string[]) => void, notices?: Pick<MailNotices, 'remind' | 'reminderFailed' | 'forget' | 'dismissScheduled'>): RemindersState {
  const now = useNow(config?.now);
  const [reminders, setReminders] = useState<readonly ReminderView[]>([]);
  const [sends, setSends] = useState<ScheduledSendView[]>([]);
  const [waiting, setWaiting] = useState<WaitingSend[]>([]);
  const [hours, setHours] = useState<WorkingHoursView | null>(null);
  const [load, setLoad] = useState<ReminderLoad>('loading');
  const [picking, setPicking] = useState<Picking | null>(null);
  const [tick, setTick] = useState(0);
  const remind = notices?.remind;
  const tellFailure = notices?.reminderFailed;
  const forget = notices?.forget;
  const dismissScheduled = notices?.dismissScheduled;

  const openDrafts = useContext(OpenDraftsContext);
  const kept = useMemo(() => new KeptReminders(store), [store]);
  useEffect(() => {
    if (!config) return undefined;
    let live = true;
    void kept.earlier().then(() => live && setReminders(kept.current));
    return () => {
      live = false;
    };
  }, [config, kept]);
  const showWaiting = useCallback((local: WaitingSend[]) => setWaiting((was) => (was.length + local.length === 0 ? was : local)), []);
  const read = useCallback(async (): Promise<boolean> => {
    if (!config) return true;
    const local = localScheduled(store).then(showWaiting);
    const known = kept.changes;
    return Promise.all([config.source.list(), config.source.scheduledSends(), config.source.workingHours()]).then(async ([r, s, h]) => {
      await local;
      if (known === kept.changes) { // else one more load follows
        kept.keep(r);
        setReminders(r);
      }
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
  }, [config, store, openDrafts, showWaiting, kept]);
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

  // A hidden row comes back by itself when its snooze ends; the server says the rest.
  useEffect(() => {
    const end = nextSnoozeEnd(reminders, now());
    if (end === null) return undefined;
    const h = setTimeout(() => {
      setTick((n) => n + 1);
      if (now().getTime() >= end) void loads.load();
    }, Math.min(Math.max(end - now().getTime(), 0) + 50, 2 ** 31 - 1));
    return () => clearTimeout(h);
  }, [reminders, now, tick, loads]);

  // Recomputed on every render (cheap); `tick` re-renders when the soonest snooze ends.
  const hidden = hiddenBySnooze(reminders, now());
  const visible = (items: readonly StoredMessage[]) => (
    hidden.messages.size === 0 && hidden.threads.size === 0
      ? [...items]
      : items.filter((m) => !hidden.messages.has(m.messageId) && !hidden.threads.has(m.threadId))
  );

  /** The changes that have not ended, by their messages. */
  const turns = useRef(new Set<{ ids: readonly string[]; over: Promise<void> }>());
  /** Runs `work` once every earlier change of one of these messages has ended. */
  const inTurn = useCallback(<T,>(ids: readonly string[], work: () => Promise<T>): Promise<T> => {
    const before = [...turns.current].filter((turn) => turn.ids.some((id) => ids.includes(id))).map((turn) => turn.over);
    const done = before.length > 0 ? Promise.all(before).then(work) : work();
    const end = () => void turns.current.delete(turn);
    const turn = { ids, over: done.then(end, end) };
    turns.current.add(turn);
    return done;
  }, []);
  const pick = useCallback((at: Date) => {
    if (!config || !picking) return;
    const { kind, messages } = picking;
    const { source } = config;
    const ids = messages.map((m) => m.messageId);
    /** A new one replaces the one that waits on the same message: Undo brings that time back. */
    const before = new Map(reminders.filter((r) => r.kind === kind && r.state === 'pending').map((r) => [r.messageId, Date.parse(r.dueAt)]));
    const told = { back: false };
    setPicking(null);
    const asked = inTurn(ids, () => Promise.allSettled(messages.map((m) => source.create(kind, m.accountId, { messageId: m.messageId }, at)))).then((all) => {
      const made = messages.flatMap((message, i) => {
        const r = all[i];
        return r?.status === 'fulfilled' ? [{ message, id: r.value.id, view: r.value }] : [];
      });
      const reasons = all.flatMap((r): unknown[] => (r.status === 'rejected' ? [r.reason] : []));
      if (made.length > 0 && !told.back) {
        // before the rows leave the list, so the workspace still knows what comes next (P21.02)
        if (kind === 'snooze') onSnoozed?.(made.map((x) => x.message.messageId));
        kept.took(made.map((x) => x.view));
        setReminders(kept.current);
        void reload().then(() => onChanged?.());
      } else onChanged?.();
      return { made, failure: reasons.length > 0 ? failure(kind, messages.length, reasons) : null };
    });
    const takeBack = async () => {
      told.back = true;
      const { made: back } = await asked;
      const all = await inTurn(ids, () => Promise.allSettled(back.map(({ message, id }) => {
        const was = before.get(message.messageId);
        return was !== undefined && was > now().getTime() ? source.create(kind, message.accountId, { messageId: message.messageId }, new Date(was)) : source.cancel(id);
      })));
      const answers = all.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []));
      const undone = answers.length;
      if (undone > 0) {
        kept.took(answers);
        setReminders(kept.current);
      }
      if (back.length > 0) await reload();
      onChanged?.();
      return { undone, notUndone: back.length - undone };
    };
    remind?.({ kind, at, takeBack }, asked.then((m) => ({ count: m.made.length, failure: m.failure })));
  }, [config, picking, reminders, inTurn, now, reload, onChanged, onSnoozed, remind, kept]);

  const cancel = useCallback((id: string) => {
    if (!config) return;
    forget?.(); // this is the last thing done now, and it has no Undo
    const what = reminders.find((r) => r.id === id)?.kind === 'followup' ? 'stop' : 'unsnooze';
    void config.source.cancel(id).then((ended) => {
      kept.took([ended]);
      setReminders(kept.current);
      return reload();
    }, (e: unknown) => tellFailure?.(failure(what, 1, [e]))).then(() => onChanged?.());
  }, [config, reminders, reload, onChanged, forget, tellFailure, kept]);
  const cancelSend = useCallback((operationId: string) => {
    if (!config) return;
    tellFailure?.(null);
    dismissScheduled?.();
    void config.source.cancelSend(operationId).then(() => reload(), (e: unknown) => tellFailure?.(failure('cancelSend', 1, [e])));
  }, [config, reload, tellFailure, dismissScheduled]);
  const cancelWaiting = useCallback((draftId: string) => {
    tellFailure?.(null);
    dismissScheduled?.();
    void cancelLocalSend(store, draftId).then(() => reload(), () => tellFailure?.({ what: 'cancelSend', count: 1, total: 1, offline: false }));
  }, [store, reload, tellFailure, dismissScheduled]);
  const lists: ReminderListsData | null = config ? {
    load, reminders, sends, waiting: waiting.filter((w) => !sends.some((s) => s.draftId === w.draftId)), pushAvailable: config.pushAvailable, store, now: now(),
    onCancel: cancel, onCancelSend: cancelSend, onCancelWaiting: cancelWaiting, onRetry: () => void reload(),
  } : null;

  const start = (kind: ReminderKind, messages: readonly StoredMessage[], at: ReminderBar) => {
    if (config && messages.length > 0) setPicking({ kind, messages, at, custom: false, from: now() });
  };

  return {
    visible,
    hidden,
    hours,
    refresh: () => void reload(),
    start,
    list: (name, props) => (lists ? <ReminderList name={name} {...lists} {...props} /> : null),
    counts: lists && reminderCounts(lists),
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

/** Snooze / Follow up: the presets, each with its real time on this device and none with the time of an earlier one, and the way to any other time (P22.04). */
export function ReminderMenu({ control, opener }: { control: ReminderMenuControl; opener: RefObject<HTMLElement | null> }) {
  const t = useT();
  const locale = useLocale();
  const { kind, count, hours, from, onPick, onCustom, onClose } = control;
  if (kind === null) return null;
  const title = kind === 'snooze' ? t('reminders.picker.snoozeTitle', { count }) : t('reminders.picker.followupTitle', { count });
  const presets = PRESETS.map((p) => ({ p, when: presetTime(p, from, hours) }))
    .filter(({ when }, i, all) => all.findIndex((x) => x.when.getTime() === when.getTime()) === i);
  return (
    <Menu open onClose={onClose} opener={opener} label={title} data={{ 'data-reminder-picker': kind }} {...(kind === 'followup' ? { caption: title } : {})}
      entries={[
        ...presets.map(({ p, when }) => (
          { key: p, label: t(`reminders.preset.${p}`), detail: shortTime(when, from, locale), icon: PRESET_ICON[p], data: { 'data-preset': p }, onSelect: () => onPick(when) }
        )),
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
        <button type="button" className="btn btn-secondary" data-action="reminder-close" onClick={onClose}>{t('mail.attachments.cancel')}</button>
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
