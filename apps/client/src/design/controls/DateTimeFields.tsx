// SPDX-License-Identifier: AGPL-3.0-only
import type { ReactNode } from 'react';
import { useT } from '../../i18n/I18nProvider';
import { Field, FieldError } from './Field';

/** A local date (`2026-12-26`) and time (`09:00`), each empty until it is set. */
export interface DateTimeValue {
  date: string;
  clock: string;
}

export interface DateTimeFieldsProps {
  /** The inputs are `<id>-date` and `<id>-clock`. */
  id: string;
  value: DateTimeValue;
  onChange(value: DateTimeValue): void;
  /** The first date that can be chosen. */
  min?: string;
  /** Belongs to both fields, such as a time that has passed. */
  error?: ReactNode;
}

/** Two native fields, so every platform shows its own date and time picker. */
export function DateTimeFields({ id, value, onChange, min, error }: DateTimeFieldsProps) {
  const t = useT();
  const invalid = error ? { 'aria-invalid': true as const, 'aria-describedby': `${id}-error` } : {};
  return (
    <div className="field">
      <div className="date-time">
        <Field id={`${id}-date`} label={t('time.date')}>
          {(p) => <input {...p} {...invalid} className="input" type="date" value={value.date} min={min} onChange={(e) => onChange({ ...value, date: e.currentTarget.value })} />}
        </Field>
        <Field id={`${id}-clock`} label={t('time.clock')}>
          {(p) => <input {...p} {...invalid} className="input" type="time" value={value.clock} onChange={(e) => onChange({ ...value, clock: e.currentTarget.value })} />}
        </Field>
      </div>
      {error ? <FieldError id={`${id}-error`}>{error}</FieldError> : null}
    </div>
  );
}
