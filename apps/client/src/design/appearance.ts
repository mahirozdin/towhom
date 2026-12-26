// SPDX-License-Identifier: AGPL-3.0-only
// User appearance preferences → resolved tokens and root attributes. "system" (or an absent value) defers to the OS
// through the media queries in buildStylesheet(); an explicit choice is written as a data attribute on <html>.
// P22.01: the user's choices are one localStorage record (APPEARANCE_KEY). It holds no personal data and stays after a
// sign-out. The page's boot script (boot.ts) reads the same record before the first paint, so both must read it alike.
import { LOCALES, type Locale } from '../i18n/locale';
import { type Contrast, DENSITIES, type Density, type Palette, THEMES, type Theme, palettes, tokens } from './tokens';

export interface AppearancePrefs {
  theme?: Theme | 'system';
  contrast?: Contrast | 'system';
  density?: Density;
  motion?: 'full' | 'reduced' | 'system';
  transparency?: 'full' | 'reduced' | 'system';
  textScale?: number;
  /** The language of the app; absent = the browser's. */
  locale?: Locale;
}

export interface SystemAppearance {
  dark: boolean;
  moreContrast: boolean;
  reducedMotion: boolean;
  reducedTransparency: boolean;
}

export interface ResolvedAppearance {
  theme: Theme;
  contrast: Contrast;
  density: Density;
  colors: Palette;
  textScale: number;
  motion: { fast: number; base: number; slow: number };
  translucency: { alpha: number; blurPx: number };
}

export function clampTextScale(v: number | undefined): number {
  const { min, max, default: d } = tokens.textScale;
  if (v === undefined || !Number.isFinite(v)) return d;
  return Math.min(max, Math.max(min, v));
}

export function resolveAppearance(prefs: AppearancePrefs, sys: SystemAppearance): ResolvedAppearance {
  const theme: Theme = !prefs.theme || prefs.theme === 'system' ? (sys.dark ? 'dark' : 'light') : prefs.theme;
  const contrast: Contrast =
    !prefs.contrast || prefs.contrast === 'system' ? (sys.moreContrast ? 'more' : 'standard') : prefs.contrast;
  const reducedMotion = !prefs.motion || prefs.motion === 'system' ? sys.reducedMotion : prefs.motion === 'reduced';
  const reducedTransparency =
    !prefs.transparency || prefs.transparency === 'system' ? sys.reducedTransparency : prefs.transparency === 'reduced';
  const d = tokens.motion.duration;
  return {
    theme,
    contrast,
    density: prefs.density ?? 'comfortable',
    colors: palettes[theme][contrast],
    textScale: clampTextScale(prefs.textScale),
    motion: reducedMotion ? { fast: 0, base: 0, slow: 0 } : { fast: d.fast, base: d.base, slow: d.slow },
    translucency: reducedTransparency ? { alpha: 1, blurPx: 0 } : { ...tokens.translucency },
  };
}

/** Minimal root element surface, so the function works on document.documentElement and in tests. */
export interface AppearanceRoot {
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
  style: { setProperty(name: string, value: string): void };
}

/** The appearance in use, for code that cannot read CSS. */
export interface CurrentAppearance {
  readonly theme: Theme | 'system';
  readonly density: Density;
  readonly textScale: number;
  readonly locale: Locale | undefined;
  /** The browser's font size: 16 unless the user changed it. */
  readonly rootFontPx: number;
}

let applied: AppearancePrefs = {};
let current: CurrentAppearance = { theme: 'system', density: 'comfortable', textScale: tokens.textScale.default, locale: undefined, rootFontPx: 16 };
const listeners = new Set<() => void>();

/** The appearance last applied; the same object until a value changes. */
export const currentAppearance = (): CurrentAppearance => current;

/** Calls `fn` after every change of currentAppearance(); returns the function that stops it. */
export function subscribeAppearance(fn: () => void): () => void {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}

