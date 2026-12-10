// SPDX-License-Identifier: AGPL-3.0-only
// Localization core (P4.08, I-14). Every user-facing string lives in locales/en.json and locales/tr.json as a
// flat "dotted.key": "text" map; English is the reference and the fallback. Key parity, empty values and
// {placeholder} names are gated by `npm run i18n:check`; literal JSX strings are rejected by the client lint.
import en from './locales/en.json';
import trJson from './locales/tr.json';

export const LOCALES = ['en', 'tr'] as const;
export type Locale = (typeof LOCALES)[number];
export const DEFAULT_LOCALE: Locale = 'en';

export type MessageKey = keyof typeof en;
export type Catalogue = Readonly<Record<string, string>>;
export type Params = Readonly<Record<string, string | number>>;

// Compile-time parity: a key missing from tr.json fails `tsc` here as well as the i18n:check gate.
const tr: Record<MessageKey, string> = trJson;

export const catalogues: Readonly<Record<Locale, Catalogue>> = { en, tr };

const PLACEHOLDER = /\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

/** Text for `key` in `locale`, falling back to English, then to the key itself; fills {placeholders}. */
export function translate(
  locale: Locale,
  key: string,
  params?: Params,
  cats: Readonly<Record<Locale, Catalogue>> = catalogues,
): string {
  const text = cats[locale][key] ?? cats[DEFAULT_LOCALE][key] ?? key;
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
