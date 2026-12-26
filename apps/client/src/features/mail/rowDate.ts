// SPDX-License-Identifier: AGPL-3.0-only
// When a message came, as a list row says it (P22.03): the time today, "Yesterday", day and month this year, else with the
// year; in the app's language and the device's time zone. The day "today" is a value the row gets, so that all rows change
// together at midnight and only then.
import { useEffect, useState } from 'react';
import type { Locale } from '../../i18n';
import type { Translate } from '../../i18n/I18nProvider';

const two = (n: number) => String(n).padStart(2, '0');

/** The calendar day of `at` on this device, YYYY-MM-DD. */
export function dayOf(at: Date): string {
  return `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}`;
}

function dayBefore(day: string): string {
  const [y = 0, m = 1, d = 1] = day.split('-').map(Number);
  return dayOf(new Date(y, m - 1, d - 1));
}

interface Formats { of: string; yesterday: string; time: Intl.DateTimeFormat; day: Intl.DateTimeFormat; year: Intl.DateTimeFormat; full: Intl.DateTimeFormat }
let formats: Formats | null = null;

/** Made once per language and day: a formatter costs more than a row. */
function formatsFor(locale: Locale, today: string): Formats {
  const of = `${locale} ${today}`;
  if (formats?.of !== of) {
    formats = {
      of, yesterday: dayBefore(today),
      time: new Intl.DateTimeFormat(locale, { timeStyle: 'short' }),
      day: new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short' }),
      year: new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short', year: 'numeric' }),
      full: new Intl.DateTimeFormat(locale, { dateStyle: 'full', timeStyle: 'short' }),
    };
  }
  return formats;
}

/** The short text of the row and the whole date for its title; null for a date that cannot be read. */
export function rowDate(iso: string, today: string, locale: Locale, t: Translate): { short: string; full: string } | null {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return null;
  const f = formatsFor(locale, today);
  const day = dayOf(at);
  const short = day === today ? f.time.format(at)
    : day === f.yesterday ? t('mail.date.yesterday')
      : (day.slice(0, -6) === today.slice(0, -6) ? f.day : f.year).format(at);
  return { short, full: f.full.format(at) };
}

/** The date over a message: the row's, with the time of day (P22.04). */
export function messageDate(iso: string, today: string, locale: Locale, t: Translate): { short: string; full: string } | null {
  const date = rowDate(iso, today, locale, t);
  if (!date) return null;
  const at = new Date(iso);
  return dayOf(at) === today ? date : { ...date, short: `${date.short} ${formatsFor(locale, today).time.format(at)}` };
}

const HOUR_MS = 3_600_000;

/** The day it is on this device. A sleeping device stops its timers, so it looks at the clock every hour at the latest. */
export function useToday(): string {
  const [today, setToday] = useState(() => dayOf(new Date()));
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const look = () => {
      const now = new Date();
      setToday(dayOf(now));
      const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime();
      timer = setTimeout(look, Math.min(midnight - now.getTime() + 50, HOUR_MS));
    };
    look();
    return () => clearTimeout(timer);
  }, []);
  return today;
}