/** Height of a row of the message list in px. The list places its rows by index × height, so CSS cannot decide it. */
export function rowHeight(): number {
  const { density, textScale, rootFontPx } = current;
  return Math.round((tokens.density[density].listRow * Math.max(1, textScale) * rootFontPx) / 16);
}

function fontPxOf(root: AppearanceRoot): number {
  const px = typeof Element !== 'undefined' && root instanceof Element ? Number.parseFloat(getComputedStyle(root).fontSize) : 16;
  return px > 0 ? px : 16;
}

/** Writes the choices on the root element and keeps the resolved values for currentAppearance() and rowHeight(). */
export function applyAppearance(root: AppearanceRoot, prefs: AppearancePrefs, rootFontPx = fontPxOf(root)): void {
  const attr = (name: string, value: string | undefined) => {
    if (value === undefined || value === 'system') root.removeAttribute(name);
    else root.setAttribute(name, value);
  };
  attr('data-theme', prefs.theme);
  attr('data-contrast', prefs.contrast);
  attr('data-density', prefs.density);
  attr('data-motion', prefs.motion);
  attr('data-transparency', prefs.transparency);
  root.style.setProperty('--text-scale', String(clampTextScale(prefs.textScale)));
  applied = prefs;
  const next: CurrentAppearance = {
    theme: prefs.theme ?? 'system', density: prefs.density ?? 'comfortable', textScale: clampTextScale(prefs.textScale), locale: prefs.locale, rootFontPx,
  };
  if ((Object.keys(next) as (keyof CurrentAppearance)[]).every((k) => next[k] === current[k])) return;
  current = next;
  listeners.forEach((fn) => fn());
}

/** localStorage key of the stored choices. */
export const APPEARANCE_KEY = 'towhom.appearance';
/** Version of the record. A later one may mean something else, so it is not read. */
export const APPEARANCE_VERSION = 1;

/** The choices that are kept on the device. */
export type StoredAppearance = Pick<AppearancePrefs, 'theme' | 'density' | 'textScale' | 'locale'>;

/** The stored choices. A value that cannot be used is left out on its own; no record, a broken one or no storage = none. */
export function readAppearance(storage: Pick<Storage, 'getItem'> | null | undefined): StoredAppearance {
  let record: Record<string, unknown>;
  try {
    record = JSON.parse(storage?.getItem(APPEARANCE_KEY) ?? '{}') as Record<string, unknown>;
    if (record['v'] !== APPEARANCE_VERSION) return {};
  } catch {
    return {}; // refused, broken or null
  }
  const one = <T extends string>(name: string, allowed: readonly T[]): T | undefined => allowed.find((x) => x === record[name]);
  const theme = one('theme', THEMES);
  const density = one('density', DENSITIES);
  const locale = one('locale', LOCALES);
  const scale = record['textScale'];
  return {
    ...(theme ? { theme } : {}),
    ...(density ? { density } : {}),
    ...(typeof scale === 'number' && Number.isFinite(scale) ? { textScale: clampTextScale(scale) } : {}),
    ...(locale ? { locale } : {}),
  };
}

/** A change of the choices; `system` gives the decision back to the browser or operating system. */
export type AppearanceChange = Omit<StoredAppearance, 'locale'> & { locale?: Locale | 'system' };

/** Applies a changed choice at once and keeps it on the device; without a storage (a public computer) it is only applied. */
export function saveAppearance(
  storage: Pick<Storage, 'setItem'> | null | undefined, change: AppearanceChange, root: AppearanceRoot = document.documentElement,
): void {
  const { locale, ...rest } = change;
  const next: AppearancePrefs = { ...applied, ...rest };
  if (locale === 'system') delete next.locale;
  else if (locale) next.locale = locale;
  applyAppearance(root, next);
  const { theme, density, textScale } = next;
  try {
    storage?.setItem(APPEARANCE_KEY, JSON.stringify({
      v: APPEARANCE_VERSION, ...(theme === 'system' ? {} : { theme }), density, textScale, locale: next.locale,
    }));
  } catch {
    // full or refused: the choice holds until the page is closed
  }
}
