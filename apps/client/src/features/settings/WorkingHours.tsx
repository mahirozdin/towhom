// SPDX-License-Identifier: AGPL-3.0-only
// The working hours (P12.04, UX-09) in Settings › Notifications: the backend pushes due reminders only inside them, and the
// suggested times start at the next one. The switch saves at once; the days, the hours and the time zone have their own Save.
import { type FormEvent, useEffect, useState } from 'react';
import { useT } from '../../i18n/I18nProvider';
import type { RemindersSource, WorkingHoursInput, WorkingHoursView } from '../../sync/reminders';
import { clockToMinutes, deviceTimeZone, isTimeZone, minutesToClock } from '../reminders/reminderTime';
import { Row, Section, SwitchRow, waits } from './parts';

const DAYS = [1, 2, 3, 4, 5, 6, 7] as const;

interface Form { days: readonly number[]; start: string; end: string; zone: string }

const formOf = (v: WorkingHoursView | null): Form => ({
  days: v?.enabled ? v.days : [1, 2, 3, 4, 5],
  start: minutesToClock(v?.startMinute ?? 9 * 60), end: minutesToClock(v?.endMinute ?? 18 * 60), zone: v?.timeZone ?? deviceTimeZone(),
});

function problemOf(f: Form): 'noDays' | 'window' | 'zone' | null {
  if (f.days.length === 0) return 'noDays';
  const start = clockToMinutes(f.start);
  const end = clockToMinutes(f.end, true);
  if (start === null || end === null || start >= end) return 'window';
  return isTimeZone(f.zone) ? null : 'zone';
}

const inputOf = (f: Form): WorkingHoursInput => ({
  enabled: true, timeZone: f.zone, days: [...f.days].sort(), startMinute: clockToMinutes(f.start) ?? 0, endMinute: clockToMinutes(f.end, true) ?? 0,
});

export function WorkingHours({ source }: { source: Pick<RemindersSource, 'workingHours' | 'setWorkingHours'> }) {
  // the form waits until they were read, so that it never saves over what is stored
  const [stored, setStored] = useState<WorkingHoursView | null>(null);
  useEffect(() => {
    let live = true;
    source.workingHours().then((h) => live && setStored(h), () => undefined);
    return () => {
      live = false;
    };
  }, [source]);
  return stored ? <WorkingHoursEditor value={stored} onSave={(input) => source.setWorkingHours(input).then(() => undefined)} /> : null;
}

export function WorkingHoursEditor({ value, onSave }: { value: WorkingHoursView | null; onSave(input: WorkingHoursInput): Promise<void> }) {
  const t = useT();
  const [enabled, setEnabled] = useState(value?.enabled ?? false);
  const [form, setForm] = useState(() => formOf(value));
  const [saved, setSaved] = useState(form);
  const [state, setState] = useState<'idle' | 'saving' | 'saved' | 'failed' | 'switchFailed'>('idle');
  const problem = problemOf(form);
  const set = (part: Partial<Form>) => {
    setForm((f) => ({ ...f, ...part }));
    setState('idle');
  };
  const changed = JSON.stringify([...form.days].sort()) !== JSON.stringify([...saved.days].sort()) || form.start !== saved.start || form.end !== saved.end || form.zone !== saved.zone;
  const nothing = !changed || problem !== null || state === 'saving';
  const turn = (on: boolean) => {
    setEnabled(on);
    setState('saving');
    onSave(on ? inputOf(saved) : { enabled: false }).then(() => setState('idle'), () => {
      setEnabled(!on);
      setState('switchFailed');
    });
  };
  const save = (e: FormEvent) => {
    e.preventDefault();
    if (nothing) return;
    setState('saving');
    onSave(inputOf(form)).then(() => {
      setSaved(form);
      setState('saved');
    }, () => setState('failed'));
  };
  return (
    <Section id="hours" title={t('reminders.hours.title')}>
      <SwitchRow id="working-hours-enabled" label={t('reminders.hours.enabled')} hint={t('reminders.hours.hint')} on={enabled} busy={state === 'saving'} onChange={turn}
        problem={state === 'switchFailed' ? t('reminders.hours.failed') : null} />
      {enabled ? (
        <form className="working-hours" onSubmit={save}>
          <Row title={<span id="working-days-title">{t('reminders.hours.days')}</span>}>
            <div className="day-picker" role="group" aria-labelledby="working-days-title">
              {DAYS.map((d) => (
                <button key={d} type="button" className="filter-chip" data-day={d} aria-pressed={form.days.includes(d)}
                  onClick={() => set({ days: form.days.includes(d) ? form.days.filter((x) => x !== d) : [...form.days, d] })}>{t(`reminders.day.${d}`)}</button>
              ))}
            </div>
          </Row>
          <Row title={t('settings.hours.window')}>
            <input type="time" className="input" id="working-hours-start" aria-label={t('reminders.hours.start')} value={form.start} onChange={(e) => set({ start: e.currentTarget.value })} />
            <input type="time" className="input" id="working-hours-end" aria-label={t('reminders.hours.end')} value={form.end} onChange={(e) => set({ end: e.currentTarget.value })} />
          </Row>
          <Row title={t('reminders.hours.zone')} htmlFor="working-hours-zone">
            <input type="text" className="input" id="working-hours-zone" dir="ltr" value={form.zone} spellCheck={false} onChange={(e) => set({ zone: e.currentTarget.value })} />
          </Row>
          {problem ? <p role="alert" className="settings-problem">{t(`reminders.hours.problem.${problem}`)}</p> : null}
          {state === 'failed' ? <p role="alert" className="settings-problem">{t('reminders.hours.failed')}</p> : null}
          <div className="settings-next">
            <button type="submit" className="btn btn-secondary" data-action="save-hours" {...waits(nothing)}>{t('reminders.hours.save')}</button>
            <p role="status">{state === 'saved' ? t('reminders.hours.saved') : ''}</p>
          </div>
        </form>
      ) : null}
    </Section>
  );
}
