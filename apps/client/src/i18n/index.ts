// SPDX-License-Identifier: AGPL-3.0-only
// Localization core (P4.08, I-14). Every user-facing string lives in locales/en.json and locales/tr.json as a
// flat "dotted.key": "text" map; English is the reference and the fallback. Key parity, empty values and
// {placeholder} names are gated by `npm run i18n:check`; literal JSX strings are rejected by the client lint.
// P22.06: only English is in the entry (bundle budget); another language is a chunk that `loadLocale` fetches before the
// first render. ./all.ts has every language at once, for the tests and the e2e harnesses.
import en from './locales/en.json';
import { DEFAULT_LOCALE, LOCALES, type Locale } from './locale';

export { DEFAULT_LOCALE, LOCALES, type Locale };

export type MessageKey = keyof typeof en;
export type Catalogue = Readonly<Record<string, string>>;
export type Params = Readonly<Record<string, string | number>>;

const loaded: Partial<Record<Locale, Catalogue>> = { en };
/** The texts by language; one that is not loaded yet is missing, and `translate` falls back to English. */
export const catalogues = loaded as Readonly<Record<Locale, Catalogue>>;

/** Compile-time parity: a key missing from a language fails `tsc` where it is added, as well as the i18n:check gate. */
export function addCatalogue(locale: Locale, texts: Record<MessageKey, string>): void {
  loaded[locale] = texts;
}

export const hasLocale = (locale: Locale): boolean => loaded[locale] !== undefined;

/** Fetches the texts of a language once; a failed load can be tried again. */
export async function loadLocale(locale: Locale): Promise<void> {
  if (!hasLocale(locale)) addCatalogue('tr', (await import('./locales/tr.json')).default);
}

const PLACEHOLDER = /\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

/** Text for `key` in `locale`, falling back to English, then to the key itself; fills {placeholders}. A `count` of 1 takes
 * the text of `<key>One` where there is one, so a caller only passes the count. */
export function translate(
  locale: Locale,
  key: string,
  params?: Params,
  cats: Readonly<Record<Locale, Catalogue>> = catalogues,
): string {
  const find = (texts: Catalogue | undefined) => (Number(params?.count) === 1 ? texts?.[`${key}One`] : undefined) ?? texts?.[key];
  const text = find(cats[locale]) ?? find(cats[DEFAULT_LOCALE]) ?? key;
  if (!params) return text;
  return text.replace(PLACEHOLDER, (whole, name: string) => {
    const v = params[name];
    return v === undefined ? whole : String(v);
  });
}

/** First supported language in the user's preference list (e.g. navigator.languages); English otherwise. */
export function resolveLocale(languages: readonly string[]): Locale {
  for (const tag of languages) {
    const base = tag.toLowerCase().split('-')[0];
    const hit = LOCALES.find((l) => l === base);
    if (hit) return hit;
  }
  return DEFAULT_LOCALE;
}
