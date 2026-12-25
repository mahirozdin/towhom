// SPDX-License-Identifier: AGPL-3.0-only
// Colours that help the eye and mean nothing: the name always stands beside them, so screen readers do not get them.
import { useLocale } from '../../i18n/I18nProvider';

const COLOURS = 6;

/** The first letters of the first and the last word; signs before a word do not count. */
function initials(name: string, locale: string): string {
  const letters = name.split(/\s+/).flatMap((word) => /[\p{L}\p{N}]/u.exec(word)?.[0] ?? []);
  const chosen = letters.length > 1 ? [letters[0], letters.at(-1)] : letters;
  return chosen.join('').toLocaleUpperCase(locale) || '?';
}

/** The number of a name's colours: the same for the same name on every device. */
function tint(name: string): number {
  let sum = 0;
  for (let i = 0; i < name.length; i++) sum += name.charCodeAt(i);
  return (sum % COLOURS) + 1;
}

export function Avatar({ name, small = false }: { name: string; small?: boolean }) {
  const locale = useLocale();
  return <span className={small ? 'avatar avatar-sm' : 'avatar'} data-tint={tint(name)} aria-hidden="true">{initials(name, locale)}</span>;
}

/** The dot of the account at `index` (from 0) in the order in which the accounts were added. */
export function AccountDot({ index }: { index: number }) {
  return <span className="account-dot" data-dot={(index % COLOURS) + 1} aria-hidden="true" />;
}
