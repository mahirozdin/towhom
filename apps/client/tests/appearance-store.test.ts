// SPDX-License-Identifier: AGPL-3.0-only
// P22.01a — the stored appearance (docs/development/live-mvp/p22-design.md). One localStorage record,
// `towhom.appearance` = { v: 1, theme, density, textScale, locale }. Expected: a value that cannot be used is ignored on
// its own and the rest applies; a record of another version is not read; a storage that throws gives the defaults;
// rowHeight() = round(listRow × max(1, text scale) × root font size / 16).
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  APPEARANCE_KEY, type AppearanceRoot, applyAppearance, currentAppearance, readAppearance, rowHeight, saveAppearance, subscribeAppearance,
} from '../src/design';

function storage(value?: string) {
  const items = new Map<string, string>(value === undefined ? [] : [[APPEARANCE_KEY, value]]);
  return { items, getItem: (k: string) => items.get(k) ?? null, setItem: (k: string, v: string) => void items.set(k, v) };
}
const throwing = { getItem: () => { throw new Error('SecurityError'); }, setItem: () => { throw new Error('QuotaExceededError'); } };
const root = () => {
  const attrs = new Map<string, string>();
  const styles = new Map<string, string>();
  const el: AppearanceRoot = {
    setAttribute: (k, v) => void attrs.set(k, v),
    removeAttribute: (k) => void attrs.delete(k),
    style: { setProperty: (k, v) => void styles.set(k, v) },
  };
  return { el, attrs, styles };
};
const record = (o: Record<string, unknown>) => JSON.stringify({ v: 1, ...o });

afterEach(() => applyAppearance(root().el, {}));

describe('readAppearance', () => {
  it.each([
    ['nothing stored', undefined],
    ['an empty text', ''],
    ['broken JSON', '{"v":1,"theme":'],
    ['null', 'null'],
    ['a list', '[1]'],
    ['a record without a version', '{"theme":"dark"}'],
    ['a record of a future version', '{"v":2,"theme":"dark","density":"compact"}'],
  ])('%s gives the defaults', (_name, value) => {
    expect(readAppearance(storage(value))).toEqual({});
  });

  it('reads a full record', () => {
    expect(readAppearance(storage(record({ theme: 'dark', density: 'compact', textScale: 1.2, locale: 'tr' }))))
      .toEqual({ theme: 'dark', density: 'compact', textScale: 1.2, locale: 'tr' });
  });

  it('ignores a value it cannot use and an unknown field, and keeps the rest', () => {
    expect(readAppearance(storage(record({ theme: 'DARK', density: 'compact', textScale: '1.5', locale: 'de', color: 'red' })))).toEqual({ density: 'compact' });
    expect(readAppearance(storage(record({ theme: 7, density: null, textScale: null, locale: 'tr' })))).toEqual({ locale: 'tr' });
    expect(readAppearance(storage(record({ theme: 'toString', locale: 'constructor', density: '__proto__' })))).toEqual({});
  });

  it('brings a text size outside the range to its nearest end', () => {
    expect(readAppearance(storage(record({ textScale: 9 }))).textScale).toBe(2);
    expect(readAppearance(storage(record({ textScale: 0 }))).textScale).toBe(0.85);
  });

  it('a storage that throws or is missing gives the defaults', () => {
    expect(readAppearance(throwing)).toEqual({});
    expect(readAppearance(undefined)).toEqual({});
  });
});

describe('saveAppearance', () => {
  it('writes the record, applies it and tells the subscribers; a second change keeps the first', () => {
    const s = storage();
    const r = root();
    const heard = vi.fn();
    const stop = subscribeAppearance(heard);
    saveAppearance(s, { theme: 'dark', locale: 'tr' }, r.el);
    saveAppearance(s, { density: 'compact', textScale: 1.5 }, r.el);
    expect(heard).toHaveBeenCalledTimes(2);
    stop();
    expect(readAppearance(s)).toEqual({ theme: 'dark', locale: 'tr', density: 'compact', textScale: 1.5 });
    expect(JSON.parse(s.items.get(APPEARANCE_KEY) ?? '')).toEqual({ v: 1, theme: 'dark', locale: 'tr', density: 'compact', textScale: 1.5 });
    expect(Object.fromEntries(r.attrs)).toEqual({ 'data-theme': 'dark', 'data-density': 'compact' });
    expect(r.styles.get('--text-scale')).toBe('1.5');
    expect(currentAppearance()).toMatchObject({ theme: 'dark', locale: 'tr', density: 'compact', textScale: 1.5 });
    saveAppearance(s, { theme: 'system' }, r.el);
    expect(heard).toHaveBeenCalledTimes(2);
    expect(r.attrs.has('data-theme')).toBe(false);
  });

  it('without a storage (a public computer) the choice applies and nothing is written', () => {
    const r = root();
    saveAppearance(null, { theme: 'dark' }, r.el);
    expect(r.attrs.get('data-theme')).toBe('dark');
    expect(currentAppearance().theme).toBe('dark');
  });

  it('a storage that refuses to write still applies the choice', () => {
    const r = root();
    expect(() => saveAppearance(throwing, { theme: 'light' }, r.el)).not.toThrow();
    expect(r.attrs.get('data-theme')).toBe('light');
  });

  it('the answer of currentAppearance is the same object until something changes', () => {
    const r = root();
    applyAppearance(r.el, { theme: 'dark' });
    const first = currentAppearance();
    applyAppearance(r.el, { theme: 'dark' });
    expect(currentAppearance()).toBe(first);
    applyAppearance(r.el, { theme: 'light' });
    expect(currentAppearance()).not.toBe(first);
  });
});

describe('rowHeight', () => {
  it('without a call the values are comfortable, scale 1 and a 16 px root', () => {
    expect(rowHeight()).toBe(76);
  });

  it.each([
    ['comfortable', 0.9, 16, 76], ['comfortable', 1, 16, 76], ['comfortable', 1.5, 16, 114], ['comfortable', 2, 16, 152],
    ['compact', 0.9, 16, 48], ['compact', 1, 16, 48], ['compact', 1.5, 16, 72], ['compact', 2, 16, 96],
    ['comfortable', 1, 20, 95], ['compact', 1.5, 20, 90],
  ] as const)('%s at scale %d with a %d px root is %d px', (density, textScale, rootFontPx, px) => {
    applyAppearance(root().el, { density, textScale }, rootFontPx);
    expect(rowHeight()).toBe(px);
  });
});
