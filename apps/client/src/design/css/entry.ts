// SPDX-License-Identifier: AGPL-3.0-only
// What the page needs before the mail area is loaded. Kept apart from mail.ts: a module the entry imports is put into the
// entry bundle whole (budget: `npm run bundle:check`).
import { authCss } from './auth';
import { baseCss } from './base';

export const entryCss = [baseCss, authCss].join('\n');
