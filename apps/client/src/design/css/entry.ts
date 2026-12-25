// SPDX-License-Identifier: AGPL-3.0-only
// What the page needs before the mail area is loaded. Kept apart from mail.ts: a module the entry imports is put into the
// entry bundle whole (budget: `npm run bundle:check`).
import { authCss } from './auth';
import { baseCss } from './base';
import { legacyEntryCss } from './legacyEntry';

export const entryCss = [baseCss, legacyEntryCss, authCss].join('\n');
