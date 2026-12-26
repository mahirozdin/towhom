// SPDX-License-Identifier: AGPL-3.0-only
// P22.04 — times on this device (docs/development/live-mvp/p22-design.md, P22.04a). On 28 March 2027 the clocks in Berlin go
// from 02:00 to 03:00. Expected: 02:30 of that day is moved forward to 03:30; a time in the past or one that is not complete is
// none; a preset names the day only where the time alone would mislead. The time zone belongs to the process, so the first case
// asks a process of its own (the sentence of the dialog in a browser of that zone: e2e/a11y.spec.ts).
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { expect, it } from 'vitest';
import { customTime, localFields, shortTime } from '../src/features/reminders/reminderTime';

it('28 March 2027 02:30 in Berlin becomes 03:30', () => {
  const source = readFileSync(join(__dirname, '../src/features/reminders/reminderTime.ts'), 'utf8');
  const script = `${ts.transpile(source, { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 })}
    const at = customTime('2027-03-28T02:30', new Date('2027-03-20T10:00:00Z'));
    console.log(JSON.stringify([at.toISOString(), localFields(at)]));`;
  const out = execFileSync(process.execPath, ['--input-type=module', '--no-warnings', '-e', script], { env: { ...process.env, TZ: 'Europe/Berlin' }, encoding: 'utf8' });
  expect(JSON.parse(out)).toEqual(['2027-03-28T01:30:00.000Z', { date: '2027-03-28', clock: '03:30' }]);
});

it('a time in the past, now, or not complete is none', () => {
  const now = new Date(2026, 11, 24, 23, 0);
  for (const value of ['2026-12-24T23:00', '2026-12-24T22:59', '0026-12-24T23:01', 'T09:00', '2026-12-25T', '']) expect(customTime(value, now), value).toBeNull();
  expect(customTime('2026-12-24T23:01', now)).toEqual(new Date(2026, 11, 24, 23, 1));
  expect(localFields(new Date(2027, 0, 2, 3, 4))).toEqual({ date: '2027-01-02', clock: '03:04' });
});

it('a preset names the day only where the time alone would mislead', () => {
  const now = new Date(2026, 11, 24, 23, 0);
  const plain = (at: Date, locale = 'tr') => shortTime(at, now, locale);
  expect(plain(new Date(2026, 11, 24, 23, 45))).toBe('23:45');
  expect(plain(new Date(2026, 11, 25, 2, 0))).toBe('Cum 02:00');
  expect(plain(new Date(2026, 11, 28, 9, 0))).toBe('28 Ara Pzt 09:00');
  expect(plain(new Date(2026, 11, 28, 9, 0), 'en')).toMatch(/^Mon, Dec 28 9:00.AM$/);
});
