// SPDX-License-Identifier: AGPL-3.0-only
// The languages the product ships, without their texts (the page's boot script is built from this list).
export const LOCALES = ['en', 'tr'] as const;
export type Locale = (typeof LOCALES)[number];
export const DEFAULT_LOCALE: Locale = 'en';
