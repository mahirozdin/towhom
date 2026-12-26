// SPDX-License-Identifier: AGPL-3.0-only
// Every style rule of the app in one string, for the harnesses and tests that show a part of it without the app. The app
// itself adds css/entry.ts with the page and css/mail.ts with the mail area (install.ts). Only design tokens (colours,
// density, spacing, type) and logical properties are used, so dark mode, more contrast, compact density and
// right-to-left scripts need no extra rules.
import { entryCss } from './css/entry';
import { mailCss } from './css/mail';

export function buildLayoutStylesheet(): string {
  return `${entryCss}\n${mailCss}`;
}
