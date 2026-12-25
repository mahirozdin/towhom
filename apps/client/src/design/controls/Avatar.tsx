// SPDX-License-Identifier: AGPL-3.0-only
// Colours that help the eye and mean nothing: the name always stands beside them, so screen readers do not get them.
import { useLocale } from '../../i18n/I18nProvider';

const COLOURS = 6;

/** A letter or digit with its accents. */
const LETTER = /[\p{L}\p{N}]\p{M}*/u;
/** A picture of one or more emoji that are drawn as one. */
const PICTURE = /\p{Extended_Pictographic}[\uFE0F\p{Emoji_Modifier}]*(?:\u200D\p{Extended_Pictographic}[\uFE0F\p{Emoji_Modifier}]*)*/u;

/** The first letters of the first two words that have one; an address gives one, a name of pictures its first picture. */
function initials(name: string, locale: string): string {
  const words = /^\S+@\S+$/.test(name) ? [name] : name.split(/\s+/);
  const letters = words.flatMap((word) => LETTER.exec(word)?.[0] ?? []).slice(0, 2);
  return letters.join('').toLocaleUpperCase(locale) || (PICTURE.exec(name)?.[0] ?? '?');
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
