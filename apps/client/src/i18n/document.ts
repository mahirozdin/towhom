// SPDX-License-Identifier: AGPL-3.0-only
// Document language and direction (P12.08, WCAG 3.1.1): <html lang> names the language the UI is rendered in, so
// screen readers pronounce Turkish as Turkish, and <html dir> follows the script so the logical-property layout
// (src/design/layout.ts) mirrors for right-to-left scripts. Mail content keeps its own dir="auto" per element.

/** Primary language subtags written right to left (Arabic, Hebrew, Persian, Urdu, Yiddish, Pashto, Sindhi, Kurdish
 * Sorani, Dhivehi, Uyghur). Tags with an explicit script subtag decide by the script instead. */
const RTL_LANGUAGES = new Set(['ar', 'he', 'iw', 'fa', 'ur', 'yi', 'ji', 'ps', 'sd', 'ckb', 'dv', 'ug']);
const RTL_SCRIPTS = new Set(['arab', 'hebr', 'thaa', 'syrc', 'nkoo', 'adlm', 'rohg']);

export type TextDirection = 'ltr' | 'rtl';

/** Writing direction of a BCP 47 language tag (e.g. "tr", "ar-EG", "az-Arab"); unknown or empty → left to right. */
export function textDirection(tag: string): TextDirection {
  const parts = tag.trim().toLowerCase().split(/[-_]/);
  const script = parts.slice(1).find((p) => /^[a-z]{4}$/.test(p));
  if (script) return RTL_SCRIPTS.has(script) ? 'rtl' : 'ltr';
  return RTL_LANGUAGES.has(parts[0] ?? '') ? 'rtl' : 'ltr';
}

/** Minimal root element surface, so the function works on document.documentElement and in tests. */
export interface LanguageRoot {
  setAttribute(name: string, value: string): void;
}

/** Writes lang and dir for the UI language on the root element (document.documentElement). */
export function applyDocumentLanguage(root: LanguageRoot, tag: string): void {
  root.setAttribute('lang', tag);
  root.setAttribute('dir', textDirection(tag));
}
