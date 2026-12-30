// SPDX-License-Identifier: AGPL-3.0-only
// The one way a number of messages is written (docs/product/folders.md "Counts"): "at least" until all mail was seen.
import type { MessageKey } from '../../i18n';
import type { Translate } from '../../i18n/I18nProvider';

/** A number, or "at least" it. */
export const amount = (t: Translate, n: number, partial: boolean) => (partial ? t('folders.atLeast', { count: n }) : String(n));
/** The text of a count with its number written so; one message has its own English form. */
export const counted = (t: Translate, key: MessageKey, n: number, partial: boolean) => t(n === 1 ? `${key}One` as MessageKey : key, { count: amount(t, n, partial) });
